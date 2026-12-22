// However the bridge ends, its log says so in the last line: `src/index.ts` in a process of its own that ends without
// a word of its own code, and after a fault at the start.

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let dataDir: string;
/** Holds a port of 127.0.0.1. */
let holder: Server;
let port: number;
let bridge: ChildProcess;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-last-line-'));
  holder = createServer().listen(0, '127.0.0.1');
  await once(holder, 'listening');
  port = (holder.address() as AddressInfo).port;
});
afterEach(async () => {
  if (bridge.exitCode === null) {
    const ended = once(bridge, 'exit');
    bridge.kill('SIGKILL');
    await ended;
  }
  holder.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Runs the bridge until it ends by itself; its exit code and its log. */
async function runToTheEnd(...nodeArgs: string[]) {
  const child = spawn(process.execPath, [...nodeArgs, 'src/index.ts'], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      ADMIN_TOKEN: 'admin-token-of-the-last-line-test-00',
      PANEL_TOKEN: 'panel-token-of-the-last-line-test-00',
      SLICER_TOKEN: 'slicer-token-of-the-last-line-test-0',
      MOCK_HARDWARE: 'true',
      NFC_ENABLED: 'false',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  bridge = child;
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
  const [code] = (await once(child, 'close')) as [number | null];
  const lines = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { level: string; msg: string; exit_code?: number });
  return { code, lines };
}

it('says so of an end nobody announced', async () => {
  holder.close();
  const { code, lines } = await runToTheEnd(
    '--import',
    'data:text/javascript,setTimeout(()=>process.exit(3),3000)',
  );
  expect(code).toBe(3);
  expect(lines.at(-1)).toMatchObject({ level: 'error', msg: 'The bridge ended', exit_code: 3 });
}, 30_000);

it('says so after a fault that ends it', async () => {
  // Its port is taken.
  const { code, lines } = await runToTheEnd();
  expect(code).toBe(1);
  expect(lines.at(-2)).toMatchObject({ level: 'error', msg: 'Uncaught exception' });
  expect(lines.at(-1)).toMatchObject({ level: 'error', msg: 'The bridge ended', exit_code: 1 });
}, 30_000);
