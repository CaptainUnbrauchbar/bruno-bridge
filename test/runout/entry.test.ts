// A run-out in the middle of a print through the bridge as it really starts: `src/index.ts` in a process of its own,
// with a printer on a loopback address that speaks MQTT as the P2S does, and an app that takes events and bookings.
// The print runs already when the bridge starts (its start needs the printer's FTPS port), which also proves that
// a restart in the middle keeps everything. The other tests build the services themselves; this one proves what the
// entry hands them.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { MQTT_PORT } from '../../src/adapters/printer/mqtt.ts';
import { openDatabase } from '../../src/db/database.ts';
import { DATABASE_FILE } from '../../src/db/index.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createPrintHistory } from '../../src/services/history/service.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { createSlotAssignmentStore } from '../../src/services/slots/store.ts';
import { BookingsBodySchema, EventsBodySchema, type Booking, type Notice } from '../../src/shared/channel.ts';
import type { Runout } from '../../src/shared/runout.ts';
import { ACCESS_CODE, SERIAL, startFakePrinter, type FakePrinter } from '../printer/fake-printer.ts';

/** Not 127.0.0.1: the MQTT port is the printer's own, and a broker of this computer may use it there. */
const PRINTER = '127.0.0.77';
const PANEL_TOKEN = 'panel-token-of-the-entry-test-000000';
const RUNOUT = 0x0700_8011;
const OLD = 7;
const NEW = 9;

const item = (id: number, name: string, quantity: number) => ({
  id,
  code: `F00${id}`,
  item_type: 'filament',
  name,
  quantity,
  attributes: { material: 'PLA', farbe_hex: '#161616', farbe_name: 'Black', tray_info_idx: 'GFL99' },
  updated_at: '2026-12-20T10:00:00Z',
  slicer_preset: null,
});

let app: Server;
let wss: WebSocketServer;
let printer: FakePrinter;
let bridge: ChildProcess;
let output: string;
let dataDir: string;
let bridgeUrl: string;
let events: Notice[];
let bookings: Booking[];
let print: Record<string, unknown>;

/** The report of the P2S with slots A1 (PETG) and A2 (PLA) as told. */
function report(change: { state: string; percent: number; layer: number; a2: boolean; error?: number }) {
  const tray = (id: number, material: string, filament: string) => ({
    id: String(id),
    state: 11,
    tray_type: material,
    tray_info_idx: filament,
    tray_color: '161616FF',
    tray_uuid: '0'.repeat(32),
    tag_uid: '0'.repeat(16),
    nozzle_temp_min: '190',
    nozzle_temp_max: '230',
    cali_idx: -1,
    remain: -1,
  });
  print = {
    command: 'push_status',
    gcode_state: change.state,
    print_error: change.error ?? 0,
    hms: [],
    task_id: '4711',
    subtask_name: 'lampshade',
    mc_percent: change.percent,
    layer_num: change.layer,
    total_layer_num: 200,
    nozzle_temper: 220,
    bed_temper: 60,
    ams_status: 768,
    sdcard: true,
    stat: '40258000',
    nozzle_diameter: '0.4',
    nozzle_type: 'HS01',
    device: {
      extruder: { info: [{ id: 0, snow: change.a2 ? 1 : 0xffff, filam_bak: [] }] },
      nozzle: { info: [{ diameter: 0.4, type: 'HS01' }] },
    },
    ams: {
      tray_exist_bits: change.a2 ? '3' : '1',
      tray_reading_bits: '0',
      tray_hall_out_bits: '0',
      tray_now: change.a2 ? '1' : '255',
      ams: [
        {
          id: '0',
          tray: [
            tray(0, 'PETG', 'GFG99'),
            change.a2 ? tray(1, 'PLA', 'GFL99') : { id: '1', state: 10 },
            { id: '2', state: 10 },
            { id: '3', state: 10 },
          ],
        },
      ],
    },
    vir_slot: [{ id: '255', tray_type: '', tray_info_idx: '', tray_color: '00000000' }],
  };
  printer.report({ print });
}

async function until<T>(
  read: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  what: string,
): Promise<T> {
  for (let tries = 0; tries < 400; tries += 1) {
    const value = await read();
    if (value) return value;
    if (bridge.exitCode !== null) throw new Error(`The bridge ended before ${what}:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Never: ${what}\n${output.slice(-3000)}`);
}

const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${bridgeUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${PANEL_TOKEN}`, 'Content-Type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const runout = async (): Promise<Runout | null> => {
  const res = await call('/api/runout').catch(() => null);
  return res?.ok ? ((await res.json()) as { runout: Runout | null }).runout : null;
};

/** A print of 100 g from A2 that runs, as the bridge before this one left it. */
function seed(): void {
  const db = openDatabase(join(dataDir, DATABASE_FILE));
  migrate(db);
  for (const [id, name, quantity] of [
    [OLD, 'PLA Black', 140],
    [NEW, 'PLA Black 2', 1000],
  ] as const)
    db.run(
      `INSERT INTO spool_copy (app_id, name, material, quantity_g, updated_at, synced_at) VALUES (?, ?, 'PLA', ?, ?, ?)`,
      id,
      name,
      quantity,
      '2026-12-20T10:00:00Z',
      '2026-12-20T10:00:00Z',
    );
  createSlotAssignmentStore(db).put({
    ams_id: 0,
    tray_id: 1,
    spool_id: OLD,
    source: 'manual',
    tray_uuid: null,
    assigned_at: '2026-12-20T10:00:00Z',
    cali_idx: null,
    cali_nozzle: null,
  });
  const history = createPrintHistory({ db, log: silentLogger });
  const queue = createQueueService({ db, log: silentLogger, onJobSaved: history.jobSaved });
  queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
  queue.confirmPlate();
  const job = queue.add({
    filename: 'lampshade.gcode.3mf',
    filePath: 'files/lampshade.gcode.3mf',
    plate: 1,
    requestId: 17,
    metadata: {
      filaments: [
        {
          id: 1,
          type: 'PLA',
          color_hex: '#161616',
          tray_info_idx: 'GFL99',
          used_grams: 100,
          used_meters: 33,
        },
      ],
      estimatedTimeSeconds: 9000,
      weightGrams: 100,
    },
  });
  queue.setPreflight(job.id, 'passed', {
    use_ams: true,
    ams_mapping: [1],
    ams_mapping2: [{ ams_id: 0, slot_id: 1 }],
  });
  queue.release(job.id);
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error('nothing started');
  queue.startSent(job.id, '4711');
  queue.printerObserved({ at: 2000, connected: true, gcodeState: 'RUNNING', printRef: '4711' });
  db.close();
}

beforeEach(async () => {
  output = '';
  events = [];
  bookings = [];
  print = {};
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-runout-'));
  seed();
  printer = await startFakePrinter({ host: PRINTER, port: MQTT_PORT, full: () => ({ print }) });
  app = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://app');
    const answer = (status: number, value?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const sent = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) : null;
      if (url.pathname === '/api/bridge/hello')
        return answer(200, { contract: 1, contracts: [1], event_types: ['print_paused', 'print_finished'] });
      if (url.pathname === '/api/admin/inventory/items')
        return answer(200, { items: [item(OLD, 'PLA Black', 140), item(NEW, 'PLA Black 2', 1000)] });
      if (url.pathname === '/api/bridge/events') {
        const { events: told } = EventsBodySchema.parse(sent);
        events.push(...(told as Notice[]));
        return answer(200, {
          events: told.map(({ id }) => ({ id, result: 'recorded', duplicate: false })),
        });
      }
      if (url.pathname === '/api/bridge/bookings') {
        const { bookings: told } = BookingsBodySchema.parse(sent);
        bookings.push(...told);
        return answer(200, {
          results: told.map((booking) => ({
            id: booking.id,
            result: 'booked',
            duplicate: false,
            spool: { id: booking.spool_id, remaining_g: booking.runout?.empty ? 0 : 962 },
          })),
        });
      }
      return answer(404, { error: { code: 'not_found', message: 'Unknown path.' } });
    });
  });
  wss = new WebSocketServer({ noServer: true });
  app.on('upgrade', (req, raw, head) => wss.handleUpgrade(req, raw, head, () => undefined));
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));

  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  bridgeUrl = `http://127.0.0.1:${port}`;
  report({ state: 'RUNNING', percent: 40, layer: 80, a2: true });
  bridge = spawn(process.execPath, ['src/index.ts'], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      ADMIN_TOKEN: 'admin-token-of-the-entry-test-000000',
      PANEL_TOKEN,
      SLICER_TOKEN: 'slicer-token-of-the-entry-test-00000',
      APP_URL: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
      APP_API_TOKEN: `pq_${'a'.repeat(43)}`,
      APP_SEND_BOOKINGS: 'true',
      PRINTER_HOST: PRINTER,
      PRINTER_SERIAL: SERIAL,
      PRINTER_ACCESS_CODE: ACCESS_CODE,
      GO2RTC_URL: 'off',
      NFC_ENABLED: 'false',
      QUEUE_AUTOSTART: 'false',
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
  for (const client of wss.clients) client.terminate();
  wss.close();
  app.closeAllConnections();
  await new Promise((resolve) => app.close(resolve));
  await printer.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const slotsFresh = () =>
  until(async () => {
    const res = await call('/api/slots').catch(() => null);
    return res?.ok && ((await res.json()) as { fresh: boolean }).fresh;
  }, 'the slots were fresh');

describe('a run-out, through the bridge as it starts', () => {
  it('the slot empties early and a new spool is in before the pause: the old one is asked about', async () => {
    await slotsFresh();
    report({ state: 'RUNNING', percent: 58, layer: 116, a2: true });
    report({ state: 'RUNNING', percent: 58, layer: 116, a2: false });
    await until(async () => {
      const { slots } = (await (await call('/api/slots')).json()) as {
        slots: { ams_id: number; tray_id: number; present: boolean | null }[];
      };
      return slots.some((slot) => slot.ams_id === 0 && slot.tray_id === 1 && slot.present === false);
    }, 'the slot was empty');
    report({ state: 'RUNNING', percent: 59, layer: 118, a2: true });
    await until(
      async () => (await call('/api/slots/0/1', { method: 'PUT', body: { spool_id: NEW } })).status === 200,
      'the new spool was assigned',
    );
    report({ state: 'PAUSE', percent: 60, layer: 120, a2: true, error: RUNOUT });
    const waiting = await until(async () => {
      const now = await runout();
      return now?.waiting && now;
    }, 'the run-out was seen');
    expect(waiting).toMatchObject({
      percent: 60,
      resume_blocked: false,
      spool: { id: OLD, name: 'PLA Black', code: 'F007' },
      left_g: 80,
      question: true,
      next: { by_itself: false, spool: { id: NEW, code: 'F009' } },
    });
    const answered = await call('/api/runout/answer', {
      method: 'PUT',
      body: { id: waiting.id, empty: true },
    });
    expect(answered.status).toBe(200);

    report({ state: 'RUNNING', percent: 60, layer: 120, a2: true });
    report({ state: 'RUNNING', percent: 90, layer: 180, a2: true });
    report({ state: 'FINISH', percent: 100, layer: 200, a2: true });
    await until(() => bookings.length === 2, 'the bookings');
    expect(bookings).toEqual([
      expect.objectContaining({
        spool_id: OLD,
        grams: 60,
        runout: expect.objectContaining({ layer: 120, empty: true }),
      }),
      expect.objectContaining({ spool_id: NEW, grams: 40 }),
    ]);
    expect(bookings[1]?.runout ?? null).toBeNull();
  }, 60_000);

  it('asks, tells the app, holds the resume, and books both spools with the answer at the end', async () => {
    await slotsFresh();
    report({ state: 'RUNNING', percent: 60, layer: 120, a2: true });
    report({ state: 'PAUSE', percent: 60, layer: 120, a2: false, error: RUNOUT });

    const waiting = await until(async () => {
      const now = await runout();
      return now?.resume_blocked && now;
    }, 'the run-out was seen');
    expect(waiting).toMatchObject({
      request_id: 17,
      slot: { ams_id: 0, tray_id: 1 },
      percent: 60,
      layer: 120,
      waiting: true,
      slot_present: false,
      spool: { id: OLD, name: 'PLA Black', code: 'F007' },
      left_g: 80,
      question: true,
      empty: null,
    });
    const paused = await until(() => events.find((event) => event.type === 'print_paused'), 'the notice');
    expect(paused.data).toMatchObject({
      cause: 'filament_runout',
      runout: {
        slot: { ams_id: 0, tray_id: 1 },
        spool: { id: OLD, name: 'PLA Black' },
        percent: 60,
        layer: 120,
      },
    });

    // Nothing goes to the printer while the slot is empty.
    const asked = printer.requests.length;
    expect((await call('/api/printer/resume', { method: 'POST' })).status).toBe(409);
    expect(printer.requests).toHaveLength(asked);
    const answered = await call('/api/runout/answer', {
      method: 'PUT',
      body: { id: waiting.id, empty: true },
    });
    expect(answered.status).toBe(200);

    report({ state: 'PAUSE', percent: 60, layer: 120, a2: true, error: RUNOUT });
    await until(async () => (await runout())?.choose_spool, 'the slot was filled');
    const assigned = await call('/api/slots/0/1', { method: 'PUT', body: { spool_id: NEW } });
    expect(assigned.status).toBe(200);
    expect(await runout()).toMatchObject({
      resume_blocked: false,
      empty: true,
      next: { by_itself: false, spool: { id: NEW }, same_color: true },
    });

    report({ state: 'RUNNING', percent: 60, layer: 120, a2: true });
    report({ state: 'RUNNING', percent: 90, layer: 180, a2: true });
    report({ state: 'FINISH', percent: 100, layer: 200, a2: true });
    await until(() => bookings.length === 2, 'the bookings');
    expect(bookings).toEqual([
      expect.objectContaining({
        spool_id: OLD,
        grams: 60,
        span: { from_percent: 0, to_percent: 60, from_layer: 0, to_layer: 120 },
        runout: expect.objectContaining({ layer: 120, empty: true, went_on_from: null }),
      }),
      expect.objectContaining({ spool_id: NEW, grams: 40 }),
    ]);
    expect(await runout()).toBeNull();
  }, 60_000);
});
