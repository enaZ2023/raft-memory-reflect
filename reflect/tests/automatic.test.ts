import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Store } from '../store.ts';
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
    if (family === 'server' && command === 'info' && args.includes('--humans')) {
      if (args[4] === 'tester') return '## Server Humans\n\n@tester (owner)\nShowing 1-1 of 1.\n';
      if (args[4] === 'member') return '## Server Humans\n\n@member\nShowing 1-1 of 1.\n';
      throw new Error('Expected an exact directory search using the bare handle.');
    }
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
    if (family === 'message' && command === 'read' && args[4] === '--around') {
      const requested = args[5];
      const full = rows.find(r => r.source === args[3] && r.id.startsWith(requested))?.id ?? requested;
      return raft([...args.slice(0, 5), full, ...args.slice(6)]).replace('Around: ' + full + '.', 'Around: ' + requested + '.');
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

test('Raft 1.61 frames resume a persisted legacy cursor and replay without duplicates', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-frames-test-')));
  t.after(() => rmSync(root, { recursive: true }));
  const first = message(channel, 10, 'Legacy post', '@test-agent');
  const second = message(channel, 11, 'New post\n[raft about who=@Quoted by=self]\nActual second line', '@example');
  const legacy = new AutomaticReflect(root, fixture([first]));
  try {
    const result = legacy.refresh().sources.find(row => row.target === channel);
    assert.equal(result?.imported, 1);
    assert.equal(result?.through, 10);
  } finally {
    legacy.close();
  }

  const runLegacy = fixture([first, second]);
  let extraFrame = '\n[raft future id=example]';
  const readAnchors: string[] = [];
  const run: Run = (args) => {
    const page = runLegacy(args);
    if (args[0] !== 'message' || args[1] !== 'read' || args[3] !== channel) return page;
    readAnchors.push(args[5]);
    return page
      .replace('type=human] @test-agent: Legacy post', 'type=human replyCount=1 replyTarget=#atlas-demo:c0ffee00 frames=1] @test-agent: Legacy post\n[raft about who=@test-agent by=self]\n│ Example profile')
      .replace('type=human] @example: New post', 'type=human replyTarget=#atlas-demo:c0ffee00 frames=1] @example: New post')
      .replace('  │ Actual second line', [
        '  │ Actual second line',
        '[raft about who=@example by=self]',
        '│ Example profile',
        '[raft attachment id=11111111-1111-4111-8111-111111111111]',
        '│ example.pdf',
        'Download: raft attachment view --id 11111111-1111-4111-8111-111111111111 --output <path>',
        '[raft task ref=#atlas-demo:#7 status=todo assignee=@example]',
        '[raft reaction emoji=👍 who=@example]',
      ].join('\n') + extraFrame);
  };

  const auto = new AutomaticReflect(root, run);
  t.after(() => auto.close());
  const refresh = () => auto.refresh().sources.find(row => row.target === channel)!;
  const blocked = refresh();
  assert.match(blocked.gap!, /^RAFT_OUTPUT/);
  assert.deepEqual([blocked.from, blocked.through, blocked.imported], [10, 10, 0]);
  assert.equal(readAnchors.at(-1), first.id);

  extraFrame = '';
  const resumed = refresh();
  assert.equal(resumed.gap, null);
  assert.deepEqual([resumed.from, resumed.through, resumed.imported], [10, 11, 1]);
  assert.equal(readAnchors.at(-1), first.id);
  const replay = refresh();
  assert.equal(replay.gap, null);
  assert.deepEqual([replay.from, replay.through, replay.imported], [11, 11, 0]);
  assert.equal(readAnchors.at(-1), second.id);
  const activity = auto.judge(channel, 'activity', {}) as { evidence: Evidence[] };
  assert.deepEqual(activity.evidence.map(row => [row.id, row.text]), [
    [first.id, first.text], [second.id, second.text],
  ]);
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
    ...message(target, seq, text, '@tester'), kind,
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

test('immediate rules retain exact evidence and let the daily batch complete a partly judged message', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-instant-test-')));
  t.after(() => rmSync(root, { recursive: true }));
  const row = (source: string, seq: number, text: string, author = '@tester') => ({
    ...message(source, seq, text, author),
    id: (0xc1000000 + seq).toString(16) + '-0000-4000-8000-000000000000',
  });
  const before = row(thread, 101, '只是想问谁有时间。');
  const owner = row(thread, 102, '今后 Patrick 定验收条件，Jack 编码。交付时附 PR。', '@tester — 维护者');
  const between = row(thread, 103, '明天再看看。');
  const plan = row(task, 104, '请把这个需求拆给团队。');
  const member = row(thread, 105, '以后改由我定验收条件。', '@member');
  const foreign = row(otherChannel, 106, '今后都由我定。');
  const rows = [before, owner, between, plan, member, foreign];
  const denied = new Set<string>();
  const raft = fixture(rows, denied);
  const appId = id(3000);
  let ready = true;
  let visibility = 'public';
  let joined = true;
  let authoritative = true;
  const run: Run = (args) => {
    if (args[0] === 'integration') return JSON.stringify({ ok: true, data: { mcpApps: [
      { type: 'mcp', id: appId, grant: ready ? 'granted' : 'revoked', state: ready ? 'ready' : 'login_required' },
    ] } });
    if (args[0] === 'server' && !authoritative) throw new ReflectError('RAFT_READ', 'Directory unavailable.');
    const response = raft(args);
    if (args[0] === 'channel') {
      return response.replace('Visibility: public', 'Visibility: ' + visibility) + 'Joined: ' + (joined ? 'yes' : 'no') + '\n';
    }
    return response;
  };
  let auto = new AutomaticReflect(root, run);
  t.after(() => auto.close());
  const local = join(root, '.reflect-auto');
  writeFileSync(join(local, 'recall.json'), JSON.stringify({ ...identity, appId, channelId: id(2000) }));

  const project = (key: string, base: number, value: string, scenario = 'task-planning') => ({
    action: 'set', key, base, value, reason: '维护者明确决定', rule: { title: key, hint: value, scenario },
  });
  const staffing = project('分工', 0, 'Patrick 定验收条件，Jack 编码');
  const receipt = (message: Evidence, changes: unknown[]) => {
    const header = delivery(message).replace(message.id, message.id.slice(0, 8));
    return auto.instant(header, 'submit', { changes }, now) as {
      evidence: Evidence; changes: { key: string; version: number; status: string; ref: string | null }[];
    };
  };
  const index = (scenario?: string) => auto.recall(delivery(plan), 'index', scenario ? { scenario } : {}, now) as {
    items: { ref: string; title: string }[]; coverageGaps: string[]; trace: string;
  };
  const detail = (ref: string) => {
    const response = auto.recall(delivery(plan), 'detail', { scenario: 'task-planning', ref }, now);
    assert.ok(response.rule);
    return { rule: response.rule, trace: response.trace };
  };
  const batch = () => auto.judge(thread, 'activity', {}) as ReturnType<Store['judgmentActivity']>;
  const judgment = (item: ReturnType<typeof project>, evidence: Evidence) =>
    ({ ...item, effective: evidence.time.slice(0, 10), evidence: [evidence.id] });

  assert.deepEqual(index('task-planning').coverageGaps, ['NO_CATALOG_COVERAGE']);
  assert.throws(() => receipt(member, [staffing]), { code: 'RULE_AUTHOR_UNVERIFIED' });
  assert.throws(() => receipt(foreign, [staffing]), { code: 'SCOPE_DENIED' });
  assert.throws(() => auto.instant(delivery(owner).replace('type=human', 'type=agent'), 'submit', { changes: [staffing] }, now),
    { code: 'SCOPE_DENIED' });
  assert.throws(() => auto.instant(delivery(owner).replace('09:30:00', '09:30:01'), 'submit', { changes: [staffing] }, now),
    { code: 'SCOPE_DENIED' });
  assert.throws(() => auto.instant(delivery(owner), 'submit', { changes: [staffing] }, now + 31 * 60_000), { code: 'SCOPE_DENIED' });
  authoritative = false;
  assert.throws(() => receipt(owner, [staffing]), { code: 'RAFT_READ' });
  authoritative = true;
  visibility = 'private';
  assert.throws(() => receipt(owner, [staffing]), { code: 'SCOPE_DENIED' });
  visibility = 'public';
  joined = false;
  assert.throws(() => receipt(owner, [staffing]), { code: 'SCOPE_DENIED' });
  joined = true;
  ready = false;
  assert.throws(() => receipt(owner, [staffing]), { code: 'RECALL_DISABLED' });
  ready = true;
  assert.throws(() => receipt(owner, [staffing, project('missing', 1, '无现有版本')]), { code: 'VERSION_CONFLICT' });
  assert.deepEqual(index('task-planning').items, []);

  const started = performance.now();
  const first = receipt(owner, [staffing]);
  const storedAt = performance.now();
  assert.equal(first.evidence.id, owner.id);
  assert.equal(first.evidence.author, owner.author);
  assert.equal(first.changes[0].status, 'recorded');
  assert.equal(batch().batch, null);
  assert.equal(receipt(owner, [staffing]).changes[0].status, 'already-recorded');
  const lookupStarted = performance.now();
  const planning = index('task-planning');
  const listedAt = performance.now();
  assert.equal(planning.items[0].ref, first.changes[0].ref);
  assert.equal(planning.items[0].title, '分工');
  assert.deepEqual(planning.coverageGaps, ['SOURCE_NOT_SCANNED']);
  assert.deepEqual(index().items, []);
  assert.throws(() => auto.recall(delivery(plan), 'detail', { ref: planning.items[0].ref }, now),
    { code: 'RECALL_NOT_FOUND' });
  const openStarted = performance.now();
  const expanded = detail(planning.items[0].ref);
  const openedAt = performance.now();
  t.diagnostic('Offline Raft fixture, SQLite, same process (ms): ' +
    JSON.stringify({ write: storedAt - started, index: listedAt - lookupStarted, detail: openedAt - openStarted }));
  assert.equal(expanded.rule.value, staffing.value);
  assert.equal(expanded.rule.evidence[0].id, owner.id);
  assert.equal(expanded.rule.evidence[0].text, owner.text);
  assert.throws(() => index('discussion'), { code: 'INVALID_INPUT' });

  auto.refresh();
  const pending = batch();
  assert.deepEqual(pending.evidence.map((item) => item!.id), [before.id, owner.id, between.id, member.id]);
  assert.deepEqual(pending.processed.map(({ key, version }) => ({ key, version })), [{ key: staffing.key, version: 1 }]);
  const deliveryRule = project('交付', 0, '附 PR', 'code-delivery');
  const ordinary = [before, between].map((item) => ({ action: 'observe', reason: '日常讨论', evidence: [item.id] }));
  assert.throws(() => auto.judge(thread, 'submit', { batch: pending.batch, decisions: [
    ...ordinary, judgment(deliveryRule, owner), judgment(project('分工', 1, member.text), member),
  ] }), { code: 'RULE_AUTHOR_UNVERIFIED' });
  const daily = auto.judge(thread, 'submit', { batch: pending.batch, decisions: [
    ...ordinary, judgment(staffing, owner), judgment(deliveryRule, owner),
    { action: 'observe', reason: '普通成员的提议', evidence: [member.id] },
  ] }) as { revisions: { key: string; version: number }[] };
  assert.deepEqual(daily.revisions, [{ key: deliveryRule.key, version: 1 }]);
  assert.equal(receipt(owner, [deliveryRule]).changes[0].status, 'already-recorded');
  assert.equal(batch().batch, null);
  assert.equal(index().items[0].title, '交付');
  assert.equal(index('task-planning').items[0].ref, first.changes[0].ref);

  const correction = row(thread, 107, '今后由 Betty 定验收条件，Jack 编码。');
  const stop = row(thread, 108, '撤销前面的分工规则，以下轮任务为准。');
  rows.push(correction, stop);
  const context = auto.instant(delivery(correction), 'context', {}, now) as { context: { rows: { key: string; base: number }[] } };
  assert.equal(context.context.rows.find(({ key }) => key === '分工')?.base, 1);
  const updated = receipt(correction, [project('分工', 1, 'Betty 定验收条件，Jack 编码')]);
  const current = index('task-planning').items[0].ref;
  assert.equal(current, updated.changes[0].ref);
  assert.equal(detail(current).rule.version, 2);
  assert.throws(() => detail(planning.items[0].ref), { code: 'RECALL_NOT_FOUND' });
  const older = row(thread, 99, '旧规则，Martha 编码。');
  rows.push(older);
  assert.throws(() => receipt(older, [project('分工', 2, 'Martha 编码')]), { code: 'STALE_RULE_EVENT' });
  assert.equal(receipt(stop, [{ action: 'disable', key: '分工', base: 2, reason: '维护者撤销' }]).changes[0].ref, null);
  assert.equal(receipt(owner, [staffing]).changes[0].version, 1);
  auto.close();
  auto = new AutomaticReflect(root, run);
  assert.deepEqual(index('task-planning').items, []);
  assert.throws(() => detail(current), { code: 'RECALL_NOT_FOUND' });
  auto.refresh();
  const rest = batch();
  assert.deepEqual(rest.processed.map((item) => item.version), [2, 3]);
  assert.throws(() => auto.judge(thread, 'submit', { batch: rest.batch, decisions: [],
    acknowledged: [before.id, stop.id] }), { code: 'INVALID_INPUT' });
  auto.judge(thread, 'submit', { batch: rest.batch, decisions: [], acknowledged: [correction.id, stop.id] });
  assert.equal(batch().batch, null);
  const history = auto.judge(thread, 'history', { key: '分工' }) as { revisions: { version: number; evidence: Evidence[] }[] };
  assert.deepEqual(history.revisions.map((item) => [item.version, item.evidence[0].id]),
    [[3, stop.id], [2, correction.id], [1, owner.id]]);
  const audit = new DatabaseSync(join(local, 'catalog.sqlite'), { readOnly: true });
  try {
    assert.equal(audit.prepare('SELECT scenario FROM recall_audit WHERE trace=?').get(expanded.trace)?.scenario, 'task-planning');
    assert.doesNotMatch(JSON.stringify(audit.prepare('SELECT * FROM recall_audit').all()), /Patrick 定验收条件/);
  } finally {
    audit.close();
  }
});

test('separate SQLite writers converge when immediate and scheduled judgments overlap', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-concurrent-test-')));
  const channelId = id(2000);
  const binding = { identity, workspace: root, project: thread, conversation: thread,
    conversationId: JSON.stringify([channelId, ':000000a1']), threads: [] };
  const store = new Store(binding);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true });
  });
  const event = message(thread, 110, '今后 Patrick 拆任务。', '@tester');
  store.import({ source: thread, from: 0, through: event.seq, evidence: [event], checkedAt: event.time, gap: null });
  const activity = store.activity();
  const change = { action: 'set', key: 'planning', base: 0, reason: 'Explicit decision',
    value: event.text, rule: { title: '规划', hint: 'Patrick 拆任务', scenario: 'task-planning' } };
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.moduleURL).then(({ Store }) => {
      const { binding, event, change, channelId, batch, barrier, mode } = workerData;
      const store = new Store(binding);
      try {
        parentPort.postMessage('ready');
        Atomics.wait(barrier, 0, 0);
        const result = mode === 'scheduled'
          ? store.submit(batch, [{ ...change, effective: event.time.slice(0, 10), evidence: [event.id] }],
            { channelId, authorize() {} })
          : store.instant(event, [change], channelId);
        parentPort.postMessage(result);
      } finally {
        store.close();
      }
    }).catch((error) => { throw error; });
  `;
  const ready: Promise<void>[] = [];
  const complete = ['immediate', 'scheduled'].map((mode) => {
    const worker = new Worker(workerCode, { eval: true, workerData: {
      moduleURL: new URL('../store.ts', import.meta.url).href, binding, event, change, channelId,
      batch: activity.batch, barrier, mode,
    } });
    t.after(() => worker.terminate());
    ready.push(new Promise<void>((resolve, reject) => {
      worker.once('message', (message) => message === 'ready' ? resolve() : reject(new Error('Missing writer handshake')));
      worker.once('error', reject);
    }));
    return new Promise<void>((resolve, reject) => {
      let committed = false;
      worker.on('message', (message) => { if (message !== 'ready') committed = true; });
      worker.once('error', reject);
      worker.once('exit', (code) => code === 0 && committed ? resolve() : reject(new Error('Writer did not commit')));
    });
  });
  await Promise.all([
    Promise.all(ready).then(() => { Atomics.store(barrier, 0, 1); Atomics.notify(barrier, 0); }),
    ...complete,
  ]);
  assert.deepEqual(store.history(change.key).revisions.map(({ version }) => version), [1]);
  assert.equal(store.projectRules('2026-12-04', channelId, 'task-planning', null)[0].value, event.text);
  assert.equal(store.activity().batch, null);
  assert.equal(store.sources()[0].judged, event.seq);
});

test('an immediate withdrawal prevents an older scheduled revision from becoming active later', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-scheduled-rule-')));
  const channelId = id(2000);
  const binding = { identity, workspace: root, project: thread, conversation: thread,
    conversationId: JSON.stringify([channelId, ':000000a1']), threads: [] };
  let store = new Store(binding);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true });
  });
  const initial = { ...message(thread, 120, '交付附 PR。', '@tester'), time: '2026-12-01T09:30:00Z' };
  const scheduled = message(thread, 121, '下周起还要附 SHA。', '@tester');
  store.import({ source: thread, from: 0, through: scheduled.seq, evidence: [initial, scheduled],
    checkedAt: scheduled.time, gap: null });
  const batch = store.activity().batch!;
  store.submit(batch, [initial, scheduled].map((event, base) => ({
    action: 'set', key: 'delivery', base, reason: 'Explicit decision', value: event.text,
    effective: base === 0 ? '2026-12-01' : '2026-12-10', evidence: [event.id],
    rule: { title: '交付', hint: '交付材料', scenario: 'code-delivery' },
  })), { channelId, authorize() {} });
  // Emulate opening a P2 database containing project metadata and no P3 event table.
  store.db.exec('DROP TABLE instant_events');
  store.close();
  store = new Store(binding);
  assert.equal(store.projectRules('2026-12-10', channelId, 'code-delivery', null)[0].version, 2);
  const stop = { ...message(thread, 122, '即日起撤销交付规则。', '@tester'), time: '2026-12-05T09:30:00Z' };
  store.instant(stop, [{ action: 'disable', key: 'delivery', base: 2, reason: 'Explicit withdrawal' }], channelId);
  assert.equal(store.projectRules('2026-12-04', channelId, 'code-delivery', null)[0].version, 1);
  assert.deepEqual(store.projectRules('2026-12-05', channelId, 'code-delivery', null), []);
  assert.deepEqual(store.projectRules('2026-12-10', channelId, 'code-delivery', null), []);
  assert.deepEqual(store.history('delivery').revisions.map(({ version }) => version), [3, 2, 1]);
});
