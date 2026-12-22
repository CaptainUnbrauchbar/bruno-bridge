// The slots that back each other up (`print.device.extruder.info[].filam_bak`): the printer's own grouping of slots
// with the same filament ID and colour, as the recordings show it. A switch-over itself was never recorded.

import { describe, expect, it } from 'vitest';
import { decodeStandInSlots } from '../../src/services/printer/model.ts';
import type { JsonObject } from '../../src/services/printer/report.ts';
import { PrinterReadingSchema } from '../../src/shared/printer.ts';
import { recordingFiles, replay } from './recordings.ts';

const withMasks = (filam_bak: unknown): JsonObject =>
  ({ device: { extruder: { info: [{ id: 0, snow: 0xffff, filam_bak }] } } }) as JsonObject;

describe('the slots that stand in for each other', () => {
  it('are the bits of each mask, four per AMS', () => {
    expect(decodeStandInSlots(withMasks([3]))).toEqual([
      [
        { unit: 0, slot: 0 },
        { unit: 0, slot: 1 },
      ],
    ]);
    expect(decodeStandInSlots(withMasks([0b1010, 0b1_0000_0100]))).toEqual([
      [
        { unit: 0, slot: 1 },
        { unit: 0, slot: 3 },
      ],
      [
        { unit: 0, slot: 2 },
        { unit: 2, slot: 0 },
      ],
    ]);
  });

  it('are none for an empty list, and unknown when the printer names none or anything unexpected', () => {
    expect(decodeStandInSlots(withMasks([]))).toEqual([]);
    expect(decodeStandInSlots({})).toBeNull();
    expect(decodeStandInSlots(withMasks('3'))).toBeNull();
    expect(decodeStandInSlots(withMasks(['x']))).toBeNull();
    // A group of one stands in for nobody.
    expect(decodeStandInSlots(withMasks([4]))).toEqual([]);
  });

  it('follow the second slot getting the filament and colour of the first, while the spool is pushed in', () => {
    const steps = replay('slot-insert');
    const groups = steps
      .map(({ t, reading }) => ({ at: t.slice(11, 19), groups: JSON.stringify(reading.stand_in_slots) }))
      .filter((step, i, all) => i === 0 || all[i - 1]?.groups !== step.groups);
    const pair = JSON.stringify([
      [
        { unit: 0, slot: 0 },
        { unit: 0, slot: 1 },
      ],
    ]);
    expect(groups.map((step) => step.groups)).toEqual(['[]', pair, '[]', pair]);
    expect(groups[1]?.at).toBe('23:45:43');
  });

  it('are read in every recording, and fit the contract', () => {
    for (const file of recordingFiles()) {
      const reading = replay(file).at(-1)?.reading;
      if (!reading) continue;
      expect(reading.stand_in_slots, file).not.toBeUndefined();
      expect(PrinterReadingSchema.safeParse(reading).success, file).toBe(true);
    }
  });
});
