import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { date, fields, includesSource, integer, object, ReflectError, scopeId, string, uuid } from './config.ts';
import type { Binding } from './config.ts';
import type { Evidence, SourceScan } from './raft.ts';

type Source = { source: string; fetched: number; judged: number; checked_at: string | null; judged_at: string | null; gap: string | null; anchor: string | null };
type Revision = { key: string; version: number; value: string | null; effective: string; reason: string; action: string; created: string; evidence: string; batch: string };
export type Scenario = 'code-delivery' | 'task-planning';
type ProjectRule = { title: string; hint: string; scenario: Scenario };
type RuleReceipt = { key: string; version: number; ref: string | null };
export type ProjectWrite = { channelId: string; authorize: (event: Evidence, requiresPilot: boolean) => void };

export function recallScenario(value: unknown): Scenario {
  if (value === 'code-delivery' || value === 'task-planning') return value;
  return fail('INVALID_INPUT', 'Expected the code-delivery or task-planning scenario.');
}

type Decision = { action: 'observe' | 'exception'; key: string | null; reason: string; evidence: string[] }
  | { action: 'set' | 'disable'; key: string; value: string | null; effective: string; base: number; reason: string; evidence: string[]; rule?: ProjectRule };
type Receipt = { batch: string; revisions: { key: string; version: number }[] };

const create = `
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, generation INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scopes (scope TEXT PRIMARY KEY, project TEXT NOT NULL, conversation TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  scope TEXT NOT NULL REFERENCES scopes(scope), source TEXT NOT NULL, fetched INTEGER NOT NULL DEFAULT 0,
  judged INTEGER NOT NULL DEFAULT 0, checked_at TEXT, judged_at TEXT, gap TEXT, anchor TEXT, PRIMARY KEY(scope,source)
);
CREATE TABLE IF NOT EXISTS evidence (
  scope TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, seq INTEGER NOT NULL,
  time TEXT NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  PRIMARY KEY(scope,id), UNIQUE(scope,source,seq), FOREIGN KEY(scope,source) REFERENCES sources(scope,source)
);
CREATE TABLE IF NOT EXISTS batches (scope TEXT PRIMARY KEY REFERENCES scopes(scope), token TEXT NOT NULL, ids TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (
  scope TEXT NOT NULL REFERENCES scopes(scope), token TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY(scope,token)
);
CREATE TABLE IF NOT EXISTS revisions (
  scope TEXT NOT NULL REFERENCES scopes(scope), key TEXT NOT NULL, version INTEGER NOT NULL, value TEXT,
  effective TEXT NOT NULL, reason TEXT NOT NULL, action TEXT NOT NULL, created TEXT NOT NULL,
  evidence TEXT NOT NULL, batch TEXT NOT NULL, PRIMARY KEY(scope,key,version)
);
CREATE TABLE IF NOT EXISTS project_rules (
  scope TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, ref TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL, title TEXT NOT NULL, hint TEXT NOT NULL, scenario TEXT NOT NULL,
  PRIMARY KEY(scope,key,version), FOREIGN KEY(scope,key,version) REFERENCES revisions(scope,key,version)
);
CREATE TABLE IF NOT EXISTS instant_events (
  scope TEXT NOT NULL, evidence_id TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL,
  PRIMARY KEY(scope,evidence_id,key),
  FOREIGN KEY(scope,evidence_id) REFERENCES evidence(scope,id),
  FOREIGN KEY(scope,key,version) REFERENCES revisions(scope,key,version)
);
CREATE INDEX IF NOT EXISTS instant_events_revision ON instant_events(scope,key,version);
CREATE INDEX IF NOT EXISTS project_rules_channel ON project_rules(channel_id,scenario);
CREATE TABLE IF NOT EXISTS observations (
  scope TEXT NOT NULL REFERENCES scopes(scope), batch TEXT NOT NULL, position INTEGER NOT NULL,
  key TEXT, action TEXT NOT NULL, reason TEXT NOT NULL, evidence TEXT NOT NULL, created TEXT NOT NULL,
  PRIMARY KEY(scope,batch,position)
);
`;

function fail(code: string, message: string): never {
  throw new ReflectError(code, message);
}

export function workspaceDirectory(workspace: string, ...parts: string[]) {
  let path = workspace;
  for (const part of parts) {
    path = join(path, part);
    mkdirSync(path, { mode: 0o700, recursive: true });
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
      fail('WORKSPACE_PATH', 'Memory and export directories must be within the bound workspace.');
    }
  }
  return path;
}

export function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function projectRule(value: unknown): ProjectRule {
  const rule = object(value);
  fields(rule, ['title', 'hint', 'scenario']);
  return { title: string(rule.title, 80), hint: string(rule.hint, 160), scenario: recallScenario(rule.scenario) };
}

function decisions(value: unknown, projectRuleChannel: string | undefined): Decision[] {
  if (!Array.isArray(value) || !value.length || value.length > 25) fail('INVALID_INPUT', 'Provide 1–25 decisions.');
  return value.map((raw) => {
    const row = object(raw);
    const reason = string(row.reason);
    if (!Array.isArray(row.evidence) || !row.evidence.length || row.evidence.length > 50 ||
        !row.evidence.every((id) => typeof id === 'string' && uuid.test(id)) ||
        new Set(row.evidence).size !== row.evidence.length) {
      fail('INVALID_INPUT', 'Use distinct full evidence IDs from the configured scope.');
    }
    const evidence: string[] = row.evidence;
    if (row.action === 'observe' || row.action === 'exception') {
      fields(row, ['action', 'reason', 'evidence'], ['key']);
      return { action: row.action, key: row.key === undefined ? null : string(row.key, 160), reason, evidence };
    }
    return { ...change(row, projectRuleChannel), effective: date(row.effective), evidence };
  });
}

function change(row: Record<string, unknown>, projectRuleChannel: string | undefined, instant = false):
  Omit<Extract<Decision, { base: number }>, 'effective' | 'evidence'> {
  const action = row.action;
  if (action !== 'set' && action !== 'disable') fail('INVALID_INPUT', 'Unknown rule change.');
  fields(row, ['action', 'key', 'base', 'reason', ...(instant ? [] : ['effective', 'evidence']),
    ...(row.action === 'set' ? (instant ? ['value', 'rule'] : ['value']) : [])],
    !instant && row.action === 'set' && projectRuleChannel ? ['rule'] : []);
  return {
    action, key: string(row.key, 160), value: row.action === 'set' ? string(row.value) : null,
    base: integer(row.base), reason: string(row.reason),
    ...(Object.hasOwn(row, 'rule') ? { rule: projectRule(row.rule) } : {}),
  };
}

export class Store {
  db: DatabaseSync;
  binding: Binding;
  scope: string;

  constructor(binding: Binding) {
    this.binding = binding;
    this.scope = scopeId(binding);
    const path = join(workspaceDirectory(binding.workspace, 'memory'), 'reflect.sqlite');
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      if (!fstatSync(fd).isFile()) fail('WORKSPACE_PATH', 'Expected a regular SQLite file.');
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      this.transaction(() => {
        this.db.exec(create);
        const id = JSON.stringify([binding.identity.agentId, binding.identity.serverId]);
        this.db.prepare('INSERT OR IGNORE INTO settings VALUES (1,?,0)').run(id);
        const actual = this.one<{ binding: string }>('SELECT binding FROM settings WHERE id=1');
        if (actual?.binding !== id) fail('IDENTITY_MISMATCH', 'Database belongs to another Raft identity.');
        const inserted = this.db.prepare('INSERT OR IGNORE INTO scopes VALUES (?,?,?)')
          .run(this.scope, binding.project, binding.conversation);
        if (Number(inserted.changes)) this.changed();
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  transaction<T>(operation: () => T, mode: 'DEFERRED' | 'IMMEDIATE' = 'IMMEDIATE'): T {
    this.db.exec('BEGIN ' + mode);
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  generation() {
    return this.one<{generation: number}>('SELECT generation FROM settings WHERE id=1')!.generation;
  }

  private changed() {
    this.db.exec('UPDATE settings SET generation=generation+1 WHERE id=1');
  }

  sources(scope = this.scope) {
    return this.all<Source>('SELECT source,fetched,judged,checked_at,judged_at,gap,anchor FROM sources WHERE scope=? ORDER BY source', scope);
  }

  import(scan: SourceScan) {
    if (!includesSource(this.binding, scan.source)) fail('OUT_OF_SCOPE', 'Source is outside the authorized conversation.');
    return this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO sources(scope,source) VALUES (?,?)').run(this.scope, scan.source);
      const source = this.one<Source>('SELECT * FROM sources WHERE scope=? AND source=?', this.scope, scan.source)!;
      if (source.fetched !== scan.from || (source.checked_at && source.checked_at > scan.checkedAt)) {
        fail('SCAN_CONFLICT', 'Another refresh advanced this source. Run refresh again.');
      }
      let last = scan.from;
      let anchor = source.anchor;
      for (const row of scan.evidence) {
        if (scan.gap || row.source !== scan.source || !uuid.test(row.id) || row.seq <= last || row.seq > scan.through) {
          fail('INVALID_SCAN', 'Source scan is invalid or incomplete.');
        }
        this.insertEvidence(row);
        anchor = row.id;
        last = row.seq;
      }
      if (last !== scan.through) fail('INVALID_SCAN', 'Source scan ended before its cursor.');
      this.db.prepare('UPDATE sources SET fetched=?, checked_at=?, gap=?, anchor=? WHERE scope=? AND source=?').run(
        scan.through, scan.checkedAt, scan.gap, anchor, this.scope, scan.source,
      );
      if (scan.gap) {
        const batch = this.pending();
        if (batch?.ids.some((id) => this.evidence(id, this.scope, true)?.source === scan.source)) {
          this.db.prepare('DELETE FROM batches WHERE scope=?').run(this.scope);
        }
      }
      this.changed();
    });
  }

  private insertEvidence(row: Evidence) {
    const inserted = this.db.prepare('INSERT INTO evidence VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(scope,id) DO NOTHING').run(
      this.scope, row.id, row.source, row.seq, row.time, row.author, row.kind, row.text,
    );
    if (inserted.changes) return row;
    const stored = this.evidence(row.id, this.scope, true);
    if (!stored || stored.source !== row.source || stored.seq !== row.seq || stored.time !== row.time ||
        stored.author !== row.author || stored.kind !== row.kind) {
      fail('EVIDENCE_CONFLICT', 'The imported message identity conflicts with stored evidence.');
    }
    return stored;
  }

  private pending() {
    const row = this.one<{ token: string; ids: string }>('SELECT token,ids FROM batches WHERE scope=?', this.scope);
    return row ? { token: row.token, ids: JSON.parse(row.ids) as string[] } : null;
  }

  evidence(id: string, scope = this.scope, includeUnavailable = false) {
    return this.one<Evidence>(`
      SELECT e.id,e.source,e.seq,e.time,e.author,e.kind,e.text FROM evidence e
      JOIN sources s USING(scope,source) WHERE e.scope=? AND e.id=? AND (s.gap IS NULL OR ?)
    `, scope, id, Number(includeUnavailable));
  }

  private nextBatch() {
    const pending = this.pending();
    if (pending) return { batch: pending.token, evidence: pending.ids.map((id) => this.evidence(id)) };
    const page = this.all<Evidence>(`
      SELECT e.id,e.source,e.seq,e.time,e.author,e.kind,e.text FROM evidence e
      JOIN sources s USING(scope,source)
      WHERE e.scope=? AND e.seq>s.judged AND e.seq<=s.fetched AND s.gap IS NULL ORDER BY e.seq,e.id LIMIT 25
    `, this.scope);
    if (!page.length) return { batch: null, evidence: [] };
    const batch = randomUUID();
    this.db.prepare('INSERT INTO batches VALUES (?,?,?)').run(this.scope, batch, JSON.stringify(page.map((row) => row.id)));
    return { batch, evidence: page };
  }

  activity() {
    return this.transaction(() => this.nextBatch());
  }

  private judgmentContext(day: string, after: string | null) {
    const heads = this.all<Revision>(`
      SELECT * FROM revisions r WHERE scope=? AND (? IS NULL OR key>?) AND NOT EXISTS (
        SELECT 1 FROM revisions n WHERE n.scope=r.scope AND n.key=r.key AND n.version>r.version
      ) ORDER BY key LIMIT 21
    `, this.scope, after, after);
    const rows = heads.slice(0, 20).flatMap((head) => {
      const headEvidence = this.references(JSON.parse(head.evidence), this.scope);
      if (!headEvidence) return [];
      const effective = this.one<Revision>(`
        SELECT * FROM revisions r WHERE scope=? AND key=? AND effective<=?
        AND r.version >= COALESCE((
          SELECT MAX(i.version) FROM instant_events i JOIN revisions v USING(scope,key,version)
          WHERE i.scope=r.scope AND i.key=r.key AND v.effective<=?
        ),0)
        ORDER BY effective DESC, version DESC LIMIT 1
      `, this.scope, head.key, day, day);
      const evidence = effective ? this.references(JSON.parse(effective.evidence), this.scope) : null;
      const rule = effective && this.one<ProjectRule>(
        'SELECT title,hint,scenario FROM project_rules WHERE scope=? AND key=? AND version=?',
        this.scope, effective.key, effective.version,
      );
      return [{
        key: head.key,
        base: head.version,
        headEvidence: headEvidence.map((item) => item.id),
        effective: effective && evidence ? {
          version: effective.version,
          day: effective.effective,
          active: effective.value !== null,
          summary: effective.value?.slice(0, 250) ?? null,
          evidence: evidence.map((item) => item.id),
          rule: rule ? { ...rule } : null,
        } : null,
      }];
    });
    return { asOf: day, rows, next: heads.length > 20 ? heads[19].key : null };
  }

  judgmentActivity(day: string) {
    return this.transaction(() => {
      const batch = this.nextBatch();
      const processed = batch.evidence.flatMap((row) => row ? this.all<{ evidence_id: string; key: string; version: number }>(
        'SELECT evidence_id,key,version FROM instant_events WHERE scope=? AND evidence_id=? ORDER BY key', this.scope, row.id,
      ) : []);
      return { ...batch, processed, context: this.judgmentContext(day, null) };
    });
  }

  judgmentContextPage(day: string, after: string | null) {
    return this.transaction(() => this.judgmentContext(day, after), 'DEFERRED');
  }

  private latest(key: string) {
    return this.one<Revision>('SELECT * FROM revisions WHERE scope=? AND key=? ORDER BY version DESC LIMIT 1', this.scope, key);
  }

  private existingReceipt<T>(token: string, payload: string) {
    const receipt = this.one<{payload: string; result: string}>('SELECT payload,result FROM receipts WHERE scope=? AND token=?', this.scope, token);
    if (!receipt) return;
    if (receipt.payload !== payload) fail('REPLAY_MISMATCH', 'This request ID was already committed with a different payload.');
    return JSON.parse(receipt.result) as T;
  }

  private saveReceipt(token: string, payload: string, result: unknown) {
    this.db.prepare('INSERT INTO receipts VALUES (?,?,?,?)').run(this.scope, token, payload, JSON.stringify(result));
    this.changed();
  }

  private appendRevision(token: string, decision: Extract<Decision, { base: number }>,
    head: Revision | undefined, channelId: string | undefined, now: string) {
    if ((head?.version ?? 0) !== decision.base) fail('VERSION_CONFLICT', 'Reload memory and use the latest base version.');
    if (head && !this.references(JSON.parse(head.evidence), this.scope)) {
      fail('OUT_OF_SCOPE', 'The current revision has unavailable evidence.');
    }
    if (decision.action === 'disable' && !head) fail('INVALID_INPUT', 'Only an existing decision can be disabled.');
    const { key } = decision;
    const version = decision.base + 1;
    const ref = decision.rule && channelId ? randomUUID() : null;
    this.db.prepare('INSERT INTO revisions VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      this.scope, key, version, decision.value, decision.effective, decision.reason,
      decision.action, now, JSON.stringify(decision.evidence), token,
    );
    if (ref && decision.rule && channelId) {
      this.db.prepare('INSERT INTO project_rules VALUES (?,?,?,?,?,?,?,?)').run(
        this.scope, key, version, ref, channelId, decision.rule.title, decision.rule.hint, decision.rule.scenario,
      );
    }
    return { key, version, ref };
  }

  private projectKey(key: string, channelId: string) {
    return this.one('SELECT 1 FROM project_rules WHERE scope=? AND key=? AND channel_id=? LIMIT 1', this.scope, key, channelId);
  }

  private isPilotKey(key: string) {
    return this.one(`SELECT 1 FROM instant_events WHERE scope=? AND key=?
      UNION ALL SELECT 1 FROM project_rules WHERE scope=? AND key=? AND scenario='task-planning' LIMIT 1`,
    this.scope, key, this.scope, key);
  }

  private latestEvidence(rows: Evidence[], source: string) {
    return rows.filter((row) => row.source === source).reduce<Evidence | undefined>(
      (latest, row) => !latest || row.seq > latest.seq ? row : latest, undefined,
    );
  }

  private eventRevision(key: string, event: Evidence) {
    return this.one<RuleReceipt>(`
      SELECT r.key,r.version,p.ref FROM revisions r
      LEFT JOIN project_rules p USING (scope,key,version)
      WHERE r.scope=? AND r.key=? AND EXISTS(SELECT 1 FROM json_each(r.evidence) WHERE value=?)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(r.evidence) AS cited JOIN evidence e ON e.scope=r.scope AND e.id=cited.value
        WHERE e.source=? AND e.seq>?
      ) ORDER BY r.version DESC LIMIT 1
    `, this.scope, key, event.id, event.source, event.seq);
  }

  private staleEvent(head: Revision | undefined, event: Evidence) {
    if (!head) return false;
    const previous = this.references(JSON.parse(head.evidence), this.scope);
    if (!previous) fail('OUT_OF_SCOPE', 'The current revision has unavailable evidence.');
    const last = this.latestEvidence(previous, event.source);
    return last !== undefined && last.seq > event.seq;
  }

  instant(row: Evidence, input: unknown, channelId: string) {
    if (row.source !== this.binding.conversation || row.kind !== 'human' || !uuid.test(row.id)) {
      fail('INVALID_EVIDENCE', 'Immediate rules require a verified human message in this exact source.');
    }
    if (!Array.isArray(input) || !input.length || input.length > 25) fail('INVALID_INPUT', 'Provide 1–25 rule changes.');
    const list = input.map((value) => change(object(value), channelId, true));
    if (new Set(list.map(({ key }) => key)).size !== list.length) fail('INVALID_INPUT', 'Use a distinct key for each rule.');
    return this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO sources(scope,source) VALUES (?,?)').run(this.scope, row.source);
      const source = this.sources()[0];
      if (source.gap) fail('SCOPE_UNAVAILABLE', 'Refresh must restore the previously unavailable source.');
      const stored = this.insertEvidence(row);
      if (stored.text !== row.text) fail('EVIDENCE_CONFLICT', 'The message body changed after import.');
      const now = new Date().toISOString();
      let written = false;
      const changes = list.map((item) => {
        const head = this.latest(item.key);
        const project = this.projectKey(item.key, channelId);
        if (head && !project) fail('RULE_KEY_CONFLICT', 'Use a new key or the key of a rule in this project source.');
        const prior = this.eventRevision(item.key, row);
        if (prior) return { ...prior, status: 'already-recorded' as const };
        if (this.staleEvent(head, row)) fail('STALE_RULE_EVENT', 'A newer message already changed this rule.');
        const receipt = this.appendRevision(row.id,
          { ...item, effective: row.time.slice(0, 10), evidence: [row.id] }, head, channelId, now);
        this.db.prepare('INSERT INTO instant_events VALUES (?,?,?,?)')
          .run(this.scope, row.id, receipt.key, receipt.version);
        written = true;
        return { ...receipt, status: 'recorded' as const };
      });
      if (written) this.changed();
      return { evidence: row, changes };
    });
  }

  submit(token: string, input: unknown, projectWrite?: ProjectWrite, acknowledged: string[] = []): Receipt {
    const projectRuleChannel = projectWrite?.channelId;
    const list = Array.isArray(input) && !input.length ? [] : decisions(input, projectRuleChannel);
    const payload = JSON.stringify(acknowledged.length ? { list, acknowledged } : list);
    return this.transaction(() => {
      const replay = this.existingReceipt<Receipt>(token, payload);
      if (replay) return replay;
      const batch = this.pending();
      if (!batch || batch.token !== token) fail('STALE_BATCH', 'Reload activity and judge the new batch.');
      const covered = new Set(acknowledged);
      for (const id of covered) {
        if (!batch.ids.includes(id) || !this.one(
          'SELECT 1 FROM instant_events WHERE scope=? AND evidence_id=? LIMIT 1', this.scope, id,
        )) fail('INVALID_INPUT', 'Acknowledge only messages with immediate judgments in this batch.');
      }
      if (!list.length && !covered.size) fail('INVALID_INPUT', 'Provide a decision for the batch.');
      const revisions: Receipt['revisions'] = [];
      const now = new Date().toISOString();
      for (const [position, decision] of list.entries()) {
        const refs = this.references(decision.evidence, this.scope);
        if (!refs || !decision.evidence.some((id) => batch.ids.includes(id))) {
          fail('OUT_OF_SCOPE', 'Each decision must cite available evidence in this scope and cite this batch.');
        }
        for (const id of decision.evidence) covered.add(id);
        const evidence = JSON.stringify(decision.evidence);
        switch (decision.action) {
          case 'observe':
          case 'exception':
            this.db.prepare('INSERT INTO observations VALUES (?,?,?,?,?,?,?,?)').run(
              this.scope, token, position, decision.key, decision.action, decision.reason, evidence, now,
            );
            break;
          case 'set':
          case 'disable': {
            if (refs.some((row) => row.kind !== 'human' && row.kind !== 'agent')) {
              fail('INVALID_EVIDENCE', 'Durable decisions require human or agent messages.');
            }
            const head = this.latest(decision.key);
            const established = projectRuleChannel && this.projectKey(decision.key, projectRuleChannel);
            const managed = this.isPilotKey(decision.key);
            if (decision.rule || established || managed) {
              const event = this.latestEvidence(refs, this.binding.conversation);
              if (!event || !batch.ids.includes(event.id)) {
                fail('INVALID_EVIDENCE', 'A project change requires the latest evidence from the exact source and current batch.');
              }
              if (this.eventRevision(decision.key, event) || this.staleEvent(head, event)) break;
              if (event.kind !== 'human') fail('INVALID_EVIDENCE', 'A project change requires an explicit human decision.');
              const requiresPilot = Boolean(managed || decision.rule?.scenario === 'task-planning');
              if (requiresPilot && !projectWrite) fail('SCOPE_DENIED', 'This rule requires the active project pilot.');
              projectWrite?.authorize(event, requiresPilot);
              if (managed && decision.action === 'set' && !decision.rule) {
                fail('INVALID_INPUT', 'Supply project metadata for the new rule version.');
              }
            }
            const { key, version } = this.appendRevision(token, decision, head, projectRuleChannel, now);
            revisions.push({ key, version });
            break;
          }
        }
      }
      if (batch.ids.some((id) => !covered.has(id))) fail('INCOMPLETE_BATCH', 'Judge every message in the frozen batch.');
      for (const id of batch.ids) {
        const row = this.evidence(id);
        if (!row) fail('OUT_OF_SCOPE', 'Batch evidence is no longer readable.');
        this.db.prepare('UPDATE sources SET judged=max(judged,?), judged_at=? WHERE scope=? AND source=?').run(row.seq, now, this.scope, row.source);
      }
      this.db.prepare('DELETE FROM batches WHERE scope=?').run(this.scope);
      const result = { batch: token, revisions };
      this.saveReceipt(token, payload, result);
      return result;
    });
  }

  revert(token: string, key: string, base: number, reason: string) {
    const payload = JSON.stringify({ key, base, reason });
    return this.transaction(() => {
      const replay = this.existingReceipt<{key: string; version: number}>(token, payload);
      if (replay) return replay;
      const head = this.latest(key);
      if (!head || head.version !== base) fail('VERSION_CONFLICT', 'Reload memory before withdrawing the latest version.');
      const before = this.one<Revision>(`
        SELECT * FROM revisions WHERE scope=? AND key=? AND version<? AND effective<=?
        ORDER BY effective DESC,version DESC LIMIT 1
      `, this.scope, key, base, head.effective);
      const evidence = [...new Set<string>([
        ...JSON.parse(head.evidence), ...(before ? JSON.parse(before.evidence) : []),
      ])];
      if (!this.references(evidence, this.scope)) fail('OUT_OF_SCOPE', 'The withdrawal requires unavailable evidence.');
      const result = { key, version: base + 1 };
      this.db.prepare('INSERT INTO revisions VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        this.scope, key, result.version, before?.value ?? null, head.effective, reason,
        'revert', new Date().toISOString(), JSON.stringify(evidence), token,
      );
      this.saveReceipt(token, payload, result);
      return result;
    });
  }

  private references(ids: string[], scope: string) {
    const rows: Evidence[] = [];
    for (const id of ids) {
      const row = this.evidence(id, scope);
      if (!row) return null;
      rows.push(row);
    }
    return rows;
  }

  private revisionView(row: Revision, scope: string) {
    const evidence = this.references(JSON.parse(row.evidence), scope);
    if (!evidence) return null;
    return { key: row.key, version: row.version, value: row.value, effective: row.effective,
      action: row.action, reason: row.reason, created: row.created, evidence };
  }

  private current(day: string, scope: string) {
    const heads = this.all<Revision>(`
      SELECT * FROM revisions r WHERE scope=? AND NOT EXISTS (
        SELECT 1 FROM revisions n WHERE n.scope=r.scope AND n.key=r.key AND n.version>r.version
      ) ORDER BY key
    `, scope);
    const current = this.all<Revision>(`
      WITH effective AS (
        SELECT * FROM revisions r WHERE scope=? AND effective<=?
        AND r.version >= COALESCE((
          SELECT MAX(i.version) FROM instant_events i JOIN revisions v USING(scope,key,version)
          WHERE i.scope=r.scope AND i.key=r.key AND v.effective<=?
        ),0)
      )
      SELECT * FROM effective r WHERE NOT EXISTS (
        SELECT 1 FROM effective n WHERE n.key=r.key
        AND (n.effective>r.effective OR (n.effective=r.effective AND n.version>r.version))
      ) ORDER BY key
    `, scope, day, day);
    const available = heads.filter((row) => this.revisionView(row, scope));
    const keys = new Set(available.map((row) => row.key));
    return {
      asOf: day,
      heads: available.map((row) => ({ key: row.key, base: row.version })),
      decisions: current.filter((row) => keys.has(row.key) && row.value !== null).flatMap((row) => {
        const view = this.revisionView(row, scope);
        return view ? [view] : [];
      }),
    };
  }

  memory(day: string) {
    return this.transaction(() => this.current(day, this.scope), 'DEFERRED');
  }

  projectRules(day: string, channelId: string, scenario: Scenario, ref: string | null) {
    return this.transaction(() => {
      const definitions = this.all<ProjectRule & { ref: string; key: string; version: number }>(`
        SELECT ref,key,version,title,hint,scenario FROM project_rules
        WHERE scope=? AND channel_id=? AND scenario=? AND (? IS NULL OR ref=?)
        ORDER BY key, version DESC
      `, this.scope, channelId, scenario, ref, ref);
      if (!definitions.length) return [];
      const current = new Map(this.current(day, this.scope).decisions.map((row) => [row.key, row]));
      return definitions.flatMap((rule) => {
        const decision = current.get(rule.key);
        if (!decision || decision.version !== rule.version) return [];
        const { title, hint, scenario, ref } = rule;
        return [{
          title, hint, scenario, ref,
          version: decision.version, value: decision.value, effective: decision.effective,
          evidence: decision.evidence.map(({ id, source, time, author, text }) => ({ id, source, time, author, text })),
        }];
      });
    }, 'DEFERRED');
  }

  private historyView(scope: string, key: string | null, limit: number | null) {
    const revisions = this.all<Revision>(`
      SELECT * FROM revisions WHERE scope=? AND (? IS NULL OR key=?) ORDER BY created DESC,rowid DESC LIMIT ?
    `, scope, key, key, limit ?? -1).flatMap((row) => {
      const view = this.revisionView(row, scope);
      return view ? [view] : [];
    });
    const observations = this.all<{ key: string | null; action: string; reason: string; evidence: string; created: string }>(`
      SELECT key,action,reason,evidence,created FROM observations WHERE scope=? AND (? IS NULL OR key=?)
      ORDER BY created DESC,rowid DESC LIMIT ?
    `, scope, key, key, limit ?? -1).flatMap((row) => {
      const evidence = this.references(JSON.parse(row.evidence), scope);
      return evidence ? [{ ...row, evidence }] : [];
    });
    return { revisions, observations };
  }

  history(key: string | null) {
    return this.transaction(() => this.historyView(this.scope, key, null), 'DEFERRED');
  }

  overview(day: string) {
    return this.transaction(() => ({
      generation: this.generation(),
      projects: this.all<{scope: string; project: string; conversation: string}>(
        'SELECT * FROM scopes ORDER BY project,conversation',
      ).map((row) => ({
        ...row, ...this.current(day, row.scope), ...this.historyView(row.scope, null, 12), sources: this.sources(row.scope),
      })),
    }), 'DEFERRED');
  }
}
