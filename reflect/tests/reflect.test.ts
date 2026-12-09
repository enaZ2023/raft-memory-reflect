import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ReflectError } from '../config.ts';
import { channel, day, demoBinding, fakeRaft, id, judgments, message, otherChannel, reflectDemo, scenario, thread } from '../examples/scenario.ts';
import { exportPage } from '../overview.ts';
import { parsePage, scan } from '../raft.ts';
import { call, refresh } from '../service.ts';
import { Store } from '../store.ts';

function setup(t: { after: (cleanup: () => void) => void }) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-test-')));
  const binding = demoBinding(workspace);
  const store = new Store(binding);
  t.after(() => { store.close(); rmSync(workspace, { recursive: true, force: true }); });
  return { store, binding };
}

function isCode(code: string) {
  return (error: unknown) => error instanceof ReflectError && error.code === code;
}

test('a followed thread is discovered without manual configuration, including its future correction', (t) => {
  const { store } = setup(t);
  const { summary } = reflectDemo(store);
  assert.deepEqual(summary.sources.map((row) => row.source), [channel, thread]);
  assert.equal(summary.sources.every((row) => row.gap === null), true);
  assert.equal(store.memory('2026-12-06').decisions.find((row) => row.key === '周报提交时间')?.value, '每周五 17:00 前');
  const report = store.memory(day).decisions.find((row) => row.key === '周报提交时间');
  assert.equal(report?.value, '每周四 17:00 前');
  assert.deepEqual(report?.evidence.map((row) => row.source), [channel, thread]);
  const history = store.history('周报提交时间');
  assert.deepEqual(history.revisions.map((row) => row.version), [2, 1]);
  assert.equal(history.observations[0].action, 'exception');
  assert.deepEqual(store.activity(), { batch: null, evidence: [] });
});

test('paging survives a smaller Raft output budget without skipping or duplicating messages', () => {
  const rows = Array.from({ length: 93 }, (_, index) => message(channel, index + 1, '正文\n示例'));
  const run = fakeRaft(rows, new Set(), 11);
  const first = scan(channel, 0, run);
  assert.equal(first.gap, null);
  assert.deepEqual(first.evidence.map((row) => row.id), rows.map((row) => row.id));
  assert.equal(first.evidence[30].text, '正文\n示例');
  const fromMiddle = scan(channel, 49, run, id(49));
  assert.deepEqual(fromMiddle.evidence.map((row) => row.seq), rows.slice(49).map((row) => row.seq));
});

test('Raft 1.61 metadata is scoped to framed rows and system continuations keep their context', () => {
  const [notice, voice] = [
    { ...message(channel, 10, 'Task updated: <title>', '@System'), kind: 'system' },
    { ...message(channel, 11, 'Voice message', '@example'), kind: 'agent' },
  ];
  const page = fakeRaft([notice, voice])(['message', 'read', '--target', channel, '--around', notice.id, '--limit', '5'])
    .replace('type=system] @System: Task updated: <title>', [
      'type=system frames=1] @System: Task updated: <title>',
      '  ↳ System continuation',
      '[raft value of=msg key=title]',
      '│ Example task title',
      '[raft task-edit ref=#atlas-demo:#7]',
      '│ Example edited title',
      '│ Example edited description',
    ].join('\n'))
    .replace('type=agent] @example: Voice message', [
      'type=agent posted_by=voice_call frames=1] @example: Voice message',
      '[raft note worker=example]',
      '│ Example worker note',
      '[raft card id=example]',
      '│ Example card text',
      '[raft card-status id=example status=pending]',
      'View: raft action view --id example',
    ].join('\n'));

  assert.deepEqual(parsePage(page, channel, notice.id).rows, [
    { ...notice, text: 'Task updated: <title>\nSystem continuation' }, voice,
  ]);

  const invalidPages = [
    page.replace('type=system frames=1', 'type=system'),
    page.replace('│ Example task title\n', ''),
    page.replace('│ Example worker note', '  │ Misplaced body'),
    page.replace('type=system frames=1', 'type=system unknown=1 frames=1'),
    page.replace('[raft note worker=example]', '  ↳ Misplaced system continuation'),
    page + '│ Orphaned frame value\n',
  ];
  for (const invalid of invalidPages) {
    assert.throws(() => parsePage(invalid, channel, notice.id), isCode('RAFT_OUTPUT'));
  }
});

test('channel and private/other-project evidence cannot leak through judgment or query', (t) => {
  const { store, binding } = setup(t);
  const privateStore = new Store(demoBinding(binding.workspace, binding.project, 'dm:@tester'));
  const other = new Store(demoBinding(binding.workspace, 'Harbor', otherChannel));
  try {
    for (const [candidate, source, seq, value] of [
      [privateStore, 'dm:@tester', 501, 'Synthetic private rule'],
      [other, otherChannel, 502, 'Synthetic other project rule'],
    ] as const) {
      candidate.import({ source, from: 0, through: seq, evidence: [message(source, seq, value)],
        gap: null, checkedAt: '2026-12-04T10:00:00Z' });
      const decision = { action: 'set', key: '周报提交时间', value, base: 0, effective: day,
        reason: 'Synthetic decision', evidence: [id(seq)] };
      candidate.submit(candidate.activity().batch!, [decision]);
    }
    refresh(store, fakeRaft(scenario));
    const batch = store.activity().batch!;
    const contaminated = judgments.map((row, index) => index === 0 ? { ...row, evidence: [id(100), id(501)] } : row);
    assert.throws(() => store.submit(batch, contaminated), isCode('OUT_OF_SCOPE'));
    assert.throws(() => call(store, 'memory', { project: 'Harbor' }), isCode('INVALID_INPUT'));
    store.submit(batch, judgments);
    assert.equal(store.memory(day).decisions.find((row) => row.key === '周报提交时间')?.value, '每周四 17:00 前');
    assert.equal(store.history(null).revisions.some((row) => row.evidence.some((proof) => proof.id === id(502))), false);
    assert.equal(store.evidence(id(501)), undefined);
    assert.throws(() => new Store({ ...binding, identity: { ...binding.identity, agentId: id(888) } }), isCode('IDENTITY_MISMATCH'));
  } finally {
    privateStore.close();
    other.close();
  }
});

test('a denied source retains progress and its quotes disappear until a successful read', (t) => {
  const { store } = setup(t);
  reflectDemo(store);
  const checkpoint = store.sources().find((row) => row.source === thread)!;
  const results = refresh(store, fakeRaft(scenario, new Set([thread])));
  const denied = results.sources.find((row) => row.source === thread)!;
  assert.equal(denied.imported, 0);
  assert.match(denied.gap!, /RAFT_READ/);
  const after = store.sources().find((row) => row.source === thread)!;
  assert.equal(after.fetched, checkpoint.fetched);
  assert.equal(after.judged, checkpoint.judged);
  assert.equal(store.evidence(id(102)), undefined);
  assert.equal(store.memory(day).decisions.length, 0);
  assert.doesNotMatch(readFileSync(exportPage(store, day), 'utf8'), /固定改为每周四/);
  refresh(store, fakeRaft(scenario));
  assert.equal(store.memory(day).decisions.length, 2);
});

test('incomplete/stale judgments roll back, retry is idempotent and revert appends history', (t) => {
  const { store, binding } = setup(t);
  refresh(store, fakeRaft(scenario));
  const batch = store.activity().batch!;
  assert.throws(() => store.submit(batch, judgments.slice(0, 1)), isCode('INCOMPLETE_BATCH'));
  assert.equal(store.history(null).revisions.length, 0);
  assert.equal(store.sources().every((row) => row.judged === 0), true);
  const receipt = store.submit(batch, judgments);
  const peer = new Store(binding);
  try {
    assert.deepEqual(peer.submit(batch, judgments), receipt);
    assert.throws(() => peer.submit(batch, judgments.slice(0, 1)), isCode('REPLAY_MISMATCH'));
    const latest = [...scenario, message(thread, 104, '发布方式暂时取消。'), message(thread, 105, '停止交周报。')];
    refresh(store, fakeRaft(latest));
    const next = store.activity().batch!;
    const disable = [
      { action: 'disable', key: '周报发布方式', base: 1, effective: day, reason: '取消发布', evidence: [id(104)] },
      { action: 'disable', key: '周报提交时间', base: 2, effective: day, reason: '停用规则', evidence: [id(105)] },
    ];
    peer.revert(randomUUID(), '周报提交时间', 2, '撤回固定周四。');
    assert.throws(() => store.submit(next, disable), isCode('VERSION_CONFLICT'));
    assert.deepEqual(
      new Set(store.memory(day).decisions.map((row) => row.value)),
      new Set(['每周五 17:00 前', '沿用发布检查项，并在发布频道贴链接。']),
    );
    assert.equal(store.sources().find((row) => row.source === thread)?.judged, 103);
    store.submit(next, [disable[0], { ...disable[1], base: 3 }]);
    assert.deepEqual(store.memory(day).decisions, []);
    const request = randomUUID();
    assert.deepEqual(store.revert(request, '周报提交时间', 4, '撤回停用。'), { key: '周报提交时间', version: 5 });
    assert.deepEqual(peer.revert(request, '周报提交时间', 4, '撤回停用。'), { key: '周报提交时间', version: 5 });
    assert.equal(store.memory(day).decisions[0].value, '每周五 17:00 前');
    assert.equal(store.history('周报提交时间').revisions.length, 5);
  } finally {
    peer.close();
  }
});

test('a committed decision survives export failure, restart and a new offline export', (t) => {
  const { store, binding } = setup(t);
  const text = '<script>alert("quote")</script> & evidence';
  refresh(store, fakeRaft([message(channel, 100, text)]));
  const batch = store.activity().batch!;
  const exportPath = join(binding.workspace, 'artifacts', 'memory-overview', 'index.html');
  rmSync(exportPath);
  mkdirSync(exportPath);
  const payload = { batch, decisions: [{
    action: 'set', key: '页面引用', value: text, effective: day, base: 0, reason: 'Testing literal text.', evidence: [id(100)],
  }] };
  const outcome = call(store, 'submit', payload);
  assert.ok('page' in outcome && 'error' in outcome.page);
  const fresh = new Store(binding);
  try {
    assert.equal(fresh.memory(day).decisions[0].value, text);
    assert.equal(fresh.history(null).revisions.length, 1);
    rmSync(exportPath, { recursive: true });
    const output = readFileSync(exportPage(fresh, day), 'utf8');
    assert.doesNotMatch(output, /<script>/);
    assert.match(output, /&lt;script&gt;alert\(&quot;quote&quot;\)&lt;\/script&gt; &amp; evidence/);
  } finally {
    fresh.close();
  }
});

test('a fresh stdio process can query the committed SQLite memory through MCP', (t) => {
  const { store, binding } = setup(t);
  reflectDemo(store);
  const dir = join(binding.workspace, 'bin');
  mkdirSync(dir);
  const config = join(binding.workspace, 'config.json');
  writeFileSync(config, JSON.stringify({ workspace: binding.workspace, project: binding.project, conversation: channel }));
  const fake = fakeRaft([]);
  const output = {
    auth: fake(['auth']),
    channel: fake(['channel', 'info', channel]),
  };
  writeFileSync(join(dir, 'raft'), [
    '#!/usr/bin/env node',
    'const output = ' + JSON.stringify(output) + ';',
    'process.stdout.write(output[process.argv[2]]);',
  ].join('\n') + '\n', { mode: 0o700 });
  const requests = [
    { method: 'initialize', id: 1, params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { method: 'notifications/initialized' },
    { method: 'tools/list', id: 2 },
    { method: 'tools/call', id: 3, params: { name: 'memory', arguments: { asOf: day } } },
  ];
  const child = spawnSync(process.execPath, [
    fileURLToPath(new URL('../cli.ts', import.meta.url)), '--config', config, 'serve',
  ], {
    encoding: 'utf8', timeout: 10000,
    input: requests.map((request) => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n',
    env: { PATH: [dir, dirname(process.execPath), '/usr/bin'].join(delimiter) },
  });
  assert.equal(child.status, 0, child.stderr);
  const [initialize, list, query] = child.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(initialize.result.protocolVersion, '2025-06-18');
  assert.ok(list.result.tools.some((tool: {name: string}) => tool.name === 'memory'));
  const result = JSON.parse(query.result.content[0].text);
  assert.equal(result.decisions.find((row: {key: string}) => row.key === '周报提交时间').value, '每周四 17:00 前');
});

test('a busy child conversation cannot hide the channel anchor on the first search page', () => {
  const first = 'Filtered message results (50 results · truncated=true · more results exist, page with --offset 50)\n\n' +
    '<result ref="msg:' + id(102) + '">\nSource: thread:' + thread.slice(1) + '\n</result>';
  const fixture = fakeRaft(scenario);
  const page = scan(channel, 0, (args) => args[1] === 'search' && !args.includes('--offset') ? first : fixture(args));
  assert.equal(page.gap, null);
  assert.deepEqual(page.evidence.map((row) => row.id), [id(100), id(101)]);
});


test('Raft reactions metadata does not become evidence or break checkpointed history', () => {
  const fixture = fakeRaft(scenario);
  const page = scan(channel, 0, (args) => {
    const output = fixture(args);
    if (args[1] !== 'read') return output;
    return output.replace('交。\n', '交。\n  · reactions: 👍 ×1\n');
  });
  assert.equal(page.gap, null);
  assert.equal(page.evidence.length, 2);
  assert.ok(page.evidence.every(row => !row.text.includes('reactions')));
});
