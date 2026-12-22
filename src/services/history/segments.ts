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
//     Each boundary keeps the layer the print had reached as well (`from_layer`, `to_layer`; `null` when the printer
//     reported none): the bookings split by layers where they can (`usageSpans`), as layers follow the filament more
//     closely than the progress, which counts time.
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
//     assignment at the start, or nothing was assigned after a run-out. A spool assigned later takes the slot's open
//     segment without a spool whole: it is the spool that was pushed in when the segment began. A run-out ends such
//     a segment like any other (the unknown spool ran out, and the next one begins with what is assigned then), so
//     that a spool assigned after it takes only the span since the run-out. Left as it is, what the print took over
//     such a span is booked without a spool.
//   - Not whole when the spool may have come later: when the slot was reported empty after something was printed in the
//     segment (`noteEmptied` keeps the progress of the latest such report on the segment, `emptied_percent`), the
//     segment ends there (`runout`) and the spool takes only what came after; when the printer is paused, it ends at
//     the progress of the moment (`spool_change`). What the unknown spool printed stays without a spool.
//   - A known spool ends there as well (review of 2026-12-22): the slot is empty as soon as the end of the filament has
//     left it, long before the printer notices, and a new spool pushed in meanwhile must not be taken for the one that
//     ran out. What the tube still held feeds on: such a segment keeps `emptied_percent` (its end is not settled,
//     `isDraining`), and a pause for a run-out or a slot that stands in is the same run-out – its end moves there
//     (`sameRunout`) – unless the new spool's slot was reported empty too. While that slot still holds the new spool,
//     it cannot have run out, however much was printed since; how much that was (`InTube`) is an estimate by the average
//     of the print and decides only where the slot says nothing: it is empty at the pause itself, or the holder's.
//   - Once a pause has settled the end, the tube was dry: a pause soon afterwards with the next spool in its slot is
//     that run-out again, one long afterwards is no run-out of any spool (`heldSince`), and with the slot reported
//     empty it is the next spool's own.
//   - The printer may go on by itself from another slot set to the same filament ID and colour ("AMS auto refill"; to-do
//     `ams-auto-refill-bookings`): then the slot's segment closes as a run-out and the next one names the slot that
//     really feeds (`fed_from`), with the spool in that one, and follows that slot's assignment from then on
//     (`otherFeed`, `replacedSlot`, `switchFeed`). Seen in no recording yet, and which slot feeds is no proof alone (it
//     jumps while the AMS reads a spool): the slot of the print must have run out – reported empty, or a pause for it
//     –, the other one must hold the same filament in the same colour, no slot may be read at the time, and the caller
//     asks for several reports in a row.
//   - The external holder has no sensor and no tag: nobody sees which spool is put on it. After a run-out there the
//     next segment has no spool until one is assigned anew, or until a person says that the old one was not empty.
//   - A segment that ended by a run-out keeps the answer to "was the spool empty?" (`empty`), changeable until the
//     print ends, and when the print went on (`resumed_at`). When the same spool prints on, the answer says nothing.

import type { PrinterReading } from '../../shared/printer.ts';
import type { RecordFilament, RecordSegment, SegmentEnd } from '../../shared/history.ts';
import { isRunoutError, isRunoutHms } from '../channel/notices.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID } from '../printer/model.ts';

export type SegmentSlot = RecordSegment['slot'];
/** The spool of the app assigned to a slot, and since when where that is known; `null`: none. */
export type SegmentSpool = { id: number; name: string | null; since?: string } | null;
/**
 * Whether what was printed since a segment began may all have come out of the tube between the slot and the nozzle:
 * filament of the spool of the segment `before`.
 */
export type InTube = (segment: RecordSegment, before: RecordSegment) => boolean;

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

/** What a slot is set to: the printer's filament ID, material and colour of it. */
export type SlotSetting = NonNullable<RecordSegment['setting']>;

/** The slot a segment was really fed from: its own, or the one that stood in for it. */
export const feedOf = (segment: RecordSegment): SegmentSlot => segment.fed_from ?? segment.slot;

/**
 * The segments a record begins with: one per slot its filaments are mapped to, with the spool at the start and what
 * the slot is set to, where that is known.
 */
export function segmentsAtStart(
  filaments: readonly RecordFilament[],
  at: string,
  settingOf: (slot: SegmentSlot) => SlotSetting | null = () => null,
): RecordSegment[] {
  const segments: RecordSegment[] = [];
  for (const filament of filaments) {
    const slot = filament.slot;
    if (!slot || segments.some((segment) => sameSlot(segment.slot, slot))) continue;
    const setting = settingOf(slot);
    segments.push({
      slot: { ...slot },
      spool_id: filament.spool_id,
      spool_name: filament.spool_name,
      from_percent: 0,
      to_percent: null,
      from_layer: 0,
      to_layer: null,
      opened_at: at,
      closed_at: null,
      ended_by: null,
      ...(setting ? { setting: { ...setting } } : {}),
    });
  }
  return segments;
}

/** What the segment after another one in the same slot keeps of it: where it feeds from and the slot's setting. */
const carried = (segment: RecordSegment): Pick<RecordSegment, 'fed_from' | 'setting'> => ({
  ...(segment.fed_from ? { fed_from: { ...segment.fed_from } } : {}),
  ...(segment.setting ? { setting: { ...segment.setting } } : {}),
});

/** A copy to change: segments and their slots. */
const copyOf = (segments: readonly RecordSegment[]): RecordSegment[] =>
  segments.map((segment) => ({ ...segment, slot: { ...segment.slot } }));

/** The slots the print feeds from now: per slot of the print the one its open segment is fed from. */
export function feedSlots(segments: readonly RecordSegment[]): SegmentSlot[] {
  const feeds: SegmentSlot[] = [];
  for (const slot of segmentSlots(segments)) {
    const index = openIndex(segments, slot);
    if (index < 0) continue;
    const feed = feedOf(segments[index] as RecordSegment);
    if (!feeds.some((known) => sameSlot(known, feed))) feeds.push(feed);
  }
  return feeds;
}

/** The slots the print was fed from before and is not any more: they ran out, and another slot stands in for them. */
export function pastFeeds(segments: readonly RecordSegment[]): SegmentSlot[] {
  const now = feedSlots(segments);
  const past: SegmentSlot[] = [];
  for (const segment of segments) {
    const feed = feedOf(segment);
    if (![...now, ...past].some((known) => sameSlot(known, feed))) past.push(feed);
  }
  return past;
}

/** The slot of the print whose open segment is fed from `feed`; `null` when none is. */
export function slotFedFrom(segments: readonly RecordSegment[], feed: SegmentSlot): SegmentSlot | null {
  for (const slot of segmentSlots(segments)) {
    const index = openIndex(segments, slot);
    if (index >= 0 && sameSlot(feedOf(segments[index] as RecordSegment), feed)) return slot;
  }
  return null;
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

const isHolder = (slot: SegmentSlot): boolean => slot.ams_id === EXTERNAL_AMS_ID;

/** Whether a segment keeps where its slot was last reported empty after something was printed in it. */
const wasEmptied = (segment: RecordSegment): boolean =>
  segment.emptied_percent !== null && segment.emptied_percent !== undefined;

/**
 * Whether only the empty slot has told of a segment's run-out so far: what the tube held fed on, and neither a pause
 * nor another slot has shown yet where that ended.
 */
export const isDraining = (segment: RecordSegment): boolean =>
  segment.ended_by === 'runout' && wasEmptied(segment);

/** A segment without that place: its end is the real one. */
function settled(segment: RecordSegment): RecordSegment {
  const { emptied_percent: _percent, emptied_layer: _layer, ...rest } = segment;
  return rest;
}

/**
 * The position of the segment whose filament ran out when the open segment `index` began, while nothing says that the
 * open one's own spool has run out since: its slot was not reported empty, and all it printed may have come out of the
 * tube. -1: there is none.
 */
function sameRunout(segments: readonly RecordSegment[], index: number, inTube: InTube): number {
  const open = segments[index] as RecordSegment;
  const before = previousIndex(segments, index);
  if (before < 0 || wasEmptied(open)) return -1;
  const previous = segments[before] as RecordSegment;
  if (!inTube(open, previous)) return -1;
  return previous.ended_by === 'runout' || wasEmptied(previous) ? before : -1;
}

/**
 * Whether the slot of the open segment, the one that ran out before (`same`), would have said by now that its new spool
 * ran out: an AMS reports it empty first. The external holder never does.
 */
const isSensed = (segments: readonly RecordSegment[], same: number, open: RecordSegment): boolean =>
  !isHolder(feedOf(open)) && sameSlot(feedOf(open), feedOf(segments[same] as RecordSegment));

/**
 * What a pause for a run-out of an AMS slot can be about while that slot still holds the spool that came into it after an
 * earlier run-out, and more was printed since than the tube holds (`inTube`): `draining`, the end of the spool before,
 * which the tube has fed until now; `dry`, neither spool – the one before had ended for good, and the new one is still
 * there. `null`: no such doubt.
 */
export function heldSince(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  percent: number,
  reachedLayer: number | null,
  inTube: InTube,
): 'draining' | 'dry' | null {
  const index = openIndex(segments, slot);
  const before = index < 0 ? -1 : previousIndex(segments, index);
  if (before < 0) return null;
  const [open, previous] = [segments[index] as RecordSegment, segments[before] as RecordSegment];
  if (!isSensed(segments, before, open) || wasEmptied(open)) return null;
  if (hasNoSpan(open, clampPercent(percent), layerAt(reachedLayer)) || inTube(open, previous)) return null;
  if (isDraining(previous)) return 'draining';
  return previous.ended_by === 'runout' || wasEmptied(previous) ? 'dry' : null;
}

const clampPercent = (percent: number): number =>
  Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;

/** A layer as a boundary keeps it: a whole number from 0, `null` when the printer reported none. */
const layerAt = (layer: number | null | undefined): number | null =>
  layer === null || layer === undefined || !Number.isFinite(layer) ? null : Math.max(0, Math.floor(layer));

/**
 * Whether nothing was printed in an open segment since it began: the progress has not moved past its beginning, nor
 * the layer (where both are known).
 */
function hasNoSpan(open: RecordSegment, progress: number, layer: number | null): boolean {
  const layerMoved =
    layer !== null && open.from_layer !== null && open.from_layer !== undefined && layer > open.from_layer;
  return open.from_percent >= progress && !layerMoved;
}

/**
 * Where an open segment ends when another spool is assigned to its slot (see the header): where the slot was last
 * reported empty, else at the progress of the moment. `null`: nowhere – a segment without a spool that the spool takes
 * whole, unless the printer is paused.
 */
function cutOf(
  open: RecordSegment,
  progress: number,
  layer: number | null,
  paused: boolean,
  moved: boolean,
): { percent: number; layer: number | null; end: SegmentEnd } | null {
  if (wasEmptied(open)) {
    const percent = Math.min(progress, Math.max(open.from_percent, open.emptied_percent as number));
    return { percent, layer: layerAt(open.emptied_layer), end: moved ? 'spool_change' : 'runout' };
  }
  return open.spool_id !== null || paused ? { percent: progress, layer, end: 'spool_change' } : null;
}

/**
 * Whether the spool assigned to the external holder says nothing about what is on it since the open segment `index`
 * began: it is the one that ran out there, and it was not assigned again since.
 */
function isOldNews(segments: readonly RecordSegment[], index: number, spool: SegmentSpool): boolean {
  if (spool === null || !isHolder(feedOf(segments[index] as RecordSegment))) return false;
  const previous = segments[previousIndex(segments, index)];
  if (previous?.ended_by !== 'runout' || previous.spool_id !== spool.id || previous.empty === false)
    return false;
  return !(spool.since !== undefined && spool.since > (previous.closed_at ?? previous.opened_at));
}

/**
 * The segments after a look at the slots' assignment (see the header): another spool in a slot opens a new segment
 * from `percent` (and `layer`, the layer the print reached; `null` when not reported); a slot without an
 * assignment keeps its segment unless that has no span yet or its spool sits in another slot now (`elsewhere`); an
 * open segment without a spool takes the spool assigned now – whole, unless its slot was reported empty since it
 * began or the printer is `paused`. A spool pulled out again before it can have fed (`inTube`) leaves the segment
 * before it going on. `null` when nothing changed.
 */
export function followAssignment(
  segments: readonly RecordSegment[],
  spoolIn: (slot: SegmentSlot) => SegmentSpool,
  percent: number,
  at: string,
  elsewhere: (spoolId: number) => boolean = () => false,
  reachedLayer: number | null = null,
  paused = false,
  inTube: InTube = () => false,
): RecordSegment[] | null {
  const progress = clampPercent(percent);
  const layer = layerAt(reachedLayer);
  let next: RecordSegment[] | null = null;
  for (const slot of segmentSlots(segments)) {
    const list: readonly RecordSegment[] = next ?? segments;
    const index = openIndex(list, slot);
    if (index < 0) continue;
    const open = list[index] as RecordSegment;
    const assigned = spoolIn(feedOf(open));
    const spool = isOldNews(list, index, assigned) ? null : assigned;
    if ((spool?.id ?? null) === open.spool_id) {
      // The same spool, assigned again after the slot was empty: it did not run out.
      if (spool === null || !wasEmptied(open)) continue;
      next ??= copyOf(segments);
      const { empty: _empty, answered_at: _answered, ...rest } = settled(open);
      next[index] = rest;
      continue;
    }
    const spanless = hasNoSpan(open, progress, layer);
    if (spool === null && open.spool_id !== null) {
      const before = sameRunout(list, index, inTube);
      if (before >= 0 && wasEmptied(list[before] as RecordSegment)) {
        // Pulled out again: what feeds is still the rest of the spool before, whose segment goes on.
        next ??= copyOf(segments);
        const { resumed_at: _resumed, ...previous } = next[before] as RecordSegment;
        next[before] = { ...previous, to_percent: null, to_layer: null, closed_at: null, ended_by: null };
        next.splice(index, 1);
        continue;
      }
    }
    // No assignment any more: the spool keeps feeding, unless nothing was printed from it here or it sits elsewhere.
    if (spool === null && !spanless && !(open.spool_id !== null && elsewhere(open.spool_id))) continue;
    next ??= copyOf(segments);
    const changed = { spool_id: spool?.id ?? null, spool_name: spool?.name ?? null };
    if (spanless) {
      next[index] = { ...open, ...changed, opened_at: at };
      continue;
    }
    const previous = list[previousIndex(list, index)];
    const isSameOne = !paused && !wasEmptied(open) && previous !== undefined && isDraining(previous);
    if (spool !== null && open.spool_id !== null && (isSameOne || sameRunout(list, index, inTube) >= 0)) {
      // The slot was not empty since, or the spool named first cannot have fed yet: a mistake put right.
      next[index] = { ...open, ...changed };
      continue;
    }
    const end = cutOf(open, progress, layer, paused, open.spool_id !== null && elsewhere(open.spool_id));
    if (end === null) {
      // What was in the slot all along is known now.
      next[index] = { ...open, ...changed };
      continue;
    }
    // Another spool; or one that may have come only where the slot was emptied, or during this pause. The print did
    // not stop for a run-out that only the slot has shown so far.
    next[index] = {
      ...open,
      to_percent: end.percent,
      to_layer: end.layer,
      closed_at: at,
      ended_by: end.end,
      ...(end.end === 'runout' ? { resumed_at: at } : {}),
    };
    next.push({
      slot: { ...slot },
      ...changed,
      from_percent: end.percent,
      to_percent: null,
      from_layer: end.layer,
      to_layer: null,
      opened_at: at,
      closed_at: null,
      ended_by: null,
      ...carried(open),
    });
  }
  return next;
}

/**
 * The segments after a look at which slots the printer reports empty (`isEmpty`): an open segment whose slot is empty
 * now, with something printed in it, keeps the progress (and layer) of this look as `emptied_percent`
 * (`emptied_layer`): its filament has left the slot, and a spool assigned later fed only from there on (see the
 * header). A known spool only while the printer is `printing`: in a pause a person may take it out for a change.
 * `null` when nothing changed.
 */
export function noteEmptied(
  segments: readonly RecordSegment[],
  isEmpty: (slot: SegmentSlot) => boolean,
  percent: number,
  reachedLayer: number | null = null,
  printing = true,
): RecordSegment[] | null {
  const progress = clampPercent(percent);
  const layer = layerAt(reachedLayer);
  let next: RecordSegment[] | null = null;
  for (const slot of segmentSlots(segments)) {
    const list: readonly RecordSegment[] = next ?? segments;
    const index = openIndex(list, slot);
    if (index < 0) continue;
    const open = list[index] as RecordSegment;
    if (open.spool_id !== null && !printing) continue;
    if (!isEmpty(feedOf(open)) || hasNoSpan(open, progress, layer)) continue;
    if (open.emptied_percent === progress && (open.emptied_layer ?? null) === layer) continue;
    next ??= copyOf(segments);
    next[index] = { ...open, emptied_percent: progress, emptied_layer: layer };
  }
  return next;
}

/**
 * The segments after the printer paused at `percent` (and `layer`; `null` when not reported) because the filament of
 * `slot` ran out (see the header); `assigned`: the spool assigned to the slot now, which the next segment begins with
 * (never on the external holder). The run-out that the slot has shown already, before a new spool came, ends here.
 * `emptied`: the slot is reported empty now; when an earlier pause has settled the run-out before, the spool in it since
 * has run out then, however little it printed. `null` when nothing changed: the slot is not one of the print's, or this run-out is marked already (also when nothing
 * was printed since the open segment began and no segment ended there).
 */
export function markRunout(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  percent: number,
  at: string,
  assigned: SegmentSpool,
  reachedLayer: number | null = null,
  inTube: InTube = () => false,
  emptied = false,
): RecordSegment[] | null {
  const progress = clampPercent(percent);
  const layer = layerAt(reachedLayer);
  const index = openIndex(segments, slot);
  if (index < 0) return null;
  const open = segments[index] as RecordSegment;

  const spanless = hasNoSpan(open, progress, layer);
  const same = sameRunout(segments, index, inTube);
  const isNext = emptied && open.spool_id !== null;
  if (
    same >= 0 &&
    (wasEmptied(segments[same] as RecordSegment) || (!spanless && !isNext && isSensed(segments, same, open)))
  ) {
    // The tube is dry now: the spool before fed until here.
    const next = copyOf(segments);
    next[same] = {
      ...settled(next[same] as RecordSegment),
      to_percent: progress,
      to_layer: layer,
      closed_at: at,
      ended_by: 'runout',
      resumed_at: null,
    };
    next[index] = { ...open, slot: { ...slot }, from_percent: progress, from_layer: layer };
    return next;
  }

  if (spanless) {
    // Nothing was printed in the open segment yet: the run-out is the one of the segment that ended here.
    const before = previousIndex(segments, index);
    const previous = before < 0 ? null : (segments[before] as RecordSegment);
    if (previous && previous.to_percent === open.from_percent) {
      if (previous.ended_by === 'runout') return null;
      // Also one without a spool that a spool assigned during this pause has just ended.
      const next = copyOf(segments);
      next[before] = { ...previous, ended_by: 'runout' };
      return next;
    }
  }
  // A segment without a spool and without a span has nothing to end; one with a span ends here like any other: the
  // unknown spool ran out, and a spool assigned afterwards must not take what it printed.
  if (open.spool_id === null && spanless) return null;
  const next = copyOf(segments);
  next[index] = {
    ...settled(open),
    to_percent: progress,
    to_layer: layer,
    closed_at: at,
    ended_by: 'runout',
  };
  const goesOn = isHolder(feedOf(open)) ? null : assigned;
  next.push({
    slot: { ...slot },
    spool_id: goesOn?.id ?? null,
    spool_name: goesOn?.name ?? null,
    from_percent: progress,
    to_percent: null,
    from_layer: layer,
    to_layer: null,
    opened_at: at,
    closed_at: null,
    ended_by: null,
    ...carried(open),
  });
  return next;
}

/** The position of the segment that follows another one in its slot; -1 when it is the last. */
function followingIndex(segments: readonly RecordSegment[], index: number): number {
  const slot = segments[index]?.slot;
  if (!slot) return -1;
  for (let after = index + 1; after < segments.length; after += 1) {
    if (sameSlot((segments[after] as RecordSegment).slot, slot)) return after;
  }
  return -1;
}

/** The segment that follows another one in its slot; `null` when it is the last. */
export function segmentAfter(segments: readonly RecordSegment[], index: number): RecordSegment | null {
  const after = followingIndex(segments, index);
  return after < 0 ? null : (segments[after] as RecordSegment);
}

/** The position of the segment that ended by the latest run-out of the print; -1 when none did. */
export function latestRunout(segments: readonly RecordSegment[]): number {
  let latest = -1;
  for (const [index, segment] of segments.entries()) {
    if (segment.ended_by !== 'runout') continue;
    const best = latest < 0 ? null : (segments[latest] as RecordSegment);
    if (best === null || (segment.closed_at ?? '') >= (best.closed_at ?? '')) latest = index;
  }
  return latest;
}

/**
 * Whether the spool that ran out at the end of segment `index` prints on all the same: it was pushed in again, and
 * something was printed from it since. The question whether it was empty has answered itself then.
 */
export function runoutGoesOn(
  segments: readonly RecordSegment[],
  index: number,
  percent: number,
  reachedLayer: number | null = null,
): boolean {
  const ended = segments[index];
  const after = segmentAfter(segments, index);
  if (!ended || !after || ended.spool_id === null || after.spool_id !== ended.spool_id) return false;
  if (!sameSlot(feedOf(after), feedOf(ended))) return false;
  return after.to_percent !== null || !hasNoSpan(after, clampPercent(percent), layerAt(reachedLayer));
}

/**
 * The segments with the answer to "was the spool empty?" of the run-out that ended segment `index`; `null` when
 * nothing changed: answered so already, or there is no such question (no run-out, no known spool). On the external
 * holder a spool that was not empty is the one that goes on, and one that was is not.
 */
export function answerRunout(
  segments: readonly RecordSegment[],
  index: number,
  empty: boolean,
  at: string,
): RecordSegment[] | null {
  const segment = segments[index];
  if (!segment || segment.ended_by !== 'runout' || segment.spool_id === null || segment.empty === empty)
    return null;
  const next = copyOf(segments);
  next[index] = { ...segment, empty, answered_at: at };
  const following = followingIndex(segments, index);
  const after = following < 0 ? null : (segments[following] as RecordSegment);
  if (after && isHolder(feedOf(segment)) && isHolder(feedOf(after))) {
    if (empty && after.spool_id === segment.spool_id)
      next[following] = { ...after, spool_id: null, spool_name: null };
    if (!empty && after.spool_id === null)
      next[following] = { ...after, spool_id: segment.spool_id, spool_name: segment.spool_name };
  }
  return next;
}

/** The segments once the print goes on after a run-out: every one that ended by it keeps when. `null`: nothing new. */
export function noteResumed(segments: readonly RecordSegment[], at: string): RecordSegment[] | null {
  let next: RecordSegment[] | null = null;
  for (const [index, segment] of segments.entries()) {
    if (segment.ended_by !== 'runout' || (segment.resumed_at ?? null) !== null) continue;
    next ??= copyOf(segments);
    next[index] = { ...segment, resumed_at: at };
  }
  return next;
}

/**
 * The segments when the printer pauses for the run-out of `slot` once more at the place where it did: it refused the
 * resume, or the slot that stood in is empty as well, and the print did not go on after all – then it waits for the
 * slot that ran out again, with the spool assigned to it now (`spoolIn`). `null` when nothing changed.
 */
export function clearResumed(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  percent: number,
  reachedLayer: number | null = null,
  spoolIn: (slot: SegmentSlot) => SegmentSpool = () => null,
): RecordSegment[] | null {
  const index = openIndex(segments, slot);
  if (index < 0) return null;
  const open = segments[index] as RecordSegment;
  if (!hasNoSpan(open, clampPercent(percent), layerAt(reachedLayer))) return null;
  const before = previousIndex(segments, index);
  const previous = before < 0 ? null : (segments[before] as RecordSegment);
  if (previous?.ended_by !== 'runout') return null;
  const stoodIn = !sameSlot(feedOf(open), feedOf(previous));
  if ((previous.resumed_at ?? null) === null && !stoodIn) return null;
  const next = copyOf(segments);
  next[before] = { ...previous, resumed_at: null };
  if (stoodIn) {
    const { fed_from: _feed, ...rest } = open;
    const spool = spoolIn(feedOf(previous));
    next[index] = {
      ...rest,
      spool_id: spool?.id ?? null,
      spool_name: spool?.name ?? null,
      ...(previous.fed_from ? { fed_from: { ...previous.fed_from } } : {}),
    };
  }
  return next;
}

/** What the detection of another feeding slot reads of the printer. */
export type FeedLook = Pick<PrinterReading, 'state' | 'ams'>;

const settingText = (value: string | null | undefined): string => value?.trim().toUpperCase() ?? '';
/** `#RRGGBB` of a colour with or without its alpha value, for comparing. */
const colourOf = (hex: string | null | undefined): string => settingText(hex).slice(0, 7);

/** Whether two slots are set to the same filament ID and colour, as the printer groups them; unknown is not the same. */
export function sameSetting(a: SlotSetting | null | undefined, b: SlotSetting | null | undefined): boolean {
  const id = settingText(a?.filament_id);
  const colour = colourOf(a?.color_hex);
  return (
    id !== '' && colour !== '' && id === settingText(b?.filament_id) && colour === colourOf(b?.color_hex)
  );
}

/**
 * The slot the printer names as feeding while it prints, when that is none of those the print feeds from, with what it
 * is set to; `null` else, and while the AMS reads any slot: then the printer names slots that do not feed (recording
 * `slot-insert`). One such look proves nothing (see the header).
 */
export function otherFeed(
  look: FeedLook,
  segments: readonly RecordSegment[],
): { feed: SegmentSlot; setting: SlotSetting } | null {
  if (look.state !== 'printing') return null;
  const trays = look.ams.flatMap((unit) =>
    unit.trays.map((tray) => ({ slot: { ams_id: unit.id, tray_id: tray.slot }, tray })),
  );
  if (trays.some(({ tray }) => tray.reading === true)) return null;
  const feeding = trays.find(({ tray }) => tray.in_use);
  if (!feeding || slotFedFrom(segments, feeding.slot)) return null;
  const { filament_id = null, material, color_hex } = feeding.tray;
  return { feed: feeding.slot, setting: { filament_id, material, color_hex } };
}

/**
 * The slot of the print that one set to `setting` can stand in for: its filament ran out – the slot was reported empty
 * since its segment began, or it began with a run-out (`sameRunout`) – and it is set to the same filament ID and
 * colour. `null` when there is none, or more than one.
 */
export function replacedSlot(
  segments: readonly RecordSegment[],
  setting: SlotSetting,
  inTube: InTube = () => false,
): SegmentSlot | null {
  const possible = segmentSlots(segments).filter((slot) => {
    const index = openIndex(segments, slot);
    if (index < 0) return false;
    const open = segments[index] as RecordSegment;
    if (!sameSetting(open.setting, setting)) return false;
    return wasEmptied(open) || sameRunout(segments, index, inTube) >= 0;
  });
  return possible.length === 1 ? (possible[0] as SegmentSlot) : null;
}

/**
 * The segments after the printer went on feeding a slot of the print from `feed` (`replacedSlot`), at `percent` and
 * `layer`: the open segment closes as a run-out, and the next one holds the spool of the slot that feeds. One that
 * began with this very run-out (`sameRunout`) is taken over whole: a new spool in the slot of the print has not fed.
 * `null` when it feeds from there already.
 */
export function switchFeed(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  feed: SegmentSlot,
  spool: SegmentSpool,
  percent: number,
  at: string,
  reachedLayer: number | null,
  inTube: InTube = () => false,
): RecordSegment[] | null {
  const progress = clampPercent(percent);
  const layer = layerAt(reachedLayer);
  const index = openIndex(segments, slot);
  if (index < 0) return null;
  const open = segments[index] as RecordSegment;
  if (sameSlot(feedOf(open), feed)) return null;
  const next = copyOf(segments);
  const { fed_from: _before, ...rest } = settled(open);
  const taken = {
    slot: { ...slot },
    spool_id: spool?.id ?? null,
    spool_name: spool?.name ?? null,
    opened_at: at,
    ...(sameSlot(feed, slot) ? {} : { fed_from: { ...feed } }),
  };
  const ended = { to_percent: progress, to_layer: layer, closed_at: at, resumed_at: at };
  const same = sameRunout(segments, index, inTube);
  if (same >= 0) {
    const previous = next[same] as RecordSegment;
    next[index] = { ...rest, ...taken };
    if (wasEmptied(previous)) {
      // The tube held the filament of the spool before until here.
      next[same] = { ...settled(previous), ...ended, ended_by: 'runout' };
      next[index] = { ...rest, ...taken, from_percent: progress, from_layer: layer };
    }
    return next;
  }
  if (hasNoSpan(open, progress, layer)) {
    next[index] = { ...rest, ...taken };
    return next;
  }
  next[index] = { ...settled(open), ...ended, ended_by: 'runout' };
  next.push({
    ...taken,
    from_percent: progress,
    to_percent: null,
    from_layer: layer,
    to_layer: null,
    closed_at: null,
    ended_by: null,
    ...(open.setting ? { setting: { ...open.setting } } : {}),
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

/** The run-out codes the printer lists right now: its `print_error` and its HMS entries (`runoutSlot`). */
export function runoutCodes(look: Pick<PrinterReading, 'print_error' | 'hms'>): string[] {
  const error = look.print_error ?? null;
  const entries = (look.hms ?? []).map((entry) => entry.code).filter(isRunoutHms);
  return [...(error !== null && error > 0 && isRunoutError(error) ? [`error ${error}`] : []), ...entries];
}

/** A look at the printer without the run-out codes in `known`, as if it did not list them. */
export function withoutCodes(look: RunoutLook, known: readonly string[]): RunoutLook {
  return {
    ...look,
    print_error: known.includes(`error ${look.print_error}`) ? 0 : look.print_error,
    hms: (look.hms ?? []).filter((entry) => !known.includes(entry.code)),
  };
}

/** Whether something was printed from a slot since its open segment began, and the slot was not reported empty since. */
export function printsOn(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  percent: number,
  reachedLayer: number | null = null,
): boolean {
  const open = segments[openIndex(segments, slot)];
  return (
    open !== undefined && !wasEmptied(open) && !hasNoSpan(open, clampPercent(percent), layerAt(reachedLayer))
  );
}

/** What the run-out detection reads of the printer. */
export type RunoutLook = Pick<PrinterReading, 'state' | 'print_error' | 'hms' | 'ams' | 'external_spool'>;

/**
 * The slot of the print whose filament ran out, by a look at the printer; `null` when the printer is not paused for
 * a run-out, or when it does not tell which of the print's slots it was. The run-out is the printer's code
 * (`print_error`, or an HMS run-out entry: the same rule as the notices', ../channel/notices.ts); the slot is the one
 * the HMS entry names, else the one the printer feeds from, else the print's only slot. An entry of a slot in
 * `before` – one that ran out earlier in this print and that another slot stands in for since – counts for nothing: the
 * printer may list it on, and a pause for something else is not another run-out.
 *
 * Not seen at the printer yet (to-do `print-multi-spool-runout`): the codes are Bambu Lab's lists', and whether the
 * slot still counts as feeding while the print is paused is open.
 */
export function runoutSlot(
  look: RunoutLook,
  slots: readonly SegmentSlot[],
  before: readonly SegmentSlot[] = [],
): SegmentSlot | null {
  if (look.state !== 'paused' || slots.length === 0) return null;
  const code = look.print_error ?? null;
  const entries = (look.hms ?? []).filter((entry) => {
    if (!isRunoutHms(entry.code)) return false;
    const slot = slotOfRunoutHms(entry.code);
    return slot === null || !before.some((past) => sameSlot(past, slot));
  });
  const byError = code !== null && code > 0 && isRunoutError(code);
  if (!byError && entries.length === 0) return null;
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
  /** The span in the print's progress, cut at how far the print got. */
  from_percent: number;
  to_percent: number;
  /**
   * The span in layers, cut at the layer the print reached, when the split goes by layers (`layersUsable`); `null`
   * when it goes by the progress.
   */
  from_layer: number | null;
  to_layer: number | null;
  /** The span's last segment ended by a run-out. */
  runout: boolean;
  /** That run-out; left out when none did. */
  ran_out?: SpanRunout;
  /** The slot that stood in for the filament's own over the span; left out when its own fed. */
  fed_from?: SegmentSlot;
};

/** The run-out at the end of a span: where, how long the print waited, and what a person answered. */
export type SpanRunout = {
  at: string;
  percent: number;
  layer: number | null;
  /** When the print went on; `null` when it never did. */
  resumed_at: string | null;
  /** Whether the spool was empty; `null`: nobody answered. */
  empty: boolean | null;
  /** The slot the print went on from, when it was another one. */
  went_on_from: SegmentSlot | null;
};

function spanRunout(segments: readonly RecordSegment[], segment: RecordSegment): SpanRunout | null {
  if (segment.ended_by !== 'runout') return null;
  const after = segmentAfter(segments, segments.indexOf(segment));
  const feed = after ? feedOf(after) : null;
  return {
    at: segment.closed_at ?? segment.opened_at,
    percent: segment.to_percent ?? segment.from_percent,
    layer: segment.to_layer ?? null,
    resumed_at: segment.resumed_at ?? null,
    empty: segment.empty ?? null,
    went_on_from: feed && !sameSlot(feed, feedOf(segment)) ? { ...feed } : null,
  };
}

/**
 * Whether the segments of a slot can be split by layers up to `endLayer`, the layer the print reached (of
 * `layerTotal`): the printer reported a layer count (`layerTotal` > 0, `endLayer` > 0, not above it), every segment
 * kept the layer it began at – the first at 0 – and every closed one the layer it ended at, and the layers never go
 * back from one boundary to the next (they are the highest the record saw). A record from before the layers were
 * kept, a print whose printer reports none, or a stale count (a layer above the total): `false`, the progress then.
 */
export function layersUsable(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  endLayer: number | null,
  layerTotal: number | null,
): boolean {
  if (
    endLayer === null ||
    layerTotal === null ||
    !(layerTotal > 0) ||
    !(endLayer > 0) ||
    endLayer > layerTotal
  )
    return false;
  const list = segmentsOfSlot(segments, slot);
  if (list.length === 0 || list[0]?.from_layer !== 0) return false;
  let reached = 0;
  for (const segment of list) {
    const from = segment.from_layer;
    if (from === null || from === undefined || from < reached || from > layerTotal) return false;
    reached = from;
    if (segment.to_percent === null) continue;
    const to = segment.to_layer;
    if (to === null || to === undefined || to < reached || to > layerTotal) return false;
    reached = to;
  }
  return true;
}

/**
 * The spans a slot's segments give for a print that got to `endPercent` – by layers up to `endLayer` when the
 * segments allow it (`layersUsable`; `layerTotal` the print's layer count), else by the progress: every segment cut
 * at the end, those without a span left out, and segments in a row with the same spool taken together (the same
 * spool pushed in again after a run-out is one span). The spans follow each other from 0 without a gap, on the
 * basis they are split by. Empty when the slot has no segments or nothing was printed.
 */
export function usageSpans(
  segments: readonly RecordSegment[],
  slot: SegmentSlot,
  endPercent: number,
  endLayer: number | null = null,
  layerTotal: number | null = null,
): UsageSpan[] {
  const end = clampPercent(endPercent);
  const byLayers = layersUsable(segments, slot, endLayer, layerTotal);
  const lastLayer = byLayers ? (endLayer as number) : 0;
  const spans: UsageSpan[] = [];
  for (const segment of segmentsOfSlot(segments, slot)) {
    const fromPercent = Math.min(segment.from_percent, end);
    const toPercent = Math.min(segment.to_percent ?? end, end);
    const fromLayer = byLayers ? Math.min(segment.from_layer as number, lastLayer) : null;
    const toLayer = byLayers
      ? Math.min(segment.to_percent === null ? lastLayer : (segment.to_layer as number), lastLayer)
      : null;
    // The basis the split goes by: a segment without a span on it is left out.
    const [from, to] = byLayers ? [fromLayer as number, toLayer as number] : [fromPercent, toPercent];
    if (to <= from) continue;
    const ranOut = spanRunout(segments, segment);
    const feed = feedOf(segment);
    const last = spans.at(-1);
    const lastTo = last ? (byLayers ? last.to_layer : last.to_percent) : null;
    if (
      last &&
      last.spool_id === segment.spool_id &&
      sameSlot(last.fed_from ?? slot, feed) &&
      lastTo === from
    ) {
      last.to_percent = Math.max(last.to_percent, toPercent);
      last.to_layer = toLayer;
      last.runout = ranOut !== null;
      if (ranOut) last.ran_out = ranOut;
      else delete last.ran_out;
      continue;
    }
    spans.push({
      spool_id: segment.spool_id,
      spool_name: segment.spool_name,
      from_percent: fromPercent,
      to_percent: toPercent,
      from_layer: fromLayer,
      to_layer: toLayer,
      runout: ranOut !== null,
      ...(ranOut ? { ran_out: ranOut } : {}),
      ...(sameSlot(feed, slot) ? {} : { fed_from: { ...feed } }),
    });
  }
  return spans;
}
