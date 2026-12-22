// The segments of a print (to-do `print-multi-spool-runout`): which spool was in a slot over which span of the
// progress, how a change of the assignment and a run-out close one and open the next, which slot a run-out names,
// and the spans the bookings are split by.

import { describe, expect, it } from 'vitest';
import {
  followAssignment,
  markRunout,
  noteEmptied,
  runoutSlot,
  layersUsable,
  segmentsAtStart,
  slotOfRunoutHms,
  usageSpans,
  type RunoutLook,
  type SegmentSlot,
  type SegmentSpool,
} from '../../src/services/history/segments.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import type { RecordFilament, RecordSegment } from '../../src/shared/history.ts';
import type { AmsTray, AmsUnit, ExternalSpool } from '../../src/shared/printer.ts';

const A1: SegmentSlot = { ams_id: 0, tray_id: 0 };
const A2: SegmentSlot = { ams_id: 0, tray_id: 1 };
const EXT: SegmentSlot = { ams_id: 255, tray_id: 254 };
const T0 = '2026-12-20T10:00:00Z';
const T1 = '2026-12-20T10:30:00Z';
const T2 = '2026-12-20T10:45:00Z';

const filament = (id: number, slot: SegmentSlot | null, spoolId: number | null): RecordFilament => ({
  filament_id: id,
  type: 'PLA',
  color_hex: '#FFFFFF',
  grams: 100,
  meters: 30,
  slot,
  spool_id: spoolId,
  spool_name: spoolId === null ? null : `Spool ${spoolId}`,
});

const spool = (id: number): SegmentSpool => ({ id, name: `Spool ${id}` });
/** The assignment of the slots: A1 as given, every other slot without a spool. */
const a1Holds = (held: SegmentSpool) => (slot: SegmentSlot) => (slot.tray_id === 0 ? held : null);

/** `[spool, from, to, ended_by]` of the segments of a slot. */
const rows = (segments: readonly RecordSegment[], slot: SegmentSlot = A1) =>
  segments
    .filter((s) => s.slot.ams_id === slot.ams_id && s.slot.tray_id === slot.tray_id)
    .map((s) => [s.spool_id, s.from_percent, s.to_percent, s.ended_by]);

const start = (spoolId: number | null = 7): RecordSegment[] =>
  segmentsAtStart([filament(1, A1, spoolId)], T0);

describe('the segments a record begins with', () => {
  it('one open segment per slot of the mapping, from 0 %, with the spool at the start', () => {
    const segments = segmentsAtStart(
      [filament(1, A1, 7), filament(2, A2, null), filament(3, A1, 7), filament(4, null, null)],
      T0,
    );
    expect(segments).toEqual([
      {
        slot: A1,
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: null,
        from_layer: 0,
        to_layer: null,
        opened_at: T0,
        closed_at: null,
        ended_by: null,
      },
      {
        slot: A2,
        spool_id: null,
        spool_name: null,
        from_percent: 0,
        to_percent: null,
        from_layer: 0,
        to_layer: null,
        opened_at: T0,
        closed_at: null,
        ended_by: null,
      },
    ]);
  });

  it('none for a print without a mapped filament', () => {
    expect(segmentsAtStart([filament(1, null, null)], T0)).toEqual([]);
    expect(segmentsAtStart([], T0)).toEqual([]);
  });
});

describe('a change of the assignment', () => {
  it('changes nothing while the slot holds the spool of its open segment', () => {
    expect(followAssignment(start(), a1Holds(spool(7)), 40, T1)).toBeNull();
    expect(followAssignment(start(null), a1Holds(null), 40, T1)).toBeNull();
  });

  it('closes the open segment at the progress and opens one for the new spool', () => {
    const next = followAssignment(start(), a1Holds(spool(9)), 62, T1);
    expect(next).toEqual([
      expect.objectContaining({
        spool_id: 7,
        from_percent: 0,
        to_percent: 62,
        closed_at: T1,
        ended_by: 'spool_change',
      }),
      {
        slot: A1,
        spool_id: 9,
        spool_name: 'Spool 9',
        from_percent: 62,
        to_percent: null,
        from_layer: null,
        to_layer: null,
        opened_at: T1,
        closed_at: null,
        ended_by: null,
      },
    ]);
  });

  it('never changes the list it was given', () => {
    const before = start();
    const copy = structuredClone(before);
    followAssignment(before, a1Holds(spool(9)), 62, T1);
    markRunout(before, A1, 62, T1, spool(7));
    expect(before).toEqual(copy);
  });

  it('at 0 %, before the print began: the open segment takes the new spool in place', () => {
    const next = followAssignment(start(), a1Holds(spool(9)), 0, T1);
    expect(rows(next ?? [])).toEqual([[9, 0, null, null]]);
    expect(next?.[0]).toMatchObject({ spool_name: 'Spool 9', opened_at: T1 });
  });

  it('at 100 %: the first spool keeps the whole print, the new one opens with nothing to book', () => {
    const next = followAssignment(start(), a1Holds(spool(9)), 100, T1) ?? [];
    expect(rows(next)).toEqual([
      [7, 0, 100, 'spool_change'],
      [9, 100, null, null],
    ]);
    expect(usageSpans(next, A1, 100)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 100,
        from_layer: null,
        to_layer: null,
        runout: false,
      },
    ]);
  });

  it('two changes in one slot: three segments without a gap', () => {
    const second = followAssignment(start(), a1Holds(spool(9)), 30, T1) ?? [];
    const third = followAssignment(second, a1Holds(spool(11)), 75, T2) ?? [];
    expect(rows(third)).toEqual([
      [7, 0, 30, 'spool_change'],
      [9, 30, 75, 'spool_change'],
      [11, 75, null, null],
    ]);
  });

  it('a slot that only loses its assignment keeps its segment: the spool feeds on from the path', () => {
    // The AMS reports the slot empty once the end of the filament has left it; the print goes on with what is in
    // the tube, often to its end. A release by hand proves no swap either.
    expect(followAssignment(start(), a1Holds(null), 97, T1)).toBeNull();
    expect(usageSpans(start(), A1, 100)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 100,
        from_layer: null,
        to_layer: null,
        runout: false,
      },
    ]);
  });

  it('an emptied slot, then another spool assigned: the new one begins where it was assigned', () => {
    const segments = start();
    expect(followAssignment(segments, a1Holds(null), 40, T1)).toBeNull();
    const filled = followAssignment(segments, a1Holds(spool(9)), 40, T2) ?? [];
    expect(rows(filled)).toEqual([
      [7, 0, 40, 'spool_change'],
      [9, 40, null, null],
    ]);
  });

  it('a spool moved to another slot has left: its segment closes, and the slot goes on without a spool', () => {
    const moved = followAssignment(start(), a1Holds(null), 40, T1, (id) => id === 7) ?? [];
    expect(rows(moved)).toEqual([
      [7, 0, 40, 'spool_change'],
      [null, 40, null, null],
    ]);
    // Another spool, not this one, sits elsewhere: nothing.
    expect(followAssignment(start(), a1Holds(null), 40, T1, (id) => id === 99)).toBeNull();
  });

  it('a slot that loses its assignment before anything was printed from it holds no spool', () => {
    // The spool at the start was not there after all (the AMS reports the slot empty before the print begins).
    expect(rows(followAssignment(start(), a1Holds(null), 0, T1) ?? [])).toEqual([[null, 0, null, null]]);
  });

  it('a slot without a spool takes the one assigned later for its whole span: it was in there all along', () => {
    const named = followAssignment(start(null), a1Holds(spool(9)), 55, T1) ?? [];
    expect(rows(named)).toEqual([[9, 0, null, null]]);
    // The time it opened stays: it was not put in now.
    expect(named[0]).toMatchObject({ opened_at: T0, spool_name: 'Spool 9' });
  });

  it('follows each slot of the print on its own, and no other slot', () => {
    const segments = segmentsAtStart([filament(1, A1, 7), filament(2, A2, 8)], T0);
    const holds = (slot: SegmentSlot) => (slot.tray_id === 0 ? spool(7) : spool(12));
    const next = followAssignment(segments, holds, 50, T1) ?? [];
    expect(rows(next, A1)).toEqual([[7, 0, null, null]]);
    expect(rows(next, A2)).toEqual([
      [8, 0, 50, 'spool_change'],
      [12, 50, null, null],
    ]);
  });

  it('keeps the progress within 0 to 100 and takes one that is not a number as 0', () => {
    expect(rows(followAssignment(start(), a1Holds(spool(9)), 140, T1) ?? [])).toEqual([
      [7, 0, 100, 'spool_change'],
      [9, 100, null, null],
    ]);
    expect(rows(followAssignment(start(), a1Holds(spool(9)), Number.NaN, T1) ?? [])).toEqual([
      [9, 0, null, null],
    ]);
  });
});

describe('a run-out', () => {
  it('closes the open segment as run out and goes on with the spool that is still assigned', () => {
    const next = markRunout(start(), A1, 62, T1, spool(7)) ?? [];
    expect(rows(next)).toEqual([
      [7, 0, 62, 'runout'],
      [7, 62, null, null],
    ]);
    expect(next[0]).toMatchObject({ closed_at: T1 });
  });

  it('is marked once while the printer keeps reporting it during the pause', () => {
    const once = markRunout(start(), A1, 62, T1, spool(7)) ?? [];
    expect(markRunout(once, A1, 62, T2, spool(7))).toBeNull();
    expect(markRunout(once, A1, 62, T2, null)).toBeNull();
  });

  it('then the AMS reports the slot empty and another spool is assigned: old to the run-out, new from it', () => {
    const marked = markRunout(start(), A1, 62, T1, spool(7)) ?? [];
    const emptied = followAssignment(marked, a1Holds(null), 62, T1) ?? [];
    expect(rows(emptied)).toEqual([
      [7, 0, 62, 'runout'],
      [null, 62, null, null],
    ]);
    const swapped = followAssignment(emptied, a1Holds(spool(9)), 62, T2) ?? [];
    expect(rows(swapped)).toEqual([
      [7, 0, 62, 'runout'],
      [9, 62, null, null],
    ]);
    // The printer still shows the code until the print goes on: nothing is marked onto the new spool.
    expect(markRunout(swapped, A1, 62, T2, spool(9))).toBeNull();
  });

  it('seen after the AMS reported the slot empty: the spool printed on to the pause, then nothing is known', () => {
    // The slot empties at 58 % (the segment stays), the printer pauses for the run-out at 62 %.
    const segments = start();
    expect(followAssignment(segments, a1Holds(null), 58, T1)).toBeNull();
    const marked = markRunout(segments, A1, 62, T2, null) ?? [];
    expect(rows(marked)).toEqual([
      [7, 0, 62, 'runout'],
      [null, 62, null, null],
    ]);
  });

  it('nothing assigned after it: the rest of the print has no spool; assigned late, the new spool takes it whole', () => {
    const marked = markRunout(start(), A1, 62, T1, null) ?? [];
    expect(
      usageSpans(marked, A1, 100).map((s) => [s.spool_id, s.from_percent, s.to_percent, s.runout]),
    ).toEqual([
      [7, 0, 62, true],
      [null, 62, 100, false],
    ]);
    // Scanned only at 80 %: it has fed since the run-out.
    const late = followAssignment(marked, a1Holds(spool(9)), 80, T2) ?? [];
    expect(rows(late)).toEqual([
      [7, 0, 62, 'runout'],
      [9, 62, null, null],
    ]);
  });

  it('when another spool was assigned at that very progress before the code was seen: the mark goes onto the old one', () => {
    const swapped = followAssignment(start(), a1Holds(spool(9)), 62, T1) ?? [];
    expect(rows(swapped)[0]).toEqual([7, 0, 62, 'spool_change']);
    expect(rows(markRunout(swapped, A1, 62, T2, spool(9)) ?? [])).toEqual([
      [7, 0, 62, 'runout'],
      [9, 62, null, null],
    ]);
  });

  it('followed by the same spool pushed in again: its segments stay one span for the booking', () => {
    const marked = markRunout(start(), A1, 62, T1, spool(7)) ?? [];
    const emptied = followAssignment(marked, a1Holds(null), 62, T1) ?? [];
    const again = followAssignment(emptied, a1Holds(spool(7)), 62, T2) ?? [];
    expect(rows(again)).toEqual([
      [7, 0, 62, 'runout'],
      [7, 62, null, null],
    ]);
    expect(usageSpans(again, A1, 100)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 100,
        from_layer: null,
        to_layer: null,
        runout: false,
      },
    ]);
  });

  it('a second one later in the print is marked again', () => {
    const first = markRunout(start(), A1, 30, T1, spool(7)) ?? [];
    const second = markRunout(first, A1, 80, T2, spool(7)) ?? [];
    expect(rows(second)).toEqual([
      [7, 0, 30, 'runout'],
      [7, 30, 80, 'runout'],
      [7, 80, null, null],
    ]);
  });

  it('at 0 %, before anything was printed: marked once all the same', () => {
    const marked = markRunout(start(), A1, 0, T1, spool(7)) ?? [];
    expect(rows(marked)).toEqual([
      [7, 0, 0, 'runout'],
      [7, 0, null, null],
    ]);
    expect(markRunout(marked, A1, 0, T2, spool(7))).toBeNull();
  });

  it('marks nothing in a slot the print does not feed from, nor in a segment without a spool or a span', () => {
    expect(markRunout(start(), A2, 40, T1, spool(7))).toBeNull();
    expect(markRunout(start(null), A1, 0, T1, null)).toBeNull();
  });

  it('ends a segment without a spool: a spool assigned afterwards takes only the span since the run-out', () => {
    // No spool assigned at the start (an untracked spool feeds the slot); it runs out at 40 %.
    const ran = markRunout(start(null), A1, 40, T1, null) ?? [];
    expect(rows(ran)).toEqual([
      [null, 0, 40, 'runout'],
      [null, 40, null, null],
    ]);
    expect(markRunout(ran, A1, 40, T2, null)).toBeNull();
    // Spool 9 is pushed in and scanned during the pause: it counts from the run-out, not from the start.
    const scanned = followAssignment(ran, a1Holds(spool(9)), 40, T2) ?? [];
    expect(rows(scanned)).toEqual([
      [null, 0, 40, 'runout'],
      [9, 40, null, null],
    ]);
    // Scanned only at 70 %: it was in the slot since the run-out, and takes that span whole.
    expect(rows(followAssignment(ran, a1Holds(spool(9)), 70, T2) ?? [])).toEqual([
      [null, 0, 40, 'runout'],
      [9, 40, null, null],
    ]);
  });

  it('after a run-out with nothing assigned, the untracked spool pushed in runs out too: both spans without a spool', () => {
    const unknown = markRunout(start(), A1, 40, T1, null) ?? [];
    const again = markRunout(unknown, A1, 55, T2, null) ?? [];
    expect(rows(again)).toEqual([
      [7, 0, 40, 'runout'],
      [null, 40, 55, 'runout'],
      [null, 55, null, null],
    ]);
    const scanned = followAssignment(again, a1Holds(spool(9)), 55, T2) ?? [];
    expect(
      usageSpans(scanned, A1, 100).map((s) => [s.spool_id, s.from_percent, s.to_percent, s.runout]),
    ).toEqual([
      [7, 0, 40, true],
      [null, 40, 55, true],
      [9, 55, 100, false],
    ]);
  });
});

describe('a spool assigned to a segment without a spool that may have come later', () => {
  /** A1 reported empty, every other slot not. */
  const a1Empty = (slot: SegmentSlot) => slot.tray_id === 0;
  const none = () => false;

  it('keeps where the slot of an open segment without a spool was last reported empty, once something was printed', () => {
    // Nothing printed yet, a slot with a known spool in a pause, a slot not empty: nothing to keep.
    expect(noteEmptied(start(null), a1Empty, 0)).toBeNull();
    expect(noteEmptied(start(7), a1Empty, 40, null, false)).toBeNull();
    expect(noteEmptied(start(null), none, 40)).toBeNull();

    const emptied = noteEmptied(start(null), a1Empty, 60, 120) ?? [];
    expect(emptied[0]).toMatchObject({
      spool_id: null,
      to_percent: null,
      emptied_percent: 60,
      emptied_layer: 120,
    });
    // The same look again changes nothing; the print going on while the slot stays empty moves it along.
    expect(noteEmptied(emptied, a1Empty, 60, 120)).toBeNull();
    expect(noteEmptied(emptied, a1Empty, 61, 122)?.[0]).toMatchObject({
      emptied_percent: 61,
      emptied_layer: 122,
    });
    // Never changes the list it was given.
    expect(emptied[0]?.emptied_percent).toBe(60);
  });

  it('a run-out the bridge did not recognise: the spool assigned in the pause takes only what came after it', () => {
    // An untracked spool feeds A1 from the start; it runs out at 60 % with a code the bridge does not know.
    const emptied = noteEmptied(start(null), a1Empty, 60, 120) ?? [];
    const scanned = followAssignment(emptied, a1Holds(spool(9)), 60, T2, undefined, 120, true) ?? [];
    expect(rows(scanned)).toEqual([
      [null, 0, 60, 'runout'],
      [9, 60, null, null],
    ]);
    expect(scanned[1]?.from_layer).toBe(120);
    expect(scanned[1]?.emptied_percent).toBeUndefined();
    expect(usageSpans(scanned, A1, 100).map((s) => [s.spool_id, s.from_percent, s.to_percent])).toEqual([
      [null, 0, 60],
      [9, 60, 100],
    ]);
    // Scanned only after the print went on, at 70 %: it still counts from where the slot was last seen empty.
    expect(rows(followAssignment(emptied, a1Holds(spool(9)), 70, T2, undefined, 140) ?? [])).toEqual([
      [null, 0, 60, 'runout'],
      [9, 60, null, null],
    ]);
    // When the run-out code is seen after all, in the same pause, it is the one marked already.
    expect(markRunout(scanned, A1, 60, T2, spool(9), 120)).toBeNull();
  });

  it('assigned while the printer is paused, the slot not seen empty: the segment ends at the progress of the moment', () => {
    const scanned = followAssignment(start(null), a1Holds(spool(9)), 60, T2, undefined, null, true) ?? [];
    expect(rows(scanned)).toEqual([
      [null, 0, 60, 'spool_change'],
      [9, 60, null, null],
    ]);
    // The run-out code of this pause seen only afterwards: it marks the segment without a spool, nothing else.
    expect(rows(markRunout(scanned, A1, 60, T2, spool(9)) ?? [])).toEqual([
      [null, 0, 60, 'runout'],
      [9, 60, null, null],
    ]);
  });

  it('neither paused nor seen empty: the spool was in the slot all along, and takes the segment whole', () => {
    expect(rows(followAssignment(start(null), a1Holds(spool(9)), 70, T2) ?? [])).toEqual([
      [9, 0, null, null],
    ]);
    // Nothing printed yet: in place, paused or not.
    expect(
      rows(followAssignment(start(null), a1Holds(spool(9)), 0, T2, undefined, null, true) ?? []),
    ).toEqual([[9, 0, null, null]]);
  });

  it('a run-out the bridge recognised: the slot empty in that pause keeps nothing, and a spool scanned later takes the span since', () => {
    const ran = markRunout(start(7), A1, 40, T1, null) ?? [];
    // Still paused at 40 %, the slot empty: nothing printed in the new segment yet.
    expect(noteEmptied(ran, a1Empty, 40)).toBeNull();
    // Spool 9 pushed in, the print resumed, scanned at 50 %.
    expect(rows(followAssignment(ran, a1Holds(spool(9)), 50, T2) ?? [])).toEqual([
      [7, 0, 40, 'runout'],
      [9, 40, null, null],
    ]);
  });
});

describe('the slot of a run-out', () => {
  const tray = (slot: number, inUse: boolean): AmsTray =>
    ({ slot, present: true, in_use: inUse }) as unknown as AmsTray;
  const unit = (id: number, feeding: number | null): AmsUnit =>
    ({ id, trays: [0, 1, 2, 3].map((slot) => tray(slot, slot === feeding)) }) as unknown as AmsUnit;
  const look = (values: Partial<RunoutLook>): RunoutLook => ({
    ...emptyReading(null),
    state: 'paused',
    print_error: null,
    hms: [],
    ams: [unit(0, null)],
    external_spool: null,
    ...values,
  });
  const hms = (code: string) => [{ code, severity: 'serious' }] as RunoutLook['hms'];
  /** `0700-8011`: a run-out as `print_error` names it. */
  const RUNOUT = 0x0700_8011;

  it('reads the unit and the slot of an HMS run-out entry', () => {
    expect(slotOfRunoutHms('0700-2000-0002-0001')).toEqual({ ams_id: 0, tray_id: 0 });
    expect(slotOfRunoutHms('0701-2300-0002-0001')).toEqual({ ams_id: 1, tray_id: 3 });
    expect(slotOfRunoutHms('07FF-2000-0002-0001')).toEqual(EXT);
    expect(slotOfRunoutHms('1800-2000-0002-0001')).toEqual({ ams_id: 128, tray_id: 0 });
    expect(slotOfRunoutHms('0700-2000-0002-0002')).toBeNull();
    expect(slotOfRunoutHms('0300-9600-0003-0001')).toBeNull();
  });

  it('names the slot of the HMS entry, when the print feeds from it', () => {
    expect(runoutSlot(look({ hms: hms('0700-2100-0002-0001') }), [A1, A2])).toEqual(A2);
    expect(runoutSlot(look({ hms: hms('07FF-2000-0002-0001') }), [EXT])).toEqual(EXT);
  });

  it('else the slot the printer feeds from, else the only slot of the print', () => {
    expect(runoutSlot(look({ print_error: RUNOUT, ams: [unit(0, 1)] }), [A1, A2])).toEqual(A2);
    const external = { in_use: true } as unknown as ExternalSpool;
    expect(runoutSlot(look({ print_error: RUNOUT, external_spool: external }), [A1, EXT])).toEqual(EXT);
    expect(runoutSlot(look({ print_error: RUNOUT }), [A1])).toEqual(A1);
    // Two slots and nothing that tells them apart: none is marked.
    expect(runoutSlot(look({ print_error: RUNOUT }), [A1, A2])).toBeNull();
    // The entry names a slot the print does not use, and nothing feeds: the only slot of the print.
    expect(runoutSlot(look({ hms: hms('0700-2300-0002-0001') }), [A1])).toEqual(A1);
  });

  it('names none unless the printer is paused for a run-out', () => {
    expect(runoutSlot(look({ state: 'printing', print_error: RUNOUT }), [A1])).toBeNull();
    expect(runoutSlot(look({}), [A1])).toBeNull();
    // A pause for another reason: a plate warning, a filament prompt of the external holder.
    expect(runoutSlot(look({ print_error: 0x0500_8051 }), [A1])).toBeNull();
    expect(runoutSlot(look({ print_error: 0x07ff_c006 }), [A1])).toBeNull();
    expect(runoutSlot(look({ print_error: RUNOUT }), [])).toBeNull();
  });
});

describe('the spans of a slot for the bookings', () => {
  it('one span for a print without a change, cut at how far it got', () => {
    expect(usageSpans(start(), A1, 100)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 100,
        from_layer: null,
        to_layer: null,
        runout: false,
      },
    ]);
    expect(usageSpans(start(), A1, 40)[0]).toMatchObject({ from_percent: 0, to_percent: 40 });
  });

  it('none when nothing was printed, and for a slot without segments', () => {
    expect(usageSpans(start(), A1, 0)).toEqual([]);
    expect(usageSpans(start(), A2, 100)).toEqual([]);
    expect(usageSpans([], A1, 100)).toEqual([]);
  });

  it('one per spool, the run-out marked on the span it ended', () => {
    const marked = markRunout(start(), A1, 62, T1, spool(7)) ?? [];
    const swapped = followAssignment(marked, a1Holds(spool(9)), 62, T2) ?? [];
    expect(usageSpans(swapped, A1, 100)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 62,
        from_layer: null,
        to_layer: null,
        runout: true,
        ran_out: { at: T1, percent: 62, layer: null, resumed_at: null, empty: null, went_on_from: null },
      },
      {
        spool_id: 9,
        spool_name: 'Spool 9',
        from_percent: 62,
        to_percent: 100,
        from_layer: null,
        to_layer: null,
        runout: false,
      },
    ]);
  });

  it('a print that ended before a later segment began leaves that one out', () => {
    const swapped = followAssignment(start(), a1Holds(spool(9)), 62, T1) ?? [];
    // The record keeps the highest progress, so the end cannot be below 62 – and if it ever were, the first spool
    // gets what there is.
    expect(usageSpans(swapped, A1, 50)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 50,
        from_layer: null,
        to_layer: null,
        runout: false,
      },
    ]);
  });

  it('by layers when every boundary kept its layer: the spans in layers, the progress beside them', () => {
    // Changed at layer 19 of 38 while the progress said 46 %; then a run-out at layer 30 (61 %), the same spool again.
    const swapped = followAssignment(start(), a1Holds(spool(9)), 46, T1, undefined, 19) ?? [];
    expect(swapped.map((s) => [s.from_layer, s.to_layer])).toEqual([
      [0, 19],
      [19, null],
    ]);
    const ran = markRunout(swapped, A1, 61, T2, spool(9), 30) ?? [];
    expect(layersUsable(ran, A1, 38, 38)).toBe(true);
    expect(usageSpans(ran, A1, 100, 38, 38)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 46,
        from_layer: 0,
        to_layer: 19,
        runout: false,
      },
      {
        spool_id: 9,
        spool_name: 'Spool 9',
        from_percent: 46,
        to_percent: 100,
        from_layer: 19,
        to_layer: 38,
        runout: false,
      },
    ]);
    // A cancelled print, cut at the layer it reached.
    expect(usageSpans(ran, A1, 50, 10, 38)).toEqual([
      {
        spool_id: 7,
        spool_name: 'Spool 7',
        from_percent: 0,
        to_percent: 46,
        from_layer: 0,
        to_layer: 10,
        runout: false,
      },
    ]);
    // A change within one percent but across a layer still has a span: the open segment is not changed in place.
    const sameStep = followAssignment(swapped, a1Holds(spool(11)), 46, T2, undefined, 20) ?? [];
    expect(rows(sameStep)).toEqual([
      [7, 0, 46, 'spool_change'],
      [9, 46, 46, 'spool_change'],
      [11, 46, null, null],
    ]);
    expect(usageSpans(sameStep, A1, 100, 38, 38).map((s) => [s.spool_id, s.from_layer, s.to_layer])).toEqual([
      [7, 0, 19],
      [9, 19, 20],
      [11, 20, 38],
    ]);
  });

  it('by the progress without a usable layer count', () => {
    const swapped = followAssignment(start(), a1Holds(spool(9)), 46, T1, undefined, 19) ?? [];
    expect(layersUsable(swapped, A1, null, 38)).toBe(false);
    expect(layersUsable(swapped, A1, 38, null)).toBe(false);
    expect(layersUsable(swapped, A1, 38, 0)).toBe(false);
    expect(layersUsable(swapped, A1, 0, 38)).toBe(false);
    expect(layersUsable(swapped, A1, 39, 38)).toBe(false);
    // A boundary without a layer, or one above the count.
    expect(layersUsable(followAssignment(start(), a1Holds(spool(9)), 46, T1) ?? [], A1, 38, 38)).toBe(false);
    expect(
      layersUsable(followAssignment(start(), a1Holds(spool(9)), 46, T1, undefined, 40) ?? [], A1, 38, 38),
    ).toBe(false);
    // Segments from before the layers were kept.
    const old = swapped.map(({ from_layer: _from, to_layer: _to, ...rest }) => rest);
    expect(layersUsable(old, A1, 38, 38)).toBe(false);
    expect(usageSpans(old, A1, 100, 38, 38).map((s) => [s.from_percent, s.to_percent, s.from_layer])).toEqual(
      [
        [0, 46, null],
        [46, 100, null],
      ],
    );
  });

  it('a spool moved away leaves the rest of the print without a spool', () => {
    const moved = followAssignment(start(), a1Holds(null), 20, T1, () => true) ?? [];
    expect(usageSpans(moved, A1, 100).map((s) => [s.spool_id, s.from_percent, s.to_percent])).toEqual([
      [7, 0, 20],
      [null, 20, 100],
    ]);
  });
});
