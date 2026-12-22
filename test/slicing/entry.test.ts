// Slicing for users through the bridge as it really starts: `src/index.ts` in a process of its own, with mock hardware
// and an app on 127.0.0.1 that speaks the HTTP calls and the control channel. The other tests build the services
// themselves; this one proves what the entry hands them (v0.11.0 forgot the spools, and every slicing with a spool
// failed).

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { boxStl } from '../../src/services/slicing/stl.ts';

const REQUEST = 17;
const FILE = 3;
const SPOOL = 7;
const MODEL = boxStl([20, 20, 10]);
const APP_TOKEN = `pq_${'a'.repeat(43)}`;
const ADMIN_TOKEN = 'admin-token-of-the-entry-test-000000';

const SPOOL_ITEM = {
  id: SPOOL,
  item_type: 'filament',
  name: 'PETG Orange',
  quantity: 800,
  attributes: { material: 'PETG', farbe_hex: '#FF8800', farbe_name: 'Orange' },
  updated_at: '2026-12-20T10:00:00Z',
  slicer_preset: null,
};

let server: Server;
let wss: WebSocketServer;
let bridge: ChildProcess;
let output: string;
let dataDir: string;
let bridgeUrl: string;
let socket: WebSocket | null;
let events: { type: string; data: Record<string, unknown> }[];
let previews: { path: string; bytes: number }[];

const body = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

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
  socket = null;
  events = [];
  previews = [];
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-entry-'));
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://app');
    const answer = (status: number, value?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    void body(req).then((sent) => {
      const files = `/api/bridge/requests/${REQUEST}/files`;
      if (url.pathname === '/api/bridge/hello')
        return answer(200, { contract: 1, contracts: [1], event_types: ['slicing_ended'] });
      if (url.pathname === '/api/admin/inventory/items') return answer(200, { items: [SPOOL_ITEM] });
      if (url.pathname === `/api/admin/inventory/items/${SPOOL}`) return answer(200, SPOOL_ITEM);
      if (url.pathname === files)
        return answer(200, { files: [{ id: FILE, filename: 'clip.stl', size: MODEL.length }] });
      if (url.pathname === `${files}/${FILE}`) {
        res.writeHead(200, { 'Content-Type': 'model/stl', 'Content-Length': MODEL.length });
        return res.end(MODEL);
      }
      if (req.method === 'PUT' && url.pathname.endsWith('/preview')) {
        previews.push({ path: url.pathname, bytes: sent.length });
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname === '/api/bridge/events') {
        const call = JSON.parse(sent.toString('utf8')) as {
          events: ((typeof events)[number] & { id: string })[];
        };
        events.push(...call.events);
        return answer(200, {
          events: call.events.map((event) => ({ id: event.id, result: 'recorded', duplicate: false })),
        });
      }
      return answer(404, { error: { code: 'not_found', message: 'Unknown path.' } });
    });
  });
  wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, raw, head) => {
    wss.handleUpgrade(req, raw, head, (ws) => {
      socket = ws;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const port = await freePort();
  bridgeUrl = `http://127.0.0.1:${port}`;
  bridge = spawn(process.execPath, ['src/index.ts'], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      ADMIN_TOKEN,
      PANEL_TOKEN: 'panel-token-of-the-entry-test-000000',
      SLICER_TOKEN: 'slicer-token-of-the-entry-test-00000',
      APP_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      APP_API_TOKEN: APP_TOKEN,
      MOCK_HARDWARE: 'true',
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
  socket?.terminate();
  wss.close();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the bridge as it starts', () => {
  it('slices with a spool of the app’s inventory, uploads the preview and reports the end', async () => {
    const channel = await until(() => socket, 'the channel opened');
    const headers = { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };
    const plate = await fetch(`${bridgeUrl}/api/plate/type`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ type: 'textured_plate' }),
    });
    expect(plate.status).toBe(200);
    // The mock writes its presets right after the start; the next catalog on the channel would take 30 s.
    let profile: { id: string } | undefined;
    for (let tries = 0; tries < 100 && !profile; tries += 1) {
      const res = await fetch(`${bridgeUrl}/api/slicing/profiles`, { headers });
      const { profiles } = (await res.json()) as { profiles: { id: string }[] };
      profile = profiles.find(({ id }) => id.startsWith('server:'));
      if (!profile) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(profile).toBeDefined();

    const slicingId = '5b0f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f60';
    channel.send(
      JSON.stringify({
        type: 'slicing.start',
        slicing_id: slicingId,
        request_id: REQUEST,
        file_id: FILE,
        profile_id: profile!.id,
        filament: { kind: 'spool', spool_id: SPOOL },
        rotate: null,
        orient: false,
        replaces_job_id: null,
        user_id: 2,
      }),
    );

    const ended = await until(() => events.find((event) => event.type === 'slicing_ended'), 'the end');
    expect(ended.data).toMatchObject({
      app_slicing_id: slicingId,
      origin: 'app',
      request_id: REQUEST,
      status: 'done',
      error: null,
      filament: { material: 'PETG', color_hex: '#FF8800', spool_id: SPOOL },
    });
    expect(ended.data.job_id).toEqual(expect.any(Number));
    expect(previews).toEqual([
      { path: `/api/bridge/slicings/${slicingId}/preview`, bytes: expect.any(Number) },
    ]);
  }, 45_000);
});
