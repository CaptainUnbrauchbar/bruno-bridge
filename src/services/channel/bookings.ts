// The usage bookings (AP-34, contract 1 of the bridge → app channel, `docs/BRIDGE_APP_CHANNEL.md` of the main
// repository, section 5): what a print took of each filament, for the spool that was in its slot while it was
// printed. No Hono. docs/ARCHITECTURE.md, "Usage bookings".
//
// Computed once, when the print record ends (the history's `onRecordEnded`, inside the savepoint of the end), from
// what the record kept: the file's grams per filament with its slot, and the segments of that slot (which spool was
// in it over which span of the progress, ../history/segments.ts). Kept on the record (`usage_json`, migration 0013)
// and, while sending is on, written into the outbox in the same savepoint – one entry per booking, its id made here
// once and both the item's `id` and the entry's `Idempotency-Key`. So a booking exists if and only if the end was
// saved, and a restart cannot lose or double it.
//
// | The print                                          | Booked                                                  |
// | -------------------------------------------------- | ------------------------------------------------------- |
// | completed (also one called "failed" at the plate)  | the file's grams per filament, share 1                  |
// | failed or cancelled after it printed               | grams × the printed share (the highest progress seen)   |
// | ended unseen (`printer_lost_print`)                | the same, as failed                                     |
// | a start that timed out, then printed after all     | by how the print really ended (its record goes on)      |
// | a job that never printed (no `started_at`)         | nothing                                                 |
// | from the printer's screen (no job, no file data)   | nothing: `usage` stays `null`, a person deducts by hand |
// | a filament with no grams, or 0 after the share     | no booking for it                                       |
// | a slot without a spool                             | a booking with `spool_id: null`, material and colour    |
// | another spool in the slot during the print         | one booking per spool, each its span's part (below)     |
//
// A print without a change of the spool books as it always did: one booking per filament, the whole amount, for the
// spool at the start. With a change in the filament's slot (owner, 2026-12-19, decision 1) the amount – the same
// total, by the same share – is split by the spans of the print: **by layers** when the printer reported a layer
// count and every boundary kept the layer reached then (`layersUsable`: a filament of a 38-layer print whose spool
// was changed at layer 19 books half its grams to each spool), **else by the progress** (changed at 62 %: 62 % to the
// first spool, the rest to the second). Layers follow the filament more closely than the progress, which counts time:
// the preparation before the first layer and the end after the last take a share of it (a short print of the
// recordings reads 30 % at its first layer and 64 % at its last). Segments in a row with the same spool are one
// booking (the same spool pushed in again after a run-out), a span without a spool (nothing was assigned after a
// run-out) books without one, and the parts always add up to the total to the hundredth of a gram (the last one
// takes the rest of the rounding). A slot that merely loses its assignment splits nothing: its spool feeds on from
// the path (../history/segments.ts). Either way the split is an estimate, like the amount of a cancelled print. A
// booking whose span ended in a run-out is marked (`segment.runout`) on the record.
//
// Such a booking tells the app of it (`runout`, with the span; the bridge's addition of 2026-12-22): when, how long the
// print waited, whether another slot stood in (then the next booking names that slot and its spool: to-do
// `ams-auto-refill-bookings`), and what a person answered to "was the spool empty?" while the print ran
// (../runout/service.ts). The app books the grams as ever and sets the spool to 0 g afterwards when it was: one
// movement each, so the bridge never corrects a weight itself. Without an answer it books normally and asks on. The
// same spool pushed in again is one span, and the question falls away.
//
// The printed share is the printer's progress (`mc_percent`, the highest seen), the same share the job events send
// as `printed_share`. It follows the slicer's time estimate, not the filament: the start (heating, levelling, the
// purge line) counts as time, and layers differ in what they take. The file's grams include the purge line, the
// flushes and the prime tower as the slicer counts them, so nothing is added for the start: a print cancelled early
// is booked a few grams off either way (an estimate), and a completed print exactly as the file says.
//
// Sending (`APP_SEND_BOOKINGS`, off by default) waits for the owner's decision on the app's deduction by hand
// (contract 5.1). Off – or without app access – the usage is computed and kept on the record all the same, marked
// `sent: false`, and never sent later: a person deducted those prints by hand. The app's answer to a booking sent
// (the outbox's `onDelivered`) is kept with it: `booked` sets the spool's copy to what the app says is left at once,
// through the spool service, so that its listeners (the slots list) hear of it; `unassigned` and `spool_missing` stay
// as a note on the record. Nothing is ever sent again because of an answer.

import { randomUUID } from 'node:crypto';
import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import {
  BOOKING_RESULTS,
  BOOKINGS_PATH,
  BookingsAnswerSchema,
  MAX_BOOKING_GRAMS,
  type Booking,
  type BookingResult,
  type BookingsBody,
} from '../../shared/channel.ts';
import type { PrintRecord, PrintResult, RecordBooking, RecordUsage } from '../../shared/history.ts';
import { usageSpans } from '../history/segments.ts';
import { createRecordStore, recordOf } from '../history/store.ts';
import { BOOKING_OUTBOX_KIND, type Outbox } from '../outbox/service.ts';
import type { SpoolService } from '../spools/service.ts';

/** What a print took, before ids and answers: one entry per filament used and spool it came from. */
export type UsagePlan = {
  cause: PrintResult;
  share: number;
  bookings: Omit<RecordBooking, 'id' | 'result' | 'remaining_g'>[];
};

/** The longest material name the app takes. */
const MAX_MATERIAL = 50;

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** `#RRGGBB` of a colour the file gave as `#RRGGBB` or `#RRGGBBAA`; `null` otherwise. */
function colorOf(hex: string | null): string | null {
  if (hex === null) return null;
  const upper = hex.toUpperCase();
  return /^#[0-9A-F]{6}(?:[0-9A-F]{2})?$/.test(upper) ? upper.slice(0, 7) : null;
}

/**
 * What a print that ended took, per filament of the file and spool it came from; `null` when nothing can be booked:
 * the print runs, never printed, or has no job (no file data). Pure.
 */
export function planUsage(record: PrintRecord): UsagePlan | null {
  if (record.job_id === null || record.result === null || record.finished_at === null) return null;
  if (record.started_at === null) return null;
  const cause = record.result;
  // How far the print got, in percent: the spans of a print with a spool change are cut there.
  const end = cause === 'completed' ? 100 : Math.min(100, Math.max(0, record.progress_percent ?? 0));
  const share = end / 100;
  // The layer the print reached, for a split by layers (`usageSpans`): all of them for a completed print.
  const layerTotal = record.layer_total;
  const endLayer = cause === 'completed' ? layerTotal : record.layer_current;
  const bookings: UsagePlan['bookings'] = [];
  for (const filament of [...record.filaments].sort((a, b) => a.filament_id - b.filament_id)) {
    if (filament.grams === null || filament.grams <= 0) continue;
    const grams = Math.min(MAX_BOOKING_GRAMS, round2(filament.grams * share));
    if (grams <= 0) continue;
    const material = Array.from(filament.type.trim()).slice(0, MAX_MATERIAL).join('');
    const entry = {
      filament_id: filament.filament_id,
      material: material === '' ? null : material,
      color_hex: colorOf(filament.color_hex),
      slot: filament.slot ? { ...filament.slot } : null,
    };
    // Which spool gave which span of the printed share; none for a record without segments (an unmapped filament,
    // a record from before they were kept): the spool at the start then, as ever.
    const spans = filament.slot ? usageSpans(record.segments, filament.slot, end, endLayer, layerTotal) : [];
    if (spans.length === 0) {
      bookings.push({ ...entry, spool_id: filament.spool_id, spool_name: filament.spool_name, grams });
      continue;
    }
    // The spans share the amount by their length – in layers when they were split by layers, else in progress –; the
    // last one takes what the rounding left, so that they add up.
    const byLayers = spans[0]?.from_layer !== null && spans[0]?.from_layer !== undefined;
    const length = (span: (typeof spans)[number]): number =>
      byLayers
        ? (span.to_layer as number) - (span.from_layer as number)
        : span.to_percent - span.from_percent;
    const total = spans.reduce((sum, span) => sum + length(span), 0);
    let left = grams;
    for (const [index, span] of spans.entries()) {
      const part = index === spans.length - 1 ? left : Math.min(left, round2((grams * length(span)) / total));
      left = round2(left - part);
      if (part <= 0) continue;
      bookings.push({
        ...entry,
        // The slot that fed the span: another than the filament's own when the printer went on from there.
        slot: span.fed_from ? { ...span.fed_from } : entry.slot ? { ...entry.slot } : null,
        spool_id: span.spool_id,
        spool_name: span.spool_name,
        grams: part,
        segment: {
          from_percent: span.from_percent,
          to_percent: span.to_percent,
          ...(byLayers ? { from_layer: span.from_layer as number, to_layer: span.to_layer as number } : {}),
          runout: span.runout,
          ...(span.ran_out ? { ran_out: { ...span.ran_out } } : {}),
        },
      });
    }
  }
  return { cause, share, bookings };
}

/** How long the print stood still at a run-out, in seconds; `null` when it did not go on. */
function waitedSeconds(at: string, resumedAt: string | null): number | null {
  if (resumedAt === null) return null;
  const ms = Date.parse(resumedAt) - Date.parse(at);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : null;
}

/**
 * The part of the print a booking covers and the run-out that ended it, for the app; nothing for a booking of a whole
 * print from one spool.
 */
function changeOf(entry: UsagePlan['bookings'][number], printed: number): Pick<Booking, 'span' | 'runout'> {
  const { segment } = entry;
  if (!segment) return {};
  const ranOut = segment.ran_out;
  if (!ranOut && segment.from_percent <= 0 && segment.to_percent >= printed - 0.001) return {};
  return {
    span: {
      from_percent: segment.from_percent,
      to_percent: segment.to_percent,
      from_layer: segment.from_layer ?? null,
      to_layer: segment.to_layer ?? null,
    },
    ...(ranOut
      ? {
          runout: {
            occurred_at: ranOut.at,
            percent: ranOut.percent,
            layer: ranOut.layer,
            waited_seconds: waitedSeconds(ranOut.at, ranOut.resumed_at),
            went_on_from: ranOut.went_on_from ? { ...ranOut.went_on_from } : null,
            empty: ranOut.empty,
          },
        }
      : {}),
  };
}

/** The booking of the contract for one entry of a plan. */
export function bookingOf(
  record: PrintRecord,
  plan: UsagePlan,
  entry: UsagePlan['bookings'][number],
  id: string,
): Booking {
  return {
    id,
    job_id: record.job_id as number,
    request_id: record.request_id,
    spool_id: entry.spool_id,
    grams: entry.grams,
    occurred_at: record.finished_at as string,
    cause: plan.cause,
    share: plan.share,
    filament: { index: entry.filament_id, material: entry.material, color_hex: entry.color_hex },
    slot: entry.slot,
    ...changeOf(entry, plan.share * 100),
  };
}

export type UsageBookingsDeps = {
  db: Database;
  log: Logger;
  outbox: Pick<Outbox, 'enqueue'>;
  /** The copy of the app's spools: a `booked` answer sets what is left on its spool. */
  spools: Pick<SpoolService, 'setQuantity'>;
  /** Whether the bookings go to the app: `APP_SEND_BOOKINGS` and app access. Off: only kept on the record. */
  send: boolean;
  now?: () => string;
};

export type UsageBookings = {
  /** For the history's `onRecordEnded`: inside the savepoint of the end. Never throws. */
  recordEnded(record: PrintRecord): void;
  /** For the outbox's `onDelivered`: keeps the app's answer to a booking. Never throws. */
  answered(entry: { id: string; path: string }, answer: unknown): void;
};

const isResult = (value: string): value is BookingResult =>
  (BOOKING_RESULTS as readonly string[]).includes(value);

export function createUsageBookings({
  db,
  log,
  outbox,
  spools,
  send,
  now = isoNow,
}: UsageBookingsDeps): UsageBookings {
  const records = createRecordStore(db);

  return {
    recordEnded(record) {
      // Once per print: a record whose usage is kept is done with.
      if (record.usage !== null) return;
      const plan = planUsage(record);
      if (!plan) return;
      db.exec('SAVEPOINT usage_booking');
      try {
        const at = now();
        const bookings: RecordBooking[] = plan.bookings.map((entry) => {
          const kept = { ...entry, result: null, remaining_g: null };
          if (!send) return { ...kept, id: null };
          const id = randomUUID();
          const body: BookingsBody = { bookings: [bookingOf(record, plan, entry, id)] };
          outbox.enqueue({ kind: BOOKING_OUTBOX_KIND, path: BOOKINGS_PATH, payload: body, id });
          return { ...kept, id };
        });
        const usage: RecordUsage = {
          cause: plan.cause,
          share: plan.share,
          sent: send,
          computed_at: at,
          bookings,
        };
        records.setUsage(record.id, usage, at);
        db.exec('RELEASE usage_booking');
        log.info('The usage of a print was recorded', {
          record: record.id,
          job: record.job_id,
          bookings: bookings.length,
          sent: send,
        });
      } catch (error) {
        try {
          db.exec('ROLLBACK TO usage_booking');
          db.exec('RELEASE usage_booking');
        } catch {
          // Nothing more to undo: the history's guard hears of a transaction that is gone.
        }
        // Lost for good (the record has ended): each one is a line, with its record, for a deduction by hand.
        log.error('The usage of a print could not be recorded; it is lost', {
          record: record.id,
          job: record.job_id,
          err: error,
        });
      }
    },

    answered(entry, answer) {
      if (entry.path !== BOOKINGS_PATH) return;
      const parsed = BookingsAnswerSchema.safeParse(answer);
      if (!parsed.success) return;
      try {
        for (const result of parsed.data.results) {
          if (result.id.toLowerCase() !== entry.id || !isResult(result.result)) continue;
          const row = records.byBooking(entry.id);
          const usage = row ? recordOf(row).usage : null;
          if (!row || !usage) continue;
          const remaining = result.result === 'booked' ? (result.spool?.remaining_g ?? null) : null;
          const at = now();
          const bookings = usage.bookings.map((booking) =>
            booking.id === entry.id
              ? { ...booking, result: result.result as BookingResult, remaining_g: remaining }
              : booking,
          );
          records.setUsage(row.id, { ...usage, bookings }, at);
          // A repeat's answer is the first one's: what was left then may be older than the copy.
          if (result.result === 'booked' && result.spool && !result.duplicate)
            spools.setQuantity(result.spool.id, result.spool.remaining_g);
          if (result.result !== 'booked')
            log.info('A booking was stored by the app without a deduction', {
              record: row.id,
              job: row.job_id,
              result: result.result,
            });
        }
      } catch (error) {
        log.error('The answer to a booking could not be kept', { entry: entry.id, err: error });
      }
    },
  };
}
