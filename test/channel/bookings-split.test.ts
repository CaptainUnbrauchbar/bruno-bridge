// The split of a filament's grams by the segments of its slot (booking per segment, to-do
// `print-multi-spool-runout`), over many random histories of a print: spool changes, releases, spools moved away and
// run-outs at a progress and layer that only go forward, completed and cancelled prints, with and without a usable
// layer count. Whatever happened, the parts add up to the amount an unsplit print books, none is 0 or less, and the
// spans follow each other from 0 without a gap on the basis they are split by.

import { describe, expect, it } from 'vitest';
import { MAX_BOOKING_GRAMS } from '../../src/shared/channel.ts';
import { planUsage } from '../../src/services/channel/bookings.ts';
import {
  followAssignment,
  markRunout,
  segmentsAtStart,
  usageSpans,
} from '../../src/services/history/segments.ts';
import type { PrintRecord, RecordSegment } from '../../src/shared/history.ts';

const SLOT = { ams_id: 0, tray_id: 2 };
const AT = '2026-12-20T10:00:00Z';

/** A small deterministic generator, so that a failure can be replayed. */
function generator(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

const round2 = (value: number) => Math.round(value * 100) / 100;

describe('the split of a filament by its segments, over random histories', () => {
  it('always adds up to the unsplit amount, with parts above 0 and spans without a gap', () => {
    const rand = generator(20261220);
    for (let run = 0; run < 4000; run++) {
      const layerTotal = rand() < 0.15 ? null : rand() < 0.05 ? 0 : 1 + Math.floor(rand() * 400);
      const startSpool = rand() < 0.2 ? null : 1;
      let segments: RecordSegment[] = segmentsAtStart(
        [
          {
            filament_id: 1,
            type: 'PLA',
            color_hex: null,
            grams: 1,
            meters: null,
            slot: SLOT,
            spool_id: startSpool,
            spool_name: null,
          },
        ],
        AT,
      );
      let progress = 0;
      let layer = 0;
      let assigned: number | null = startSpool;
      for (let step = 0; step < 8; step++) {
        progress = Math.min(100, progress + Math.floor(rand() * 30));
        if (layerTotal) layer = Math.min(layerTotal, layer + Math.floor(rand() * (layerTotal / 3)));
        // Now and then a boundary without a layer (the printer reported none).
        const reached = layerTotal === null || rand() < 0.05 ? null : layer;
        const roll = rand();
        if (roll < 0.4) assigned = 1 + Math.floor(rand() * 4);
        else if (roll < 0.55) assigned = null;
        const spool = assigned === null ? null : { id: assigned, name: null };
        segments =
          (rand() < 0.3
            ? markRunout(segments, SLOT, progress, AT, spool, reached)
            : followAssignment(
                segments,
                () => spool,
                progress,
                AT,
                () => rand() < 0.2,
                reached,
              )) ?? segments;
      }
      const cause = rand() < 0.5 ? 'completed' : 'cancelled';
      const end = cause === 'completed' ? 100 : progress + Math.floor(rand() * (101 - progress));
      const layerCurrent = layerTotal === null ? null : Math.min(layerTotal, layer + Math.floor(rand() * 5));
      const grams = Math.round(rand() * 1_500_000) / 100;
      const record = {
        job_id: 1,
        request_id: null,
        result: cause,
        started_at: AT,
        finished_at: AT,
        progress_percent: end,
        layer_current: layerCurrent,
        layer_total: layerTotal,
        filaments: [
          {
            filament_id: 1,
            type: 'PLA',
            color_hex: null,
            grams,
            meters: null,
            slot: SLOT,
            spool_id: startSpool,
            spool_name: null,
          },
        ],
        segments,
      } as unknown as PrintRecord;

      const unsplit = Math.min(MAX_BOOKING_GRAMS, round2(grams * (end / 100)));
      const parts = planUsage(record)?.bookings ?? [];
      const context = JSON.stringify({ run, segments, end, layerCurrent, layerTotal, grams });
      if (unsplit > 0) expect(round2(parts.reduce((sum, b) => sum + b.grams, 0)), context).toBe(unsplit);
      else expect(parts, context).toEqual([]);
      for (const part of parts) expect(part.grams, context).toBeGreaterThan(0);

      const endLayer = cause === 'completed' ? layerTotal : layerCurrent;
      const spans = usageSpans(segments, SLOT, end, endLayer, layerTotal);
      const byLayers = spans[0]?.from_layer !== null && spans[0]?.from_layer !== undefined;
      const from = (i: number) => (byLayers ? spans[i]!.from_layer : spans[i]!.from_percent);
      const to = (i: number) => (byLayers ? spans[i]!.to_layer : spans[i]!.to_percent);
      if (spans.length > 0) expect(from(0), context).toBe(0);
      for (let i = 1; i < spans.length; i++) expect(from(i), context).toBe(to(i - 1));
      for (let i = 0; i < spans.length; i++) expect(to(i)!, context).toBeGreaterThan(from(i)!);
      // The bookings say which basis they were split by.
      for (const part of parts) {
        if (part.segment) expect(part.segment.from_layer !== undefined, context).toBe(byLayers);
      }
    }
  });
});
