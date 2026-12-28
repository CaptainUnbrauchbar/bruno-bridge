// A slicing as the API and the live feed show it: the stored record with its texts in a language.

import { API_MESSAGES, type ApiMessages } from '../../shared/i18n/api/index.ts';
import type { Language } from '../../shared/i18n/core.ts';
import {
  SLICING_MAX_MODEL_BYTES,
  SLICING_REPLACED_KEPT_REASONS,
  type Slicing,
  type SlicingResult,
  type SlicingUsedFilament,
} from '../../shared/slicing.ts';
import type { LiveSlicingSource } from '../printer/live.ts';
import type { SlicingService } from './service.ts';
import type { SlicingRecord, StoredError, StoredResult, StoredWarning } from './store.ts';

/**
 * Every filament of a slicing with its figures. A row from before 3MF projects has the one it was sliced with, and all
 * of the grams are its own.
 */
export function filamentsOf(record: SlicingRecord): SlicingUsedFilament[] {
  const { params, result } = record;
  const filaments =
    params.filaments ??
    (params.filament
      ? [{ ...params.filament, colours: [], spool_id: params.spoolId, target: params.target }]
      : []);
  return filaments.map((filament, index) => ({
    ...filament,
    grams:
      result?.filaments?.[index]?.grams ?? (filaments.length === 1 ? (result?.filament_grams ?? null) : null),
    purged_grams: result?.filaments?.[index]?.purged_grams ?? null,
  }));
}

/** The limit for a model as the text names it: whole megabytes. */
const MAX_MODEL_MB = String(Math.floor(SLICING_MAX_MODEL_BYTES / (1024 * 1024)));

export function errorText(error: StoredError, m: ApiMessages): string {
  if (error.code === 'colours_lost')
    return m.slicing.failures.colours_lost(/^[\d, ]+$/.test(error.detail ?? '') ? error.detail : null);
  if (error.code === 'copies_do_not_fit') {
    // Kept as "how many fit of how many", with "pieces" when there were several models.
    const [, fit = null, asked = '', several] = /^(\d+) of (\d+)( pieces)?$/.exec(error.detail ?? '') ?? [];
    return fit !== null && several
      ? m.slicing.failures.pieces_do_not_fit(fit, asked)
      : m.slicing.failures.copies_do_not_fit(fit, asked);
  }
  const text = m.slicing.failures[error.code];
  return typeof text === 'function' ? text(MAX_MODEL_MB) : text;
}

export function warningText(warning: StoredWarning, m: ApiMessages): string {
  const texts = m.slicing.warnings;
  if (warning.code === 'filament_preset_fallback') {
    // Kept as "the preset tried → the preset used".
    const [tried = '', used = ''] = (warning.detail ?? '').split(' → ');
    return texts.filament_preset_fallback(tried, used);
  }
  if (warning.code === 'filament_preset_unverified')
    return texts.filament_preset_unverified(warning.detail ?? '');
  if (warning.code === 'slicer_warning') return texts.slicer_warning(warning.detail ?? '');
  if (warning.code === 'replaced_job_kept') {
    const reason = SLICING_REPLACED_KEPT_REASONS.find((known) => known === warning.detail);
    return texts.replaced_job_kept[reason ?? ('unknown' satisfies keyof typeof texts.replaced_job_kept)];
  }
  return texts[warning.code];
}

/** The figures of the whole print, without those per filament. */
export function figuresOf(result: StoredResult): Omit<SlicingResult, 'preview'> {
  const { filaments: _filaments, filament_changes: _changes, ...figures } = result;
  return figures;
}

/**
 * `jobExists`: whether the job a finished slicing became is still in the queue; a deleted one is no `job_id` any
 * more.
 */
export function serializeSlicing(
  record: SlicingRecord,
  m: ApiMessages,
  jobExists: (id: number) => boolean,
): Slicing {
  const { params } = record;
  return {
    id: record.id,
    request_id: record.requestId,
    file_id: record.fileId,
    filename: record.filename,
    plate: record.plate,
    status: record.status,
    status_since: record.statusSince,
    created_at: record.createdAt,
    ended_at: record.endedAt,
    profile: params.profile,
    // Before the nozzle was taken from the printer every slicing was for the 0.4 mm standard one.
    nozzle: params.nozzle ?? { diameter_mm: 0.4, flow: 'standard' },
    target: params.target,
    spool_id: params.spoolId,
    origin: record.origin,
    filament: params.filament,
    filaments: filamentsOf(record),
    filament_changes: record.result?.filament_changes ?? null,
    rotate: params.rotate,
    orient: params.orient,
    copies: params.copies ?? 1,
    others: params.others ?? [],
    plate_type: params.plateType,
    replaces_job_id: params.replacesJobId ?? null,
    fetched_bytes: record.fetchedBytes,
    total_bytes: record.totalBytes,
    error: record.error
      ? {
          code: record.error.code,
          message: errorText(record.error, m),
          detail: record.error.detail,
          exit_code: record.error.exitCode,
        }
      : null,
    warnings: record.warnings.map((warning) => ({
      code: warning.code,
      message: warningText(warning, m),
      detail: warning.detail,
    })),
    job_id: record.jobId !== null && jobExists(record.jobId) ? record.jobId : null,
    result: record.result ? { ...figuresOf(record.result), preview: record.previewPath !== null } : null,
  };
}

/** The slicings as the live feed sends them: each in the language of the client it goes to. */
export function slicingLiveSource(
  slicing: Pick<SlicingService, 'active' | 'subscribe' | 'jobExists'>,
  defaultLanguage: Language,
): LiveSlicingSource {
  const shown = (record: SlicingRecord) => (language: Language | undefined) =>
    serializeSlicing(record, API_MESSAGES[language ?? defaultLanguage], (id) => slicing.jobExists(id));
  return {
    active(language) {
      const record = slicing.active();
      return record ? shown(record)(language) : null;
    },
    subscribe: (listener) => slicing.subscribe((record) => listener(shown(record))),
  };
}
