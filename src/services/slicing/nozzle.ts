// The nozzle a slicing is for (AP-60): the one in the printer, as the printer reports it – its diameter and whether
// it is a standard or a high-flow one. A model is often sliced while the printer is switched off, so the last
// nozzle it reported is kept in the database (`printer_nozzle`, migration 0023) and stands in until the printer says
// otherwise. No Hono.
//
// What is kept is for choosing presets only. Whether a sliced file may start is the pre-flight's question, and that
// reads the nozzle from the printer's report of the moment, never from here: a nozzle changed while the bridge
// looked away is found there.

import type { Database } from '../../db/database.ts';
import { isoNow } from '../../lib/time.ts';
import type { NozzleFlow } from '../../shared/printer.ts';
import type { SlicingNozzleState } from '../../shared/slicing.ts';
import { sameDiameter, type Nozzle } from './presets.ts';

/** What a report of the printer says of its nozzle; `null` where it says nothing. */
export type ReportedNozzle = {
  diameter: number | null;
  flow: NozzleFlow | null;
  /** The printer's own code (`HS01`). */
  type: string | null;
};

export interface NozzleMemory {
  /**
   * Takes what the printer reports now. A report that names a diameter is kept when it differs from what is kept;
   * one that names none (no report yet, the printer off) changes nothing. Never throws: a database that cannot be
   * written costs the memory, not the caller.
   */
  observe(reported: ReportedNozzle): void;
  /**
   * The nozzle to slice for: the one the printer reports now, else the one it reported last. `known` only with a
   * diameter and a flow type – the bridge needs both to choose the printer preset.
   */
  current(reported: ReportedNozzle | null): SlicingNozzleState;
}

type Row = { diameter: number; flow: NozzleFlow | null; type_code: string | null };

const state = (diameter: number | null, flow: NozzleFlow | null): SlicingNozzleState => ({
  diameter_mm: diameter,
  flow: diameter === null ? null : flow,
  known: diameter !== null && flow !== null,
});

/** The nozzle of a state the bridge can slice for; `null` while it is not known. */
export function nozzleOf(nozzle: SlicingNozzleState): Nozzle | null {
  return nozzle.known && nozzle.diameter_mm !== null && nozzle.flow !== null
    ? { diameter: nozzle.diameter_mm, flow: nozzle.flow }
    : null;
}

export function createNozzleMemory(
  db: Database,
  options: { now?: () => Date; onError?: (err: unknown) => void } = {},
): NozzleMemory {
  const now = options.now ?? (() => new Date());
  /** What the row holds, read once: every change goes through `observe`. */
  let kept: Row | null | undefined;
  const read = (): Row | null => {
    if (kept === undefined) {
      kept = db.get<Row>('SELECT diameter, flow, type_code FROM printer_nozzle WHERE id = 1') ?? null;
    }
    return kept;
  };

  return {
    observe(reported) {
      if (reported.diameter === null || !(reported.diameter > 0)) return;
      try {
        const before = read();
        if (
          before !== null &&
          sameDiameter(before.diameter, reported.diameter) &&
          before.flow === reported.flow &&
          before.type_code === reported.type
        ) {
          return;
        }
        db.run(
          `INSERT INTO printer_nozzle (id, diameter, flow, type_code, reported_at) VALUES (1, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET diameter = excluded.diameter, flow = excluded.flow,
             type_code = excluded.type_code, reported_at = excluded.reported_at`,
          reported.diameter,
          reported.flow,
          reported.type,
          isoNow(now()),
        );
        kept = { diameter: reported.diameter, flow: reported.flow, type_code: reported.type };
      } catch (err) {
        options.onError?.(err);
      }
    },

    current(reported) {
      if (reported !== null && reported.diameter !== null && reported.diameter > 0) {
        return state(reported.diameter, reported.flow);
      }
      let last: Row | null = null;
      try {
        last = read();
      } catch (err) {
        options.onError?.(err);
      }
      return last === null ? state(null, null) : state(last.diameter, last.flow);
    },
  };
}
