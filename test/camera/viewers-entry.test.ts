// Who watches the camera, through the programs as they really run: the bridge's `src/index.ts` with an app that holds
// the control channel and a stand-in for go2rtc, and behind it the kiosk's own proxy and display helper. The other
// tests build their parts themselves; this one proves that the parts are joined.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { CameraViewer } from '../../src/shared/camera-viewers.ts';
import type { Role } from '../../src/shared/roles.ts';

const KIOSK = join(import.meta.dirname, '..', '..', 'deploy', 'ansible', 'roles', 'kiosk', 'files');
const TOKENS: Record<Role, string> = {
  admin: 'admin-token-of-the-viewers-test-0000',
  panel: 'panel-token-of-the-viewers-test-0000',
  slicer: 'slicer-token-of-the-viewers-test-000',
};
const GUEST = 'Mara Beispiel';
const ADMIN = 'Jonas Muster';

let app: Server;
let channels: WebSocketServer;
let channel: ServerSocket | null;
let camera: WebSocketServer;
let children: ChildProcess[];
let sockets: WebSocket[];
let output: string;
let dir: string;
let base: string;

const ago = (seconds: number) =>
  new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function until<T>(
  read: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  what: string,
): Promise<T> {
  const end = Date.now() + 25_000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    if (children.some((child) => child.exitCode !== null))
      throw new Error(`Ended before ${what}:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Never: ${what}\n${output.slice(-3000)}`);
}

function run(script: string, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, [script], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  children.push(child);
  return child;
}

beforeEach(async () => {
  output = '';
  channel = null;
  children = [];
  sockets = [];
  dir = mkdtempSync(join(tmpdir(), 'bruno-viewers-'));
  app = createServer((req, res) => {
    res.writeHead(req.url === '/api/bridge/hello' ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ contract: 1, contracts: [1], event_types: [], items: [] }));
  });
  channels = new WebSocketServer({ noServer: true });
  app.on('upgrade', (req, raw, head) => {
    channels.handleUpgrade(req, raw, head, (ws) => {
      channel = ws;
    });
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  // go2rtc as far as a viewer sees it: every offer gets an answer.
  camera = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  camera.on('connection', (ws) =>
    ws.on('message', (data) => {
      if (String(data).includes('webrtc/offer'))
        ws.send(JSON.stringify({ type: 'webrtc/answer', value: 'v=0' }));
    }),
  );
  await new Promise<void>((resolve) => camera.once('listening', () => resolve()));

  const port = await freePort();
  base = `127.0.0.1:${port}`;
  run('src/index.ts', {
    ADMIN_TOKEN: TOKENS.admin,
    PANEL_TOKEN: TOKENS.panel,
    SLICER_TOKEN: TOKENS.slicer,
    APP_URL: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
    APP_API_TOKEN: `pq_${'a'.repeat(43)}`,
    GO2RTC_URL: `http://127.0.0.1:${(camera.address() as AddressInfo).port}`,
    MOCK_HARDWARE: 'true',
    LOG_LEVEL: 'debug',
    PORT: String(port),
    DATA_DIR: join(dir, 'data'),
  });
  await until(() => channel, 'the channel opened');
}, 40_000);

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  for (const child of children) {
    if (child.exitCode !== null) continue;
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await ended;
  }
  channel?.terminate();
  for (const ws of camera.clients) ws.terminate();
  camera.close();
  channels.close();
  await new Promise((resolve) => app.close(resolve));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const fromApp = (...viewers: CameraViewer[]) =>
  channel?.send(JSON.stringify({ type: 'camera.viewers', viewers }));

const call = (role: Role, path: string, body?: unknown) =>
  fetch(`http://${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${TOKENS[role]}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const names = async () => {
  const { viewers } = (await (await call('panel', '/api/camera/viewers')).json()) as {
    viewers: CameraViewer[];
  };
  return viewers.map(({ name }) => name);
};
const watching = (...wanted: string[]) =>
  until(
    async () => JSON.stringify((await names()).sort()) === JSON.stringify(wanted.sort()),
    `watched by [${wanted}]`,
  );

/** Everything the live WebSocket sends to a kind of token. */
function live(role: Role) {
  const messages: { type: string; viewers?: CameraViewer[] }[] = [];
  const socket = new WebSocket(`ws://${base}/api/printer/live`, {
    headers: { Authorization: `Bearer ${TOKENS[role]}` },
  });
  socket.on('message', (data) => messages.push(JSON.parse(String(data)) as (typeof messages)[number]));
  sockets.push(socket);
  return messages;
}

/** Opens the camera as a page does, up to go2rtc's answer. */
async function watch(role: Role, viewing: object) {
  const ticket = (await (await call(role, '/api/camera/live/ticket', viewing)).json()) as { ticket: string };
  const socket = new WebSocket(`ws://${base}/api/camera/live?ticket=${ticket.ticket}`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'webrtc/offer', value: 'v=0' })));
    socket.on('message', () => resolve());
  });
  return socket;
}

describe('the programs as they start', () => {
  it('show who watches through the app and directly to the panel, and to nobody else', async () => {
    const panel = live('panel');
    const slicer = live('slicer');
    await until(() => panel.some(({ type }) => type === 'camera_viewers'), 'the first list');
    expect(panel.find(({ type }) => type === 'camera_viewers')?.viewers).toEqual([]);

    fromApp({ id: 'user:7', name: GUEST, admin: false, since: ago(60) });
    await watching(GUEST);

    // A direct viewer, by name; the video plays by WebRTC, so the page closes its WebSocket and only reports.
    const page = { viewer_id: 'page-of-an-admin', person: { id: 'user:1', name: ADMIN } };
    const socket = await watch('admin', page);
    await watching(GUEST, ADMIN);
    socket.close();
    expect((await call('admin', '/api/camera/viewing', page)).status).toBe(204);
    await watching(GUEST, ADMIN);

    // The panel's own look at the camera is none; OrcaSlicer's page is.
    await watch('panel', page);
    await watch('slicer', page);
    await watching(GUEST, ADMIN, 'OrcaSlicer');

    await call('admin', '/api/camera/viewing/end', { viewer_id: page.viewer_id });
    fromApp();
    await watching('OrcaSlicer');
    const last = await until(
      () => panel.at(-1)?.type === 'camera_viewers' && panel.at(-1),
      'the last list on the live WebSocket',
    );
    expect(last.viewers).toMatchObject([{ id: 'bridge:orcaslicer', name: 'OrcaSlicer', admin: true }]);

    expect((await call('slicer', '/api/camera/viewers')).status).toBe(403);
    expect(slicer.map(({ type }) => type)).toContain('snapshot');
    expect(slicer.map(({ type }) => type)).not.toContain('camera_viewers');
    // The journal at its most talkative knows no name.
    expect(output).toContain('Camera viewers');
    expect(output).not.toMatch(/Mara|Beispiel|Jonas|Muster/);
  }, 45_000);

  it('wake the kiosk display for a viewer, keep it dimmed while a non-admin watches, then let it go on', async () => {
    const credentials = join(dir, 'credentials');
    const stateFile = join(dir, 'state.json');
    mkdirSync(credentials);
    writeFileSync(join(credentials, 'panel-token'), TOKENS.panel);
    const proxyPort = await freePort();
    run(join(KIOSK, 'proxy.mjs'), {
      CREDENTIALS_DIRECTORY: credentials,
      KIOSK_PROXY_PORT: String(proxyPort),
      BRIDGE_PORT: base.split(':')[1]!,
      KIOSK_STATE_FILE: stateFile,
      KIOSK_STANDBY_IMAGE: '',
    });
    await until(() => output.includes(String(proxyPort)), 'the proxy listened');
    // No display here: every ddcutil call fails, the states run all the same.
    run(join(KIOSK, 'display-idle.mjs'), {
      PATH: dir,
      KIOSK_PROXY_URL: `http://127.0.0.1:${proxyPort}`,
      KIOSK_STATE_FILE: stateFile,
      KIOSK_OFF_MODE: 'ddc-zero',
      KIOSK_IDLE_INPUT_MATCH: 'no such touchscreen',
      KIOSK_IDLE_DIM_SECONDS: '3',
      KIOSK_IDLE_OFF_SECONDS: '2',
      KIOSK_HDMI_SETTLE_MS: '0',
    });
    // What /panel hears of the display, from the proxy.
    const states: string[] = [];
    const events = await fetch(`http://127.0.0.1:${proxyPort}/kiosk/events`);
    void (async () => {
      for await (const chunk of events.body!.pipeThrough(new TextDecoderStream())) {
        states.push(...[...chunk.matchAll(/"state":"(\w+)"/g)].map((match) => match[1]!));
      }
    })().catch(() => {});
    const reached = (wanted: string) => until(() => states.at(-1) === wanted, `the display was ${wanted}`);

    await until(() => output.includes('printer reachable'), 'the helper saw the printer');
    await reached('standby');
    fromApp({ id: 'user:7', name: GUEST, admin: false, since: ago(0) });
    await reached('active');
    await reached('dimmed');
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(states.at(-1)).toBe('dimmed');

    fromApp();
    await reached('standby');
    expect(output).toContain('wake on camera_viewer (display was standby)');
    expect(output).not.toMatch(/Mara|Beispiel/);
  }, 60_000);
});
