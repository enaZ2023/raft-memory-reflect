import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Store } from '../store.ts';
import test from 'node:test';
import { AutomaticReflect } from '../automatic.ts';
import { ReflectError } from '../config.ts';
import { channel, day, fakeRaft, id, identity, message, otherChannel, thread } from '../examples/scenario.ts';
import type { Evidence, Run } from '../raft.ts';

const task = channel + ':#7';
const sensitive = 'HARBOR-REVIEW-PRIVATE';
const now = Date.parse('2026-12-04T09:31:00Z');

function fixture(rows: Evidence[], denied = new Set<string>()): Run {
  const raft = fakeRaft(rows, denied);
  return (args) => {
    const [family, command, target] = args;
    if (family === 'profile') return '## Profile\n\n- Type: agent\n- Handle: @test-agent\n';
    if (family === 'message' && command === 'search' && args.includes('--sender')) {
      return 'Filtered message results (2 results)\n\n' +
        rows.filter(r => r.author === '@test-agent' && !r.source.includes(':#')).map(r =>
          '<result ref="msg:' + r.id + '">\nSource: ' + (r.source.includes(':') ? 'thread:' : 'channel:') +
          r.source.slice(1) + '\nSender: test-agent (agent)\n</result>').join('\n\n');
    }
    if (family === 'thread') return 'No followed threads.';
    if (family === 'task' && command === 'list') {
      if (target === '--following') return '## Task conversations you follow on this server (1)\n\n- ' + task + ' "Trial" [in_progress]\n';
      return '## My assigned tasks on this server (status=all)\n\n';
    }
    if (family === 'task' && command === 'view') {
      const entry = rows.find(r => r.source === target);
      if (!entry) return '## Task ' + target + '\n\nDiscussion (latest 0, oldest first):';
      return '## Task ' + target + '\n\nDiscussion (latest 1, oldest first):\n- [msg=' + entry.id.slice(0, 8) + ' seq=12 type=human] @tester: note';
    }
    if (family === 'task' && command === 'read') {
      const requested = args[4];
      const id = rows.find(r => r.source === target && r.id.startsWith(requested))?.id ?? requested;
      return raft(['message', 'read', '--target', target, '--around', id, '--limit', args[6]])
        .replace('Around: ' + id + '.', 'Around: ' + requested + '.');
    }
    return raft(args);
  };
}

function delivery(row: Evidence) {
  return '[target=' + row.source + ' msg=' + row.id + ' time=' + row.time.replace('T', ' ') + ' type=' + row.kind + ']';
}

test('participation discovers a new thread and a task, refreshes exactly once, and fails closed on rights loss', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-auto-test-')));
  t.after(() => rmSync(root, { recursive: true }));
  // Every row gets a distinct short prefix; Raft uses these for task discussion anchors.
  const row = (target: string, seq: number, body: string, author?: string) => ({
    ...message(target, seq, body, author), id: (0xa0000000 + seq).toString(16) + '-0000-4000-8000-000000000000',
  });
  const first = row(channel, 10, 'The Atlas review is Friday.');
  const marker = row(otherChannel, 20, sensitive);
  const query = row(channel, 25, 'When is the review?');
  const rows = [first, row(channel, 11, 'Acknowledged', '@test-agent'), marker,
    row(otherChannel, 21, 'Acknowledged', '@test-agent'), row(task, 12, 'Task notes'), query];
  const denied = new Set<string>();
  const auto = new AutomaticReflect(root, fixture(rows, denied));
  const judge = (target: string, evidence: Evidence, value: string, base: number) => {
    const batch = auto.judge(target, 'activity', {}) as { batch: string; evidence: Evidence[] };
    assert.ok(batch.batch);
    auto.judge(target, 'submit', { batch: batch.batch, decisions: [{ action: 'set', key: 'review',
      reason: 'Explicit decision', value, base, effective: '2026-12-04', evidence: [evidence.id] },
      ...batch.evidence.filter(r => r.id !== evidence.id)
        .map(r => ({ action: 'observe', reason: 'Context', evidence: [r.id] }))] });
  };
  try {
    const initial = auto.refresh();
    assert.deepEqual(initial.sources.map(r => r.target), [channel, otherChannel, task]);
    assert.ok(initial.sources.every(r => r.gap === null));
    judge(channel, first, 'Friday', 0);
    judge(otherChannel, marker, sensitive, 0);

    const correction = row(channel, 26, 'The Atlas review moves to Thursday.');
    const threadDecision = row(thread, 30, 'Use a separate thread workflow.');
    const threadQuery = row(thread, 32, 'What is the workflow?');
    rows.push(correction, threadDecision, row(thread, 31, 'Acknowledged', '@test-agent'), threadQuery);
    const second = auto.refresh();
    assert.equal(second.sources.find(r => r.target === channel)?.imported, 1);
    assert.equal(second.sources.find(r => r.target === thread)?.imported, 3);
    judge(channel, correction, 'Thursday', 1);
    judge(thread, threadDecision, 'Thread workflow', 0);
    const requested = auto.query(delivery(query), 'memory', { asOf: day }, now);
    assert.equal(requested.replyTarget, channel);
    assert.match(JSON.stringify(requested.data), /Thursday/);
    assert.doesNotMatch(JSON.stringify(requested.data), /HARBOR-REVIEW-PRIVATE|Thread workflow/);
    assert.match(JSON.stringify(auto.query(delivery(threadQuery), 'memory', { asOf: day }, now).data), /Thread workflow/);
    assert.throws(() => auto.query(delivery(query).replace(channel, otherChannel), 'memory', {}, now));
    assert.ok(auto.refresh().sources.every(r => r.imported === 0));

    denied.add(otherChannel);
    assert.throws(() => auto.query(delivery(marker), 'memory', {}, now), { code: 'SCOPE_UNAVAILABLE' });
    assert.ok(auto.refresh().sources.find(r => r.target === otherChannel)?.gap);
    assert.throws(() => auto.judge(otherChannel, 'activity', {}), { code: 'SCOPE_UNAVAILABLE' });
    const overview = join(root, '.reflect-auto', 'artifacts', 'memory-overview', 'index.html');
    assert.doesNotMatch(readFileSync(overview, 'utf8'), /HARBOR-REVIEW-PRIVATE/);
    denied.delete(otherChannel);
    const restored = auto.refresh().sources.find(r => r.target === otherChannel);
    assert.equal(restored?.gap, null);
    assert.equal(restored?.imported, 0);
    assert.match(readFileSync(overview, 'utf8'), /HARBOR-REVIEW-PRIVATE/);
  } finally {
    auto.close();
  }

  const reopened = new AutomaticReflect(root, fixture(rows));
  try {
    assert.match(JSON.stringify(reopened.query(delivery(query), 'memory', { asOf: day }, now).data), /Thursday/);
  } finally {
    reopened.close();
  }

  const wrongOwner: Run = (args) => args[0] === 'auth'
    ? fixture(rows)(args).replace(/"agentId":"[^"]+"/, '"agentId":"10000000-0000-4000-8000-000000000001"')
    : fixture(rows)(args);
  assert.throws(() => new AutomaticReflect(root, wrongOwner), (error) =>
    error instanceof ReflectError && error.code === 'IDENTITY_MISMATCH');
});

test('automated judgment compares a frozen batch against old decisions only from its own source', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-context-test-')));
  t.after(() => rmSync(root, { recursive: true }));
  const original = message(channel, 100, '以后 Atlas 项目的代码交付一律附 PR。');
  const rows = [original, message(channel, 101, '收到', '@test-agent'),
    message(otherChannel, 200, sensitive), message(otherChannel, 201, '收到', '@test-agent')];
  let auto = new AutomaticReflect(root, fixture(rows));
  const activity = (target: string) =>
    auto.judge(target, 'activity', {}) as ReturnType<Store['judgmentActivity']>;
  const commit = (target: string, batch: ReturnType<Store['judgmentActivity']>, decision: {evidence: string[]} & Record<string, unknown>) =>
    auto.judge(target, 'submit', { batch: batch.batch, decisions: [
      decision, ...batch.evidence.filter(row => row && !decision.evidence.includes(row.id)).map(row =>
        ({ action: 'observe', reason: 'Context', evidence: [row!.id] })),
    ] });
  const set = (base: number, value: string, evidence: Evidence) => ({
    action: 'set', key: 'delivery', base, value, effective: '2026-12-04',
    reason: 'Explicit ongoing rule', evidence: [evidence.id],
  });
  try {
    auto.refresh();
    commit(channel, activity(channel), set(0, '附 PR', original));
    commit(otherChannel, activity(otherChannel), set(0, sensitive, rows[2]));
  } finally {
    auto.close();
  }

  // A pre-P1 database has the same revision history without this additive table.
  const db = new DatabaseSync(join(root, '.reflect-auto', 'memory', 'reflect.sqlite'));
  db.exec('DROP TABLE IF EXISTS project_rules');
  db.close();
  auto = new AutomaticReflect(root, fixture(rows));
  try {
    const repeat = message(channel, 103, '还是要附 PR。');
    rows.push(repeat);
    auto.refresh();
    const repeated = activity(channel);
    assert.ok(repeated.context, 'The next batch needs existing same-source decisions');
    const [previous] = repeated.context.rows;
    assert.equal(previous.key, 'delivery');
    assert.equal(previous.base, 1);
    assert.equal(previous.effective?.summary, '附 PR');
    assert.deepEqual(previous.effective?.evidence, [original.id]);
    assert.equal(previous.effective?.rule, null);
    assert.doesNotMatch(JSON.stringify(repeated.context), /HARBOR-REVIEW-PRIVATE/);
    const observed = { action: 'observe', key: 'delivery', reason: 'Reaffirmation', evidence: [repeat.id] };
    assert.deepEqual(commit(channel, repeated, observed), commit(channel, repeated, observed));
    const oneOff = message(channel, 104, '只这次先发 commit。');
    rows.push(oneOff);
    auto.refresh();
    commit(channel, activity(channel), { ...observed, action: 'exception', evidence: [oneOff.id] });
    const correction = message(channel, 105, '以后交付附 PR 和最新 SHA。');
    rows.push(correction);
    auto.refresh();
    const pending = activity(channel);
    assert.equal(pending.context.rows[0].effective?.version, 1);
    assert.throws(() => commit(channel, pending, set(0, '附 PR 和最新 SHA', correction)), { code: 'VERSION_CONFLICT' });
    assert.equal(activity(channel).batch, pending.batch);
    const rule = { title: '代码交付', hint: '附 PR 和最新 SHA', scenario: 'code-delivery' };
    commit(channel, pending, { ...set(1, '附 PR 和最新 SHA', correction), rule });
    assert.deepEqual(activity(channel).context.rows[0].effective?.rule, rule);
    const history = auto.judge(channel, 'history', { key: 'delivery' }) as ReturnType<Store['history']>;
    assert.deepEqual(history.revisions.map(row => row.version), [2, 1]);
    assert.equal(history.observations.filter(row => row.action === 'exception').length, 1);
    assert.equal(activity(otherChannel).context.rows[0].effective?.summary, sensitive);
  } finally {
    auto.close();
  }
});

test('a new task recalls only effective project rules and rechecks permission before opening a reference', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-recall-test-')));
  t.after(() => rmSync(root, { recursive: true }));
  const getRow = (target: string, seq: number, text: string, kind = 'human') => ({
    ...message(target, seq, text), kind,
    id: (0xa1000000 + seq).toString(16) + '-0000-4000-8000-000000000000',
  });
  const source = getRow(thread, 10, '以后交付附 PR。');
  const deliveryA = getRow(task, 20, '改完，abc123', 'agent');
  const deliveryB = getRow(channel + ':#8', 21, '改完，deafbee', 'agent');
  const unrelated = getRow(otherChannel + ':#9', 22, '另一个项目的交付', 'agent');
  const privateRule = getRow(otherChannel, 30, sensitive);
  const rows = [source, { ...getRow(thread, 11, '收到', 'agent'), author: '@test-agent' },
    deliveryA, deliveryB, unrelated, privateRule,
    { ...getRow(otherChannel, 31, '收到', 'agent'), author: '@test-agent' }];
  const denied = new Set<string>();
  const raft = fixture(rows, denied);
  const appId = id(3000);
  let granted = true;
  let projectPublic = true;
  const run: Run = (args) => {
    if (args[0] === 'integration') return JSON.stringify({ ok: true, data: { mcpApps: [{
      id: appId, type: 'mcp', grant: granted ? 'granted' : 'revoked', state: granted ? 'ready' : 'login_required',
    }] } });
    const result = raft(args);
    if (args[0] === 'channel' && args[1] === 'info') {
      return (projectPublic ? result : result.replace('Visibility: public', 'Visibility: private')) + 'Joined: yes\n';
    }
    return result;
  };
  const auto = new AutomaticReflect(root, run);
  t.after(() => auto.close());
  const local = join(root, '.reflect-auto');
  const activeDelivery = delivery(deliveryA).replace(deliveryA.id, deliveryA.id.slice(0, 8));
  assert.throws(() => auto.recall(activeDelivery, 'index', {}, now), { code: 'RECALL_DISABLED' });
  writeFileSync(join(local, 'recall.json'), JSON.stringify({
    ...identity, appId, channelId: id(2000),
  }));
  auto.refresh();
  type Batch = ReturnType<Store['judgmentActivity']>;
  type IndexResult = { replyTarget: string; trace: string; incomplete: boolean; items: { title: string; hint: string; ref: string }[] };
  type DetailResult = { replyTarget: string; trace: string; rule: { version: number; value: string } };
  const index = (header = activeDelivery, keyword?: string) =>
    auto.recall(header, 'index', keyword ? { keyword } : {}, now) as IndexResult;
  const details = (ref: string, header = activeDelivery) =>
    auto.recall(header, 'detail', { ref }, now) as DetailResult;
  const judge = (row: Evidence, base: number, value: string) => {
    const batch = auto.judge(row.source, 'activity', {}) as Batch;
    auto.judge(row.source, 'submit', { batch: batch.batch, decisions: [
      { action: 'set', key: 'delivery', reason: 'Explicit durable project rule', value, base,
        effective: '2026-12-04', evidence: [row.id], rule: { title: '交付规则', hint: value, scenario: 'code-delivery' } },
      ...batch.evidence.filter(item => item && item.id !== row.id).map(item =>
        ({ action: 'observe', reason: 'Context', evidence: [item!.id] })),
    ] });
  };

  assert.deepEqual(index().items, []);
  judge(source, 0, '附 PR');
  judge(privateRule, 0, sensitive);
  const first = index(activeDelivery, 'PR');
  assert.equal(first.replyTarget, task);
  assert.equal(first.items.length, 1);
  assert.deepEqual(Object.keys(first.items[0]).sort(), ['hint', 'ref', 'scenario', 'title']);
  assert.equal(index(delivery(deliveryB)).replyTarget, channel + ':#8');
  assert.throws(() => index(delivery(unrelated)), { code: 'SCOPE_DENIED' });
  assert.throws(() => index(activeDelivery.replace(task, channel + ':#8')));
  assert.throws(() => auto.recall(activeDelivery, 'index', {}, now + 31 * 60_000), { code: 'SCOPE_DENIED' });
  const firstRef = first.items[0].ref;
  const opened = details(firstRef);
  assert.equal(opened.rule.value, '附 PR');
  assert.equal(opened.rule.version, 1);

  const correction = getRow(thread, 12, '以后交付附 PR 和最新 SHA。');
  rows.push(correction);
  auto.refresh();
  judge(correction, 1, '附 PR 和最新 SHA');
  assert.throws(() => details(firstRef), { code: 'RECALL_NOT_FOUND' });
  const currentRef = index().items[0].ref;
  assert.equal(details(currentRef).rule.version, 2);
  granted = false;
  assert.throws(() => details(currentRef), { code: 'RECALL_DISABLED' });
  granted = true;
  projectPublic = false;
  assert.throws(() => index(), { code: 'SCOPE_DENIED' });
  projectPublic = true;
  denied.add(thread);
  const unavailable = index();
  assert.deepEqual(unavailable.items, []);
  assert.equal(unavailable.incomplete, true);
  assert.throws(() => details(currentRef), { code: 'RECALL_NOT_FOUND' });

  const audit = new DatabaseSync(join(local, 'catalog.sqlite'), { readOnly: true });
  try {
    const hit = audit.prepare('SELECT task,delivery,version,outcome FROM recall_audit WHERE trace=?').get(opened.trace);
    assert.deepEqual({ ...hit }, { task, delivery: deliveryA.id, version: 1, outcome: 'hit' });
    assert.doesNotMatch(JSON.stringify(audit.prepare('SELECT * FROM recall_audit').all()), /HARBOR-REVIEW-PRIVATE|附 PR/);
  } finally {
    audit.close();
  }
});

test('automatic refresh runs through a symbolic link to the CLI entry', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-entry-test-')));
  t.after(() => rmSync(root, { recursive: true }));
  const entry = fileURLToPath(new URL('../automatic.ts', import.meta.url));
  const alias = join(root, 'automatic.ts');
  symlinkSync(entry, alias);
  writeFileSync(join(root, 'raft'), `#!/bin/sh
case "$1 $2" in
  'auth whoami') printf '%s\\n' '${JSON.stringify({
    ok: true, data: { agentId: identity.agentId, serverConfirmed: true, server: { id: identity.serverId } },
  })}' ;;
  'profile show') printf '%s\\n' '- Type: agent' '- Handle: @test-agent' ;;
  'message search') printf '%s\\n' 'No results.' ;;
  'thread list') printf '%s\\n' 'No followed threads.' ;;
  'task list')
    case "$3" in
      --following) printf '%s\\n' '## Task conversations you follow on this server (0)' ;;
      --mine) printf '%s\\n' '## My assigned tasks on this server (status=all)' ;;
    esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  for (const path of [entry, alias]) {
    const child = spawnSync(process.execPath, [path, 'refresh'], {
      env: { PATH: root, HOME: root, SLOCK_CURRENT_WORKSPACE_PATH: root },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.ok(child.stdout.trim(), 'Refresh must emit its report even through a symlink');
    assert.deepEqual(JSON.parse(child.stdout), { discoveryGaps: [], sources: [] });
  }
});
