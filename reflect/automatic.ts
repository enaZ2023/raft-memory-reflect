import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fields, object, ReflectError, string, threadId, uuid } from './config.ts';
import type { Binding } from './config.ts';
import { errorInfo } from './errors.ts';
import { exportStatus } from './overview.ts';
import { conversationScope, conversationTarget, discoverParticipation } from './participation.ts';
import { appAllowed, authorizeRuleAuthor, configuredPilot, projectDelivery } from './recall.ts';
import { readAnchor, readIdentity, runRaft, scan } from './raft.ts';
import type { Run } from './raft.ts';
import { call } from './service.ts';
import { recallScenario, Store, utcToday, workspaceDirectory } from './store.ts';
import type { Scenario } from './store.ts';

type ProjectDelivery = ReturnType<typeof projectDelivery>;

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

  audit(trace: string, task: string | null, delivery: string | null, action: string, scenario: Scenario | null,
    generation: number | null, hits: number, ref: string | null, version: number | null, outcome: string) {
    this.db.prepare('INSERT INTO recall_audit VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      trace, new Date().toISOString(), task, delivery, action, scenario ?? 'invalid',
      generation, hits, ref, version, outcome,
    );
  }

  register(source: Source) {
    this.db.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?) ON CONFLICT(target) DO NOTHING')
      .run(source.target, source.scope, source.visibility, source.anchor, source.checked, source.gap);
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
        const read = scan(target, from, this.run, checkpoint?.anchor ?? previous?.anchor ?? found.get(target));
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
      const verified = new Set<string>();
      return call(store, command, args, scope.visibility === 'public' ? {
        channelId: scope.channelId,
        authorize: (event, requiresPilot) => {
          if (verified.has(event.id)) return;
          if (!requiresPilot && !existsSync(join(this.root, 'recall.json'))) return;
          const pilot = configuredPilot(this.root, this.identity);
          if (!requiresPilot && pilot.channelId !== scope.channelId) return;
          if (pilot.channelId !== scope.channelId || !scope.joined) {
            throw new ReflectError('SCOPE_DENIED', 'This rule is outside the enabled public project.');
          }
          appAllowed(pilot.appId, this.run);
          const live = readAnchor(event.source, event.id, this.run).rows[0];
          if (live.kind !== 'human' || live.author !== event.author || live.time !== event.time || live.text !== event.text) {
            throw new ReflectError('INVALID_EVIDENCE', 'The stored decision message no longer matches Raft.');
          }
          authorizeRuleAuthor(live.author, this.run);
          verified.add(event.id);
        },
      } : undefined);
    } finally {
      store.close();
    }
  }

  instant(header: string, command: string, input: unknown, now = Date.now()) {
    if (command !== 'context' && command !== 'submit') throw new ReflectError('USAGE', 'Use instant context or submit.');
    const args = object(input);
    fields(args, command === 'submit' ? ['changes'] : [], command === 'context' ? ['after'] : []);
    const { target, row, scope } = projectDelivery(this.root, this.identity, header, this.run, now, 'instant');
    authorizeRuleAuthor(row.author, this.run);
    const known = this.catalog.source(target);
    if (known && (known.scope !== scope.id || known.gap)) {
      throw new ReflectError('SCOPE_UNAVAILABLE', 'Refresh must restore the previously unavailable source.');
    }
    const store = this.store(target, scope.id);
    try {
      if (command === 'context') {
        const after = args.after === undefined ? null : string(args.after, 160);
        const day = new Date(now).toISOString().slice(0, 10);
        return { replyTarget: target, context: store.judgmentContextPage(day, after) };
      }
      const result = store.instant(row, args.changes, scope.channelId);
      this.catalog.register({ target, scope: scope.id, visibility: scope.visibility, anchor: row.id,
        checked: new Date().toISOString(), gap: null });
      return { replyTarget: target, ...result };
    } finally {
      store.close();
    }
  }

  private availableRules(context: ProjectDelivery, day: string, scenario: Scenario, ref: string | null) {
    const { channelId, parent } = context;
    const candidates = this.catalog.sources().filter((source) =>
      source.visibility === 'public' && (source.target === parent || source.target.startsWith(parent + ':')));
    let generation: number | null = null;
    const gaps = new Set<string>();
    if (!candidates.length) gaps.add('NO_CATALOG_COVERAGE');
    const rules = candidates.flatMap((source) => {
      try {
        const { store, scope } = this.currentStore(source.target);
        try {
          if (scope.channelId !== channelId || scope.visibility !== 'public' || !scope.joined) {
            gaps.add('SOURCE_SCOPE_CHANGED');
            return [];
          }
          const checkpoint = store.sources()[0];
          if (checkpoint?.gap) gaps.add('SCOPE_UNAVAILABLE');
          if (!checkpoint?.fetched) gaps.add('SOURCE_NOT_SCANNED');
          generation = store.generation();
          return store.projectRules(day, channelId, scenario, ref);
        } finally {
          store.close();
        }
      } catch (error) {
        if (error instanceof ReflectError && error.code === 'SCOPE_UNAVAILABLE') {
          gaps.add(error.code);
          return [];
        }
        throw error;
      }
    });
    return { generation, rules, gaps: [...gaps] };
  }

  recall(header: string, command: string, input: unknown, now = Date.now()) {
    if (command !== 'index' && command !== 'detail') throw new ReflectError('USAGE', 'Use recall index or detail.');
    const args = object(input);
    const trace = randomUUID();
    let context: ProjectDelivery | undefined;
    let scenario: Scenario | null = null;
    let indexGeneration: number | null = null;
    let hasCoverageGap = false;
    try {
      fields(args, command === 'detail' ? ['ref'] : [], command === 'index' ? ['keyword', 'scenario'] : ['scenario']);
      scenario = args.scenario === undefined ? 'code-delivery' : recallScenario(args.scenario);
      const ref = command === 'detail' ? string(args.ref, 36) : null;
      if (ref && !uuid.test(ref)) throw new ReflectError('INVALID_INPUT', 'Expected a recall reference.');
      const keyword = args.keyword === undefined ? '' : string(args.keyword, 120).toLowerCase();
      context = projectDelivery(this.root, this.identity, header, this.run, now, 'recall');
      const { target, delivery } = context;
      const day = new Date(now).toISOString().slice(0, 10);
      const { generation, rules, gaps } = this.availableRules(context, day, scenario, ref);
      indexGeneration = generation;
      hasCoverageGap = gaps.length > 0;
      if (command === 'detail') {
        const rule = rules[0];
        if (!rule) {
          const reason = gaps.length ? ' Coverage gaps: ' + gaps.join(', ') + '.' : '';
          throw new ReflectError('RECALL_NOT_FOUND', 'The referenced revision is no longer available here.' + reason);
        }
        const evidence = rule.evidence.map((saved) => {
          const live = readAnchor(saved.source, saved.id, this.run).rows[0];
          if (live.time !== saved.time || live.author !== saved.author || live.text !== saved.text) {
            throw new ReflectError('RECALL_EVIDENCE_CHANGED', 'The rule evidence no longer matches Raft.');
          }
          return { id: live.id, source: live.source, time: live.time, author: live.author, text: live.text };
        });
        this.catalog.audit(trace, target, delivery, command, scenario, generation, 1, rule.ref, rule.version, 'hit');
        return { replyTarget: target, trace, coverageGaps: gaps, rule: { ...rule, evidence } };
      }
      const matches = rules.filter((rule) =>
        [rule.title, rule.hint].some((value) => value.toLowerCase().includes(keyword)));
      const items = matches.slice(0, 20).map(({ title, hint, scenario, ref }) => ({ title, hint, scenario, ref }));
      const outcome = items.length ? 'hit' : 'miss';
      this.catalog.audit(trace, target, delivery, command, scenario, generation, items.length, null, null,
        hasCoverageGap ? outcome + '_partial' : outcome);
      return { replyTarget: target, trace, items, coverageGaps: gaps, incomplete: hasCoverageGap, truncated: matches.length > items.length };
    } catch (error) {
      const status = errorInfo(error).code;
      this.catalog.audit(trace, context?.target ?? null, context?.delivery ?? null, command, scenario, indexGeneration, 0, null, null,
        hasCoverageGap ? status + '_PARTIAL' : status);
      throw new ReflectError(status, errorInfo(error).message + ' Recall trace: ' + trace + '.');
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
    if (!value || !command || !['judge', 'query', 'recall', 'instant'].includes(mode)) {
      throw new ReflectError('USAGE', 'Use automatic.ts refresh, judge TARGET COMMAND [JSON], query DELIVERY COMMAND [JSON], recall DELIVERY index|detail [JSON], or instant DELIVERY context|submit [JSON].');
    }
    const input = json === undefined ? {} : object(JSON.parse(json));
    if (command === 'activity') fields(input, []);
    if (mode === 'instant') {
      console.log(JSON.stringify(auto.instant(value, command, input)));
      return;
    }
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

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(JSON.stringify(errorInfo(error)));
    process.exitCode = 1;
  }
}
