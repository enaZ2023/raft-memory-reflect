import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export type Binding = {
  workspace: string;
  identity: { agentId: string; serverId: string };
  project: string;
  conversation: string;
  conversationId: string;
  threads: string[];
};

export class ReflectError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ReflectError('INVALID_INPUT', 'Expected an object.');
  }
  return value as Record<string, unknown>;
}

export function fields(input: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some((key) => !Object.hasOwn(input, key)) ||
      Object.keys(input).some((key) => !required.includes(key) && !optional.includes(key))) {
    throw new ReflectError('INVALID_INPUT', 'Unexpected or missing fields.');
  }
}

export function string(value: unknown, max = 4000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new ReflectError('INVALID_INPUT', 'Expected a nonblank string within the size limit.');
  }
  return value;
}

export function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ReflectError('INVALID_INPUT', 'Expected a nonnegative safe integer.');
  }
  return value;
}

export function date(value: unknown) {
  const day = string(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new ReflectError('INVALID_INPUT', 'Expected a calendar date (YYYY-MM-DD).');
  }
  return day;
}

export const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const uuid = new RegExp('^' + uuidPattern + '$');
export const threadId = /^[0-9a-f]{8}$/;

export function loadConfig(path: string): Omit<Binding, "identity" | "conversationId"> {
  const config = object(JSON.parse(readFileSync(path, 'utf8')));
  fields(config, ['workspace', 'project', 'conversation'], ['threads']);
  const workspace = string(config.workspace);
  const project = string(config.project, 100);
  const conversation = string(config.conversation, 150);
  const threads: unknown = Object.hasOwn(config, 'threads') ? config.threads : [];
  if (!isAbsolute(workspace) || !statSync(workspace).isDirectory() ||
      !/^(#[\w.-]+|dm:@[\w.-]+(?:~(?:agent|human))?)$/.test(conversation) ||
      !Array.isArray(threads) || !threads.every((id) => typeof id === 'string' && threadId.test(id))) {
    throw new ReflectError('INVALID_CONFIGURATION', 'Use an absolute workspace, one conversation and optional short thread IDs.');
  }
  return { workspace: realpathSync(workspace), project, conversation, threads };
}

export function scopeId(binding: Binding) {
  return JSON.stringify([binding.project, binding.conversationId]);
}

export function includesSource(binding: Binding, source: string) {
  return source === binding.conversation ||
    (source.startsWith(binding.conversation + ':') && threadId.test(source.slice(binding.conversation.length + 1)));
}
