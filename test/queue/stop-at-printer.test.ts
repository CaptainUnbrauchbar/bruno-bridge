// A print stopped on the printer's own screen (to-do `stop-at-printer-recorded-failed`): the printer reports it
// `FAILED` at once and names the stop's code only later (about 19 s at the printer, 16 and 6 s in the recordings), so
// the queue waits for the code before it ends the job (failure-end.ts). The job, its print record and its job event
// agree; a failure without the code still ends as failed, after the wait; the plate stays occupied throughout.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobEvents } from '../../src/services/channel/events.ts';
import { createPrintHistory, type PrintHistory } from '../../src/services/history/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createPrinterStateStore, readingOf } from '../../src/services/printer/state.ts';
import { FAIL_CODE_WAIT_MS, failureEnd, STOP_CODE } from '../../src/services/queue/failure-end.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { wirePrinterStoreToQueue } from '../../src/services/queue/wiring.ts';
import type { PrinterReading } from '../../src/shared/printer.ts';
import { capturingLogger } from '../helpers.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

/** `0x0300801E` (a clog) and `0x03008003`, as numbers: codes of a failure, not of a stop. */
const CLOG = 50_364_446;
const FAULT = 50_364_419;

describe('how a print at FAILED ends (failure-end.ts)', () => {
  it('as stopped by the stop’s code, at once or after a while', () => {
    expect(failureEnd(null, STOP_CODE, 0)).toBe('stopped');
    expect(failureEnd(null, STOP_CODE, 19_000)).toBe('stopped');
    // Even with another code before it: the stop's code is never the cause of a failure.
    expect(failureEnd(CLOG, STOP_CODE, 6_000)).toBe('stopped');
  });

  it('as failed by a new code at once, by none once the wait is over', () => {
    expect(failureEnd(null, FAULT, 0)).toBe('failed');
    expect(failureEnd(CLOG, FAULT, 1_000)).toBe('failed');
    expect(failureEnd(null, null, FAIL_CODE_WAIT_MS - 1)).toBe('wait');
    expect(failureEnd(null, 0, FAIL_CODE_WAIT_MS - 1)).toBe('wait');
    expect(failureEnd(null, null, FAIL_CODE_WAIT_MS)).toBe('failed');
  });

  it('waits while the code of before stands: it is no sign of the cause', () => {
    expect(failureEnd(CLOG, CLOG, 10_000)).toBe('wait');
    expect(failureEnd(CLOG, CLOG, FAIL_CODE_WAIT_MS)).toBe('failed');
  });
});

let db: Database;
let queue: QueueService;
let history: PrintHistory;
let unwatch: (() => void) | null;
let clock: number;
let seconds: number;
let reading: PrinterReading;
/** The job events the app would get, by type. */
let sent: string[];

/** A wall clock that moves a second with every reading. */
const now = () =>
  new Date(Date.UTC(2026, 11, 20, 23, 17, 0) + 1000 * seconds++).toISOString().replace('.000', '');

/** A start of the bridge as `src/index.ts` makes it: the print records, the job events, then the queue. */
function open(log = silentLogger): void {
  unwatch?.();
  history = createPrintHistory({ db, log, now });
  const events = createJobEvents({
    db,
    log,
    outbox: {
      enqueue: (entry) => {
        sent.push(entry.kind);
        return entry.id ?? '';
      },
      lost: () => undefined,
    },
    recordOf: (jobId) => history.byJob(jobId),
    now,
  });
  queue = createQueueService({
    db,
    log,
    now,
    onJobSaved: (before, after) => {
      history.jobSaved(before, after);
      events.jobSaved(before, after);
    },
  });
  unwatch = history.watch({ queue, reading: () => reading, foreignPrints: true });
}

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  clock = 0;
  seconds = 0;
  sent = [];
  reading = emptyReading(null);
  unwatch = null;
  open();
});

afterEach(() => {
  unwatch?.();
  db.close();
});

/** The printer reports a state `afterMs` after the last report, with its code and how far the print got. */
function report(
  gcodeState: string,
  options: { printError?: number | null; percent?: number; printRef?: string | null; afterMs?: number } = {},
): void {
  const afterMs = options.afterMs ?? 1000;
  clock += afterMs;
  seconds += Math.floor(afterMs / 1000) - 1;
  const printError = options.printError ?? null;
  reading = {
    ...reading,
    print_error: printError,
    job:
      options.percent === undefined
        ? reading.job
        : {
            name: 'bracket',
            plate: 1,
            progress_percent: options.percent,
            layer_current: null,
            layer_total: null,
            remaining_minutes: null,
            started_at: null,
          },
  };
  const printRef = options.printRef === undefined ? 'ref' : options.printRef;
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef, printError });
}

/** A job of request 7 that prints as `ref`, at 40 %. */
function printing(): number {
  report('IDLE', { printRef: null });
  queue.confirmPlate();
  const job = queue.add({ filename: 'bracket.gcode.3mf', filePath: 'files/b.3mf', plate: 1, requestId: 7 });
  queue.setPreflight(job.id, 'passed');
  queue.release(job.id);
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error('nothing started');
  queue.startSent(job.id, 'ref');
  report('RUNNING', { percent: 40 });
  expect(queue.job(job.id).status).toBe('PRINTING');
  return job.id;
}

const ends = () => sent.filter((kind) => kind !== 'job_started');

describe('a print stopped on the printer’s screen', () => {
  it('ends cancelled when the stop’s code comes about 19 s after FAILED: job, record and event agree', () => {
    const id = printing();
    report('FAILED', { afterMs: 2_300 });
    const failedAt = now();

    // Until the code comes the job is what it was: active, the plate occupied, nothing starts.
    report('FAILED', { afterMs: 15_000 });
    expect(queue.job(id)).toMatchObject({ status: 'PRINTING', finishedAt: null });
    expect(history.byJob(id)?.result).toBeNull();
    expect(ends()).toEqual([]);
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'job_active' });

    // The heaters go off, the progress drops to 0 and the code names the stop.
    report('FAILED', { afterMs: 4_000, printError: STOP_CODE, percent: 0 });

    const job = queue.job(id);
    expect(job).toMatchObject({ status: 'CANCELLED', failureReason: null, printError: null });
    // It ended when the printer first reported it, not when the code came.
    expect(Date.parse(job.finishedAt ?? '')).toBeLessThan(Date.parse(failedAt));
    expect(history.byJob(id)).toMatchObject({
      result: 'cancelled',
      failure_reason: null,
      progress_percent: 40,
      finished_at: job.finishedAt,
    });
    expect(ends()).toEqual(['job_cancelled']);
    // Only a person clears the plate.
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: id });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_occupied' });
  });

  it('ends cancelled when the code of a pause stands at FAILED before the stop’s code comes', () => {
    const id = printing();
    report('PAUSE', { printError: CLOG });
    report('FAILED', { printError: CLOG });
    report('FAILED', { printError: CLOG, afterMs: 6_000 });
    expect(queue.job(id).status).toBe('PAUSED');
    report('FAILED', { printError: STOP_CODE, afterMs: 10_000 });

    expect(queue.job(id)).toMatchObject({ status: 'CANCELLED', printError: null });
    expect(ends()).toEqual(['job_cancelled']);
  });

  it('ends a bridge cancel as cancelled at once, without waiting for the code', () => {
    const id = printing();
    queue.cancel(id);
    report('FAILED');

    expect(queue.job(id).status).toBe('CANCELLED');
    expect(history.byJob(id)?.result).toBe('cancelled');
    expect(ends()).toEqual(['job_cancelled']);
  });

  it('ends cancelled when a person cancels through the bridge during the wait', () => {
    const id = printing();
    report('FAILED');
    queue.cancel(id);
    report('FAILED');

    expect(queue.job(id).status).toBe('CANCELLED');
  });
});

describe('a print that failed', () => {
  it('ends failed at once with a new code, which the job keeps', () => {
    const id = printing();
    report('FAILED', { printError: FAULT });

    expect(queue.job(id)).toMatchObject({
      status: 'FAILED',
      failureReason: 'print_failed',
      printError: FAULT,
    });
    expect(history.byJob(id)).toMatchObject({ result: 'failed', failure_reason: 'print_failed' });
    expect(ends()).toEqual(['job_failed']);
  });

  it('ends failed (print_failed) when no code came within the wait, and not before', () => {
    const id = printing();
    report('FAILED');
    report('FAILED', { afterMs: FAIL_CODE_WAIT_MS - 1_000 });
    expect(queue.job(id).status).toBe('PRINTING');

    report('FAILED');
    expect(queue.job(id)).toMatchObject({
      status: 'FAILED',
      failureReason: 'print_failed',
      printError: null,
    });
    expect(history.byJob(id)).toMatchObject({ result: 'failed', failure_reason: 'print_failed' });
    expect(ends()).toEqual(['job_failed']);
    expect(queue.plate().state).toBe('occupied');
  });

  it('ends failed after the wait when the printer was out of sight meanwhile', () => {
    const id = printing();
    report('FAILED');
    clock += FAIL_CODE_WAIT_MS;
    queue.printerObserved({ at: clock, connected: false, gcodeState: null, printRef: null });
    expect(queue.job(id).status).toBe('PRINTING');
    report('FAILED');

    expect(queue.job(id)).toMatchObject({ status: 'FAILED', failureReason: 'print_failed' });
  });

  it('ends failed at once when the printer goes idle before a code came', () => {
    const id = printing();
    report('FAILED');
    report('IDLE', { printRef: null });

    expect(queue.job(id)).toMatchObject({ status: 'FAILED', failureReason: 'print_failed' });
    expect(history.byJob(id)?.result).toBe('failed');
    expect(queue.plate().state).toBe('occupied');
  });

  it('ends failed at once when a print from the screen follows before a code came: that print is no job’s', () => {
    const id = printing();
    report('FAILED');
    report('RUNNING', { printRef: null, percent: 1 });

    expect(queue.job(id)).toMatchObject({ status: 'FAILED', failureReason: 'print_failed' });
    expect(queue.activeJob()).toBeNull();
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: null });
    expect(history.byJob(id)?.result).toBe('failed');
  });
});

describe('a restart of the bridge during the wait', () => {
  it('decides by the code the printer shows at the first look after it: the stop’s', () => {
    const id = printing();
    report('FAILED');
    open();
    expect(queue.job(id).status).toBe('PRINTING');
    report('FAILED', { printError: STOP_CODE, afterMs: 15_000 });

    expect(queue.job(id).status).toBe('CANCELLED');
    expect(history.byJob(id)?.result).toBe('cancelled');
    expect(ends()).toEqual(['job_cancelled']);
  });

  it('waits again from the first look after it when the printer shows no code yet', () => {
    const { log, lines } = capturingLogger();
    const id = printing();
    report('FAILED');
    open(log);
    report('FAILED', { afterMs: 10_000 });
    report('FAILED', { afterMs: FAIL_CODE_WAIT_MS - 1_000 });
    expect(queue.job(id).status).toBe('PRINTING');
    report('FAILED');

    expect(queue.job(id)).toMatchObject({ status: 'FAILED', failureReason: 'print_failed' });
    expect(lines.map((line) => line.msg)).toContain(
      'The printer reports the print failed; the job waits for its code to tell a stop',
    );
  });
});

describe('the recordings of a stop', () => {
  it.each([
    // The stop's code came 16 s after FAILED, the progress dropped to 0 with it.
    ['pause-resume-stop', 'ID-5', 'cancelled', 33],
    // A start stopped before the first layer: the code 6 s after FAILED.
    ['plate-check', 'ID-6', 'cancelled', 0],
  ])(
    '%s: the job ends cancelled once the code came, not at the first FAILED',
    (label, taskId, result, percent) => {
      const lines = readRecording(recordingFile(label));
      const store = createPrinterStateStore({ kind: 'printer', startedAt: lines[0]?.t ?? '' });
      let at = lines[0]?.t ?? '';
      reading = readingOf(store.state());
      const wiring = wirePrinterStoreToQueue(store, queue, {
        log: silentLogger,
        monotonicMs: () => Date.parse(at),
      });
      // The print records read the printer as the store has it.
      unwatch?.();
      unwatch = history.watch({ queue, reading: () => readingOf(store.state()), foreignPrints: true });
      wiring({ type: 'connected', at });

      let id: number | null = null;
      const statusAtFirstFailure: string[] = [];
      for (const line of lines) {
        if (!line.topic.endsWith('/report')) continue;
        at = line.t;
        wiring({ type: 'message', at, payload: line.payload });
        const view = queue.printerView();
        if (id === null && view?.connected && view.activity === 'ready') {
          // The first fresh look: a person confirms the plate and the queue sends the print the recording shows next.
          queue.confirmPlate();
          const job = queue.add({ filename: 'x.gcode.3mf', filePath: 'files/x.3mf', plate: 1, requestId: 7 });
          queue.setPreflight(job.id, 'passed');
          queue.release(job.id);
          const begun = queue.beginStart();
          if (!('started' in begun)) throw new Error('nothing started');
          queue.startSent(job.id, taskId);
          id = job.id;
        } else if (
          id !== null &&
          view?.gcodeState === 'FAILED' &&
          view.printRef === taskId &&
          statusAtFirstFailure.length === 0
        ) {
          statusAtFirstFailure.push(queue.job(id).status);
        }
      }
      wiring.stop();
      if (id === null) throw new Error('nothing started');

      expect(statusAtFirstFailure).toEqual(['PRINTING']);
      expect(queue.job(id)).toMatchObject({ status: 'CANCELLED', failureReason: null });
      expect(history.byJob(id)).toMatchObject({ result, progress_percent: percent });
      expect(ends()).toEqual(['job_cancelled']);
      expect(queue.plate().state).toBe('occupied');
    },
  );
});
