// The run-out of the print that runs, for the touch panel and the app (to-do `print-multi-spool-runout`): puts the
// record of the print, the printer's reading, the slots and the copy of the app's spools together (./rules.ts), keeps
// the answer to "was the spool empty?" on the record, and says when a resume is refused. No Hono.
// docs/ARCHITECTURE.md, "The run-out of a running print".
//
// The bridge changes no weight: the answer goes to the app with the booking at the end of the print
// (../channel/bookings.ts), and the app corrects the spool after it took the grams off.

import { conflict } from '../../lib/errors.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import type { PrintRecord } from '../../shared/history.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import type { Runout, RunoutState } from '../../shared/runout.ts';
import { planUsage } from '../channel/bookings.ts';
import type { RunoutNotice } from '../channel/notices.ts';
import type { PrintHistory } from '../history/service.ts';
import type { SlotService } from '../slots/service.ts';
import type { SpoolService } from '../spools/service.ts';
import { parseRunoutId, runoutOf } from './rules.ts';

export type RunoutServiceDeps = {
  history: Pick<PrintHistory, 'open' | 'answerRunout'>;
  reading: () => PrinterReading;
  slots: Pick<SlotService, 'list'>;
  spools: Pick<SpoolService, 'find'>;
  /** Whether the usage of a print is booked in the app (`APP_SEND_BOOKINGS` and app access): else nothing is asked. */
  booked: boolean;
  now?: () => string;
};

export type RunoutService = {
  state(): RunoutState;
  /**
   * Keeps the answer to "was the spool empty?". 409 for a run-out that is not the current one: another one came, the
   * same spool prints on, or the print ended – then the app has the question.
   */
  answer(id: string, empty: boolean): RunoutState;
  /** Throws 409 while a resume could only pause again: the slot the printer waits for is reported empty. */
  requireResumable(): void;
  /** What the push of a pause tells of the run-out; `null` while the printer waits for none. */
  notice(): RunoutNotice | null;
};

/** The name of a slot in a message: `A2`, `HT1`, or `null` for the external holder. */
export function slotCodeOf({ ams_id, tray_id }: { ams_id: number; tray_id: number }): string | null {
  if (ams_id >= 0 && ams_id < 26) return `${String.fromCharCode(65 + ams_id)}${tray_id + 1}`;
  return ams_id >= 128 && ams_id < 136 ? `HT${ams_id - 127}` : null;
}

/**
 * What a print takes of the spool that ran out, as its booking will say once the print is finished: up to the
 * run-out, split as bookings are; and whether one of these bookings carries that run-out, and with it an answer. A
 * spool still named in the slot feeds nothing any more.
 */
export function takenByRunout(
  record: PrintRecord,
  spoolId: number,
  at: string,
): { grams: number; carries: boolean } {
  const segments = record.segments.map((segment) =>
    segment.to_percent === null && segment.spool_id === spoolId
      ? { ...segment, spool_id: null, spool_name: null }
      : segment,
  );
  const plan = planUsage({ ...record, segments, result: 'completed', finished_at: at });
  const bookings = (plan?.bookings ?? []).filter((booking) => booking.spool_id === spoolId);
  return {
    grams: bookings.reduce((sum, booking) => sum + booking.grams, 0),
    carries: bookings.some((booking) => booking.segment?.ran_out !== undefined),
  };
}

export function createRunoutService({
  history,
  reading,
  slots,
  spools,
  booked,
  now = () => new Date().toISOString(),
}: RunoutServiceDeps): RunoutService {
  function current(): Runout | null {
    const record = history.open();
    // Most prints have none: nothing else is read then.
    if (!record?.segments.some((segment) => segment.ended_by === 'runout')) return null;
    return runoutOf({
      record,
      reading: reading(),
      slots: slots.list(),
      spool: (id) => spools.find(id),
      taken: (spoolId) => takenByRunout(record, spoolId, now()),
      booked,
    });
  }

  return {
    state: () => ({ runout: current() }),

    answer(id, empty) {
      const named = parseRunoutId(id);
      const runout = current();
      if (!named || runout?.id !== id || !runout.question) throw conflict((m) => m.runout.over);
      if (!history.answerRunout(named.recordId, named.index, empty)) throw conflict((m) => m.runout.over);
      return { runout: current() };
    },

    requireResumable() {
      const runout = current();
      if (!runout?.resume_blocked) return;
      const code = slotCodeOf(runout.slot) ?? '';
      const text: Msg = (m) => m.runout.slotEmpty(code);
      throw conflict(text);
    },

    notice() {
      const runout = current();
      if (!runout?.waiting) return null;
      const { spool } = runout;
      const name = Array.from(spool?.name?.trim() ?? '')
        .slice(0, 200)
        .join('');
      return {
        job_id: runout.job_id,
        slot: { ...runout.slot },
        spool: spool && name !== '' ? { id: spool.id, name } : null,
        percent: runout.percent,
        layer: runout.layer,
      };
    },
  };
}
