import { execFileSync } from 'node:child_process';
import { includesSource, object, ReflectError, uuid, uuidPattern } from './config.ts';
import type { Binding } from './config.ts';

export type Evidence = {
  id: string; source: string; seq: number; time: string; author: string;
  kind: string; text: string;
};
export type Run = (args: string[]) => string;
export type SourceScan = {
  source: string; from: number; through: number; evidence: Evidence[]; checkedAt: string; gap: string | null;
};

const pageSize = 51;
const pageBudget = 80;
const rowPattern = new RegExp(
  '^\\[(\\d+)/(\\d+) seq=(\\d+) msg=(' + uuidPattern +
  ') time=(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\dZ) type=(human|agent|system|third_party_app)' +
  '((?: (?:replyCount=\\d+|replyTarget=[^\\s\\]]+|posted_by=voice_call|frames=1))*)\\] (.+?): (.*)$',
  'u',
);

// Raft 1.61 renders frame values at column zero and message continuations with
// two spaces. Frame values can contain user text and never become evidence.
const framePattern = /^\[raft (about|attachment|task|note|reaction|card|card-status|task-edit|value)(?: [a-z][a-z_-]*=[^\s\]]+)+\]$/u;
const quotedFrames = new Set(['about', 'attachment', 'note', 'card', 'task-edit', 'value']);
const frameActions = new Map([
  ['attachment', /^Download: raft attachment view /],
  ['task', /^Reply: raft task reply /],
  ['card-status', /^View: raft action view /],
]);

function contract(message: string): never {
  throw new ReflectError('RAFT_OUTPUT', message);
}

export function runRaft(args: string[]): string {
  try {
    return execFileSync('raft', args, { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    // Raw CLI failure output can contain message bodies and local configuration.
    throw new ReflectError('RAFT_READ', 'Raft failed, timed out, or denied this read.');
  }
}

export function readIdentity(run: Run): Binding['identity'] {
  const response = object(JSON.parse(run(['auth', 'whoami'])));
  const data = object(response.data);
  const server = object(data.server);
  if (response.ok !== true || data.serverConfirmed !== true ||
      typeof data.agentId !== 'string' || !uuid.test(data.agentId) ||
      typeof server.id !== 'string' || !uuid.test(server.id)) {
    throw new ReflectError('IDENTITY_MISMATCH', 'Raft did not confirm an agent and server identity.');
  }
  return { agentId: data.agentId, serverId: server.id };
}

export function readConversation(conversation: string, run: Run) {
  if (!conversation.startsWith('#')) return conversation;
  const output = run(['channel', 'info', conversation]);
  const name = /^Channel: (.+)$/m.exec(output)?.[1];
  const id = /^ID: (.+)$/m.exec(output)?.[1];
  if (name !== conversation || !id || !uuid.test(id)) contract('Raft did not confirm the authorized channel ID.');
  return id;
}

export function confirmIdentity(binding: Binding, run: Run) {
  const { agentId, serverId } = readIdentity(run);
  if (agentId !== binding.identity.agentId || serverId !== binding.identity.serverId ||
      readConversation(binding.conversation, run) !== binding.conversationId) {
    throw new ReflectError('IDENTITY_MISMATCH', 'The current Raft agent, server or conversation differs from the workspace binding.');
  }
}

export function discover(binding: Binding, run: Run) {
  const sources = new Set([binding.conversation, ...binding.threads.map((id) => binding.conversation + ':' + id)]);
  const lines = run(['thread', 'list']).trim().split('\n');
  const heading = /^Followed threads \((\d+)\):$/.exec(lines[0]);
  if (lines.length === 1 && lines[0] === 'No followed threads.') return [...sources];
  if (!heading || Number(heading[1]) !== lines.length - 1) contract('Unrecognized followed thread list.');
  for (const line of lines.slice(1)) {
    const match = new RegExp('^- (\\S+) \\(' + uuidPattern + ', parent=(\\S+), followedAt=\\S+, reason=\\S+\\)$').exec(line);
    if (!match) contract('Unrecognized followed thread row.');
    if (match[2] === binding.conversation && includesSource(binding, match[1]) && match[1] !== binding.conversation) {
      sources.add(match[1]);
    }
  }
  return [...sources];
}

export function parsePage(output: string, source: string, anchor: string) {
  const [header, ...bodyParts] = output.replace(/\n$/, '').split('\n\n');
  const lines = header.split('\n');
  const exit = 'Around: ' + anchor + '. Your read position did not move. To read new messages and mark them read, use --unread.';
  if (lines.pop() !== exit) contract('Raft did not confirm a read without moving the read position.');
  const older = lines.some((line) => line.startsWith('Older:'));
  const newer = lines.some((line) => line.startsWith('Newer:'));
  if (lines.some((line) => line.startsWith('Page cut at '))) {
    throw new ReflectError('PAGE_CUT', 'Raft cut the history page at its output size limit.');
  }
  if (lines.some((line) => !/^(Older|Newer|Coverage): /.test(line))) contract('Unrecognized Raft history navigation.');
  const rows: Evidence[] = [];
  let expectedRows = 0;
  let framed = false;
  let frame: string | undefined;
  let quoted = false;
  let systemText = false;
  for (const line of bodyParts.join('\n\n').split('\n')) {
    if (frame && quotedFrames.has(frame) && /^│(?: |$)/u.test(line)) {
      quoted = true;
      continue;
    }
    if (frame && quotedFrames.has(frame) && !quoted) contract('Raft frame is missing its quoted value.');

    const row = rowPattern.exec(line);
    if (row) {
      if (Number(row[1]) !== rows.length + 1 || (rows.length > 0 && Number(row[2]) !== expectedRows)) {
        contract('Raft message numbering is inconsistent.');
      }
      expectedRows = Number(row[2]);
      const seq = Number(row[3]);
      const time = row[5].replace(' ', 'T');
      if (!Number.isSafeInteger(seq) || seq <= (rows.at(-1)?.seq ?? 0) || !Number.isFinite(Date.parse(time))) {
        contract('Raft message sequence or time is invalid.');
      }
      framed = row[7].split(' ').includes('frames=1');
      frame = undefined;
      quoted = false;
      systemText = row[6] === 'system' || (framed && row[6] === 'third_party_app' && row[8].startsWith('@system.'));
      rows.push({ id: row[4], source, seq, time, kind: row[6], author: row[8], text: row[9] });
      continue;
    }
    const current = rows.at(-1);
    if (!frame && current && systemText && line.startsWith('  ↳ ')) {
      current.text += '\n' + line.slice(4);
      continue;
    }
    if (!frame && current && /^  │(?: |$)/u.test(line)) {
      current.text += '\n' + line.slice(4);
      systemText = false;
      continue;
    }
    if (/^  $|^$/.test(line) || (current && !frame && line.startsWith('  · reactions: '))) continue;
    const nextFrame = framed ? framePattern.exec(line) : null;
    if (nextFrame) {
      frame = nextFrame[1];
      quoted = false;
      continue;
    }
    if (frame && frameActions.get(frame)?.test(line)) {
      // Retain the metadata boundary, but an action can appear only once.
      frame = 'action';
      continue;
    }
    contract('Unrecognized Raft message body or continuation.');
  }
  if (frame && quotedFrames.has(frame) && !quoted) contract('Raft frame is missing its quoted value.');
  if (!rows.length || rows.length !== expectedRows || !rows.some((row) => row.id === anchor || (anchor.length === 8 && row.id.startsWith(anchor)))) {
    contract('Raft history page did not contain its anchor and all numbered messages.');
  }
  return { rows, older, newer };
}

export function historyArgs(source: string) {
  return /:#\d+$/.test(source) ? ['task', 'read', source] : ['message', 'read', '--target', source];
}

export function readAnchor(source: string, id: string, run: Run, limit = 1) {
  const page = parsePage(run([...historyArgs(source), '--around', id, '--limit', String(limit)]), source, id);
  if (limit === 1 && page.rows.length !== 1) contract('Raft did not return exactly the requested anchor.');
  return page;
}

function seed(source: string, run: Run) {
  if (/:#\d+$/.test(source)) {
    const view = run(['task', 'view', source]);
    const discussion = view.split(/^Discussion \(latest .*\):$/m)[1];
    const first = /^- \[msg=([a-f0-9]{8}) seq=\d+ /m.exec(discussion ?? '');
    if (!first) throw new ReflectError('NO_ANCHOR', 'No discussion anchor was returned by Raft task view.');
    return first[1];
  }

  const [parent, suffix] = source.slice(1).split(':');
  const label = source.startsWith('#') ? (suffix ? 'thread:' + parent + ':' + suffix : 'channel:' + parent) : null;
  // Only find a starting point here. Exact-conversation reads determine coverage.
  const search = ['message', 'search', '--target', source, '--sort', 'recent', '--limit', '50'];
  let offset = 0;
  for (let page = 0; page < 10; page++) {
    const output = run(offset ? [...search, '--offset', String(offset)] : search);
    const refs = [...output.matchAll(new RegExp('^<result ref="msg:(' + uuidPattern + ')">\\nSource: (.+)$', 'gm'))];
    const candidate = label ? refs.find((ref) => ref[2] === label) : refs[0];
    if (candidate) return candidate[1];
    const navigation = /^Filtered message results \(\d+ results · truncated=true · more results exist, page with --offset (\d+)\)$/m.exec(output);
    const next = Number(navigation?.[1]);
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  throw new ReflectError('NO_ANCHOR', 'No exact-conversation message anchor was returned by Raft search.');
}

export function scan(source: string, from: number, run: Run, oldAnchor?: string): SourceScan {
  const checkedAt = new Date().toISOString();
  let visits = 0;
  const read = (id: string) => {
    for (const limit of [pageSize, 25, 11, 5, 3]) {
      if (++visits > pageBudget) throw new ReflectError('PAGE_BUDGET', 'History page limit reached before a contiguous read completed.');
      try {
        return readAnchor(source, id, run, limit);
      } catch (error) {
        if (!(error instanceof ReflectError) || error.code !== 'PAGE_CUT' || limit === 3) throw error;
      }
    }
    return contract('No usable page size.');
  };
  const collect = new Map<string, Evidence>();
  const add = (rows: Evidence[]) => {
    for (const row of rows) if (row.seq > from) collect.set(row.id, row);
  };
  try {
    let first: ReturnType<typeof read>;
    try {
      first = read(oldAnchor ?? seed(source, run));
    } catch (error) {
      if (!oldAnchor || !(error instanceof ReflectError) || error.code !== 'RAFT_READ') throw error;
      first = read(seed(source, run));
    }
    add(first.rows);
    let tail = first;
    while (tail.newer) {
      const last = tail.rows[tail.rows.length - 1];
      tail = read(last.id);
      if (tail.rows[tail.rows.length - 1].seq <= last.seq) contract('Raft forward paging made no progress.');
      add(tail.rows);
    }
    let head = first;
    while (head.older && head.rows[0].seq > from) {
      const oldest = head.rows[0];
      head = read(oldest.id);
      if (head.rows[0].seq >= oldest.seq) contract('Raft backward paging made no progress.');
      add(head.rows);
    }
    const through = Math.max(from, tail.rows[tail.rows.length - 1].seq);
    return { source, from, through, evidence: [...collect.values()].sort((a, b) => a.seq - b.seq), checkedAt, gap: null };
  } catch (error) {
    if (!(error instanceof ReflectError)) throw error;
    return { source, from, through: from, evidence: [], checkedAt, gap: error.code + ' · ' + error.message };
  }
}

export const coverageNote = '覆盖主会话、当前 Raft 身份已关注的同会话线程和手工补充的线程。仅参与但未关注、未手填的线程可能缺失。';
