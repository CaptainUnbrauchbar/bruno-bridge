// The machine queue as a service: it keeps jobs and plate in the database and applies the rules of machine.ts
// to them. Every change is one transaction. What the printer was last seen doing is kept in memory only – after a
// restart nothing is known of it, and the plate is `unknown` for the same reason.
//
// This service does not talk to the printer. Uploading a file, sending the start or the stop command and reading
// reports is the work of the queue runner (`runner.ts`) and the printer wiring; they call `beginStart`,
// `startSent`, `printerObserved` and the others, and the runner acts on a cancel that `cancel` only notes. Every
// change is told to the listeners of `subscribe` after its transaction, so that the runner can look again; and every
// job written is told to `onJobSaved` inside the transaction (the print records and the job events, AP-27), and a
// deleted one to `onJobDeleted`.

import type { Database } from '../../db/database.ts';
import { AppError, conflict, notFound, validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { JobPrintOptions } from '../../shared/control.ts';
import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import type { PlateType } from '../../shared/plate.ts';
import type { NozzleFlow } from '../../shared/printer.ts';
import {
  isStartWarning,
  type ChosenSpool,
  type ManualFilamentMapping,
  type PreflightResult,
  type PrintAmsMapping,
  type StartWarning,
  type StoredPreflightResult,
} from '../../shared/preflight.ts';
import type { Job, RunoutForecast } from '../../shared/queue.ts';
import type { ErrorResponse } from '../../shared/schemas.ts';
import { formatPreflightBlocker } from '../preflight/check.ts';
import { compareSeen, type SeenComparison } from '../preflight/fingerprint.ts';
import { isFilamentUsed, samePrintMapping, targetKey } from '../preflight/mapping.ts';
import { FAIL_CODE_WAIT_MS, failureEnd } from './failure-end.ts';
import {
  canDelete,
  canMove,
  confirmPlate as confirmPlateRule,
  decide,
  hold as holdRule,
  isActive,
  isFinal,
  observe,
  PLATE_AFTER_BRIDGE_START,
  PLATE_AFTER_START_SENT,
  release as releaseRule,
  requeue as requeueRule,
  setPreflight as setPreflightRule,
  transition,
  type Decision,
  type HoldReason,
  type JobEvent,
  type Outcome,
  type PlateState,
  type Preflight,
  type PrinterObservation,
  type PrinterView,
  type QueueJob,
  type Refusal,
  type StartHold,
} from './machine.ts';
import {
  countEndedJobs,
  deleteJob,
  fillNozzleFlow,
  findActiveJob,
  findJob,
  insertJob,
  listJobs,
  listOpenJobs,
  listQueuedJobs,
  nextQueuePosition,
  readPlate,
  saveJob,
  savePlate,
  setPicture,
  setQueueOrder,
  type JobMetadata,
  type CorruptColumn,
  type JobRecord,
  type PlateRecord,
  type PrintOutcome,
  type SlicedFrom,
} from './store.ts';
import { keepsPrintError, printErrorAfterLook, type PrintErrorLook } from './print-error.ts';
import { jobFingerprintSource, serializeJob } from './serialize.ts';

export const MOVES = ['top', 'up', 'down', 'bottom'] as const;
export type Move = (typeof MOVES)[number];

/**
 * Runs the release pre-flight (phase `release`) of a job against the printer as it is now. Called inside the
 * transaction of the change, so it must be synchronous and must not open a transaction of its own.
 */
export type PreflightCheck = (job: JobRecord) => PreflightResult;

/** What a person changes on a job on hold (to-do `bridge-job-edit-api`); a field left out stays as it is. */
export type JobEdit = {
  /** The slots chosen by hand, replacing the ones there were; `[]`: every filament automatic again. */
  filamentOverrides?: readonly ManualFilamentMapping[];
  /**
   * Spools chosen for the filaments they name, in place of the ones chosen before; the other filaments keep theirs. A
   * slot chosen by hand for such a filament goes, unless the same change sets one.
   */
  filamentSpools?: readonly ChosenSpool[];
  printOptions?: Partial<JobPrintOptions>;
};

/**
 * The run-out forecast of a job about to be released (`forecastRunout`), given the job with its fresh pre-flight and
 * the jobs that have not ended; read inside the release's transaction.
 */
export type RunoutForecaster = (job: JobRecord, open: readonly JobRecord[]) => RunoutForecast[];

/** What a release sets beside releasing. */
export type ReleaseOptions = {
  /** Power off after the print; left out: unchanged. Kept only with the release. */
  powerOffAfter?: boolean;
  /**
   * The run-out prompt (to-do `release-runout-prompt`): `forecast` runs once the fresh pre-flight passed and still
   * stands for what was seen. With `acknowledged` `false` (a client that shows the prompt) a forecast refuses the
   * release (409, `RunoutUnacknowledgedError`; the job keeps its fresh result and stays on hold); `true` (the
   * person confirmed) or left out (a client before the prompt) releases it and logs the forecast. Never a blocker.
   */
  runout?: { acknowledged?: boolean; forecast: RunoutForecaster };
};

export type NewJob = {
  filename: string;
  filePath: string;
  plate: number;
  requestId?: number | null;
  /** The model the bridge sliced it from; left out for an uploaded file. */
  sliced?: SlicedFrom | null;
  metadata?: Partial<JobMetadata>;
  /** The spools a person chose for its filaments. */
  filamentSpools?: readonly ChosenSpool[];
};

/** Why a job that a new one was to replace stays (`addReplacing`). */
export type ReplacementKept = 'released' | 'started' | 'ended' | 'other_request';

/** What became of the job a new one was to replace. */
export type Replacement =
  /** It was deleted; its record as it was, so that the caller can remove its files. */
  | { replaced: true; job: JobRecord }
  /** It stays, for this reason; `gone`: there is no such job any more, so there was nothing to replace. */
  | { replaced: false; reason: 'gone' | ReplacementKept };

/** What else happens inside the transaction of `addReplacing`: what throws there undoes all of it. */
export type AddReplacingOptions = {
  /** Called for a job that stays (not for one that is gone): a caller that wants no second job beside it throws. */
  onKept?: (reason: ReplacementKept) => void;
  /** Called with the job added and what became of the ones it replaces, to store what belongs together with them. */
  onAdded?: (job: JobRecord, replacements: readonly Replacement[]) => void;
};

export type QueueService = {
  // What is there
  /** The jobs in the order of `listJobs`; with `ended`, only that many of the ended ones, the latest. */
  jobs(options?: { ended?: number }): JobRecord[];
  /** The jobs that have not ended – the active one, then the queued ones in order – and no ended row is read. */
  openJobs(): JobRecord[];
  /** How many jobs have ended. */
  endedJobCount(): number;
  job(id: number): JobRecord;
  plate(): PlateRecord;
  /**
   * Whether a job may start now, and which – or why not: by the queue's rules, and `reports_awaited` in place of a
   * start while the runner says it holds starts back for that (`noteStartHeld`).
   */
  decision(): Decision<number>;
  /**
   * The runner holds every start back for a while now, for the reason given, or no longer (`null`): the decision
   * shows it in place of a start. Tells the subscribers when it changes. Nothing else changes; `beginStart` goes by
   * the queue's rules alone.
   */
  noteStartHeld(cause: StartHold | null): void;
  /** The job that is being uploaded, started or printed, if there is one. */
  activeJob(): JobRecord | null;
  /** What the queue last saw of the printer; `null` until its first look since the start of the bridge. */
  printerView(): PrinterView | null;
  /** Calls `listener` after every change (also a look at the printer); returns the unsubscribe. */
  subscribe(listener: () => void): () => void;

  // What a person does. A refusal is an `AppError`.
  add(job: NewJob): JobRecord;
  /**
   * Adds a job as `add` does and, in the same transaction, deletes the job it replaces – the earlier result of
   * slicing the same model again. Only a job that still waits on hold and belongs to the new job's request goes: one
   * that was released or started meanwhile, has ended, or is of another request (or of none) stays, and the new job
   * simply joins the queue. The new job takes the place of the one it replaces. Never refuses for the old job's
   * sake; nothing is released or started. Several ids replace several jobs (`replacements`, in their order;
   * `replacement` is the first one's), none adds the job as `add` does.
   */
  addReplacing(
    job: NewJob,
    replaces: number | readonly number[],
    options?: AddReplacingOptions,
  ): { job: JobRecord; replacement: Replacement; replacements: Replacement[] };
  /**
   * Releases a queued job whose pre-flight passed. With `check` the pre-flight runs again first and its result is
   * kept whatever comes of the release: a job that is now blocked, or whose filament mapping changed, is refused
   * (409) and keeps the new result. `seen` (the job's `preflight_fingerprint` as a person was shown it) comes with
   * `check` and only with it (to-do `release-seen-required`): the fresh result must still stand for it
   * (`compareSeen`), else the release is refused (409, `ReleaseChangedError`). No release with `check` goes by
   * the kept mapping alone, and no unseen one goes through. What a
   * person saw is compared with a fresh result, never with none (the second form; an error at run time as well).
   * `options.runout` then asks for the run-out prompt (`RunoutUnacknowledgedError`), last of all.
   */
  release: {
    (id: number): JobRecord;
    (id: number, check: PreflightCheck, seen: string, options?: ReleaseOptions): JobRecord;
  };
  /**
   * Runs the release pre-flight of a queued job again and keeps its result: status, mapping (by the rules of
   * `setPreflight`) and the whole result. Refused (409) for a job that is not queued.
   */
  checkPreflight(id: number, check: PreflightCheck): JobRecord;
  /**
   * Changes the slots chosen by hand or the print options of a job that waits on hold, then runs its release
   * pre-flight with them and keeps the result (as `checkPreflight`). Never releases or starts. Refused (409) for a
   * job that is not `QUEUED` and on hold; 400 for a hand-chosen slot of a filament the print does not use (not in
   * the file, or 0 g by `isFilamentUsed`), or two for one filament.
   */
  edit(id: number, change: JobEdit, check: PreflightCheck): JobRecord;
  /** Links a job on hold to a print request of the app, or removes the link (`null`). Refused (409) otherwise. */
  linkRequest(id: number, requestId: number | null): JobRecord;
  /**
   * Sets a job's switch "power off after the print" (AP-44): for any job that has not ended, also while it prints.
   * Refused (409) for an ended job.
   */
  setPowerOffAfter(id: number, value: boolean): JobRecord;
  /**
   * Runs the release pre-flight of queued jobs in one transaction and keeps each result by the same rules as
   * `checkPreflight`. With `onlyPending`, checks only queued jobs whose pre-flight is still `pending`. Notifies
   * subscribers only when at least one job was checked.
   */
  recheckQueued(check: PreflightCheck, options?: { onlyPending?: boolean }): JobRecord[];
  hold(id: number): JobRecord;
  move(id: number, to: Move): JobRecord;
  remove(id: number): void;
  /** Queues an ended job again: as a new job, on hold. Refused (409) when the job's file is no longer stored. */
  requeue(id: number): JobRecord;
  /** Cancels the active job. A job that is printing ends when the printer has stopped; stopping it is the adapter's. */
  cancel(id: number): JobRecord;
  /** A person says that the plate is empty, and optionally how the last print came out. */
  confirmPlate(outcome?: PrintOutcome): PlateRecord;
  /** Sets which plate lies on the bed (addition 20, B16). Never touches the plate state. */
  setPlateType(type: PlateType | null): PlateRecord;

  // What the bridge does. Misuse is a programming error and throws a plain `Error`.
  /**
   * Takes the result of the job's release pre-flight (phase `release`) and the filament mapping it produced, kept
   * for the start to compare with. A released job whose pre-flight passes with another mapping goes back on hold.
   * A bare status keeps no full result (`preflightResult` becomes `null`); `checkPreflight` keeps one.
   */
  setPreflight(id: number, preflight: Preflight, printMapping?: PrintAmsMapping | null): JobRecord;
  /** One look at the printer. */
  printerObserved(observation: PrinterObservation & PrintErrorLook): void;
  /** Takes the job that may start, if any, and marks it as being uploaded. */
  beginStart(): { started: JobRecord } | { waiting: Decision<number> & { action: 'wait' } };
  /**
   * The start failed before its command was sent: the job goes back on hold at the front of the queue, with the
   * reason. `remoteName`: the file is on the stick already. `preflight`: the result of the pre-flight of phase
   * `start` that refused it, kept as the job's pre-flight result; the released mapping stays as it was.
   */
  startAborted(
    id: number,
    reason: HoldReason,
    details?: { remoteName?: string | null; preflight?: PreflightResult },
  ): JobRecord;
  /**
   * The file is on the printer as `remoteName` and the start command is about to go out. From now on the plate is
   * occupied. `warnings`: what the start has to note on the job (a K profile not selected again), kept after the
   * warnings of its pre-flight result in place of those of an earlier start.
   */
  startSent(
    id: number,
    printRef: string | null,
    remoteName?: string | null,
    warnings?: readonly StartWarning[],
  ): JobRecord;
  startTimedOut(id: number): JobRecord;
  /**
   * Fills in the kind of nozzle a job's file is sliced for, for a job from before the bridge read it from the file
   * (`backfillNozzleFlow`): only where the job says none, never over one that is there. Returns whether it changed
   * the job. The job's pre-flight is not run by it.
   */
  fillNozzleFlow(id: number, flow: NozzleFlow): boolean;
  /**
   * Keeps the picture drawn from the G-code of a plate (its path, `null`: none can be drawn) at every job of that file
   * and plate that has none yet (`src/services/pictures/`). Returns how many jobs it changed.
   */
  setPicture(filePath: string, plate: number, thumbnailPath: string | null): number;
};

/**
 * Told inside the transaction of a change, right after a job was written: its status, its outcome or anything else
 * changed. Synchronous, and it must not open a transaction (the print records, AP-27). It cannot stop the queue: the
 * service runs it in a savepoint of its own, and a hook that throws is undone, logged, and the change goes through.
 */
export type JobSavedHook = (before: JobRecord, after: JobRecord) => void;

/** Told inside the transaction of a delete, right after the job was deleted (the job events); guarded the same way. */
export type JobDeletedHook = (job: JobRecord) => void;

export type QueueDeps = {
  db: Database;
  log: Logger;
  now?: () => string;
  onJobSaved?: JobSavedHook;
  onJobDeleted?: JobDeletedHook;
  /**
   * Whether a job's file is still stored (`src/index.ts`: on disk; the files of old ended jobs are removed). A
   * requeue of a job whose file is gone is refused. Default: every file counts as stored.
   */
  fileAvailable?: (filePath: string) => boolean;
};

/** The whole result of a pre-flight as a job keeps it. */
function storedResult(result: PreflightResult, checkedAt: string): StoredPreflightResult {
  return {
    phase: result.phase,
    status: result.status,
    checked_at: checkedAt,
    blockers: result.blockers,
    warnings: result.warnings,
    ...(result.notes ? { notes: result.notes } : {}),
    print_mapping: result.print_mapping,
    filaments: result.filaments,
  };
}

/**
 * The job's pre-flight result with the warnings of its start after those of the pre-flight (replacing those of an
 * earlier start); a job without a result gets one of the start's phase that only carries them.
 */
function withStartWarnings(
  job: JobRecord,
  warnings: readonly StartWarning[],
  at: string,
): StoredPreflightResult | null {
  const kept = job.preflightResult;
  const ownWarnings = kept ? kept.warnings.filter((warning) => !isStartWarning(warning)) : [];
  if (warnings.length === 0 && ownWarnings.length === (kept?.warnings.length ?? 0)) return kept;
  const base: StoredPreflightResult = kept ?? {
    phase: 'start',
    status: 'passed',
    checked_at: at,
    blockers: [],
    warnings: [],
    print_mapping: job.printMapping,
  };
  return { ...base, warnings: [...ownWarnings, ...warnings] };
}

/** 409 for a release whose fresh pre-flight is blocked: each blocker in `details` as `preflight.<code>`. */
function preflightNotPassed(result: StoredPreflightResult | null): AppError {
  return new AppError(
    'conflict',
    409,
    (m) => m.queue.refusals.preflight_not_passed,
    (result?.blockers ?? []).map((blocker) => ({
      path: `preflight.${blocker.code}`,
      message: (m: ApiMessages) => formatPreflightBlocker(blocker, m),
    })),
  );
}

/**
 * 409 for a release whose job is expected to empty a spool while the client asked to hear of it
 * (`acknowledge_runout: false`): one detail `queue.runout_unacknowledged`, the forecast as `runout`. Nothing was
 * released; the same release with `acknowledge_runout: true` goes through.
 */
export class RunoutUnacknowledgedError extends AppError {
  readonly runout: RunoutForecast[];

  constructor(runout: RunoutForecast[]) {
    // Every spool named is only tight (enough by the numbers, the reserve is short): its own words.
    const tight = runout.length > 0 && runout.every((forecast) => forecast.tight === true);
    const text = (m: ApiMessages) =>
      tight ? m.queue.runoutTightUnacknowledged : m.queue.runoutUnacknowledged;
    super('conflict', 409, text, [{ path: 'queue.runout_unacknowledged', message: text }]);
    this.name = 'RunoutUnacknowledgedError';
    this.runout = runout;
  }

  override toBody(m: ApiMessages): ErrorResponse & { runout: RunoutForecast[] } {
    return { ...super.toBody(m), runout: this.runout };
  }
}

/** Why a release no longer stands for what the person saw: `compareSeen`, or a job they saw without any result. */
export type ReleaseChangedReason = Exclude<SeenComparison, 'current'> | 'not_checked';

const RELEASE_CHANGED_TEXTS: Record<ReleaseChangedReason, (m: ApiMessages) => string> = {
  mapping_changed: (m) => m.queue.mappingChanged,
  spool_changed: (m) => m.queue.spoolChanged,
  options_changed: (m) => m.queue.optionsChanged,
  result_changed: (m) => m.queue.resultChanged,
  new_warning: (m) => m.queue.newWarning,
  not_checked: (m) => m.queue.notChecked,
};

/**
 * 409 for a release whose fresh pre-flight passed but no longer stands for what the person saw: another filament
 * mapping, another spool in a mapped slot, a new warning, or a job that had no result when they saw it. The job with
 * the fresh result rides along as `job`, so that a client shows it at once.
 */
export class ReleaseChangedError extends AppError {
  readonly job: JobRecord;

  constructor(reason: ReleaseChangedReason, job: JobRecord) {
    super('conflict', 409, RELEASE_CHANGED_TEXTS[reason]);
    this.name = 'ReleaseChangedError';
    this.job = job;
  }

  override toBody(m: ApiMessages): ErrorResponse & { job: Job } {
    // A job that is being released is queued, and the retention never removes the file of a queued job.
    return { ...super.toBody(m), job: serializeJob(this.job, m, true) };
  }
}

const refusalText =
  (refusal: Refusal) =>
  (m: ApiMessages): string =>
    m.queue.refusals[refusal];

/** The fields of a record that the state machine looks at. */
function core(job: JobRecord): QueueJob {
  return {
    status: job.status,
    onHold: job.onHold,
    preflight: job.preflight,
    printRef: job.printRef,
    cancelRequested: job.cancelRequested,
    failureReason: job.failureReason,
    holdReason: job.holdReason,
  };
}

/**
 * Opens the queue. This is a start of the bridge, so it does what the rules say for one: the plate is `unknown`,
 * and a job whose upload was cut off has failed. There is no way to a queue without this.
 */
export function createQueueService({
  db,
  log,
  now = isoNow,
  onJobSaved,
  onJobDeleted,
  fileAvailable = () => true,
}: QueueDeps): QueueService {
  /** What the printer was last seen doing. Not stored: after a restart nothing is known. */
  let view: PrinterView | null = null;

  /** A stored list of a job that cannot be read is logged once per job and column; the job stays visible. */
  const reportedCorrupt = new Set<string>();
  const corrupt: CorruptColumn = (jobId, column) => {
    const key = `${jobId}:${column}`;
    if (reportedCorrupt.has(key)) return;
    reportedCorrupt.add(key);
    log.warn('A stored list of a job cannot be read and counts as empty', { job: jobId, column });
  };

  /** The hook failed on its last call: the next failure of the row is not logged again. */
  let hookFailing = false;
  /**
   * Runs a hook of the queue (`onJobSaved` for a written job, `onJobDeleted`) in a savepoint of its own, so that the
   * hook can never stop the queue's change. When it throws – a JavaScript error, or a statement of its own that SQLite refused – the queue's
   * transaction is still open and holds the queue's writes and whatever the hook wrote before it failed (SQLite undoes
   * only the refused statement, not the transaction); `ROLLBACK TO` takes the hook's writes back, so the transaction
   * is as it was before the call, and the queue's own writes after it commit with the change. Only an error after
   * which SQLite has rolled back the whole transaction by itself (a full disk, an I/O error) takes the savepoint with
   * it: then `ROLLBACK TO` fails, the change could not be kept anyway, and the hook's error goes to the caller as any
   * failed write of the queue would.
   */
  const hooked = (jobId: number, hook: () => void): void => {
    db.exec('SAVEPOINT queue_job_saved');
    try {
      hook();
      db.exec('RELEASE queue_job_saved');
      hookFailing = false;
    } catch (error) {
      try {
        db.exec('ROLLBACK TO queue_job_saved');
        db.exec('RELEASE queue_job_saved');
      } catch {
        throw error;
      }
      if (!hookFailing)
        log.error('The hook for a saved job failed; the queue goes on', { job: jobId, err: error });
      hookFailing = true;
    }
  };
  const jobSaved = (before: JobRecord, after: JobRecord): void => {
    if (onJobSaved) hooked(after.id, () => onJobSaved(before, after));
  };
  const jobDeleted = (job: JobRecord): void => {
    if (onJobDeleted) hooked(job.id, () => onJobDeleted(job));
  };

  const mustFind = (id: number): JobRecord => {
    const job = findJob(db, id, corrupt);
    if (!job) throw notFound((m) => m.queue.jobNotFound(id));
    return job;
  };

  /** A job a person may change: queued and on hold (not released, not started, not ended). */
  const onHold = (job: JobRecord): JobRecord => {
    if (job.status !== 'QUEUED' || !job.onHold) throw conflict((m) => m.queue.editNeedsHold);
    return job;
  };

  const allowed = <T>(outcome: Outcome<T>): T => {
    if (!outcome.ok) throw conflict(refusalText(outcome.refusal));
    return outcome.value;
  };

  /** Stores what the state machine made of a job, with the times and the place in the queue that follow. */
  const store = (before: JobRecord, after: QueueJob): JobRecord => {
    const at = now();
    const leavesQueue = before.status === 'QUEUED' && after.status !== 'QUEUED';
    const entersQueue = before.status !== 'QUEUED' && after.status === 'QUEUED';
    const saved = saveJob(
      db,
      {
        ...before,
        ...after,
        queuePosition: leavesQueue ? null : entersQueue ? nextQueuePosition(db) : before.queuePosition,
        printError: keepsPrintError(after.status) ? before.printError : null,
        printErrorHms: keepsPrintError(after.status) ? before.printErrorHms : [],
        startedAt: before.startedAt ?? (after.status === 'PRINTING' || after.status === 'PAUSED' ? at : null),
        finishedAt: before.finishedAt ?? (isFinal(after.status) ? at : null),
      },
      at,
    );
    jobSaved(before, saved);
    if (leavesQueue) closeRanks();
    // A job back from a start that failed goes in front: it was the next one, and a person should see it first.
    if (entersQueue) {
      const others = listQueuedJobs(db, corrupt)
        .map((job) => job.id)
        .filter((id) => id !== saved.id);
      setQueueOrder(db, [saved.id, ...others]);
    }
    if (before.status !== saved.status) {
      log.info('Job changed', {
        job: saved.id,
        from: before.status,
        to: saved.status,
        reason: saved.failureReason ?? saved.holdReason,
      });
    }
    if (entersQueue) return findJob(db, saved.id, corrupt) as JobRecord;
    return saved;
  };

  /** Lets the queued jobs move up so that their places count from 1 without gaps. */
  const closeRanks = (): void => {
    setQueueOrder(
      db,
      listQueuedJobs(db, corrupt).map((job) => job.id),
    );
  };

  /** Applies an event that the bridge itself raised. An event the job cannot take is a mistake in the caller. */
  const apply = (job: JobRecord, event: JobEvent): JobRecord => {
    const after = transition(core(job), event);
    if (!after) throw new Error(`Job ${job.id} is ${job.status} and cannot take the event ${event.type}`);
    return store(job, after);
  };

  const setPlate = (state: PlateState, lastJobId?: number | null): PlateRecord => {
    const before = readPlate(db);
    const after: PlateRecord = {
      state,
      since: before.state === state ? before.since : now(),
      lastJobId: lastJobId === undefined ? before.lastJobId : lastJobId,
      type: before.type,
    };
    if (after.state !== before.state || after.lastJobId !== before.lastJobId) savePlate(db, after);
    if (after.state !== before.state) log.info('Plate changed', { from: before.state, to: after.state });
    return after;
  };

  /**
   * The active job whose print the printer reports `FAILED` without a code that tells a failure from a stop at its
   * screen (failure-end.ts): since when, on the monotonic clock of the looks (`since`) and the wall clock (`at`, the
   * job's end once it is decided). Not stored: after a restart the wait begins again at the first look, with the code
   * the printer shows then.
   */
  let failing: { jobId: number; since: number; at: string } | null = null;

  /**
   * What a look means for the active job, once a failure has waited for its code; `null`: nothing for now. While the
   * printer is at `FAILED` and no cancel came through the bridge, the event waits until failure-end.ts knows the end:
   * the job stays as it is (active, the plate occupied, nothing starts) for at most `FAIL_CODE_WAIT_MS` of looks, and
   * ends at the moment the failure was first seen. A look that is about something else – out of sight or unrecognised
   * – lets the wait go on; a look at anything but `FAILED` (the printer moved on: idle, another print) ends it as a
   * failure at once (`movedOn`).
   */
  const afterFailureWait = (
    job: JobRecord,
    event: JobEvent | null,
    observation: PrinterObservation & PrintErrorLook,
  ): { event: JobEvent; movedOn: boolean; finishedAt: string | null } | null => {
    if (failing !== null && failing.jobId !== job.id) failing = null;
    if (event === null) return null;
    const waited = failing;
    if (event.type !== 'printer_failed') {
      if (waited === null) return { event, movedOn: false, finishedAt: null };
      failing = null;
      log.info('The printer moved on before it named how the print ended: it failed', { job: job.id });
      return { event: { type: 'printer_failed' }, movedOn: true, finishedAt: waited.at };
    }
    if (job.cancelRequested) {
      failing = null;
      return { event, movedOn: false, finishedAt: waited?.at ?? null };
    }
    const since = waited?.since ?? observation.at;
    const end = failureEnd(job.printError, observation.printError ?? null, observation.at - since);
    if (end === 'wait') {
      if (waited === null) {
        failing = { jobId: job.id, since, at: now() };
        log.info('The printer reports the print failed; the job waits for its code to tell a stop', {
          job: job.id,
          wait_ms: FAIL_CODE_WAIT_MS,
        });
      }
      return null;
    }
    failing = null;
    return {
      event: { type: 'printer_failed', stopped: end === 'stopped' },
      movedOn: false,
      finishedAt: waited?.at ?? null,
    };
  };

  /** What the runner told it holds starts back for (`noteStartHeld`). */
  let startHeld: StartHold | null = null;
  const shownDecision = (): Decision<number> => {
    const decision = currentDecision();
    return startHeld !== null && decision.action === 'start'
      ? { action: 'wait', reason: startHeld }
      : decision;
  };

  const currentDecision = (): Decision<number> =>
    decide({
      // The jobs that have not ended, in the order of the queue; no ended one is read (there are thousands in time).
      jobs: listOpenJobs(db, corrupt).map((job) => ({ id: job.id, job: core(job) })),
      plate: readPlate(db).state,
      view,
    });

  /**
   * Takes a pre-flight result of a job by the rule `setPreflight`: a blocked job, and a released one whose mapping
   * changed, go back on hold. Only a mapping that differs from one there was counts as changed: the first one is
   * what gets released. `null` when the job is not queued.
   */
  const keepPreflight = (
    job: JobRecord,
    preflight: Preflight,
    printMapping: PrintAmsMapping | null,
    preflightResult: StoredPreflightResult | null,
  ): JobRecord | null => {
    const mappingChanged =
      job.printMapping !== null && printMapping !== null && !samePrintMapping(job.printMapping, printMapping);
    const result = setPreflightRule(core(job), preflight, { mappingChanged });
    if (!result.ok) return null;
    return store({ ...job, printMapping, preflightResult }, result.value);
  };

  /** Runs the check on a queued job and keeps its result; a refusal towards a person for any other job. */
  const recheck = (job: JobRecord, check: PreflightCheck): JobRecord => {
    if (job.status !== 'QUEUED') throw conflict(refusalText('job_not_queued'));
    const result = check(job);
    const kept = keepPreflight(job, result.status, result.print_mapping, storedResult(result, now()));
    if (!kept) throw conflict(refusalText('job_not_queued'));
    return kept;
  };

  const listeners = new Set<() => void>();
  /** Tells the listeners after a change; a listener's error never reaches the caller of the change. */
  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        log.error('A listener of the queue failed', { err: error });
      }
    }
  };
  /** Runs a change and tells the listeners afterwards, also when it was refused half-way. */
  const changing =
    <A extends unknown[], R>(run: (...args: A) => R) =>
    (...args: A): R => {
      try {
        return run(...args);
      } finally {
        notify();
      }
    };

  // A start of the bridge.
  db.transaction(() => {
    setPlate(PLATE_AFTER_BRIDGE_START);
    const active = findActiveJob(db, corrupt);
    if (active) apply(active, { type: 'bridge_restarted' });
  });

  const service: QueueService = {
    jobs: (options = {}) => listJobs(db, corrupt, options.ended),
    openJobs: () => listOpenJobs(db, corrupt),
    endedJobCount: () => countEndedJobs(db),
    job: mustFind,
    plate: () => readPlate(db),
    decision: shownDecision,
    noteStartHeld: (cause) => {
      if (cause === startHeld) return;
      startHeld = cause;
      notify();
    },
    activeJob: () => findActiveJob(db, corrupt) ?? null,
    printerView: () => view,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    add: (job) =>
      db.transaction(() =>
        insertJob(
          db,
          {
            filename: job.filename,
            filePath: job.filePath,
            plate: job.plate,
            requestId: job.requestId ?? null,
            requeuedFrom: null,
            sliced: job.sliced ?? null,
            metadata: job.metadata,
            filamentSpools: job.filamentSpools,
          },
          now(),
        ),
      ),

    addReplacing: (job, replaces, { onKept, onAdded } = {}) =>
      db.transaction(() => {
        const added = insertJob(
          db,
          {
            filename: job.filename,
            filePath: job.filePath,
            plate: job.plate,
            requestId: job.requestId ?? null,
            requeuedFrom: null,
            sliced: job.sliced ?? null,
            metadata: job.metadata,
            filamentSpools: job.filamentSpools,
          },
          now(),
        );
        // Decided here, in the transaction that adds the new job: what a person did to the old one a moment ago
        // (a release at the panel) is seen, and nothing can come between this look and the delete.
        let placed = false;
        const replaceOne = (id: number): Replacement => {
          const old = findJob(db, id, corrupt);
          if (!old || old.id === added.id) return { replaced: false, reason: 'gone' };
          const kept: ReplacementKept | null = isFinal(old.status)
            ? 'ended'
            : old.status !== 'QUEUED'
              ? 'started'
              : !old.onHold
                ? 'released'
                : old.requestId === null || old.requestId !== added.requestId
                  ? 'other_request'
                  : null;
          if (kept !== null) {
            onKept?.(kept);
            return { replaced: false, reason: kept };
          }
          allowed(canDelete(core(old)));
          // The new job takes the place of the (first) one it replaces.
          const order = listQueuedJobs(db, corrupt).map((queued) => queued.id);
          deleteJob(db, old.id);
          jobDeleted(old);
          setQueueOrder(
            db,
            placed
              ? order.filter((id) => id !== old.id)
              : order.filter((id) => id !== added.id).map((id) => (id === old.id ? added.id : id)),
          );
          placed = true;
          log.info('Job replaced by a newly sliced one', { job: old.id, replaced_by: added.id });
          return { replaced: true, job: old };
        };
        const replacements = (typeof replaces === 'number' ? [replaces] : replaces).map(replaceOne);
        const result = mustFind(added.id);
        onAdded?.(result, replacements);
        return {
          job: result,
          replacement: replacements[0] ?? { replaced: false, reason: 'gone' },
          replacements,
        };
      }),

    release: (id: number, check?: PreflightCheck, seen?: string, options: ReleaseOptions = {}) => {
      if (seen !== undefined && check === undefined) {
        throw new Error('A release with what the person saw needs a fresh pre-flight to compare it with');
      }
      if (check !== undefined && seen === undefined) {
        throw new Error('A release with a fresh pre-flight needs what the person saw to compare it with');
      }
      // The fresh result is kept also when the release is refused: the refusal is thrown after the commit. Check,
      // comparison and release are one synchronous transaction: no re-check can come between them.
      const outcome = db.transaction(
        ():
          | { released: JobRecord; runout: RunoutForecast[] }
          | { blocked: JobRecord }
          | { changed: ReleaseChangedReason; job: JobRecord }
          | { unacknowledged: RunoutForecast[] } => {
          const job = mustFind(id);
          if (!check) return { released: store(job, allowed(releaseRule(core(job)))), runout: [] };
          const checked = recheck(job, check);
          if (checked.preflight !== 'passed') return { blocked: checked };
          // The person releases what they saw (`seen`, always given with `check`): the fresh result must still stand
          // for it – and a job without a result had nothing to see. A mapping that changed with this very check is
          // another mapping than the one seen, so no comparison with the kept mapping is needed beside it.
          let changed: ReleaseChangedReason | 'current' = 'current';
          if (seen !== undefined) {
            changed =
              job.preflightResult === null ? 'not_checked' : compareSeen(seen, jobFingerprintSource(checked));
          }
          if (changed !== 'current') return { changed, job: checked };
          // The run-out prompt comes last, once everything else stands: what the person confirms is what is released.
          // It reads the queue as it is inside this transaction and never changes the state machine's way.
          const runout =
            options.runout && checked.status === 'QUEUED'
              ? options.runout.forecast(checked, listOpenJobs(db, corrupt))
              : [];
          if (runout.length > 0 && options.runout?.acknowledged === false) return { unacknowledged: runout };
          const releasing =
            options.powerOffAfter === undefined
              ? checked
              : { ...checked, powerOffAfter: options.powerOffAfter };
          return { released: store(releasing, allowed(releaseRule(core(checked)))), runout };
        },
      );
      if ('blocked' in outcome) throw preflightNotPassed(outcome.blocked.preflightResult);
      if ('changed' in outcome) throw new ReleaseChangedError(outcome.changed, outcome.job);
      if ('unacknowledged' in outcome) throw new RunoutUnacknowledgedError(outcome.unacknowledged);
      for (const forecast of outcome.runout) {
        log.info('Released a job expected to empty a spool', {
          job: id,
          slot: targetKey(forecast.target),
          needed_grams: forecast.needed_grams,
          ahead_grams: forecast.ahead_grams,
          remaining_grams: forecast.remaining_grams,
          estimated: forecast.estimated,
          tight: forecast.tight === true,
          acknowledged: options.runout?.acknowledged ?? null,
        });
      }
      return outcome.released;
    },

    checkPreflight: (id, check) => db.transaction(() => recheck(mustFind(id), check)),

    edit: (id, change, check) =>
      db.transaction(() => {
        const job = onHold(mustFind(id));
        const spools = change.filamentSpools ?? [];
        const chosen = new Set(spools.map((spool) => spool.filament_id));
        const overrides =
          change.filamentOverrides ?? job.filamentOverrides.filter((slot) => !chosen.has(slot.filament_id));
        // The filaments the print uses, as the pre-flight counts them (one of 0 g is padded as unused there).
        const used = new Set(job.filaments.filter(isFilamentUsed).map((filament) => filament.id));
        const seen = new Set<number>();
        for (const { filament_id: filamentId } of overrides) {
          if (!used.has(filamentId)) throw validationError((m) => m.queue.overrideNotUsed(filamentId));
          if (seen.has(filamentId)) throw validationError((m) => m.queue.overrideTwice(filamentId));
          seen.add(filamentId);
        }
        for (const { filament_id: filamentId } of spools) {
          if (!used.has(filamentId)) throw validationError((m) => m.queue.overrideNotUsed(filamentId));
        }
        const twice = spools.find((spool, index) =>
          spools.slice(0, index).some((other) => other.filament_id === spool.filament_id),
        );
        if (twice) throw validationError((m) => m.queue.spoolTwice(twice.filament_id));
        // The pre-flight runs with the change: what the answer shows is what a release would check.
        return recheck(
          {
            ...job,
            filamentOverrides: [...overrides],
            filamentSpools: [
              ...job.filamentSpools.filter((spool) => !chosen.has(spool.filament_id)),
              ...spools,
            ].sort((a, b) => a.filament_id - b.filament_id),
            printOptions: { ...job.printOptions, ...change.printOptions },
          },
          check,
        );
      }),

    linkRequest: (id, requestId) =>
      db.transaction(() => {
        const job = onHold(mustFind(id));
        return store({ ...job, requestId }, core(job));
      }),

    setPowerOffAfter: (id, value) =>
      db.transaction(() => {
        const job = mustFind(id);
        if (isFinal(job.status)) throw conflict((m) => m.queue.powerOffAfterEnded);
        if (job.powerOffAfter === value) return job;
        log.info('Power off after the print changed', { job: job.id, value });
        return store({ ...job, powerOffAfter: value }, core(job));
      }),

    recheckQueued: (check, options = {}) => {
      const checked = db.transaction(() => {
        const queued = listQueuedJobs(db, corrupt);
        const targets = options.onlyPending ? queued.filter((job) => job.preflight === 'pending') : queued;
        return targets.map((job) => recheck(job, check));
      });
      if (checked.length > 0) notify();
      return checked;
    },

    hold: (id) =>
      db.transaction(() => {
        const job = mustFind(id);
        return store(job, allowed(holdRule(core(job))));
      }),

    move: (id, to) =>
      db.transaction(() => {
        const job = mustFind(id);
        allowed(canMove(core(job)));
        const order = listQueuedJobs(db, corrupt).map((queued) => queued.id);
        const from = order.indexOf(id);
        const target = { top: 0, up: from - 1, down: from + 1, bottom: order.length - 1 }[to];
        const index = Math.max(0, Math.min(order.length - 1, target));
        order.splice(from, 1);
        order.splice(index, 0, id);
        setQueueOrder(db, order);
        return mustFind(id);
      }),

    remove: (id) =>
      db.transaction(() => {
        const job = mustFind(id);
        allowed(canDelete(core(job)));
        deleteJob(db, id);
        jobDeleted(job);
        if (job.status === 'QUEUED') closeRanks();
        log.info('Job deleted', { job: id, status: job.status });
      }),

    requeue: (id) =>
      db.transaction(() => {
        const job = mustFind(id);
        // The rule answers with a new job in its first state; the store creates exactly that.
        allowed(requeueRule(core(job)));
        // A new job without its file would only fail at its start (`upload_failed`): refused here, for every caller.
        if (!fileAvailable(job.filePath)) throw conflict((m) => m.queue.fileGone);
        return insertJob(
          db,
          {
            filename: job.filename,
            filePath: job.filePath,
            plate: job.plate,
            requestId: job.requestId,
            requeuedFrom: job.id,
            // Still the job of its request and model file: a later slicing of the model has to find it.
            sliced: job.sliced,
            // And to be printed with the spools chosen for it; its hand-chosen slots were for the slots as they were.
            filamentSpools: job.filamentSpools,
            metadata: {
              thumbnailPath: job.thumbnailPath,
              picture: job.picture,
              estimatedTimeSeconds: job.estimatedTimeSeconds,
              weightGrams: job.weightGrams,
              plateType: job.plateType,
              nozzleDiameter: job.nozzleDiameter,
              nozzleFlow: job.nozzleFlow,
              printerModelId: job.printerModelId,
              printerModel: job.printerModel,
              md5: job.md5,
              filaments: job.filaments,
              objects: job.objects,
            },
          },
          now(),
        );
      }),

    cancel: (id) =>
      db.transaction(() => {
        const job = mustFind(id);
        if (!isActive(job.status)) throw conflict((m) => m.queue.notCancellable);
        return apply(job, { type: 'cancel' });
      }),

    confirmPlate: (outcome) =>
      db.transaction(() => {
        const active = findActiveJob(db, corrupt);
        const result = confirmPlateRule(view, active ? core(active) : null);
        if (!result.ok)
          throw conflict((m: ApiMessages) => m.queue.plateRefusals[result.refusal as PlateRefusal]);

        // The outcome belongs to the job whose print was on the plate. It is asked once.
        const before = readPlate(db);
        const last = before.lastJobId === null ? undefined : findJob(db, before.lastJobId, corrupt);
        if (outcome && last && isFinal(last.status)) {
          const saved = saveJob(db, { ...last, outcome }, now());
          jobSaved(last, saved);
        }
        return setPlate(result.value, null);
      }),

    setPlateType: (type) =>
      db.transaction(() => {
        const before = readPlate(db);
        if (before.type === type) return before;
        // Setting the plate type never confirms the plate and never revokes a clear confirmation (docs/QUEUE.md).
        const after: PlateRecord = { ...before, type };
        savePlate(db, after);
        log.info('Plate type changed', { from: before.type, to: after.type });
        return after;
      }),

    setPreflight: (id, preflight, printMapping = null) =>
      db.transaction(() => {
        const job = mustFind(id);
        const kept = keepPreflight(job, preflight, printMapping, null);
        if (!kept) throw new Error(`Job ${id} is ${job.status}: a pre-flight result is for a queued job`);
        return kept;
      }),

    printerObserved: (observation) =>
      db.transaction(() => {
        const active = findActiveJob(db, corrupt);
        const plate = readPlate(db);
        const observed = observe(view, observation, plate.state, active ? core(active) : null);
        view = observed.view;
        const step = active ? afterFailureWait(active, observed.jobEvent, observation) : null;

        // A print that no job of the queue started: the plate is occupied, and no job is asked about later. A print
        // that follows the failure of the active job's print before its code came is no job's either.
        const printing = view.connected && (view.activity === 'printing' || view.activity === 'paused');
        const foreign = printing && (!active || active.status === 'UPLOADING' || step?.movedOn === true);
        setPlate(observed.plate, foreign ? null : undefined);

        if (active && step) {
          // The printer's code of the print is kept with the job (print-error.ts): it may be gone from the printer by
          // the time anyone asks why the job failed. A look after the printer moved on is about something else. A
          // failure that waited for its code ends when it was first seen.
          const kept = step.movedOn ? {} : printErrorAfterLook(active, step.event, observation);
          apply({ ...active, ...kept, finishedAt: active.finishedAt ?? step.finishedAt }, step.event);
        }
      }),

    beginStart: () =>
      db.transaction(() => {
        const decision = currentDecision();
        if (decision.action === 'wait') return { waiting: decision };
        return { started: apply(mustFind(decision.jobId), { type: 'begin_start' }) };
      }),

    startAborted: (id, reason, details = {}) =>
      db.transaction(() => {
        const job = mustFind(id);
        const preflight = details.preflight;
        const withDetails: JobRecord = {
          ...job,
          remoteName: details.remoteName ?? job.remoteName,
          ...(preflight
            ? { preflight: preflight.status, preflightResult: storedResult(preflight, now()) }
            : {}),
        };
        return apply(withDetails, { type: 'start_aborted', reason });
      }),

    startSent: (id, printRef, remoteName = null, warnings = []) =>
      db.transaction(() => {
        const before = mustFind(id);
        const job = apply(
          {
            ...before,
            remoteName: remoteName ?? before.remoteName,
            preflightResult: withStartWarnings(before, warnings, now()),
          },
          { type: 'start_sent', printRef },
        );
        setPlate(PLATE_AFTER_START_SENT, job.id);
        return job;
      }),

    startTimedOut: (id) => db.transaction(() => apply(mustFind(id), { type: 'start_timed_out' })),

    fillNozzleFlow: (id, flow) => fillNozzleFlow(db, id, flow, now()),
    setPicture: (filePath, plate, thumbnailPath) => setPicture(db, filePath, plate, thumbnailPath, now()),
  };

  // Every change is told to the listeners once its transaction is over (reading is not a change).
  const MUTATIONS = [
    'add',
    'addReplacing',
    'release',
    'checkPreflight',
    'edit',
    'linkRequest',
    'setPowerOffAfter',
    'hold',
    'move',
    'remove',
    'requeue',
    'cancel',
    'confirmPlate',
    'setPlateType',
    'setPreflight',
    'printerObserved',
    'beginStart',
    'startAborted',
    'startSent',
    'startTimedOut',
    'fillNozzleFlow',
    'setPicture',
  ] as const satisfies readonly (keyof QueueService)[];
  const notified: Record<string, unknown> = { ...service };
  for (const name of MUTATIONS) notified[name] = changing(service[name] as (...args: unknown[]) => unknown);
  return notified as QueueService;
}

type PlateRefusal = keyof ApiMessages['queue']['plateRefusals'];
