// What a run-out adds to the segments of a print (variant B of the owner, 2026-12-22): the answer to "was the spool
// empty?", when the print went on, and the printer going on by itself from another slot with the same filament.

import { describe, expect, it } from 'vitest';
import {
  answerRunout,
  clearResumed,
  feedSlots,
  followAssignment,
  heldSince,
  latestRunout,
  markRunout,
  noteEmptied,
  noteResumed,
  otherFeed,
  pastFeeds,
  replacedSlot,
  runoutCodes,
  runoutGoesOn,
  runoutSlot,
  segmentsAtStart,
  switchFeed,
  usageSpans,
  withoutCodes,
  type InTube,
  type SegmentSlot,
  type SegmentSpool,
  type SlotSetting,
} from '../../src/services/history/segments.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { initialPrinterState, readingOf, reducePrinterState } from '../../src/services/printer/state.ts';
import { RecordSegmentSchema, type RecordFilament, type RecordSegment } from '../../src/shared/history.ts';
import type { AmsTray, PrinterReading } from '../../src/shared/printer.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

const A1: SegmentSlot = { ams_id: 0, tray_id: 0 };
const A2: SegmentSlot = { ams_id: 0, tray_id: 1 };
const A4: SegmentSlot = { ams_id: 0, tray_id: 3 };
const T0 = '2026-12-20T10:00:00Z';
const T1 = '2026-12-20T10:30:00Z';
const T2 = '2026-12-20T10:45:00Z';
const BLACK: SlotSetting = { filament_id: 'GFL99', material: 'PLA', color_hex: '#161616FF' };
const BLUE: SlotSetting = { filament_id: 'GFL99', material: 'PLA', color_hex: '#0A2CA5FF' };

const filament = (id: number, slot: SegmentSlot, spoolId: number | null): RecordFilament => ({
  filament_id: id,
  type: 'PLA',
  color_hex: '#161616',
  grams: 100,
  meters: 30,
  slot,
  spool_id: spoolId,
  spool_name: spoolId === null ? null : `Spool ${spoolId}`,
});
const spool = (id: number): SegmentSpool => ({ id, name: `Spool ${id}` });
const only = (slot: SegmentSlot, held: SegmentSpool) => (asked: SegmentSlot) =>
  asked.ams_id === slot.ams_id && asked.tray_id === slot.tray_id ? held : null;
/** A print of one filament from A2 (spool 7). */
const start = (): RecordSegment[] => segmentsAtStart([filament(1, A2, 7)], T0, () => BLACK);
const changed = (next: RecordSegment[] | null): RecordSegment[] => {
  if (!next) throw new Error('nothing changed');
  for (const segment of next) expect(RecordSegmentSchema.safeParse(segment).success).toBe(true);
  return next;
};

const tray = (slot: number, change: Partial<AmsTray> = {}): AmsTray => ({
  slot,
  present: true,
  material: 'PLA',
  name: null,
  color_hex: BLACK.color_hex,
  remain_percent: null,
  bambu_spool: false,
  in_use: false,
  filament_id: BLACK.filament_id,
  ...change,
});
/** The printer printing with these trays of its AMS. */
const printer = (trays: AmsTray[], change: Partial<PrinterReading> = {}): PrinterReading => ({
  ...emptyReading(null),
  state: 'printing',
  ams: [{ id: 0, humidity_percent: null, temperature: null, firmware: null, trays }] as PrinterReading['ams'],
  ...change,
});
const never = () => false;

describe('what a slot was set to', () => {
  it('is kept with the segments, for when the slot is empty and says nothing any more', () => {
    expect(start()[0]?.setting).toEqual(BLACK);
    const ranOut = changed(markRunout(start(), A2, 62, T1, null, 142));
    expect(ranOut[1]?.setting).toEqual(BLACK);
    expect(segmentsAtStart([filament(1, A2, 7)], T0)[0]).not.toHaveProperty('setting');
  });
});

describe('the answer to “was the spool empty?”', () => {
  const ranOut = () => changed(markRunout(start(), A2, 62, T1, spool(7), 142));

  it('is kept on the segment that ran out, and can be changed', () => {
    const yes = changed(answerRunout(ranOut(), 0, true, T1));
    expect(yes[0]).toMatchObject({ ended_by: 'runout', empty: true, answered_at: T1 });
    const no = changed(answerRunout(yes, 0, false, T2));
    expect(no[0]).toMatchObject({ empty: false, answered_at: T2 });
    expect(answerRunout(no, 0, false, T2)).toBeNull();
  });

  it('has no place on a segment that did not run out, that had no spool, or that does not exist', () => {
    expect(answerRunout(ranOut(), 1, true, T1)).toBeNull();
    expect(answerRunout(ranOut(), 9, true, T1)).toBeNull();
    const unknown = changed(markRunout(segmentsAtStart([filament(1, A2, null)], T0), A2, 62, T1, null, 142));
    expect(answerRunout(unknown, 0, true, T1)).toBeNull();
  });

  it('goes with the span it ended', () => {
    let segments = changed(answerRunout(ranOut(), 0, true, T1));
    segments = changed(followAssignment(segments, only(A2, spool(9)), 62, T1, () => false, 142, true));
    segments = changed(noteResumed(segments, T2));
    expect(usageSpans(segments, A2, 100, 228, 228)).toEqual([
      expect.objectContaining({
        spool_id: 7,
        to_layer: 142,
        runout: true,
        ran_out: { at: T1, percent: 62, layer: 142, resumed_at: T2, empty: true, went_on_from: null },
      }),
      expect.objectContaining({ spool_id: 9, from_layer: 142, runout: false }),
    ]);
  });

  it('falls away when the same spool is pushed in again and prints on', () => {
    const segments = changed(answerRunout(ranOut(), 0, true, T1));
    expect(runoutGoesOn(segments, 0, 62, 142)).toBe(false);
    expect(runoutGoesOn(segments, 0, 63, 144)).toBe(true);
    expect(usageSpans(segments, A2, 100, 228, 228)).toEqual([
      expect.objectContaining({ spool_id: 7, from_percent: 0, to_percent: 100, runout: false }),
    ]);
  });

  it('is asked for the latest run-out of the print', () => {
    expect(latestRunout(start())).toBe(-1);
    let segments = ranOut();
    expect(latestRunout(segments)).toBe(0);
    segments = changed(followAssignment(segments, only(A2, spool(9)), 62, T1, () => false, 142, true));
    segments = changed(markRunout(segments, A2, 80, T2, null, 180));
    expect(latestRunout(segments)).toBe(1);
  });
});

describe('when the print went on after a run-out', () => {
  it('is kept once, and taken back when the printer refuses the resume', () => {
    const ranOut = changed(markRunout(start(), A2, 62, T1, spool(7), 142));
    const resumed = changed(noteResumed(ranOut, T2));
    expect(resumed[0]?.resumed_at).toBe(T2);
    expect(noteResumed(resumed, T2)).toBeNull();
    const again = changed(clearResumed(resumed, A2, 62, 142));
    expect(again[0]?.resumed_at).toBeNull();
    // A pause later in the print is another matter.
    expect(clearResumed(resumed, A2, 70, 150)).toBeNull();
  });
});

/** All that was printed since the last run-out may still be filament of the spool before. */
const near = () => true;
const far = () => false;
/** The segments once A2 was reported empty at 60 %, layer 137, while the printer printed. */
const emptied = (segments = start(), percent = 60, layer = 137) =>
  changed(noteEmptied(segments, (slot) => slot.tray_id === 1, percent, layer, true));

describe('a slot reported empty before the printer notices', () => {
  const isA2 = (slot: SegmentSlot) => slot.tray_id === 1;

  it('is kept with the segment of a known spool, but not in a pause, where a person may take it out', () => {
    expect(emptied()[0]).toMatchObject({ spool_id: 7, emptied_percent: 60, emptied_layer: 137 });
    expect(noteEmptied(start(), isA2, 60, 137, false)).toBeNull();
    // An unknown spool as ever, in a pause too.
    const unknown = segmentsAtStart([filament(1, A2, null)], T0);
    expect(changed(noteEmptied(unknown, isA2, 60, 137, false))[0]).toMatchObject({ emptied_percent: 60 });
  });

  it('ends the part of its spool there when another one is assigned: a run-out, not a change', () => {
    const next = changed(followAssignment(emptied(), only(A2, spool(9)), 61, T1, never, 139, false, near));
    expect(next).toEqual([
      expect.objectContaining({
        spool_id: 7,
        to_percent: 60,
        to_layer: 137,
        ended_by: 'runout',
        resumed_at: T1,
      }),
      expect.objectContaining({ spool_id: 9, from_percent: 60, from_layer: 137, to_percent: null }),
    ]);
  });

  it('is a change when that spool sits in another slot now', () => {
    const next = changed(followAssignment(emptied(), only(A2, spool(9)), 61, T1, (id) => id === 7, 139));
    expect(next[0]).toMatchObject({ to_percent: 60, ended_by: 'spool_change' });
  });

  it('is forgotten when the same spool is assigned again', () => {
    const again = changed(followAssignment(emptied(), only(A2, spool(7)), 61, T1));
    expect(again).toEqual(start());
  });

  /** A new spool in A2 at 61 %, after it was empty at 60 %. */
  const filled = () =>
    changed(followAssignment(emptied(), only(A2, spool(9)), 61, T1, never, 139, false, near));

  it('the pause for it soon afterwards moves the end of the old spool there, with its answer', () => {
    const answered = changed(answerRunout(filled(), 0, true, T1));
    const paused = changed(markRunout(answered, A2, 63, T2, spool(9), 144, near));
    expect(paused).toEqual([
      expect.objectContaining({
        spool_id: 7,
        to_percent: 63,
        to_layer: 144,
        closed_at: T2,
        resumed_at: null,
        ended_by: 'runout',
        empty: true,
      }),
      expect.objectContaining({ spool_id: 9, from_percent: 63, from_layer: 144, to_percent: null }),
    ]);
    // Once: the next pause at that place is the same. So is one a little further on while the new spool is in the slot
    // – its end would have left it –, and one much further on is the new spool's.
    expect(markRunout(paused, A2, 63, T2, spool(9), 144, near)).toBeNull();
    expect(changed(markRunout(paused, A2, 64, T2, spool(9), 146, near))).toEqual([
      expect.objectContaining({ spool_id: 7, to_percent: 64 }),
      expect.objectContaining({ spool_id: 9, from_percent: 64, to_percent: null }),
    ]);
    expect(changed(markRunout(paused, A2, 90, T2, spool(9), 205, far)).at(-2)).toMatchObject({
      spool_id: 9,
      ended_by: 'runout',
    });
  });

  it('a pause for it much later, or after the new spool left the slot, is the new spool’s', () => {
    expect(changed(markRunout(filled(), A2, 90, T2, null, 205, far))).toHaveLength(3);
    const gone = emptied(filled(), 62, 141);
    expect(changed(markRunout(gone, A2, 63, T2, null, 144, near))[1]).toMatchObject({
      spool_id: 9,
      to_percent: 63,
      ended_by: 'runout',
    });
  });

  it('another choice for the new spool was a mistake put right while the slot held it all the time', () => {
    const choose = (segments: readonly RecordSegment[], inTube: InTube, paused = false): RecordSegment[] =>
      changed(followAssignment(segments, only(A2, spool(11)), 80, T1, never, 180, paused, inTube));
    for (const right of [choose(filled(), near), choose(filled(), far)]) {
      expect(right).toEqual([
        expect.objectContaining({ spool_id: 7, to_percent: 60 }),
        expect.objectContaining({ spool_id: 11, from_percent: 60, to_percent: null }),
      ]);
    }
    // A change: in a pause, after the slot was empty, and once a pause has settled the run-out before.
    expect(choose(filled(), far, true)).toHaveLength(3);
    const empty = (slot: SegmentSlot) => slot.tray_id === 1;
    expect(choose(changed(noteEmptied(filled(), empty, 70, 160)), far)).toHaveLength(3);
    expect(choose(changed(markRunout(filled(), A2, 63, T2, spool(9), 144, near)), far)).toHaveLength(3);
  });

  it('a pause with the new spool still in the slot, whatever was printed since: what it can be about', () => {
    const at = (segments: readonly RecordSegment[], inTube: InTube) =>
      heldSince(segments, A2, 90, 205, inTube);
    expect(at(filled(), far)).toBe('draining');
    expect(at(filled(), near)).toBeNull();
    // The tube was dry at the pause before: neither spool.
    expect(at(changed(markRunout(filled(), A2, 63, T2, spool(9), 144, near)), far)).toBe('dry');
    // No spool came since, or the slot was empty again: no doubt.
    expect(at(emptied(), far)).toBeNull();
    const empty = (slot: SegmentSlot) => slot.tray_id === 1;
    expect(at(changed(noteEmptied(filled(), empty, 70, 160)), far)).toBeNull();
  });

  it('the new spool pulled out again at once: the old one feeds on', () => {
    const back = changed(followAssignment(filled(), () => null, 61, T1, never, 139, false, near));
    expect(back).toEqual([expect.objectContaining({ spool_id: 7, to_percent: null, emptied_percent: 60 })]);
    // Later on it has printed, and its part stays.
    expect(followAssignment(filled(), () => null, 80, T1, never, 180, false, far)).toBeNull();
  });
});

describe('the printer going on by itself from another slot', () => {
  const empty = tray(1, { present: false, material: null, color_hex: null, filament_id: null });
  const feeding = (...trays: AmsTray[]) => otherFeed(printer(trays), start());

  it('a slot named as feeding is another one only while printing, and none while the AMS reads any slot', () => {
    expect(feeding(empty, tray(3, { in_use: true }))).toEqual({ feed: A4, setting: BLACK });
    expect(feeding(tray(1, { in_use: true }), tray(3))).toBeNull();
    expect(feeding(empty, tray(3))).toBeNull();
    expect(feeding(empty, tray(0, { reading: true }), tray(3, { in_use: true }))).toBeNull();
    const look = printer([empty, tray(3, { in_use: true })]);
    for (const state of ['paused', 'preparing', 'failed'] as const)
      expect(otherFeed({ ...look, state }, start()), state).toBeNull();
  });

  it('stands in for a slot that was reported empty, or that a pause said ran out', () => {
    expect(replacedSlot(emptied(), BLACK)).toEqual(A2);
    const paused = changed(markRunout(start(), A2, 62, T1, null, 142));
    expect(replacedSlot(paused, BLACK, near)).toEqual(A2);
    expect(replacedSlot(paused, BLACK, far)).toBeNull();
  });

  it('stands in for nothing while the slot of the print still holds its spool', () => {
    // The review of 2026-12-22: one report naming another slot had ended the segment before.
    expect(replacedSlot(start(), BLACK, near)).toBeNull();
  });

  it('nor for another colour or filament ID, or one that is not known', () => {
    expect(replacedSlot(emptied(), BLUE)).toBeNull();
    expect(replacedSlot(emptied(), { ...BLACK, filament_id: 'GFA00' })).toBeNull();
    expect(replacedSlot(emptied(), { ...BLACK, color_hex: null })).toBeNull();
    const unset = emptied(segmentsAtStart([filament(1, A2, 7)], T0));
    expect(replacedSlot(unset, BLACK)).toBeNull();
  });

  it('is left open when it cannot tell which slot was replaced', () => {
    const two = segmentsAtStart([filament(1, A1, 5), filament(2, A2, 7)], T0, () => BLACK);
    expect(replacedSlot(emptied(two), BLACK)).toEqual(A2);
    const both = changed(noteEmptied(two, () => true, 60, 137, true));
    expect(replacedSlot(both, BLACK)).toBeNull();
    // Of two colours the one it has.
    const colours = segmentsAtStart([filament(1, A1, 5), filament(2, A2, 7)], T0, (slot) =>
      slot.tray_id === 0 ? BLUE : BLACK,
    );
    expect(replacedSlot(changed(noteEmptied(colours, () => true, 60, 137, true)), BLUE)).toEqual(A1);
  });

  it('closes the segment as run out and books the rest to the spool in the slot that feeds', () => {
    const segments = changed(switchFeed(emptied(), A2, A4, spool(9), 62, T1, 142));
    expect(segments).toEqual([
      expect.objectContaining({ spool_id: 7, to_percent: 62, ended_by: 'runout', resumed_at: T1 }),
      expect.objectContaining({ slot: A2, fed_from: A4, spool_id: 9, from_percent: 62, to_percent: null }),
    ]);
    expect(segments[0]).not.toHaveProperty('emptied_percent');
    expect(feedSlots(segments)).toEqual([A4]);
    expect(otherFeed(printer([empty, tray(3, { in_use: true })]), segments)).toBeNull();
    expect(usageSpans(segments, A2, 100, 228, 228)).toEqual([
      expect.objectContaining({
        spool_id: 7,
        ran_out: expect.objectContaining({ went_on_from: A4 }),
      }),
      expect.objectContaining({ spool_id: 9, fed_from: A4, from_layer: 142, to_layer: 228 }),
    ]);
  });

  it('a new spool pushed into the emptied slot meanwhile has not fed', () => {
    const filled = changed(followAssignment(emptied(), only(A2, spool(11)), 61, T1, never, 139, false, near));
    expect(replacedSlot(filled, BLACK, near)).toEqual(A2);
    expect(changed(switchFeed(filled, A2, A4, spool(9), 63, T2, 144, near))).toEqual([
      expect.objectContaining({ spool_id: 7, to_percent: 63, ended_by: 'runout', resumed_at: T2 }),
      expect.objectContaining({ spool_id: 9, fed_from: A4, from_percent: 63, from_layer: 144 }),
    ]);
  });

  it('follows the spool of the slot that feeds from then on, not the one of the empty slot', () => {
    const segments = changed(switchFeed(emptied(), A2, A4, spool(9), 62, T1, 142));
    expect(followAssignment(segments, only(A4, spool(9)), 70, T2)).toBeNull();
    const both = (slot: SegmentSlot) => (slot.tray_id === 3 ? spool(9) : spool(11));
    expect(followAssignment(segments, both, 70, T2)).toBeNull();
    const next = changed(followAssignment(segments, only(A4, spool(12)), 70, T2));
    expect(next.at(-1)).toMatchObject({ slot: A2, fed_from: A4, spool_id: 12, from_percent: 70 });
  });

  it('goes back when the slot that stood in runs out too and the first one holds a spool again', () => {
    const segments = changed(switchFeed(emptied(), A2, A4, spool(9), 62, T1, 142));
    expect(
      otherFeed(printer([tray(1, { in_use: true }), tray(3, { present: false })]), segments),
    ).toMatchObject({
      feed: A2,
    });
    expect(replacedSlot(segments, BLACK, far)).toBeNull();
    const dry = changed(noteEmptied(segments, (slot) => slot.tray_id === 3, 79, 178, true));
    expect(replacedSlot(dry, BLACK, far)).toEqual(A2);
    const back = changed(switchFeed(dry, A2, A2, spool(11), 80, T2, 180));
    expect(back.at(-1)).toMatchObject({ slot: A2, spool_id: 11, from_percent: 80 });
    expect(back.at(-1)).not.toHaveProperty('fed_from');
  });

  it('after a pause in which it was marked already: the next segment takes the other slot whole', () => {
    const paused = changed(markRunout(start(), A2, 62, T1, null, 142));
    // Named a little later than the print went on.
    const segments = changed(switchFeed(paused, A2, A4, spool(9), 63, T2, 144, near));
    expect(segments).toHaveLength(2);
    expect(segments[1]).toMatchObject({ fed_from: A4, spool_id: 9, from_percent: 62 });
  });

  it('empty as well before it printed anything: the print waits for its own slot again', () => {
    const segments = changed(switchFeed(emptied(), A2, A4, spool(9), 62, T1, 142));
    const again = changed(clearResumed(segments, A2, 62, 142));
    expect(again[0]).toMatchObject({ spool_id: 7, ended_by: 'runout', resumed_at: null });
    expect(again[1]).toMatchObject({ spool_id: null, from_percent: 62 });
    expect(again[1]).not.toHaveProperty('fed_from');
    expect(clearResumed(again, A2, 62, 142)).toBeNull();
  });

  it('without a known spool in the slot that feeds books the rest to no spool', () => {
    const segments = changed(switchFeed(emptied(), A2, A4, null, 62, T1, 142));
    expect(usageSpans(segments, A2, 100, 228, 228).map((span) => span.spool_id)).toEqual([7, null]);
  });
});

describe('the slots the printer names in the recordings', () => {
  /**
   * The looks at a recording, as if a print of the slot `own` ran all the time: how many reports name another slot as
   * feeding, with and without the rule that none counts while the AMS reads.
   */
  function named(label: string, own: SegmentSlot) {
    const segments = segmentsAtStart([filament(1, own, 7)], T0, () => BLACK);
    let state = reducePrinterState(initialPrinterState(null), { type: 'connected', at: T0 });
    let [counted, all] = [0, 0];
    for (const { topic, payload } of readRecording(recordingFile(label))) {
      if (!topic.endsWith('/report')) continue;
      const { print } = payload as { print?: Record<string, unknown> };
      const report =
        print && 'gcode_state' in print ? { print: { ...print, gcode_state: 'RUNNING' } } : payload;
      state = reducePrinterState(state, { type: 'message', at: T0, payload: report });
      if (!state.status) continue;
      const reading = readingOf(state);
      const trays = reading.ams.flatMap((unit) => unit.trays);
      const unread = reading.ams.map((unit) => ({
        ...unit,
        trays: unit.trays.map(({ reading: _reading, ...held }) => held),
      }));
      expect(trays).toHaveLength(4);
      if (otherFeed(reading, segments)) counted += 1;
      if (otherFeed({ ...reading, ams: unread }, segments)) all += 1;
    }
    return { counted, all };
  }

  it('a print from A1 never names another one', () => {
    expect(named('print-ams', A1)).toEqual({ counted: 0, all: 0 });
  });

  it('while spools are pushed in, slots are named that do not feed: none of it counts', () => {
    // A4 is loaded; the AMS reads A1, A2 and A4 in turn.
    const { counted, all } = named('slot-insert', A4);
    expect(counted).toBe(0);
    expect(all).toBeGreaterThan(0);
  });
});

describe('the external holder, which has no sensor', () => {
  const HOLDER: SegmentSlot = { ams_id: 255, tray_id: 254 };
  const onHolder = () => segmentsAtStart([filament(1, HOLDER, 7)], T0, () => BLACK);
  const ranOut = () => changed(markRunout(onHolder(), HOLDER, 62, T1, spool(7), 142));
  /** The spool that was assigned to it before the print. */
  const before = only(HOLDER, { id: 7, name: 'Spool 7', since: T0 });

  it('after a run-out what is on it is not known, whatever is still assigned', () => {
    expect(ranOut()[1]).toMatchObject({ spool_id: null, from_percent: 62 });
    expect(followAssignment(ranOut(), before, 70, T2)).toBeNull();
    const answered = changed(answerRunout(ranOut(), 0, true, T1));
    expect(answered[1]).toMatchObject({ spool_id: null });
    expect(followAssignment(answered, before, 70, T2)).toBeNull();
  });

  it('not empty: the same spool goes on, and yes after all: it does not', () => {
    const no = changed(answerRunout(ranOut(), 0, false, T1));
    expect(no[1]).toMatchObject({ spool_id: 7, spool_name: 'Spool 7' });
    expect(followAssignment(no, before, 70, T2)).toBeNull();
    expect(runoutGoesOn(no, 0, 63, 144)).toBe(true);
    expect(changed(answerRunout(no, 0, true, T2))[1]).toMatchObject({ spool_id: null, spool_name: null });
  });

  it('a spool assigned later takes everything since the run-out, also the same one assigned again', () => {
    const other = changed(
      followAssignment(ranOut(), only(HOLDER, { id: 9, name: 'Spool 9', since: T2 }), 70, T2),
    );
    expect(other).toHaveLength(2);
    expect(other[1]).toMatchObject({ spool_id: 9, from_percent: 62 });
    const same = changed(
      followAssignment(ranOut(), only(HOLDER, { id: 7, name: 'Spool 7', since: T2 }), 70, T2),
    );
    expect(same[1]).toMatchObject({ spool_id: 7, from_percent: 62 });
  });
});

describe('the slot of a run-out after the printer went on from another', () => {
  const segments = () => changed(switchFeed(emptied(), A2, A4, spool(9), 62, T1, 142));
  const ofA2 = { code: '0700-2100-0002-0001', severity: 'serious' as const };

  it('is not the first one, whose entry the printer still lists while a person pauses', () => {
    const look = printer([tray(3, { in_use: true })], { state: 'paused', hms: [ofA2] });
    expect(runoutSlot(look, feedSlots(segments()), pastFeeds(segments()))).toBeNull();
  });

  it('a code already known does not count, a new one beside it does', () => {
    const look = printer([tray(1, { in_use: true })], {
      state: 'paused',
      print_error: 0x0700_8011,
      hms: [ofA2],
    });
    expect(runoutCodes(look)).toEqual([`error ${0x0700_8011}`, ofA2.code]);
    expect(runoutSlot(withoutCodes(look, runoutCodes(look)), [A2])).toBeNull();
    expect(runoutSlot(withoutCodes(look, [ofA2.code]), [A2])).toEqual(A2);
    expect(runoutSlot(withoutCodes(look, []), [A2])).toEqual(A2);
  });

  it('is the one that feeds when that one runs out', () => {
    const look = printer([tray(3, { in_use: true })], { state: 'paused', print_error: 0x0700_8011 });
    expect(runoutSlot(look, feedSlots(segments()), pastFeeds(segments()))).toEqual(A4);
  });
});
