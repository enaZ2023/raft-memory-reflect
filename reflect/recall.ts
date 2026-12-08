import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fields, object, ReflectError, string, threadId, uuid } from './config.ts';
import type { Binding } from './config.ts';
import { conversationScope } from './participation.ts';
import { readAnchor } from './raft.ts';
import type { Run } from './raft.ts';

type Pilot = Binding['identity'] & { appId: string; channelId: string };

function configuredPilot(root: string, identity: Binding['identity']): Pilot {
  try {
    const value = object(JSON.parse(readFileSync(join(root, 'recall.json'), 'utf8')));
    fields(value, ['agentId', 'serverId', 'appId', 'channelId']);
    const pilot = {
      agentId: string(value.agentId, 36), serverId: string(value.serverId, 36),
      appId: string(value.appId, 36), channelId: string(value.channelId, 36),
    };
    if (pilot.agentId === identity.agentId && pilot.serverId === identity.serverId &&
        uuid.test(pilot.appId) && uuid.test(pilot.channelId)) return pilot;
  } catch {
    throw new ReflectError('RECALL_DISABLED', 'Scoped recall needs a readable local pilot configuration.');
  }
  throw new ReflectError('RECALL_DISABLED', 'Scoped recall does not match this Agent and server.');
}

function appAllowed(appId: string, run: Run) {
  try {
    const result = object(JSON.parse(run(['integration', 'list', '--json'])));
    const apps = object(result.data).mcpApps;
    if (result.ok === true && Array.isArray(apps)) {
      const app = apps.map(object).find((row) => row.id === appId);
      if (app?.type === 'mcp' && app.grant === 'granted' && app.state === 'ready') return;
    }
  } catch {
    throw new ReflectError('RECALL_DISABLED', 'Raft could not verify current Reflect App access.');
  }
  throw new ReflectError('RECALL_DISABLED', 'The Reflect App grant is not ready for this Agent.');
}

export function recallTarget(root: string, identity: Binding['identity'], header: string, run: Run, now: number) {
  const pilot = configuredPilot(root, identity);
  appAllowed(pilot.appId, run);
  // The trusted runner operator supplies the outer delivery header, never quoted message text.
  // Raft read-back proves message membership and recency; a copied header is not an attestation.
  const parsed = /^\[target=(#[\w.-]+:#[1-9]\d*) msg=([a-f0-9-]+) time=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ) type=(human|agent|system)\]$/.exec(header);
  if (!parsed || !(uuid.test(parsed[2]) || threadId.test(parsed[2]))) {
    throw new ReflectError('SCOPE_DENIED', 'Use the current Raft task delivery header.');
  }
  const [, target, messageId, label, kind] = parsed;
  const time = Date.parse(label.replace(' ', 'T'));
  if (!Number.isFinite(time) || time > now + 5_000 || time < now - 30 * 60_000) {
    throw new ReflectError('SCOPE_DENIED', 'The task delivery is outside the current recall window.');
  }
  const scope = conversationScope(target, run);
  if (scope.channelId !== pilot.channelId || scope.visibility !== 'public' || !scope.joined) {
    throw new ReflectError('SCOPE_DENIED', 'The task is outside the enabled public project.');
  }
  const row = readAnchor(target, messageId, run).rows[0];
  if (row.kind !== kind || row.time !== label.replace(' ', 'T')) {
    throw new ReflectError('SCOPE_DENIED', 'The task delivery did not match the exact Raft message.');
  }
  return { target, delivery: row.id, channelId: scope.channelId, parent: target.split(':', 1)[0] };
}
