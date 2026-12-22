// One log line per request: method, path, status, duration and the kind of token. Never the query string, a
// header or a body – they can carry secrets.

import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env.ts';
import { CAMERA_VIEWING_END_PATH, CAMERA_VIEWING_PATH } from '../shared/camera-viewers.ts';
import type { Logger } from './log.ts';

/**
 * Asked every few seconds by whatever watches the bridge, or by every page that shows the camera (which would also
 * leave a record of when somebody watched); logged at `debug` to keep the journal readable.
 */
const QUIET_PATHS = new Set(['/api/health', CAMERA_VIEWING_PATH, CAMERA_VIEWING_END_PATH]);

export function requestLog(log: Logger) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const started = performance.now();
    await next();
    const fields = {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
      // Not set when the request was refused before a token was accepted.
      role: (c.get('role') as string | undefined) ?? null,
    };
    if (c.res.status >= 500) log.error('request', fields);
    else if (QUIET_PATHS.has(c.req.path) && c.res.status < 400) log.debug('request', fields);
    else log.info('request', fields);
  });
}
