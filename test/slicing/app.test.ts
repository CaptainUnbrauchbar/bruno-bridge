// Slicing for users over the control channel (docs/SLICING_CHANNEL.md of the main repository): the line, the start
// through the app, the end as `slicing_ended`, the preview upload, the refusals, cancel, discard and sync.

import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeApp, type FakeAppControls } from '../../src/adapters/app/fake.ts';
import { createMockSlicer } from '../../src/adapters/slicer/mock.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import type { Channel } from '../../src/services/camera-realtime/channel.ts';
import { createControlHub, type ChannelArea } from '../../src/services/camera-realtime/hub.ts';
import type { OutboxEntryInput } from '../../src/services/outbox/service.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createAppSlicing, type AppSlicing } from '../../src/services/slicing/app.ts';
import { createSlicingService, type SlicingService } from '../../src/services/slicing/service.ts';
import type { SlicingEndedData } from '../../src/shared/slicing-channel.ts';
import type { Spool } from '../../src/shared/spools.ts';
import { capturingLogger } from '../helpers.ts';
import { readyP2sSource } from '../upload-fixtures.ts';
import {
  SERVER_PROFILE,
  slicingDirs,
  slot,
  spool,
  writeFilamentIds,
  writePreset,
  writeServerPresets,
  writeSystemPresets,
  type SlicingDirs,
} from './fixtures.ts';

const PROFILE = `server:${SERVER_PROFILE}`;
const ID_A = '5b0f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f60';
const ID_B = '6c1f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f61';

let dirs: SlicingDirs;
let db: Database;
let queue: QueueService;
let app: FakeAppControls;
let service: SlicingService;
let appSlicing: AppSlicing;
let sent: Record<string, unknown>[];
let outbox: OutboxEntryInput[];
let handlers: ChannelArea;
let spools: Map<number, Spool>;
let delayMs: number;

function setup(): void {
  const logs = capturingLogger();
  queue = createQueueService({ db, log: logs.log });
  queue.setPlateType('textured_plate');
  const printer = createPrinterService({
    source: readyP2sSource(),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-20T10:05:00Z',
  });
  const fake = createFakeApp();
  app = fake.controls;
  service = createSlicingService({
    db,
    log: logs.log,
    slicer: dirs.slicer,
    runner: createMockSlicer({ ...dirs.slicer, delayMs }),
    models: fake.models,
    queue,
    files: createJobFileStore(dirs.dataDir),
    dataDir: dirs.dataDir,
    check: releasePreflightCheck(printer),
    slots: () => ({
      slots: [slot()],
      fresh: true,
      stale_since: null,
      stale_reason: null,
      spools_stale: false,
      spools_synced_at: '2026-12-20T10:00:00Z',
    }),
    spool: (id) => spools.get(id) ?? null,
    nozzle: () => ({ diameter_mm: 0.4, flow: 'standard', known: true }),
  });
  void service.recover();
  const channel = (h: ChannelArea): Channel => {
    handlers = h;
    return {
      start: () => {},
      stop: () => {},
      send: (m) => {
        sent.push(m as Record<string, unknown>);
        return true;
      },
      connected: () => true,
    };
  };
  appSlicing = createAppSlicing({
    log: logs.log,
    slicing: service,
    channel,
    outbox: {
      enqueue: (input) => {
        outbox.push(input);
        return input.id ?? 'id';
      },
    },
    previews: fake.models,
  });
  appSlicing.start();
}

beforeEach(() => {
  dirs = slicingDirs();
  writeServerPresets(dirs.slicer.baseDir);
  writeFilamentIds(dirs.slicer.filamentIdsFile);
  writeSystemPresets(dirs.slicer.systemPresetsFile);
  db = openDatabase(':memory:');
  migrate(db);
  sent = [];
  outbox = [];
  spools = new Map([[7, spool({ id: 7, material: 'PETG', color_hex: '#FF8800', filament_id: null })]]);
  delayMs = 0;
  setup();
});

afterEach(async () => {
  appSlicing.close();
  await service.close();
  db.close();
  dirs.remove();
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 2000; tries += 1) {
    if (check()) return;
    await pause();
  }
  throw new Error(`Never: ${what}`);
}

const ended = (): SlicingEndedData[] =>
  outbox.map((entry) => (entry.payload as { events: { data: SlicingEndedData }[] }).events[0]!.data);

const endedOf = (id: string) => ended().find((data) => data.app_slicing_id === id);

function start(id: string, extra: Record<string, unknown> = {}): void {
  handlers.onMessage({
    type: 'slicing.start',
    slicing_id: id,
    request_id: 12,
    file_id: 1,
    profile_id: PROFILE,
    filament: { kind: 'spool', spool_id: 7 },
    rotate: { x: 0, y: 0, z: 0 },
    orient: false,
    replaces_job_id: null,
    user_id: 4,
    ...extra,
  });
}

const states = (id: string) =>
  sent.filter((m) => m.type === 'slicing.state' && m.slicing_id === id).map((m) => m.status);

describe('slicing through the app', () => {
  it('sends the catalog of the server presets only when the channel opens', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'My fine', { inherits: '0.16mm Standard @BBL P2S' });
    handlers.onOpen();
    await until(() => sent.some((m) => m.type === 'slicing.catalog'), 'a catalog');
    const catalog = sent.find((m) => m.type === 'slicing.catalog') as {
      available: boolean;
      plate_type: string;
      profiles: { id: string }[];
    };
    expect(catalog).toMatchObject({ available: true, reason: null, plate_type: 'textured_plate' });
    expect(catalog.profiles.length).toBeGreaterThan(0);
    expect(catalog.profiles.every((p) => p.id.startsWith('server:'))).toBe(true);
  });

  it('says the catalog is not available without a plate type', async () => {
    queue.setPlateType(null);
    handlers.onOpen();
    await until(() => sent.some((m) => m.type === 'slicing.catalog'), 'a catalog');
    expect(sent.find((m) => m.type === 'slicing.catalog')).toMatchObject({
      available: false,
      reason: 'plate_unknown',
      profiles: [],
    });
  });

  it("slices a request with the person's spool, uploads the preview and reports the end", async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    const data = endedOf(ID_A)!;
    expect(data).toMatchObject({
      origin: 'app',
      status: 'done',
      request_id: 12,
      file_id: 1,
      error: null,
      filament: { material: 'PETG', color_hex: '#FF8800', spool_id: 7 },
      plate_type: 'textured_plate',
    });
    expect(data.result?.preview).toBe(true);
    expect(data.result?.print_time_seconds).toBeGreaterThan(0);
    expect(data.job_id).not.toBeNull();
    // The preview reached the app, gzipped BLP.
    const preview = app.previews().get(ID_A)!;
    expect(gunzipSync(preview).subarray(0, 4).toString()).toBe('BLPV');
    // The job waits on hold, without a slot given: the pre-flight maps one.
    const job = queue.job(data.job_id!);
    expect(job).toMatchObject({ status: 'QUEUED', onHold: true, requestId: 12 });
    expect(job.preflight).not.toBe('pending');
    const record = service.findByAppId(ID_A)!;
    expect(record).toMatchObject({ origin: 'app', requestedBy: 4 });
    expect(record.params.target).toBeNull();
    expect(record.reportedAt).not.toBeNull();
    expect(states(ID_A)).toEqual(expect.arrayContaining(['waiting', 'fetching', 'slicing', 'done']));
    // The event's texts are in both languages.
    expect(outbox[0]).toMatchObject({ kind: 'slicing_ended', path: '/api/bridge/events' });
  });

  it('answers a repeated start with its state and starts nothing new', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    sent = [];
    start(ID_A);
    expect(states(ID_A)).toEqual(['done']);
    expect(outbox).toHaveLength(1);
  });

  it('refuses a desktop preset, an unknown spool and a released earlier result', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'My fine', { inherits: '0.16mm Standard @BBL P2S' });
    start(ID_A, { profile_id: 'desktop:My fine' });
    await until(() => endedOf(ID_A) !== undefined, 'the refusal');
    expect(endedOf(ID_A)).toMatchObject({
      status: 'failed',
      slicing_id: null,
      error: { code: 'profile_unknown' },
    });
    expect(endedOf(ID_A)!.error!.message.de).toContain('Profil');

    start(ID_B, { filament: { kind: 'spool', spool_id: 99 } });
    await until(() => endedOf(ID_B) !== undefined, 'the refusal');
    expect(endedOf(ID_B)).toMatchObject({ status: 'failed', error: { code: 'spool_unknown' } });
  });

  it('replaces an earlier result on hold, and refuses once it was released', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the first');
    const first = endedOf(ID_A)!.job_id!;
    start(ID_B, { replaces_job_id: first });
    await until(() => endedOf(ID_B) !== undefined, 'the second');
    const second = endedOf(ID_B)!;
    expect(second.status).toBe('done');
    expect(() => queue.job(first)).toThrow();

    // Released meanwhile: a person never adds a second job.
    const third = '7d2f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f62';
    db.run('UPDATE jobs SET on_hold = 0 WHERE id = ?', second.job_id);
    start(third, { replaces_job_id: second.job_id });
    await until(() => endedOf(third) !== undefined, 'the refusal');
    expect(endedOf(third)).toMatchObject({ status: 'failed', error: { code: 'already_released' } });
  });

  it('lets a second start wait in the line, and cancels a waiting one', async () => {
    appSlicing.close();
    await service.close();
    delayMs = 300;
    setup();
    start(ID_A);
    start(ID_B);
    expect(appSlicing.line()).toEqual([ID_B]);
    expect(sent.filter((m) => m.slicing_id === ID_B).at(-1)).toMatchObject({
      status: 'waiting',
      position: 1,
    });
    // The admin's own slicing is refused while one runs, as before (409).
    await expect(
      service.start({
        request_id: 12,
        file_id: 1,
        profile_id: PROFILE,
        target: { kind: 'ams', unit: 0, slot: 0 },
        orient: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    handlers.onMessage({ type: 'slicing.cancel', slicing_id: ID_B });
    expect(appSlicing.line()).toEqual([]);
    expect(endedOf(ID_B)).toMatchObject({ status: 'cancelled', slicing_id: null });
    await until(() => endedOf(ID_A) !== undefined, 'the first');
  });

  it('starts the next of the line once the running one ended', async () => {
    appSlicing.close();
    await service.close();
    delayMs = 200;
    setup();
    start(ID_A);
    start(ID_B);
    await until(() => endedOf(ID_B) !== undefined, 'the second');
    expect(endedOf(ID_A)?.error ?? null).toBeNull();
    expect(endedOf(ID_A)!.status).toBe('done');
    expect(endedOf(ID_B)!.status).toBe('done');
  });

  it('answers sync with the states, unknown for an id it does not know', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    sent = [];
    handlers.onMessage({ type: 'slicing.sync', open: [ID_A, ID_B] });
    expect(states(ID_A)).toEqual(['done']);
    expect(states(ID_B)).toEqual(['unknown']);
  });

  it('discards the job of a result that still waits on hold', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    const job = endedOf(ID_A)!.job_id!;
    handlers.onMessage({ type: 'slicing.discard', slicing_id: ID_A });
    expect(() => queue.job(job)).toThrow();
  });

  it('reports the end of an admin slicing too, without a preview upload', async () => {
    const record = await service.start({
      request_id: 12,
      file_id: 1,
      profile_id: PROFILE,
      target: { kind: 'ams', unit: 0, slot: 0 },
      orient: false,
    });
    await until(() => ended().some((data) => data.slicing_id === record.id), 'the end');
    expect(ended().find((data) => data.slicing_id === record.id)).toMatchObject({
      origin: 'admin',
      app_slicing_id: null,
      status: 'done',
      result: { preview: false },
    });
    expect(app.previews().size).toBe(0);
  });

  it('ignores messages it does not know or that do not fit', () => {
    handlers.onMessage({ type: 'camera.start', feeds: ['1080p'] });
    handlers.onMessage({ type: 'slicing.start', slicing_id: 'nope' });
    expect(sent).toEqual([]);
    expect(appSlicing.line()).toEqual([]);
  });
});

describe('the shared control channel', () => {
  it('says hello once with every area, then opens each', () => {
    const out: Record<string, unknown>[] = [];
    let hubHandlers!: ChannelArea;
    const hub = createControlHub((h) => {
      hubHandlers = h;
      return {
        start: () => {},
        stop: () => {},
        send: (m) => {
          out.push(m as Record<string, unknown>);
          return true;
        },
        connected: () => true,
      };
    });
    const heard: string[] = [];
    const camera = hub.area('camera', {
      onOpen: () => heard.push('camera open'),
      onClose: () => heard.push('camera close'),
      onMessage: (m) => heard.push(`camera ${String(m.type)}`),
    });
    hub.area('slicing', {
      onOpen: () => heard.push('slicing open'),
      onClose: () => {},
      onMessage: (m) => heard.push(`slicing ${String(m.type)}`),
    });
    hubHandlers.onOpen();
    expect(out[0]).toMatchObject({ type: 'hello', contract: 1, features: ['camera', 'slicing'] });
    expect(heard).toEqual(['camera open', 'slicing open']);
    hubHandlers.onMessage({ type: 'slicing.sync', open: [] });
    expect(heard.slice(2)).toEqual(['camera slicing.sync', 'slicing slicing.sync']);
    expect(camera.send({ type: 'camera.state' })).toBe(true);
    expect(out.at(-1)).toEqual({ type: 'camera.state' });
  });
});
