import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { fields, object, ReflectError, string, threadId, uuid } from './config.ts';
import type { Binding } from './config.ts';
import { errorInfo } from './errors.ts';
import { exportStatus } from './overview.ts';
import { conversationScope, conversationTarget, discoverParticipation } from './participation.ts';
import { recallTarget } from './recall.ts';
import { readAnchor, readIdentity, runRaft, scan } from './raft.ts';
import type { Run } from './raft.ts';
import { call } from './service.ts';
import { Store, utcToday, workspaceDirectory } from './store.ts';

type Source = {
  target: string;
  scope: string;
  visibility: string;
  anchor: string | null;
  checked: string;
  gap: string | null;
};

class Catalog {
  db: DatabaseSync;

  constructor(root: string, identity: Binding['identity']) {
    const path = join(root, 'catalog.sqlite');
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new ReflectError('WORKSPACE_PATH', 'Expected a regular SQLite catalog.');
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot=1), identity TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS sources (
          target TEXT PRIMARY KEY, scope TEXT NOT NULL, visibility TEXT NOT NULL,
          anchor TEXT, checked TEXT NOT NULL, gap TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS recall_audit (
          trace TEXT PRIMARY KEY, time TEXT NOT NULL, task TEXT, delivery TEXT, action TEXT NOT NULL,
          scenario TEXT NOT NULL, generation INTEGER, hits INTEGER NOT NULL, ref TEXT, version INTEGER, outcome TEXT NOT NULL
        ) STRICT;
      `);
      const binding = JSON.stringify([identity.serverId, identity.agentId]);
      this.db.prepare('INSERT OR IGNORE INTO owner VALUES(1,?)').run(binding);
      if (this.db.prepare('SELECT identity FROM owner WHERE slot=1').get()?.identity !== binding) {
        throw new ReflectError('IDENTITY_MISMATCH', 'Automation catalog belongs to a different Raft Agent or server.');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  sources() {
    return this.db.prepare('SELECT * FROM sources ORDER BY checked,target').all() as Source[];
  }

  source(target: string) {
    return this.db.prepare('SELECT * FROM sources WHERE target=?').get(target) as Source | undefined;
  }

  audit(trace: string, task: string | null, delivery: string | null, action: string,
    generation: number | null, hits: number, ref: string | null, version: number | null, outcome: string) {
    this.db.prepare('INSERT INTO recall_audit VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      trace, new Date().toISOString(), task, delivery, action, 'code-delivery',
      generation, hits, ref, version, outcome,
    );
  }

  save(source: Source) {
    this.db.prepare(`INSERT INTO sources VALUES(?,?,?,?,?,?) ON CONFLICT(target) DO UPDATE SET
      scope=excluded.scope,visibility=excluded.visibility,anchor=excluded.anchor,checked=excluded.checked,gap=excluded.gap`)
      .run(source.target, source.scope, source.visibility, source.anchor, source.checked, source.gap);
  }
}

export class AutomaticReflect {
  private root: string;
  private identity: Binding['identity'];
  private catalog: Catalog;
  private run: Run;

  constructor(runnerWorkspace: string, run: Run = runRaft) {
    this.run = run;
    this.identity = readIdentity(run);
    this.root = workspaceDirectory(realpathSync(runnerWorkspace), '.reflect-auto');
    this.catalog = new Catalog(this.root, this.identity);
  }

  close() { this.catalog.close(); }

  private store(target: string, scope: string) {
    return new Store({ identity: this.identity, workspace: this.root, project: target,
      conversation: target, conversationId: scope, threads: [] });
  }

  private disable(source: Source, gap: string) {
    const checked = new Date().toISOString();
    const store = this.store(source.target, source.scope);
    try {
      const from = store.sources()[0]?.fetched ?? 0;
      store.import({ source: source.target, from, through: from, evidence: [], checkedAt: checked, gap });
    } finally {
      store.close();
    }
    this.catalog.save({ ...source, checked, gap });
  }

  refresh() {
    const { found, gaps } = discoverParticipation(this.run);
    const known = new Map(this.catalog.sources().map((row) => [row.target, row]));
    const targets = [...new Set([...known.keys(), ...found.keys()])];
    let exportSource: Source | undefined;
    const sources = targets.map((target) => {
      const previous = known.get(target);
      let scope: ReturnType<typeof conversationScope>;
      try {
        scope = conversationScope(target, this.run);
      } catch {
        if (previous) {
          this.disable(previous, 'CHANNEL_ACCESS_UNVERIFIED');
          exportSource = previous;
        }
        return { target, imported: 0, gap: 'CHANNEL_ACCESS_UNVERIFIED' };
      }
      if (previous && previous.scope !== scope.id) {
        this.disable(previous, 'CHANNEL_ID_CHANGED');
        exportSource = previous;
        if (!found.has(target)) return { target, imported: 0, gap: 'CHANNEL_ID_CHANGED' };
      }
      const store = this.store(target, scope.id);
      try {
        const checkpoint = store.sources()[0];
        const from = checkpoint?.fetched ?? 0;
        const read = scan(target, from, this.run, checkpoint?.anchor ?? found.get(target));
        store.import(read);
        const entry = { target, scope: scope.id, visibility: scope.visibility, checked: read.checkedAt,
          anchor: store.sources()[0]?.anchor ?? null, gap: read.gap };
        this.catalog.save(entry);
        exportSource = entry;
        return { target, visibility: scope.visibility, from, through: read.through, imported: read.evidence.length, gap: read.gap };
      } finally {
        store.close();
      }
    });
    if (!exportSource) return { discoveryGaps: gaps, sources };
    const store = this.store(exportSource.target, exportSource.scope);
    try {
      return { discoveryGaps: gaps, sources, page: exportStatus(store) };
    } finally {
      store.close();
    }
  }

  private currentStore(target: string) {
    conversationTarget(target);
    const source = this.catalog.source(target);
    if (!source?.anchor || source.gap) throw new ReflectError('SCOPE_UNAVAILABLE', 'This exact conversation is not readable in the catalog.');
    let scope: ReturnType<typeof conversationScope>;
    try {
      scope = conversationScope(target, this.run);
      if (scope.id !== source.scope) throw new ReflectError('SCOPE_UNAVAILABLE', 'The source identity changed.');
      readAnchor(target, source.anchor, this.run);
    } catch {
      this.disable(source, 'LIVE_READ_DENIED');
      const stale = this.store(target, source.scope);
      try { exportStatus(stale); } finally { stale.close(); }
      throw new ReflectError('SCOPE_UNAVAILABLE', 'This conversation can no longer be confirmed by Raft.');
    }
    return { store: this.store(target, source.scope), scope };
  }

  judge(target: string, command: string, input: unknown) {
    if (!['activity', 'context', 'history', 'submit'].includes(command)) {
      throw new ReflectError('USAGE', 'Use activity, context, history or submit for automated judgments.');
    }
    const args = object(input);
    const { store, scope } = this.currentStore(target);
    try {
      if (command === 'activity') {
        fields(args, []);
        return store.judgmentActivity(utcToday());
      }
      if (command === 'context') {
        fields(args, ['after']);
        return store.judgmentContextPage(utcToday(), string(args.after, 160));
      }
      if (command === 'history') {
        fields(args, ['key']);
      }
      return call(store, command, args, scope.visibility === 'public' ? scope.channelId : undefined);
    } finally {
      store.close();
    }
  }

  private availableRules(context: ReturnType<typeof recallTarget>, day: string, ref: string | null) {
    const { channelId, parent } = context;
    const candidates = this.catalog.sources().filter((source) =>
      source.visibility === 'public' && (source.target === parent || source.target.startsWith(parent + ':')));
    let generation: number | null = null;
    let unavailable = 0;
    const rules = candidates.flatMap((source) => {
      try {
        const { store, scope } = this.currentStore(source.target);
        try {
          if (scope.channelId !== channelId || scope.visibility !== 'public' || !scope.joined) {
            unavailable++;
            return [];
          }
          generation = store.generation();
          return store.projectRules(day, channelId, ref);
        } finally {
          store.close();
        }
      } catch (error) {
        if (error instanceof ReflectError && error.code === 'SCOPE_UNAVAILABLE') {
          unavailable++;
          return [];
        }
        throw error;
      }
    });
    return { generation, rules, unavailable };
  }

  recall(header: string, command: string, input: unknown, now = Date.now()) {
    if (command !== 'index' && command !== 'detail') throw new ReflectError('USAGE', 'Use recall index or detail.');
    const args = object(input);
    const trace = randomUUID();
    let context: ReturnType<typeof recallTarget> | undefined;
    let indexGeneration: number | null = null;
    let hasCoverageGap = false;
    try {
      fields(args, command === 'detail' ? ['ref'] : [], command === 'index' ? ['keyword'] : []);
      const ref = command === 'detail' ? string(args.ref, 36) : null;
      if (ref && !uuid.test(ref)) throw new ReflectError('INVALID_INPUT', 'Expected a recall reference.');
      const keyword = args.keyword === undefined ? '' : string(args.keyword, 120).toLowerCase();
      context = recallTarget(this.root, this.identity, header, this.run, now);
      const { target, delivery } = context;
      const day = new Date(now).toISOString().slice(0, 10);
      const { generation, rules, unavailable } = this.availableRules(context, day, ref);
      indexGeneration = generation;
      hasCoverageGap = unavailable > 0;
      if (command === 'detail') {
        const rule = rules[0];
        if (!rule) throw new ReflectError('RECALL_NOT_FOUND', 'The referenced revision is no longer available here.');
        this.catalog.audit(trace, target, delivery, command, generation, 1, rule.ref, rule.version, 'hit');
        return { replyTarget: target, trace, rule };
      }
      const matches = rules.filter((rule) =>
        [rule.title, rule.hint].some((value) => value.toLowerCase().includes(keyword)));
      const items = matches.slice(0, 20).map(({ title, hint, scenario, ref }) => ({ title, hint, scenario, ref }));
      const outcome = items.length ? 'hit' : 'miss';
      this.catalog.audit(trace, target, delivery, command, generation, items.length, null, null,
        hasCoverageGap ? outcome + '_partial' : outcome);
      return { replyTarget: target, trace, items, incomplete: hasCoverageGap, truncated: matches.length > items.length };
    } catch (error) {
      const status = errorInfo(error).code;
      this.catalog.audit(trace, context?.target ?? null, context?.delivery ?? null, command, indexGeneration, 0, null, null,
        hasCoverageGap ? status + '_PARTIAL' : status);
      throw error;
    }
  }

  query(header: string, command: string, input: unknown, now = Date.now()) {
    if (command !== 'memory' && command !== 'history') throw new ReflectError('USAGE', 'Use memory or history for a scoped query.');
    const delivery = /^\[target=(\S+) msg=([a-f0-9-]+) time=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ) type=human\]$/.exec(header);
    if (!delivery || !(uuid.test(delivery[2]) || threadId.test(delivery[2]))) {
      throw new ReflectError('SCOPE_DENIED', 'Use the actual current Raft delivery header.');
    }
    const [, target, messageId, label] = delivery;
    conversationTarget(target);
    const { store } = this.currentStore(target);
    try {
      const row = readAnchor(target, messageId, this.run).rows[0];
      const time = Date.parse(row.time);
      if (row.kind !== 'human' || row.time !== label.replace(' ', 'T') || !Number.isFinite(time) ||
          time > now + 5000 || time < now - 30 * 60_000) {
        throw new ReflectError('SCOPE_DENIED', 'The query must match a recent human message in this exact conversation.');
      }
      return { replyTarget: target, data: call(store, command, input) };
    } finally {
      store.close();
    }
  }
}

function main() {
  const [mode, value, command, json, ...extra] = process.argv.slice(2);
  const workspace = process.env.SLOCK_CURRENT_WORKSPACE_PATH;
  if (!workspace || extra.length) throw new ReflectError('USAGE', 'Run Reflect under the current Raft Agent workspace.');
  const auto = new AutomaticReflect(workspace);
  try {
    if (mode === 'refresh' && !value) {
      console.log(JSON.stringify(auto.refresh()));
      return;
    }
    if (!value || !command || !['judge', 'query', 'recall'].includes(mode)) {
      throw new ReflectError('USAGE', 'Use automatic.ts refresh, judge TARGET COMMAND [JSON], query DELIVERY COMMAND [JSON], or recall DELIVERY index|detail [JSON].');
    }
    const input = json === undefined ? {} : object(JSON.parse(json));
    if (command === 'activity') fields(input, []);
    if (mode === 'recall') {
      console.log(JSON.stringify(auto.recall(value, command, input)));
      return;
    }
    const result = mode === 'judge' ? auto.judge(value, command, input) : auto.query(value, command, input);
    console.log(JSON.stringify(result));
  } finally {
    auto.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(JSON.stringify(errorInfo(error)));
    process.exitCode = 1;
  }
}
