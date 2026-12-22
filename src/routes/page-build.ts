// The build of a page the bridge serves (`/panel`, `/device`): a page that stays open for days compares the one it was
// loaded with to the one the bridge serves now, and reloads itself after a deploy.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The first 16 hex digits of a SHA-256 over the page's files. It changes exactly when a release changes what the page
 * loads – not at a restart of the same release, and not with a release that leaves the page alone. Opaque: no path,
 * host or anything of the environment goes into it.
 */
export function buildOf(files: Iterable<readonly [name: string, url: URL]>): string {
  const hash = createHash('sha256');
  for (const [name, url] of files) {
    const body = readFileSync(url);
    hash.update(`${name}\0${body.length}\0`);
    hash.update(body);
  }
  return hash.digest('hex').slice(0, 16);
}
