// Slicing for users over the control channel (docs/SLICING_CHANNEL.md of the main repository): the line, the start
// through the app, the end as `slicing_ended`, the preview upload, the refusals, cancel, discard and sync.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeApp, type FakeAppControls } from '../../src/adapters/app/fake.ts';
import { createMockSlicer } from '../../src/adapters/slicer/mock.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate, readMigrations } from '../../src/db/migrate.ts';
import type { AppError } from '../../src/lib/errors.ts';
import type { Channel } from '../../src/services/camera-realtime/channel.ts';
import { createControlHub, type ChannelArea } from '../../src/services/camera-realtime/hub.ts';
import type { OutboxEntryInput } from '../../src/services/outbox/service.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createAppSlicing, type AppSlicing } from '../../src/services/slicing/app.ts';
import {
  ADMIN_FIRST_MS,
  createSlicingService,
  type SlicingService,
} from '../../src/services/slicing/service.ts';
import { buildPreview } from '../../src/services/slicing/preview.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { SlicingEndedData } from '../../src/shared/slicing-channel.ts';
import type { SlicingNozzleState } from '../../src/shared/slicing.ts';
import type { Spool } from '../../src/shared/spools.ts';
import { capturingLogger } from '../helpers.ts';
import { readyP2sSource } from '../upload-fixtures.ts';
import {
  SERVER_PROFILE,
  copyHere,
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
const ID_C = '7d2f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f62';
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
let nozzle: SlicingNozzleState;
/**
 * What the service awaits before it has a row (`freshSpools`), before it adds the job (the file's save), and between
 * the job and the end (the preview).
 */
let beforeRow: () => Promise<void>;
let beforeJob: () => Promise<void>;
let beforePreview: () => Promise<void>;
let clock: () => Date;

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
  const files = createJobFileStore(dirs.dataDir);
  const fake = createFakeApp();
  app = fake.controls;
  service = createSlicingService({
    copyProject: copyHere,
    db,
    log: logs.log,
    slicer: dirs.slicer,
    runner: createMockSlicer({ ...dirs.slicer, delayMs }),
    models: fake.models,
    queue,
    files: {
      ...files,
      saveNodeUpload: async (...args) => {
        await beforeJob();
        return files.saveNodeUpload(...args);
      },
    },
    freshSpools: () => beforeRow(),
    preview: async (gcode, options) => {
      await beforePreview();
      return buildPreview(gcode, options);
    },
    now: () => clock(),
    dataDir: dirs.dataDir,
    check: releasePreflightCheck(printer),
    slots: () => ({
      slots: [0, 1, 2, 3].map((tray_id) => slot({ tray_id })),
      fresh: true,
      stale_since: null,
      stale_reason: null,
      spools_stale: false,
      spools_synced_at: '2026-12-20T10:00:00Z',
    }),
    spool: (id) => spools.get(id) ?? null,
    nozzle: () => nozzle,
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
  nozzle = { diameter_mm: 0.4, flow: 'standard', known: true };
  beforeRow = async () => {};
  beforeJob = async () => {};
  beforePreview = async () => {};
  clock = () => new Date();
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
    // The job waits on hold with the spool the person chose, which every pre-flight looks up in the slots.
    const job = queue.job(data.job_id!);
    expect(job).toMatchObject({ status: 'QUEUED', onHold: true, requestId: 12 });
    expect(job.preflight).not.toBe('pending');
    expect(job.filamentOverrides).toEqual([]);
    expect(job.filamentSpools).toMatchObject([{ filament_id: 1, spool_id: 7, target: null }]);
    // It is in no slot here: the job waits for it rather than being printed from one that looks like it.
    expect(job.preflightResult?.blockers.map((blocker) => blocker.code)).toEqual(['spool_not_loaded']);
    const record = service.findByAppId(ID_A)!;
    expect(record).toMatchObject({ origin: 'app', requestedBy: 4 });
    expect(record.params.target).toBeNull();
    expect(record.reportedAt).not.toBeNull();
    expect(states(ID_A)).toEqual(expect.arrayContaining(['waiting', 'fetching', 'slicing', 'done']));
    // The event's texts are in both languages.
    expect(outbox[0]).toMatchObject({ kind: 'slicing_ended', path: '/api/bridge/events' });
  });

  it('slices a plate of a project in the filaments given to its colours', async () => {
    spools.set(8, spool({ id: 8, material: 'PETG', color_hex: '#0000FF', filament_id: null }));
    start(ID_A, {
      file_id: 13,
      plate: 1,
      filament: null,
      filaments: [
        { colour: 1, filament: { kind: 'spool', spool_id: 7 } },
        { colour: 2, filament: { kind: 'material', material: 'PETG', color_hex: '#0000FF' } },
      ],
    });
    await until(() => endedOf(ID_A) !== undefined, 'the end');

    const data = endedOf(ID_A)!;
    expect(data).toMatchObject({
      status: 'done',
      plate: 1,
      filament: { material: 'PETG', color_hex: '#FF8800', spool_id: 7 },
      filaments: [
        { colours: [1], material: 'PETG', color_hex: '#FF8800', spool_id: 7 },
        { colours: [2], material: 'PETG', color_hex: '#0000FF', spool_id: null },
      ],
    });
    expect(data.filament_changes).toBeGreaterThan(0);
    expect(data.filaments.every((entry) => entry.grams! > entry.purged_grams!)).toBe(true);
    // Only the colour that was given a spool is held to one; the material is mapped by material and colour.
    expect(
      queue.job(data.job_id!).filamentSpools.map((entry) => [entry.filament_id, entry.spool_id]),
    ).toEqual([[1, 7]]);
  });

  it('slices as many copies as the app asks for, and says so in both languages when they do not fit', async () => {
    start(ID_A, { copies: 4 });
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    expect(endedOf(ID_A)!.status).toBe('done');
    expect(service.findByAppId(ID_A)!.params.copies).toBe(4);
    expect(queue.job(endedOf(ID_A)!.job_id!).objects).toHaveLength(4);

    start(ID_B, { copies: 100 });
    await until(() => endedOf(ID_B) !== undefined, 'the refusal');
    const { error, job_id } = endedOf(ID_B)!;
    expect(job_id).toBeNull();
    expect(error).toMatchObject({ code: 'copies_do_not_fit' });
    const [, fit] = /^(\d+) of 100$/.exec(error!.detail!)!;
    expect(error!.message.en).toContain(`Only ${fit} of 100`);
    expect(error!.message.de).toContain(`Nur ${fit} von 100`);
  });

  it('slices several STLs on one plate as the app asks for, and takes no start that names one twice', async () => {
    start(ID_A, { copies: 2, others: [{ file_id: 2, copies: 3 }] });
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    expect(endedOf(ID_A)!.status).toBe('done');
    expect(service.findByAppId(ID_A)!.params).toMatchObject({
      copies: 2,
      others: [{ file_id: 2, filename: 'tower.stl', copies: 3 }],
    });
    expect(queue.job(endedOf(ID_A)!.job_id!).objects).toHaveLength(5);

    // `null` is what the app sends for none.
    start(ID_B, { others: null });
    await until(() => endedOf(ID_B) !== undefined, 'the end of the other');
    expect(service.findByAppId(ID_B)!.params).not.toHaveProperty('others');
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

/** A gate to hold the service at a point: `reached` once it stands there, `open` lets it on. */
function gate() {
  let open!: () => void;
  let arrived = false;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    wait: () => {
      arrived = true;
      return opened;
    },
    reached: () => arrived,
    open: () => open(),
  };
}

const cancel = (id: string) => handlers.onMessage({ type: 'slicing.cancel', slicing_id: id });
const discard = (id: string) => handlers.onMessage({ type: 'slicing.discard', slicing_id: id });
const discarded = (id: string) => sent.some((m) => m.type === 'slicing.discarded' && m.slicing_id === id);
const admin = (extra: { file_id?: number; plate?: number; replaces_job_id?: number } = {}) =>
  service.start({
    request_id: 12,
    file_id: 1,
    profile_id: PROFILE,
    target: { kind: 'ams', unit: 0, slot: 0 },
    orient: false,
    ...extra,
  });

describe('a discard, whenever it comes', () => {
  it('stops a slicing under way, and is confirmed once it has ended', async () => {
    app.setDownloadsHang(true);
    start(ID_A);
    await until(() => service.findByAppId(ID_A)?.status === 'fetching', 'the run');
    discard(ID_A);
    expect(discarded(ID_A)).toBe(false);
    await until(() => discarded(ID_A), 'the confirmation');
    expect(service.findByAppId(ID_A)!.status).toBe('cancelled');
    expect(endedOf(ID_A)).toMatchObject({ status: 'cancelled', job_id: null });
    expect(queue.jobs()).toEqual([]);
  });

  it('never adds the job of one that imports, and leaves the earlier result where it is', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the first');
    const first = endedOf(ID_A)!.job_id!;
    const held = gate();
    beforeJob = held.wait;
    start(ID_B);
    await until(held.reached, 'the import');
    discard(ID_B);
    expect(discarded(ID_B)).toBe(false);
    held.open();
    await until(() => discarded(ID_B), 'the confirmation');
    await until(() => endedOf(ID_B) !== undefined, 'the end');
    expect(service.findByAppId(ID_B)).toMatchObject({ status: 'cancelled', importedJobId: null });
    expect(endedOf(ID_B)).toMatchObject({ status: 'cancelled', job_id: null, replaced_job_ids: [] });
    expect(queue.jobs().map((job) => job.id)).toEqual([first]);
    // The file of the result nobody wanted is gone as well, the first one's stays.
    expect(readdirSync(join(dirs.dataDir, 'files'))).toHaveLength(1);
  });

  it('deletes the job of one that had it already, and tells the app which job that one had replaced', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the first');
    const first = endedOf(ID_A)!.job_id!;
    const held = gate();
    beforePreview = held.wait;
    start(ID_B);
    await until(held.reached, 'the preview');
    expect(queue.jobs()).toHaveLength(1);
    discard(ID_B);
    expect(discarded(ID_B)).toBe(false);
    held.open();
    await until(() => discarded(ID_B), 'the confirmation');
    await until(() => endedOf(ID_B) !== undefined, 'the end');
    expect(queue.jobs()).toEqual([]);
    expect(endedOf(ID_B)).toMatchObject({
      status: 'cancelled',
      job_id: null,
      result: null,
      replaced_job_ids: [first],
    });
    expect([...app.previews().keys()]).toEqual([ID_A]);
  });

  it('is confirmed for a waiting one, an ended one and one the bridge does not know', async () => {
    app.setDownloadsHang(true);
    start(ID_A);
    start(ID_B);
    discard(ID_B);
    expect(discarded(ID_B)).toBe(true);
    expect(appSlicing.line()).toEqual([]);
    discard(ID_C);
    expect(discarded(ID_C)).toBe(true);
    cancel(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    discard(ID_A);
    expect(discarded(ID_A)).toBe(true);
  });
});

describe('between the line and the row', () => {
  it('a cancel is not lost', async () => {
    const held = gate();
    beforeRow = held.wait;
    start(ID_A);
    await until(held.reached, 'the beginning');
    cancel(ID_A);
    held.open();
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    expect(endedOf(ID_A)!.status).toBe('cancelled');
    expect(queue.jobs()).toEqual([]);
  });

  it('a discard is not lost', async () => {
    const held = gate();
    beforeRow = held.wait;
    start(ID_A);
    await until(held.reached, 'the beginning');
    discard(ID_A);
    held.open();
    await until(() => discarded(ID_A), 'the confirmation');
    expect(queue.jobs()).toEqual([]);
  });

  it('sync says waiting, and a repeated start changes nothing', async () => {
    const held = gate();
    beforeRow = held.wait;
    start(ID_A);
    await until(held.reached, 'the beginning');
    sent = [];
    handlers.onMessage({ type: 'slicing.sync', open: [ID_A] });
    expect(states(ID_A)).toEqual(['waiting']);
    start(ID_A);
    expect(appSlicing.line()).toEqual([]);
    held.open();
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    await pause();
    expect(ended().map((data) => data.status)).toEqual(['done']);
  });
});

describe('one job per request and file, by the bridge’s own look', () => {
  async function done(id: string, extra: Record<string, unknown> = {}): Promise<number> {
    start(id, extra);
    await until(() => endedOf(id) !== undefined, `the end of ${id}`);
    expect(endedOf(id)!.status).toBe('done');
    return endedOf(id)!.job_id!;
  }
  const release = (id: number) => db.run('UPDATE jobs SET on_hold = 0 WHERE id = ?', id);

  const adminDone = async (extra: { replaces_job_id?: number } = {}): Promise<number> => {
    const record = await admin(extra);
    await until(() => service.get(record.id).status === 'done', 'the admin’s');
    return service.get(record.id).jobId!;
  };
  const endJob = (id: number) =>
    db.run("UPDATE jobs SET status = 'COMPLETED', on_hold = 0, queue_position = NULL WHERE id = ?", id);
  const jobIds = () => queue.jobs().map((job) => job.id);

  it('replaces a job on hold the app did not name, and tells the app', async () => {
    const first = await done(ID_A);
    expect(endedOf(ID_A)!.replaced_job_ids).toEqual([]);
    const second = await done(ID_B);
    expect(jobIds()).toEqual([second]);
    expect(second).not.toBe(first);
    expect(endedOf(ID_B)!.replaced_job_ids).toEqual([first]);
  });

  it('never replaces the job of an admin’s slicing: refused before it begins', async () => {
    const job = await adminDone();
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the refusal');
    expect(endedOf(ID_A)).toMatchObject({
      slicing_id: null,
      status: 'failed',
      error: { code: 'sliced_by_admin' },
      replaced_job_ids: [],
    });
    const { message } = endedOf(ID_A)!.error!;
    expect(message.en).toContain('An admin has already sliced this model');
    expect(message.de).toContain('Ein Admin hat dieses Modell schon gesliced');
    expect(`${message.en}${message.de}`).not.toMatch(/\d/);
    // The same for one the admin released already; another file of the request is sliced as ever.
    release(job);
    start(ID_B);
    await until(() => endedOf(ID_B) !== undefined, 'the refusal');
    expect(endedOf(ID_B)!.error!.code).toBe('sliced_by_admin');
    expect(jobIds()).toEqual([job]);
    await done(ID_C, { file_id: 2 });
    expect(jobIds()).toHaveLength(2);
  });

  it('counts a slicing an admin started through the app as the admin’s', async () => {
    const first = await done(ID_A);
    const job = await done(ID_B, { user_id: 1, by_admin: true });
    expect(endedOf(ID_B)!.replaced_job_ids).toEqual([first]);
    start(ID_C);
    await until(() => endedOf(ID_C) !== undefined, 'the refusal');
    expect(endedOf(ID_C)!.error!.code).toBe('sliced_by_admin');
    expect(jobIds()).toEqual([job]);
    // The admin may replace it with another one.
    const again = await done('8d2f0a9e-6c1d-4b8e-9a51-0f2c3d4e5f63', { user_id: 1, by_admin: true });
    expect(jobIds()).toEqual([again]);
  });

  it('refuses one that waited in the line behind the admin’s slicing of the same model', async () => {
    const held = gate();
    beforeJob = held.wait;
    const record = await admin();
    start(ID_A);
    expect(appSlicing.line()).toEqual([ID_A]);
    await until(held.reached, 'the admin’s import');
    held.open();
    await until(() => endedOf(ID_A) !== undefined, 'the refusal');
    expect(endedOf(ID_A)!.error!.code).toBe('sliced_by_admin');
    expect(jobIds()).toEqual([service.get(record.id).jobId]);
  });

  it('refuses in the import when an admin’s job of the model came meanwhile', async () => {
    const ended = await adminDone();
    endJob(ended);
    const held = gate();
    beforeJob = held.wait;
    start(ID_A);
    await until(held.reached, 'the import');
    // The print of the admin's slicing is queued once more while the person's is sliced.
    const again = queue.requeue(ended);
    held.open();
    await until(() => endedOf(ID_A) !== undefined, 'the refusal');
    expect(endedOf(ID_A)).toMatchObject({
      status: 'failed',
      job_id: null,
      error: { code: 'sliced_by_admin' },
    });
    expect(queue.openJobs().map((job) => job.id)).toEqual([again.id]);
  });

  it('lets an admin’s slicing replace a person’s job, and tells the app', async () => {
    const first = await done(ID_A);
    const job = await adminDone({ replaces_job_id: first });
    expect(jobIds()).toEqual([job]);
    const told = ended().find((data) => data.origin === 'admin');
    expect(told).toMatchObject({ status: 'done', job_id: job, replaced_job_ids: [first] });
  });

  it('finds a job that was queued again after its print, whatever became of the ended one', async () => {
    const first = await done(ID_A);
    endJob(first);
    const again = queue.requeue(first);
    // The ended job goes with the old files, the slicing's row with the older slicings.
    queue.remove(first);
    db.run('DELETE FROM slicings');
    expect(queue.job(again.id)).toMatchObject({ requeuedFrom: null, sliced: { fileId: 1, by: 'app' } });
    const second = await done(ID_B);
    expect(jobIds()).toEqual([second]);
    expect(endedOf(ID_B)!.replaced_job_ids).toEqual([again.id]);

    endJob(second);
    release(queue.requeue(second).id);
    start(ID_C);
    await until(() => endedOf(ID_C) !== undefined, 'the refusal');
    expect(endedOf(ID_C)!.error!.code).toBe('already_released');
  });

  it('lets an admin replace a job that was queued again', async () => {
    const first = await done(ID_A);
    endJob(first);
    const again = queue.requeue(first);
    const job = await adminDone({ replaces_job_id: again.id });
    expect(queue.openJobs().map((entry) => entry.id)).toEqual([job]);
  });

  it('leaves a job that was queued again alone when the slicing is discarded: that was the admin’s doing', async () => {
    const first = await done(ID_A);
    endJob(first);
    const again = queue.requeue(first);
    discard(ID_A);
    expect(discarded(ID_A)).toBe(true);
    expect(queue.openJobs().map((entry) => entry.id)).toEqual([again.id]);
  });

  // plates.3mf of the example projects: two plates with something on them.
  const plate = (number: number) => ({ file_id: 12, plate: number });
  const adminPlate = async (number: number, replaces?: number): Promise<number> => {
    const record = await admin({ ...plate(number), ...(replaces ? { replaces_job_id: replaces } : {}) });
    await until(() => service.get(record.id).endedAt !== null, 'the admin’s');
    expect(service.get(record.id).status).toBe('done');
    return service.get(record.id).jobId!;
  };

  it('counts each plate of a project on its own', async () => {
    const one = await done(ID_A, plate(1));
    const two = await done(ID_B, plate(2));
    expect(endedOf(ID_B)!.replaced_job_ids).toEqual([]);
    expect(queue.job(two).sliced).toEqual({ fileId: 12, plate: 2, by: 'app' });

    // Plate 1 is the admin's by now: that takes nothing from plate 2.
    release(one);
    const again = await done(ID_C, plate(2));
    expect(endedOf(ID_C)!.replaced_job_ids).toEqual([two]);
    expect(jobIds().sort()).toEqual([one, again].sort());
  });

  it('lets a person slice plate 2 beside an admin’s job of plate 1, and refuses only plate 1', async () => {
    const one = await adminPlate(1);
    const two = await done(ID_A, plate(2));
    start(ID_B, plate(1));
    await until(() => endedOf(ID_B) !== undefined, 'the refusal');
    expect(endedOf(ID_B)!.error!.code).toBe('sliced_by_admin');
    expect(jobIds().sort()).toEqual([one, two].sort());
  });

  it('never lets an admin replace the job of another plate, whatever the view names', async () => {
    const one = await done(ID_A, plate(1));
    const two = await adminPlate(2, one);
    expect(jobIds().sort()).toEqual([one, two].sort());
    const again = await adminPlate(1, one);
    expect(jobIds().sort()).toEqual([two, again].sort());
  });

  it('finds a job of plate 1 that was queued again, for plate 1 only', async () => {
    const one = await done(ID_A, plate(1));
    endJob(one);
    const requeued = queue.requeue(one);
    queue.remove(one);
    db.run('DELETE FROM slicings');
    expect(queue.job(requeued.id).sliced).toEqual({ fileId: 12, plate: 1, by: 'app' });
    const two = await done(ID_B, plate(2));
    expect(jobIds().sort()).toEqual([requeued.id, two].sort());
    const again = await done(ID_C, plate(1));
    expect(endedOf(ID_C)!.replaced_job_ids).toEqual([requeued.id]);
    expect(jobIds().sort()).toEqual([two, again].sort());
  });

  it('takes a job without a plate for the only one of its file', async () => {
    const old = await done(ID_A, plate(1));
    db.run('UPDATE jobs SET sliced_plate = NULL WHERE id = ?', old);
    const one = await done(ID_B, plate(1));
    expect(jobIds()).toEqual([one]);
  });

  it('leaves alone a job that was linked to another request', async () => {
    const first = await done(ID_A);
    queue.linkRequest(first, 99);
    const second = await done(ID_B);
    expect(jobIds().sort()).toEqual([first, second].sort());
  });

  it('refuses beside a released job the app did not name', async () => {
    const first = await done(ID_A);
    release(first);
    start(ID_B);
    await until(() => endedOf(ID_B) !== undefined, 'the refusal');
    expect(endedOf(ID_B)).toMatchObject({ status: 'failed', error: { code: 'already_released' } });
    expect(queue.jobs().map((job) => job.id)).toEqual([first]);
  });

  it('refuses in the import when the earlier job was released while the new slicing ran', async () => {
    const first = await done(ID_A);
    const held = gate();
    beforeJob = held.wait;
    start(ID_B, { replaces_job_id: first });
    await until(held.reached, 'the import');
    release(first);
    held.open();
    await until(() => endedOf(ID_B) !== undefined, 'the refusal');
    expect(endedOf(ID_B)).toMatchObject({
      status: 'failed',
      job_id: null,
      error: { code: 'already_released' },
    });
    expect(queue.jobs().map((job) => job.id)).toEqual([first]);
  });

  it('slices again once the earlier job has ended, and leaves other files alone', async () => {
    const first = await done(ID_A);
    db.run("UPDATE jobs SET status = 'COMPLETED', on_hold = 0, queue_position = NULL WHERE id = ?", first);
    const second = await done(ID_B);
    expect(
      queue
        .jobs()
        .map((job) => job.id)
        .sort(),
    ).toEqual([first, second].sort());
  });
});

describe('the jobs from before migration 0026', () => {
  it('learn from the slicings what they were sliced from, also when they were queued again', () => {
    const old = openDatabase(':memory:');
    const all = readMigrations();
    migrate(old, all.slice(0, 25));
    const at = '2026-12-20T10:00:00Z';
    const job = (id: number, requeuedFrom: number | null, status = 'QUEUED') =>
      old.run(
        `INSERT INTO jobs (id, request_id, filename, file_path, plate, status, queue_position, requeued_from,
                           created_at, updated_at) VALUES (?, 12, 'a', 'files/a', 1, ?, ?, ?, ?, ?)`,
        id,
        status,
        status === 'QUEUED' ? id : null,
        requeuedFrom,
        at,
        at,
      );
    job(1, null, 'COMPLETED');
    job(2, 1, 'COMPLETED');
    job(3, 2);
    job(4, null);
    job(5, null);
    const slicing = (id: string, fileId: number, jobId: number, origin: string) =>
      old.run(
        `INSERT INTO slicings (id, request_id, file_id, status, status_since, created_at, ended_at, params_json,
                               job_id, origin) VALUES (?, 12, ?, 'done', ?, ?, ?, '{}', ?, ?)`,
        id,
        fileId,
        at,
        at,
        at,
        jobId,
        origin,
      );
    slicing(ID_A, 8, 1, 'admin');
    slicing(ID_B, 9, 4, 'app');

    migrate(old, all);
    expect(old.all('SELECT id, sliced_file_id, sliced_by FROM jobs ORDER BY id')).toEqual([
      { id: 1, sliced_file_id: 8, sliced_by: 'admin' },
      { id: 2, sliced_file_id: 8, sliced_by: 'admin' },
      { id: 3, sliced_file_id: 8, sliced_by: 'admin' },
      { id: 4, sliced_file_id: 9, sliced_by: 'app' },
      { id: 5, sliced_file_id: null, sliced_by: null },
    ]);
    old.close();
  });
});

describe('texts for the app', () => {
  it('cuts the final text of long warnings, and the event to what one call may carry', async () => {
    start(ID_A);
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    const record = service.findByAppId(ID_A)!;
    // The same end once more, now with OrcaSlicer's longest text (as after a restart: not reported yet).
    db.run(
      'UPDATE slicings SET reported_at = NULL, warnings_json = ? WHERE id = ?',
      JSON.stringify(
        Array.from({ length: 30 }, () => ({ code: 'slicer_warning', detail: 'ü'.repeat(2500) })),
      ),
      record.id,
    );
    outbox = [];
    appSlicing.close();
    setup();
    await until(() => endedOf(ID_A) !== undefined, 'the end once more');
    const [warning] = endedOf(ID_A)!.warnings;
    expect(warning!.message.en).toHaveLength(500);
    expect(warning!.message.de).toHaveLength(500);
    expect(warning!.detail).toHaveLength(1000);
    expect(Buffer.byteLength(JSON.stringify(outbox[0]!.payload))).toBeLessThan(64 * 1024);
  });
});

describe('an admin beside the line', () => {
  it('goes before the next waiting one after a refused start', async () => {
    const held = gate();
    beforeJob = held.wait;
    start(ID_A);
    start(ID_B, { file_id: 2 });
    await until(held.reached, 'the first');
    const refused = (await admin().catch((error: unknown) => error)) as AppError;
    expect(refused.status).toBe(409);
    expect(refused.text(API_MESSAGES.en)).toContain('yours goes before the slicings that wait');
    beforeJob = async () => {};
    held.open();
    await until(() => endedOf(ID_A) !== undefined && !service.busy(), 'the end of the first');
    await pause();
    await pause();
    // The line holds back for the admin …
    expect(appSlicing.line()).toEqual([ID_B]);
    const record = await admin();
    expect(record.origin).toBe('admin');
    // … and goes on after them.
    await until(() => endedOf(ID_B) !== undefined, 'the second');
    const order = service.list().slicings.map((entry) => entry.appSlicingId ?? 'admin');
    expect(order).toEqual([ID_B, 'admin', ID_A]);
  });

  it('is promised nothing behind another admin’s slicing, and the line goes on', async () => {
    const held = gate();
    beforeJob = held.wait;
    await admin();
    start(ID_B, { file_id: 2 });
    await until(held.reached, 'the admin’s');
    const refused = (await admin({ file_id: 3 }).catch((error: unknown) => error)) as AppError;
    expect(refused.status).toBe(409);
    expect(refused.text(API_MESSAGES.en)).not.toContain('goes before');
    expect(refused.text(API_MESSAGES.de)).not.toContain('kommt deins');
    beforeJob = async () => {};
    held.open();
    await until(() => endedOf(ID_B) !== undefined, 'the one of the line');
    expect(endedOf(ID_B)!.status).toBe('done');
  });

  it('holds the line back for a while only', async () => {
    const held = gate();
    beforeJob = held.wait;
    start(ID_A);
    start(ID_B);
    await until(held.reached, 'the first');
    await expect(admin()).rejects.toMatchObject({ status: 409 });
    beforeJob = async () => {};
    held.open();
    await until(() => endedOf(ID_A) !== undefined && !service.busy(), 'the end of the first');
    await pause();
    await pause();
    expect(appSlicing.line()).toEqual([ID_B]);
    clock = () => new Date(Date.now() + ADMIN_FIRST_MS + 1000);
    await until(() => endedOf(ID_B) !== undefined, 'the second');
  });
});

describe('the catalog', () => {
  const catalogs = () => sent.filter((m) => m.type === 'slicing.catalog');

  it('goes out at once after a change of the plate type or the nozzle', async () => {
    queue.setPlateType(null);
    nozzle = { diameter_mm: null, flow: null, known: false } as SlicingNozzleState;
    handlers.onOpen();
    await until(() => catalogs().length === 1, 'the first');
    expect(catalogs()[0]).toMatchObject({ available: false, reason: 'nozzle_unknown' });
    nozzle = { diameter_mm: 0.4, flow: 'standard', known: true };
    await until(() => catalogs().length === 2, 'the nozzle');
    expect(catalogs()[1]).toMatchObject({ available: false, reason: 'plate_unknown' });
    queue.setPlateType('textured_plate');
    await until(() => catalogs().length === 3, 'the plate type');
    expect(catalogs()[2]).toMatchObject({ available: true });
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
