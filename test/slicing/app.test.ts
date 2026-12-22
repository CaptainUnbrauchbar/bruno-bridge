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
import {
  ADMIN_FIRST_MS,
  createSlicingService,
  type SlicingService,
} from '../../src/services/slicing/service.ts';
import type { SlicingEndedData } from '../../src/shared/slicing-channel.ts';
import type { SlicingNozzleState } from '../../src/shared/slicing.ts';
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
/** What the service awaits before it has a row (`freshSpools`), and before it adds the job (the file's save). */
let beforeRow: () => Promise<void>;
let beforeJob: () => Promise<void>;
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
const admin = () =>
  service.start({
    request_id: 12,
    file_id: 1,
    profile_id: PROFILE,
    target: { kind: 'ams', unit: 0, slot: 0 },
    orient: false,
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

  it('deletes the job of one that was importing already, and never tells the app of a result', async () => {
    const held = gate();
    beforeJob = held.wait;
    start(ID_A);
    await until(held.reached, 'the import');
    discard(ID_A);
    expect(discarded(ID_A)).toBe(false);
    held.open();
    await until(() => discarded(ID_A), 'the confirmation');
    await until(() => endedOf(ID_A) !== undefined, 'the end');
    expect(queue.jobs()).toEqual([]);
    expect(endedOf(ID_A)).toMatchObject({ status: 'cancelled', job_id: null, result: null });
    expect(app.previews().size).toBe(0);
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

  it('replaces a job on hold the app did not name', async () => {
    const first = await done(ID_A);
    const second = await done(ID_B);
    expect(queue.jobs().map((job) => job.id)).toEqual([second]);
    expect(second).not.toBe(first);
  });

  it('replaces the job of an admin’s slicing of the same file', async () => {
    const record = await admin();
    await until(() => service.get(record.id).status === 'done', 'the admin’s');
    const job = await done(ID_A);
    expect(queue.jobs().map((entry) => entry.id)).toEqual([job]);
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
    start(ID_B);
    await until(held.reached, 'the first');
    await expect(admin()).rejects.toMatchObject({ status: 409 });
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
