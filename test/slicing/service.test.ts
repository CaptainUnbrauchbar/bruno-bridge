// Slicing from end to end, without OrcaSlicer and without the app: the mock slicer, the fake app, the real queue
// with its pre-flight against a printer that has white PLA in slot A1.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppDownloadTooLargeError, type AppModels } from '../../src/adapters/app/client.ts';
import { createFakeApp, type FakeAppControls } from '../../src/adapters/app/fake.ts';
import type { SlicerRunner } from '../../src/adapters/slicer/command.ts';
import { createMockSlicer, type MockSlicer } from '../../src/adapters/slicer/mock.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import type { SlicerExit } from '../../src/services/slicing/outcome.ts';
import {
  buildPreview,
  decodePreview,
  PreviewAbortedError,
  type PreviewBuilder,
} from '../../src/services/slicing/preview.ts';
import {
  createSlicingService,
  hasPieces,
  parseStatistics,
  SLICINGS_KEPT,
  type SlicingService,
  type SlicingServiceOptions,
  wholeSets,
} from '../../src/services/slicing/service.ts';
import { serializeSlicing } from '../../src/services/slicing/serialize.ts';
import { boxStl, stlBounds } from '../../src/services/slicing/stl.ts';
import type { SlicingRecord } from '../../src/services/slicing/store.ts';
import {
  SLICING_MAX_MODEL_BYTES,
  type SlicingNozzleState,
  type StartSlicingBody,
} from '../../src/shared/slicing.ts';
import { ProjectError, ReadingStopped } from '../../src/services/slicing/project/error.ts';
import { writeCleanCopy } from '../../src/services/slicing/project/copy.ts';
import { EXAMPLE_PROJECTS, exampleProject } from '../../src/shared/example-projects.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { Slot, SlotList } from '../../src/shared/slots.ts';
import { capturingLogger } from '../helpers.ts';
import { readyP2sSource } from '../upload-fixtures.ts';
import {
  SERVER_MACHINE,
  SERVER_PROFILE,
  serverMachine,
  slicingDirs,
  slot,
  spool,
  SYSTEM_MACHINE,
  writeFilamentIds,
  writePreset,
  writeServerPresets,
  writeSystemPresets,
  type SlicingDirs,
  copyHere,
} from './fixtures.ts';

const PROFILE = `server:${SERVER_PROFILE}`;
const START: StartSlicingBody = {
  request_id: 12,
  file_id: 1,
  profile_id: PROFILE,
  target: { kind: 'ams', unit: 0, slot: 0 },
  orient: false,
};

let dirs: SlicingDirs;
let db: Database;
let queue: QueueService;
let files: JobFileStore;
let app: FakeAppControls;
let models: AppModels;
let mock: MockSlicer;
let slots: Slot[];
let logs: ReturnType<typeof capturingLogger>;
let service: SlicingService;
/** Every change the service told of, as its status. */
let events: string[];
/** The nozzle in the printer, as the service is told it. */
let nozzle: SlicingNozzleState;
const NOZZLE_04: SlicingNozzleState = { diameter_mm: 0.4, flow: 'standard', known: true };

function listOf(): SlotList {
  return {
    slots,
    fresh: true,
    stale_since: null,
    stale_reason: null,
    spools_stale: false,
    spools_synced_at: '2026-12-20T10:00:00Z',
  };
}

function create(overrides: Partial<SlicingServiceOptions> = {}): SlicingService {
  const printer = createPrinterService({
    source: readyP2sSource(),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-20T10:05:00Z',
  });
  const created = createSlicingService({
    db,
    log: logs.log,
    slicer: dirs.slicer,
    runner: mock,
    models,
    queue,
    files,
    dataDir: dirs.dataDir,
    check: releasePreflightCheck(printer),
    slots: listOf,
    spool: () => null,
    nozzle: () => nozzle,
    copyProject: copyHere,
    ...overrides,
  });
  events = [];
  created.subscribe((record) => events.push(record.status));
  return created;
}

beforeEach(() => {
  dirs = slicingDirs();
  writeServerPresets(dirs.slicer.baseDir);
  writeFilamentIds(dirs.slicer.filamentIdsFile);
  writeSystemPresets(dirs.slicer.systemPresetsFile);
  nozzle = NOZZLE_04;
  db = openDatabase(':memory:');
  migrate(db);
  logs = capturingLogger();
  queue = createQueueService({ db, log: logs.log });
  queue.setPlateType('textured_plate');
  files = createJobFileStore(dirs.dataDir);
  const fake = createFakeApp();
  app = fake.controls;
  models = fake.models;
  mock = createMockSlicer({ ...dirs.slicer, delayMs: 0 });
  slots = [slot()];
  service = create();
});

afterEach(async () => {
  await service.close();
  db.close();
  dirs.remove();
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Waits until a slicing has ended, and answers it. */
async function ended(id: string, from: SlicingService = service): Promise<SlicingRecord> {
  for (let tries = 0; tries < 2000; tries += 1) {
    const record = from.get(id);
    if (record.endedAt !== null) return record;
    await pause();
  }
  throw new Error(`The slicing ${id} did not end`);
}

/** Waits until a slicing has reached a status. */
async function reached(id: string, status: SlicingRecord['status']): Promise<void> {
  for (let tries = 0; tries < 2000; tries += 1) {
    if (service.get(id).status === status) return;
    await pause();
  }
  throw new Error(`The slicing ${id} did not reach ${status}`);
}

/** Waits until nothing of a slicing runs any more: its work folder is removed after its last state. */
async function settled(): Promise<void> {
  for (let tries = 0; tries < 2000 && workFolders().length > 0; tries += 1) await pause();
}

async function sliced(
  input: Partial<StartSlicingBody> = {},
  from: SlicingService = service,
): Promise<SlicingRecord> {
  const record = await ended((await from.start({ ...START, ...input })).id, from);
  await settled();
  return record;
}

async function refusal(input: Partial<StartSlicingBody> = {}): Promise<AppError> {
  const error = await service.start({ ...START, ...input }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

function workFolders(): string[] {
  if (!existsSync(dirs.slicer.workDir)) return [];
  return readdirSync(dirs.slicer.workDir).filter((name) => /^[0-9a-f-]{36}$/.test(name));
}

type Seen = { job: Record<string, unknown>; filament: Record<string, unknown>; files: string[] };

/**
 * The other side of the work folder: the server's wrapper (Python, role `orcaslicer`). Its own checks of `job.json`
 * and of a preset are run on what the bridge writes, where a Python is at hand (`python3`, `python`, or Windows'
 * launcher `py -3`) – the wrapper loads on any system, only its run needs the server.
 */
const WRAPPER = join(import.meta.dirname, '../../deploy/ansible/roles/orcaslicer/files/slice');
const PYTHON = [['python3'], ['python'], ['py', '-3']].find(
  ([name, ...args]) =>
    spawnSync(name!, [...args, '-I', '-c', 'import sys; sys.exit(sys.version_info < (3, 9))']).status === 0,
);
const WRAPPER_CHECK = `
import importlib.machinery, importlib.util, json, sys
loader = importlib.machinery.SourceFileLoader("bruno_slice", sys.argv[1])
wrapper = importlib.util.module_from_spec(importlib.util.spec_from_loader("bruno_slice", loader))
loader.exec_module(wrapper)
job = wrapper.parse_job(open(sys.argv[2], "rb").read())
for path in wrapper.selected_presets(job, "filament"):
    wrapper.check_preset(open(sys.argv[3] + "/" + path, "rb").read(), "filament", path)
presets = {kind: ["/d/" + kind + "/" + path for path in wrapper.selected_presets(job, kind)] for kind in wrapper.PRESET_TYPES}
argv = wrapper.orca_argv(job, "AppRun", "/d", "/o", ["/d/input/" + name for name in wrapper.model_files(job)], presets)
print(json.dumps({"job": job, "argv": argv}))
`;

/** A runner that looks into the work folder before the mock slices it. */
function spying(seen: Seen[]): SlicerRunner {
  return {
    stop: (id) => mock.stop(id),
    async run(id, options) {
      const input = join(dirs.slicer.workDir, id, 'in');
      seen.push({
        job: JSON.parse(readFileSync(join(input, 'job.json'), 'utf8')) as Record<string, unknown>,
        filament: JSON.parse(readFileSync(join(input, 'filament.json'), 'utf8')) as Record<string, unknown>,
        files: readdirSync(join(dirs.slicer.workDir, id)).sort(),
      });
      return mock.run(id, options);
    },
  };
}

/** A runner that ends as told, and leaves what it is given in `out/`. */
function ending(exit: SlicerExit, out: Record<string, string> = {}): SlicerRunner {
  return {
    stop: async () => undefined,
    async run(id) {
      const folder = join(dirs.slicer.workDir, id, 'out');
      mkdirSync(folder, { recursive: true });
      for (const [name, text] of Object.entries(out)) writeFileSync(join(folder, name), text);
      return exit;
    },
  };
}

describe('a slicing', () => {
  it('answers at once, and then goes through its states to a job', async () => {
    const begun = await service.start(START);

    expect(begun).toMatchObject({
      requestId: 12,
      fileId: 1,
      status: 'fetching',
      endedAt: null,
      jobId: null,
      params: {
        profile: { id: PROFILE, name: SERVER_PROFILE },
        target: { kind: 'ams', unit: 0, slot: 0 },
        plateType: 'textured_plate',
        rotate: { x: 0, y: 0, z: 0 },
        orient: false,
      },
    });
    expect(begun.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(service.active()?.id).toBe(begun.id);

    const done = await ended(begun.id);
    expect(done).toMatchObject({ status: 'done', filename: 'box.stl', error: null, warnings: [] });
    expect(done.jobId).not.toBeNull();
    expect(events.filter((status, index) => status !== events[index - 1])).toEqual([
      'fetching',
      'slicing',
      'importing',
      'done',
    ]);
    expect(service.active()).toBeNull();
  });

  it('becomes an ordinary job: on hold, linked to the request, its filament given to the slot, checked', async () => {
    const done = await sliced();

    const job = queue.job(done.jobId!);
    expect(job).toMatchObject({
      status: 'QUEUED',
      onHold: true,
      requestId: 12,
      filename: 'box.gcode.3mf',
      plate: 1,
      plateType: 'textured_plate',
      printerModelId: 'N7',
      // The filament of the slot, in its colour.
      filaments: [{ id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFA00' }],
      // Given to the slot that was chosen, and the release pre-flight ran with that.
      filamentOverrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } }],
      preflight: 'passed',
    });
    expect(job.thumbnailPath).not.toBeNull();
    expect(existsSync(files.resolvePath(job.filePath))).toBe(true);
    // Nothing was released or started, and the plate is as unknown as a start of the bridge leaves it.
    expect(queue.decision().action).toBe('wait');
    expect(queue.activeJob()).toBeNull();
    expect(queue.plate().state).toBe('unknown');
    expect(service.jobExists(done.jobId!)).toBe(true);
  });

  it('keeps the figures of the result and a preview of its layers', async () => {
    const done = await sliced();
    const job = queue.job(done.jobId!);

    expect(done.result).toEqual({
      print_time_seconds: job.estimatedTimeSeconds,
      filament_grams: job.weightGrams,
      support_grams: 0,
      filament_meters: job.filaments[0]!.used_meters,
      layer_count: 50,
      filaments: [{ grams: job.weightGrams, purged_grams: 0 }],
      filament_changes: 0,
    });
    expect(done.result!.print_time_seconds).toBeGreaterThan(300);
    expect(done.previewPath).toBe(`previews/${done.id}.blp.gz`);
    const { header, layers } = decodePreview(gunzipSync(await service.preview(done.id)));
    expect(header).toMatchObject({ format: 'bruno-layer-preview', version: 1, layer_count: 50 });
    expect(layers[0]!.paths.map((path) => path.feature)).toContain('outer_wall');
  });

  it('removes its work folder, whatever came of it', async () => {
    await sliced();
    await sliced({ file_id: 3 });

    expect(workFolders()).toEqual([]);
  });

  it('writes the job as the slicer on the server reads it', async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });

    await sliced({ rotate: { x: 90, y: 0, z: 45 } });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.job).toEqual({
      model: 'model.stl',
      machine: `${SERVER_MACHINE}.json`,
      process: `${SERVER_PROFILE}.json`,
      filament: 'filament.json',
      rotate: { x: 90, y: 0, z: 45 },
      orient: false,
      bed_type: 'Textured PEI Plate',
      thumbnails: true,
      filament_colour: '#FFFFFF',
    });
    expect(seen[0]!.filament).toEqual({
      type: 'filament',
      from: 'User',
      name: 'bruno spool',
      // The system preset of the slot's filament ID, from OrcaSlicer's own list.
      inherits: 'Bambu PLA Basic @BBL P2S',
      version: '2.5.4.0',
      filament_id: 'GFA00',
      default_filament_colour: ['#FFFFFF'],
      nozzle_temperature_range_low: ['190'],
      nozzle_temperature_range_high: ['230'],
      compatible_printers: [SERVER_MACHINE, SYSTEM_MACHINE, serverMachine('0.4', true)],
    });
    // The bridge makes `in/` only: `out/` is the slicer's.
    expect(seen[0]!.files).toEqual(['in']);
  });

  it.skipIf(PYTHON === undefined)(
    "writes what the server's wrapper takes, by the wrapper's own checks",
    async () => {
      writePreset(
        dirs.slicer.profilesDir,
        'process',
        'My fine',
        { inherits: '0.16mm Standard @BBL P2S' },
        'my own',
      );
      const checked: { status: number | null; stdout: string; stderr: string }[] = [];
      service = create({
        runner: {
          stop: (id) => mock.stop(id),
          async run(id, options) {
            const input = join(dirs.slicer.workDir, id, 'in');
            const [python, ...launcher] = PYTHON!;
            const { status, stdout, stderr } = spawnSync(
              python!,
              [...launcher, '-I', '-B', '-c', WRAPPER_CHECK, WRAPPER, join(input, 'job.json'), input],
              { encoding: 'utf8' },
            );
            checked.push({ status, stdout, stderr });
            return mock.run(id, options);
          },
        },
      });

      const done = await sliced({ profile_id: 'desktop:My fine', rotate: { x: 90, y: -45.5, z: 0 } });

      expect(done.status).toBe('done');
      expect(checked).toHaveLength(1);
      expect(checked[0]).toMatchObject({ status: 0, stderr: '' });
      const { job, argv } = JSON.parse(checked[0]!.stdout) as {
        job: Record<string, unknown>;
        argv: string[];
      };
      expect(job).toEqual({
        model: 'model.stl',
        machine: `${SERVER_MACHINE}.json`,
        // A preset of the desktop in a sub-folder, by its path below `process/`.
        process: 'my own/My fine.json',
        filament: 'filament.json',
        filaments: null,
        filament_colours: null,
        arrange: true,
        copies: 1,
        others: [],
        rotate: { x: 90, y: -45.5, z: 0 },
        orient: false,
        bed_type: 'Textured PEI Plate',
        thumbnails: true,
        filament_colour: '#FFFFFF',
      });
      // What OrcaSlicer is then run with: the turn in the order X, Y, Z, the colour, the plate.
      expect(argv.join(' ')).toContain(
        '--orient 0 --arrange 1 --ensure-on-bed --rotate-x 90 --rotate-y -45.5 --rotate 0 ' +
          '--filament-colour #FFFFFF --curr-bed-type Textured PEI Plate --slice 0',
      );
      expect(argv).toContain(`/d/machine/${SERVER_MACHINE}.json;/d/process/my own/My fine.json`);
      expect(argv.at(-1)).toBe('/d/input/model.stl');

      // Turned as well, which the wrapper would refuse for several models: the bridge has turned the first by then.
      const several = await sliced({
        rotate: { x: 90, y: 0, z: 0 },
        copies: 2,
        others: [{ file_id: 2, copies: 3 }],
      });
      expect(several.status).toBe('done');
      expect(checked[1]).toMatchObject({ status: 0, stderr: '' });
      const both = (JSON.parse(checked[1]!.stdout) as { argv: string[] }).argv;
      expect(both.join(' ')).toContain('--clone-objects 2,3');
      expect(both.slice(-2)).toEqual(['/d/input/model.stl', '/d/input/model-2.stl']);
    },
  );

  it('asks the slicer for several copies, and becomes no job when only some of them fit', async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });

    const done = await sliced({ copies: 6 });
    expect(seen[0]!.job).toMatchObject({ arrange: true, copies: 6 });
    expect(done).toMatchObject({ status: 'done', params: { copies: 6 }, warnings: [] });
    expect(queue.job(done.jobId!).objects).toHaveLength(6);

    const jobs = queue.jobs().length;
    const many = await sliced({ copies: 100 });
    expect(many).toMatchObject({ status: 'failed', jobId: null, error: { code: 'copies_do_not_fit' } });
    expect(many.error!.detail).toMatch(/^\d+ of 100$/);
    expect(queue.jobs()).toHaveLength(jobs);
    // One is written as before there were copies: a wrapper that does not know the key takes it.
    await sliced({ copies: 1 });
    expect(seen[2]!.job).not.toHaveProperty('copies');
    expect(seen[2]!.job).not.toHaveProperty('others');
  });

  it('says one copy for a slicing from before it could be asked for', async () => {
    const done = await sliced();
    const { copies, ...params } = done.params;
    expect(copies).toBe(1);
    expect(serializeSlicing({ ...done, params }, API_MESSAGES.en, () => true).copies).toBe(1);
  });

  it('lets OrcaSlicer lay the model down instead of turning it, and slices for the plate on the bed', async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });
    queue.setPlateType('hot_plate');

    const done = await sliced({ orient: true, rotate: { x: 90, y: 0, z: 0 } });

    expect(seen[0]!.job).toMatchObject({
      orient: true,
      rotate: { x: 0, y: 0, z: 0 },
      bed_type: 'High Temp Plate',
    });
    expect(done.params).toMatchObject({ orient: true, rotate: { x: 0, y: 0, z: 0 }, plateType: 'hot_plate' });
    expect(queue.job(done.jobId!).plateType).toBe('hot_plate');
  });

  it('slices with the preset of the spool in the slot, and for the external holder', async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });
    slots = [
      slot(),
      slot({
        ams_id: 255,
        tray_id: 254,
        external: true,
        present: null,
        state: null,
        reported: null,
        assignment: { spool_id: 9, source: 'manual', assigned_at: '2026-12-20T10:00:00Z', cali_idx: null },
        spool: spool({
          id: 9,
          material: 'PETG',
          color_hex: '#00AE42',
          filament_id: 'GFG99',
          nozzle_temp_min: 230,
          nozzle_temp_max: 260,
          // As a person types it in the app: OrcaSlicer's name for this printer, without the nozzle.
          slicer_preset: 'Bambu PETG Matte @BBL P2S',
        }),
      }),
    ];

    const done = await sliced({ target: { kind: 'external' } });

    expect(done.params).toMatchObject({
      target: { kind: 'external' },
      spoolId: 9,
      filament: {
        // The preset OrcaSlicer has for the nozzle in the printer: this one carries the 0.4 mm nozzle in its name.
        preset: 'Bambu PETG Matte @BBL P2S 0.4 nozzle',
        preset_source: 'spool',
        filament_id: 'GFG99',
        material: 'PETG',
        color_hex: '#00AE42',
      },
    });
    expect(done.warnings).toEqual([]);
    expect(mock.runs()).toHaveLength(1);
    expect(seen[0]!.filament).toMatchObject({
      inherits: 'Bambu PETG Matte @BBL P2S 0.4 nozzle',
      filament_id: 'GFG99',
      nozzle_temperature_range_low: ['230'],
    });
    expect(seen[0]!.job).toMatchObject({ filament_colour: '#00AE42' });
    const job = queue.job(done.jobId!);
    expect(job.filaments[0]).toMatchObject({ type: 'PETG', color_hex: '#00AE42' });
    // The spool that was on the holder, not the holder.
    expect(job.filamentOverrides).toEqual([]);
    expect(job.filamentSpools).toEqual([
      {
        filament_id: 1,
        spool_id: 9,
        name: 'PLA Basic White',
        code: null,
        tray_info_idx: 'GFG99',
        target: { kind: 'external' },
      },
    ]);
  });

  it('gives the filament the ID of its preset when the slot names none', async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });
    slots = [slot({ reported: { ...slot().reported!, tray_type: 'PETG', tray_info_idx: null } })];

    const done = await sliced();

    expect(done.params.filament).toMatchObject({
      preset: 'Generic PETG @BBL P2S',
      preset_source: 'material',
    });
    expect(seen[0]!.filament).toMatchObject({ inherits: 'Generic PETG @BBL P2S', filament_id: 'GFG99' });
  });

  it("slices with a preset of the desktop, named by its place among the desktop's presets", async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });
    writePreset(
      dirs.slicer.profilesDir,
      'process',
      'My fine',
      { inherits: '0.16mm Standard @BBL P2S' },
      'own',
    );

    const done = await sliced({ profile_id: 'desktop:My fine' });

    expect(done.status).toBe('done');
    expect(seen[0]!.job).toMatchObject({ process: 'own/My fine.json' });
    expect(done.result?.layer_count).toBe(63); // 10 mm in layers of 0.16 mm
  });

  it('reads the spools fresh from the app before it reads the slot', async () => {
    const order: string[] = [];
    service = create({
      freshSpools: async () => void order.push('fresh'),
      slots: () => {
        order.push('slots');
        return listOf();
      },
    });

    await sliced();

    expect(order.slice(0, 2)).toEqual(['fresh', 'slots']);
  });
});

describe('the nozzle in the printer', () => {
  const profileNames = async () => (await service.profiles()).profiles.map((profile) => profile.name);

  it('decides the profiles that are listed, and the printer preset', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Wide', {
      inherits: '0.30mm Standard @BBL P2S 0.6 nozzle',
    });

    expect(await service.profiles()).toMatchObject({ nozzle: NOZZLE_04, machine: SERVER_MACHINE });
    expect(await profileNames()).toEqual([
      '0.16mm High Quality @BBL P2S (server)',
      SERVER_PROFILE,
      '0.20mm Standard @BBL P2S - tree supports (server)',
      '0.24mm Standard @BBL P2S (server)',
    ]);

    nozzle = { diameter_mm: 0.6, flow: 'standard', known: true };
    expect(await service.profiles()).toMatchObject({ nozzle, machine: serverMachine('0.6') });
    expect(await profileNames()).toEqual(['0.30mm Standard @BBL P2S 0.6 nozzle (server)', 'Wide']);

    nozzle = { diameter_mm: 0.8, flow: 'high_flow', known: true };
    expect(await service.profiles()).toMatchObject({ nozzle, machine: serverMachine('0.8', true) });
    expect(await profileNames()).toEqual(['0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)']);
  });

  it.each([
    [
      'the 0.6 mm standard nozzle',
      { diameter_mm: 0.6, flow: 'standard', known: true },
      '0.30mm Standard @BBL P2S 0.6 nozzle (server)',
      serverMachine('0.6'),
      'Bambu PLA Basic @BBL P2S 0.6 nozzle',
    ],
    [
      'the 0.8 mm high-flow nozzle',
      { diameter_mm: 0.8, flow: 'high_flow', known: true },
      '0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)',
      serverMachine('0.8', true),
      'Bambu PLA Basic @BBL P2S 0.8 nozzle',
    ],
  ] as const)(
    'is what a model is sliced for: %s',
    async (_name, inPrinter, profile, machine, filamentPreset) => {
      const seen: Seen[] = [];
      service = create({ runner: spying(seen) });
      nozzle = inPrinter;

      const done = await sliced({ profile_id: `server:${profile}` });

      expect(done.status).toBe('done');
      expect(done.params.nozzle).toEqual({ diameter_mm: inPrinter.diameter_mm, flow: inPrinter.flow });
      expect(seen[0]!.job).toMatchObject({ machine: `${machine}.json`, process: `${profile}.json` });
      expect(seen[0]!.filament).toMatchObject({
        inherits: filamentPreset,
        compatible_printers: expect.arrayContaining([
          machine,
          `Bambu Lab P2S ${inPrinter.diameter_mm} nozzle`,
        ]),
      });
      expect(done.params.filament).toMatchObject({ preset: filamentPreset, preset_source: 'filament_id' });
      expect(done.warnings).toEqual([]);
      // The file is for that nozzle, and the job says so.
      const job = queue.job(done.jobId!);
      expect(job.nozzleDiameter).toBe(inPrinter.diameter_mm);
      expect(job.nozzleFlow).toBe(inPrinter.flow);
      // The printer of these tests has the 0.4 mm standard nozzle: the job waits blocked, whatever it was sliced
      // for.
      expect(job.preflightResult?.blockers.map((blocker) => blocker.code)).toEqual(
        inPrinter.flow === 'high_flow' ? ['nozzle_mismatch', 'nozzle_flow_mismatch'] : ['nozzle_mismatch'],
      );
    },
  );

  it('makes a job for a high-flow nozzle, which a standard nozzle of the same diameter never prints', async () => {
    nozzle = { diameter_mm: 0.4, flow: 'high_flow', known: true };

    const done = await sliced();

    expect(done.params.nozzle).toEqual({ diameter_mm: 0.4, flow: 'high_flow' });
    const job = queue.job(done.jobId!);
    expect(job).toMatchObject({ nozzleDiameter: 0.4, nozzleFlow: 'high_flow', preflight: 'blocked' });
    expect(job.preflightResult?.blockers.map((blocker) => blocker.code)).toEqual(['nozzle_flow_mismatch']);
  });

  it('is read anew at every list and every start', async () => {
    nozzle = { diameter_mm: 0.6, flow: 'standard', known: true };
    expect((await refusal()).details?.[0]?.path).toBe('slicing.profile_wrong_nozzle');

    nozzle = NOZZLE_04;
    const done = await sliced();

    expect(done.params.nozzle).toEqual({ diameter_mm: 0.4, flow: 'standard' });
    expect(queue.job(done.jobId!).preflight).toBe('passed');
  });

  it('shows on a slicing from before it was taken from the printer as the 0.4 mm standard one', async () => {
    const done = await sliced();
    const { nozzle: _nozzle, ...params } = done.params;
    db.run('UPDATE slicings SET params_json = ? WHERE id = ?', JSON.stringify(params), done.id);

    const shown = serializeSlicing(service.get(done.id), API_MESSAGES.en, () => true);

    expect(service.get(done.id).params.nozzle).toBeUndefined();
    expect(shown.nozzle).toEqual({ diameter_mm: 0.4, flow: 'standard' });
  });
});

describe('several STLs on one plate', () => {
  /** What the slicer finds in `in/`: its job, and the box around each model. */
  type Found = { job: Record<string, unknown>; boxes: Record<string, number[]> };
  const looking = (found: Found[]): SlicerRunner => ({
    stop: (id) => mock.stop(id),
    async run(id, options) {
      const input = join(dirs.slicer.workDir, id, 'in');
      const stls = readdirSync(input).filter((name) => name.endsWith('.stl'));
      found.push({
        job: JSON.parse(readFileSync(join(input, 'job.json'), 'utf8')) as Record<string, unknown>,
        boxes: Object.fromEntries(
          stls.sort().map((name) => {
            const { min, max } = stlBounds(readFileSync(join(input, name)))!;
            return [name, max.map((value, axis) => Math.round(value - min[axis]!))];
          }),
        ),
      });
      return mock.run(id, options);
    },
  });

  it('become one job with each as often as asked, under the name of the first', async () => {
    const found: Found[] = [];
    service = create({ runner: looking(found) });

    const done = await sliced({ copies: 2, others: [{ file_id: 2, copies: 3 }] });

    expect(found[0]!.job).toMatchObject({ model: 'model.stl', arrange: true, copies: 2, others: [3] });
    expect(found[0]!.boxes).toEqual({ 'model.stl': [40, 30, 10], 'model-2.stl': [20, 20, 60] });
    expect(done).toMatchObject({
      status: 'done',
      fileId: 1,
      filename: 'box.stl',
      params: { copies: 2, others: [{ file_id: 2, filename: 'tower.stl', copies: 3 }] },
    });
    // The bytes of both.
    expect(done.totalBytes).toBe(2 * boxStl([1, 1, 1]).length);
    expect(done.fetchedBytes).toBe(done.totalBytes);
    const job = queue.job(done.jobId!);
    expect(job).toMatchObject({ filename: 'box and 1 more.gcode.3mf', requestId: 12, sliced: { fileId: 1 } });
    expect(job.objects).toHaveLength(5);
    expect(serializeSlicing(done, API_MESSAGES.en, () => true)).toMatchObject({
      copies: 2,
      others: [{ file_id: 2, filename: 'tower.stl', copies: 3 }],
    });
  });

  it('are arranged also when there is one of each', async () => {
    const found: Found[] = [];
    service = create({ runner: looking(found) });

    expect(await sliced({ others: [{ file_id: 2, copies: 1 }] })).toMatchObject({ status: 'done' });
    expect(found[0]!.job).toMatchObject({ arrange: true, copies: 1, others: [1] });
  });

  it('turn the first alone, in its file, as the slicer would turn all of them', async () => {
    const found: Found[] = [];
    service = create({ runner: looking(found) });

    const done = await sliced({ rotate: { x: 90, y: 0, z: 0 }, others: [{ file_id: 2, copies: 1 }] });

    expect(done).toMatchObject({ status: 'done', params: { rotate: { x: 90, y: 0, z: 0 } } });
    expect(found[0]!.boxes).toEqual({ 'model.stl': [40, 10, 30], 'model-2.stl': [20, 20, 60] });
    expect(found[0]!.job.rotate).toEqual({ x: 0, y: 0, z: 0 });
  });

  it('become no job when only some of them fit, and say how many', async () => {
    const jobs = queue.jobs().length;
    const done = await sliced({ copies: 50, others: [{ file_id: 2, copies: 50 }] });

    expect(done).toMatchObject({ status: 'failed', jobId: null, error: { code: 'copies_do_not_fit' } });
    const [, fit] = /^(\d+) of 100 pieces$/.exec(done.error!.detail!)!;
    expect(serializeSlicing(done, API_MESSAGES.en, () => true).error!.message).toContain(
      `Only ${fit} of the 100 pieces fit`,
    );
    expect(serializeSlicing(done, API_MESSAGES.de, () => true).error!.message).toContain(
      `Nur ${fit} von 100 Teilen passen`,
    );
    expect(queue.jobs()).toHaveLength(jobs);
  });

  it('become no job when the slicer laid other ones than asked for', async () => {
    // As many as asked for, but two of the first and one of the second.
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        run: (id, options) => {
          const path = join(dirs.slicer.workDir, id, 'in', 'job.json');
          const job = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
          writeFileSync(path, JSON.stringify({ ...job, copies: 2, others: [1] }));
          return mock.run(id, options);
        },
      },
    });

    const done = await sliced({ copies: 1, others: [{ file_id: 2, copies: 2 }] });

    expect(done).toMatchObject({ status: 'failed', jobId: null, error: { code: 'result_invalid' } });
  });

  it('counts the pieces of each model by the names of the objects', () => {
    const asked = new Map([
      ['model.stl', 2],
      ['model-2.stl', 1],
    ]);
    expect(hasPieces(['model.stl', 'model.stl_1', 'model-2.stl'], asked)).toBe(true);
    expect(hasPieces(['model.stl', 'model-2.stl', 'model-2.stl_1'], asked)).toBe(false);
    expect(hasPieces(['model.stl', 'model.stl_1'], asked)).toBe(false);
    expect(hasPieces(['model.stl', 'model.stl_1', 'model-2.stl', 'model-2.stl_1'], asked)).toBe(false);
    expect(hasPieces(['model.stl', 'model.stl_1', 'other.stl'], asked)).toBe(false);
  });

  it.each([
    ['a 3MF project beside an STL', { others: [{ file_id: 10, copies: 1 }] }, 'project_unsupported'],
    ['a file the request does not have', { others: [{ file_id: 99, copies: 1 }] }, 'model_not_found'],
  ])('is refused with %s, before anything is fetched', async (_name, input, code) => {
    const done = await sliced(input);
    expect(done).toMatchObject({ status: 'failed', jobId: null, error: { code } });
    expect(done.fetchedBytes ?? 0).toBe(0);
  });

  it('name the model that is no STL, and hold all of them together to the limit', async () => {
    app.setRequestFiles(12, [
      { id: 1, filename: 'a.stl', data: boxStl([5, 5, 5]) },
      { id: 2, filename: 'b.stl', data: Buffer.from('no model at all') },
    ]);
    expect(await sliced({ others: [{ file_id: 2, copies: 1 }] })).toMatchObject({
      status: 'failed',
      error: { code: 'model_invalid', detail: 'b.stl' },
    });

    const half = Math.ceil(SLICING_MAX_MODEL_BYTES / 2) + 1;
    const list = models.listRequestFiles.bind(models);
    models.listRequestFiles = async (...args) =>
      (await list(...args)).map((file) => ({ ...file, size: half }));
    expect(await sliced()).toMatchObject({ error: null });
    expect(await sliced({ others: [{ file_id: 2, copies: 1 }] })).toMatchObject({
      status: 'failed',
      error: { code: 'model_too_large' },
    });
  });

  it('are said by their own names in what OrcaSlicer says', async () => {
    service = create({
      runner: ending(
        { kind: 'exited', code: 156 },
        {
          'result.json': JSON.stringify({
            return_code: -100,
            error_string: 'model-2.stl_1: One object has an empty first layer, not model.stl',
          }),
        },
      ),
    });

    const done = await sliced({ others: [{ file_id: 2, copies: 1 }] });

    expect(done.error!.detail).toContain('tower.stl_1: One object has an empty first layer, not box.stl');
  });
});

describe('what is refused before a slicing begins', () => {
  it('is a second slicing while one is under way', async () => {
    app.setDownloadsHang(true);
    const first = await service.start(START);

    const error = await refusal({ file_id: 2 });

    expect(error).toMatchObject({ status: 409, code: 'conflict' });
    expect(error.message).toContain('Another model is being sliced');
    expect(service.list().slicings).toHaveLength(1);
    await service.cancel(first.id);
  });

  it('is one of two that come at the same moment: exactly one begins', async () => {
    app.setDownloadsHang(true);

    const results = await Promise.allSettled([
      service.start(START),
      service.start({ ...START, file_id: 2 }),
      service.start({ ...START, request_id: 14 }),
    ]);

    const begun = results.filter((result) => result.status === 'fulfilled');
    const refused = results.filter((result) => result.status === 'rejected');
    expect(begun).toHaveLength(1);
    expect(refused).toHaveLength(2);
    for (const result of refused) expect(result.reason).toMatchObject({ status: 409, code: 'conflict' });
    expect(service.list().slicings).toHaveLength(1);
    expect(app.downloads().length).toBeLessThanOrEqual(1);
    await service.cancel(begun[0]!.value.id);
  });

  it('is a profile that is not there', async () => {
    for (const profile of ['server:Gone', 'desktop:Wide', 'nonsense']) {
      const error = await refusal({ profile_id: profile });
      expect(error).toMatchObject({ status: 400, code: 'validation_error' });
      expect(error.details?.[0]?.path).toBe('profile_id');
    }
    expect(service.list().slicings).toEqual([]);
  });

  it('is a profile for another nozzle than the one in the printer, with a code of its own', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Wide', {
      inherits: '0.30mm Standard @BBL P2S 0.6 nozzle',
    });
    writePreset(dirs.slicer.profilesDir, 'process', 'For an X1C', { inherits: '0.20mm Standard @BBL X1C' });

    for (const profile of [
      'server:0.30mm Standard @BBL P2S 0.6 nozzle (server)',
      'server:0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)',
      'desktop:Wide',
      'desktop:For an X1C',
    ]) {
      const error = await refusal({ profile_id: profile });
      expect(error).toMatchObject({ status: 409, code: 'conflict' });
      expect(error.details?.map((detail) => detail.path)).toEqual(['slicing.profile_wrong_nozzle']);
      expect(error.message).toContain('not for the nozzle in the printer (0.4 mm)');
    }
    expect(service.list().slicings).toEqual([]);

    // The same profile is the right one once that nozzle is in the printer – and the 0.4 mm ones are not.
    nozzle = { diameter_mm: 0.6, flow: 'standard', known: true };
    expect((await sliced({ profile_id: 'desktop:Wide' })).status).toBe('done');
    expect((await refusal()).details?.[0]?.path).toBe('slicing.profile_wrong_nozzle');
  });

  it.each([
    [
      'the printer never reported a nozzle',
      { diameter_mm: null, flow: null, known: false },
      'does not know which nozzle is in the printer',
    ],
    [
      'the nozzle is of a kind the bridge cannot read',
      { diameter_mm: 0.8, flow: null, known: false },
      'The printer reports a 0.8 mm nozzle of a kind the bridge cannot read',
    ],
  ] as const)('is every slicing while %s, with a code of its own', async (_name, unknown, says) => {
    nozzle = unknown;

    const error = await refusal();

    expect(error).toMatchObject({ status: 409, code: 'conflict' });
    expect(error.details?.map((detail) => detail.path)).toEqual(['slicing.nozzle_unknown']);
    expect(error.message).toContain(says);
    expect(await service.profiles()).toEqual({
      profiles: [],
      nozzle: unknown,
      machine: null,
      max_model_bytes: SLICING_MAX_MODEL_BYTES,
      formats: ['stl'],
      model_formats: ['stl', '3mf'],
      max_filaments: 1,
      max_copies: 100,
      max_models: 16,
      mock: true,
    });
    expect(service.list().slicings).toEqual([]);
  });

  it('is a slicing while the bridge does not know the plate on the bed', async () => {
    queue.setPlateType(null);

    const error = await refusal();

    expect(error.status).toBe(409);
    expect(error.message).toContain('which plate lies on the bed');
  });

  it.each([
    ['a slot the printer does not report', { kind: 'ams', unit: 0, slot: 3 }],
    ['the external holder while nothing is known of it', { kind: 'external' }],
  ] as const)('is %s', async (_name, target) => {
    const error = await refusal({ target });

    expect(error.status).toBe(409);
    expect(error.message).toContain('does not know this slot');
  });

  it('is an empty slot, and one whose material nothing says', async () => {
    slots = [slot({ present: false }), slot({ tray_id: 1, reported: null })];

    expect((await refusal()).message).toContain('no spool in this slot');
    expect((await refusal({ target: { kind: 'ams', unit: 0, slot: 1 } })).message).toContain(
      'which material',
    );
    expect(service.list().slicings).toEqual([]);
  });

  it('is everything while the server has no printer preset for the nozzle', async () => {
    // The fixtures have none for the 0.2 mm nozzle.
    nozzle = { diameter_mm: 0.2, flow: 'standard', known: true };
    const none = await refusal();
    expect(none).toMatchObject({ status: 503, code: 'unavailable' });
    expect(none.message).toContain('no printer preset for the P2S with the 0.2 mm nozzle');
    expect(await service.profiles()).toMatchObject({ profiles: [], nozzle, machine: null });

    nozzle = { diameter_mm: 0.4, flow: 'high_flow', known: true };
    rmSync(join(dirs.slicer.baseDir, 'machine'), { recursive: true });
    expect((await refusal()).message).toContain('with the 0.4 mm high-flow nozzle');
    expect(await service.profiles()).toMatchObject({ profiles: [], machine: null });
  });
});

describe('a slicing that fails', () => {
  async function failed(input: Partial<StartSlicingBody> = {}) {
    const record = await sliced(input);
    expect(record.status).toBe('failed');
    expect(record.jobId).toBeNull();
    expect(queue.jobs()).toEqual([]);
    expect(workFolders()).toEqual([]);
    return record.error;
  }

  it('says that the app has no such model: an unknown file, an unknown request, an older app', async () => {
    expect(await failed({ file_id: 99 })).toEqual({ code: 'model_not_found', detail: null, exitCode: null });
    app.setRequestFiles(13, null);
    expect((await failed({ request_id: 13 }))?.code).toBe('model_not_found');
    app.setModelRoutes(false);
    expect((await failed())?.code).toBe('model_not_found');
  });

  it('takes STL and 3MF only, and tells one from its content as well', async () => {
    expect((await failed({ file_id: 5 }))?.code).toBe('model_not_stl');
    expect(app.downloads()).toEqual([]);

    app.setRequestFiles(12, [
      { id: 1, filename: 'fake.STL', data: Buffer.from('PK\u0003\u0004 a renamed archive') },
    ]);
    expect((await failed())?.code).toBe('model_invalid');
    expect(mock.runs()).toEqual([]);
  });

  it('refuses a model that is too large, by what the app says and by what arrives', async () => {
    const listing = (size: number): AppModels => ({
      listRequestFiles: async () => [{ id: 1, filename: 'huge.stl', size }],
      downloadRequestFile: async (_request, _file, _destination, { maxBytes }) => {
        throw new AppDownloadTooLargeError(maxBytes);
      },
      putSlicingPreview: async () => {},
    });

    service = create({ models: listing(SLICING_MAX_MODEL_BYTES + 1) });
    expect((await failed())?.code).toBe('model_too_large');
    // The app said a small size and sent more.
    service = create({ models: listing(684) });
    expect((await failed())?.code).toBe('model_too_large');
  });

  it('says that the app could not be reached, with what the app said', async () => {
    app.setFailure('network');
    expect(await failed()).toEqual({ code: 'app_unreachable', detail: null, exitCode: null });
    app.setFailure('forbidden');
    expect(await failed()).toMatchObject({
      code: 'app_unreachable',
      detail: 'The fake app answers forbidden.',
    });
  });

  it('fails at once without access to the app', async () => {
    service = create({ models: null });

    const begun = await service.start(START);

    expect(begun).toMatchObject({ status: 'failed', error: { code: 'app_unreachable' } });
  });

  it("carries OrcaSlicer's own word for a model it cannot place", async () => {
    expect(await failed({ file_id: 3 })).toEqual({
      code: 'does_not_fit',
      detail:
        'The plate has nothing to slice: it is empty, or no object on it is both printable and fully inside the print volume.',
      exitCode: -50,
    });
  });

  it("carries the server's reason when it refuses the job", async () => {
    const log = 'OrcaSlicer said nothing\n[slice] refused: process preset not found\n';
    service = create({ runner: ending({ kind: 'exited', code: 125 }, { 'run.log': log }) });

    expect(await failed()).toEqual({
      code: 'job_refused',
      detail: 'refused: process preset not found',
      exitCode: 125,
    });
  });

  it("reads from the run's log that the memory limit ended the slicer, or a crash", async () => {
    const log = (ended: string, line: string) =>
      `OrcaSlicer's own output\n[systemd-run] Finished with result: ${ended}\n[slice] ${line}\n`;
    service = create({
      runner: ending(
        { kind: 'exited', code: 1 },
        { 'run.log': log('oom-kill', 'memory limit of 3G reached') },
      ),
    });
    expect(await failed()).toEqual({
      code: 'too_complex',
      detail: 'ended at the memory limit',
      exitCode: null,
    });

    service = create({
      runner: ending(
        { kind: 'exited', code: 255 },
        { 'run.log': log('signal', 'exit code 255 after 2.0 s') },
      ),
    });
    expect(await failed()).toEqual({ code: 'slicing_failed', detail: 'ended by a signal', exitCode: null });

    // The wrapper's own failure: the slicer on the server is not usable, with what it said.
    service = create({
      runner: ending({ kind: 'exited', code: 1 }, { 'run.log': '[slice] the wrapper failed: OSError(28)\n' }),
    });
    expect(await failed()).toEqual({
      code: 'slicer_unavailable',
      detail: 'the wrapper failed: OSError(28)',
      exitCode: null,
    });
  });

  it.each([
    ['the slicer could not be run', { kind: 'not_run', detail: 'Access denied' }, 'slicer_unavailable'],
    ['its time ran out', { kind: 'timeout' }, 'timeout'],
    ['the server is busy', { kind: 'exited', code: 126 }, 'slicer_busy'],
    ['the slicer ran out of memory', { kind: 'exited', code: 137 }, 'too_complex'],
    ['the slicer was stopped on the server', { kind: 'exited', code: 143 }, 'interrupted'],
    ['the command that waited for it was ended from outside', { kind: 'interrupted' }, 'interrupted'],
  ] as const)('says so when %s', async (_name, exit, code) => {
    service = create({ runner: ending(exit) });

    expect((await failed())?.code).toBe(code);
  });

  it('fails when the slicer says it worked and left no file, or one that is no sliced file', async () => {
    service = create({ runner: ending({ kind: 'exited', code: 0 }) });
    expect((await failed())?.code).toBe('result_invalid');

    service = create({
      runner: ending({ kind: 'exited', code: 0 }, { 'model.gcode.3mf': 'not an archive' }),
    });
    expect(await failed()).toMatchObject({ code: 'result_invalid' });
    // The file it tried to store is gone again.
    const stored = join(dirs.dataDir, 'files');
    expect(existsSync(stored) ? readdirSync(stored) : []).toEqual([]);
  });

  it('never fails the bridge for a fault of its own', async () => {
    service = create({
      runner: {
        stop: async () => undefined,
        run: async () => {
          throw new Error('a bug in the runner');
        },
      },
    });

    expect((await failed())?.code).toBe('internal');
    expect(logs.lines.find((line) => line.msg === 'A slicing failed unexpectedly')?.level).toBe('error');
  });
});

describe('a filament OrcaSlicer has no preset of for the nozzle', () => {
  it('is sliced with the generic preset of its material at once, and the slicing says so', async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });
    // A name OrcaSlicer's bundle does not have.
    slots = [slot({ spool: spool({ slicer_preset: 'Sunlu PLA+ @BBL P2S', filament_id: null }) })];
    slots[0]!.reported = { ...slots[0]!.reported!, tray_info_idx: null };

    const done = await sliced();

    expect(done.status).toBe('done');
    // No run is spent on a name the bridge knows OrcaSlicer does not have.
    expect(seen.map((entry) => entry.filament.inherits)).toEqual(['Generic PLA @BBL P2S']);
    expect(done.warnings).toEqual([
      { code: 'filament_preset_fallback', detail: 'Sunlu PLA+ @BBL P2S 0.4 nozzle → Generic PLA @BBL P2S' },
    ]);
    expect(done.params.filament).toMatchObject({ preset: 'Generic PLA @BBL P2S', preset_source: 'material' });
  });

  it('says nothing when the slot asked for no other preset than the generic one', async () => {
    slots = [slot({ reported: { ...slot().reported!, tray_type: 'PETG', tray_info_idx: null } })];

    const done = await sliced();

    expect(done.params.filament).toMatchObject({
      preset: 'Generic PETG @BBL P2S',
      preset_source: 'material',
    });
    expect(done.warnings).toEqual([]);
  });

  it("goes on to the preset of the slot's filament ID before the generic one, without a word", async () => {
    slots = [slot({ spool: spool({ slicer_preset: 'Sunlu PLA+' }) })];

    const done = await sliced();

    expect(done.params.filament).toMatchObject({
      preset: 'Bambu PLA Basic @BBL P2S',
      preset_source: 'filament_id',
    });
    expect(done.warnings).toEqual([]);
    expect(mock.runs()).toHaveLength(1);
  });

  it("leaves out the spool's own preset when its files say it is for another nozzle, and says so", async () => {
    const seen: Seen[] = [];
    service = create({ runner: spying(seen) });
    writePreset(dirs.slicer.profilesDir, 'filament', 'My 0.6 PLA', {
      inherits: 'Bambu PLA Basic @BBL P2S 0.6 nozzle',
    });
    slots = [slot({ spool: spool({ slicer_preset: 'My 0.6 PLA' }) })];

    const done = await sliced();

    // The nozzle in the printer is the 0.4 mm one: never a run with the preset for 0.6 mm.
    expect(seen.map((entry) => entry.filament.inherits)).toEqual(['Bambu PLA Basic @BBL P2S']);
    expect(done.params.filament).toMatchObject({
      preset: 'Bambu PLA Basic @BBL P2S',
      preset_source: 'filament_id',
    });
    expect(done.warnings).toEqual([
      { code: 'filament_preset_fallback', detail: 'My 0.6 PLA → Bambu PLA Basic @BBL P2S' },
    ]);
  });

  it("says so when the preset it was sliced with may be another nozzle's", async () => {
    // Saved on the desktop without a printer, and building on no preset the bridge knows.
    writePreset(dirs.slicer.profilesDir, 'filament', 'My PLA', { filament_type: ['PLA'] });
    slots = [slot({ spool: spool({ slicer_preset: 'My PLA' }) })];

    const done = await sliced();

    expect(done.params.filament).toMatchObject({ preset: 'My PLA', preset_source: 'spool' });
    expect(done.warnings).toEqual([{ code: 'filament_preset_unverified', detail: 'My PLA' }]);
  });
});

describe('a filament preset OrcaSlicer cannot load', () => {
  beforeEach(() => {
    // OrcaSlicer's library preset, which is for every printer: taken as it is, for OrcaSlicer to say.
    slots = [slot({ spool: spool({ slicer_preset: 'Sunlu PLA+ @System' }) })];
  });

  it('is replaced by the next one of the plan, down to the generic preset, and the slicing says so', async () => {
    const seen: Seen[] = [];
    mock = createMockSlicer({
      ...dirs.slicer,
      delayMs: 0,
      knowsPreset: (name) => name.startsWith('Generic'),
    });
    service = create({ runner: spying(seen) });

    const done = await sliced();

    expect(done.status).toBe('done');
    expect(seen.map((entry) => entry.filament.inherits)).toEqual([
      'Sunlu PLA+ @System',
      'Bambu PLA Basic @BBL P2S',
      'Generic PLA @BBL P2S',
    ]);
    // What a run left is gone before the next.
    expect(seen[1]!.files).toEqual(['in']);
    expect(seen[2]!.files).toEqual(['in']);
    expect(done.warnings).toEqual([
      { code: 'filament_preset_fallback', detail: 'Sunlu PLA+ @System → Generic PLA @BBL P2S' },
    ]);
    expect(done.params.filament).toMatchObject({ preset: 'Generic PLA @BBL P2S', preset_source: 'material' });
    expect(queue.job(done.jobId!).filaments[0]!.type).toBe('PLA');
    // The slicing was `slicing` once, however many runs it took.
    expect(events.filter((status) => status === 'slicing').length).toBeGreaterThan(0);
    expect(events.indexOf('importing')).toBeGreaterThan(events.lastIndexOf('fetching'));
  });

  it('is replaced by the preset of the filament ID without a word: that is no generic one', async () => {
    mock = createMockSlicer({ ...dirs.slicer, delayMs: 0, knowsPreset: (name) => !name.startsWith('Sunlu') });
    service = create();

    const done = await sliced();

    expect(done.params.filament).toMatchObject({
      preset: 'Bambu PLA Basic @BBL P2S',
      preset_source: 'filament_id',
    });
    expect(done.warnings).toEqual([]);
    expect(mock.runs()).toHaveLength(2);
  });

  it('is not sliced a second time when the cancel came while the folder was made ready for it', async () => {
    let runs = 0;
    service = create({
      runner: {
        stop: async () => undefined,
        async run(id) {
          runs += 1;
          const out = join(dirs.slicer.workDir, id, 'out');
          mkdirSync(out, { recursive: true });
          writeFileSync(
            join(out, 'result.json'),
            JSON.stringify({ return_code: -5, error_string: 'no such' }),
          );
          writeFileSync(join(out, 'exit_code'), '251\n');
          // The cancel arrives after this run has ended, while the bridge reads what it left.
          setImmediate(() => void service.cancel(id).catch(() => undefined));
          return { kind: 'exited', code: 251 };
        },
      },
    });

    const record = await sliced();

    expect(record).toMatchObject({ status: 'cancelled', error: null, jobId: null });
    expect(runs).toBe(1);
    expect(workFolders()).toEqual([]);
  });

  it('fails the slicing when no preset of the plan can be loaded, with what the first run said', async () => {
    mock = createMockSlicer({ ...dirs.slicer, delayMs: 0, knowsPreset: () => false });
    service = create();

    const record = await sliced();

    expect(record).toMatchObject({ status: 'failed', error: { code: 'preset_invalid', exitCode: -5 } });
    // The named one, the one of the filament ID, the generic one: a preset per rule.
    expect(mock.runs()).toHaveLength(3);
    expect(record.warnings).toEqual([]);
  });

  it('stops at a run that failed for another reason: the preset was loaded', async () => {
    let runs = 0;
    service = create({
      runner: {
        stop: async () => undefined,
        async run(id) {
          runs += 1;
          const out = join(dirs.slicer.workDir, id, 'out');
          mkdirSync(out, { recursive: true });
          const code = runs === 1 ? -5 : -50;
          writeFileSync(join(out, 'result.json'), JSON.stringify({ return_code: code, error_string: 'x' }));
          writeFileSync(join(out, 'exit_code'), `${256 + code}\n`);
          return { kind: 'exited', code: 256 + code };
        },
      },
    });

    const record = await sliced();

    expect(record).toMatchObject({ status: 'failed', error: { code: 'does_not_fit', exitCode: -50 } });
    expect(runs).toBe(2);
  });
});

describe("without OrcaSlicer's bundle of presets", () => {
  beforeEach(() => {
    rmSync(dirs.slicer.systemPresetsFile);
    slots = [slot({ reported: { ...slot().reported!, tray_type: 'PETG', tray_info_idx: 'GFG03' } })];
  });

  it("tries the names in the owner's order and takes the first OrcaSlicer has", async () => {
    const seen: Seen[] = [];
    // As OrcaSlicer 2.5.4: Bambu PETG Matte carries the nozzle, also for the 0.4 mm one.
    mock = createMockSlicer({
      ...dirs.slicer,
      delayMs: 0,
      knowsPreset: (name) => name === 'Bambu PETG Matte @BBL P2S 0.4 nozzle' || name.startsWith('Generic'),
    });
    service = create({ runner: spying(seen) });

    const done = await sliced();

    expect(seen.map((entry) => entry.filament.inherits)).toEqual(['Bambu PETG Matte @BBL P2S 0.4 nozzle']);
    expect(done.params.filament).toMatchObject({
      preset: 'Bambu PETG Matte @BBL P2S 0.4 nozzle',
      preset_source: 'filament_id',
    });
    expect(done.warnings).toEqual([]);
  });

  it('goes on to the name without the nozzle, and then to the generic preset', async () => {
    const seen: Seen[] = [];
    slots = [slot()];
    mock = createMockSlicer({
      ...dirs.slicer,
      delayMs: 0,
      knowsPreset: (name) => name === 'Bambu PLA Basic @BBL P2S',
    });
    service = create({ runner: spying(seen) });

    const done = await sliced();

    expect(seen.map((entry) => entry.filament.inherits)).toEqual([
      'Bambu PLA Basic @BBL P2S 0.4 nozzle',
      'Bambu PLA Basic @BBL P2S',
    ]);
    expect(done.params.filament).toMatchObject({
      preset: 'Bambu PLA Basic @BBL P2S',
      preset_source: 'filament_id',
    });
    expect(done.warnings).toEqual([]);
  });

  it("says so in the log with the server's slicer, at every slicing", async () => {
    service = create({ slicer: { ...dirs.slicer, kind: 'command' } });

    await sliced();

    expect(logs.lines.filter((line) => line.level === 'warn').map((line) => line.msg)).toContain(
      "OrcaSlicer's filament presets could not be read from its bundle",
    );
  });

  it("never tries more than two names per rule, and the library's preset last", async () => {
    const seen: Seen[] = [];
    mock = createMockSlicer({ ...dirs.slicer, delayMs: 0, knowsPreset: () => false });
    service = create({ runner: spying(seen) });

    const record = await sliced();

    expect(record).toMatchObject({ status: 'failed', error: { code: 'preset_invalid' } });
    expect(seen.map((entry) => entry.filament.inherits)).toEqual([
      'Bambu PETG Matte @BBL P2S 0.4 nozzle',
      'Bambu PETG Matte @BBL P2S',
      'Generic PETG @BBL P2S 0.4 nozzle',
      'Generic PETG @BBL P2S',
      'Generic PETG @System',
    ]);
  });

  it('never tries a name without a nozzle for another nozzle than 0.4 mm', async () => {
    const seen: Seen[] = [];
    nozzle = { diameter_mm: 0.6, flow: 'standard', known: true };
    mock = createMockSlicer({ ...dirs.slicer, delayMs: 0, knowsPreset: () => false });
    service = create({ runner: spying(seen) });

    await sliced({ profile_id: 'server:0.30mm Standard @BBL P2S 0.6 nozzle (server)' });

    expect(seen.map((entry) => entry.filament.inherits)).toEqual([
      'Bambu PETG Matte @BBL P2S 0.6 nozzle',
      'Generic PETG @BBL P2S 0.6 nozzle',
      'Generic PETG @System',
    ]);
  });
});

describe('what a finished slicing has to say', () => {
  it("passes OrcaSlicer's warnings on", async () => {
    const real = mock;
    service = create({
      runner: {
        stop: (id) => real.stop(id),
        async run(id, options) {
          const exit = await real.run(id, options);
          const result = join(dirs.slicer.workDir, id, 'out', 'result.json');
          const json = JSON.parse(readFileSync(result, 'utf8')) as {
            sliced_plates: { warning_message: string }[];
          };
          json.sliced_plates[0]!.warning_message = 'Floating regions were found.';
          writeFileSync(result, JSON.stringify(json));
          return exit;
        },
      },
    });

    expect((await sliced()).warnings).toEqual([
      { code: 'slicer_warning', detail: 'Floating regions were found.' },
    ]);
  });

  it('tells a warning once, and names the model as the person uploaded it', async () => {
    const real = mock;
    const floating = 'It seems object model.stl has floating regions. Please re-orient the object.';
    service = create({
      runner: {
        stop: (id) => real.stop(id),
        async run(id, options) {
          const exit = await real.run(id, options);
          const result = join(dirs.slicer.workDir, id, 'out', 'result.json');
          const json = JSON.parse(readFileSync(result, 'utf8')) as Record<string, unknown>;
          // As OrcaSlicer 2.5.4 reports it on the server: the plate's message, and the same again in the list.
          writeFileSync(
            result,
            JSON.stringify({
              ...json,
              sliced_plates: [{ id: 1, warning_message: floating }],
              warnings: [{ class: 'slicing_warning_non_critical', plate_id: 1, text: floating }],
            }),
          );
          return exit;
        },
      },
    });

    // The fake app's first file of a request is `box.stl`; OrcaSlicer only ever saw the bridge's `model.stl`.
    expect((await sliced()).warnings).toEqual([
      {
        code: 'slicer_warning',
        detail: 'It seems object box.stl has floating regions. Please re-orient the object.',
      },
    ]);
  });

  it('names the model as the person uploaded it in what OrcaSlicer says of a failure, too', async () => {
    service = create({
      runner: ending(
        { kind: 'exited', code: 250 },
        { 'result.json': JSON.stringify({ return_code: -6, error_string: 'model.stl can not be parsed.' }) },
      ),
    });

    const record = await sliced({ file_id: 2 });

    expect(record.error).toEqual({
      code: 'model_invalid',
      detail: 'tower.stl can not be parsed.',
      exitCode: -6,
    });
  });

  it('is done without a preview when that cannot be built: the job is what counts', async () => {
    const broken: PreviewBuilder = async () => {
      throw new Error('too many segments');
    };
    service = create({ preview: broken });

    const done = await sliced();

    expect(done).toMatchObject({ status: 'done', previewPath: null });
    expect(done.warnings).toEqual([{ code: 'no_preview', detail: null }]);
    expect(queue.job(done.jobId!).status).toBe('QUEUED');
    await expect(service.preview(done.id)).rejects.toMatchObject({ status: 404 });
  });

  it('names features of the G-code that the preview does not know, in the log', async () => {
    service = create({
      preview: async (gcode) => ({ ...(await buildPreview(gcode)), unknownFeatures: ['Fuzzy skin'] }),
    });

    await sliced();

    expect(
      logs.lines.find(
        (line) => line.msg === 'The G-code of a slicing names features the preview does not know',
      ),
    ).toMatchObject({ level: 'warn', features: ['Fuzzy skin'] });
  });
});

describe('cancelling a slicing', () => {
  it('ends it while the model is fetched, and nothing of it stays', async () => {
    app.setDownloadsHang(true);
    const begun = await service.start(START);
    await reached(begun.id, 'fetching');

    const cancelled = await service.cancel(begun.id);

    expect(cancelled).toMatchObject({ status: 'cancelled', error: null, jobId: null });
    expect(cancelled.endedAt).not.toBeNull();
    expect(workFolders()).toEqual([]);
    expect(queue.jobs()).toEqual([]);
    expect(service.active()).toBeNull();
  });

  it('stops the slicer while it slices', async () => {
    app.setRequestFiles(12, [
      { id: 1, filename: 'slow.stl', data: boxStl([20, 20, 10], 'mock:delay=30000') },
    ]);
    const begun = await service.start(START);
    await reached(begun.id, 'slicing');

    const cancelled = await service.cancel(begun.id);

    expect(cancelled.status).toBe('cancelled');
    expect(queue.jobs()).toEqual([]);
    expect(workFolders()).toEqual([]);
    // Another one may begin at once.
    expect((await sliced({ request_id: 14 })).status).toBe('done');
  });

  it('is refused once the job is being made, and for a slicing that has ended', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    service = create({
      preview: async (gcode) => {
        await held;
        return buildPreview(gcode);
      },
    });
    const begun = await service.start(START);
    await reached(begun.id, 'importing');

    const importing = await service.cancel(begun.id).catch((error: unknown) => error);
    expect(importing).toMatchObject({ status: 409 });
    expect((importing as AppError).message).toContain('delete the job instead');

    release();
    const done = await ended(begun.id);
    expect(done.status).toBe('done');
    expect(await service.cancel(begun.id).catch((error: unknown) => error)).toMatchObject({ status: 409 });
    await expect(service.cancel('0f8fad5b-d9cb-469f-a165-70867728950e')).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('a stop of the bridge', () => {
  it('ends the slicing under way as interrupted, and takes no new one', async () => {
    app.setRequestFiles(12, [
      { id: 1, filename: 'slow.stl', data: boxStl([20, 20, 10], 'mock:delay=30000') },
    ]);
    const begun = await service.start(START);
    await reached(begun.id, 'slicing');

    await service.close();

    expect(service.get(begun.id)).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    expect(workFolders()).toEqual([]);
    await expect(service.start(START)).rejects.toMatchObject({ status: 503 });
  });
});

describe('a stop of the bridge while the result is imported', () => {
  it('does not wait for the preview: the slicing is done with its job, and says that it has none', async () => {
    let building = false;
    service = create({
      // A build that takes for ever, and ends only when it is told to.
      preview: (_gcode, build) =>
        new Promise((_resolve, reject) => {
          building = true;
          build?.signal?.addEventListener('abort', () => reject(new PreviewAbortedError()), { once: true });
        }),
    });
    const begun = await service.start(START);
    await expect.poll(() => building).toBe(true);
    expect(service.get(begun.id).status).toBe('importing');

    await service.close();

    const done = service.get(begun.id);
    expect(done).toMatchObject({ status: 'done', error: null, previewPath: null });
    expect(done.warnings).toEqual([{ code: 'no_preview', detail: null }]);
    expect(done.result).toMatchObject({ print_time_seconds: expect.any(Number) as number });
    // The job is what counts: it sits in the queue, on hold, with its request.
    expect(queue.job(done.jobId!)).toMatchObject({ status: 'QUEUED', onHold: true, requestId: 12 });
    expect(workFolders()).toEqual([]);
    expect(logs.lines.some((line) => line.msg.startsWith('The preview of a slicing was left out'))).toBe(
      true,
    );
    expect(logs.lines.some((line) => line.msg === 'The preview of a slicing could not be built')).toBe(false);
  });

  it('builds no preview at all when the stop came before it', async () => {
    let built = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = files;
    service = create({
      // The stop comes while the result is stored, before the preview's turn.
      files: {
        ...real,
        saveNodeUpload: async (stream, name) => {
          const saved = await real.saveNodeUpload(stream, name);
          await held;
          return saved;
        },
      },
      preview: (gcode, build) => {
        built += 1;
        return buildPreview(gcode, build);
      },
    });
    const begun = await service.start(START);
    await reached(begun.id, 'importing');

    const closed = service.close();
    release();
    await closed;

    expect(service.get(begun.id)).toMatchObject({ status: 'done', previewPath: null });
    expect(built).toBe(0);
    expect(queue.jobs()).toHaveLength(1);
  });
});

describe('slicing a model again, in place of the earlier result', () => {
  /** The result of a first slicing: a job on hold, with its file and its picture on the disk. */
  async function earlier(input: Partial<StartSlicingBody> = {}) {
    const first = await sliced(input);
    const job = queue.job(first.jobId!);
    const stored = [files.resolvePath(job.filePath), files.resolvePath(job.thumbnailPath!)];
    expect(stored.every((path) => existsSync(path))).toBe(true);
    return { job, stored };
  }
  const queued = () => queue.jobs().map((job) => job.id);

  it('deletes the earlier job when the new result enters the queue, with its files', async () => {
    const { job, stored } = await earlier();

    const again = await sliced({ replaces_job_id: job.id, rotate: { x: 90, y: 0, z: 0 } });

    expect(again).toMatchObject({ status: 'done', warnings: [] });
    expect(again.params.replacesJobId).toBe(job.id);
    expect(queued()).toEqual([again.jobId]);
    expect(again.jobId).not.toBe(job.id);
    expect(queue.job(again.jobId!)).toMatchObject({ status: 'QUEUED', onHold: true, requestId: 12 });
    // Nothing of the earlier result stays on the disk; the new one's files are there.
    expect(stored.some((path) => existsSync(path))).toBe(false);
    expect(existsSync(files.resolvePath(queue.job(again.jobId!).filePath))).toBe(true);
    expect(logs.lines.find((line) => line.msg === 'A sliced job replaced the earlier result')).toMatchObject({
      replaced_job_id: job.id,
      job_id: again.jobId,
    });
  });

  it('keeps a job that was released between the start and the import, and says so', async () => {
    const { job, stored } = await earlier();
    app.setRequestFiles(12, [{ id: 1, filename: 'slow.stl', data: boxStl([20, 20, 10], 'mock:delay=300') }]);
    const begun = await service.start({ ...START, replaces_job_id: job.id });
    await reached(begun.id, 'slicing');
    // Somebody releases the earlier result at the panel while the new one is being sliced.
    queue.release(job.id);

    const again = await ended(begun.id);
    await settled();

    expect(again.status).toBe('done');
    expect(again.warnings).toEqual([{ code: 'replaced_job_kept', detail: 'released' }]);
    expect(queued()).toEqual([job.id, again.jobId]);
    expect(queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: false });
    expect(stored.every((path) => existsSync(path))).toBe(true);
  });

  it('keeps a job that was given to another request between the start and the import', async () => {
    const { job } = await earlier();
    app.setRequestFiles(12, [{ id: 1, filename: 'slow.stl', data: boxStl([20, 20, 10], 'mock:delay=300') }]);
    const begun = await service.start({ ...START, replaces_job_id: job.id });
    await reached(begun.id, 'slicing');
    queue.linkRequest(job.id, 14);

    const again = await ended(begun.id);
    await settled();

    expect(again.warnings).toEqual([{ code: 'replaced_job_kept', detail: 'other_request' }]);
    expect(queued()).toEqual([job.id, again.jobId]);
  });

  it('replaces only what an earlier slicing of the same model made, never a job that was uploaded', async () => {
    const { job: sliced12 } = await earlier();
    // A file somebody sliced on the desktop and uploaded for the same request: on hold like the other, and no
    // result of a slicing.
    const uploaded = queue.add({
      filename: 'by-hand.gcode.3mf',
      filePath: 'files/by-hand.gcode.3mf',
      plate: 1,
      requestId: 12,
    });
    // The result of another model of the request, and the one of another request.
    const otherFile = await sliced({ file_id: 2 });
    const otherRequest = await sliced({ request_id: 14 });
    const before = queued();

    for (const id of [uploaded.id, otherFile.jobId!, otherRequest.jobId!]) {
      const again = await sliced({ replaces_job_id: id });
      // Ignored from the start: stored as none, nothing deleted, nothing to warn of.
      expect(again).toMatchObject({ status: 'done', warnings: [] });
      expect(again.params.replacesJobId).toBeNull();
      before.push(again.jobId!);
      expect(queued()).toEqual(before);
    }
    expect(queue.job(uploaded.id)).toMatchObject({ status: 'QUEUED', onHold: true });
    // The one that is the earlier result of this model still goes.
    const again = await sliced({ replaces_job_id: sliced12.id });
    expect(again.params.replacesJobId).toBe(sliced12.id);
    expect(queued()).not.toContain(sliced12.id);
    expect(queued()).toContain(uploaded.id);
  });

  it('is done all the same when the files of the replaced job cannot be removed', async () => {
    const { job } = await earlier();
    const real = files;
    service = create({
      files: {
        ...real,
        removeFile: (path) => {
          if (path === job.filePath) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          real.removeFile(path);
        },
      },
    });

    const again = await sliced({ replaces_job_id: job.id });

    expect(again).toMatchObject({ status: 'done', error: null, warnings: [] });
    expect(queued()).toEqual([again.jobId]);
    expect(
      logs.lines.find((line) => line.msg === 'The files of a replaced job could not be removed'),
    ).toMatchObject({
      level: 'warn',
      replaced_job_id: job.id,
    });
  });

  it('ignores an id that names no job when the slicing starts', async () => {
    const again = await sliced({ replaces_job_id: 4711 });

    expect(again).toMatchObject({ status: 'done', warnings: [] });
    expect(again.params.replacesJobId).toBeNull();
    expect(queued()).toEqual([again.jobId]);
  });

  it('has nothing to replace when the earlier job was deleted meanwhile', async () => {
    const { job } = await earlier();
    app.setRequestFiles(12, [{ id: 1, filename: 'slow.stl', data: boxStl([20, 20, 10], 'mock:delay=300') }]);
    const begun = await service.start({ ...START, replaces_job_id: job.id });
    await reached(begun.id, 'slicing');
    queue.remove(job.id);

    const again = await ended(begun.id);
    await settled();

    expect(again).toMatchObject({ status: 'done', warnings: [] });
    expect(queued()).toEqual([again.jobId]);
  });

  it('never touches the earlier job when the start is refused', async () => {
    const { job, stored } = await earlier();
    queue.setPlateType(null);

    await refusal({ replaces_job_id: job.id });
    queue.setPlateType('textured_plate');
    await refusal({ replaces_job_id: job.id, profile_id: 'server:Gone' });

    expect(queued()).toEqual([job.id]);
    expect(stored.every((path) => existsSync(path))).toBe(true);
  });

  it('never touches the earlier job when the new slicing fails', async () => {
    const { job, stored } = await earlier();

    // The model the mock cannot place, a file the app does not have, and a result that is no sliced file.
    expect((await sliced({ replaces_job_id: job.id, file_id: 3 })).status).toBe('failed');
    expect((await sliced({ replaces_job_id: job.id, file_id: 99 })).status).toBe('failed');
    service = create({
      runner: ending({ kind: 'exited', code: 0 }, { 'model.gcode.3mf': 'not an archive' }),
    });
    expect((await sliced({ replaces_job_id: job.id })).error?.code).toBe('result_invalid');

    expect(queued()).toEqual([job.id]);
    expect(queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: true });
    expect(stored.every((path) => existsSync(path))).toBe(true);
  });

  it('never touches the earlier job when the new slicing is cancelled, or cut off by a stop', async () => {
    const { job, stored } = await earlier();
    app.setRequestFiles(12, [
      { id: 1, filename: 'slow.stl', data: boxStl([20, 20, 10], 'mock:delay=30000') },
    ]);
    const begun = await service.start({ ...START, replaces_job_id: job.id });
    await reached(begun.id, 'slicing');
    expect((await service.cancel(begun.id)).status).toBe('cancelled');

    const second = await service.start({ ...START, replaces_job_id: job.id });
    await reached(second.id, 'slicing');
    await service.close();

    expect(service.get(second.id)).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    expect(queued()).toEqual([job.id]);
    expect(stored.every((path) => existsSync(path))).toBe(true);
  });
});

describe('a start of the bridge', () => {
  it('removes a link of a slicing’s name from the work folder as a link, never what it points to', async () => {
    const target = join(dirs.root, 'precious');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    mkdirSync(dirs.slicer.workDir, { recursive: true });
    const linked = '33333333-4444-4555-8666-777777777777';
    symlinkSync(target, join(dirs.slicer.workDir, linked), 'junction');

    const next = create();
    await next.recover();

    expect(readdirSync(dirs.slicer.workDir)).toEqual([]);
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep');
    expect(mock.stopped()).toEqual([linked]);
    await next.close();
  });

  it('fails what a restart cut off, stops what may still run for it and clears the work folder', async () => {
    // What the process before left behind: a slicing under way, its folder, and one more folder without a row.
    app.setDownloadsHang(true);
    const cut = await service.start(START);
    await expect.poll(() => app.downloads().length).toBe(1);
    const orphan = '11111111-2222-4333-8444-555555555555';
    mkdirSync(join(dirs.slicer.workDir, orphan, 'out'), { recursive: true });
    mkdirSync(join(dirs.slicer.workDir, cut.id, 'in'), { recursive: true });
    mkdirSync(join(dirs.slicer.workDir, 'not-a-slicing'), { recursive: true });
    mkdirSync(join(dirs.dataDir, 'previews'), { recursive: true });
    writeFileSync(join(dirs.dataDir, 'previews', 'stray.blp.gz'), 'x');

    // The next process, on the same database and folders.
    const first = service;
    const next = create();
    await next.recover();

    expect(next.get(cut.id)).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    expect(next.active()).toBeNull();
    expect(mock.stopped().sort()).toEqual([cut.id, orphan].sort());
    // What is no folder of a slicing is not the bridge's to remove.
    expect(workFolders()).toEqual([]);
    expect(readdirSync(dirs.slicer.workDir)).toEqual(['not-a-slicing']);
    expect(readdirSync(join(dirs.dataDir, 'previews'))).toEqual([]);
    expect(logs.lines.some((line) => line.msg === 'Slicings cut off by a restart have failed')).toBe(true);

    app.setDownloadsHang(false);
    await first.close();
    expect((await sliced({}, next)).status).toBe('done');
    await next.close();
  });
});

describe('a power cut during the import', () => {
  it('leaves the job and its slicing together: done, without a preview', async () => {
    let cutOff!: () => void;
    const standing = new Promise<void>((resolve) => (cutOff = resolve));
    // The job is in the queue; the preview, the last step, never comes: here the power goes.
    const first = create({ preview: () => new Promise<never>(() => cutOff()) });
    const begun = await first.start(START);
    await standing;
    expect(first.get(begun.id).status).toBe('importing');
    const [job] = queue.jobs();
    expect(first.get(begun.id).importedJobId).toBe(job!.id);

    const next = create();
    await next.recover();

    expect(next.get(begun.id)).toMatchObject({
      status: 'done',
      jobId: job!.id,
      error: null,
      previewPath: null,
      warnings: [{ code: 'no_preview' }],
      result: { print_time_seconds: job!.estimatedTimeSeconds, filament_grams: job!.weightGrams },
    });
    await next.close();
  });
});

describe('the slicings the bridge keeps', () => {
  it('lists the newest first, all or of one request, and names the one under way', async () => {
    const first = await sliced();
    const second = await sliced({ request_id: 13 });
    app.setDownloadsHang(true);
    const running = await service.start({ ...START, request_id: 13, file_id: 2 });

    const all = service.list();
    expect(all.slicings.map((record) => record.id)).toEqual([running.id, second.id, first.id]);
    expect(all.activeId).toBe(running.id);
    expect(service.list({ requestId: 12 })).toEqual({
      slicings: [service.get(first.id)],
      activeId: running.id,
    });
    await service.cancel(running.id);
    expect(service.list({ requestId: 13 }).activeId).toBeNull();
  });

  it(`are the ${SLICINGS_KEPT} latest ended ones and those whose job still waits: older previews go`, async () => {
    const oldest = await sliced();
    for (let count = 0; count < SLICINGS_KEPT; count += 1) await sliced({ file_id: 4 });

    // Its preview goes once the last slicing has tidied up; its row stays, for it ties the job to the model.
    await expect.poll(() => service.get(oldest.id).previewPath).toBeNull();
    expect(existsSync(join(dirs.dataDir, oldest.previewPath!))).toBe(false);
    expect(queue.job(oldest.jobId!).status).toBe('QUEUED');

    // Once the job is gone the row goes as well.
    queue.remove(oldest.jobId!);
    await sliced({ file_id: 4 });
    await expect.poll(() => service.list().slicings.some((record) => record.id === oldest.id)).toBe(false);
  });

  it('know when the job of a slicing was deleted', async () => {
    const done = await sliced();

    queue.remove(done.jobId!);

    expect(service.jobExists(done.jobId!)).toBe(false);
    expect(service.get(done.id).jobId).toBe(done.jobId);
  });
});

/** The ids of the example projects in the fake app: 10 and up, in the order of the list. */
const example = (name: string) => 10 + EXAMPLE_PROJECTS.findIndex((entry) => entry.name === name);

describe('a 3MF project', () => {
  const material = (color_hex: string, name = 'PLA') =>
    ({ kind: 'material', material: name, color_hex }) as const;
  const exampleFile = (name: string) => {
    const file = join(dirs.root, name);
    writeFileSync(file, exampleProject(name));
    return file;
  };
  const inSlot = (index: number) =>
    ({ kind: 'slot', target: { kind: 'ams', unit: 0, slot: index } }) as const;
  const project = (name: string, more: Partial<StartSlicingBody> = {}) => ({
    file_id: example(name),
    ...more,
  });
  const colours = (filaments: NonNullable<StartSlicingBody['filaments']>) => ({
    target: undefined,
    filaments,
  });
  const coloured = (index: number, color: string) =>
    slot({ tray_id: index, reported: { ...slot().reported!, color_hex: `${color}FF` } });

  beforeEach(() => {
    slots = [coloured(0, '#FFFFFF'), coloured(1, '#1A1A1A'), coloured(2, '#FF0000'), coloured(3, '#00AA00')];
  });

  it('is sliced from a clean copy: nothing of the author’s settings reaches the slicer', async () => {
    const inputs: { files: string[]; model: Buffer; root: string[] }[] = [];
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        async run(id, options) {
          const root = join(dirs.slicer.workDir, id);
          inputs.push({
            files: readdirSync(join(root, 'in')).sort(),
            model: readFileSync(join(root, 'in', 'model.3mf')),
            root: readdirSync(root).sort(),
          });
          return mock.run(id, options);
        },
      },
    });

    const done = await sliced(project('cut-out.3mf'));

    expect(done).toMatchObject({ status: 'done', plate: 1, error: null });
    expect(inputs[0]!.files).toEqual(['filament-1.json', 'job.json', 'model.3mf']);
    expect(inputs[0]!.root).not.toContain('project.3mf');
    expect(inputs[0]!.model.includes('EXAMPLE')).toBe(false);
    expect(queue.job(done.jobId!).filename).toBe('cut-out.gcode.3mf');
    expect(serializeSlicing(done, API_MESSAGES.en, () => true)).toMatchObject({
      plate: 1,
      filaments: [{ colours: [1], material: 'PLA', color_hex: '#FFFFFF' }],
      filament_changes: 0,
    });
  });

  it('is sliced plate by plate, a job for each', async () => {
    const first = await sliced(project('plates.3mf', { plate: 1 }));
    const second = await sliced(project('plates.3mf', { plate: 2 }));

    expect([first.plate, second.plate]).toEqual([1, 2]);
    expect(queue.job(first.jobId!).filename).toBe('plates - plate 1.gcode.3mf');
    expect(queue.job(second.jobId!).filename).toBe('plates - plate 2.gcode.3mf');

    const again = await sliced(project('plates.3mf', { plate: 2, replaces_job_id: second.jobId! }));
    expect(again.status).toBe('done');
    expect(
      queue
        .openJobs()
        .map((job) => job.id)
        .sort(),
    ).toEqual([first.jobId, again.jobId].sort());
  });

  it('is printed in a filament per colour, each from its slot', async () => {
    const done = await sliced(
      project(
        'painted.3mf',
        colours([
          { colour: 1, filament: inSlot(3) },
          { colour: 2, filament: inSlot(1) },
          { colour: 3, filament: inSlot(2) },
          { colour: 4, filament: inSlot(0) },
        ]),
      ),
    );

    expect(done).toMatchObject({ status: 'done', error: null });
    const job = queue.job(done.jobId!);
    expect(job.filaments.map((entry) => entry.color_hex)).toEqual([
      '#00AA00',
      '#1A1A1A',
      '#FF0000',
      '#FFFFFF',
    ]);
    expect(job.filamentOverrides).toEqual(
      [3, 1, 2, 0].map((at, index) => ({
        filament_id: index + 1,
        target: { kind: 'ams', unit: 0, slot: at },
      })),
    );
    const shown = serializeSlicing(done, API_MESSAGES.en, () => true);
    expect(shown.filaments.map((entry) => entry.colours)).toEqual([[1], [2], [3], [4]]);
    expect(shown.filament_changes).toBeGreaterThan(0);
    for (const entry of shown.filaments) {
      expect(entry.grams).toBeGreaterThan(0);
      expect(entry.purged_grams).toBeGreaterThan(0);
      expect(entry.purged_grams!).toBeLessThan(entry.grams!);
    }
    expect(shown.result).not.toHaveProperty('filaments');
  });

  it('keeps each chosen spool with the job, and the slot it was in only to say that it moved', async () => {
    const inventory = new Map(
      [3, 7].map((id) => [id, spool({ id, color_hex: '#FFFFFF', code: `F00${id}` })]),
    );
    const holding = (index: number, id: number | null) => ({
      ...coloured(index, '#FFFFFF'),
      spool: id === null ? null : inventory.get(id)!,
    });
    slots = [holding(0, null), holding(1, 7), holding(2, null), holding(3, 3)];
    service = create({ spool: (id) => inventory.get(id) ?? null });

    const done = await sliced(
      project(
        'two-colours.3mf',
        colours([
          { colour: 1, filament: { kind: 'spool', spool_id: 3 } },
          { colour: 2, filament: { kind: 'spool', spool_id: 7 } },
        ]),
      ),
    );

    expect(done.status).toBe('done');
    const job = queue.job(done.jobId!);
    expect(job.filamentOverrides).toEqual([]);
    expect(
      job.filamentSpools.map(({ filament_id: id, spool_id, code, target }) => [id, spool_id, code, target]),
    ).toEqual([
      [1, 3, 'F003', { kind: 'ams', unit: 0, slot: 3 }],
      [2, 7, 'F007', { kind: 'ams', unit: 0, slot: 1 }],
    ]);
    // The slicing still says which slot each was in.
    expect(done.params.filaments?.map((entry) => entry.target)).toEqual(
      job.filamentSpools.map((entry) => entry.target),
    );
  });

  it('prints two colours of one filament without a change between them', async () => {
    const done = await sliced(
      project(
        'two-colours.3mf',
        colours([
          { colour: 1, filament: inSlot(1) },
          { colour: 2, filament: inSlot(1) },
        ]),
      ),
    );

    expect(serializeSlicing(done, API_MESSAGES.en, () => true)).toMatchObject({
      status: 'done',
      filaments: [{ colours: [1, 2], target: { kind: 'ams', unit: 0, slot: 1 } }],
      filament_changes: 0,
    });
  });

  it('is printed whole in one filament when only that is given', async () => {
    const done = await sliced(project('painted.3mf'));

    expect(done.status).toBe('done');
    expect(queue.job(done.jobId!).filaments).toHaveLength(1);
    expect(done.params.filaments).toMatchObject([{ colours: [1, 2, 3, 4] }]);
  });

  it.each([
    ['a plate it does not have', 'plates.3mf', { plate: 7 }, 'plate_unknown_in_project'],
    ['no plate of several', 'plates.3mf', {}, 'plate_missing'],
    ['a sliced one', 'sliced.3mf', {}, 'project_sliced'],
    ['a part of an unknown kind', 'unknown-part.3mf', {}, 'project_unsupported'],
    ['a circle', 'circular.3mf', {}, 'project_invalid'],
    [
      'a colour without a filament',
      'two-colours.3mf',
      colours([{ colour: 1, filament: inSlot(0) }]),
      'colours_missing',
    ],
    [
      'an unreadable painting in several filaments',
      'painting-unreadable.3mf',
      colours([
        { colour: 1, filament: inSlot(0) },
        { colour: 2, filament: inSlot(1) },
        { colour: 3, filament: inSlot(2) },
      ]),
      'project_unsupported',
    ],
  ] as const)('fails for %s before the slicer runs', async (_what, name, more, code) => {
    const done = await sliced(project(name, more as Partial<StartSlicingBody>));

    expect(done.error?.code).toBe(code);
    expect(mock.runs()).toEqual([]);
    expect(queue.openJobs()).toEqual([]);
  });

  it('is refused at once in two materials, in more filaments than slots, and with the external holder', async () => {
    const codeOf = async (filaments: NonNullable<StartSlicingBody['filaments']>) =>
      (await refusal(project('two-colours.3mf', colours(filaments)))).details?.[0]?.path;

    expect(
      await codeOf([
        { colour: 1, filament: material('#FFFFFF') },
        { colour: 2, filament: material('#FF0000', 'PETG') },
      ]),
    ).toBe('slicing.materials_mixed');
    expect(
      await codeOf(
        ['#100000', '#200000', '#300000', '#400000', '#500000'].map((hex, index) => ({
          colour: index + 1,
          filament: material(hex),
        })),
      ),
    ).toBe('slicing.too_many_filaments');
    slots.push(slot({ ams_id: 255, tray_id: 254, external: true }));
    expect(
      await codeOf([
        { colour: 1, filament: inSlot(1) },
        { colour: 2, filament: { kind: 'slot', target: { kind: 'external' } } },
      ]),
    ).toBe('slicing.external_one_colour');
  });

  const twoOnPlate = project('plates.3mf', {
    plate: 2,
    ...colours([
      { colour: 1, filament: inSlot(0) },
      { colour: 2, filament: inSlot(1) },
    ]),
  });

  it('is turned in its copy, after the turn its author gave it: OrcaSlicer mixes the two up', async () => {
    let copy: Buffer | null = null;
    const jobs: Record<string, unknown>[] = [];
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        run(id, options) {
          const file = (name: string) => readFileSync(join(dirs.slicer.workDir, id, 'in', name));
          copy = file('model.3mf');
          jobs.push(JSON.parse(file('job.json').toString()) as Record<string, unknown>);
          return mock.run(id, options);
        },
      },
    });

    // The block is 40 x 40 x 20 mm.
    const done = await sliced(project('cut-out.3mf', { rotate: { x: 90, y: 0, z: 90 } }));

    expect(done).toMatchObject({ status: 'done', params: { rotate: { x: 90, y: 0, z: 90 } } });
    expect(jobs).toMatchObject([{ rotate: { x: 0, y: 0, z: 0 }, orient: false }]);
    const block = partsInCopy(copy!)[0]!;
    expect(block.max.map((value: number, axis: number) => value - block.min[axis]!)).toEqual([20, 40, 40]);
  });

  it('keeps the author’s arrangement, and lets OrcaSlicer arrange when it leaves the prime tower no room', async () => {
    const arranged: unknown[] = [];
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        async run(id, options) {
          const file = join(dirs.slicer.workDir, id, 'in', 'job.json');
          arranged.push((JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>).arrange);
          return arranged.length === 1 ? { kind: 'exited', code: 256 - 101 } : mock.run(id, options);
        },
      },
    });

    const done = await sliced(twoOnPlate);
    expect(done).toMatchObject({ status: 'done', warnings: [{ code: 'objects_arranged', detail: null }] });
    expect(arranged).toEqual([false, true]);
    // The author's arrangement kept, or a single object: nothing to say.
    for (const input of [twoOnPlate, project('cut-out.3mf')])
      expect((await sliced(input)).warnings).toEqual([]);
  });

  it('can be cancelled while its copy is made, and a copy that broke off is no fault of the slicer', async () => {
    service = create({
      copyProject: (_input, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
          setTimeout(() => void service.cancel(service.list().slicings[0]!.id), 20);
        }),
    });
    expect(await sliced(project('cut-out.3mf'))).toMatchObject({ status: 'cancelled', error: null });

    service = create({
      copyProject: () => Promise.reject(new ProjectError('project_too_large', 'too long')),
    });
    expect(await sliced(project('cut-out.3mf'))).toMatchObject({
      status: 'failed',
      error: { code: 'project_too_large', detail: 'too long' },
    });

    // systemd stops the reading process with the bridge, before the bridge's own stop reaches the slicing.
    service = create({ copyProject: () => Promise.reject(new ReadingStopped()) });
    expect(await sliced(project('cut-out.3mf'))).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted', detail: null },
    });
    expect(mock.runs()).toEqual([]);
  });

  it('says that an object was set onto the bed, and keeps the bodies of a plain 3MF on each other', async () => {
    const floating = await sliced(project('floating.3mf'));
    expect(floating).toMatchObject({ status: 'done', warnings: [{ code: 'objects_set_down' }] });
    const { warnings } = serializeSlicing(floating, API_MESSAGES.en, () => true);
    expect(warnings[0]!.message).toContain('set onto the bed');

    const stacked = await sliced(project('stacked.3mf'));
    expect(stacked).toMatchObject({ status: 'done', warnings: [] });
    expect(queue.job(stacked.jobId!).objects).toHaveLength(1);
  });

  it('gives the slicer what the project holds, read here by other means than the bridge’s own', async () => {
    let copy: Buffer | null = null;
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        run(id, options) {
          copy = readFileSync(join(dirs.slicer.workDir, id, 'in', 'model.3mf'));
          return mock.run(id, options);
        },
      },
    });
    const two = colours([
      { colour: 1, filament: inSlot(0) },
      { colour: 2, filament: inSlot(1) },
    ]);

    // A block, the same rod cut out of it and standing beside it in colour 2: 70 mm together, their middle at 100.
    await sliced(project('mesh-twice.3mf', two));
    expect(partsInCopy(copy!)).toEqual([
      { kind: 'normal_part', extruder: '1', min: [65, 80, 0], max: [105, 120, 20] },
      { kind: 'negative_part', extruder: undefined, min: [75, 90, -5], max: [95, 110, 25] },
      { kind: 'normal_part', extruder: '2', min: [115, 90, 0], max: [135, 110, 30] },
    ]);

    // Three blocks as their author placed them, and not the one that is not to be printed.
    await sliced(twoOnPlate);
    const block = (x: number, y: number, extruder: string) => ({
      kind: 'normal_part',
      extruder,
      min: [x, y, 0],
      max: [x + 40, y + 40, 20],
    });
    expect(partsInCopy(copy!)).toEqual([block(30, 30, '1'), block(30, 130, '1'), block(130, 30, '2')]);
  });

  it('puts a wide object into the middle when OrcaSlicer finds no room for it beside the prime tower', async () => {
    const arranged: unknown[] = [];
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        async run(id, options) {
          const file = join(dirs.slicer.workDir, id, 'in', 'job.json');
          arranged.push((JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>).arrange);
          return arranged.length % 2 === 1 ? { kind: 'exited', code: 256 - 21 } : mock.run(id, options);
        },
      },
    });

    const two = colours([
      { colour: 1, filament: inSlot(0) },
      { colour: 2, filament: inSlot(1) },
    ]);
    expect((await sliced(project('two-colours.3mf', two))).status).toBe('done');
    expect(arranged).toEqual([true, false]);
    // In one filament there is no tower: it does not fit, and that is the answer.
    expect((await sliced(project('cut-out.3mf'))).error?.code).toBe('does_not_fit');
    expect(arranged).toHaveLength(3);
  });

  it('is copied as a whole plate, arranged by OrcaSlicer, in all its filaments', async () => {
    const jobs: Record<string, unknown>[] = [];
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        run(id, options) {
          jobs.push(
            JSON.parse(readFileSync(join(dirs.slicer.workDir, id, 'in', 'job.json'), 'utf8')) as Record<
              string,
              unknown
            >,
          );
          return mock.run(id, options);
        },
      },
    });
    const two = colours([
      { colour: 1, filament: inSlot(0) },
      { colour: 2, filament: inSlot(1) },
    ]);

    const done = await sliced(project('two-colours.3mf', { ...two, copies: 3 }));

    expect(jobs).toMatchObject([{ model: 'model.3mf', arrange: true, copies: 3 }]);
    expect(done).toMatchObject({ status: 'done', warnings: [] });
    const job = queue.job(done.jobId!);
    expect(job.objects).toHaveLength(3);
    expect(job.filaments).toHaveLength(2);
  });

  it('copies a plate with one object in two places: every object as often as asked for', async () => {
    const plate = project('plates.3mf', {
      ...colours([
        { colour: 1, filament: inSlot(0) },
        { colour: 2, filament: inSlot(1) },
      ]),
      plate: 2,
    });

    const twice = await sliced({ ...plate, copies: 2 });
    expect(twice).toMatchObject({ status: 'done', warnings: [] });
    const names = queue.job(twice.jobId!).objects!.map((object) => object.name);
    expect(names).toHaveLength(6);
    expect(new Set(names.map((name) => name.replace(/_1$/, ''))).size).toBe(3);

    const many = await sliced({ ...plate, copies: 100 });
    expect(many).toMatchObject({ status: 'failed', jobId: null, error: { code: 'copies_do_not_fit' } });
    expect(many.error?.detail).toMatch(/^\d+ of 100$/);
  });

  it('becomes no job when the slicer made more copies than asked for', async () => {
    // As if every object had not been written on its own.
    service = create({ copyProject: ({ apart: _, ...input }, options) => copyHere(input, options) });

    const done = await sliced(
      project('plates.3mf', {
        ...colours([
          { colour: 1, filament: inSlot(0) },
          { colour: 2, filament: inSlot(1) },
        ]),
        plate: 2,
        copies: 2,
      }),
    );

    expect(done).toMatchObject({
      status: 'failed',
      jobId: null,
      error: { code: 'result_invalid', detail: '8 objects instead of 6' },
    });
  });

  it('counts whole sets of a plate by the names of its objects', () => {
    expect(wholeSets(['a.stl', 'a.stl_1', 'a.stl_2'], 1)).toBe(3);
    expect(wholeSets(['object 3', 'object 3_1', 'object 3_2', 'object 5'], 2)).toBe(1);
    expect(wholeSets(['object 3', 'object 3_1'], 2)).toBe(0);
    expect(wholeSets(['object 3', 'object 3_1', 'object 5', 'object 5_1', 'object 5_2'], 2)).toBe(2);
    expect(wholeSets([], 2)).toBe(0);
  });

  it.each([
    ['no room beside the prime tower', 256 - 21],
    ['the prime tower in the way', 256 - 101],
  ])('is not tried in another arrangement with several copies: %s', async (_name, code) => {
    let runs = 0;
    service = create({
      runner: {
        stop: async () => undefined,
        run: async () => {
          runs += 1;
          return { kind: 'exited', code };
        },
      },
    });

    const done = await sliced({ ...twoOnPlate, copies: 2 });

    expect(done.error).toMatchObject({ code: 'copies_do_not_fit', detail: null });
    expect(serializeSlicing(done, API_MESSAGES.de, () => true).error?.message).toBe(
      'So viele Stück passen nicht auf die Platte. Wähle weniger.',
    );
    expect(runs).toBe(1);
  });

  it('becomes no job when the slicer left an object out without a word', async () => {
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        async run(id, options) {
          // One of the plate's three objects, as if the others had no room.
          await writeCleanCopy({
            from: exampleFile('cut-out.3mf'),
            to: join(dirs.slicer.workDir, id, 'in', 'other.3mf'),
            plate: null,
            colours: () => new Map([[1, 1]]),
          });
          renameSync(
            join(dirs.slicer.workDir, id, 'in', 'other.3mf'),
            join(dirs.slicer.workDir, id, 'in', 'model.3mf'),
          );
          return mock.run(id, options);
        },
      },
    });

    const done = await sliced(project('plates.3mf', { plate: 2 }));

    expect(done).toMatchObject({
      status: 'failed',
      jobId: null,
      error: { code: 'does_not_fit', detail: '1 of 3 objects sliced' },
    });
  });

  it('becomes no job when the slicer left a colour out without a word', async () => {
    service = create({
      runner: {
        stop: (id) => mock.stop(id),
        async run(id, options) {
          const file = join(dirs.slicer.workDir, id, 'in', 'job.json');
          const job = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string[]>;
          job.filaments = job.filaments!.slice(0, 1);
          job.filament_colours = job.filament_colours!.slice(0, 1);
          writeFileSync(file, JSON.stringify(job));
          return mock.run(id, options);
        },
      },
    });

    const done = await sliced(
      project(
        'two-colours.3mf',
        colours([
          { colour: 1, filament: inSlot(0) },
          { colour: 2, filament: inSlot(1) },
        ]),
      ),
    );

    // The project's colour 2 was filament 1 of the slicing.
    expect(done).toMatchObject({
      status: 'failed',
      jobId: null,
      error: { code: 'colours_lost', detail: '2' },
    });
    expect(queue.openJobs()).toEqual([]);
    const said = (m: typeof API_MESSAGES.en) => serializeSlicing(done, m, () => true).error!.message;
    expect(said(API_MESSAGES.en)).toMatch(/^Colour 2 of the project .* the same filament/);
    expect(said(API_MESSAGES.de)).toMatch(/^Von Farbe 2 des Projekts .* dasselbe Filament/);
  });
});

/** Every part of a clean copy where it is placed, by an XML parser and an unzipping of the test's own. */
function partsInCopy(copy: Buffer) {
  const texts: Record<string, string> = {};
  for (let at = 0; copy.readUInt32LE(at) === 0x04034b50;) {
    const [packed, name] = [copy.readUInt32LE(at + 18), copy.readUInt16LE(at + 26)];
    const data = at + 30 + name + copy.readUInt16LE(at + 28);
    texts[copy.toString('utf8', at + 30, at + 30 + name)] = inflateRawSync(
      copy.subarray(data, data + packed),
    ).toString('utf8');
    at = data + packed;
  }
  const list = ['object', 'item', 'component', 'part', 'metadata', 'vertex'];
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    isArray: (name) => list.includes(name),
  });
  const { model } = parser.parse(texts['3D/3dmodel.model']!) as any;
  const { config } = parser.parse(texts['Metadata/model_settings.config']!) as any;
  const byId = (objects: any[], id: string) => objects.find((entry) => entry.id === id);
  const move = (p: number[], text: string) => {
    const m = text.split(' ').map(Number);
    return [0, 1, 2].map((c) => p[0]! * m[c]! + p[1]! * m[3 + c]! + p[2]! * m[6 + c]! + m[9 + c]!);
  };
  return model.build.item.flatMap((item: any) =>
    byId(model.resources.object, item.objectid).components.component.map((component: any) => {
      const points = byId(model.resources.object, component.objectid).mesh.vertices.vertex.map((v: any) =>
        move(move([v.x, v.y, v.z].map(Number), component.transform), item.transform),
      );
      const said = byId(byId(config.object, item.objectid).part, component.objectid);
      const edge = (of: (...values: number[]) => number) =>
        [0, 1, 2].map((axis) => of(...points.map((point: number[]) => point[axis]!)));
      return {
        kind: said.subtype,
        extruder: said.metadata.find((entry: any) => entry.key === 'extruder')?.value,
        min: edge(Math.min),
        max: edge(Math.max),
      };
    }),
  );
}

describe('the statistics of a plate', () => {
  it('give the time, the grams, the layers, and per filament the length and the supports', () => {
    const text = JSON.stringify({
      version: 1,
      summary: {
        time: 1783.403,
        layer_count: 175,
        weight: 4.5087,
        filaments: [
          { id: 1, length: 1487.71, weight: 4.5087, support: { volume: 1065.527, weight: 1.3426 } },
        ],
      },
    });

    expect(parseStatistics(text)).toEqual({
      seconds: 1783.403,
      grams: 4.5087,
      supportGrams: 1.34,
      meters: 1.49,
      layers: 175,
      filaments: [{ id: 1, grams: 4.5087, purgedGrams: null }],
      changes: null,
    });
  });

  it('give per filament its grams with those purged, and the changes', () => {
    const text = JSON.stringify({
      summary: {
        filament_changes: 9,
        filaments: [
          { id: 1, weight: 5, prime_tower: { weight: 0.2 }, flush: { weight: 0.3 } },
          { id: 3, weight: 2, flush: { weight: 1 } },
        ],
      },
    });

    expect(parseStatistics(text)).toMatchObject({
      filaments: [
        { id: 1, grams: 5, purgedGrams: 0.5 },
        { id: 3, grams: 2, purgedGrams: 1 },
      ],
      changes: 9,
    });
  });

  it('are unknown where the file does not say', () => {
    const none = {
      seconds: null,
      grams: null,
      supportGrams: null,
      meters: null,
      layers: null,
      filaments: [],
      changes: null,
    };

    expect(parseStatistics('not json')).toEqual(none);
    expect(parseStatistics('{"summary":{"time":"long","filaments":[{"length":-1}]}}')).toEqual(none);
    expect(parseStatistics('{"summary":{"weight":2}}')).toEqual({ ...none, grams: 2 });
  });
});
