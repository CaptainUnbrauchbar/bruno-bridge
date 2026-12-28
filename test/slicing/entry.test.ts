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
import { zipArchive } from '../../src/adapters/slicer/zip.ts';
import { SPOOL_FRESH_MAX_AGE_MS } from '../../src/services/spools/service.ts';
import { boxStl } from '../../src/services/slicing/stl.ts';
import { exampleProject } from '../../src/shared/example-projects.ts';

const REQUEST = 17;
const FILE = 3;
const PROJECT_FILE = 4;
const PROJECT = Buffer.from(exampleProject('two-colours.3mf'));
const SPOOL = 7;
/** 35 of them fit on the bed. */
const MODEL = boxStl([40, 30, 10]);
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

/** Projects that once held the bridge up for seconds to a minute, or took hundreds of megabytes. */
const HOSTILE = (() => {
  const rels =
    '<Relationships><Relationship Target="/m.model" ' +
    'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
  const mesh = (id: number, paint = '') =>
    `<object id="${id}"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="9" y="0" z="0"/><vertex x="0" y="9" z="0"/>` +
    `<vertex x="0" y="0" z="9"/></vertices><triangles><triangle v1="0" v2="2" v3="1"${paint}/></triangles></mesh></object>`;
  const project = (objects: string, items: string, names: string[] = []) =>
    zipArchive([
      { name: '_rels/.rels', data: rels },
      {
        name: 'm.model',
        data: `<model><resources>${objects}</resources><build>${items}</build></model>`,
      },
      ...names.map((name) => ({ name, data: '' })),
    ]);
  const ids = Array.from({ length: 2400 }, (_, index) => index + 1);
  const parts = ids.map((id) => `<component objectid="${id}"/>`).join('');
  const divided = (levels: number): string => (levels === 0 ? '4' : `${divided(levels - 1).repeat(4)}3`);
  return [
    [
      'project_invalid',
      project(
        mesh(1),
        '<item objectid="1"/>',
        ids.slice(0, 20).map((id) => `Metadata/${id}${'slic'.repeat(15_000)}`),
      ),
    ],
    [
      'project_unsupported',
      project(
        `${ids.map((id) => mesh(id)).join('')}<object id="9000"><components>${parts}</components></object>`,
        '<item objectid="9000"/>'.repeat(5000),
      ),
    ],
    [
      'project_unsupported',
      project(
        mesh(1) +
          ids
            .slice(1)
            .map(
              (id) =>
                `<object id="${id}"><components>${'<component objectid="1"/>'.repeat(2000)}</components></object>`,
            )
            .join(''),
        '<item objectid="1"/>',
      ),
    ],
    ['project_invalid', project(mesh(1, ` paint_color="${divided(10)}"`), '<item objectid="1"/>')],
  ].map(([code, data], index) => ({ id: 90 + index, code: code as string, data: data as Buffer }));
})();

let server: Server;
let wss: WebSocketServer;
let bridge: ChildProcess;
let output: string;
let dataDir: string;
let bridgeUrl: string;
let socket: WebSocket | null;
let events: { type: string; data: Record<string, unknown> }[];
let previews: { path: string; bytes: number }[];
/** What the bridge sent over the channel, on every connection. */
let messages: Record<string, unknown>[];
/** While set, the app does not answer: the spools (a slicing begins) or the model (it fetches). */
let hold: { spools: Promise<void> | null; model: Promise<void> | null };
let asked: { spools: number; model: number };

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
  messages = [];
  hold = { spools: null, model: null };
  asked = { spools: 0, model: 0 };
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-entry-'));
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://app');
    const answer = (status: number, value?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    void body(req).then(async (sent) => {
      const files = `/api/bridge/requests/${REQUEST}/files`;
      if (url.pathname === '/api/bridge/hello')
        return answer(200, { contract: 1, contracts: [1], event_types: ['slicing_ended'] });
      if (url.pathname === '/api/admin/inventory/items') {
        asked.spools += 1;
        await hold.spools;
        return answer(200, { items: [SPOOL_ITEM] });
      }
      if (url.pathname === `/api/admin/inventory/items/${SPOOL}`) return answer(200, SPOOL_ITEM);
      if (url.pathname === files)
        return answer(200, {
          files: [
            { id: FILE, filename: 'clip.stl', size: MODEL.length },
            { id: PROJECT_FILE, filename: 'clip.3mf', size: PROJECT.length },
            ...HOSTILE.map(({ id, data }) => ({ id, filename: 'evil.3mf', size: data.length })),
          ],
        });
      if (url.pathname === `${files}/${PROJECT_FILE}`) {
        res.writeHead(200, { 'Content-Type': 'model/3mf', 'Content-Length': PROJECT.length });
        return res.end(PROJECT);
      }
      const hostile = HOSTILE.find(({ id }) => url.pathname === `${files}/${id}`);
      if (hostile) {
        res.writeHead(200, { 'Content-Type': 'model/3mf', 'Content-Length': hostile.data.length });
        return res.end(hostile.data);
      }
      if (url.pathname === `${files}/${FILE}`) {
        asked.model += 1;
        await hold.model;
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
      ws.on('message', (data) => {
        messages.push(JSON.parse((data as Buffer).toString('utf8')) as Record<string, unknown>);
      });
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

const ID_A = '5b0f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f60';
const ID_B = '6c1f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f61';
const headers = { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };

const tell = (message: Record<string, unknown>) => socket!.send(JSON.stringify(message));
const start = (id: string, profile: string, more: Record<string, unknown> = {}) =>
  tell({
    type: 'slicing.start',
    slicing_id: id,
    request_id: REQUEST,
    file_id: FILE,
    profile_id: profile,
    filament: { kind: 'spool', spool_id: SPOOL },
    rotate: null,
    orient: false,
    replaces_job_id: null,
    user_id: 2,
    ...more,
  });
const endOf = (id: string) =>
  events.find((event) => event.type === 'slicing_ended' && event.data.app_slicing_id === id)?.data;
const confirmed = (id: string) =>
  messages.filter((m) => m.type === 'slicing.discarded' && m.slicing_id === id).length;

async function requestJobs(): Promise<number[]> {
  const res = await fetch(`${bridgeUrl}/api/queue`, { headers });
  expect(res.status).toBe(200);
  const { jobs } = (await res.json()) as { jobs: { id: number; request_id: number | null }[] };
  return jobs.filter((job) => job.request_id === REQUEST).map((job) => job.id);
}

/** The channel open, a plate type set, and the catalog that follows from it: a server profile of it. */
async function ready(): Promise<string> {
  await until(() => socket, 'the channel opened');
  const plate = await fetch(`${bridgeUrl}/api/plate/type`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ type: 'textured_plate' }),
  });
  expect(plate.status).toBe(200);
  const catalog = await until(
    () => messages.find((m) => m.type === 'slicing.catalog' && m.available === true),
    'a catalog to slice with',
  );
  return (catalog.profiles as { id: string }[])[0]!.id;
}

function held(what: 'spools' | 'model'): () => void {
  let open!: () => void;
  hold[what] = new Promise((resolve) => (open = resolve));
  return () => {
    hold[what] = null;
    open();
  };
}

describe('the bridge as it starts', () => {
  it('slices with a spool of the app’s inventory, uploads the preview and reports the end', async () => {
    start(ID_A, await ready());

    const ended = await until(() => endOf(ID_A), 'the end');
    expect(ended).toMatchObject({
      app_slicing_id: ID_A,
      origin: 'app',
      request_id: REQUEST,
      status: 'done',
      error: null,
      filament: { material: 'PETG', color_hex: '#FF8800', spool_id: SPOOL },
    });
    expect(ended.job_id).toEqual(expect.any(Number));
    expect(previews).toEqual([{ path: `/api/bridge/slicings/${ID_A}/preview`, bytes: expect.any(Number) }]);
  }, 45_000);

  it('slices as many copies as the app asks for into one job, and says when they do not fit', async () => {
    const profile = await ready();
    start(ID_A, profile, { copies: 3 });
    const three = await until(() => endOf(ID_A), 'the end of three copies');
    expect(three).toMatchObject({ status: 'done', error: null, job_id: expect.any(Number) });
    expect(await requestJobs()).toEqual([three.job_id]);
    const shown = (await (
      await fetch(`${bridgeUrl}/api/slicings/${three.slicing_id as string}`, { headers })
    ).json()) as { copies: number };
    expect(shown.copies).toBe(3);

    // As many as the channel allows, but more than the bed holds.
    start(ID_B, profile, { copies: 100 });
    const many = await until(() => endOf(ID_B), 'the end of a hundred');
    expect(many).toMatchObject({
      status: 'failed',
      job_id: null,
      error: { code: 'copies_do_not_fit', detail: '35 of 100' },
    });
    // The three stay: a slicing that fails replaces nothing.
    expect(await requestJobs()).toEqual([three.job_id]);
  }, 45_000);

  it('slices a 3MF project in two colours into one job, beside the job of the STL', async () => {
    const profile = await ready();
    const catalog = messages.find((m) => m.type === 'slicing.catalog' && m.available === true);
    expect(catalog).toMatchObject({
      model_formats: ['stl', '3mf'],
      max_filaments: expect.any(Number),
      max_copies: 100,
      max_models: 16,
    });
    start(ID_A, profile);
    const stl = await until(() => endOf(ID_A), 'the end of the STL');
    start(ID_B, profile, {
      file_id: PROJECT_FILE,
      plate: 1,
      filament: null,
      filaments: [
        { colour: 1, filament: { kind: 'spool', spool_id: SPOOL } },
        { colour: 2, filament: { kind: 'material', material: 'PETG', color_hex: '#0000FF' } },
      ],
    });

    const ended = await until(() => endOf(ID_B), 'the end of the project');
    expect(ended).toMatchObject({
      status: 'done',
      error: null,
      plate: 1,
      filaments: [
        { colours: [1], material: 'PETG', color_hex: '#FF8800', spool_id: SPOOL },
        { colours: [2], material: 'PETG', color_hex: '#0000FF', spool_id: null },
      ],
      filament_changes: expect.any(Number),
    });
    expect((await requestJobs()).sort()).toEqual([stl.job_id, ended.job_id].sort());
    const { jobs } = (await (await fetch(`${bridgeUrl}/api/queue`, { headers })).json()) as {
      jobs: { id: number; filename: string; filaments: { color_hex: string }[] }[];
    };
    const job = jobs.find((entry) => entry.id === ended.job_id)!;
    expect(job.filename).toBe('clip.gcode.3mf');
    expect(job.filaments.map((entry) => entry.color_hex)).toEqual(['#FF8800', '#0000FF']);
  }, 45_000);

  it('goes on answering while it reads projects made to hold it up', async () => {
    const profile = await ready();
    let longest = 0;
    let asking = true;
    const asked = (async () => {
      while (asking) {
        const at = performance.now();
        expect((await fetch(`${bridgeUrl}/api/health`, { headers })).status).toBe(200);
        longest = Math.max(longest, performance.now() - at);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    for (const { id, code } of HOSTILE) {
      const slicing = `${id}0f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f60`;
      start(slicing, profile, { file_id: id });
      const ended = await until(() => endOf(slicing), `the end of ${id}`);
      expect(ended).toMatchObject({ status: 'failed', error: { code } });
    }
    asking = false;
    await asked;
    console.info(`The longest answer while hostile projects were read: ${Math.round(longest)} ms`);
    // On an idle machine below 50 ms; the limit leaves room for a busy one. It was 30 s.
    expect(longest).toBeLessThan(1000);
    expect(bridge.exitCode).toBeNull();
  }, 60_000);

  it('sends the catalog at once after the start and a change of the plate type, not after 30 s', async () => {
    const since = Date.now();
    await ready();
    expect(Date.now() - since).toBeLessThan(20_000);
  }, 45_000);

  it('hears a cancel and a sync while a slicing begins', async () => {
    const profile = await ready();
    // The spools read at the start are fresh enough for a while: only after that a slicing asks for them again.
    await new Promise((resolve) => setTimeout(resolve, SPOOL_FRESH_MAX_AGE_MS + 200));
    const before = asked.spools;
    const open = held('spools');
    start(ID_A, profile);
    await until(() => asked.spools > before, 'the spools asked for');
    messages = [];
    tell({ type: 'slicing.sync', open: [ID_A] });
    await until(() => messages.some((m) => m.slicing_id === ID_A), 'the answer to the sync');
    expect(messages.filter((m) => m.slicing_id === ID_A).map((m) => m.status)).toEqual(['waiting']);
    tell({ type: 'slicing.cancel', slicing_id: ID_A });
    // A second message proves that the first was heard before the slicing may go on.
    tell({ type: 'slicing.discard', slicing_id: ID_B });
    await until(() => confirmed(ID_B), 'the cancel heard');
    open();
    expect((await until(() => endOf(ID_A), 'the end')).status).toBe('cancelled');
    expect(await requestJobs()).toEqual([]);
  }, 45_000);

  it('stops a slicing under way when it is discarded, and confirms it', async () => {
    const profile = await ready();
    const open = held('model');
    start(ID_A, profile);
    await until(() => asked.model > 0, 'the model asked for');
    tell({ type: 'slicing.discard', slicing_id: ID_A });
    await until(() => confirmed(ID_A), 'the confirmation');
    open();
    expect(await until(() => endOf(ID_A), 'the end')).toMatchObject({ status: 'cancelled', job_id: null });
    // The slicer is free for the next.
    start(ID_B, profile);
    expect((await until(() => endOf(ID_B), 'the next')).status).toBe('done');
    expect(await requestJobs()).toEqual([endOf(ID_B)!.job_id]);
  }, 45_000);

  it('takes a discard that comes with a new connection, as often as it is told', async () => {
    const profile = await ready();
    start(ID_A, profile);
    const ended = await until(() => endOf(ID_A), 'the end');
    expect(await requestJobs()).toEqual([ended.job_id]);
    const old = socket!;
    old.terminate();
    await until(() => socket !== old, 'a new connection');
    tell({ type: 'slicing.discard', slicing_id: ID_A });
    await until(() => confirmed(ID_A) === 1, 'the confirmation');
    expect(await requestJobs()).toEqual([]);
    tell({ type: 'slicing.discard', slicing_id: ID_A });
    await until(() => confirmed(ID_A) === 2, 'the second confirmation');
  }, 45_000);

  it('keeps one job when the same file is sliced twice without a word of the first', async () => {
    const profile = await ready();
    start(ID_A, profile);
    await until(() => endOf(ID_A), 'the first');
    start(ID_B, profile);
    const second = await until(() => endOf(ID_B), 'the second');
    expect(await requestJobs()).toEqual([second.job_id]);
  }, 45_000);
});
