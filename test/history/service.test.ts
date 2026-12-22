// The print records (AP-27): a record for every way a job can end, the spools at the start, the outcome given with
// the plate confirmation, progress, a restart in the middle of a print, prints from the printer's screen.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { planUsage } from '../../src/services/channel/bookings.ts';
import { createPrintHistory, type PrintHistory } from '../../src/services/history/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { FAIL_CODE_WAIT_MS } from '../../src/services/queue/failure-end.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createSlotAssignmentStore } from '../../src/services/slots/store.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import {
  PRINT_ERROR_CODES,
  type AmsUnit,
  type PrinterJob,
  type PrinterReading,
} from '../../src/shared/printer.ts';
import type { ParsedFilament } from '../../src/shared/threemf.ts';
import { capturingLogger } from '../helpers.ts';

let db: Database;
let history: PrintHistory;
let queue: QueueService;
let clock: number;
let seconds: number;
let reading: PrinterReading;
let unwatch: (() => void) | null;

/** A wall clock that moves a second with every reading. */
const now = () =>
  new Date(Date.UTC(2026, 11, 18, 10, 0, 0) + 1000 * seconds++).toISOString().replace('.000', '');

/** A start of the bridge: the print records first, then the queue with their hook, as `src/index.ts` does it. */
function open(log: Logger = silentLogger, foreignPrints = true): void {
  unwatch?.();
  history = createPrintHistory({ db, log, now });
  queue = createQueueService({ db, log, now, onJobSaved: history.jobSaved });
  unwatch = history.watch({ queue, reading: () => reading, foreignPrints });
}

const FILAMENTS: ParsedFilament[] = [
  { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFA00', used_grams: 12.5, used_meters: 4.1 },
  { id: 2, type: 'PETG', color_hex: '#1A1A1A', tray_info_idx: null, used_grams: 3.25, used_meters: 1 },
];
/** Filament 1 from AMS 0 slot 2, filament 2 from AMS 0 slot 0. */
const MAPPING: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [2, 0],
  ams_mapping2: [
    { ams_id: 0, slot_id: 2 },
    { ams_id: 0, slot_id: 0 },
  ],
};

function putSpool(amsId: number, trayId: number, spoolId: number, name: string): void {
  db.run(
    'INSERT OR REPLACE INTO spool_copy (app_id, name, quantity_g, updated_at, synced_at) VALUES (?, ?, 800, ?, ?)',
    spoolId,
    name,
    '2026-12-18T09:00:00Z',
    '2026-12-18T09:00:00Z',
  );
  createSlotAssignmentStore(db).put({
    ams_id: amsId,
    tray_id: trayId,
    spool_id: spoolId,
    source: 'manual',
    tray_uuid: null,
    assigned_at: '2026-12-18T09:00:00Z',
    cali_idx: null,
    cali_nozzle: null,
  });
}

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  clock = 0;
  seconds = 0;
  reading = emptyReading(null);
  unwatch = null;
  open();
});

afterEach(() => {
  unwatch?.();
  db.close();
});

/** The printer reports a state, one second after the last report. */
function report(
  gcodeState: string,
  printRef: string | null = 'ref',
  job: Partial<PrinterJob> | null = null,
): void {
  clock += 1000;
  if (job) reading = { ...reading, job: { ...jobReading(), ...job } };
  queue.printerObserved({
    at: clock,
    connected: true,
    gcodeState,
    printRef,
    printError: reading.print_error ?? null,
  });
}

/** The wait for the code of a stop passes on both clocks: the next report at `FAILED` without a code ends as failed. */
function waitForCode(): void {
  clock += FAIL_CODE_WAIT_MS;
  seconds += FAIL_CODE_WAIT_MS / 1000;
}

const jobReading = (): PrinterJob => ({
  name: null,
  plate: null,
  progress_percent: null,
  layer_current: null,
  layer_total: null,
  remaining_minutes: null,
  started_at: null,
});

/** A job that may start, with the plate confirmed clear: added with its file's filaments, passed, released. */
function readyJob(name = 'bracket', requestId: number | null = 17) {
  report('IDLE', null);
  queue.confirmPlate();
  const job = queue.add({
    filename: `${name}.gcode.3mf`,
    filePath: `files/${name}.gcode.3mf`,
    plate: 2,
    requestId,
    metadata: { filaments: FILAMENTS, estimatedTimeSeconds: 3600, weightGrams: 15.75 },
  });
  queue.setPreflight(job.id, 'passed', MAPPING);
  return queue.release(job.id);
}

function beginStart(): number {
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error(`nothing started: ${begun.waiting.reason}`);
  return begun.started.id;
}

function sendStart(): number {
  const id = beginStart();
  queue.startSent(id, 'ref');
  return id;
}

const records = () => history.page(200).records;

describe('a record for every way a job can end', () => {
  const endings: [string, () => number, Record<string, unknown>][] = [
    [
      'a cancelled upload',
      () => {
        const id = beginStart();
        queue.cancel(id);
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: false, started: false },
    ],
    [
      'a restart of the bridge during the upload',
      () => {
        const id = beginStart();
        open();
        return id;
      },
      { result: 'failed', failure_reason: 'bridge_restarted', sent: false, started: false },
    ],
    [
      'a starting print that the printer finished',
      () => {
        const id = sendStart();
        report('FINISH');
        return id;
      },
      { result: 'completed', failure_reason: null, sent: true, started: false },
    ],
    [
      'a starting print that the printer ended as failed',
      () => {
        const id = sendStart();
        report('FAILED');
        waitForCode();
        report('FAILED');
        return id;
      },
      { result: 'failed', failure_reason: 'print_failed', sent: true, started: false },
    ],
    [
      'a starting print cancelled and then ended by the printer',
      () => {
        const id = sendStart();
        queue.cancel(id);
        report('FAILED');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: false },
    ],
    [
      'a start that no report showed in time',
      () => {
        const id = sendStart();
        queue.startTimedOut(id);
        return id;
      },
      { result: 'failed', failure_reason: 'start_timeout', sent: true, started: false },
    ],
    [
      'a start cancelled and then timed out',
      () => {
        const id = sendStart();
        queue.cancel(id);
        queue.startTimedOut(id);
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: false },
    ],
    [
      'a print that the printer finished',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('FINISH');
        return id;
      },
      { result: 'completed', failure_reason: null, sent: true, started: true },
    ],
    [
      'a paused print that the printer ended as failed',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('PAUSE');
        report('FAILED');
        waitForCode();
        report('FAILED');
        return id;
      },
      { result: 'failed', failure_reason: 'print_failed', sent: true, started: true },
    ],
    [
      'a print stopped at the printer’s screen: its code comes about 19 s after FAILED',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('FAILED');
        clock += 18_000;
        seconds += 18;
        reading = { ...reading, print_error: PRINT_ERROR_CODES.STOPPED };
        report('FAILED');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: true },
    ],
    [
      'a print cancelled by a person',
      () => {
        const id = sendStart();
        report('RUNNING');
        queue.cancel(id);
        report('FAILED');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: true },
    ],
    [
      'a print the printer lost',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('IDLE');
        return id;
      },
      { result: 'failed', failure_reason: 'printer_lost_print', sent: true, started: true },
    ],
    [
      'a paused print cancelled and then gone from the printer',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('PAUSE');
        queue.cancel(id);
        report('IDLE');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: true },
    ],
  ];

  it.each(endings)('%s', (_name, run, expected) => {
    readyJob();
    const id = run();

    const job = queue.job(id);
    expect(records()).toHaveLength(1);
    const [record] = records();
    expect(record).toMatchObject({
      source: 'queue',
      job_id: id,
      request_id: 17,
      file_name: 'bracket.gcode.3mf',
      plate: 2,
      result: expected.result,
      failure_reason: expected.failure_reason,
      finished_at: job.finishedAt,
      estimated_time_s: 3600,
      weight_grams: 15.75,
    });
    expect(record?.sent_at !== null).toBe(expected.sent);
    expect(record?.started_at !== null).toBe(expected.started);
    expect(record?.started_at).toBe(job.startedAt);
    expect(record?.duration_s !== null).toBe(expected.started);
  });
});

describe('the record of a queue job', () => {
  it('keeps the grams per filament and the spools in the slots as they were at the start', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    // A spool changes slots during the print: the record keeps the start.
    putSpool(0, 2, 9, 'PLA Matte Grey');
    putSpool(0, 0, 8, 'PETG Black');
    report('RUNNING');
    report('FINISH');

    expect(history.byJob(id)?.filaments).toEqual([
      {
        filament_id: 1,
        type: 'PLA',
        color_hex: '#FFFFFF',
        grams: 12.5,
        meters: 4.1,
        slot: { ams_id: 0, tray_id: 2 },
        spool_id: 7,
        spool_name: 'PLA Basic White',
      },
      {
        filament_id: 2,
        type: 'PETG',
        color_hex: '#1A1A1A',
        grams: 3.25,
        meters: 1,
        slot: { ams_id: 0, tray_id: 0 },
        spool_id: null,
        spool_name: null,
      },
    ]);
  });

  it('names the external holder for a print without the AMS', () => {
    putSpool(255, 254, 5, 'TPU Red');
    report('IDLE', null);
    queue.confirmPlate();
    const job = queue.add({
      filename: 'tpu.gcode.3mf',
      filePath: 'files/tpu.gcode.3mf',
      plate: 1,
      metadata: { filaments: [FILAMENTS[0] as ParsedFilament] },
    });
    queue.setPreflight(job.id, 'passed', {
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
    queue.release(job.id);
    const id = sendStart();

    expect(history.byJob(id)?.filaments[0]).toMatchObject({
      slot: { ams_id: 255, tray_id: 254 },
      spool_id: 5,
      spool_name: 'TPU Red',
    });
  });

  it('runs from the sent start command, open until the print ends', () => {
    readyJob();
    const id = sendStart();

    expect(history.byJob(id)).toMatchObject({ result: null, finished_at: null, started_at: null });
    report('RUNNING');
    const started = queue.job(id).startedAt;
    expect(history.byJob(id)).toMatchObject({ result: null, started_at: started });
  });

  it('is not begun by a start that failed before the send; the start afterwards begins one', () => {
    readyJob();
    const first = beginStart();
    queue.startAborted(first, 'upload_failed');

    expect(records()).toEqual([]);
    queue.release(first);
    expect(sendStart()).toBe(first);
    expect(records()).toHaveLength(1);
  });

  it('takes the outcome a person gives with the plate confirmation, later than the end', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING');
    report('FINISH');
    expect(history.byJob(id)).toMatchObject({ result: 'completed', outcome: null, outcome_at: null });

    queue.confirmPlate('bad');

    expect(history.byJob(id)).toMatchObject({ result: 'completed', outcome: 'bad' });
    expect(history.byJob(id)?.outcome_at).not.toBeNull();
  });

  it('keeps how far a cancelled print got, and a completed one at 100 %', () => {
    readyJob('a');
    const cancelled = sendStart();
    report('RUNNING', 'ref', { progress_percent: 12, layer_current: 5, layer_total: 120 });
    report('RUNNING', 'ref', { progress_percent: 40, layer_current: 48, layer_total: 120 });
    queue.cancel(cancelled);
    // The printer's report after the stop says nothing about how far it got.
    report('FAILED', 'ref', { progress_percent: 0, layer_current: 0 });

    expect(history.byJob(cancelled)).toMatchObject({
      result: 'cancelled',
      progress_percent: 40,
      layer_current: 48,
      layer_total: 120,
    });

    report('FAILED', null);
    queue.confirmPlate();
    readyJob('b');
    const completed = sendStart();
    report('RUNNING', 'ref', { progress_percent: 97, layer_current: 118, layer_total: 120 });
    report('FINISH');
    expect(history.byJob(completed)).toMatchObject({
      result: 'completed',
      progress_percent: 100,
      layer_current: 120,
      layer_total: 120,
    });
  });

  it('keeps the highest progress and layer reported, also when a stop reports lower ones', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 40, layer_current: 48, layer_total: 120 });
    report('PAUSE', 'ref', { progress_percent: 10, layer_current: 5 });

    expect(history.byJob(id)).toMatchObject({ progress_percent: 40, layer_current: 48, layer_total: 120 });
    report('RUNNING', 'ref', { progress_percent: 60, layer_current: 70 });
    expect(history.byJob(id)).toMatchObject({ progress_percent: 60, layer_current: 70 });
  });

  it('survives a restart of the bridge in the middle of a print', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 30, layer_current: 20, layer_total: 100 });
    const startedAt = queue.job(id).startedAt;

    open();
    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({ result: null, started_at: startedAt, progress_percent: 30 });

    report('RUNNING', 'ref', { progress_percent: 55, layer_current: 60 });
    report('FINISH');

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'completed',
      started_at: startedAt,
      progress_percent: 100,
      layer_current: 100,
    });
    expect(history.byJob(id)?.duration_s).toBeGreaterThan(0);
  });

  it('stays when its job is deleted', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING');
    report('FINISH');
    queue.remove(id);

    expect(history.byJob(id)).toMatchObject({ job_id: id, result: 'completed' });
  });

  it('never stands in the way of the queue: a record that cannot be written is logged and left out', () => {
    const { log, lines } = capturingLogger();
    open(log);
    readyJob();
    db.exec('DROP TABLE print_records');

    const id = sendStart();
    report('RUNNING');

    expect(queue.job(id).status).toBe('PRINTING');
    expect(queue.plate().state).toBe('occupied');
    expect(lines.some((line) => line.msg === 'A print record could not be written')).toBe(true);
  });
});

describe('the segments of a print (to-do print-multi-spool-runout)', () => {
  /** `[tray, spool, from, to, ended_by]` of a job's segments. */
  const segments = (id: number) =>
    history
      .byJob(id)
      ?.segments.map((s) => [s.slot.tray_id, s.spool_id, s.from_percent, s.to_percent, s.ended_by]);
  /** The spool in a slot changes and the slot assignment tells of it, as `src/index.ts` wires it. */
  function swap(amsId: number, trayId: number, spoolId: number, name: string): void {
    putSpool(amsId, trayId, spoolId, name);
    history.slotsChanged();
  }
  function empty(amsId: number, trayId: number): void {
    createSlotAssignmentStore(db).remove(amsId, trayId);
    history.slotsChanged();
  }
  /** `0700-8011`: the AMS's run-out as `print_error`. */
  const RUNOUT = 0x0700_8011;
  /** The printer pauses for a run-out at the progress it has reached. */
  function runout(percent: number): void {
    reading = { ...reading, state: 'paused', print_error: RUNOUT };
    report('PAUSE', 'ref', { progress_percent: percent });
  }
  function resume(percent: number): void {
    reading = { ...reading, state: 'printing', print_error: null };
    report('RUNNING', 'ref', { progress_percent: percent });
  }

  it('begins with one open segment per slot of the mapping, with the spool at the start', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();

    const begun = history.byJob(id);
    expect(begun?.segments).toEqual([
      {
        slot: { ams_id: 0, tray_id: 2 },
        spool_id: 7,
        spool_name: 'PLA Basic White',
        from_percent: 0,
        to_percent: null,
        from_layer: 0,
        to_layer: null,
        opened_at: begun?.sent_at,
        closed_at: null,
        ended_by: null,
      },
      expect.objectContaining({ slot: { ams_id: 0, tray_id: 0 }, spool_id: null, from_percent: 0 }),
    ]);
    expect(history.printsFrom(0, 2)).toBe(true);
    expect(history.printsFrom(0, 0)).toBe(true);
    expect(history.printsFrom(0, 1)).toBe(false);
    expect(history.printsFrom(255, 254)).toBe(false);
  });

  it('a print without a change keeps its one segment per slot to the end', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 50 });
    history.slotsChanged();
    report('FINISH');

    expect(segments(id)).toEqual([
      [2, 7, 0, null, null],
      [0, null, 0, null, null],
    ]);
    // The print is over: no slot is a print's any more.
    expect(history.printsFrom(0, 2)).toBe(false);
  });

  it('closes a segment at the progress of the moment when the spool of a slot changes', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 40 });
    // The printer has gone on since the queue last looked: the progress is read at the change.
    reading = { ...reading, job: { ...jobReading(), ...reading.job, progress_percent: 62 } };
    swap(0, 2, 9, 'PLA Matte Grey');

    expect(segments(id)).toEqual([
      [2, 7, 0, 62, 'spool_change'],
      [0, null, 0, null, null],
      [2, 9, 62, null, null],
    ]);
    expect(history.byJob(id)).toMatchObject({ progress_percent: 62 });
    expect(history.byJob(id)?.segments.at(-1)).toMatchObject({ spool_name: 'PLA Matte Grey' });
    // The spool at the start stays what it was.
    expect(history.byJob(id)?.filaments[0]).toMatchObject({ spool_id: 7 });
    // Told again without a change: nothing new.
    history.slotsChanged();
    expect(segments(id)).toHaveLength(3);
  });

  it('keeps the layer the print reached at each boundary, for a split by layers', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 46, layer_current: 19, layer_total: 38 });
    swap(0, 2, 9, 'PLA Matte Grey');

    expect(
      history.byJob(id)?.segments.map((s) => [s.slot.tray_id, s.spool_id, s.from_layer, s.to_layer]),
    ).toEqual([
      [2, 7, 0, 19],
      [0, null, 0, null],
      [2, 9, 19, null],
    ]);
  });

  it('a change before the printer shows the print counts from 0 %, whatever the last print left at 100 %', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    report('FINISH', 'old', { progress_percent: 100 });
    report('IDLE', null);
    const id = sendStart();
    // The start command is out, the printer still shows the print before it.
    swap(0, 2, 9, 'PLA Matte Grey');

    expect(segments(id)).toEqual([
      [2, 9, 0, null, null],
      [0, null, 0, null, null],
    ]);
  });

  it('two changes in one slot; a slot that only loses its assignment keeps its segment', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    putSpool(0, 0, 8, 'PETG Black');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 30 });
    swap(0, 2, 9, 'PLA Matte Grey');
    report('RUNNING', 'ref', { progress_percent: 70 });
    swap(0, 2, 11, 'PLA Silk Gold');
    empty(0, 0);
    report('FINISH');

    // Slot 0 was reported empty at 70 %: its spool fed on from the path, nothing says another one came.
    expect(segments(id)).toEqual([
      [2, 7, 0, 30, 'spool_change'],
      [0, 8, 0, null, null],
      [2, 9, 30, 70, 'spool_change'],
      [2, 11, 70, null, null],
    ]);
  });

  it('a spool moved to another slot has left the first; the slot it is named for now had it all along', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 25 });
    // The slot assignment moves the spool: it leaves slot 2.
    swap(0, 0, 7, 'PLA Basic White');

    expect(segments(id)).toEqual([
      [2, 7, 0, 25, 'spool_change'],
      [0, 7, 0, null, null],
      [2, null, 25, null, null],
    ]);
  });

  it('a run-out closes the segment of the slot that ran out, once; another spool begins the next', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    report('IDLE', null);
    queue.confirmPlate();
    const job = queue.add({
      filename: 'one.gcode.3mf',
      filePath: 'files/one.gcode.3mf',
      plate: 1,
      metadata: { filaments: [FILAMENTS[0] as ParsedFilament] },
    });
    queue.setPreflight(job.id, 'passed', {
      use_ams: true,
      ams_mapping: [2],
      ams_mapping2: [{ ams_id: 0, slot_id: 2 }],
    });
    queue.release(job.id);
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 61 });
    runout(62);
    expect(segments(id)).toEqual([
      [2, 7, 0, 62, 'runout'],
      [2, 7, 62, null, null],
    ]);
    // The printer keeps saying so while it waits.
    runout(62);
    runout(62);
    expect(segments(id)).toHaveLength(2);

    // The AMS reports the slot empty, then a person assigns the new spool; the code still shows.
    empty(0, 2);
    swap(0, 2, 9, 'PLA Matte Grey');
    runout(62);
    expect(segments(id)).toEqual([
      [2, 7, 0, 62, 'runout'],
      [2, 9, 62, null, null],
    ]);
    resume(63);
    report('FINISH');
    expect(segments(id)).toEqual([
      [2, 7, 0, 62, 'runout'],
      [2, 9, 62, null, null],
    ]);
  });

  it('a run-out seen only after the AMS emptied the slot marks the segment that ended there', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 62 });
    // The slot goes empty first (the printer names its code a few seconds after the state).
    empty(0, 2);
    reading = {
      ...reading,
      state: 'paused',
      hms: [{ code: '0700-2200-0002-0001', severity: 'serious' }] as PrinterReading['hms'],
    };
    report('PAUSE', 'ref', { progress_percent: 62 });

    expect(segments(id)).toEqual([
      [2, 7, 0, 62, 'runout'],
      [0, null, 0, null, null],
      [2, null, 62, null, null],
    ]);
  });

  it('a pause for anything else, and a run-out of a slot it cannot tell, mark nothing', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    putSpool(0, 0, 8, 'PETG Black');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 30 });
    reading = { ...reading, state: 'paused', print_error: 0x0500_8051 };
    report('PAUSE', 'ref', { progress_percent: 30 });
    // Two slots, a code that names none, nothing that feeds: not marked.
    reading = { ...reading, print_error: RUNOUT };
    report('PAUSE', 'ref', { progress_percent: 30 });

    expect(segments(id)).toEqual([
      [2, 7, 0, null, null],
      [0, 8, 0, null, null],
    ]);
  });

  describe('a spool assigned to a slot without a known spool, after a run-out the bridge did not recognise', () => {
    /** AMS 0 as the reading shows it: slot 2 empty or not, the other slots holding a spool. */
    const ams = (slot2Present: boolean): AmsUnit[] => [
      {
        id: 0,
        trays: [0, 1, 2, 3].map((slot) => ({
          slot,
          present: slot === 2 ? slot2Present : true,
          in_use: false,
        })),
      } as unknown as AmsUnit,
    ];
    /** A pause with a code that is no run-out the bridge knows. */
    const OTHER_PAUSE = 0x0500_8051;
    /** `[spool, grams]` of filament 1's bookings (12.5 g from AMS 0 slot 2). */
    const bookings = (id: number) =>
      planUsage(history.byJob(id)!)
        ?.bookings.filter((b) => b.filament_id === 1)
        .map((b) => [b.spool_id, b.grams]);

    /** An untracked spool feeds slot 2 from the start; at 60 % it runs out, and the printer pauses with its code. */
    function unknownRunout(seenEmpty: boolean): number {
      readyJob();
      const id = sendStart();
      reading = { ...reading, ams: ams(true) };
      report('RUNNING', 'ref', { progress_percent: 30 });
      reading = { ...reading, state: 'paused', print_error: OTHER_PAUSE, ams: ams(!seenEmpty) };
      report('PAUSE', 'ref', { progress_percent: 60 });
      // Spool 9 is pushed in.
      reading = { ...reading, ams: ams(true) };
      report('PAUSE', 'ref', { progress_percent: 60 });
      return id;
    }

    it('assigned in the pause: what the untracked spool printed stays without a spool', () => {
      const id = unknownRunout(true);
      swap(0, 2, 9, 'PLA Matte Grey');
      reading = { ...reading, state: 'printing', print_error: null };
      report('RUNNING', 'ref', { progress_percent: 100 });
      report('FINISH');
      expect(segments(id)).toEqual([
        [2, null, 0, 60, 'runout'],
        [0, null, 0, null, null],
        [2, 9, 60, null, null],
      ]);
      expect(bookings(id)).toEqual([
        [null, 7.5],
        [9, 5],
      ]);
    });

    it('assigned only after the print went on: from where the slot was last seen empty', () => {
      const id = unknownRunout(true);
      reading = { ...reading, state: 'printing', print_error: null };
      report('RUNNING', 'ref', { progress_percent: 70 });
      swap(0, 2, 9, 'PLA Matte Grey');
      report('FINISH');
      expect(segments(id)).toEqual([
        [2, null, 0, 60, 'runout'],
        [0, null, 0, null, null],
        [2, 9, 60, null, null],
      ]);
    });

    it('assigned in a pause in which the slot was not seen empty: from the progress of the pause', () => {
      const id = unknownRunout(false);
      swap(0, 2, 9, 'PLA Matte Grey');
      expect(segments(id)).toEqual([
        [2, null, 0, 60, 'spool_change'],
        [0, null, 0, null, null],
        [2, 9, 60, null, null],
      ]);
    });

    it('assigned while it prints, the slot never seen empty: the spool was there all along', () => {
      readyJob();
      const id = sendStart();
      reading = { ...reading, ams: ams(true) };
      report('RUNNING', 'ref', { progress_percent: 70 });
      swap(0, 2, 9, 'PLA Matte Grey');
      report('FINISH');
      expect(segments(id)).toEqual([
        [2, 9, 0, null, null],
        [0, null, 0, null, null],
      ]);
    });
  });

  describe('the question whether the spool was empty, and another slot that stands in', () => {
    const PLA = { material: 'PLA', filament_id: 'GFL99', color_hex: '#161616FF' };
    const PETG = { material: 'PETG', filament_id: 'GFG99', color_hex: '#FF8800FF' };
    const GONE = { present: false, material: null, filament_id: null, color_hex: null };
    /** The trays of the one AMS, by their slot, and the slot the printer feeds from. */
    function trays(held: Record<number, object>, feeds: number | null): void {
      const unit = {
        id: 0,
        humidity_percent: null,
        temperature: null,
        firmware: null,
        trays: [0, 1, 2, 3].map((slot) => ({
          slot,
          present: true,
          name: null,
          remain_percent: null,
          bambu_spool: false,
          ...PETG,
          ...held[slot],
          in_use: slot === feeds,
        })),
      };
      reading = { ...reading, ams: [unit as AmsUnit] };
    }
    /** A print with filament 1 (12.5 g) from slot 2, spool 7, and filament 2 from slot 0, spool 5, at 40 %. */
    function printing(): number {
      putSpool(0, 2, 7, 'PLA Black');
      putSpool(0, 0, 5, 'PETG Orange');
      putSpool(0, 3, 9, 'PLA Black 2');
      trays({ 2: PLA, 3: PLA }, 2);
      readyJob();
      const id = sendStart();
      reading = { ...reading, state: 'printing' };
      report('RUNNING', 'ref', { progress_percent: 40, layer_current: 10, layer_total: 38 });
      return id;
    }
    const at = (percent: number, layer: number) => ({ progress_percent: percent, layer_current: layer });

    it('keeps what the slots are set to when the print begins', () => {
      const id = printing();
      expect(history.byJob(id)?.segments.map((segment) => segment.setting)).toEqual([PLA, PETG]);
    });

    it('keeps the answer on the record, through a restart, until the print ends', () => {
      const id = printing();
      runout(62);
      const record = history.open();
      if (!record) throw new Error('no open record');
      expect(history.answerRunout(record.id, 0, true)).toBe(true);
      open();
      expect(history.byJob(id)?.segments[0]).toMatchObject({ ended_by: 'runout', empty: true });
      expect(history.answerRunout(record.id, 0, false)).toBe(true);
      expect(history.answerRunout(record.id, 0, false)).toBe(true);
      expect(history.byJob(id)?.segments[0]).toMatchObject({ empty: false });
      expect(history.answerRunout(record.id, 1, true)).toBe(false);
      expect(history.answerRunout(record.id + 1, 0, true)).toBe(false);
      report('FAILED');
      waitForCode();
      report('FAILED');
      expect(history.open()).toBeNull();
      expect(history.answerRunout(record.id, 0, true)).toBe(false);
    });

    it('keeps when the print went on, and takes it back when the printer refuses the resume', () => {
      const id = printing();
      runout(62);
      const first = () => history.byJob(id)?.segments[0];
      expect(first()?.resumed_at).toBeUndefined();
      resume(62);
      const resumedAt = first()?.resumed_at;
      expect(resumedAt).toEqual(expect.any(String));
      runout(62);
      expect(first()?.resumed_at).toBeNull();
      expect(history.byJob(id)?.segments).toHaveLength(3);
      resume(62);
      expect(first()?.resumed_at).not.toBe(resumedAt);
    });

    it('the printer goes on from another slot: the rest is booked to the spool in that one', () => {
      const id = printing();
      trays({ 2: GONE, 3: PLA }, null);
      report('RUNNING', 'ref', at(61, 19));
      empty(0, 2);
      trays({ 2: GONE, 3: PLA }, 3);
      report('RUNNING', 'ref', at(61, 19));
      report('RUNNING', 'ref', at(62, 20));
      expect(history.printsFrom(0, 3)).toBe(false);
      // The third report in a row that names it; the print was at 61 % at the first.
      report('RUNNING', 'ref', at(63, 20));
      expect(history.printsFrom(0, 3)).toBe(true);
      expect(history.printsFrom(0, 2)).toBe(true);
      expect(segments(id)?.filter(([tray]) => tray === 2)).toEqual([
        [2, 7, 0, 61, 'runout'],
        [2, 9, 61, null, null],
      ]);
      // A new spool in the empty slot changes nothing: the print feeds from the other one.
      swap(0, 2, 11, 'PLA Black 3');
      report('RUNNING', 'ref', at(80, 30));
      report('FINISH', 'ref', at(100, 38));
      const record = history.byJob(id);
      if (!record) throw new Error('no record');
      const taken = planUsage(record)?.bookings.filter((booking) => booking.filament_id === 1);
      expect(taken).toEqual([
        expect.objectContaining({ spool_id: 7, slot: { ams_id: 0, tray_id: 2 }, grams: 6.25 }),
        expect.objectContaining({ spool_id: 9, slot: { ams_id: 0, tray_id: 3 }, grams: 6.25 }),
      ]);
      expect(taken?.[0]?.segment).toMatchObject({
        runout: true,
        ran_out: { layer: 19, empty: null, went_on_from: { ams_id: 0, tray_id: 3 } },
      });
    });

    it('another slot named again and again proves nothing while the slot of the print holds its spool', () => {
      const id = printing();
      reading = { ...reading, state: 'paused' };
      report('PAUSE', 'ref', at(61, 19));
      trays({ 2: PLA, 3: PLA }, 3);
      reading = { ...reading, state: 'printing' };
      for (let count = 0; count < 5; count += 1) report('RUNNING', 'ref', at(61 + count, 19));
      expect(segments(id)?.filter(([tray]) => tray === 2)).toEqual([[2, 7, 0, null, null]]);
    });

    it('counts reports, not looks: a change of the queue brings no new one', () => {
      const id = printing();
      empty(0, 2);
      trays({ 2: GONE, 3: PLA }, 3);
      const reported = (seconds: number) => `2026-12-22T14:32:${String(seconds).padStart(2, '0')}.000Z`;
      const say = (seconds: number) => {
        const connection = { reachable: true, since: null, last_report_at: reported(seconds) };
        reading = { ...reading, connection };
        report('RUNNING', 'ref', at(61, 19));
      };
      for (let count = 0; count < 5; count += 1) say(1);
      expect(segments(id)).toHaveLength(2);
      say(2);
      say(3);
      expect(segments(id)).toHaveLength(3);
    });

    it('the spool of the print before, still loaded at the start, is no other slot', () => {
      putSpool(0, 2, 7, 'PLA Black');
      trays({ 2: PLA, 3: PLA }, 3);
      readyJob();
      const id = sendStart();
      reading = { ...reading, state: 'printing' };
      report('RUNNING', 'ref', at(0, 0));
      report('RUNNING', 'ref', at(3, 0));
      expect(segments(id)?.filter(([tray]) => tray === 2)).toEqual([[2, 7, 0, null, null]]);
    });
  });

  it('keeps the segments through a restart of the bridge in the middle of a print', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 30 });
    swap(0, 2, 9, 'PLA Matte Grey');
    const before = history.byJob(id)?.segments;

    open();
    expect(history.byJob(id)?.segments).toEqual(before);
    expect(history.printsFrom(0, 2)).toBe(true);

    report('RUNNING', 'ref', { progress_percent: 80 });
    swap(0, 2, 11, 'PLA Silk Gold');
    report('FINISH');
    expect(segments(id)).toEqual([
      [2, 7, 0, 30, 'spool_change'],
      [0, null, 0, null, null],
      [2, 9, 30, 80, 'spool_change'],
      [2, 11, 80, null, null],
    ]);
  });

  it('a change the bridge did not see – it was down – is found at its start, at the progress it knew', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 30 });

    // The bridge is down: the slot's assignment changes without a word to the print records.
    unwatch?.();
    unwatch = null;
    putSpool(0, 2, 9, 'PLA Matte Grey');
    reading = emptyReading(null);
    open();

    expect(segments(id)).toEqual([
      [2, 7, 0, 30, 'spool_change'],
      [0, null, 0, null, null],
      [2, 9, 30, null, null],
    ]);
  });

  it('a cancelled print keeps its segments as they were; nothing changes them once it ended', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 40 });
    swap(0, 2, 9, 'PLA Matte Grey');
    report('RUNNING', 'ref', { progress_percent: 55 });
    queue.cancel(id);
    report('FAILED', 'ref', { progress_percent: 0 });
    const ended = history.byJob(id)?.segments;

    swap(0, 2, 11, 'PLA Silk Gold');
    expect(history.byJob(id)).toMatchObject({ result: 'cancelled', progress_percent: 55 });
    expect(history.byJob(id)?.segments).toEqual(ended);
    expect(segments(id)).toEqual([
      [2, 7, 0, 40, 'spool_change'],
      [0, null, 0, null, null],
      [2, 9, 40, null, null],
    ]);
  });

  it('the external holder: its spool is followed like any other slot', () => {
    putSpool(255, 254, 5, 'TPU Red');
    report('IDLE', null);
    queue.confirmPlate();
    const job = queue.add({
      filename: 'tpu.gcode.3mf',
      filePath: 'files/tpu.gcode.3mf',
      plate: 1,
      metadata: { filaments: [FILAMENTS[0] as ParsedFilament] },
    });
    queue.setPreflight(job.id, 'passed', {
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
    queue.release(job.id);
    const id = sendStart();
    expect(history.printsFrom(255, 254)).toBe(true);
    report('RUNNING', 'ref', { progress_percent: 50 });
    // No report empties the holder: the run-out is marked, the same spool goes on until another is assigned.
    reading = {
      ...reading,
      state: 'paused',
      hms: [{ code: '07FF-2000-0002-0001', severity: 'serious' }] as PrinterReading['hms'],
    };
    report('PAUSE', 'ref', { progress_percent: 50 });
    swap(255, 254, 6, 'TPU Blue');
    reading = { ...reading, state: 'printing', hms: [] };
    report('RUNNING', 'ref', { progress_percent: 51 });
    report('FINISH');

    expect(history.byJob(id)?.segments.map((s) => [s.slot, s.spool_id, s.from_percent, s.ended_by])).toEqual([
      [{ ams_id: 255, tray_id: 254 }, 5, 0, 'runout'],
      [{ ams_id: 255, tray_id: 254 }, 6, 50, null],
    ]);
  });

  it('a record from before the segments were kept is left alone', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    db.run('UPDATE print_records SET segments_json = NULL WHERE job_id = ?', id);
    report('RUNNING', 'ref', { progress_percent: 40 });
    swap(0, 2, 9, 'PLA Matte Grey');
    report('FINISH');

    expect(history.byJob(id)?.segments).toEqual([]);
    expect(history.printsFrom(0, 2)).toBe(false);
  });

  it('a job that never got its start command and a print from the screen keep none', () => {
    readyJob();
    const id = beginStart();
    queue.cancel(id);
    expect(history.byJob(id)?.segments).toEqual([]);

    report('RUNNING', 'screen', { name: 'benchy', progress_percent: 10 });
    history.slotsChanged();
    expect(records()[0]).toMatchObject({ source: 'printer', segments: [] });
  });

  it('never stands in the way: segments that cannot be written are logged, and the print goes on', () => {
    const { log, lines } = capturingLogger();
    open(log);
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 40 });
    db.exec(`CREATE TRIGGER no_segments BEFORE UPDATE OF segments_json ON print_records
             BEGIN SELECT RAISE(ABORT, 'no segments'); END`);
    swap(0, 2, 9, 'PLA Matte Grey');
    report('FINISH');

    expect(lines.filter((line) => line.level === 'error')).toEqual([
      expect.objectContaining({ msg: 'A print record could not be written', what: 'segments' }),
    ]);
    expect(history.byJob(id)).toMatchObject({ result: 'completed' });
    expect(segments(id)).toEqual([
      [2, 7, 0, null, null],
      [0, null, 0, null, null],
    ]);
  });
});

describe('a start that timed out', () => {
  const printer = { started_at: '2026-12-18T10:05:00Z' };

  it('and never printed: one closed record, failed with start_timeout', () => {
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    report('IDLE', null);

    const job = queue.job(id);
    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'failed',
      failure_reason: 'start_timeout',
      start_timed_out_at: job.finishedAt,
      finished_at: job.finishedAt,
      started_at: null,
    });
  });

  it('and then printed to its end: the job’s record goes on, through a restart, and says how it ended', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    const timedOutAt = queue.job(id).finishedAt;
    report('RUNNING', 'ref', { ...printer, progress_percent: 20, layer_current: 10, layer_total: 100 });

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: null,
      finished_at: null,
      failure_reason: null,
      start_timed_out_at: timedOutAt,
      started_at: '2026-12-18T10:05:00Z',
      progress_percent: 20,
    });
    expect(history.byJob(id)?.filaments[0]).toMatchObject({ spool_id: 7, grams: 12.5 });
    // Its segments go on with it, from 0 %.
    expect(history.byJob(id)?.segments[0]).toMatchObject({ spool_id: 7, from_percent: 0, to_percent: null });

    open();
    report('RUNNING', 'ref', { progress_percent: 80, layer_current: 85 });
    report('FINISH', 'ref');

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'completed',
      failure_reason: null,
      start_timed_out_at: timedOutAt,
      progress_percent: 100,
      layer_current: 100,
    });
    // The queue's rules stand: the job stays as the time limit ended it.
    expect(queue.job(id)).toMatchObject({ status: 'FAILED', failureReason: 'start_timeout' });
  });

  it('and then printed with another spool in the slot than at the timed-out start: that one counts from 0 %', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    // Nobody follows the slots of a record that has ended.
    putSpool(0, 2, 9, 'PLA Matte Grey');
    history.slotsChanged();
    expect(history.byJob(id)?.segments[0]).toMatchObject({ spool_id: 7 });

    report('RUNNING', 'ref', { ...printer, progress_percent: 20 });
    expect(
      history.byJob(id)?.segments.map((s) => [s.slot.tray_id, s.spool_id, s.from_percent, s.to_percent]),
    ).toEqual([
      [2, 9, 0, null],
      [0, null, 0, null],
    ]);
  });

  it('and then printed and failed', () => {
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    report('RUNNING', 'ref', { ...printer, progress_percent: 35 });
    report('FAILED', 'ref');
    waitForCode();
    report('FAILED', 'ref');

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'failed',
      failure_reason: 'print_failed',
      progress_percent: 35,
    });
    expect(history.byJob(id)?.start_timed_out_at).not.toBeNull();
  });

  it.each([
    ['another task_id', 'other'],
    ['no task_id', null],
  ])('leaves a print from the screen right after it its own record (%s)', (_name, printRef) => {
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    report('RUNNING', printRef, { name: 'benchy', progress_percent: 5 });

    expect(records()).toEqual([
      expect.objectContaining({ job_id: null, file_name: 'benchy', result: null, progress_percent: 5 }),
      expect.objectContaining({ job_id: id, result: 'failed', failure_reason: 'start_timeout' }),
    ]);
  });
});

describe('a savepoint of the watch that can neither be released nor undone', () => {
  it('is rolled back where it was opened, logged once, and the queue goes on', () => {
    const { log, lines } = capturingLogger();
    let refuseRelease = false;
    // The connection as the print records see it: RELEASE of their savepoint fails, both times.
    const stubborn: Database = {
      ...db,
      exec: (sql) => {
        if (refuseRelease && sql === 'RELEASE print_record') throw new Error('disk I/O error');
        db.exec(sql);
      },
    };
    unwatch?.();
    history = createPrintHistory({ db: stubborn, log, now });
    queue = createQueueService({ db, log, now, onJobSaved: history.jobSaved });
    unwatch = history.watch({ queue, reading: () => reading, foreignPrints: true });

    const benchy = { name: 'benchy', plate: 1, started_at: '2026-12-18T09:59:00Z' };
    refuseRelease = true;
    report('RUNNING', null, { ...benchy, progress_percent: 10 });
    report('RUNNING', null, { ...benchy, progress_percent: 20 });

    // Nothing is left open: the queue's next change goes through, and so do later records.
    expect(db.inTransaction()).toBe(false);
    expect(
      lines.filter((line) => line.msg === 'A print record left its transaction open; it was rolled back'),
    ).toEqual([expect.objectContaining({ level: 'error', what: 'watch' })]);
    queue.setPlateType('textured_plate');
    expect(queue.plate().type).toBe('textured_plate');
    refuseRelease = false;
    report('RUNNING', null, { ...benchy, progress_percent: 30 });
    expect(records()).toEqual([expect.objectContaining({ file_name: 'benchy', progress_percent: 30 })]);
  });
});

describe('logging', () => {
  it('logs a run of failures of the watch once, and again after one write succeeded', () => {
    const { log, lines } = capturingLogger();
    let broken = true;
    unwatch?.();
    history = createPrintHistory({ db, log, now });
    queue = createQueueService({ db, log, now, onJobSaved: history.jobSaved });
    unwatch = history.watch({
      queue,
      reading: () => {
        if (broken) throw new Error('no reading');
        return reading;
      },
      foreignPrints: true,
    });
    const errors = () => lines.filter((line) => line.msg === 'A print record could not be written');

    for (let i = 0; i < 5; i += 1) report('RUNNING', null);
    expect(errors()).toHaveLength(1);
    broken = false;
    report('RUNNING', null);
    broken = true;
    for (let i = 0; i < 5; i += 1) report('RUNNING', null);
    expect(errors()).toHaveLength(2);
    expect(errors().every((line) => line.what === 'watch')).toBe(true);
  });
});

describe('a print started at the printer’s screen', () => {
  const screenJob = { name: 'benchy', plate: 1, started_at: '2026-12-18T09:59:00Z' };

  it('gets a record without a job, which follows the printer to its end', () => {
    report('RUNNING', null, { ...screenJob, progress_percent: 10, layer_current: 3, layer_total: 50 });

    expect(records()).toEqual([
      expect.objectContaining({
        source: 'printer',
        job_id: null,
        file_name: 'benchy',
        plate: 1,
        started_at: '2026-12-18T09:59:00Z',
        sent_at: null,
        result: null,
        progress_percent: 10,
        filaments: [],
      }),
    ]);

    report('RUNNING', null, { progress_percent: 60, layer_current: 30 });
    report('FINISH', null);

    expect(records()).toEqual([
      expect.objectContaining({
        job_id: null,
        result: 'completed',
        progress_percent: 100,
        layer_current: 50,
      }),
    ]);
  });

  it.each([
    ['stopped at the screen', 'FAILED', PRINT_ERROR_CODES.STOPPED, 'cancelled', null],
    ['failed', 'FAILED', null, 'failed', 'print_failed'],
    ['gone from the printer', 'IDLE', null, 'failed', 'printer_lost_print'],
  ])('ends as %s', (_name, state, printError, result, reason) => {
    report('RUNNING', null, screenJob);
    reading = { ...reading, print_error: printError };
    report(state, null);
    if (state === 'FAILED' && printError === null) {
      // No code yet: the record waits for the code of a stop, then ends as failed.
      expect(records()[0]?.result).toBeNull();
      waitForCode();
      report(state, null);
    }

    expect(records()[0]).toMatchObject({ result, failure_reason: reason });
  });

  it('ends as cancelled when the code of a stop comes during the wait, at the moment the failure was seen', () => {
    report('RUNNING', null, { ...screenJob, progress_percent: 40 });
    report('FAILED', null);
    const failedAt = now();
    seconds += 17;
    report('FAILED', null, { progress_percent: 0 });
    expect(records()[0]?.result).toBeNull();
    reading = { ...reading, print_error: PRINT_ERROR_CODES.STOPPED };
    report('FAILED', null);

    expect(records()[0]).toMatchObject({ result: 'cancelled', failure_reason: null, progress_percent: 40 });
    // It ended at the first look at FAILED, not when the code came.
    expect(Date.parse(records()[0]?.finished_at ?? '')).toBeLessThan(Date.parse(failedAt));
  });

  it('ends as failed when the printer moves on before a code came, and leaves the next print its own record', () => {
    report('RUNNING', null, screenJob);
    report('FAILED', null);
    report('RUNNING', null, { ...screenJob, name: 'cube', started_at: '2026-12-18T10:01:00Z' });

    expect(records()).toEqual([
      expect.objectContaining({ file_name: 'cube', result: null }),
      expect.objectContaining({ file_name: 'benchy', result: 'failed', failure_reason: 'print_failed' }),
    ]);
  });

  it('is followed across a restart of the bridge', () => {
    report('RUNNING', null, screenJob);
    open();
    report('RUNNING', null, { progress_percent: 70 });
    report('FINISH', null);

    expect(records()).toEqual([expect.objectContaining({ job_id: null, result: 'completed' })]);
  });

  it('is not recorded from the replay of a recording', () => {
    open(silentLogger, false);
    report('RUNNING', null, screenJob);

    expect(records()).toEqual([]);
  });

  it('ends unseen when the queue starts a job before its end was seen', () => {
    report('RUNNING', null, screenJob);
    // The watcher misses the end (here: it is gone), and a person confirms the plate (inside `readyJob`).
    unwatch?.();
    readyJob();
    const id = sendStart();

    expect(records()).toEqual([
      expect.objectContaining({ job_id: id, result: null }),
      expect.objectContaining({ job_id: null, result: 'failed', failure_reason: 'printer_lost_print' }),
    ]);
  });
});

describe('the list', () => {
  it('pages newest first with a cursor', () => {
    for (const name of ['a', 'b', 'c']) {
      readyJob(name);
      queue.cancel(beginStart());
    }

    const first = history.page(2);
    expect(first.records.map((record) => record.file_name)).toEqual(['c.gcode.3mf', 'b.gcode.3mf']);
    expect(first.next_before).toBe(first.records[1]?.id);

    const second = history.page(2, first.next_before ?? undefined);
    expect(second.records.map((record) => record.file_name)).toEqual(['a.gcode.3mf']);
    expect(second.next_before).toBeNull();
  });
});
