// Slicing on the server (AP-60): one STL of a request in the app becomes an ordinary job of the queue. No Hono.
//
// A slicing is a row of `slicings` that moves through these states, each change told to the listeners (the live
// feed):
//
//   fetching   the bridge asks the app for the request's model files and fetches the chosen one
//   slicing    the slicer runs on the work folder
//   importing  the sliced file is stored like an upload, parsed and queued; the filament is given to the chosen
//              slot and the release pre-flight runs; the figures are taken and the preview (`preview.ts`) is built
//   done       `job_id` names the job
//   failed     with a code (`SLICING_ERROR_CODES`)
//   cancelled  a person cancelled it, while `fetching` or `slicing`
//
// What must hold whatever is added here:
//   - The result goes the way of every upload: `queueSavedThreeMf` adds it on hold with its pre-flight pending
//     (and, asked to with `replaces_job_id`, deletes the earlier result's job in the same transaction while that
//     still waits on hold for the same request),
//     `queue.edit` gives the filament its slot and runs the pre-flight. Nothing here releases or starts a job, and
//     nothing touches the plate. A slicing ends at a job a person still has to release.
//   - One slicing at a time (also a rule of the schema): the server has one slicer.
//   - The model belongs to the app and the presets to the server and the desktop: the bridge fetches a copy of the
//     one and reads the others, writes only into its own work folder and removes that folder when it is done.
//   - What cannot be sliced is refused before a slicing begins when the bridge can tell (no plate set, an empty
//     slot, an unknown profile, a nozzle it does not know or a profile for another one): an answer to the person,
//     no row. Everything later is a `failed` slicing.
//   - A model is sliced for the nozzle in the printer – its diameter and its flow type – with the printer preset,
//     the process and the filament preset for that nozzle. Whether the file may start is not decided here: the
//     job's pre-flight compares it with the nozzle the printer reports then.

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { AppDownloadTooLargeError, AppRequestError, type AppModels } from '../../adapters/app/client.ts';
import type { SlicerRunner } from '../../adapters/slicer/command.ts';
import type { SlicerConfig } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { AppError, conflict, notFound, unavailable, validationError } from '../../lib/errors.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { FilamentTarget } from '../../shared/preflight.ts';
import {
  isActiveSlicing,
  SLICING_MAX_MODEL_BYTES,
  SLICING_MODEL_FORMATS,
  type SlicingNozzleState,
  type SlicingOrigin,
  type SlicingProfileList,
  type SlicingRefusalCode,
  type SlicingStatus,
  type StartSlicingBody,
} from '../../shared/slicing.ts';
import type { Slot, SlotList } from '../../shared/slots.ts';
import type { Spool } from '../../shared/spools.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID } from '../printer/model.ts';
import { isFilamentUsed } from '../preflight/mapping.ts';
import type { JobFileStore } from '../queue/files.ts';
import { queueSavedThreeMf, removeJobFiles } from '../queue/intake.ts';
import { isFinal } from '../queue/machine.ts';
import type { PreflightCheck, QueueService, Replacement } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';
import { readThreeMfText, withPlateGcode } from '../threemf/index.ts';
import { readFilamentPresets } from './bundle.ts';
import {
  filamentIdOfPreset,
  materialFilament,
  planFilamentPresets,
  readFilamentIds,
  slotFilament,
  spoolFilament,
  spoolPreset,
  type FilamentChoice,
  type FilamentIds,
  type SlotFilament,
} from './filament.ts';
import { nozzleOf } from './nozzle.ts';
import { failureOf, parseSlicerResult, type SlicerResult, type SlicingFailure } from './outcome.ts';
import {
  findProcess,
  findProfile,
  machineNames,
  machinePreset,
  processProfiles,
  readPresetLibrary,
  type PresetFile,
} from './presets.ts';
import { buildPreview, PreviewAbortedError, type PreviewBuilder } from './preview.ts';
import { stlKindOfFile } from './stl.ts';
import { createSlicingStore, type SlicingRecord, type StoredResult, type StoredWarning } from './store.ts';
import {
  clearOutput,
  createWorkFolder,
  FILAMENT_FILE,
  findSlicedFile,
  JOB_FILE,
  MODEL_FILE,
  openSlicedFile,
  ORCA_BED_TYPES,
  readOutputText,
  readRunNotes,
  removeWorkFolder,
  RESULT_FILE,
  workFolderIds,
  writeInput,
  type SlicerJob,
  type WorkFolder,
} from './workdir.ts';

/** The ended slicings that keep their row and their preview; older ones go. */
export const SLICINGS_KEPT = 20;
/** So long the line of the app holds back for an admin whose start one of its slicings refused, once that one ended. */
export const ADMIN_FIRST_MS = 2 * 60_000;
/** At most this many slicings in a list. */
const LIST_LIMIT = 50;
/** The folder of the previews, below the data folder. */
export const PREVIEW_DIR = 'previews';
/** At most one change of the fetched bytes per this time is stored and told. */
const PROGRESS_INTERVAL_MS = 1000;
/** The statistics of a plate are a few hundred kilobytes for a large print. */
const MAX_STATISTICS_BYTES = 16 * 1024 * 1024;
/** OrcaSlicer's `result.json` is a few hundred bytes; a larger one is none the bridge reads. */
const MAX_RESULT_BYTES = 1024 * 1024;

/** Off the event loop: a preview is a megabyte or two. */
const gzipAsync = promisify(gzip);

export interface SlicingService {
  /** The process profiles for the nozzle in the printer, that nozzle, and what a slicing takes. */
  profiles(): Promise<SlicingProfileList>;
  /**
   * Begins a slicing and answers at once with its row (`fetching`); the rest happens in the background. Refused with
   * an `AppError` while another one runs (409), while the nozzle in the printer is not known (409,
   * `slicing.nozzle_unknown`), without a printer preset for it (503), for a profile that is not there (400) or is
   * for another nozzle (409, `slicing.profile_wrong_nozzle`), a plate type that is not set, or a slot without a
   * known filament (409).
   */
  start(input: StartSlicingBody): Promise<SlicingRecord>;
  /**
   * Begins a slicing as `start` does, for any origin: the admin's slicing view names a slot, a slicing a person
   * started through the app (docs/SLICING_CHANNEL.md of the main repository) a spool or a material, and only the
   * server's presets. A refusal carries its code (`refusalCodeOf`).
   */
  begin(input: BeginSlicing): Promise<SlicingRecord>;
  /** Whether a slicing runs or is being started: a new one would be refused. */
  busy(): boolean;
  /**
   * Whether the line of the app has to hold back: an admin wanted to slice while a slicing through the app ran and
   * was refused. Until they start again, at most `ADMIN_FIRST_MS` after that one ended.
   */
  adminFirst(): boolean;
  /** What the catalog follows, read from memory: another text means the nozzle or the plate type changed. */
  catalogKey(): string;
  /** What a person may choose for a slicing through the app now: the server's presets for the nozzle in the printer. */
  catalog(): Promise<SlicingCatalog>;
  /** A slicing through the app, by the app's id. */
  findByAppId(appSlicingId: string): SlicingRecord | null;
  /**
   * Deletes the job a slicing through the app became, while it still waits on hold for its request; otherwise it
   * stays. `true` when it was deleted.
   */
  discardResult(appSlicingId: string): boolean;
  /** Notes that the end of a slicing went into the outbox. */
  markReported(id: string): void;
  /** Ended slicings through the app whose end is not in the outbox yet. */
  unreported(): SlicingRecord[];
  /** Throws `notFound`. */
  get(id: string): SlicingRecord;
  /** The newest first, with the id of the one under way. */
  list(options?: { requestId?: number }): { slicings: SlicingRecord[]; activeId: string | null };
  /** The slicing under way, if there is one. */
  active(): SlicingRecord | null;
  /** Cancels a slicing that fetches or slices. Refused (409) for one that is importing or has ended. */
  cancel(id: string): Promise<SlicingRecord>;
  /**
   * Nobody wants the result of a slicing that imports: when its job is not there yet it never comes – the slicing
   * ends `cancelled`, and the job it was to replace stays. One whose job is there ends as it would, without a preview.
   */
  dropImport(id: string): void;
  /** The preview of a finished slicing: its BLP file, gzipped. Throws `notFound` without one. */
  preview(id: string): Promise<Buffer>;
  /** Whether a job a slicing became is still in the queue. */
  jobExists(id: number): boolean;
  /** Every change of a slicing, with its row afterwards. */
  subscribe(listener: (slicing: SlicingRecord) => void): () => void;
  /**
   * What a start of the bridge owes: a slicing a restart cut off has failed (`interrupted`), what may still run for
   * it is stopped, and every work folder left behind is removed. `start` waits for it.
   */
  recover(): Promise<void>;
  /** Stops the slicing under way (it fails as `interrupted`) and resolves when nothing runs any more. */
  close(): Promise<void>;
}

export type SlicingServiceOptions = {
  db: Database;
  log: Logger;
  slicer: SlicerConfig;
  runner: SlicerRunner;
  /** The app's model files; `null`: the bridge has no access to the app, so nothing can be fetched. */
  models: AppModels | null;
  queue: QueueService;
  files: JobFileStore;
  /** The data folder: the previews lie in `previews/` below it. */
  dataDir: string;
  /** The release pre-flight as every intake runs it (`releasePreflightCheck`). */
  check: PreflightCheck;
  /** The slots with what the printer reports and the spools assigned; `null`: the bridge knows no slots. */
  slots: () => SlotList | null;
  /**
   * The nozzle to slice for: the one the printer reports, else the one it reported last (`NozzleMemory.current`).
   * Read at every list and every start.
   */
  nozzle: () => SlicingNozzleState;
  /** Brings the spools' copy up to the app's state before a slot is read (`SpoolService.fresh`). */
  freshSpools?: () => Promise<unknown>;
  /** A spool of the app's copy (`SpoolService.find`), for a slicing through the app; read after `freshSpools`. */
  spool: (id: number) => Spool | null;
  /** Builds the preview from a plate's G-code; `buildPreview` unless given. */
  preview?: PreviewBuilder;
  now?: () => Date;
  newId?: () => string;
};

/** Where the filament of a slicing comes from. */
export type SlicingFilamentSource =
  | { kind: 'slot'; target: FilamentTarget }
  | { kind: 'spool'; spoolId: number }
  | { kind: 'material'; material: string; colorHex: string | null };

/** A slicing to begin, whoever asks for it. */
export type BeginSlicing = {
  requestId: number;
  fileId: number;
  profileId: string;
  filament: SlicingFilamentSource;
  rotate?: { x: number; y: number; z: number };
  orient: boolean;
  replacesJobId?: number | null;
  origin: SlicingOrigin;
  /** The app's id of a slicing through the app. */
  appSlicingId?: string | null;
  requestedBy?: number | null;
  /** An admin asks for it, though through the app. */
  byAdmin?: boolean;
};

/** What the app offers a person to slice with (`slicing.catalog` of docs/SLICING_CHANNEL.md). */
export type SlicingCatalog = {
  available: boolean;
  reason: 'nozzle_unknown' | 'no_machine_preset' | 'plate_unknown' | null;
  nozzle: { diameter_mm: number; flow: string } | null;
  plate_type: string | null;
  max_model_bytes: number;
  mock: boolean;
  profiles: {
    id: string;
    name: string;
    layer_height_mm: number | null;
    variant: string | null;
    tree_supports: boolean | null;
    supports: boolean;
  }[];
};

/** Why a start was refused, for a slicing through the app, whose refusal is no HTTP answer. */
export type RefusalCode =
  | 'busy'
  | 'already_released'
  | 'sliced_by_admin'
  | 'spool_unknown'
  | 'profile_unknown'
  | 'profile_wrong_nozzle'
  | 'nozzle_unknown'
  | 'no_machine_preset'
  | 'plate_unknown'
  | 'other';

const refusalCodes = new WeakMap<object, RefusalCode>();

function tagged<E extends Error>(error: E, code: RefusalCode): E {
  refusalCodes.set(error, code);
  return error;
}

/** The code of a refused start; `other` for any other refusal, `null` for no refusal at all. */
export function refusalCodeOf(error: unknown): RefusalCode | null {
  if (typeof error !== 'object' || error === null) return null;
  return refusalCodes.get(error) ?? (error instanceof AppError ? 'other' : null);
}

/** The server's own presets: a person slicing through the app never gets the owner's desktop presets. */
const SERVER_PROFILE = 'server:';

/** A slicing that cannot go on: becomes its `error`. */
class Failed extends Error {
  readonly failure: SlicingFailure;

  constructor(failure: SlicingFailure | SlicingFailure['code'], detail: string | null = null) {
    super(typeof failure === 'string' ? failure : failure.code);
    this.name = 'Failed';
    this.failure = typeof failure === 'string' ? { code: failure, detail, exitCode: null } : failure;
  }
}

/** Its result was discarded before it became a job: it ends `cancelled`, and nothing of the queue was touched. */
class Unwanted extends Error {
  constructor() {
    super('unwanted');
    this.name = 'Unwanted';
  }
}

/**
 * A refusal a client acts on by its reason: a 409 that names the code as `details[0].path` (`slicing.<code>`), as
 * the plug's and the slots' refusals do.
 */
function refusal(code: SlicingRefusalCode, text: Msg): AppError {
  return new AppError('conflict', 409, text, [{ path: `slicing.${code}`, message: text }]);
}

/** A nozzle diameter as a text says it: `0.4`. */
const millimetres = (diameter: number) => String(Number(diameter.toFixed(2)));

/** Why a slicing under way is stopped from outside. */
type StopReason = 'cancel' | 'closing';

/** How a slicing under way is stopped from outside; `unwanted`: its result is not to become a job any more. */
type Stop = { abort: AbortController; unwanted: boolean };

const sameTarget = (slot: Slot, target: FilamentTarget) =>
  target.kind === 'external'
    ? slot.ams_id === EXTERNAL_AMS_ID && slot.tray_id === EXTERNAL_TRAY_ID
    : slot.ams_id === target.unit && slot.tray_id === target.slot;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const amount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** The sum of the values that are there; `null` when none is. */
const sum = (values: (number | null)[]) =>
  values.some((value) => value !== null)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
    : null;

export type PlateStatistics = {
  seconds: number | null;
  grams: number | null;
  supportGrams: number | null;
  meters: number | null;
  layers: number | null;
};

/**
 * What the bridge reads of OrcaSlicer's statistics of a plate (`plate_N.statistics.json`, version 1): the whole
 * time in s, the grams, the layers, and per filament its length in mm and the supports' grams. Anything it cannot
 * read is `null`.
 */
export function parseStatistics(text: string): PlateStatistics {
  const none = { seconds: null, grams: null, supportGrams: null, meters: null, layers: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return none;
  }
  const summary = isRecord(parsed) && isRecord(parsed.summary) ? parsed.summary : null;
  if (!summary) return none;
  const filaments = Array.isArray(summary.filaments) ? summary.filaments.filter(isRecord) : [];
  const support = sum(
    filaments.map((entry) => (isRecord(entry.support) ? amount(entry.support.weight) : null)),
  );
  const length = sum(filaments.map((entry) => amount(entry.length)));
  const layers = amount(summary.layer_count);
  return {
    seconds: amount(summary.time),
    grams: amount(summary.weight),
    supportGrams: support === null ? null : Math.round(support * 100) / 100,
    meters: length === null ? null : Math.round(length / 10) / 100,
    layers: layers === null ? null : Math.round(layers),
  };
}

/** The name of the job's file: the model's, with the ending of a sliced file. */
function slicedName(model: string | null): string {
  const base = (model ?? '').replace(/\.stl$/i, '').trim();
  return `${base === '' ? 'model' : base}.gcode.3mf`;
}

export function createSlicingService(options: SlicingServiceOptions): SlicingService {
  const { db, log, slicer, runner, models, queue, files, dataDir, check } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? randomUUID;
  const preview: PreviewBuilder = options.preview ?? ((gcode, build) => buildPreview(gcode, build));
  const store = createSlicingStore(db);
  const listeners = new Set<(slicing: SlicingRecord) => void>();
  const dirs = { baseDir: slicer.baseDir, profilesDir: slicer.profilesDir };
  const previewFile = (relative: string) => join(dataDir, relative);

  /** The slicing that runs in this process: its row is the truth, this is how to stop it and wait for it. */
  let current: { id: string; stop: Stop; done: Promise<void> } | null = null;
  /** Every run that has not finished tidying up: a slicing has ended before its folder is gone. */
  const unfinished = new Set<Promise<void>>();
  /** Between the checks of `start` and the row it inserts, so that two starts cannot both pass. */
  let starting = false;
  let closing = false;
  /** An admin was refused because of a slicing through the app; `since`: when that one was seen ended. */
  let adminWaits: { since: number | null } | null = null;
  /** The origin of the slicing being started (`starting`). */
  let startingOrigin: SlicingOrigin | null = null;
  let recovered: Promise<void> | null = null;

  function emit(record: SlicingRecord) {
    for (const listener of listeners) {
      try {
        listener(record);
      } catch (err) {
        log.error('A listener of the slicings failed', { err });
      }
    }
  }

  /** Stores a change of a slicing and tells of it. */
  function save(record: SlicingRecord, change: Partial<SlicingRecord>): SlicingRecord {
    const next = { ...record, ...change };
    store.save(next);
    emit(next);
    return next;
  }

  const moved = (status: SlicingStatus): Partial<SlicingRecord> => {
    const at = isoNow(now());
    return { status, statusSince: at, endedAt: isActiveSlicing(status) ? null : at };
  };

  function jobExists(id: number): boolean {
    try {
      queue.job(id);
      return true;
    } catch {
      return false;
    }
  }

  /** A job of the queue that has not ended, or `null`. */
  function openJob(id: number): JobRecord | null {
    try {
      const job = queue.job(id);
      return isFinal(job.status) ? null : job;
    } catch {
      return null;
    }
  }

  /**
   * The jobs of this request and model file that have not ended, whoever sliced them: by what the jobs themselves
   * say, not by what the app believes. One queued again after its print is still one of them; one linked to another
   * request meanwhile is not.
   */
  const openJobsOf = (requestId: number, fileId: number): JobRecord[] =>
    queue.openJobs().filter((job) => job.requestId === requestId && job.sliced?.fileId === fileId);

  const alreadyReleased = () =>
    tagged(
      conflict((m) => m.slicing.failures.already_released),
      'already_released',
    );

  /**
   * The jobs a slicing through the app takes the place of. A person never adds a second job of a model, whatever the
   * app believes, and never takes one away that is an admin's: a job from an admin's slicing refuses it, however far
   * that job is, and so does one of a person that was released or prints.
   */
  function replaceableByApp(requestId: number, fileId: number, byAdmin: boolean): JobRecord[] {
    const open = openJobsOf(requestId, fileId);
    if (!byAdmin && open.some((job) => job.sliced?.by === 'admin')) {
      throw tagged(
        conflict((m) => m.slicing.failures.sliced_by_admin),
        'sliced_by_admin',
      );
    }
    if (open.some((job) => job.status !== 'QUEUED' || !job.onHold)) throw alreadyReleased();
    return open;
  }

  /** Whether slicing this model again may replace a job: one an earlier slicing of the very model became. */
  function becameJob(jobId: number, requestId: number, fileId: number): boolean {
    if (store.becameJob(jobId, requestId, fileId)) return true;
    const job = openJob(jobId);
    return job?.requestId === requestId && job.sliced?.fileId === fileId;
  }

  /** Removes the rows and previews of the ended slicings beyond the newest few. */
  async function prune(): Promise<void> {
    for (const old of store.endedBeyond(SLICINGS_KEPT)) {
      if (old.origin === 'app' && old.reportedAt === null) continue;
      if (old.previewPath) await rm(previewFile(old.previewPath), { force: true }).catch(() => undefined);
      // The row stays while its job waits or prints: only by it does a discard of the slicing find that job.
      const kept = old.jobId ?? old.importedJobId;
      if (kept !== null && openJob(kept)) {
        if (old.previewPath) store.save({ ...old, previewPath: null });
        continue;
      }
      store.remove(old.id);
    }
  }

  /** Removes a work folder; one that cannot be removed is said once and tried again at the next start. */
  async function discard(id: string): Promise<void> {
    if (!(await removeWorkFolder(slicer.workDir, id))) {
      log.warn('The work folder of a slicing could not be removed', { slicing: id });
    }
  }

  /**
   * OrcaSlicer's word on a run. It knows the model by the name the bridge gave its copy (`model.stl`); a person
   * knows it by the name of the file they uploaded, so that name stands in what OrcaSlicer says.
   */
  async function readResult(folder: WorkFolder, filename: string | null): Promise<SlicerResult | null> {
    const text = await readOutputText(folder, RESULT_FILE, MAX_RESULT_BYTES);
    const result = text === null ? null : parseSlicerResult(text);
    if (!result || !filename || filename === MODEL_FILE) return result;
    const named = (said: string) => said.replaceAll(MODEL_FILE, filename);
    return {
      ...result,
      errorText: result.errorText === null ? null : named(result.errorText),
      warnings: result.warnings.map(named),
    };
  }

  /** What the app said of a request that did not go through, as the failure of a slicing. */
  function appFailure(error: AppRequestError): Failed {
    // No such request or file, or an app from before the endpoints: the app has no model for the bridge.
    if (error.failure === 'not_found') return new Failed('model_not_found');
    return new Failed('app_unreachable', error.appError?.message ?? null);
  }

  /** The figures of a result: the job's own first (they are what the queue shows), the statistics for the rest. */
  async function figuresOf(job: JobRecord): Promise<StoredResult> {
    const statistics = await readThreeMfText(
      files.resolvePath(job.filePath),
      `Metadata/plate_${job.plate}.statistics.json`,
      MAX_STATISTICS_BYTES,
    )
      .then((text) => (text === null ? null : parseStatistics(text)))
      .catch(() => null);
    return {
      print_time_seconds:
        job.estimatedTimeSeconds ?? (statistics?.seconds == null ? null : Math.round(statistics.seconds)),
      filament_grams: job.weightGrams ?? statistics?.grams ?? null,
      support_grams: statistics?.supportGrams ?? null,
      filament_meters: sum(job.filaments.map((entry) => entry.used_meters)) ?? statistics?.meters ?? null,
      layer_count: statistics?.layers ?? null,
    };
  }

  type Plan = {
    machine: PresetFile;
    machines: string[];
    process: PresetFile;
    filament: SlotFilament;
    ids: FilamentIds;
    /** The filament presets to slice with, the first choice first: the next when OrcaSlicer cannot load one. */
    candidates: FilamentChoice[];
    /** The preset the slot asked for; said when the generic one is used in its place. `null`: it asked for none. */
    wanted: string | null;
    /** Candidates whose nozzle cannot be told: a slicing with one says so. */
    unverified: string[];
    /** The spool's own preset, left out for it is for another nozzle: said. */
    skipped: string | null;
  };

  /** Runs the slicer once and says how it ended; a stop from outside throws. */
  async function slice(
    record: SlicingRecord,
    folder: WorkFolder,
    signal: AbortSignal,
  ): Promise<{ failure: SlicingFailure | null; result: SlicerResult | null }> {
    const exit = await runner.run(record.id, { signal });
    if (signal.aborted) throw new Failed('interrupted');
    const result = await readResult(folder, record.filename);
    const notes = await readRunNotes(folder);
    const failure = failureOf(exit, result, notes.ended);
    // Where OrcaSlicer said nothing, the server's wrapper may have: why it refused the job.
    if (failure && failure.detail === null) failure.detail = notes.wrapper;
    return { failure, result };
  }

  /** The whole of a slicing after its row exists; never rejects. */
  async function run(first: SlicingRecord, plan: Plan, stop: Stop): Promise<void> {
    const { signal } = stop.abort;
    let record = first;
    const stopped = () => {
      if (signal.aborted) throw new Failed('interrupted');
    };
    try {
      // --- fetching -------------------------------------------------------------------------------------------
      if (!models) throw new Failed('app_unreachable');
      const listed = await models.listRequestFiles(record.requestId, { signal });
      const file = listed.find((entry) => entry.id === record.fileId);
      if (!file) throw new Failed('model_not_found');
      record = save(record, { filename: file.filename, totalBytes: file.size, fetchedBytes: 0 });
      const extension = file.filename.split('.').pop()?.toLowerCase() ?? '';
      if (!(SLICING_MODEL_FORMATS as readonly string[]).includes(extension))
        throw new Failed('model_not_stl');
      if (file.size > SLICING_MAX_MODEL_BYTES) throw new Failed('model_too_large');

      const folder = await createWorkFolder(slicer.workDir, record.id);
      const model = join(folder.in, MODEL_FILE);
      let told = 0;
      const { bytes } = await models.downloadRequestFile(record.requestId, record.fileId, model, {
        maxBytes: SLICING_MAX_MODEL_BYTES,
        signal,
        onProgress: (fetched) => {
          const at = now().getTime();
          if (at - told < PROGRESS_INTERVAL_MS) return;
          told = at;
          record = save(record, { fetchedBytes: fetched });
        },
      });
      stopped();
      record = save(record, { fetchedBytes: bytes, totalBytes: bytes });
      if ((await stlKindOfFile(model)) === null) throw new Failed('model_invalid');

      // --- what to slice with -----------------------------------------------------------------------------------
      const version = typeof plan.machine.values.version === 'string' ? plan.machine.values.version : null;
      const writeFilament = (inherits: string) => {
        // A slot that names no filament ID takes the one of the preset, so that the file's filament has one.
        const filamentId = plan.filament.filamentId ?? filamentIdOfPreset(inherits, plan.ids);
        const filament = { ...plan.filament, filamentId };
        return writeInput(
          folder,
          FILAMENT_FILE,
          spoolPreset({ inherits, filament, machines: plan.machines, version }),
        );
      };
      const job: SlicerJob = {
        model: MODEL_FILE,
        machine: plan.machine.file,
        process: plan.process.file,
        filament: FILAMENT_FILE,
        rotate: record.params.rotate,
        orient: record.params.orient,
        bed_type: ORCA_BED_TYPES[record.params.plateType],
        thumbnails: true,
        ...(plan.filament.colorHex ? { filament_colour: plan.filament.colorHex } : {}),
      };
      await writeInput(folder, JOB_FILE, job);

      // --- slicing ----------------------------------------------------------------------------------------------
      // With the first filament preset of the plan; with the next one while OrcaSlicer cannot load a preset (a name
      // it does not have ends its run with -5 in under a second). The plan is short – a preset per rule where the
      // bridge knows OrcaSlicer's presets, two names per rule where it does not – and ends at a generic one.
      const warnings: StoredWarning[] = [];
      let failure: SlicingFailure | null = null;
      let result: SlicerResult | null = null;
      let used: FilamentChoice | null = null;
      for (const [index, candidate] of plan.candidates.entries()) {
        await writeFilament(candidate.preset);
        if (index > 0) await clearOutput(folder);
        // A cancel may have come while the folder was made ready: the slicer is not started for nothing.
        stopped();
        if (index === 0) record = save(record, moved('slicing'));
        const run = await slice(record, folder, signal);
        if (run.failure === null) {
          failure = null;
          result = run.result;
          used = candidate;
          break;
        }
        // What the first run said stands when no other preset can be loaded either: it is no better known. A run
        // that failed for another reason got as far as slicing, and says why itself.
        failure ??= run.failure;
        if (run.failure.code !== 'preset_invalid') {
          failure = run.failure;
          break;
        }
        if (index + 1 < plan.candidates.length) {
          log.info('OrcaSlicer could not load a preset; slicing again with the next filament preset', {
            slicing: record.id,
            exit_code: run.failure.exitCode,
            filament_preset: candidate.preset,
            next: plan.candidates[index + 1]?.preset,
          });
        }
      }
      if (used !== null && used !== plan.candidates[0]) {
        const filament = record.params.filament;
        record = save(record, {
          params: { ...record.params, filament: filament ? { ...filament, ...used } : null },
        });
      }
      // Told when a generic preset stands in for the one the slot asked for – whether OrcaSlicer has none for this
      // nozzle or could not load it –, when the spool's own preset was left out for being another nozzle's, and
      // whenever the preset used may be another nozzle's.
      if (
        used !== null &&
        plan.wanted !== null &&
        (used.preset_source === 'material' || (plan.skipped !== null && used.preset_source !== 'spool'))
      ) {
        warnings.push({ code: 'filament_preset_fallback', detail: `${plan.wanted} → ${used.preset}` });
      }
      if (used !== null && plan.unverified.includes(used.preset)) {
        warnings.push({ code: 'filament_preset_unverified', detail: used.preset });
      }
      if (failure) throw new Failed(failure);
      for (const text of result?.warnings ?? []) warnings.push({ code: 'slicer_warning', detail: text });

      // --- importing: from here on there is a job, and no way back ----------------------------------------------
      const sliced = await findSlicedFile(folder);
      // Never through a link, and a plain file only: OrcaSlicer wrote it.
      const source = sliced === null ? null : await openSlicedFile(sliced).catch(() => null);
      if (!source) throw new Failed('result_invalid');
      if (signal.aborted) {
        source.destroy();
        throw new Failed('interrupted');
      }
      record = save(record, { ...moved('importing'), warnings });
      let queued: JobRecord;
      let outcomes: Replacement[] = [];
      try {
        const saved = await files.saveNodeUpload(source, slicedName(record.filename));
        const replacesJobId = record.params.replacesJobId ?? null;
        queued = await queueSavedThreeMf({
          queue,
          files,
          saved,
          requestId: record.requestId,
          // An earlier result this one replaces goes in the transaction that adds the new job, and only while it
          // still waits on hold for the same request. For a slicing through the app the bridge looks for itself
          // once more (`replaceableByApp`), in the same breath as the transaction.
          add: (job) => {
            // Discarded while the file was read and saved: no job, and the earlier result stays.
            if (stop.unwanted) throw new Unwanted();
            const app = record.origin === 'app';
            const byAdmin = !app || record.params.byAdmin === true;
            const replaces = app
              ? replaceableByApp(record.requestId, record.fileId, byAdmin).map((open) => open.id)
              : replacesJobId === null
                ? []
                : [replacesJobId];
            const imported = (id: number, replacements: readonly Replacement[]): SlicingRecord => {
              const replacedJobIds = replacements.flatMap((one) => (one.replaced ? [one.job.id] : []));
              return {
                ...record,
                importedJobId: id,
                params:
                  replacedJobIds.length > 0 ? { ...record.params, replacedJobIds } : { ...record.params },
              };
            };
            const added = queue.addReplacing(
              { ...job, sliced: { fileId: record.fileId, by: byAdmin ? 'admin' : 'app' } },
              replaces,
              {
                onKept: () => {
                  if (app) throw alreadyReleased();
                },
                // Together with the job: a power cut from here on leaves no job without its slicing (`recover`),
                // and no job replaced that the app never hears of.
                onAdded: ({ id }, replacements) => store.save(imported(id, replacements)),
              },
            );
            outcomes = added.replacements;
            record = imported(added.job.id, outcomes);
            return added.job;
          },
        });
      } catch (error) {
        const refused = refusalCodeOf(error);
        if (refused === 'already_released' || refused === 'sliced_by_admin') throw new Failed(refused);
        // A file the bridge's own parser refuses, or one over the upload limit: the result is no job.
        if (error instanceof AppError) throw new Failed('result_invalid', error.message);
        throw error;
      }
      for (const outcome of outcomes) {
        if (outcome.replaced) {
          try {
            removeJobFiles(queue, files, outcome.job);
          } catch (err) {
            // The old job is deleted and the new one queued: a file that cannot be removed now (in use, no
            // permission) is a leftover on the disk, not a failed slicing.
            log.warn('The files of a replaced job could not be removed', {
              slicing: record.id,
              replaced_job_id: outcome.job.id,
              err,
            });
          }
          log.info('A sliced job replaced the earlier result', {
            slicing: record.id,
            job_id: queued.id,
            replaced_job_id: outcome.job.id,
          });
        } else if (outcome.reason !== 'gone') {
          // Released, started or ended meanwhile, or of another request: it stays, and the person is told.
          warnings.push({ code: 'replaced_job_kept', detail: outcome.reason });
          log.info('The earlier result of a slicing was kept', {
            slicing: record.id,
            job_id: queued.id,
            kept_job_id: record.params.replacesJobId,
            reason: outcome.reason,
          });
        }
      }
      const filament = queued.filaments.filter(isFilamentUsed)[0] ?? queued.filaments[0];
      // A slicing through the app names no slot: the release pre-flight maps one by material and colour.
      const target = record.params.target;
      if (filament && target) {
        try {
          const overrides = [{ filament_id: filament.id, target }];
          queued = queue.edit(queued.id, { filamentOverrides: overrides }, check);
        } catch (err) {
          // The job exists: it keeps its pre-flight pending, and a person or the re-check runs it.
          log.warn('The filament of a sliced job could not be given its slot', {
            slicing: record.id,
            job_id: queued.id,
            err,
          });
        }
      } else if (!target) {
        try {
          queued = queue.checkPreflight(queued.id, check);
        } catch (err) {
          log.warn('The pre-flight of a sliced job could not run', {
            slicing: record.id,
            job_id: queued.id,
            err,
          });
        }
      }

      const path = files.resolvePath(queued.filePath);
      const figures = await figuresOf(queued);

      // The job is in the queue: a bridge that is stopping does not wait for the preview, and the slicing still
      // ends `done` with its job (a row left `importing` would fail as interrupted at the next start).
      let previewPath: string | null = null;
      try {
        if (signal.aborted) throw new PreviewAbortedError();
        const built = await withPlateGcode(path, queued.plate, (gcode) => preview(gcode, { signal }));
        if (built) {
          if (signal.aborted) throw new PreviewAbortedError();
          const relative = `${PREVIEW_DIR}/${record.id}.blp.gz`;
          await mkdir(join(dataDir, PREVIEW_DIR), { recursive: true });
          await writeFile(previewFile(relative), await gzipAsync(built.file));
          previewPath = relative;
          if (built.unknownFeatures.length > 0) {
            // Drawn as "other": a name of a newer OrcaSlicer that the preview's list of features lacks.
            log.warn('The G-code of a slicing names features the preview does not know', {
              slicing: record.id,
              features: built.unknownFeatures,
            });
          }
        }
      } catch (err) {
        if (err instanceof PreviewAbortedError || signal.aborted) {
          log.info('The preview of a slicing was left out', {
            slicing: record.id,
            reason: stop.unwanted ? 'the result was discarded' : 'the bridge is stopping',
          });
        } else {
          log.warn('The preview of a slicing could not be built', { slicing: record.id, err });
        }
      }
      if (previewPath === null) warnings.push({ code: 'no_preview', detail: null });

      record = save(record, { ...moved('done'), jobId: queued.id, result: figures, previewPath, warnings });
      log.info('Sliced a model into a job', {
        slicing: record.id,
        job_id: queued.id,
        request_id: record.requestId,
        preflight: queued.preflight,
      });
    } catch (error) {
      // Once the result is being imported nothing stops it any more: what fails then failed for its own reason.
      const reason = signal.aborted && record.status !== 'importing' ? (signal.reason as StopReason) : null;
      if (reason === 'cancel' || error instanceof Unwanted) {
        record = save(record, moved('cancelled'));
        log.info('A slicing was cancelled', { slicing: record.id });
      } else {
        const failed =
          reason !== null
            ? new Failed('interrupted')
            : error instanceof Failed
              ? error
              : error instanceof AppRequestError
                ? appFailure(error)
                : error instanceof AppDownloadTooLargeError
                  ? new Failed('model_too_large')
                  : null;
        const failure = failed?.failure ?? { code: 'internal' as const, detail: null, exitCode: null };
        if (failed) {
          log.warn('A slicing failed', {
            slicing: record.id,
            code: failure.code,
            exit_code: failure.exitCode,
            detail: failure.detail,
          });
        } else {
          log.error('A slicing failed unexpectedly', { slicing: record.id, err: error });
        }
        try {
          record = save(record, { ...moved('failed'), error: failure });
        } catch (err) {
          log.error('The failure of a slicing could not be stored', { slicing: record.id, err });
        }
      }
    } finally {
      await discard(record.id);
      await prune().catch((err: unknown) => log.error('Old slicings could not be removed', { err }));
    }
  }

  async function recover(): Promise<void> {
    const cut = store.allActive();
    let failed = 0;
    for (const record of cut) {
      const job = record.importedJobId === null ? null : openJob(record.importedJobId);
      if (job) {
        // Its job was in the queue already, only the preview was missing: a result like any other.
        save(record, {
          ...moved('done'),
          jobId: job.id,
          result: await figuresOf(job),
          warnings: [...record.warnings, { code: 'no_preview', detail: null }],
        });
        log.info('A slicing cut off by a restart had its job already', {
          slicing: record.id,
          job_id: job.id,
        });
        continue;
      }
      failed += 1;
      save(record, { ...moved('failed'), error: { code: 'interrupted', detail: null, exitCode: null } });
    }
    if (failed > 0) log.warn('Slicings cut off by a restart have failed', { slicings: failed });
    // What may still run for them is stopped before its folder goes; a folder without a row is a leftover as well.
    const left = new Set([...cut.map((record) => record.id), ...(await workFolderIds(slicer.workDir))]);
    for (const id of left) {
      await runner.stop(id);
      await discard(id);
    }
    // Previews no row names any more.
    const known = new Set(store.previewPaths());
    for (const entry of await readdir(join(dataDir, PREVIEW_DIR)).catch(() => [] as string[])) {
      if (!known.has(`${PREVIEW_DIR}/${entry}`)) {
        await rm(join(dataDir, PREVIEW_DIR, entry), { force: true }).catch(() => undefined);
      }
    }
    await prune();
  }

  async function profiles(): Promise<SlicingProfileList> {
    const nozzle = options.nozzle();
    const known = nozzleOf(nozzle);
    const library = known ? await readPresetLibrary(dirs) : null;
    const machine = library && known ? machinePreset(library, known) : null;
    return {
      profiles: library && machine ? processProfiles(library, machine) : [],
      nozzle,
      machine: machine?.name ?? null,
      max_model_bytes: SLICING_MAX_MODEL_BYTES,
      formats: [...SLICING_MODEL_FORMATS],
      mock: slicer.kind === 'mock',
    };
  }

  async function begin(input: BeginSlicing): Promise<SlicingRecord> {
    const app = input.origin === 'app';
    // An admin refused because of a slicing through the app is promised to go before the line, and `adminFirst`
    // keeps it; behind another admin's slicing there is nothing to promise.
    const busyWith = (origin: SlicingOrigin | undefined) => {
      const ahead = !app && origin === 'app';
      if (ahead) adminWaits = { since: null };
      return tagged(
        conflict((m) => (ahead ? m.slicing.busyAhead : m.slicing.busy)),
        'busy',
      );
    };
    if (closing)
      throw tagged(
        unavailable((m) => m.slicing.stopping),
        'busy',
      );
    if (starting || store.active()) throw busyWith(startingOrigin ?? store.active()?.origin);
    starting = true;
    startingOrigin = input.origin;
    try {
      await recovered;
      // The nozzle in the printer decides the printer preset, the profiles and the filament preset. One that is
      // not known – never reported, or of a kind the bridge cannot read – is no nozzle to slice for.
      const nozzleState = options.nozzle();
      const nozzle = nozzleOf(nozzleState);
      if (!nozzle) {
        // Two reasons, one code: no nozzle was ever reported, or one of a kind the bridge cannot read.
        const diameter = nozzleState.diameter_mm;
        throw tagged(
          refusal(
            'nozzle_unknown',
            diameter === null
              ? (m) => m.slicing.nozzleUnknown
              : (m) => m.slicing.nozzleKindUnknown(millimetres(diameter)),
          ),
          'nozzle_unknown',
        );
      }
      const library = await readPresetLibrary(dirs);
      const machine = machinePreset(library, nozzle);
      if (!machine) {
        const highFlow = nozzle.flow === 'high_flow';
        throw tagged(
          unavailable((m) => m.slicing.noMachinePreset(millimetres(nozzle.diameter), highFlow)),
          'no_machine_preset',
        );
      }
      // Through the app only the server's presets: the owner's desktop presets stay his.
      if (!findProcess(library, input.profileId) || (app && !input.profileId.startsWith(SERVER_PROFILE))) {
        throw tagged(
          validationError(
            (m) => m.slicing.unknownProfile,
            [{ path: 'profile_id', message: (m) => m.slicing.unknownProfile }],
          ),
          'profile_unknown',
        );
      }
      // There, but for another nozzle (or for no nozzle of this printer): the list was read before a nozzle
      // change, or the id was typed.
      const process = findProfile(library, machine, input.profileId);
      if (!process) {
        throw tagged(
          refusal('profile_wrong_nozzle', (m) => m.slicing.profileWrongNozzle(millimetres(nozzle.diameter))),
          'profile_wrong_nozzle',
        );
      }
      const plateType = queue.plate().type;
      if (!plateType)
        throw tagged(
          conflict((m) => m.slicing.plateTypeUnknown),
          'plate_unknown',
        );
      await options.freshSpools?.();
      let filament: SlotFilament | 'empty' | 'material_unknown';
      const source = input.filament;
      if (source.kind === 'slot') {
        const slot = options.slots()?.slots.find((entry) => sameTarget(entry, source.target));
        if (!slot) throw conflict((m) => m.slicing.slotUnknown);
        filament = slotFilament(slot);
        if (filament === 'empty') throw conflict((m) => m.slicing.slotEmpty);
        if (filament === 'material_unknown') throw conflict((m) => m.slicing.slotMaterialUnknown);
      } else if (source.kind === 'spool') {
        const spool = options.spool(source.spoolId);
        filament = spool ? spoolFilament(spool) : 'material_unknown';
        if (filament === 'material_unknown')
          throw tagged(
            notFound((m) => m.slicing.notFound),
            'spool_unknown',
          );
      } else {
        filament = materialFilament(source.material, source.colorHex);
        if (filament === 'material_unknown')
          throw tagged(
            notFound((m) => m.slicing.notFound),
            'spool_unknown',
          );
      }
      let replacesJobId: number | null;
      if (app) {
        // Looked at again when the job is added.
        const open = replaceableByApp(input.requestId, input.fileId, input.byAdmin === true);
        replacesJobId = open.at(-1)?.id ?? null;
      } else {
        // Only the job an earlier slicing of this very model became may be replaced – never a file somebody
        // uploaded for the request, whatever id comes. A job that is not there is nothing to replace either, and an
        // id of no job must not come to name a later one: all of these are stored as none.
        replacesJobId =
          input.replacesJobId != null &&
          jobExists(input.replacesJobId) &&
          becameJob(input.replacesJobId, input.requestId, input.fileId)
            ? input.replacesJobId
            : null;
      }
      const ids = await readFilamentIds(slicer.filamentIdsFile);
      const known = await readFilamentPresets(slicer.systemPresetsFile);
      if (known.size === 0 && slicer.kind !== 'mock') {
        // Still sliced, by the names alone: said every time, because a preset for another nozzle may be taken.
        log.warn("OrcaSlicer's filament presets could not be read from its bundle", {
          file: slicer.systemPresetsFile,
        });
      }
      const filaments = planFilamentPresets({ filament, ids, library, nozzle, known });
      // Never empty: the plan ends at a generic preset.
      const choice = filaments.candidates[0] as FilamentChoice;
      // The checks above waited for files and the app: another start or the stop may have come meanwhile.
      if (closing)
        throw tagged(
          unavailable((m) => m.slicing.stopping),
          'busy',
        );
      const active = store.active();
      if (active) throw busyWith(active.origin);

      const at = isoNow(now());
      const record: SlicingRecord = {
        id: newId(),
        requestId: input.requestId,
        fileId: input.fileId,
        filename: null,
        status: 'fetching',
        statusSince: at,
        createdAt: at,
        endedAt: null,
        params: {
          profile: { id: input.profileId, name: process.name },
          nozzle: { diameter_mm: nozzle.diameter, flow: nozzle.flow },
          target: source.kind === 'slot' ? source.target : null,
          spoolId: filament.spoolId,
          filament: {
            ...choice,
            filament_id: filament.filamentId,
            material: filament.material,
            color_hex: filament.colorHex,
          },
          // OrcaSlicer's own orientation takes the place of a turn.
          rotate: input.orient ? { x: 0, y: 0, z: 0 } : { x: 0, y: 0, z: 0, ...input.rotate },
          orient: input.orient,
          plateType,
          replacesJobId,
          ...(input.byAdmin ? { byAdmin: true } : {}),
        },
        fetchedBytes: null,
        totalBytes: null,
        error: null,
        warnings: [],
        result: null,
        jobId: null,
        importedJobId: null,
        previewPath: null,
        origin: input.origin,
        appSlicingId: input.appSlicingId ?? null,
        requestedBy: input.requestedBy ?? null,
        reportedAt: null,
      };
      store.insert(record);
      emit(record);
      log.info('Slicing a model', {
        slicing: record.id,
        origin: record.origin,
        request_id: record.requestId,
        file_id: record.fileId,
        profile: process.name,
        nozzle: nozzle.diameter,
        nozzle_flow: nozzle.flow,
        machine_preset: machine.name,
        filament_preset: choice.preset,
        preset_source: choice.preset_source,
        filament_presets_known: known.size,
      });
      const stop: Stop = { abort: new AbortController(), unwanted: false };
      const plan: Plan = {
        machine,
        machines: machineNames(library, machine),
        process,
        filament,
        ids,
        candidates: filaments.candidates,
        wanted: filaments.wanted,
        unverified: filaments.unverified,
        skipped: filaments.skipped,
      };
      const done = run(record, plan, stop).finally(() => {
        if (current?.id === record.id) current = null;
        unfinished.delete(done);
      });
      unfinished.add(done);
      current = { id: record.id, stop, done };
      // A slicing without access to the app has failed by now.
      return store.find(record.id) ?? record;
    } finally {
      starting = false;
      startingOrigin = null;
    }
  }

  /** An admin's start. One that a slicing through the app refused goes before the next of the app's line. */
  async function start(input: BeginSlicing): Promise<SlicingRecord> {
    try {
      const record = await begin(input);
      adminWaits = null;
      return record;
    } catch (error) {
      if (refusalCodeOf(error) !== 'busy') adminWaits = null;
      throw error;
    }
  }

  return {
    jobExists,

    profiles,

    start(input) {
      return start({
        requestId: input.request_id,
        fileId: input.file_id,
        profileId: input.profile_id,
        filament: { kind: 'slot', target: input.target },
        rotate: input.rotate,
        orient: input.orient,
        replacesJobId: input.replaces_job_id ?? null,
        origin: 'admin',
      });
    },

    begin,

    busy: () => starting || store.active() !== null,

    adminFirst() {
      if (!adminWaits) return false;
      const at = now().getTime();
      if (starting || store.active()) return true;
      adminWaits.since ??= at;
      if (at - adminWaits.since < ADMIN_FIRST_MS) return true;
      adminWaits = null;
      return false;
    },

    catalogKey: () => JSON.stringify([options.nozzle(), queue.plate().type]),

    async catalog() {
      const list = await profiles();
      const nozzle = nozzleOf(list.nozzle);
      const plateType = queue.plate().type;
      const reason: SlicingCatalog['reason'] = !nozzle
        ? 'nozzle_unknown'
        : list.machine === null
          ? 'no_machine_preset'
          : !plateType
            ? 'plate_unknown'
            : null;
      return {
        available: reason === null,
        reason,
        nozzle: nozzle ? { diameter_mm: nozzle.diameter, flow: nozzle.flow } : null,
        plate_type: plateType ?? null,
        max_model_bytes: list.max_model_bytes,
        mock: list.mock,
        profiles:
          reason === null
            ? list.profiles
                .filter((profile) => profile.source === 'server')
                .map((profile) => ({
                  id: profile.id,
                  name: profile.name,
                  layer_height_mm: profile.layer_height_mm,
                  variant: profile.variant,
                  tree_supports: profile.tree_supports,
                  supports: profile.supports,
                }))
            : [],
      };
    },

    findByAppId: (appSlicingId) => store.findByAppId(appSlicingId),

    discardResult(appSlicingId) {
      const record = store.findByAppId(appSlicingId);
      const jobId = record?.jobId ?? record?.importedJobId ?? null;
      if (!record || jobId === null) return false;
      let job: JobRecord;
      try {
        job = queue.job(jobId);
      } catch {
        return false;
      }
      // Only a result that still waits on hold for its request: a released one is the admin's to decide.
      if (job.status !== 'QUEUED' || !job.onHold || job.requestId !== record.requestId) return false;
      try {
        queue.remove(job.id);
        removeJobFiles(queue, files, job);
      } catch (err) {
        log.warn('The job of a discarded slicing could not be deleted', {
          slicing: record.id,
          job_id: job.id,
          err,
        });
        return false;
      }
      log.info('The job of a slicing through the app was discarded', { slicing: record.id, job_id: job.id });
      return true;
    },

    markReported(id) {
      const record = store.find(id);
      if (record) store.save({ ...record, reportedAt: isoNow(now()) });
    },

    unreported: () => store.unreported(),

    get(id) {
      const record = store.find(id);
      if (!record) throw notFound((m) => m.slicing.notFound);
      return record;
    },

    list({ requestId } = {}) {
      return {
        slicings: store.list({ requestId, limit: LIST_LIMIT }),
        activeId: store.active()?.id ?? null,
      };
    },

    active: () => store.active(),

    async cancel(id) {
      const record = store.find(id);
      if (!record) throw notFound((m) => m.slicing.notFound);
      if (!isActiveSlicing(record.status)) throw conflict((m) => m.slicing.notCancellable);
      if (record.status === 'importing') throw conflict((m) => m.slicing.importing);
      const running = current?.id === id ? current : null;
      if (!running) {
        // A row without a run behind it: only a restart leaves one, and `recover` has not ended it yet.
        return save(record, moved('cancelled'));
      }
      running.stop.abort.abort('cancel' satisfies StopReason);
      await running.done;
      return store.find(id) ?? record;
    },

    dropImport(id) {
      if (current?.id !== id) return;
      current.stop.unwanted = true;
      // What is left to stop is the preview; the import itself looks at `unwanted`.
      current.stop.abort.abort('cancel' satisfies StopReason);
    },

    async preview(id) {
      const record = store.find(id);
      if (!record) throw notFound((m) => m.slicing.notFound);
      if (!record.previewPath) throw notFound((m) => m.slicing.noPreview);
      try {
        return await readFile(previewFile(record.previewPath));
      } catch {
        throw notFound((m) => m.slicing.noPreview);
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    recover() {
      recovered ??= recover().catch((err: unknown) => {
        log.error('Cleaning up after slicings of before the start failed', { err });
      });
      return recovered;
    },

    async close() {
      closing = true;
      await recovered;
      current?.stop.abort.abort('closing' satisfies StopReason);
      await Promise.all(unfinished);
    },
  };
}
