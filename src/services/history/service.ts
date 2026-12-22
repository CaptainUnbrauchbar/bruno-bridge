// The print records (AP-27): one record per print, kept in SQLite so that it survives a restart of the bridge. No
// Hono. docs/ARCHITECTURE.md, "Print records".
//
// A queue job's record follows the job's transitions through the queue's hook `onJobSaved`, inside the queue's own
// transaction: it begins when the start command is sent (with the file's grams per filament and the spools in the
// slots of the job's mapping at that moment), takes the moment the printer shows the print, and ends with the job –
// for every way a job can end, also a cancelled upload, which never reached the printer (`sent_at` stays empty). The
// outcome a person gives with the plate confirmation arrives the same way, later.
//
// What the hook cannot tell comes from the queue's subscription, after each change: how far a running print got
// (the highest progress and layer reported, so that a cancelled print can be booked proportionally), the prints
// started at the printer's screen, which no job knows (`job_id` NULL, no file data), and a job's print that the
// printer shows after the queue gave up on its start (`start_timeout`): its record goes on, with the file's
// filaments and the spools at the start, and ends with the printer's state like a print from the screen. The job
// stays FAILED, as the queue's rules say; the history never writes a job. Such a print at `FAILED` waits for the code
// that tells a stop at the screen, by the queue's own rule (../queue/failure-end.ts).
//
// Writing a record never stands in the way of the queue: every write runs in a savepoint of its own, and one that
// fails is undone and logged (once for a run of failures), while the queue's change goes through.
//
// When a record ends – with its job, by the printer's state, or unseen – `onRecordEnded` hears of it inside the same
// savepoint, so that what the print took (AP-34) is booked in the transaction of the end, or not at all.
//
// The segments of a print (./segments.ts, to-do `print-multi-spool-runout`): a job's record begins with one open
// segment per slot its filaments are mapped to, and while it is open another spool assigned to such a slot
// (`slotsChanged`, told by the slot assignment at once) and every pause for a run-out (the watch) closes one and
// opens the next, at the progress the record keeps. They are written to the record each time, so a restart in the
// middle of a print keeps them; the first look after a restart compares them with the slots once more, for a change
// the bridge did not see. An ended record's segments never change.
//
// What a run-out adds (variant B of the owner, 2026-12-22): when the print went on after it, the answer to "was the
// spool empty?" (`answerRunout`, changeable until the print ends), and the printer going on by itself from another slot
// with the same filament (to-do `ams-auto-refill-bookings`): the watch sees another slot feeding in several reports in
// a row, and the rest of the print goes to the spool in that one. How often it was named so far, and which run-out
// codes the printer lists since the last run-out, is kept in memory only: after a restart the count begins again, and
// the codes listed at the first look are taken for old ones. So is what a pause for a run-out was found to be about
// when the slot still holds the spool that came into it since the last one (`heldSince`): the slot may be reported empty
// a moment after the pause, so that takes some reports, and what happens to the slot later in that pause is a person's
// hand.

import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { HistoryPage, PrintRecord, RecordFilament, RecordSegment } from '../../shared/history.ts';
import type { PrintAmsMapping } from '../../shared/preflight.ts';
import type { PrinterJob, PrinterReading } from '../../shared/printer.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID } from '../printer/model.ts';
import { failureEnd } from '../queue/failure-end.ts';
import { isFinal, type PrinterView } from '../queue/machine.ts';
import type { JobSavedHook, QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';
import { createSlotAssignmentStore } from '../slots/store.ts';
import { createSpoolCopyStore } from '../spools/copy.ts';
import {
  answerRunout,
  clearResumed,
  feedSlots,
  followAssignment,
  heldSince,
  isDraining,
  markRunout,
  noteEmptied,
  latestRunout,
  noteResumed,
  otherFeed,
  pastFeeds,
  printsOn,
  replacedSlot,
  runoutCodes,
  runoutSlot,
  segmentSlots,
  segmentsAtStart,
  slotFedFrom,
  switchFeed,
  withoutCodes,
  type InTube,
  type SegmentSlot,
  type SlotSetting,
} from './segments.ts';
import { createRecordStore, recordOf, segmentsOf, type RecordChange, type RecordRow } from './store.ts';

/** The spool of the app in a slot right now, as far as the bridge knows, and since when. */
export type SpoolInSlot = (
  amsId: number,
  trayId: number,
) => { id: number; name: string | null; since?: string } | null;

/**
 * How many reports in a row (about a second apart in a print) have to say what one alone does not prove: that another
 * slot feeds, or that a slot still holds its spool while the printer waits for filament.
 */
const SURE_REPORTS = 3;
/**
 * What the way from a slot to the nozzle holds at most, in g, generously: 3 g a metre and less than 3 m. The real
 * length is measured at the printer (docs/PRINTER_TESTS.md). Only an estimate can be compared with it: the grams of the
 * file spread evenly over its layers, and a heavy base with a thin top is far from that. So it decides only what the
 * slot does not tell.
 */
const TUBE_GRAMS = 10;

export type PrintHistoryDeps = {
  db: Database;
  log: Logger;
  now?: () => string;
  /** Default: the slot assignment and the spool copy in the same database. */
  spoolInSlot?: SpoolInSlot;
  /** Whether a spool is assigned to any slot right now. Default: the slot assignment in the same database. */
  spoolAssigned?: (spoolId: number) => boolean;
  /**
   * Told inside the savepoint of a record's end, with the record as it ended (the usage bookings). A record that
   * ends before anything was sent is not told. It must not throw for a failure of its own: one that does undoes the
   * end with it.
   */
  onRecordEnded?: (record: PrintRecord) => void;
  /**
   * Told inside the savepoint of a record's beginning – a job's start command, a print from the printer's screen, a
   * timed-out start that the printer shows after all – with the record's id (the energy of the print, AP-44). It must
   * not throw for a failure of its own: one that does undoes the beginning with it.
   */
  onRecordBegun?: (recordId: number, at: string) => void;
};

export type HistoryWatchOptions = {
  queue: Pick<QueueService, 'subscribe' | 'activeJob' | 'printerView'>;
  /** The printer as it reads now: progress and layer, and the name of a print started at its screen. */
  reading: () => PrinterReading;
  /**
   * Whether prints that no job started get a record. Off for the replay of a recording: its prints are no
   * printer's now.
   */
  foreignPrints: boolean;
};

export type PrintHistory = {
  /** The queue's hook (`QueueDeps.onJobSaved`): inside the queue's transaction. Never throws. */
  jobSaved: JobSavedHook;
  /** Follows running prints and prints from the printer's screen through the queue's subscription; the unsubscribe. */
  watch(options: HistoryWatchOptions): () => void;
  /**
   * The assignment of a slot changed (the slot assignment's events): the segments of the print that runs follow it,
   * at the progress it has reached. Nothing without an open record of a job. Never throws.
   */
  slotsChanged(): void;
  /**
   * Whether the print that runs – the open record of a job – feeds a filament from this slot: one its filaments are
   * mapped to, or one that stands in for it.
   */
  printsFrom(amsId: number, trayId: number): boolean;
  /** The record of the print that runs, if one does. */
  open(): PrintRecord | null;
  /**
   * Keeps the answer to "was the spool empty?" for the run-out that ended segment `index` of the record of the print
   * that runs. `false`: that record is not open (any more), there is no such question, or it could not be written.
   */
  answerRunout(recordId: number, index: number, empty: boolean): boolean;
  /** The records, newest first; `before`: only those older than this record. */
  page(limit: number, before?: number): HistoryPage;
  /** The record of a queue job, if it has one. */
  byJob(jobId: number): PrintRecord | null;
};

/** The slot a filament of the file is fed from, by the mapping the start sent; `null` when it is not mapped. */
function slotOf(mapping: PrintAmsMapping | null, filamentId: number): RecordFilament['slot'] {
  if (!mapping) return null;
  // Without the AMS the one filament comes from the external holder (`ams_mapping2` names it 255/0).
  if (!mapping.use_ams) return { ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID };
  const entry = mapping.ams_mapping2[filamentId - 1];
  if (!entry || entry.ams_id === 255 || entry.slot_id === 255) return null;
  return { ams_id: entry.ams_id, tray_id: entry.slot_id };
}

/** The printer names another print than the record: both names known and different. */
const otherPrint = (recorded: string | null, shown: string | null) =>
  recorded !== null && shown !== null && recorded !== shown;

export function createPrintHistory({
  db,
  log,
  now = isoNow,
  spoolInSlot,
  spoolAssigned,
  onRecordEnded,
  onRecordBegun,
}: PrintHistoryDeps): PrintHistory {
  const store = createRecordStore(db);
  const slots = createSlotAssignmentStore(db);
  const copy = createSpoolCopyStore(db);
  const spoolAt: SpoolInSlot =
    spoolInSlot ??
    ((amsId, trayId) => {
      const row = slots.get(amsId, trayId);
      return row
        ? { id: row.spool_id, name: copy.byId(row.spool_id)?.name ?? null, since: row.assigned_at }
        : null;
    });

  /** A spool that left its slot of the running print sits in another slot now: it was moved, not used up. */
  const assignedNow =
    spoolAssigned ?? ((spoolId: number) => slots.all().some((row) => row.spool_id === spoolId));

  /** The kinds of write (`job`, `watch`) whose last attempt failed: the next failure of a run is not logged again. */
  const failing = new Set<string>();
  /** Kinds of writes whose savepoint was left open and rolled back, logged once for a run of them. */
  const leftOpen = new Set<string>();

  /**
   * Runs `work` in a savepoint: a failure undoes its writes only, never reaches the caller, and is logged once for a
   * run of failures of its kind (the watch runs at every printer report).
   */
  function guarded(what: string, fields: Record<string, unknown>, work: () => void): void {
    const failed = (error: unknown) => {
      if (!failing.has(what))
        log.error('A print record could not be written', { what, ...fields, err: error });
      failing.add(what);
    };
    // Outside any transaction (the printer watch, after the queue's change) the savepoint opens one itself: then this
    // is the code that must end it, whatever fails.
    const outermost = !db.inTransaction();
    try {
      db.exec('SAVEPOINT print_record');
    } catch (error) {
      failed(error);
      return;
    }
    try {
      work();
      db.exec('RELEASE print_record');
      failing.delete(what);
      leftOpen.delete(what);
    } catch (error) {
      try {
        db.exec('ROLLBACK TO print_record');
        db.exec('RELEASE print_record');
      } catch {
        // The transaction around it is gone already; nothing more to undo here.
      }
      if (outermost && db.inTransaction()) {
        // Neither the release nor the undo went through, and no transaction of the queue owns this one: left open,
        // it would refuse every later transaction of the bridge. Undo it here, where it was opened.
        try {
          db.exec('ROLLBACK');
        } catch {
          // Only an error of the disk makes a ROLLBACK fail, and then SQLite has undone the transaction itself.
        }
        if (!leftOpen.has(what))
          log.error('A print record left its transaction open; it was rolled back', {
            what,
            ...fields,
            err: error,
          });
        leftOpen.add(what);
      }
      failed(error);
    }
  }

  /** What the watch reads, while it runs: the progress of a change of the slots is taken from the same reading. */
  let watching: HistoryWatchOptions | null = null;

  /** How far the print of a record got, for a segment's boundary: nothing before the printer showed it. */
  const percentOf = (record: RecordRow): number =>
    record.started_at === null ? 0 : (record.progress_percent ?? 0);
  /** The layer the print of a record reached, for the same boundary (the bookings split by it); `null`: none reported. */
  const layerOf = (record: RecordRow): number | null =>
    record.started_at === null ? 0 : record.layer_current;

  /**
   * Whether what was printed since a segment began may have come out of the tube (./segments.ts, `InTube`): by the
   * file's grams for its slot and the share of the print since, in layers where they are known. A file without weights
   * tells nothing: then it may. `held`: the slot still holds the spool that came into it, so whatever was printed since
   * came out of the tube as long as nothing showed that it is dry.
   */
  function inTubeOf(
    record: RecordRow,
    percent = percentOf(record),
    layer = layerOf(record),
    held = false,
  ): InTube {
    const total = record.layer_total;
    return (segment, before) => {
      if (held && isDraining(before)) return true;
      let grams = 0;
      for (const filament of recordOf(record).filaments) {
        const { slot } = filament;
        if (slot?.ams_id !== segment.slot.ams_id || slot.tray_id !== segment.slot.tray_id) continue;
        if (filament.grams === null) return true;
        grams += filament.grams;
      }
      const from = segment.from_layer ?? null;
      const share =
        from !== null && layer !== null && total !== null && total > 0
          ? (layer - from) / total
          : (percent - segment.from_percent) / 100;
      return grams * share <= TUBE_GRAMS;
    };
  }

  /** Whether the printer is paused now, by the watch's reading: a spool assigned then may have come during the pause. */
  const pausedNow = (): boolean => watching?.reading().state === 'paused';

  /**
   * The segments of an open record follow the slots' assignment as it is now (./segments.ts); `percent`: the
   * progress a change is put at.
   */
  function followSlots(
    record: RecordRow,
    at: string,
    percent = percentOf(record),
    layer: number | null = layerOf(record),
  ): void {
    const segments = segmentsOf(record.segments_json);
    if (segments.length === 0) return;
    const next = followAssignment(
      segments,
      (slot) => spoolAt(slot.ams_id, slot.tray_id),
      percent,
      at,
      assignedNow,
      layer,
      pausedNow(),
      inTubeOf(record, percent, layer),
    );
    if (!next) return;
    store.setSegments(record.id, next, at);
    log.info('The spool in a slot of the running print changed: its segments follow', {
      record: record.id,
      job: record.job_id,
      percent,
      layer,
      segments: next.length,
    });
  }

  /** Whether the printer reports an AMS slot empty. */
  const emptyIn =
    (reading: PrinterReading) =>
    (slot: SegmentSlot): boolean =>
      reading.ams.some(
        (unit) =>
          unit.id === slot.ams_id &&
          unit.trays.some((tray) => tray.slot === slot.tray_id && tray.present === false),
      );

  /** Another slot named as feeding in the last reports, one after the other, and where the print was at the first. */
  type NamedFeed = {
    feed: SegmentSlot;
    reports: number;
    lastReport: string | null;
    at: string;
    percent: number;
    layer: number | null;
  };
  /** What the looks at the print that runs told, in memory only (see the header). */
  let memory: {
    recordId: number;
    named: NamedFeed | null;
    /** The run-out codes the printer has listed without a break since the last run-out of the print. */
    told: string[];
    /** The pause for a run-out with the new spool still in the slot: the reports so far, `null` once it is judged. */
    held: { reports: number; lastReport: string | null } | 'judged' | null;
  } | null = null;

  function memoryOf(record: RecordRow, reading: PrinterReading): NonNullable<typeof memory> {
    if (memory?.recordId === record.id) return memory;
    const told = latestRunout(segmentsOf(record.segments_json)) < 0 ? [] : runoutCodes(reading);
    memory = { recordId: record.id, named: null, told, held: null };
    return memory;
  }

  /** Counts the reports of a pause in which the slot still holds the new spool; whether there were enough. */
  function isSure(kept: NonNullable<typeof memory>, reading: PrinterReading): boolean {
    const lastReport = reading.connection.last_report_at;
    const held = kept.held === 'judged' ? null : kept.held;
    // The watch looks after every change of the queue too, not only after a report.
    const isNew = held === null || lastReport === null || lastReport !== held.lastReport;
    const reports = (held?.reports ?? 0) + (isNew ? 1 : 0);
    kept.held = { reports, lastReport };
    return reports >= SURE_REPORTS;
  }

  /**
   * A pause for a run-out closes the segment of the slot that ran out, once per run-out (./segments.ts). A code the
   * printer has listed since the last one is no other: a person may pause while it still stands there. It counts where
   * nothing was printed since, and once the slot is empty again.
   */
  function followRunout(record: RecordRow, reading: PrinterReading, at: string): void {
    // Without a report there is nothing to see, and nothing that went away.
    if (reading.state !== 'printing' && reading.state !== 'paused') return;
    const segments = segmentsOf(record.segments_json);
    if (segments.length === 0) return;
    const kept = memoryOf(record, reading);
    if (reading.state === 'printing') kept.held = null;
    if (kept.held === 'judged') return;
    const codes = runoutCodes(reading);
    kept.told = kept.told.filter((code) => codes.includes(code));
    const [feeds, past] = [feedSlots(segments), pastFeeds(segments)];
    let feed = runoutSlot(withoutCodes(reading, kept.told), feeds, past);
    if (!feed) {
      const again = runoutSlot(reading, feeds, past);
      const own = again ? slotFedFrom(segments, again) : null;
      if (!again || !own) return;
      if (printsOn(segments, own, percentOf(record), layerOf(record)) && !emptyIn(reading)(again)) return;
      feed = again;
    }
    const slot = slotFedFrom(segments, feed);
    if (!slot) return;
    const emptied = emptyIn(reading)(feed);
    const doubt = emptied
      ? null
      : heldSince(segments, slot, percentOf(record), layerOf(record), inTubeOf(record));
    if (doubt) {
      if (!isSure(kept, reading)) return;
      kept.held = 'judged';
      if (doubt === 'dry') return;
    }
    kept.told = codes;
    const next = markRunout(
      segments,
      slot,
      percentOf(record),
      at,
      spoolAt(feed.ams_id, feed.tray_id),
      layerOf(record),
      inTubeOf(record, percentOf(record), layerOf(record), !emptied),
      emptied,
    );
    if (!next) {
      // The same one again: the printer refused the resume, or the slot that stood in is empty too.
      const paused = clearResumed(segments, slot, percentOf(record), layerOf(record), (own) =>
        spoolAt(own.ams_id, own.tray_id),
      );
      if (paused) store.setSegments(record.id, paused, at);
      return;
    }
    store.setSegments(record.id, next, at);
    log.info('The filament of a slot ran out during the print: its segment is closed', {
      record: record.id,
      job: record.job_id,
      ams_id: feed.ams_id,
      tray_id: feed.tray_id,
      percent: percentOf(record),
    });
  }

  /**
   * Counts the reports in a row that name another slot than the print's as feeding (./segments.ts, `otherFeed`); the
   * one it is and what it is set to, once there were enough.
   */
  function namedFeed(record: RecordRow, reading: PrinterReading, segments: RecordSegment[], at: string) {
    const other = otherFeed(reading, segments);
    if (!other) {
      if (memory) memory.named = null;
      return null;
    }
    const kept = memoryOf(record, reading);
    const lastReport = reading.connection.last_report_at;
    const { named } = kept;
    if (named?.feed.ams_id === other.feed.ams_id && named.feed.tray_id === other.feed.tray_id) {
      // The watch looks after every change of the queue too, not only after a report.
      if (lastReport === null || lastReport !== named.lastReport) named.reports += 1;
      named.lastReport = lastReport;
    } else {
      const [percent, layer] = [percentOf(record), layerOf(record)];
      kept.named = { feed: other.feed, reports: 1, lastReport, at, percent, layer };
    }
    const now = kept.named as NamedFeed;
    return now.reports >= SURE_REPORTS ? { ...now, setting: other.setting } : null;
  }

  /**
   * The slot the printer feeds from while it prints: one that stands in for a slot of the print that ran out goes into
   * its segments (./segments.ts, `replacedSlot`) from where it was named first, and a print that goes on after a run-out
   * keeps when.
   */
  function followFeed(record: RecordRow, reading: PrinterReading, at: string): void {
    let segments = segmentsOf(record.segments_json);
    if (segments.length === 0) return;
    const named = namedFeed(record, reading, segments, at);
    if (reading.state !== 'printing') return;
    // A slot of the print that was emptied since says so itself (`noteEmptied`): else it holds the new spool.
    const inTube = named ? inTubeOf(record, named.percent, named.layer, true) : () => false;
    const slot = named ? replacedSlot(segments, named.setting, inTube) : null;
    const next =
      named && slot
        ? switchFeed(
            segments,
            slot,
            named.feed,
            spoolAt(named.feed.ams_id, named.feed.tray_id),
            named.percent,
            named.at,
            named.layer,
            inTube,
          )
        : null;
    if (named && next) {
      store.setSegments(record.id, next, at);
      segments = next;
      const kept = memoryOf(record, reading);
      kept.named = null;
      kept.told = runoutCodes(reading);
      log.info('The running print goes on from another slot: its segments follow', {
        record: record.id,
        job: record.job_id,
        ams_id: named.feed.ams_id,
        tray_id: named.feed.tray_id,
        percent: named.percent,
      });
    }
    const resumed = noteResumed(segments, at);
    if (resumed) store.setSegments(record.id, resumed, at);
  }

  /** What the printer reports a slot to be set to right now; `null` when it does not say. */
  function settingNow(slot: SegmentSlot): SlotSetting | null {
    const reading = watching?.reading();
    const held =
      slot.ams_id === EXTERNAL_AMS_ID && slot.tray_id === EXTERNAL_TRAY_ID
        ? reading?.external_spool
        : reading?.ams
            .find((unit) => unit.id === slot.ams_id)
            ?.trays.find((tray) => tray.slot === slot.tray_id);
    if (!held || (!held.filament_id && !held.material)) return null;
    return { filament_id: held.filament_id ?? null, material: held.material, color_hex: held.color_hex };
  }

  /**
   * A slot of the print that the printer reports empty: its segment keeps where (./segments.ts, `noteEmptied`), so that
   * a spool assigned later takes only what came after.
   */
  function followEmptied(record: RecordRow, reading: PrinterReading, at: string): void {
    const segments = segmentsOf(record.segments_json);
    if (segments.length === 0) return;
    const printing = reading.state === 'printing';
    const next = noteEmptied(segments, emptyIn(reading), percentOf(record), layerOf(record), printing);
    if (next) store.setSegments(record.id, next, at);
  }

  /**
   * One look at a running print: how far it got, which of its slots are empty, whether it paused for a run-out, and
   * which slot feeds it.
   */
  function track(record: RecordRow, reading: PrinterReading, at: string): void {
    progress(record, reading.job, at);
    if (record.segments_json === null) return;
    const looked = store.byId(record.id);
    if (looked) followEmptied(looked, reading, at);
    const current = store.byId(record.id);
    if (current) followRunout(current, reading, at);
    const marked = store.byId(record.id);
    if (marked) followFeed(marked, reading, at);
  }

  /** Tells `onRecordEnded` of a record that has just ended, as it is now. */
  function ended(id: number): void {
    if (!onRecordEnded) return;
    const row = store.byId(id);
    if (row) onRecordEnded(recordOf(row));
  }

  /** Ends a record that is still open although another print begins: the bridge did not see how it ended. */
  function endLost(record: RecordRow, at: string): void {
    store.update(record.id, { finished_at: at, result: 'failed', failure_reason: 'printer_lost_print' }, at);
    log.warn('A print record ended unseen', { record: record.id, job: record.job_id });
    ended(record.id);
  }

  function filamentsAtStart(job: JobRecord): RecordFilament[] {
    return job.filaments.map((filament) => {
      const slot = slotOf(job.printMapping, filament.id);
      const spool = slot ? spoolAt(slot.ams_id, slot.tray_id) : null;
      return {
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        grams: filament.used_grams,
        meters: filament.used_meters,
        slot,
        spool_id: spool?.id ?? null,
        spool_name: spool?.name ?? null,
      };
    });
  }

  /** The start command of a job goes out: its record begins, with the spools as they are in the slots now. */
  function begin(job: JobRecord, at: string): void {
    if (store.byJob(job.id)) return;
    const open = store.open();
    if (open) endLost(open, at);
    const filaments = filamentsAtStart(job);
    const record = store.insert(
      {
        job_id: job.id,
        request_id: job.requestId,
        file_name: job.filename,
        plate: job.plate,
        print_ref: job.printRef,
        sent_at: at,
        started_at: null,
        finished_at: null,
        result: null,
        failure_reason: null,
        estimated_time_s: job.estimatedTimeSeconds,
        weight_grams: job.weightGrams,
        filaments,
        segments: segmentsAtStart(filaments, at, settingNow),
      },
      at,
    );
    onRecordBegun?.(record.id, at);
    log.info('Print record begun', { record: record.id, job: job.id });
  }

  function end(job: JobRecord, at: string): void {
    const result =
      job.status === 'COMPLETED' ? 'completed' : job.status === 'CANCELLED' ? 'cancelled' : 'failed';
    const finishedAt = job.finishedAt ?? at;
    const record = store.byJob(job.id);
    if (!record) {
      // It ended before its start command went out (a cancelled upload, a restart during one): nothing was printed.
      const inserted = store.insert(
        {
          job_id: job.id,
          request_id: job.requestId,
          file_name: job.filename,
          plate: job.plate,
          print_ref: null,
          sent_at: null,
          started_at: null,
          finished_at: finishedAt,
          result,
          failure_reason: result === 'failed' ? job.failureReason : null,
          estimated_time_s: job.estimatedTimeSeconds,
          weight_grams: job.weightGrams,
          filaments: filamentsAtStart(job).map((filament) => ({
            ...filament,
            spool_id: null,
            spool_name: null,
          })),
        },
        at,
      );
      log.info('Print record ended', { record: inserted.id, job: job.id, result, reason: job.failureReason });
      return;
    }
    const change: RecordChange = {
      started_at: record.started_at ?? job.startedAt,
      finished_at: finishedAt,
      result,
      failure_reason: result === 'failed' ? job.failureReason : null,
    };
    // The printer may still show the print afterwards: `follow` then carries on in this record.
    if (job.failureReason === 'start_timeout') change.start_timed_out_at = finishedAt;
    if (result === 'completed') {
      change.progress_percent = 100;
      if (record.layer_total !== null) change.layer_current = record.layer_total;
    }
    store.update(record.id, change, at);
    log.info('Print record ended', { record: record.id, job: job.id, result, reason: job.failureReason });
    ended(record.id);
  }

  /**
   * Keeps how far a running print got: the highest progress and layer reported, since a stop may report lower
   * values before the end.
   */
  function progress(record: RecordRow, job: PrinterJob | null, at: string): void {
    if (!job) return;
    const change: RecordChange = {};
    const higher = (value: number | null, kept: number | null) =>
      value !== null && (kept === null || value > kept);
    if (higher(job.progress_percent, record.progress_percent)) change.progress_percent = job.progress_percent;
    if (higher(job.layer_current, record.layer_current)) change.layer_current = job.layer_current;
    if (job.layer_total !== null && job.layer_total !== record.layer_total)
      change.layer_total = job.layer_total;
    if (Object.keys(change).length > 0) store.update(record.id, change, at);
  }

  /**
   * The open record that the printer's state ends (a print from the screen, a timed-out start's): the code its print
   * showed while it ran or paused, and since when the printer shows it `FAILED` while that waits for the code that
   * tells a failure from a stop at the screen (../queue/failure-end.ts). In memory only: after a restart the wait
   * begins again at the first look.
   */
  let byPrinter: { recordId: number; code: number | null; failedSince: string | null } | null = null;

  /** Keeps the code of a print the printer's state will end, at a look while it runs or pauses. */
  function noteRunning(record: RecordRow, reading: PrinterReading): void {
    const code = reading.print_error ?? null;
    byPrinter = { recordId: record.id, code: code !== null && code > 0 ? code : null, failedSince: null };
  }

  /** Since when a record that the printer's state ends waits at `FAILED` for its code; `null` when it does not. */
  const failedSince = (record: RecordRow): string | null =>
    byPrinter?.recordId === record.id ? byPrinter.failedSince : null;

  /** Ends a record by the printer's state as failed or cancelled, at the moment the failure was first seen. */
  function endFailed(
    record: RecordRow,
    result: 'failed' | 'cancelled',
    finishedAt: string,
    at: string,
  ): void {
    const change: RecordChange =
      result === 'failed'
        ? { finished_at: finishedAt, result, failure_reason: 'print_failed' }
        : { finished_at: finishedAt, result };
    if (byPrinter?.recordId === record.id) byPrinter = null;
    store.update(record.id, change, at);
    log.info('Print record ended', { record: record.id, job: record.job_id, result });
    ended(record.id);
  }

  /**
   * A print the printer's state ends, not the queue – one from the screen, or a job's whose start had timed out –
   * has ended; the printer's state says how. A failure waits for the code that tells a stop (../queue/failure-end.ts).
   */
  function endByPrinter(record: RecordRow, view: PrinterView, reading: PrinterReading, at: string): void {
    if (otherPrint(record.print_ref, view.printRef) || view.gcodeState === 'IDLE') {
      endLost(record, at);
      return;
    }
    if (view.gcodeState === 'FAILED') {
      const waiting = byPrinter?.recordId === record.id ? byPrinter : null;
      const since = waiting?.failedSince ?? at;
      const end = failureEnd(
        waiting?.code ?? null,
        reading.print_error ?? null,
        Date.parse(at) - Date.parse(since),
      );
      if (end === 'wait') {
        if (!waiting?.failedSince)
          log.info('A print record waits for the code of its failure', { record: record.id });
        byPrinter = { recordId: record.id, code: waiting?.code ?? null, failedSince: since };
        return;
      }
      endFailed(record, end === 'stopped' ? 'cancelled' : 'failed', since, at);
      return;
    }
    const change: RecordChange = { finished_at: at, result: 'completed', progress_percent: 100 };
    if (record.layer_total !== null) change.layer_current = record.layer_total;
    store.update(record.id, change, at);
    log.info('Print record ended', { record: record.id, job: record.job_id, result: change.result });
    ended(record.id);
  }

  /**
   * The printer shows the print of a job whose start the queue gave up on: its record goes on (the job stays
   * FAILED), so that the print keeps the file's filaments and the spools at the start.
   */
  function reopen(record: RecordRow, reading: PrinterReading, at: string): void {
    const change: RecordChange = {
      finished_at: null,
      result: null,
      failure_reason: null,
      started_at: reading.job?.started_at ?? at,
    };
    store.update(record.id, change, at);
    // What happened to the slots since the queue gave up was not followed: the spools in them now count from 0 %.
    followSlots(record, at, 0, 0);
    progress({ ...record, ...change }, reading.job, at);
    onRecordBegun?.(record.id, at);
    log.info('Print record goes on: the printer shows the print whose start timed out', {
      record: record.id,
      job: record.job_id,
    });
  }

  function follow(options: HistoryWatchOptions): void {
    const at = now();
    const active = options.queue.activeJob();
    let open = store.open();
    if (active && (active.status === 'PRINTING' || active.status === 'PAUSED')) {
      if (open?.job_id === active.id) track(open, options.reading(), at);
      return;
    }

    const view = options.queue.printerView();
    if (!options.foreignPrints || !view?.connected) return;
    // An open record that no active job follows ends with the printer's state: a print from the screen, or a job's
    // print that began after the queue had given up on its start.
    let followed = open && (open.job_id === null || open.job_id !== active?.id) ? open : null;
    // The queue's own rule: a print with no job on its way to the printer is no job's (docs/QUEUE.md).
    const printing = view.activity === 'printing' || view.activity === 'paused';
    const foreign = printing && (!active || active.status === 'UPLOADING');
    const reading = options.reading();

    // The printer moved on while the record waited for the code of its failure: no code of that print comes any more.
    const failedAt = followed ? failedSince(followed) : null;
    if (followed && failedAt !== null && view.activity !== 'unrecognised' && view.gcodeState !== 'FAILED') {
      endFailed(followed, 'failed', failedAt, at);
      followed = null;
      open = null;
    }

    if (foreign) {
      if (followed && otherPrint(followed.print_ref, view.printRef)) {
        endLost(followed, at);
        followed = null;
        open = null;
      }
      if (followed) {
        track(followed, reading, at);
        noteRunning(followed, reading);
        return;
      }
      // A job's record that is still open is the job's to end.
      if (open) return;
      // The bridge's own print after all: the printer names the print of a job whose start timed out.
      const timedOut = view.printRef === null ? null : store.timedOutStart(view.printRef);
      if (timedOut) {
        reopen(timedOut, reading, at);
        noteRunning(timedOut, reading);
        return;
      }
      const record = store.insert(
        {
          job_id: null,
          request_id: null,
          file_name: reading.job?.name ?? null,
          plate: reading.job?.plate ?? null,
          print_ref: view.printRef,
          sent_at: null,
          started_at: reading.job?.started_at ?? at,
          finished_at: null,
          result: null,
          failure_reason: null,
          estimated_time_s: null,
          weight_grams: null,
          filaments: [],
        },
        at,
      );
      progress(record, reading.job, at);
      noteRunning(record, reading);
      onRecordBegun?.(record.id, at);
      log.info('Print record begun for a print from the printer', { record: record.id });
      return;
    }
    if (followed && view.activity === 'ready') endByPrinter(followed, view, reading, at);
  }

  /**
   * The segments of the print that runs follow the slots' assignment as it is now, at the progress the print has
   * reached. Nothing without an open record that keeps segments.
   */
  function slotsChanged(): void {
    guarded('segments', {}, () => {
      let open = store.open();
      if (!open || open.segments_json === null) return;
      const at = now();
      // The progress of this moment, by the watch's own rule: only a job the printer prints has one.
      const active = watching?.queue.activeJob();
      if (
        watching &&
        active &&
        active.id === open.job_id &&
        (active.status === 'PRINTING' || active.status === 'PAUSED')
      ) {
        progress(open, watching.reading().job, at);
        open = store.byId(open.id) ?? open;
      }
      followSlots(open, at);
    });
  }

  return {
    jobSaved(before, after) {
      const statusChanged = before.status !== after.status;
      const outcomeGiven = after.outcome !== null && after.outcome !== before.outcome;
      if (!statusChanged && !outcomeGiven) return;
      guarded('job', { job: after.id, from: before.status, to: after.status }, () => {
        const at = now();
        if (before.status === 'UPLOADING' && after.status === 'STARTING') begin(after, at);
        if (statusChanged && (after.status === 'PRINTING' || after.status === 'PAUSED')) {
          const record = store.byJob(after.id);
          if (record && record.started_at === null)
            store.update(record.id, { started_at: after.startedAt ?? at }, at);
        }
        if (!isFinal(before.status) && isFinal(after.status)) end(after, at);
        if (outcomeGiven) {
          const record = store.byJob(after.id);
          if (record) store.update(record.id, { outcome: after.outcome, outcome_at: at }, at);
        }
      });
    },

    watch(options) {
      watching = options;
      const listener = () => guarded('watch', {}, () => follow(options));
      const unsubscribe = options.queue.subscribe(listener);
      // What the queue already knows: a print that ran on through a restart of the bridge.
      listener();
      // A change of the slots the bridge did not see (it was down, or stopped between the two writes).
      slotsChanged();
      return () => {
        if (watching === options) watching = null;
        unsubscribe();
      };
    },

    slotsChanged,

    printsFrom(amsId, trayId) {
      try {
        const open = store.open();
        if (!open || open.segments_json === null) return false;
        const segments = segmentsOf(open.segments_json);
        return [...segmentSlots(segments), ...feedSlots(segments)].some(
          (slot) => slot.ams_id === amsId && slot.tray_id === trayId,
        );
      } catch (error) {
        log.error('The slots of the running print could not be read', { err: error });
        return false;
      }
    },

    open() {
      const row = store.open();
      return row ? recordOf(row) : null;
    },

    answerRunout(recordId, index, empty) {
      let kept = false;
      guarded('answer', { record: recordId }, () => {
        const open = store.open();
        if (open?.id !== recordId) return;
        const segments = segmentsOf(open.segments_json);
        const asked = segments[index];
        if (!asked || asked.ended_by !== 'runout' || asked.spool_id === null) return;
        const next = answerRunout(segments, index, empty, now());
        if (next) {
          store.setSegments(open.id, next, now());
          log.info('Whether the spool that ran out was empty is answered', {
            record: open.id,
            job: open.job_id,
            spool_id: asked.spool_id,
            empty,
          });
        }
        kept = true;
      });
      return kept;
    },

    page(limit, before) {
      const rows = store.page(limit + 1, before);
      const records = rows.slice(0, limit).map(recordOf);
      return { records, next_before: rows.length > limit ? (records.at(-1)?.id ?? null) : null };
    },

    byJob(jobId) {
      const row = store.byJob(jobId);
      return row ? recordOf(row) : null;
    },
  };
}
