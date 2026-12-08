import { ReflectError } from './config.ts';

export function errorInfo(error: unknown) {
  if (error instanceof ReflectError) return { code: error.code, message: error.message };
  if (error instanceof SyntaxError) return { code: 'INVALID_JSON', message: 'Expected valid JSON.' };
  return { code: 'LOCAL_FAILURE', message: 'Local storage or runtime operation failed. Check workspace access and the Node version.' };
}
