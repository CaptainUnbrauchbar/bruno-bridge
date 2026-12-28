// Slicing on the server (AP-60): one model of a request in the app – an STL, or a plate of a 3MF project
// (docs/SLICING_3MF.md of the main repository) – becomes an ordinary job of the queue. No Hono.
//
// A slicing is a row of `slicings` that moves through these states, each change told to the listeners (the live
// feed):
//
//   fetching   the bridge asks the app for the request's model files and fetches the chosen one
//   slicing    the slicer runs on the work folder
//   importing  the sliced file is stored like an upload, parsed and queued with the chosen spools, and the
//              release pre-flight runs; the figures are taken and the preview (`preview.ts`) is built
//   done       `job_id` names the job
//   failed     with a code (`SLICING_ERROR_CODES`)
//   cancelled  a person cancelled it, while `fetching` or `slicing`
//
// What must hold whatever is added here:
//   - The result goes the way of every upload: `queueSavedThreeMf` adds it on hold with its pre-flight pending
//     (and, asked to with `replaces_job_id`, deletes the earlier result's job in the same transaction while that
//     still waits on hold for the same request),
//     with the spools its filaments were chosen by, and the pre-flight finds their slots. Nothing here releases or starts a job, and
//     nothing touches the plate. A slicing ends at a job a person still has to release.
//   - A project of a stranger never reaches the slicer: the bridge reads it and writes a clean copy (`project/`), and
//     a result that does not use exactly the filaments given to its colours becomes no job.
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
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
import type { ChosenSpool, FilamentTarget } from '../../shared/preflight.ts';
import type { ParsedFilament } from '../../shared/threemf.ts';
import {
  isActiveSlicing,
  SLICING_DEFAULT_FILAMENTS,
  SLICING_MAX_COPIES,
  SLICING_MAX_MODEL_BYTES,
  SLICING_MAX_MODELS,
  SLICING_MODEL_FORMATS,
  type SlicingNozzleState,
  type SlicingOrigin,
  type SlicingProfileList,
  type SlicingFilamentChoice,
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
import {
  failureOf,
  parseSlicerResult,
  NO_ROOM,
  PATH_CONFLICT,
  type SlicerResult,
  type SlicingFailure,
} from './outcome.ts';
import {
  findProcess,
  findProfile,
  machineNames,
  machinePreset,
  processProfiles,
  readPresetLibrary,
  type PresetFile,
} from './presets.ts';
import { ProjectError, ReadingStopped } from './project/error.ts';
import { copyInProcess, filamentsOfPlate, type CopyResult } from './project/process.ts';
import { buildPreview, PreviewAbortedError, type PreviewBuilder } from './preview.ts';
import { StlError, stlKindOfFile, turnStl } from './stl.ts';
import { createSlicingStore, type SlicingRecord, type StoredResult, type StoredWarning } from './store.ts';
import {
  clearOutput,
  createWorkFolder,
  FILAMENT_FILE,
  filamentFile,
  findSlicedFile,
  JOB_FILE,
  MODEL_FILE,
  openSlicedFile,
  ORCA_BED_TYPES,
  otherModelFile,
  PROJECT_FILE,
  readOutputText,
  readRunNotes,
  removeWorkFolder,
  RESULT_FILE,
  SOURCE_FILE,
  TURNED_FILE,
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
  /** The clean copy of a project, by default in a process of its own. */
  copyProject?: typeof copyInProcess;
  newId?: () => string;
};

/** Where the filament of a slicing comes from. */
export type SlicingFilamentSource =
  | { kind: 'slot'; target: FilamentTarget }
  | { kind: 'spool'; spoolId: number }
  | { kind: 'material'; material: string; colorHex: string | null };

/**
 * How many whole sets of a plate's `each` objects are among the `names` of a result. OrcaSlicer names a copy after its
 * object (`object 3_1`), and may have found room for more copies of one object than of another.
 */
export function wholeSets(names: readonly string[], each: number): number {
  const all = Math.floor(names.length / each);
  if (each === 1) return all;
  const counts = new Map<string, number>();
  for (const name of names) {
    const object = name.replace(/_\d+$/, '');
    counts.set(object, (counts.get(object) ?? 0) + 1);
  }
  if (counts.size < each) return 0;
  return counts.size === each ? Math.min(...counts.values()) : all;
}

/**
 * Whether a result has exactly the pieces asked for of several STLs, by the names OrcaSlicer gives them: the model's
 * file, for a copy with a number (`model-2.stl_1`).
 */
export function hasPieces(names: readonly string[], asked: ReadonlyMap<string, number>): boolean {
  const left = new Map(asked);
  for (const name of names) {
    const model = left.has(name) ? name : name.replace(/_\d+$/, '');
    const count = left.get(model) ?? 0;
    if (count === 0) return false;
    left.set(model, count - 1);
  }
  return [...left.values()].every((count) => count === 0);
}

/** A filament as the API and the channel name it. */
export function sourceOf(choice: SlicingFilamentChoice): SlicingFilamentSource {
  if (choice.kind === 'slot') return choice;
  return choice.kind === 'spool'
    ? { kind: 'spool', spoolId: choice.spool_id }
    : { kind: 'material', material: choice.material, colorHex: choice.color_hex };
}

/** A slicing to begin, whoever asks for it. */
export type BeginSlicing = {
  requestId: number;
  fileId: number;
  /** The plate of a 3MF project; `null` or left out: the only one. */
  plate?: number | null;
  profileId: string;
  /** A filament per colour of a project, or one with `colour` `null`: everything in it. */
  filaments: { colour: number | null; source: SlicingFilamentSource }[];
  rotate?: { x: number; y: number; z: number };
  orient: boolean;
  /** How often the model or the plate lies on the bed. Left out: once. */
  copies?: number;
  /** Further STLs of the request on the same plate. */
  others?: readonly { file_id: number; copies: number }[];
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
  model_formats: string[];
  max_filaments: number;
  max_copies: number;
  max_models: number;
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
  | 'materials_mixed'
  | 'too_many_filaments'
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

/**
 * Whether a job was sliced from this plate of this model file. No plate on either side is any: an STL has none, nor a
 * job from before the plates, and a start that names none is of a project with one plate only.
 */
const slicedFrom = ({ sliced }: JobRecord, fileId: number, plate: number | null): boolean =>
  sliced?.fileId === fileId && (plate === null || sliced.plate === null || sliced.plate === plate);

/** The slot of the AMS a spool of the app is in. */
const slotOfSpool = (slots: readonly Slot[], spoolId: number | null): FilamentTarget | null => {
  const slot =
    spoolId === null
      ? undefined
      : slots.find((entry) => !entry.external && entry.present !== false && entry.spool?.id === spoolId);
  return slot ? { kind: 'ams', unit: slot.ams_id, slot: slot.tray_id } : null;
};

/** The number in the sliced file of the filament at `index` of a slicing; `undefined` when the plate does not use it. */
const idInFile = (inFile: readonly ParsedFilament[], index: number, project: boolean): number | undefined => {
  const used = inFile.filter(isFilamentUsed);
  return project ? used.find((entry) => entry.id === index + 1)?.id : (used[0] ?? inFile[0])?.id;
};

/** What OrcaSlicer is told for a filament without a colour, where it needs one of each. */
const NO_COLOUR = '#FFFFFF';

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
  /** Per filament, by its number in the file: all of its grams, and those purged or in the prime tower. */
  filaments: { id: number; grams: number | null; purgedGrams: number | null }[];
  changes: number | null;
};

/**
 * What the bridge reads of OrcaSlicer's statistics of a plate (`plate_N.statistics.json`, version 1): the whole
 * time in s, the grams, the layers, the changes of the filament, and per filament its length in mm, its grams and
 * those of the supports, the prime tower and the purging. Anything it cannot read is `null`.
 */
export function parseStatistics(text: string): PlateStatistics {
  const none = {
    seconds: null,
    grams: null,
    supportGrams: null,
    meters: null,
    layers: null,
    filaments: [],
    changes: null,
  };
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
  const changes = amount(summary.filament_changes);
  const weightOf = (value: unknown) => (isRecord(value) ? amount(value.weight) : null);
  return {
    seconds: amount(summary.time),
    grams: amount(summary.weight),
    supportGrams: support === null ? null : Math.round(support * 100) / 100,
    meters: length === null ? null : Math.round(length / 10) / 100,
    layers: layers === null ? null : Math.round(layers),
    filaments: filaments.flatMap((entry) => {
      const id = amount(entry.id);
      if (id === null) return [];
      const purged = sum([weightOf(entry.prime_tower), weightOf(entry.flush)]);
      return [
        {
          id,
          grams: amount(entry.weight),
          purgedGrams: purged === null ? null : Math.round(purged * 100) / 100,
        },
      ];
    }),
    changes: changes === null ? null : Math.round(changes),
  };
}

/**
 * The name of the job's file: the model's, with the plate of a project with several or the number of further models, and
 * the ending of a sliced file.
 */
function slicedName(model: string | null, plate: number | null, others: number): string {
  const base = (model ?? '').replace(/(?:\.stl)?\.3mf$|\.stl$/i, '').trim();
  const more = others > 0 ? ` and ${others} more` : plate === null ? '' : ` - plate ${plate}`;
  return `${base === '' ? 'model' : base}${more}.gcode.3mf`;
}

export function createSlicingService(options: SlicingServiceOptions): SlicingService {
  const { db, log, slicer, runner, models, queue, files, dataDir, check } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? randomUUID;
  const copyProject = options.copyProject ?? copyInProcess;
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
   * The jobs of this request, model file and plate that have not ended, whoever sliced them: by what the jobs
   * themselves say, not by what the app believes. One queued again after its print is still one of them; one linked to
   * another request meanwhile is not.
   */
  const openJobsOf = (requestId: number, fileId: number, plate: number | null): JobRecord[] =>
    queue.openJobs().filter((job) => job.requestId === requestId && slicedFrom(job, fileId, plate));

  const alreadyReleased = () =>
    tagged(
      conflict((m) => m.slicing.failures.already_released),
      'already_released',
    );

  /**
   * The jobs a slicing through the app takes the place of. A person never adds a second job of a plate of a model, whatever the
   * app believes, and never takes one away that is an admin's: a job from an admin's slicing refuses it, however far
   * that job is, and so does one of a person that was released or prints.
   */
  function replaceableByApp(
    requestId: number,
    fileId: number,
    plate: number | null,
    byAdmin: boolean,
  ): JobRecord[] {
    const open = openJobsOf(requestId, fileId, plate);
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
  function becameJob(jobId: number, requestId: number, fileId: number, plate: number | null): boolean {
    if (store.becameJob(jobId, requestId, fileId, plate)) return true;
    const job = openJob(jobId);
    return job?.requestId === requestId && slicedFrom(job, fileId, plate);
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
  async function readResult(
    folder: WorkFolder,
    { filename, params }: SlicingRecord,
  ): Promise<SlicerResult | null> {
    const text = await readOutputText(folder, RESULT_FILE, MAX_RESULT_BYTES);
    const result = text === null ? null : parseSlicerResult(text);
    if (!result || !filename) return result;
    const names = new Map([[filename.toLowerCase().endsWith('.3mf') ? PROJECT_FILE : MODEL_FILE, filename]]);
    for (const [index, other] of (params.others ?? []).entries())
      if (other.filename) names.set(otherModelFile(index), other.filename);
    // In one go: a name that was put in is not looked at again.
    const named = (said: string) =>
      said.replace(/\bmodel(?:-\d+)?\.(?:stl|3mf)/g, (own) => names.get(own) ?? own);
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
  async function figuresOf(job: JobRecord, filaments: number): Promise<StoredResult> {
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
      filaments: Array.from({ length: filaments }, (_, index) => {
        const said = statistics?.filaments.find((entry) => entry.id === index + 1);
        const inFile = job.filaments.find((entry) => entry.id === index + 1)?.used_grams;
        return { grams: inFile ?? said?.grams ?? null, purged_grams: said?.purgedGrams ?? null };
      }),
      filament_changes: statistics?.changes ?? null,
    };
  }

  /** A filament of a slicing: a spool, a slot or a material, with every colour of the project it was given to. */
  type PlannedFilament = {
    /** `null`: everything, whatever the colours. */
    colours: number[] | null;
    filament: SlotFilament;
    target: FilamentTarget | null;
    /** The filament presets to slice with, the first choice first: the next when OrcaSlicer cannot load one. */
    candidates: FilamentChoice[];
    /** The preset the slot asked for; said when the generic one is used in its place. `null`: it asked for none. */
    wanted: string | null;
    /** Candidates whose nozzle cannot be told: a slicing with one says so. */
    unverified: string[];
    /** The spool's own preset, left out for it is for another nozzle: said. */
    skipped: string | null;
  };

  type Plan = {
    machine: PresetFile;
    machines: string[];
    process: PresetFile;
    ids: FilamentIds;
    /** The different filaments; at least one. */
    filaments: PlannedFilament[];
  };

  /** What is kept and shown of the filaments, with the preset each is sliced with. */
  const storedFilaments = (filaments: readonly PlannedFilament[], attempt = 0) =>
    filaments.map(({ filament, target, colours, candidates }) => {
      const choice = candidates[Math.min(attempt, candidates.length - 1)] as FilamentChoice;
      return {
        ...choice,
        filament_id: filament.filamentId,
        material: filament.material,
        color_hex: filament.colorHex,
        colours: colours ?? [],
        spool_id: filament.spoolId,
        target,
      };
    });

  /** The first filament, as the fields from before 3MF projects say it. */
  const firstOf = (filaments: readonly PlannedFilament[], attempt = 0) => {
    const [first] = storedFilaments(filaments, attempt);
    if (!first) return { filament: null, spoolId: null, target: null };
    const { colours: _colours, spool_id: spoolId, target, ...filament } = first;
    return { filament, spoolId, target };
  };

  /** Runs the slicer once and says how it ended; a stop from outside throws. */
  async function slice(
    record: SlicingRecord,
    folder: WorkFolder,
    signal: AbortSignal,
  ): Promise<{ failure: SlicingFailure | null; result: SlicerResult | null }> {
    const exit = await runner.run(record.id, { signal });
    if (signal.aborted) throw new Failed('interrupted');
    const result = await readResult(folder, record);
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
      const fileOf = (id: number) => {
        const found = listed.find((entry) => entry.id === id);
        if (!found) throw new Failed('model_not_found');
        return found;
      };
      const file = fileOf(record.fileId);
      const others = (record.params.others ?? []).map((other) => ({ ...other, file: fileOf(other.file_id) }));
      const totalBytes = others.reduce((all, other) => all + other.file.size, file.size);
      record = save(record, {
        filename: file.filename,
        totalBytes,
        fetchedBytes: 0,
        ...(others.length > 0
          ? {
              params: {
                ...record.params,
                others: others.map(({ file: { filename }, ...other }) => ({ ...other, filename })),
              },
            }
          : {}),
      });
      const extensionOf = (name: string) => name.split('.').pop()?.toLowerCase() ?? '';
      const extension = extensionOf(file.filename);
      if (!(SLICING_MODEL_FORMATS as readonly string[]).includes(extension))
        throw new Failed('model_not_stl');
      const isProject = extension === '3mf';
      // OrcaSlicer reads one project alone, and a colour of it could not be told from an STL's.
      if (
        others.length > 0 &&
        (isProject || others.some((other) => extensionOf(other.file.filename) !== 'stl'))
      )
        throw new Failed('project_unsupported', 'several models in one print have to be STL files');
      if (totalBytes > SLICING_MAX_MODEL_BYTES) throw new Failed('model_too_large');

      const folder = await createWorkFolder(slicer.workDir, record.id);
      const model = isProject ? join(folder.root, SOURCE_FILE) : join(folder.in, MODEL_FILE);
      let told = 0;
      let fetchedBytes = 0;
      const stls = others.map((_, index) => join(folder.in, otherModelFile(index)));
      for (const [index, path] of [model, ...stls].entries()) {
        const before = fetchedBytes;
        const id = index === 0 ? record.fileId : others[index - 1]!.file_id;
        const { bytes } = await models.downloadRequestFile(record.requestId, id, path, {
          maxBytes: SLICING_MAX_MODEL_BYTES - before,
          signal,
          onProgress: (fetched) => {
            const at = now().getTime();
            if (at - told < PROGRESS_INTERVAL_MS) return;
            told = at;
            record = save(record, { fetchedBytes: before + fetched });
          },
        });
        stopped();
        fetchedBytes += bytes;
      }
      record = save(record, { fetchedBytes, totalBytes: fetchedBytes });

      let filaments = plan.filaments;
      let copy: CopyResult | null = null;
      const copies = record.params.copies ?? 1;
      /** Everything on the plate, a project's plate as one. */
      const pieces = others.reduce((all, other) => all + other.copies, copies);
      if (isProject) {
        const { rotate, orient } = record.params;
        copy = await copyProject(
          {
            from: model,
            to: join(folder.in, PROJECT_FILE),
            plate: record.plate,
            filaments: filaments.map((entry) => entry.colours ?? null),
            orient,
            turn: rotate,
            apart: copies > 1,
          },
          { signal },
        );
        filaments = filamentsOfPlate(
          filaments.map((entry) => entry.colours ?? null),
          copy.colours,
        ).map(({ index, colours }) => ({ ...(filaments[index] as PlannedFilament), colours }));
        await rm(model, { force: true });
        record = save(record, {
          plate: copy.plate,
          params: { ...record.params, filaments: storedFilaments(filaments), ...firstOf(filaments) },
        });
      } else {
        if (record.plate !== null && record.plate !== 1) throw new Failed('plate_unknown_in_project');
        if (filaments.length > 1) throw new Failed('project_unsupported', 'an STL has one colour');
        for (const [index, path] of [model, ...stls].entries()) {
          if ((await stlKindOfFile(path)) !== null) continue;
          throw new Failed('model_invalid', index === 0 ? null : others[index - 1]!.file.filename);
        }
        // OrcaSlicer would turn all models of the plate alike: the one that is turned gets it into its file.
        const { rotate } = record.params;
        if (others.length > 0 && (rotate.x !== 0 || rotate.y !== 0 || rotate.z !== 0)) {
          const turned = join(folder.root, TURNED_FILE);
          await turnStl(model, turned, rotate, { signal });
          await rename(turned, model);
        }
        if (record.plate !== null) record = save(record, { plate: null });
      }
      stopped();

      // --- what to slice with -----------------------------------------------------------------------------------
      const version = typeof plan.machine.values.version === 'string' ? plan.machine.values.version : null;
      const writeFilament = (entry: PlannedFilament, number: number | undefined, attempt: number) => {
        const inherits = (entry.candidates[Math.min(attempt, entry.candidates.length - 1)] as FilamentChoice)
          .preset;
        // A slot that names no filament ID takes the one of the preset, so that the file's filament has one.
        const filamentId = entry.filament.filamentId ?? filamentIdOfPreset(inherits, plan.ids);
        const filament = { ...entry.filament, filamentId };
        return writeInput(
          folder,
          number === undefined ? FILAMENT_FILE : filamentFile(number),
          spoolPreset({ inherits, filament, machines: plan.machines, version, number }),
        );
      };
      const only = filaments[0] as PlannedFilament;
      const job: SlicerJob = {
        model: isProject ? PROJECT_FILE : MODEL_FILE,
        machine: plan.machine.file,
        process: plan.process.file,
        ...(copy
          ? {
              filaments: filaments.map((_, index) => filamentFile(index + 1)),
              filament_colours: filaments.map((entry) => entry.filament.colorHex ?? NO_COLOUR),
              arrange: copy.arrange,
            }
          : { filament: FILAMENT_FILE }),
        // The copy of a project is turned already, and so is an STL that shares the plate.
        rotate: copy || others.length > 0 ? { x: 0, y: 0, z: 0 } : record.params.rotate,
        orient: record.params.orient,
        bed_type: ORCA_BED_TYPES[record.params.plateType],
        thumbnails: true,
        // OrcaSlicer places several copies, whatever the author's arrangement. For one the key is left out, which a
        // wrapper from before it would refuse.
        ...(pieces > 1 ? { arrange: true, copies } : {}),
        ...(others.length > 0 ? { others: others.map((other) => other.copies) } : {}),
        ...(!copy && only.filament.colorHex ? { filament_colour: only.filament.colorHex } : {}),
      };
      await writeInput(folder, JOB_FILE, job);

      // --- slicing ----------------------------------------------------------------------------------------------
      // With the first filament preset of the plan; with the next one while OrcaSlicer cannot load a preset (a name
      // it does not have ends its run with -5 in under a second). The plan is short – a preset per rule where the
      // bridge knows OrcaSlicer's presets, two names per rule where it does not – and ends at a generic one. With
      // several filaments all go on together: OrcaSlicer does not say which one it could not load.
      const warnings: StoredWarning[] = [];
      let failure: SlicingFailure | null = null;
      let result: SlicerResult | null = null;
      let used = -1;
      // Whether OrcaSlicer placed the objects of the run that counts.
      let arranged = copy?.arrange ?? false;
      const attempts = Math.max(...filaments.map((entry) => entry.candidates.length));
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        for (const [index, entry] of filaments.entries())
          await writeFilament(entry, copy ? index + 1 : undefined, attempt);
        if (attempt > 0) await clearOutput(folder);
        // A cancel may have come while the folder was made ready: the slicer is not started for nothing.
        stopped();
        if (attempt === 0) record = save(record, moved('slicing'));
        arranged = copy?.arrange ?? false;
        let run = await slice(record, folder, signal);
        if (
          copy &&
          copies === 1 &&
          (copy.arrange
            ? copy.single && filaments.length > 1 && !job.orient && run.failure?.exitCode === NO_ROOM
            : run.failure?.exitCode === PATH_CONFLICT)
        ) {
          // The author's arrangement leaves the prime tower no room: OrcaSlicer arranges with it. Or it finds none for
          // both, beside a wide object: in the middle of the bed the tower may still fit into a corner.
          await clearOutput(folder);
          await writeInput(folder, JOB_FILE, { ...job, arrange: !copy.arrange });
          stopped();
          run = await slice(record, folder, signal);
          arranged = !copy.arrange;
        }
        if (run.failure === null) {
          failure = null;
          result = run.result;
          used = attempt;
          break;
        }
        // What the first run said stands when no other preset can be loaded either: it is no better known. A run
        // that failed for another reason got as far as slicing, and says why itself.
        failure ??= run.failure;
        if (run.failure.code !== 'preset_invalid') {
          failure = run.failure;
          break;
        }
        if (attempt + 1 < attempts) {
          const presets = (at: number) => storedFilaments(filaments, at).map((entry) => entry.preset);
          log.info('OrcaSlicer could not load a preset; slicing again with the next filament preset', {
            slicing: record.id,
            exit_code: run.failure.exitCode,
            filament_preset: presets(attempt).join(', '),
            next: presets(attempt + 1).join(', '),
          });
        }
      }
      if (used > 0) {
        const stored = storedFilaments(filaments, used);
        record = save(record, {
          params: { ...record.params, filaments: stored, ...firstOf(filaments, used) },
        });
      }
      // Told when a generic preset stands in for the one the slot asked for – whether OrcaSlicer has none for this
      // nozzle or could not load it –, when the spool's own preset was left out for being another nozzle's, and
      // whenever the preset used may be another nozzle's. Once per preset, however many filaments share it.
      for (const plannedFilament of used < 0 ? [] : filaments) {
        const { candidates, wanted, skipped, unverified } = plannedFilament;
        const choice = candidates[Math.min(used, candidates.length - 1)] as FilamentChoice;
        const tell = (warning: StoredWarning) => {
          if (!warnings.some((said) => said.code === warning.code && said.detail === warning.detail))
            warnings.push(warning);
        };
        if (
          wanted !== null &&
          (choice.preset_source === 'material' || (skipped !== null && choice.preset_source !== 'spool'))
        )
          tell({ code: 'filament_preset_fallback', detail: `${wanted} → ${choice.preset}` });
        if (unverified.includes(choice.preset))
          tell({ code: 'filament_preset_unverified', detail: choice.preset });
      }
      // No room for the copies beside the prime tower, or one of them in its way: how many would fit is not known.
      if (pieces > 1 && (failure?.exitCode === NO_ROOM || failure?.exitCode === PATH_CONFLICT))
        failure = { ...failure, code: 'copies_do_not_fit', detail: null };
      if (failure) throw new Failed(failure);
      if (copy?.setDown) warnings.push({ code: 'objects_set_down', detail: null });
      if (copy && arranged && !copy.single && copies === 1)
        warnings.push({ code: 'objects_arranged', detail: null });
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
      const slotList = options.slots()?.slots ?? [];
      // The spools the filaments were chosen by go into the queue with the job: there is none without them.
      const chosenSpools = (inFile: readonly ParsedFilament[]): ChosenSpool[] =>
        filaments.flatMap(({ filament, target }, index) => {
          const id = idInFile(inFile, index, copy !== null);
          if (filament.spoolId === null || id === undefined) return [];
          const spool =
            options.spool(filament.spoolId) ??
            slotList.find((entry) => entry.spool?.id === filament.spoolId)?.spool;
          return [
            {
              filament_id: id,
              spool_id: filament.spoolId,
              name: spool?.name ?? filament.material,
              code: spool?.code ?? null,
              tray_info_idx: filament.filamentId,
              target: target ?? slotOfSpool(slotList, filament.spoolId),
            },
          ];
        });
      try {
        const severalPlates = copy !== null && copy.plates > 1;
        const saved = await files.saveNodeUpload(
          source,
          slicedName(record.filename, severalPlates ? record.plate : null, others.length),
        );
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
            // Nor does it say that it left out an object it could not arrange, or how many copies found room.
            const names = (job.metadata?.objects ?? []).map((object) => object.name);
            const objects = names.length;
            const each = copy?.printed ?? 1;
            if (copies > 1 && others.length === 0 && objects < copies * each) {
              const fit = wholeSets(names, each);
              throw new Failed('copies_do_not_fit', fit === 0 ? null : `${fit} of ${copies}`);
            }
            // More pieces than asked for are as wrong as fewer.
            if (copies > 1 && others.length === 0 && objects > copies * each)
              throw new Failed('result_invalid', `${objects} objects instead of ${copies * each}`);
            if (others.length > 0) {
              if (objects < pieces) throw new Failed('copies_do_not_fit', `${objects} of ${pieces} pieces`);
              // As many as asked for, but of the right ones? Too many of one would hide that another is missing.
              const asked = new Map([
                [MODEL_FILE, copies],
                ...others.map((other, index) => [otherModelFile(index), other.copies] as const),
              ]);
              if (!hasPieces(names, asked))
                throw new Failed('result_invalid', 'not as many of each model as asked for');
            }
            if (copy) {
              if (objects < copy.printed)
                throw new Failed('does_not_fit', `${objects} of ${copy.printed} objects sliced`);
              // OrcaSlicer prints a colour it has no filament for in the first one, without a word: a result that
              // does not use exactly the filaments given to the plate's colours is no job.
              const inFile = new Set(
                (job.metadata?.filaments ?? []).filter(isFilamentUsed).map((entry) => entry.id),
              );
              const lost = copy.shown.filter((id) => !inFile.has(id));
              const strange = [...inFile].filter((id) => !copy!.used.includes(id));
              if (lost.length > 0 || strange.length > 0) {
                // By the project's own numbers, which the person chose the filaments for.
                const colours = lost.flatMap((id) => filaments[id - 1]?.colours ?? []).sort((a, b) => a - b);
                throw new Failed(
                  'colours_lost',
                  lost.length > 0 ? colours.join(', ') : `filaments not asked for: ${strange.join(', ')}`,
                );
              }
            }
            const app = record.origin === 'app';
            const byAdmin = !app || record.params.byAdmin === true;
            const replaces = app
              ? replaceableByApp(record.requestId, record.fileId, record.plate, byAdmin).map(
                  (open) => open.id,
                )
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
              {
                ...job,
                sliced: { fileId: record.fileId, plate: record.plate, by: byAdmin ? 'admin' : 'app' },
                filamentSpools: chosenSpools(job.metadata?.filaments ?? []),
              },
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
        if (error instanceof Failed) throw error;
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
      // A slot without a known spool stays the job's by hand, as it was chosen; a chosen spool is followed (`chosenSpools`).
      // Any other filament – a material – the release pre-flight maps by material and colour.
      const overrides = filaments.flatMap((entry, index) => {
        const id = idInFile(queued.filaments, index, copy !== null);
        return entry.target && entry.filament.spoolId === null && id !== undefined
          ? [{ filament_id: id, target: entry.target }]
          : [];
      });
      if (copy) {
        const stored = storedFilaments(filaments, Math.max(used, 0));
        const given = stored.map((entry) => ({
          ...entry,
          target: entry.target ?? slotOfSpool(slotList, entry.spool_id),
        }));
        record = { ...record, params: { ...record.params, filaments: given } };
      }
      try {
        queued =
          overrides.length > 0
            ? queue.edit(queued.id, { filamentOverrides: overrides }, check)
            : queue.checkPreflight(queued.id, check);
      } catch (err) {
        // The job exists: it keeps its pre-flight pending, and a person or the re-check runs it.
        log.warn('The pre-flight of a sliced job could not run', {
          slicing: record.id,
          job_id: queued.id,
          err,
        });
      }

      const path = files.resolvePath(queued.filePath);
      const figures = await figuresOf(queued, filaments.length);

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
          reason !== null || error instanceof ReadingStopped
            ? new Failed('interrupted')
            : error instanceof Failed
              ? error
              : error instanceof ProjectError
                ? new Failed(error.code, error.detail)
                : error instanceof StlError
                  ? new Failed('model_invalid')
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
            ...(error instanceof ProjectError && error.cause ? { err: error.cause } : {}),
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
          result: await figuresOf(job, record.params.filaments?.length ?? 1),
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

  /** As many as the AMS has slots; the external holder takes part in a print of one filament only. */
  function maxFilaments(): number {
    const slots = options.slots()?.slots ?? [];
    if (slots.length === 0) return SLICING_DEFAULT_FILAMENTS;
    return Math.max(1, slots.filter((slot) => !slot.external).length);
  }

  /** The filament in a source: what is in the slot, the spool of the inventory, or a material by its name. */
  function filamentOf(source: SlicingFilamentSource): SlotFilament {
    if (source.kind === 'slot') {
      const slot = options.slots()?.slots.find((entry) => sameTarget(entry, source.target));
      if (!slot) throw conflict((m) => m.slicing.slotUnknown);
      const filament = slotFilament(slot);
      if (filament === 'empty') throw conflict((m) => m.slicing.slotEmpty);
      if (filament === 'material_unknown') throw conflict((m) => m.slicing.slotMaterialUnknown);
      return filament;
    }
    const spool = source.kind === 'spool' ? options.spool(source.spoolId) : null;
    const filament =
      source.kind === 'material'
        ? materialFilament(source.material, source.colorHex)
        : spool
          ? spoolFilament(spool)
          : 'material_unknown';
    if (filament === 'material_unknown')
      throw tagged(
        notFound((m) => m.slicing.notFound),
        'spool_unknown',
      );
    return filament;
  }

  /**
   * The different filaments of a start, each with all the colours it was given to: the same slot, the same spool, or
   * the same material in the same colour is one filament, so that nothing is purged between them. Refuses what no
   * print can be.
   */
  function groupFilaments(input: BeginSlicing) {
    const groups = new Map<
      string,
      { colours: number[] | null; filament: SlotFilament; target: FilamentTarget | null }
    >();
    for (const { colour, source } of input.filaments) {
      const filament = filamentOf(source);
      const target = source.kind === 'slot' ? source.target : null;
      const key =
        filament.spoolId !== null
          ? `spool ${filament.spoolId}`
          : target
            ? JSON.stringify(target)
            : `${filament.material} ${filament.colorHex}`;
      const known = groups.get(key);
      if (known) {
        known.target ??= target;
        if (colour !== null) known.colours?.push(colour);
      } else groups.set(key, { colours: colour === null ? null : [colour], filament, target });
    }
    // In the order of the project's colours, so that its first colour is the first filament.
    const found = [...groups.values()].sort(
      (a, b) => Math.min(...(a.colours ?? [])) - Math.min(...(b.colours ?? [])),
    );
    if (new Set(found.map((entry) => entry.filament.material)).size > 1)
      throw tagged(
        refusal('materials_mixed', (m) => m.slicing.failures.materials_mixed),
        'materials_mixed',
      );
    if (found.length > 1 && found.length > maxFilaments())
      throw tagged(
        refusal('too_many_filaments', (m) => m.slicing.failures.too_many_filaments),
        'too_many_filaments',
      );
    if (found.length > 1 && found.some((entry) => entry.target?.kind === 'external'))
      throw refusal('external_one_colour', (m) => m.slicing.externalOneColour);
    return found;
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
      formats: ['stl'],
      model_formats: [...SLICING_MODEL_FORMATS],
      max_filaments: maxFilaments(),
      max_copies: SLICING_MAX_COPIES,
      max_models: SLICING_MAX_MODELS,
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
      const groups = groupFilaments(input);
      const plate = input.plate ?? null;
      let replacesJobId: number | null;
      if (app) {
        // Looked at again when the job is added.
        const open = replaceableByApp(input.requestId, input.fileId, plate, input.byAdmin === true);
        replacesJobId = open.at(-1)?.id ?? null;
      } else {
        // Only the job an earlier slicing of this very model became may be replaced – never a file somebody
        // uploaded for the request, whatever id comes. A job that is not there is nothing to replace either, and an
        // id of no job must not come to name a later one: all of these are stored as none.
        replacesJobId =
          input.replacesJobId != null &&
          jobExists(input.replacesJobId) &&
          becameJob(input.replacesJobId, input.requestId, input.fileId, plate)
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
      const filaments: PlannedFilament[] = groups.map((group) => ({
        ...group,
        ...planFilamentPresets({ filament: group.filament, ids, library, nozzle, known }),
      }));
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
        plate,
        status: 'fetching',
        statusSince: at,
        createdAt: at,
        endedAt: null,
        params: {
          profile: { id: input.profileId, name: process.name },
          nozzle: { diameter_mm: nozzle.diameter, flow: nozzle.flow },
          filaments: storedFilaments(filaments),
          ...firstOf(filaments),
          // OrcaSlicer's own orientation takes the place of a turn.
          rotate: input.orient ? { x: 0, y: 0, z: 0 } : { x: 0, y: 0, z: 0, ...input.rotate },
          orient: input.orient,
          copies: input.copies ?? 1,
          ...(input.others?.length
            ? { others: input.others.map((other) => ({ ...other, filename: null })) }
            : {}),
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
        plate: record.plate,
        copies: record.params.copies,
        ...(record.params.others ? { others: record.params.others.length } : {}),
        filaments: filaments.length,
        filament_preset: record.params.filament?.preset,
        preset_source: record.params.filament?.preset_source,
        filament_presets_known: known.size,
      });
      const stop: Stop = { abort: new AbortController(), unwanted: false };
      const plan: Plan = {
        machine,
        machines: machineNames(library, machine),
        process,
        ids,
        filaments,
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
        plate: input.plate ?? null,
        filaments: input.filaments
          ? input.filaments.map(({ colour, filament }) => ({ colour, source: sourceOf(filament) }))
          : [{ colour: null, source: { kind: 'slot', target: input.target! } }],
        rotate: input.rotate,
        orient: input.orient,
        copies: input.copies ?? 1,
        others: input.others ?? [],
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
        model_formats: list.model_formats,
        max_filaments: list.max_filaments,
        max_copies: list.max_copies,
        max_models: list.max_models,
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
