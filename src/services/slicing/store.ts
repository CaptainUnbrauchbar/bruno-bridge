// The slicings in the database: the SQL for `slicings` (migration 0022). No rules here – service.ts decides what a
// slicing does next.

import type { Database } from '../../db/database.ts';
import type { PlateType } from '../../shared/plate.ts';
import type { FilamentTarget } from '../../shared/preflight.ts';
import {
  ACTIVE_SLICING_STATUSES,
  type SlicingErrorCode,
  type SlicingOrigin,
  type SlicingFilament,
  type SlicingUsedFilament,
  type SlicingNozzle,
  type SlicingResult,
  type SlicingStatus,
  type SlicingWarningCode,
} from '../../shared/slicing.ts';

/** What was asked for and what the bridge made of it; kept as JSON. */
export type SlicingParams = {
  profile: { id: string; name: string };
  /** The nozzle it is sliced for; not there in rows from before the nozzle was taken from the printer. */
  nozzle?: SlicingNozzle;
  /** The slot the job is given; `null` for a slicing through the app, which names a spool or a material. */
  target: FilamentTarget | null;
  spoolId: number | null;
  /** The first of `filaments`. */
  filament: SlicingFilament | null;
  /** Every filament of the print, in the order of the job's; not there in rows from before 3MF projects. */
  filaments?: Omit<SlicingUsedFilament, 'grams' | 'purged_grams'>[];
  rotate: { x: number; y: number; z: number };
  orient: boolean;
  plateType: PlateType;
  /** The job the result is to replace in the queue; not there in rows from before it could be asked for. */
  replacesJobId?: number | null;
};

export type StoredError = { code: SlicingErrorCode; detail: string | null; exitCode: number | null };
export type StoredWarning = { code: SlicingWarningCode; detail: string | null };
/** The figures of a result; whether a preview exists is the row's `previewPath`. */
export type StoredResult = Omit<SlicingResult, 'preview'> & {
  /** Per filament of `SlicingParams.filaments`; not there in rows from before 3MF projects. */
  filaments?: { grams: number | null; purged_grams: number | null }[];
  filament_changes?: number | null;
};

export type SlicingRecord = {
  id: string;
  requestId: number;
  fileId: number;
  filename: string | null;
  /** The plate of a 3MF project (migration 0027); `null` for an STL. */
  plate: number | null;
  status: SlicingStatus;
  statusSince: string;
  createdAt: string;
  endedAt: string | null;
  params: SlicingParams;
  fetchedBytes: number | null;
  totalBytes: number | null;
  error: StoredError | null;
  warnings: StoredWarning[];
  result: StoredResult | null;
  jobId: number | null;
  /** The job it added to the queue, from the moment the job is there (migration 0026); `jobId` only once `done`. */
  importedJobId: number | null;
  /** Relative to the data folder. */
  previewPath: string | null;
  origin: SlicingOrigin;
  /** The app's id of a slicing through the app (migration 0025). */
  appSlicingId: string | null;
  requestedBy: number | null;
  /** When its end went into the outbox (`slicing_ended`). */
  reportedAt: string | null;
};

type Row = {
  id: string;
  request_id: number;
  file_id: number;
  filename: string | null;
  plate: number | null;
  status: SlicingStatus;
  status_since: string;
  created_at: string;
  ended_at: string | null;
  params_json: string;
  fetched_bytes: number | null;
  total_bytes: number | null;
  error_json: string | null;
  warnings_json: string;
  result_json: string | null;
  job_id: number | null;
  preview_path: string | null;
  origin: SlicingOrigin;
  app_slicing_id: string | null;
  requested_by: number | null;
  reported_at: string | null;
  imported_job_id: number | null;
};

const SELECT =
  'SELECT id, request_id, file_id, filename, status, status_since, created_at, ended_at, params_json, ' +
  'fetched_bytes, total_bytes, error_json, warnings_json, result_json, job_id, preview_path, origin, app_slicing_id, ' +
  'requested_by, reported_at, imported_job_id, plate FROM slicings';

const ACTIVE = ACTIVE_SLICING_STATUSES.map((status) => `'${status}'`).join(', ');

/**
 * Slicings of the same plate, by its number twice. No plate on either side is any: an STL has none, and a start that
 * names none is of a project with one plate only.
 */
const SAME_PLATE = '(? IS NULL OR plate IS NULL OR plate = ?)';

/** A stored JSON value, or `fallback` for one that cannot be read: a damaged row never stops the list. */
function json<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

const NO_PARAMS: SlicingParams = {
  profile: { id: '', name: '' },
  target: { kind: 'external' },
  spoolId: null,
  filament: null,
  rotate: { x: 0, y: 0, z: 0 },
  orient: false,
  plateType: 'textured_plate',
};

function toRecord(row: Row): SlicingRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    fileId: row.file_id,
    filename: row.filename,
    plate: row.plate,
    status: row.status,
    statusSince: row.status_since,
    createdAt: row.created_at,
    endedAt: row.ended_at,
    params: json<SlicingParams>(row.params_json, NO_PARAMS),
    fetchedBytes: row.fetched_bytes,
    totalBytes: row.total_bytes,
    error: json<StoredError | null>(row.error_json, null),
    warnings: json<StoredWarning[]>(row.warnings_json, []),
    result: json<StoredResult | null>(row.result_json, null),
    jobId: row.job_id,
    previewPath: row.preview_path,
    origin: row.origin,
    appSlicingId: row.app_slicing_id,
    requestedBy: row.requested_by,
    reportedAt: row.reported_at,
    importedJobId: row.imported_job_id,
  };
}

export type SlicingStore = ReturnType<typeof createSlicingStore>;

export function createSlicingStore(db: Database) {
  const find = (id: string) => {
    const row = db.get<Row>(`${SELECT} WHERE id = ?`, id);
    return row ? toRecord(row) : null;
  };

  return {
    find,

    /** The newest first; with `requestId`, only that request's. */
    list(options: { requestId?: number; limit: number }): SlicingRecord[] {
      const rows =
        options.requestId === undefined
          ? db.all<Row>(`${SELECT} ORDER BY created_at DESC, rowid DESC LIMIT ?`, options.limit)
          : db.all<Row>(
              `${SELECT} WHERE request_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
              options.requestId,
              options.limit,
            );
      return rows.map(toRecord);
    },

    /** The slicing under way, if there is one. */
    active(): SlicingRecord | null {
      const row = db.get<Row>(`${SELECT} WHERE status IN (${ACTIVE}) LIMIT 1`);
      return row ? toRecord(row) : null;
    },

    /**
     * Whether a job is the result of a slicing of this request, this model file and this plate, as far as the bridge still
     * knows (it keeps the latest ended slicings): only such a job may be replaced by slicing the model again.
     */
    becameJob(jobId: number, requestId: number, fileId: number, plate: number | null): boolean {
      return (
        db.get<{ found: number }>(
          'SELECT 1 AS found FROM slicings WHERE job_id = ? AND request_id = ? AND file_id = ? ' +
            `AND ${SAME_PLATE} AND status = 'done' LIMIT 1`,
          jobId,
          requestId,
          fileId,
          plate,
          plate,
        ) !== undefined
      );
    },

    /** The jobs slicings of this request, model file and plate became, whoever started them; the newest last. */
    jobsOf(requestId: number, fileId: number, plate: number | null): number[] {
      return db
        .all<{ job_id: number }>(
          'SELECT DISTINCT coalesce(job_id, imported_job_id) AS job_id FROM slicings WHERE request_id = ? ' +
            `AND file_id = ? AND ${SAME_PLATE} AND coalesce(job_id, imported_job_id) IS NOT NULL ORDER BY 1`,
          requestId,
          fileId,
          plate,
          plate,
        )
        .map((row) => row.job_id);
    },

    /** Every slicing under way: more than one only if the rule of the schema were gone. */
    allActive(): SlicingRecord[] {
      return db.all<Row>(`${SELECT} WHERE status IN (${ACTIVE})`).map(toRecord);
    },

    insert(record: SlicingRecord): void {
      db.run(
        'INSERT INTO slicings (id, request_id, file_id, filename, status, status_since, created_at, ended_at, ' +
          'params_json, fetched_bytes, total_bytes, error_json, warnings_json, result_json, job_id, preview_path, ' +
          'origin, app_slicing_id, requested_by, reported_at, imported_job_id, plate) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        record.id,
        record.requestId,
        record.fileId,
        record.filename,
        record.status,
        record.statusSince,
        record.createdAt,
        record.endedAt,
        JSON.stringify(record.params),
        record.fetchedBytes,
        record.totalBytes,
        record.error ? JSON.stringify(record.error) : null,
        JSON.stringify(record.warnings),
        record.result ? JSON.stringify(record.result) : null,
        record.jobId,
        record.previewPath,
        record.origin,
        record.appSlicingId,
        record.requestedBy,
        record.reportedAt,
        record.importedJobId,
        record.plate,
      );
    },

    /** Writes everything of a slicing that can change. */
    save(record: SlicingRecord): void {
      db.run(
        'UPDATE slicings SET filename = ?, status = ?, status_since = ?, ended_at = ?, params_json = ?, ' +
          'fetched_bytes = ?, total_bytes = ?, error_json = ?, warnings_json = ?, result_json = ?, job_id = ?, ' +
          'preview_path = ?, reported_at = ?, imported_job_id = ?, plate = ? WHERE id = ?',
        record.filename,
        record.status,
        record.statusSince,
        record.endedAt,
        JSON.stringify(record.params),
        record.fetchedBytes,
        record.totalBytes,
        record.error ? JSON.stringify(record.error) : null,
        JSON.stringify(record.warnings),
        record.result ? JSON.stringify(record.result) : null,
        record.jobId,
        record.previewPath,
        record.reportedAt,
        record.importedJobId,
        record.plate,
        record.id,
      );
    },

    /** The ended slicings beyond the newest `keep`, oldest first: their rows may go. */
    endedBeyond(keep: number): SlicingRecord[] {
      return db
        .all<Row>(
          `${SELECT} WHERE status NOT IN (${ACTIVE}) ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?`,
          keep,
        )
        .map(toRecord);
    },

    /** A slicing through the app, by the app's id. */
    findByAppId(appSlicingId: string): SlicingRecord | null {
      const row = db.get<Row>(`${SELECT} WHERE app_slicing_id = ?`, appSlicingId);
      return row ? toRecord(row) : null;
    },

    /** Ended slicings through the app whose end is not in the outbox yet (a restart came between). */
    unreported(): SlicingRecord[] {
      return db
        .all<Row>(
          `${SELECT} WHERE origin = 'app' AND reported_at IS NULL AND status NOT IN (${ACTIVE}) ORDER BY created_at`,
        )
        .map(toRecord);
    },

    remove(id: string): void {
      db.run('DELETE FROM slicings WHERE id = ?', id);
    },

    /** The preview files that rows name. */
    previewPaths(): string[] {
      return db
        .all<{ preview_path: string }>('SELECT preview_path FROM slicings WHERE preview_path IS NOT NULL')
        .map((row) => row.preview_path);
    },
  };
}
