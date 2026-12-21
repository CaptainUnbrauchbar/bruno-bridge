// The printer status for the camera channel (camera contract 1, section 2.1): the printer's state and the figures
// of the current print as the printer reads now, the bridge's active job and its request, and the colour of the
// spool the printer feeds from. No Hono.

import { isoNow } from '../../lib/time.ts';
import type { PrinterStatus, StatusState } from '../../shared/camera-channel.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import type { JobRecord } from '../queue/store.ts';

/** A report older than this is no live value: the printer counts as `offline`. */
export const STATUS_FRESH_MS = 60_000;

/** The colour of the filament the printer feeds from now, `#RRGGBB` in upper case, or `null`. */
export function feedingColor(reading: PrinterReading): string | null {
  const trays = [
    ...reading.ams.flatMap((unit) => unit.trays),
    ...(reading.external_spool ? [reading.external_spool] : []),
  ];
  const hex = trays.find((tray) => tray.in_use)?.color_hex ?? null;
  return hex && /^#[0-9A-Fa-f]{6}/.test(hex) ? hex.slice(0, 7).toUpperCase() : null;
}

function fresh(reading: PrinterReading, at: number): boolean {
  const last = reading.connection.last_report_at;
  return reading.connection.reachable && last !== null && at - Date.parse(last) <= STATUS_FRESH_MS;
}

/** The status at `at` (milliseconds): from the reading and the queue's active job (`null` when none). */
export function printerStatusOf(reading: PrinterReading, job: JobRecord | null, at: number): PrinterStatus {
  const capturedAt = Math.floor(at / 1000) * 1000;
  const state: StatusState = fresh(reading, at) ? reading.state : 'offline';
  // Figures only of a print the printer shows; a finished one keeps its last values.
  const print = state === 'idle' || state === 'offline' || state === 'unknown' ? null : reading.job;
  const remaining = state === 'finished' ? 0 : (print?.remaining_minutes ?? null);
  return {
    state,
    percent: state === 'finished' ? 100 : (print?.progress_percent ?? null),
    layer: print?.layer_current ?? null,
    total_layers: print?.layer_total ?? null,
    remaining_minutes: remaining,
    expected_end_at:
      remaining === null || state === 'finished' || state === 'failed'
        ? null
        : isoNow(new Date(capturedAt + remaining * 60_000)),
    job_id: job?.id ?? null,
    request_id: job?.requestId ?? null,
    filament_hex: state === 'offline' ? null : feedingColor(reading),
    captured_at: isoNow(new Date(capturedAt)),
  };
}

/** Whether `next` differs from `last` in a field that is sent at once (section 2.1). */
export function changedAtOnce(last: PrinterStatus | null, next: PrinterStatus): boolean {
  return (
    last === null ||
    last.state !== next.state ||
    last.job_id !== next.job_id ||
    last.request_id !== next.request_id ||
    last.filament_hex !== next.filament_hex
  );
}
