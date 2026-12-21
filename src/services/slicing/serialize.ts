// A slicing as the API and the live feed show it: the stored record with its texts in a language.

import { API_MESSAGES, type ApiMessages } from '../../shared/i18n/api/index.ts';
import type { Language } from '../../shared/i18n/core.ts';
import {
  SLICING_MAX_MODEL_BYTES,
  SLICING_REPLACED_KEPT_REASONS,
  type Slicing,
} from '../../shared/slicing.ts';
import type { LiveSlicingSource } from '../printer/live.ts';
import type { SlicingService } from './service.ts';
import type { SlicingRecord, StoredError, StoredWarning } from './store.ts';

/** The limit for a model as the text names it: whole megabytes. */
const MAX_MODEL_MB = String(Math.floor(SLICING_MAX_MODEL_BYTES / (1024 * 1024)));

export function errorText(error: StoredError, m: ApiMessages): string {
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
  return texts.no_preview;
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
    rotate: params.rotate,
    orient: params.orient,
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
    result: record.result ? { ...record.result, preview: record.previewPath !== null } : null,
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
