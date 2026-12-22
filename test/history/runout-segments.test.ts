// What a run-out adds to the segments of a print (variant B of the owner, 2026-12-22): the answer to "was the spool
// empty?", when the print went on, and the printer going on by itself from another slot with the same filament.

import { describe, expect, it } from 'vitest';
import {
  answerRunout,
  clearResumed,
  feedSlots,
  followAssignment,
  latestRunout,
  markRunout,
  noteResumed,
  pastFeeds,
  runoutGoesOn,
  runoutSlot,
  segmentsAtStart,
  switchedFeed,
  switchFeed,
  usageSpans,
  type SegmentSlot,
  type SegmentSpool,
  type SlotSetting,
} from '../../src/services/history/segments.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { RecordSegmentSchema, type RecordFilament, type RecordSegment } from '../../src/shared/history.ts';
import type { AmsTray, PrinterReading } from '../../src/shared/printer.ts';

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

describe('the printer going on by itself from another slot', () => {
  const empty = tray(1, { present: false, material: null, color_hex: null, filament_id: null });

  it('is seen when it feeds from a slot the print is not mapped to, and the print’s slot is empty', () => {
    const look = printer([empty, tray(3, { in_use: true })]);
    expect(switchedFeed(look, start(), never)).toEqual({ slot: A2, feed: A4, emptied: true });
  });

  it('is seen as well when the print fed from its slot before, whatever that slot says', () => {
    const look = printer([tray(1), tray(3, { in_use: true })]);
    expect(switchedFeed(look, start(), (slot) => slot.tray_id === 1)).toEqual({
      slot: A2,
      feed: A4,
      emptied: false,
    });
  });

  it('is not the spool of the print before, still loaded while this one begins', () => {
    const look = printer([tray(1), tray(3, { in_use: true })]);
    expect(switchedFeed(look, start(), never)).toBeNull();
    expect(switchedFeed({ ...look, state: 'preparing' }, start(), () => true)).toBeNull();
  });

  it('is no change of colour within the print', () => {
    const segments = segmentsAtStart([filament(1, A1, 5), filament(2, A2, 7)], T0, (slot) =>
      slot.tray_id === 0 ? BLUE : BLACK,
    );
    expect(switchedFeed(printer([tray(0, { in_use: true }), tray(1)]), segments, () => true)).toBeNull();
    // One of its slots replaced: the one with the same filament ID and colour.
    const look = printer([tray(0, { color_hex: BLUE.color_hex }), tray(1), tray(3, { in_use: true })]);
    expect(switchedFeed(look, segments, () => true)).toMatchObject({ slot: A2, feed: A4 });
  });

  it('is left open when it cannot tell which slot was replaced', () => {
    const segments = segmentsAtStart([filament(1, A1, 5), filament(2, A2, 7)], T0, () => BLACK);
    const look = printer([tray(0), tray(1), tray(3, { in_use: true })]);
    expect(switchedFeed(look, segments, () => true)).toBeNull();
    const one = printer([tray(0), empty, tray(3, { in_use: true })]);
    expect(switchedFeed(one, segments, () => true)).toMatchObject({ slot: A2, feed: A4 });
  });

  it('closes the segment as run out and books the rest to the spool in the slot that feeds', () => {
    const segments = changed(switchFeed(start(), A2, A4, spool(9), 62, T1, 142, true));
    expect(segments).toEqual([
      expect.objectContaining({ spool_id: 7, to_percent: 62, ended_by: 'runout', resumed_at: T1 }),
      expect.objectContaining({ slot: A2, fed_from: A4, spool_id: 9, from_percent: 62, to_percent: null }),
    ]);
    expect(feedSlots(segments)).toEqual([A4]);
    expect(switchedFeed(printer([empty, tray(3, { in_use: true })]), segments, never)).toBeNull();
    expect(usageSpans(segments, A2, 100, 228, 228)).toEqual([
      expect.objectContaining({
        spool_id: 7,
        ran_out: expect.objectContaining({ went_on_from: A4 }),
      }),
      expect.objectContaining({ spool_id: 9, fed_from: A4, from_layer: 142, to_layer: 228 }),
    ]);
  });

  it('follows the spool of the slot that feeds from then on, not the one of the empty slot', () => {
    const segments = changed(switchFeed(start(), A2, A4, spool(9), 62, T1, 142, true));
    expect(followAssignment(segments, only(A4, spool(9)), 70, T2)).toBeNull();
    const both = (slot: SegmentSlot) => (slot.tray_id === 3 ? spool(9) : spool(11));
    expect(followAssignment(segments, both, 70, T2)).toBeNull();
    const next = changed(followAssignment(segments, only(A4, spool(12)), 70, T2));
    expect(next.at(-1)).toMatchObject({ slot: A2, fed_from: A4, spool_id: 12, from_percent: 70 });
  });

  it('goes back when the slot that stood in runs out too and the first one holds a spool again', () => {
    const segments = changed(switchFeed(start(), A2, A4, spool(9), 62, T1, 142, true));
    const look = printer([tray(1, { in_use: true }), tray(3, { present: false })]);
    expect(switchedFeed(look, segments, never)).toEqual({ slot: A2, feed: A2, emptied: true });
    const back = changed(switchFeed(segments, A2, A2, spool(11), 80, T2, 180, true));
    expect(back.at(-1)).toMatchObject({ slot: A2, spool_id: 11, from_percent: 80 });
    expect(back.at(-1)).not.toHaveProperty('fed_from');
  });

  it('after a pause in which it was marked already: the next segment takes the other slot in place', () => {
    const paused = changed(markRunout(start(), A2, 62, T1, null, 142));
    const segments = changed(switchFeed(paused, A2, A4, spool(9), 62, T2, 142, true));
    expect(segments).toHaveLength(2);
    expect(segments[1]).toMatchObject({ fed_from: A4, spool_id: 9, from_percent: 62 });
  });

  it('chosen by a person in a pause without a run-out is a change of the spool, no question', () => {
    const segments = changed(switchFeed(start(), A2, A4, spool(9), 62, T1, 142, false));
    expect(segments[0]).toMatchObject({ ended_by: 'spool_change' });
  });

  it('without a known spool in the slot that feeds books the rest to no spool', () => {
    const segments = changed(switchFeed(start(), A2, A4, null, 62, T1, 142, true));
    expect(usageSpans(segments, A2, 100, 228, 228).map((span) => span.spool_id)).toEqual([7, null]);
  });
});

describe('the slot of a run-out after the printer went on from another', () => {
  const segments = () => changed(switchFeed(start(), A2, A4, spool(9), 62, T1, 142, true));
  const ofA2 = { code: '0700-2100-0002-0001', severity: 'serious' as const };

  it('is not the first one, whose entry the printer still lists while a person pauses', () => {
    const look = printer([tray(3, { in_use: true })], { state: 'paused', hms: [ofA2] });
    expect(runoutSlot(look, feedSlots(segments()), pastFeeds(segments()))).toBeNull();
  });

  it('is the one that feeds when that one runs out', () => {
    const look = printer([tray(3, { in_use: true })], { state: 'paused', print_error: 0x0700_8011 });
    expect(runoutSlot(look, feedSlots(segments()), pastFeeds(segments()))).toEqual(A4);
  });
});
