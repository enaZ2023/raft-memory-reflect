import type { Binding } from '../config.ts';
import { ReflectError } from '../config.ts';
import type { Evidence, Run } from '../raft.ts';
import { refresh } from '../service.ts';
import type { Store } from '../store.ts';

export const channel = '#atlas-demo';
export const thread = channel + ':000000a1';
export const otherChannel = '#harbor-demo';
export const day = '2026-12-10';
export const id = (seq: number) => 'c0ffee00-0000-4000-8000-' + String(seq).padStart(12, '0');
export const identity = { agentId: id(1000), serverId: id(1001) };

export function message(source: string, seq: number, text: string, author = '@演示用户'): Evidence {
  return { id: id(seq), source, seq, text, author, time: '2026-12-04T09:30:00Z', kind: 'human' };
}

export function demoBinding(workspace: string, project = 'Atlas 发布项目', conversation = channel): Binding {
  return { workspace, project, identity, conversation, conversationId: channelId(conversation), threads: [] };
}

function channelId(conversation: string) {
  if (conversation === channel) return id(2000);
  if (conversation === otherChannel) return id(2001);
  return conversation;
}

export function fakeRaft(messages: Evidence[], denied = new Set<string>(), cutOver = Infinity): Run {
  return (args) => {
    if (args[0] === 'auth') return JSON.stringify({
      ok: true, data: { agentId: identity.agentId, serverId: null, serverConfirmed: true, server: { id: identity.serverId } },
    });
    if (args[0] === 'channel') return `## Channel\n\nChannel: ${args[2]}\nID: ${channelId(args[2])}\nVisibility: public\n`;
    if (args[0] === 'thread') return `Followed threads (2):
- ${thread} (${id(3000)}, parent=${channel}, followedAt=2026-12-04T09:01:00.000Z, reason=replied)
- ${otherChannel}:000000b2 (${id(3001)}, parent=${otherChannel}, followedAt=2026-12-04T09:02:00.000Z, reason=mention)
`;
    const source = args[3];
    if (denied.has(source)) throw new ReflectError('RAFT_READ', 'Fixture access denied.');
    const rows = messages.filter((row) => row.source === source).sort((a, b) => a.seq - b.seq);
    if (args[1] === 'search') {
      const label = source.includes(':') && source.startsWith('#') ? 'thread:' + source.slice(1) : 'channel:' + source.slice(1);
      return rows.length ? `Filtered message results (1 result)\n\n<result ref="msg:${rows.at(-1)!.id}">\nSource: ${label}\n</result>\n` : 'No results.';
    }
    if (args[1] !== 'read' || args[4] !== '--around') throw new Error('Unexpected command in offline fixture.');
    const anchor = args[5];
    const size = Number(args[7]);
    const cursor = rows.findIndex((row) => row.id === anchor);
    if (cursor < 0) throw new ReflectError('RAFT_READ', 'Fixture anchor missing.');
    const start = Math.max(0, cursor - Math.floor(size / 2));
    const stop = Math.min(rows.length, cursor + Math.floor(size / 2) + 1);
    const navigation = [
      ...(size > cutOver ? ['Page cut at 16 KB. Newer: raft message read'] : []),
      ...(start ? ['Older: raft message read'] : []),
      ...(stop < rows.length ? ['Newer: raft message read'] : []),
      `Around: ${anchor}. Your read position did not move. To read new messages and mark them read, use --unread.`,
    ];
    const selected = rows.slice(start, stop);
    return navigation.join('\n') + '\n\n' + selected.map((item, at) => {
      const [line, ...rest] = item.text.split('\n');
      const timestamp = item.time.replace('T', ' ');
      return [`[${at + 1}/${selected.length} seq=${item.seq} msg=${item.id} time=${timestamp} type=${item.kind}] ${item.author}: ${line}`,
        ...rest.map((value) => '  │ ' + value)].join('\n');
    }).join('\n') + '\n';
  };
}

export const scenario = [
  message(channel, 100, '从今天起，Atlas 项目的周报固定每周五 17:00 前交。'),
  message(channel, 101, '本周评审提前，只这一次改成周四 12:00 前交。'),
  message(thread, 102, '从 2026-12-07 起，Atlas 周报固定改为每周四 17:00 前交。'),
  message(thread, 103, '周报沿用发布记录里的检查项。\n提交后在发布频道贴链接。'),
];

export const judgments = [
  { action: 'set', key: '周报提交时间', value: '每周五 17:00 前', effective: '2026-12-04', base: 0,
    reason: '项目频道明确设定了每周的截止时间。', evidence: [id(100)] },
  { action: 'exception', key: '周报提交时间', reason: '本周因评审提前，临时改为周四 12:00。', evidence: [id(101)] },
  { action: 'set', key: '周报提交时间', value: '每周四 17:00 前', effective: '2026-12-07', base: 1,
    reason: '线程明确更正了固定截止时间，并给出生效日期。', evidence: [id(100), id(102)] },
  { action: 'set', key: '周报发布方式', value: '沿用发布检查项，并在发布频道贴链接。', effective: '2026-12-04', base: 0,
    reason: '线程明确了模板和发布动作。', evidence: [id(103)] },
];

export function reflectDemo(store: Store) {
  const summary = refresh(store, fakeRaft(scenario));
  const batch = store.activity();
  if (!batch.batch) throw new Error('The synthetic scenario requires a fresh workspace.');
  return { summary, batch, receipt: store.submit(batch.batch, judgments) };
}
