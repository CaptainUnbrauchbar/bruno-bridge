// The stills of prints through the bridge as it really starts: `src/index.ts` in a process of its own, with mock hardware
// and a go2rtc on 127.0.0.1 that answers with a picture. A job is uploaded, released and cancelled over the API.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeOrcaThreeMf } from '../upload-fixtures.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const ADMIN_TOKEN = 'admin-token-of-the-stills-test-00000';

let camera: Server;
let asked: Set<string>;
let bridge: ChildProcess;
let output: string;
let dataDir: string;
let bridgeUrl: string;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function until<T>(read: () => T | undefined | false | null, what: string): Promise<T> {
  for (let tries = 0; tries < 1500; tries += 1) {
    const value = read();
    if (value) return value;
    if (bridge.exitCode !== null) throw new Error(`The bridge ended before ${what}:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Never: ${what}\n${output.slice(-3000)}`);
}

beforeEach(async () => {
  output = '';
  asked = new Set();
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-stills-entry-'));
  camera = createServer((req, res) => {
    asked.add(req.url ?? '');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': JPEG.length });
    res.end(JPEG);
  });
  await new Promise<void>((resolve) => camera.listen(0, '127.0.0.1', resolve));
  const port = await freePort();
  bridgeUrl = `http://127.0.0.1:${port}`;
  bridge = spawn(process.execPath, ['src/index.ts'], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      ADMIN_TOKEN,
      PANEL_TOKEN: 'panel-token-of-the-stills-test-00000',
      SLICER_TOKEN: 'slicer-token-of-the-stills-test-0000',
      MOCK_HARDWARE: 'true',
      GO2RTC_URL: `http://127.0.0.1:${(camera.address() as AddressInfo).port}`,
      PRINT_STILLS_SECONDS: '5',
      PORT: String(port),
      DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bridge.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  bridge.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
});

afterEach(async () => {
  if (bridge.exitCode === null) {
    const ended = new Promise((resolve) => bridge.once('exit', resolve));
    bridge.kill();
    await ended;
  }
  camera.closeAllConnections();
  await new Promise((resolve) => camera.close(resolve));
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it('saves stills of a job’s print beside its events, and serves them to nobody', async () => {
  const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const call = async (method: string, path: string, value?: unknown) => {
    const res = await fetch(`${bridgeUrl}${path}`, {
      method,
      headers: value === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
    const text = await res.text();
    expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };
  await until(() => output.includes('"Listening"'), 'the bridge listened');
  expect(output).toContain('"print_stills":true');
  await call('PUT', '/api/plate/type', { type: 'textured_plate' });
  await call('POST', '/api/plate/confirm');
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(makeOrcaThreeMf([1]))]), 'box.gcode.3mf');
  const upload = await fetch(`${bridgeUrl}/api/jobs`, { method: 'POST', headers, body: form });
  expect(upload.status).toBe(201);
  const { id } = (await upload.json()) as { id: number };
  // What a person is shown before the release: the pre-flight check and its value.
  const { preflight_fingerprint } = await call('POST', `/api/jobs/${id}/preflight`);
  await call('POST', `/api/jobs/${id}/release`, { preflight_fingerprint });

  const dir = join(dataDir, 'stills');
  const folder = await until(() => existsSync(dir) && readdirSync(dir)[0], 'a folder of stills');
  expect(folder).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\dZ_print-\\d+_job-${id}$`));
  const pictures = () => readdirSync(join(dir, folder)).filter((name) => name.endsWith('.jpg'));
  await until(() => pictures().length >= 2, 'two stills');
  await call('POST', `/api/jobs/${id}/cancel`);
  const events = () =>
    readFileSync(join(dir, folder, 'events.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  await until(() => events().at(-1)?.result, 'the end of the print');
  expect(events()[0]).toMatchObject({ state: 'printing', print_error: null });
  expect(events().at(-1)).toMatchObject({ result: 'cancelled', failure_reason: null });

  expect(readFileSync(join(dir, folder, pictures()[0]!))).toEqual(JPEG);
  // Only the printer's stream was asked for, and no path of the bridge leads to a picture.
  expect([...asked]).toEqual(['/api/frame.jpeg?src=printer']);
  for (const path of [
    `/stills/${folder}/${pictures()[0]}`,
    `/api/stills/${folder}/${pictures()[0]}`,
    `/panel/..%2f..%2fstills%2f${folder}%2f${pictures()[0]}`,
  ]) {
    const res = await fetch(`${bridgeUrl}${path}`, { headers });
    expect(res.status, path).toBe(404);
  }
}, 60_000);
