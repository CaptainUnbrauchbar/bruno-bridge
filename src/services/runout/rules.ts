// What a run-out means right now (to-do `print-multi-spool-runout`, variant B of the owner, 2026-12-22): pure rules over
// the record of the print that runs, the printer's reading, the slots and the copy of the app's spools. No I/O, no
// clock. docs/ARCHITECTURE.md, "The run-out of a running print".
//
//   - The latest run-out of the print counts; one whose spool prints on (pushed in again) is over.
//   - The printer waits while it is paused and the print has not gone on since.
//   - The question "was the spool empty?" needs a known spool and a usage that is booked in the app: without either
//     an answer would lead nowhere.
//   - Another spool of the same filament ID in a slot that does not feed the print is named while the printer waits.
//   - A resume is refused only on what is certain: the printer waits, fresh reports show the slot empty, and no other
//     slot holds the same filament in the same colour, from which the printer might go on by itself.

import type { PrintRecord, RecordSegment } from '../../shared/history.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import type { Runout, RunoutSlot, RunoutSpool } from '../../shared/runout.ts';
import type { SlotList } from '../../shared/slots.ts';
import type { Spool } from '../../shared/spools.ts';
import {
  feedOf,
  feedSlots,
  latestRunout,
  runoutGoesOn,
  sameSetting,
  segmentAfter,
} from '../history/segments.ts';
import { EXTERNAL_AMS_ID } from '../printer/model.ts';

export type RunoutInput = {
  /** The record of the print that runs. */
  record: PrintRecord;
  reading: Pick<PrinterReading, 'state'>;
  slots: Pick<SlotList, 'slots' | 'fresh'>;
  /** A spool of the copy of the app's spools. */
  spool: (id: number) => Spool | null;
  /** What the print took of the spool that ran out, in g (`takenByRunout`). */
  taken: (spoolId: number) => number;
  /** Whether the usage of the print will be booked in the app. */
  booked: boolean;
};

const sameSlot = (a: RunoutSlot, b: RunoutSlot): boolean => a.ams_id === b.ams_id && a.tray_id === b.tray_id;
const text = (value: string | null | undefined): string => value?.trim().toUpperCase() ?? '';
/** `#RRGGBB` of a colour with or without its alpha value; empty for none. */
const colour = (hex: string | null | undefined): string => text(hex).slice(0, 7);
const sameColour = (a: string | null | undefined, b: string | null | undefined): boolean | null =>
  colour(a) === '' || colour(b) === '' ? null : colour(a) === colour(b);

export const runoutId = (recordId: number, index: number): string => `${recordId}-${index}`;

/** The record and segment an id names; `null` for anything else. */
export function parseRunoutId(id: string): { recordId: number; index: number } | null {
  const match = /^(\d{1,15})-(\d{1,6})$/.exec(id);
  return match ? { recordId: Number(match[1]), index: Number(match[2]) } : null;
}

/** Nothing was printed since the segment began. */
const isSpanless = (segment: RecordSegment | null, record: PrintRecord): boolean =>
  segment !== null &&
  segment.to_percent === null &&
  segment.from_percent >= (record.progress_percent ?? 0) &&
  !(
    record.layer_current !== null &&
    typeof segment.from_layer === 'number' &&
    record.layer_current > segment.from_layer
  );

/** The run-out the print that runs is about; `null` when there is none (any more). */
export function runoutOf({ record, reading, slots, spool, taken, booked }: RunoutInput): Runout | null {
  if (record.job_id === null || record.finished_at !== null) return null;
  const { segments } = record;
  const index = latestRunout(segments);
  const ended = segments[index];
  if (!ended) return null;
  if (runoutGoesOn(segments, index, record.progress_percent ?? 0, record.layer_current)) return null;

  const viewOf = (id: number | null, name: string | null): RunoutSpool | null => {
    if (id === null) return null;
    const known = spool(id);
    return {
      id,
      name: known?.name ?? name,
      material: known?.material ?? null,
      color_name: known?.color_name ?? null,
      color_hex: known?.color_hex ?? null,
      quantity_g: known?.quantity_g ?? null,
    };
  };

  const slot = feedOf(ended);
  const after = segmentAfter(segments, index);
  const feed = after ? feedOf(after) : slot;
  const byItself = !sameSlot(feed, slot);
  const waiting =
    reading.state === 'paused' &&
    (ended.resumed_at ?? null) === null &&
    !byItself &&
    isSpanless(after, record);
  const reported = slots.fresh ? slots.slots.find((candidate) => sameSlot(candidate, slot)) : undefined;
  const present = slot.ams_id === EXTERNAL_AMS_ID ? null : (reported?.present ?? null);

  const ranOut = viewOf(ended.spool_id, ended.spool_name);
  // What the slot was set to; a print begun before the bridge kept it takes it from the spool.
  const known = ended.spool_id === null ? null : spool(ended.spool_id);
  const setting =
    ended.setting ??
    (known && known.filament_id !== null
      ? { filament_id: known.filament_id, material: known.material, color_hex: known.color_hex }
      : null);
  const ranOutColour = ranOut?.color_hex ?? setting?.color_hex ?? null;
  // The spool assigned at the run-out stays with the open segment until the AMS reports the slot empty: not a new one.
  const another = after !== null && after.spool_id !== null && after.spool_id !== ended.spool_id;
  const nextSpool = after && (byItself || another) ? viewOf(after.spool_id, after.spool_name) : null;
  const fedNow = slots.slots.find((candidate) => sameSlot(candidate, feed));

  const filamentId = text(setting?.filament_id);
  const feeds = feedSlots(segments);
  const others: Runout['others'] = [];
  if (waiting && slots.fresh && filamentId !== '') {
    for (const candidate of slots.slots) {
      const { reported: held, assignment } = candidate;
      if (candidate.external || candidate.present !== true || !held) continue;
      if (text(held.tray_info_idx) !== filamentId) continue;
      if ([slot, ...feeds].some((used) => sameSlot(used, candidate))) continue;
      others.push({
        slot: { ams_id: candidate.ams_id, tray_id: candidate.tray_id },
        material: held.tray_type,
        color_hex: held.color_hex,
        spool: assignment ? viewOf(assignment.spool_id, null) : null,
        same_color: sameSetting(setting, {
          filament_id: held.tray_info_idx,
          material: held.tray_type,
          color_hex: held.color_hex,
        }),
      });
    }
    others.sort((a, b) => Number(b.same_color) - Number(a.same_color));
  }

  return {
    id: runoutId(record.id, index),
    job_id: record.job_id,
    request_id: record.request_id,
    slot: { ...slot },
    ran_out_at: ended.closed_at ?? ended.opened_at,
    percent: ended.to_percent ?? ended.from_percent,
    layer: ended.to_layer ?? null,
    waiting,
    slot_present: present,
    resume_blocked: waiting && present === false && !others.some((other) => other.same_color),
    filament: setting ? { ...setting } : null,
    spool: ranOut,
    left_g:
      ranOut === null || ranOut.quantity_g === null
        ? null
        : Math.max(0, Math.round((ranOut.quantity_g - taken(ranOut.id)) * 100) / 100),
    question: ranOut !== null && booked,
    empty: ended.empty ?? null,
    next:
      after && (byItself || another)
        ? {
            slot: { ...feed },
            by_itself: byItself,
            spool: nextSpool,
            same_color: sameColour(nextSpool?.color_hex ?? fedNow?.reported?.color_hex, ranOutColour),
          }
        : null,
    choose_spool: !byItself && after !== null && after.spool_id === null && present === true,
    others,
  };
}
