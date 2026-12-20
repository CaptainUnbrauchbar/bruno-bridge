// The slot assignment, the segments of the running print and its bookings across a restart of the bridge (to-do
// `print-multi-spool-runout`): the AMS reads no tag during a print, so a slot filled again shows the spool before it
// until it is read. The `unverified` mark is kept in the database (migration 0021), so that a restart does not take
// those stale tag fields for a read – it would end an assignment made without a write, give the slot back to the
// spool before by its old spool ID, and book the rest of the print to the spool that ran out. The mark keeps the tag
// the slot showed before it was emptied: a slot that shows another one was read, even when no report said so (the
// AMS reads every slot at the printer's boot, after the smart plug switched it off).

import { describe, expect, it } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { planUsage } from '../../src/services/channel/bookings.ts';
import { markRunout } from '../../src/services/history/segments.ts';
import { createPrintHistory } from '../../src/services/history/service.ts';
import { createRecordStore, recordOf } from '../../src/services/history/store.ts';
import {
  createReadOnlyPrinterControl,
  type PrinterControlService,
} from '../../src/services/printer/control.ts';
import type { SlotDetail } from '../../src/services/printer/model.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import type { SlotObservation, SlotSource } from '../../src/services/slots/source.ts';
import { createSpoolService, type SpoolService } from '../../src/services/spools/service.ts';
import { slot } from './fixtures.ts';

/** The fake app's original Bambu spool (its spool ID below) and a third-party PLA with the filament ID `GFL99`. */
const WHITE = 1;
const GREY = 3;
const WHITE_UUID = '0123456789ABCDEF0123456789ABCDEF';
const SLOT = { ams_id: 0, tray_id: 1 };
/** White's tag fields as the AMS shows them – set to `GFL99` for the test, so that Grey fits what the slot is set to. */
const WHITE_TAG = { bambu: true, tray_uuid: WHITE_UUID, tray_info_idx: 'GFL99' } as const;

function feedOf(initial: SlotDetail[]) {
  let printActive = true;
  let current: SlotObservation = { slots: initial, fresh: true, printActive };
  const listeners = new Set<(observation: SlotObservation) => void>();
  const source: SlotSource = {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    report(slots: SlotDetail[]) {
      current = { slots, fresh: true, printActive };
      for (const listener of [...listeners]) listener(current);
    },
    printing(active: boolean) {
      printActive = active;
      current = { ...current, printActive };
    },
  };
}

/** No write may reach the printer while a print feeds from the slot. */
const control: PrinterControlService = {
  ...createReadOnlyPrinterControl(silentLogger),
  writeSlot: () => Promise.reject(new Error('a slot was written during the print')),
};

async function setup() {
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  const spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
    now: () => new Date('2026-12-18T12:00:00Z'),
    freshMaxAgeMs: 0,
  });
  await spools.refresh();
  let seconds = 0;
  const now = () => new Date(Date.UTC(2026, 11, 18, 12, 0, seconds++)).toISOString().replace('.000', '');
  // White in AMS 0 slot 1, read by the AMS: the watcher assigns it by its spool ID.
  const feed = feedOf([slot(0, 1, { ...WHITE_TAG })]);
  const records = createRecordStore(db);
  return { db, spools, feed, records, now };
}

/** A start of the bridge, as `src/index.ts` wires it: the history first, the slots told to it, then the watcher. */
function start(db: Database, spools: SpoolService, feed: ReturnType<typeof feedOf>, now: () => string) {
  const history = createPrintHistory({ db, log: silentLogger, now });
  const slots = createSlotService({
    db,
    source: feed.source,
    control,
    spools,
    log: silentLogger,
    printsFrom: (amsId, trayId) => history.printsFrom(amsId, trayId),
  });
  slots.subscribe((event) => {
    if (event) history.slotsChanged();
  });
  slots.start();
  return { history, slots };
}

/** A job's print of 100 g from the slot, begun with White, at the given progress. */
function beginPrint(
  records: ReturnType<typeof createRecordStore>,
  now: () => string,
  percent: number,
): number {
  const record = records.insert(
    {
      job_id: 41,
      request_id: 7,
      file_name: 'part.gcode.3mf',
      plate: 1,
      print_ref: 'ref',
      sent_at: now(),
      started_at: now(),
      finished_at: null,
      result: null,
      failure_reason: null,
      estimated_time_s: 3600,
      weight_grams: 100,
      filaments: [
        {
          filament_id: 1,
          type: 'PLA',
          color_hex: '#FFFFFF',
          grams: 100,
          meters: 33,
          slot: { ...SLOT },
          spool_id: WHITE,
          spool_name: 'White',
        },
      ],
      segments: [
        {
          slot: { ...SLOT },
          spool_id: WHITE,
          spool_name: 'White',
          from_percent: 0,
          to_percent: null,
          opened_at: now(),
          closed_at: null,
          ended_by: null,
        },
      ],
    },
    now(),
  );
  records.update(record.id, { progress_percent: percent }, now());
  return record.id;
}

const emptied = () => slot(0, 1, { state: 10, present: false, tray_type: null, bambu: null });
/** Filled again during the print and fed, without a read: White's values once more. */
const refilled = (change: Partial<SlotDetail> = {}) =>
  slot(0, 1, { ...WHITE_TAG, state: 11, in_use: true, ...change });

describe('a restart with a slot the AMS has not read since it was emptied', () => {
  it('keeps the spool assigned without a write during the print, and its bookings', async () => {
    const { db, spools, feed, records, now } = await setup();
    const first = start(db, spools, feed, now);
    expect(first.slots.list().slots[0]?.assignment?.spool_id).toBe(WHITE);
    const id = beginPrint(records, now, 50);

    // White runs out at 50 %; the third-party Grey is pushed in and fed, and assigned without a write.
    feed.report([emptied()]);
    feed.report([refilled({ state: 27 })]);
    await first.slots.assign(SLOT, GREY);
    feed.report([refilled()]);
    const spans = () =>
      recordOf(records.byId(id)!).segments.map((s) => [s.spool_id, s.from_percent, s.to_percent]);
    expect(spans()).toEqual([
      [WHITE, 0, 50],
      [GREY, 50, null],
    ]);

    // The print goes on to 70 % and the bridge restarts: the same database, the same report.
    records.update(id, { progress_percent: 70 }, now());
    first.slots.stop();
    const second = start(db, spools, feed, now);
    second.history.slotsChanged();

    expect(second.slots.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: GREY } });
    expect(spans()).toEqual([
      [WHITE, 0, 50],
      [GREY, 50, null],
    ]);
    // Grey is still what the slot takes during the print: no write, and White would be refused.
    expect(second.slots.feedsPrint(SLOT)).toBe(true);

    records.update(id, { finished_at: now(), result: 'completed', progress_percent: 100 }, now());
    expect(planUsage(recordOf(records.byId(id)!))?.bookings.map((b) => [b.spool_id, b.grams])).toEqual([
      [WHITE, 50],
      [GREY, 50],
    ]);
  });

  it('after a run-out with nothing assigned: the spool before does not come back, the rest stays without a spool', async () => {
    const { db, spools, feed, records, now } = await setup();
    const first = start(db, spools, feed, now);
    const id = beginPrint(records, now, 50);
    feed.report([emptied()]);
    // The printer pauses for the run-out (the watch's `markRunout`): nothing is assigned to the slot now.
    const before = recordOf(records.byId(id)!).segments;
    records.setSegments(id, markRunout(before, SLOT, 50, now(), null) ?? before, now());
    // Another spool is pushed in and the print resumed; nobody scans it. The slot shows White's values.
    feed.report([refilled()]);
    records.update(id, { progress_percent: 80 }, now());

    first.slots.stop();
    const second = start(db, spools, feed, now);
    second.history.slotsChanged();

    expect(second.slots.list().slots[0]).toMatchObject({ unverified: true, assignment: null });
    records.update(id, { finished_at: now(), result: 'completed', progress_percent: 100 }, now());
    expect(planUsage(recordOf(records.byId(id)!))?.bookings.map((b) => [b.spool_id, b.grams])).toEqual([
      [WHITE, 50],
      [null, 50],
    ]);
  });

  it('after the print, before the AMS reads the slot: the assignment stays for the next print', async () => {
    const { db, spools, feed, records, now } = await setup();
    const first = start(db, spools, feed, now);
    const id = beginPrint(records, now, 50);
    feed.report([emptied()]);
    feed.report([refilled({ state: 27 })]);
    await first.slots.assign(SLOT, GREY);
    // The print ends; filament stays loaded, so the AMS reads nothing.
    records.update(id, { finished_at: now(), result: 'completed', progress_percent: 100 }, now());
    feed.printing(false);
    feed.report([refilled({ in_use: true })]);

    first.slots.stop();
    const second = start(db, spools, feed, now);
    expect(second.slots.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: GREY } });
    // Not written either: a slot with stale Bambu tag fields takes no assignment by hand until it is read.
    expect(second.slots.feedsPrint(SLOT)).toBe(false);

    // Once the AMS reads the slot (Grey has no tag), the usual rules apply: Grey stays, the slot is verified.
    feed.report([slot(0, 1, { state: 5, tray_type: null, bambu: null })]);
    feed.report([slot(0, 1, { state: 11 })]);
    expect(second.slots.list().slots[0]).toMatchObject({ unverified: false, assignment: { spool_id: GREY } });
    second.slots.stop();
    const third = start(db, spools, feed, now);
    expect(third.slots.list().slots[0]).toMatchObject({ unverified: false, assignment: { spool_id: GREY } });
  });

  it('keeps the mark of a slot seen empty, clears it with a read, and keeps none in the replay', async () => {
    const { db, spools, feed, now } = await setup();
    const first = start(db, spools, feed, now);
    feed.report([emptied()]);
    feed.report([refilled({ in_use: false })]);
    first.slots.stop();
    expect(db.all('SELECT ams_id, tray_id, tray_uuid, tag_uid, tag_known FROM slot_unverified')).toEqual([
      { ams_id: 0, tray_id: 1, tray_uuid: WHITE_UUID, tag_uid: null, tag_known: 1 },
    ]);

    // Restarted: still unverified, so White's old spool ID assigns nothing by itself.
    const second = start(db, spools, feed, now);
    expect(second.slots.list().slots[0]).toMatchObject({ unverified: true, assignment: null });

    // The replay of a recording reads no marks.
    const replay = createSlotService({
      db,
      source: feed.source,
      control,
      spools,
      log: silentLogger,
      readOnly: true,
    });
    expect(replay.list().slots[0]?.unverified).toBe(false);

    // The AMS reads White: verified, assigned by its spool ID, and no mark left.
    feed.report([slot(0, 1, { state: 5, tray_type: null, bambu: null })]);
    feed.report([slot(0, 1, { ...WHITE_TAG })]);
    expect(second.slots.list().slots[0]).toMatchObject({
      unverified: false,
      assignment: { spool_id: WHITE },
    });
    expect(db.all('SELECT ams_id, tray_id FROM slot_unverified')).toEqual([]);
  });

  describe('a slot that shows a tag other than the one before it was emptied', () => {
    /** Another original Bambu spool, which the AMS read at the printer's boot. */
    const OTHER_UUID = 'FEDCBA9876543210FEDCBA9876543210';
    const other = () => slot(0, 1, { bambu: true, tray_uuid: OTHER_UUID, tag_uid: '0011223344556677' });

    /** White runs out during a print, Grey is pushed in and assigned without a write, and the print ends. */
    async function afterPrintWithGrey() {
      const context = await setup();
      const { db, spools, feed, records, now } = context;
      const first = start(db, spools, feed, now);
      const id = beginPrint(records, now, 50);
      feed.report([emptied()]);
      feed.report([refilled({ state: 27 })]);
      await first.slots.assign(SLOT, GREY);
      feed.report([refilled()]);
      records.update(id, { finished_at: now(), result: 'completed', progress_percent: 100 }, now());
      feed.printing(false);
      return { ...context, first };
    }

    it('was read at the boot of the printer: the mark is cleared and Grey is released', async () => {
      const { db, feed, first } = await afterPrintWithGrey();
      expect(first.slots.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: GREY } });

      // The smart plug switches the printer off; another Bambu spool is put in, and the AMS reads it at the boot,
      // before the bridge's first report: no read state, only the new tag.
      feed.report([other()]);
      expect(first.slots.list().slots[0]).toMatchObject({ unverified: false, assignment: null });
      expect(first.slots.feedsPrint(SLOT)).toBe(false);
      expect(db.all('SELECT ams_id FROM slot_unverified')).toEqual([]);
    });

    it('the same across a restart of the bridge while the printer was off', async () => {
      const { db, spools, feed, now, first } = await afterPrintWithGrey();
      first.slots.stop();
      // The bridge starts again, before the printer's first report: the mark and the tag before come from the database.
      feed.report([refilled({ in_use: false })]);
      const second = start(db, spools, feed, now);
      expect(second.slots.list().slots[0]).toMatchObject({
        unverified: true,
        assignment: { spool_id: GREY },
      });
      feed.report([other()]);
      expect(second.slots.list().slots[0]).toMatchObject({ unverified: false, assignment: null });
    });

    it("keeps the mark when the tag is the spool's before, before the slot is ready, and when the tag before is unknown", async () => {
      const { db, spools, feed, now, first } = await afterPrintWithGrey();
      // White's tag once more, and the new tag before the slot is ready (state 27): both say nothing.
      feed.report([refilled()]);
      feed.report([{ ...other(), state: 27 }]);
      expect(first.slots.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: GREY } });
      first.slots.stop();

      // A bridge that saw the slot only empty does not know its tag before: a tag then may be the stale one.
      db.run('DELETE FROM slot_unverified');
      feed.report([emptied()]);
      const second = start(db, spools, feed, now);
      feed.report([emptied()]);
      feed.report([other()]);
      expect(second.slots.list().slots[0]).toMatchObject({ unverified: true });
      expect(db.all('SELECT tag_known FROM slot_unverified')).toEqual([{ tag_known: 0 }]);
    });
  });
});
