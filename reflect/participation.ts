import { ReflectError, uuid, uuidPattern } from './config.ts';
import type { Run } from './raft.ts';

const parts = /^#[\w.-]+(?::(?:[a-f0-9]{8}|#[1-9]\d*))?$/;
const searchPages = 5;

export function conversationTarget(value: string) {
  if (!parts.test(value)) throw new ReflectError('SCOPE_DENIED', 'Expected an exact Raft channel, thread or task target.');
  return value;
}

function profileHandle(run: Run) {
  const profile = run(['profile', 'show']);
  const handle = /^- Handle: (@[\w.-]+)$/m.exec(profile)?.[1];
  if (!handle || !/^- Type: agent$/m.test(profile)) {
    throw new ReflectError('RAFT_PROFILE', 'Raft did not confirm the current Agent handle.');
  }
  return handle;
}

export function discoverParticipation(run: Run) {
  const found = new Map<string, string | undefined>();
  const gaps = new Set<string>();
  try {
    const handle = profileHandle(run);
    let offset = 0;
    for (let page = 0; page < searchPages; page++) {
      const args = ['message', 'search', '--sender', handle, '--sort', 'recent', '--limit', '50'];
      const output = run(offset ? [...args, '--offset', String(offset)] : args);
      if (output.startsWith('No results.')) break;
      if (!output.startsWith('Filtered message results (')) {
        throw new ReflectError('SEARCH_FORMAT', 'Unknown Raft search receipt.');
      }
      const refs = new RegExp('^<result ref="msg:(' + uuidPattern + ')">\\nSource: (channel|thread):([^\\n]+)\\nSender: [^\\n]+ \\(agent\\)$', 'gm');
      for (const ref of output.matchAll(refs)) {
        if (ref[2] === 'channel' && ref[3].startsWith('task-')) {
          gaps.add('AUTHORED_TASK_ALIASES_USE_TASK_INVENTORY');
          continue;
        }
        const target = '#' + ref[3];
        if (!parts.test(target)) {
          gaps.add('UNSUPPORTED_SOURCE_KIND');
          continue;
        }
        if (!found.has(target)) found.set(target, ref[1]);
      }
      if (/^Source: (?!channel:|thread:)/m.test(output)) gaps.add('UNSUPPORTED_SOURCE_KIND');
      const next = Number(/^Filtered message results \(\d+ results · truncated=true · more results exist, page with --offset (\d+)\)$/m.exec(output)?.[1]);
      if (!Number.isSafeInteger(next) || next <= offset) break;
      offset = next;
      if (page === searchPages - 1) gaps.add('AUTHORED_SEARCH_PAGE_LIMIT');
    }
  } catch {
    gaps.add('AUTHORED_SEARCH_UNAVAILABLE');
  }

  try {
    const followed = run(['thread', 'list']).trim().split('\n');
    if (followed[0] !== 'No followed threads.') {
      const count = Number(/^Followed threads \((\d+)\):$/.exec(followed[0])?.[1]);
      if (count !== followed.length - 1) throw new ReflectError('THREAD_FORMAT', 'Unknown followed-thread receipt.');
      for (const line of followed.slice(1)) {
        const match = /^- (#\S+) \([a-f0-9-]+, parent=(#\S+), followedAt=\S+, reason=\S+\)$/.exec(line);
        if (!match || !parts.test(match[1]) || !match[1].startsWith(match[2] + ':')) {
          gaps.add('UNSUPPORTED_FOLLOWED_THREAD');
          continue;
        }
        if (!found.has(match[1])) found.set(match[1], undefined);
      }
    }
  } catch {
    gaps.add('FOLLOWED_THREADS_UNAVAILABLE');
  }

  for (const mode of ['following', 'mine']) {
    try {
      const output = run(mode === 'following' ? ['task', 'list', '--following'] : ['task', 'list', '--mine', '--status', 'all']);
      if (!output.startsWith(mode === 'following' ? '## Task conversations you follow on this server' : '## My assigned tasks on this server')) {
        throw new ReflectError('TASK_FORMAT', 'Unknown Raft task inventory receipt.');
      }
      for (const row of output.matchAll(/^- (\S+) /gm)) {
        if (!parts.test(row[1]) || !/:#\d+$/.test(row[1])) {
          gaps.add('UNSUPPORTED_TASK_TARGET');
          continue;
        }
        if (!found.has(row[1])) found.set(row[1], undefined);
      }
      if (mode === 'mine' && output.includes('Coverage: incomplete')) gaps.add('TASK_INVENTORY_PARTIAL');
    } catch {
      gaps.add('TASK_INVENTORY_UNAVAILABLE:' + mode);
    }
  }
  return { found, gaps: [...gaps] };
}

export function conversationScope(target: string, run: Run) {
  conversationTarget(target);
  const parent = target.split(':', 1)[0];
  const output = run(['channel', 'info', parent]);
  const id = /^ID: (.+)$/m.exec(output)?.[1];
  const visibility = /^Visibility: (public|private|joint)$/m.exec(output)?.[1];
  if (!id || !uuid.test(id) || !visibility || /^Channel: (.+)$/m.exec(output)?.[1] !== parent) {
    throw new ReflectError('SCOPE_UNAVAILABLE', 'Raft did not confirm the channel identity and visibility.');
  }
  // The exact source remains distinct from the parent, even at the same visibility.
  return { id: JSON.stringify([id, target.slice(parent.length)]), channelId: id, visibility, joined: /^Joined: yes$/m.test(output) };
}
