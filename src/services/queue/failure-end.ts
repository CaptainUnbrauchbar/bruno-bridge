// How a print the printer reports `FAILED` ended (to-do `stop-at-printer-recorded-failed`): failed, or stopped by a
// person. The printer reports both as `FAILED` and tells them apart only by its code, which comes later than the state:
// after a stop the state is `FAILED` within about 2 s, and `print_error` names the stop's code 50348044 (`0300-400C`)
// only about 19 s later (`docs/HARDWARE.md` of the main repository, "Pause, resume, stop"; the recordings
// `pause-resume-stop` and `plate-check`). A stop on the printer's own screen therefore looks like a failure for the first
// seconds; a stop through the bridge is known by the job's `cancelRequested` and needs no code.
//
// The rule, for a print that shows `FAILED` and was not cancelled through the bridge:
// - The stop's code ends it as stopped (the job CANCELLED, the record `cancelled`).
// - Another code that is new – not the one the print showed before it failed (a pause's code stays a while at `FAILED`)
//   – ends it as failed, with that code.
// - Without a new code it waits, `FAIL_CODE_WAIT_MS` from the first look at `FAILED`, and then ends as failed
//   (`print_failed`), with whatever code was known before.
// The callers keep since when a print waits, and end it as failed at once when the printer moves on during the wait (to
// `IDLE`, another print, a print from the screen): then no code of this print can come any more. Pure; the queue
// (`service.ts`) and the print records (../history/service.ts) apply it, and the notices (../channel/notices.ts) wait
// the same time for the same signs.

import { PRINT_ERROR_CODES } from '../../shared/printer.ts';

/**
 * A failure without a new code ends this long after the printer first reported it, unless the stop's code came first
 * (about 19 s after `FAILED` at the printer; the notices wait the same time).
 */
export const FAIL_CODE_WAIT_MS = 30_000;
/** The printer's code of a stop: "the task was cancelled" (`0300-400C`). */
export const STOP_CODE = PRINT_ERROR_CODES.STOPPED;

/** How a print at `FAILED` ends: `stopped` by a person, `failed`, or not known yet (`wait`). */
export type FailureEnd = 'stopped' | 'failed' | 'wait';

/**
 * How a print at `FAILED` ends, by one look at the printer.
 * - `before`: the code the print showed before it failed, if any (a code that stays is no sign of the cause).
 * - `code`: the look's `print_error`; `null` or 0 when there is none.
 * - `waitedMs`: how long the printer has been seen at `FAILED`, from the first look at it.
 */
export function failureEnd(before: number | null, code: number | null, waitedMs: number): FailureEnd {
  const shown = code !== null && code > 0 ? code : null;
  if (shown === STOP_CODE) return 'stopped';
  if (shown !== null && shown !== before) return 'failed';
  return waitedMs >= FAIL_CODE_WAIT_MS ? 'failed' : 'wait';
}
