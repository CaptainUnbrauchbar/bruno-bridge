// The segments of a print (to-do `print-multi-spool-runout`, owner 2026-12-19): per slot the print feeds from, which
// spool of the app was in it over which span of the print's progress. Pure: no I/O, no clock, no database – the
// print history (service.ts) keeps them on the record (`segments_json`, migration 0020) and the usage bookings
// (../channel/bookings.ts) split a filament's grams by them. docs/ARCHITECTURE.md, "Print records" and "Usage
// bookings".
//
//   - A record begins with one open segment per slot its filaments are mapped to: the spool assigned to the slot at
//     the start, from 0 %.
//   - The segments of a slot follow each other without a gap: one closes at the print's progress (the highest
//     reported, as the record keeps it) and the next opens there. The last one is always open; it ends with the print.
//   - Another spool assigned to the slot while the record is open closes the open segment (`spool_change`) and
//     opens one for the new spool.
//   - A slot that merely loses its assignment keeps its segment: the AMS reports a slot empty when the end of the
//     filament has left it, while the printer goes on printing what is in the feed path – often to the end of the
//     print –, and an assignment forgotten by hand proves no swap either. Only a spool that was assigned to another
//     slot has left: its segment closes and one without a spool opens.
//   - An open segment that has no span yet (the progress has not moved since it opened: a change before the print
//     began, a spool taken out and another pushed in during one pause) is changed in place instead – also to "no
//     spool": an empty span says nothing.
//   - A pause for a run-out closes the slot's open segment as `runout` and opens one for what is assigned to the
//     slot at that moment: the same spool (it goes on when that spool is pushed in again, and is changed in place
//     when another one is assigned or the AMS reports the slot empty), or none when the slot's assignment has ended
//     already. When a change of the spool closed the segment first, at that very progress, the mark goes onto that
//     segment. A run-out the printer keeps reporting during one pause is marked once.
//   - The spool of a segment may be none (`spool_id` `null`): what is in the slot is not known – it had no
//     assignment at the start, or nothing was assigned after a run-out. Such a segment is always the slot's open
//     one, and a spool assigned later takes it whole: it is the spool that was pushed in when the segment began.
//     Left as it is, what the print took over that span is booked without a spool.

import type { PrinterReading } from '../../shared/printer.ts';
import type { RecordFilament, RecordSegment } from '../../shared/history.ts';
import { isRunoutError, isRunoutHms } from '../channel/notices.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID } from '../printer/model.ts';

export type SegmentSlot = RecordSegment['slot'];
/** The spool of the app assigned to a slot; `null`: none. */
export type SegmentSpool = { id: number; name: string | null } | null;

const sameSlot = (a: SegmentSlot, b: SegmentSlot): boolean =>
  a.ams_id === b.ams_id && a.tray_id === b.tray_id;

/** The slots a list of segments tells of, each once, in the order they first appear. */
export function segmentSlots(segments: readonly RecordSegment[]): SegmentSlot[] {
  const slots: SegmentSlot[] = [];
  for (const segment of segments) {
    if (!slots.some((slot) => sameSlot(slot, segment.slot))) slots.push(segment.slot);
  }
  return slots;
}

/** The segments of one slot, in order. */
export function segmentsOfSlot(segments: readonly RecordSegment[], slot: SegmentSlot): RecordSegment[] {
  return segments.filter((segment) => sameSlot(segment.slot, slot));
}

/** The segments a record begins with: one per slot its filaments are mapped to, with the spool at the start. */
export function segmentsAtStart(filaments: readonly RecordFilament[], at: string): RecordSegment[] {
  const segments: RecordSegment[] = [];
  for (const filament of filaments) {
    const slot = filament.slot;
    if (!slot || segments.some((segment) => sameSlot(segment.slot, slot))) continue;
    segments.push({
      slot: { ...slot },
      spool_id: filament.spool_id,
      spool_name: filament.spool_name,
      from_percent: 0,
      to_percent: null,
      opened_at: at,
      closed_at: null,
      ended_by: null,
    });
  }
  return segments;
}

/** The position of a slot's open segment (its last one); -1 when the slot has none. */
function openIndex(segments: readonly RecordSegment[], slot: SegmentSlot): number {
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index] as RecordSegment;
    if (sameSlot(segment.slot, slot)) return segment.to_percent === null ? index : -1;
  }
  return -1;
}

/** The position of the segment of the same slot before `index`; -1 when there is none. */
function previousIndex(segments: readonly RecordSegment[], index: number): number {
  const slot = (segments[index] as RecordSegment).slot;
  for (let before = index - 1; before >= 0; before--) {
    if (sameSlot((segments[before] as RecordSegment).slot, slot)) return before;
  }
  return -1;
}

const clampPercent = (percent: number): number =>
  Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;

/**
 * The segments after a look at the slots' assignment (see the header): another spool in a slot opens a new segment
 * from `percent`; a slot without an assignment keeps its segment unless that has no span yet or its spool sits in
 * another slot now (`elsewhere`); an open segment without a spool takes the spool assigned now. `null` when nothing
 * changed.
 */
export function followAssignment(
  segments: readonly RecordSegment[],
  spoolIn: (slot: SegmentSlot) => SegmentSpool,
  percent: number,
  at: string,
  elsewhere: (spoolId: number) => boolean = () => false,
): RecordSegment[] | null {
  const progress = clampPercent(percent);
  let next: RecordSegment[] | null = null;
  for (const slot of segmentSlots(segments)) {
    const list: readonly RecordSegment[] = next ?? segments;
    const index = openIndex(list, slot);
    if (index < 0) continue;
    const open = list[index] as RecordSegment;
    const spool = spoolIn(slot);
    if ((spool?.id ?? null) === open.spool_id) continue;
    const spanless = open.from_percent >= progress;
    // No assignment any more: the spool keeps feeding, unless nothing was printed from it here or it sits elsewhere.
    if (spool === null && !spanless && !(open.spool_id !== null && elsewhere(open.spool_id))) continue;
    next ??= segments.map((segment) => ({ ...segment, slot: { ...segment.slot } }));
    const changed = { spool_id: spool?.id ?? null, spool_name: spool?.name ?? null };
    if (spanless) {
      next[index] = { ...open, ...changed, opened_at: at };
      continue;
    }
    if (open.spool_id === null) {
      // What was in the slot all along is known now.
      next[index] = { ...open, ...changed };
      continue;
    }
    next[index] = { ...open, to_percent: progress, closed_at: at, ended_by: 'spool_change' };
    next.push({
      slot: { ...slot },
      ...changed,
      from_percent: progress,
      to_percent: null,
      opened_at: at,
      closed_at: null,
      ended_by: null,
    });
  }
  return next;
}

/**
 * The segments after the printer paused at `percent` because the filament of `slot` ran out (see the header);
 * `assigned`: the spool assigned to the slot now, which the next segment begins with. `null` when nothing changed:
 * the slot is not one of the print's, this run-out is marked already, or the slot held no spool that could have run
 * out.
 */
export function markRunout(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  percent: number,
  at: string,
  assigned: SegmentSpool,
): RecordSegment[] | null {
  const progress = clampPercent(percent);
  const index = openIndex(segments, slot);
  if (index < 0) return null;
  const open = segments[index] as RecordSegment;
  const copy = (): RecordSegment[] => segments.map((segment) => ({ ...segment, slot: { ...segment.slot } }));

  if (open.from_percent >= progress) {
    // Nothing was printed in the open segment yet: the run-out is the one of the segment that ended here.
    const before = previousIndex(segments, index);
    const previous = before < 0 ? null : (segments[before] as RecordSegment);
    if (previous && previous.to_percent === open.from_percent) {
      if (previous.ended_by === 'runout') return null;
      if (previous.spool_id !== null) {
        const next = copy();
        next[before] = { ...previous, ended_by: 'runout' };
        return next;
      }
    }
  }
  if (open.spool_id === null) return null;
  const next = copy();
  next[index] = { ...open, to_percent: progress, closed_at: at, ended_by: 'runout' };
  next.push({
    slot: { ...slot },
    spool_id: assigned?.id ?? null,
    spool_name: assigned?.name ?? null,
    from_percent: progress,
    to_percent: null,
    opened_at: at,
    closed_at: null,
    ended_by: null,
  });
  return next;
}

/** `07xx-2s00-0002-0001`: the unit (`xx`, `FF` the external spool) and the slot (`s`) of an HMS run-out entry. */
const RUNOUT_HMS_SLOT = /^(07|12|18)([0-9A-F]{2})-2([0-3])00-0002-0001$/;

/** The slot an HMS run-out entry names; `null` for any other code. */
export function slotOfRunoutHms(code: string): SegmentSlot | null {
  const match = RUNOUT_HMS_SLOT.exec(code);
  if (!match) return null;
  const unit = Number.parseInt(match[2] as string, 16);
  if (unit === 0xff) return { ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID };
  // An AMS HT counts from 128 and has one slot (../../shared/slots.ts).
  if (match[1] === '18') return { ams_id: 128 + unit, tray_id: 0 };
  return { ams_id: unit, tray_id: Number(match[3]) };
}

/** What the run-out detection reads of the printer. */
export type RunoutLook = Pick<PrinterReading, 'state' | 'print_error' | 'hms' | 'ams' | 'external_spool'>;

/**
 * The slot of the print whose filament ran out, by a look at the printer; `null` when the printer is not paused for
 * a run-out, or when it does not tell which of the print's slots it was. The run-out is the printer's code
 * (`print_error`, or an HMS run-out entry: the same rule as the notices', ../channel/notices.ts); the slot is the one
 * the HMS entry names, else the one the printer feeds from, else the print's only slot.
 *
 * Not seen at the printer yet (to-do `print-multi-spool-runout`): the codes are Bambu Lab's lists', and whether the
 * slot still counts as feeding while the print is paused is open.
 */
export function runoutSlot(look: RunoutLook, slots: readonly SegmentSlot[]): SegmentSlot | null {
  if (look.state !== 'paused' || slots.length === 0) return null;
  const code = look.print_error ?? null;
  const entries = (look.hms ?? []).filter((entry) => isRunoutHms(entry.code));
  if (!(code !== null && code > 0 && isRunoutError(code)) && entries.length === 0) return null;
  const known = (slot: SegmentSlot | null): SegmentSlot | null =>
    slot === null ? null : (slots.find((candidate) => sameSlot(candidate, slot)) ?? null);

  const named = entries.map((entry) => known(slotOfRunoutHms(entry.code))).filter((slot) => slot !== null);
  if (named.length > 0) return named[0] as SegmentSlot;
  const feeding: SegmentSlot[] = [];
  for (const unit of look.ams) {
    for (const tray of unit.trays) if (tray.in_use) feeding.push({ ams_id: unit.id, tray_id: tray.slot });
  }
  if (look.external_spool?.in_use) feeding.push({ ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID });
  const fed = feeding.map(known).filter((slot) => slot !== null);
  if (fed.length > 0) return fed[0] as SegmentSlot;
  return slots.length === 1 ? (slots[0] as SegmentSlot) : null;
}

/** One span of a filament's usage: what one spool – or none – gave over consecutive segments of its slot. */
export type UsageSpan = {
  spool_id: number | null;
  spool_name: string | null;
  from_percent: number;
  to_percent: number;
  /** The span's last segment ended by a run-out. */
  runout: boolean;
};

/**
 * The spans a slot's segments give for a print that got to `endPercent`: every segment cut at the end, those
 * without a span left out, and segments in a row with the same spool taken together (the same spool pushed in again
 * after a run-out is one span). Empty when the slot has no segments or nothing was printed.
 */
export function usageSpans(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  endPercent: number,
): UsageSpan[] {
  const end = clampPercent(endPercent);
  const spans: UsageSpan[] = [];
  for (const segment of segmentsOfSlot(segments, slot)) {
    const from = Math.min(segment.from_percent, end);
    const to = Math.min(segment.to_percent ?? end, end);
    if (to <= from) continue;
    const runout = segment.ended_by === 'runout';
    const last = spans.at(-1);
    if (last && last.spool_id === segment.spool_id && last.to_percent === from) {
      last.to_percent = to;
      last.runout = runout;
      continue;
    }
    spans.push({
      spool_id: segment.spool_id,
      spool_name: segment.spool_name,
      from_percent: from,
      to_percent: to,
      runout,
    });
  }
  return spans;
}
