// What a run-out means right now: whether the printer waits, the question, what goes on instead, the slots with the
// same filament, and when a resume is refused.

import { describe, expect, it } from 'vitest';
import { planUsage } from '../../src/services/channel/bookings.ts';
import { answerRunout, noteResumed, switchFeed } from '../../src/services/history/segments.ts';
import { parseRunoutId, runoutOf, type RunoutInput } from '../../src/services/runout/rules.ts';
import { slotCodeOf, takenByRunout } from '../../src/services/runout/service.ts';
import type { RecordSegment } from '../../src/shared/history.ts';
import { RunoutSchema } from '../../src/shared/runout.ts';
import {
  A2,
  A4,
  BLUE,
  emptySlot,
  NEW,
  OLD,
  PLA_BLACK,
  ranOut,
  record,
  slot,
  spool,
  T1,
  T2,
} from './fixtures.ts';

const SPOOLS = [OLD, NEW, BLUE];
/** The printer paused at 62 % because A2 ran out, A2 empty, nothing else of that filament around. */
function look(segments: RecordSegment[] = ranOut(), change: Partial<RunoutInput> = {}) {
  const runout = runoutOf({
    record: record(segments),
    reading: { state: 'paused' },
    slots: { fresh: true, slots: [slot(0, null, { present: null }), emptySlot(1), emptySlot(3)] },
    spool: (id) => SPOOLS.find((known) => known.id === id) ?? null,
    taken: () => 62,
    booked: true,
    ...change,
  });
  if (runout) expect(RunoutSchema.safeParse(runout).error).toBeUndefined();
  return runout;
}
const slots = (...list: ReturnType<typeof slot>[]) => ({ slots: { fresh: true, slots: list } });

describe('a slot that ran out', () => {
  it('names the slot, the spool, where the print waits, and what would be left on the spool', () => {
    expect(look()).toEqual({
      id: '41-0',
      job_id: 5,
      request_id: 17,
      slot: A2,
      ran_out_at: T1,
      percent: 62,
      layer: 142,
      waiting: true,
      slot_present: false,
      resume_blocked: true,
      filament: PLA_BLACK,
      spool: {
        id: 7,
        name: 'PLA Black',
        material: 'PLA',
        color_name: 'Black',
        color_hex: '#161616',
        quantity_g: 106,
      },
      left_g: 44,
      question: true,
      empty: null,
      next: null,
      choose_spool: false,
      others: [],
    });
  });

  it('is nothing without a run-out, for a print without a job, and once the print ended', () => {
    const print = record(ranOut());
    expect(look([])).toBeNull();
    expect(look(ranOut(), { record: { ...print, job_id: null } })).toBeNull();
    expect(look(ranOut(), { record: { ...print, finished_at: T2, result: 'completed' } })).toBeNull();
  });

  it('asks nothing without a known spool, nor when no usage is booked in the app', () => {
    expect(look(ranOut(null, null))).toMatchObject({ spool: null, left_g: null, question: false });
    expect(look(ranOut(), { booked: false })).toMatchObject({ question: false });
  });

  it('keeps the name of a spool the copy does not have any more', () => {
    expect(look(ranOut(), { spool: () => null })).toMatchObject({
      spool: { id: 7, name: 'PLA Black', quantity_g: null },
      left_g: null,
      question: true,
    });
  });

  it('never leaves less than nothing on the spool', () => {
    expect(look(ranOut(), { taken: () => 200 })?.left_g).toBe(0);
  });

  it('carries the answer', () => {
    expect(look(answerRunout(ranOut(), 0, true, T1) ?? [])?.empty).toBe(true);
    expect(look(answerRunout(ranOut(), 0, false, T1) ?? [])?.empty).toBe(false);
  });
});

describe('the spool pushed in', () => {
  it('unknown: which one it is has to be chosen; the resume is free', () => {
    expect(look(ranOut(), slots(slot(1, null)))).toMatchObject({
      slot_present: true,
      resume_blocked: false,
      choose_spool: true,
      next: null,
    });
  });

  it('scanned: it is named, with whether its colour is the same', () => {
    const black = look(ranOut({ id: 9, name: 'PLA Black' }), slots(slot(1, NEW)));
    expect(black).toMatchObject({
      resume_blocked: false,
      choose_spool: false,
      next: { slot: A2, by_itself: false, spool: { id: 9, quantity_g: 1000 }, same_color: true },
    });
    const blue = look(ranOut({ id: 11, name: 'PLA Blue' }), slots(slot(1, BLUE)));
    expect(blue?.next).toMatchObject({ spool: { color_name: 'Blue' }, same_color: false });
  });

  it('the same one again: the question is over once it prints on', () => {
    const again = ranOut({ id: 7, name: 'PLA Black' });
    expect(look(again, slots(slot(1, OLD)))).toMatchObject({ next: null, question: true });
    const print = { ...record(again), progress_percent: 63, layer_current: 145 };
    expect(look(again, { record: print, reading: { state: 'printing' } })).toBeNull();
  });

  it('and printed on: nothing waits, the question stays until the end', () => {
    const segments = noteResumed(ranOut({ id: 9, name: 'PLA Black' }), T2) ?? [];
    const print = { ...record(segments), progress_percent: 70, layer_current: 160 };
    expect(
      look(segments, { record: print, reading: { state: 'printing' }, ...slots(slot(1, NEW)) }),
    ).toMatchObject({ waiting: false, resume_blocked: false, question: true, empty: null });
    // A person's pause later on is no wait for filament, also with the slot empty again.
    expect(look(segments, { record: print, ...slots(emptySlot(1)) })).toMatchObject({
      waiting: false,
      resume_blocked: false,
    });
  });
});

describe('a print begun before the bridge kept what the slot was set to', () => {
  it('takes the filament from the spool', () => {
    const old = ranOut().map((segment) => ({ ...segment, setting: undefined }));
    expect(look(old, slots(emptySlot(1), slot(3, NEW)))).toMatchObject({
      filament: { filament_id: 'GFL99', material: 'PLA', color_hex: '#161616' },
      resume_blocked: false,
      others: [{ spool: { id: 9 }, same_color: true }],
    });
    expect(look(old, { spool: () => null })).toMatchObject({ filament: null, others: [] });
  });
});

describe('a resume is refused only on what is certain', () => {
  it.each<[string, Partial<RunoutInput>]>([
    ['the reports are not fresh', { slots: { fresh: false, slots: [emptySlot(1)] } }],
    ['the printer does not name the slot', { slots: { fresh: true, slots: [] } }],
    ['the slot says nothing about its spool', slots(slot(1, null, { present: null }))],
    ['the printer does not wait', { reading: { state: 'printing' } }],
    ['the printer is out of sight', { reading: { state: 'unknown' } }],
    ['another slot has the same filament and colour', slots(emptySlot(1), slot(3, NEW))],
  ])('not while %s', (_name, change) => {
    expect(look(ranOut(), change)?.resume_blocked).toBe(false);
  });

  it('with only another colour around it stays refused', () => {
    expect(look(ranOut(), slots(emptySlot(1), slot(3, BLUE)))?.resume_blocked).toBe(true);
  });
});

describe('the other slots with the same filament', () => {
  const petg = slot(0, spool(12), {
    reported: { ...slot(0, null).reported!, tray_info_idx: 'GFG99', tray_type: 'PETG' },
  });

  it('are named with their spool, the same colour first; another filament ID never', () => {
    const found = look(ranOut(), slots(petg, emptySlot(1), slot(2, BLUE), slot(3, NEW)));
    expect(found?.others.map((other) => [other.slot.tray_id, other.spool?.id, other.same_color])).toEqual([
      [3, 9, true],
      [2, 11, false],
    ]);
  });

  it('also without an assigned spool, by what the slot says', () => {
    expect(look(ranOut(), slots(emptySlot(1), slot(3, null)))?.others).toEqual([
      { slot: A4, material: 'PLA', color_hex: '#161616FF', spool: null, same_color: true },
    ]);
  });

  it('not while the print goes on, nor from slots that are not fresh', () => {
    const around = slots(emptySlot(1), slot(3, NEW));
    expect(look(ranOut(), { ...around, reading: { state: 'printing' } })?.others).toEqual([]);
    expect(look(ranOut(), { slots: { ...around.slots, fresh: false } })?.others).toEqual([]);
  });
});

describe('the printer went on by itself from another slot', () => {
  it('names that slot and its spool; nothing waits and nothing is refused', () => {
    const segments = switchFeed(ranOut(), A2, A4, { id: 9, name: 'PLA Black' }, 62, T1, 142, true) ?? [];
    const print = { ...record(segments), progress_percent: 65, layer_current: 150 };
    const found = look(segments, {
      record: print,
      reading: { state: 'printing' },
      ...slots(emptySlot(1), slot(3, NEW, { in_use: true })),
    });
    expect(found).toMatchObject({
      waiting: false,
      question: true,
      choose_spool: false,
      next: { slot: A4, by_itself: true, spool: { id: 9 }, same_color: true },
      others: [],
    });
  });
});

describe('the small parts', () => {
  it('an id names a record and a segment, nothing else does', () => {
    expect(parseRunoutId('41-0')).toEqual({ recordId: 41, index: 0 });
    for (const bad of ['', '41', '41-', '-1-0', '41-0-1', 'a-b', `${'9'.repeat(20)}-0`])
      expect(parseRunoutId(bad), bad).toBeNull();
  });

  it('a slot has its name', () => {
    expect(
      [A2, { ams_id: 1, tray_id: 0 }, { ams_id: 128, tray_id: 0 }, { ams_id: 255, tray_id: 254 }].map(
        slotCodeOf,
      ),
    ).toEqual(['A2', 'B1', 'HT1', null]);
  });

  it('what the print took of the spool is what the booking of the finished print will say', () => {
    // By layers as the booking splits it, 142 of 228 – not the 62 % the printer shows.
    const share = (100 * 142) / 228;
    const changed = ranOut({ id: 9, name: 'PLA Black' });
    expect(takenByRunout(record(changed), 7, T1)).toBeCloseTo(share, 1);
    // The same later on, and while the old spool is still named in the slot.
    const later = { ...record(changed), progress_percent: 80, layer_current: 185 };
    expect(takenByRunout(later, 7, T2)).toBeCloseTo(share, 1);
    expect(takenByRunout(record(ranOut({ id: 7, name: 'PLA Black' })), 7, T1)).toBeCloseTo(share, 1);
    const booked = planUsage({ ...later, result: 'completed', finished_at: T2 });
    expect(booked?.bookings.find((entry) => entry.spool_id === 7)?.grams).toBe(takenByRunout(later, 7, T2));
    // Without layers by the progress.
    expect(takenByRunout({ ...record(changed), layer_total: null }, 7, T1)).toBeCloseTo(62, 2);
  });
});
