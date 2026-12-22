// The printer's camera checks (`xcam`, AP-48): the switches the P2S reports, as it names them. The bridge only reads
// them; it never sends the command that changes them.

import { describe, expect, it } from 'vitest';
import { decodeCameraChecks } from '../../src/services/printer/model.ts';
import type { JsonObject } from '../../src/services/printer/report.ts';
import { initialPrinterState, readingOf, reducePrinterState } from '../../src/services/printer/state.ts';
import { PrinterReadingSchema } from '../../src/shared/printer.ts';
import { recordingFiles, replay } from './recordings.ts';

/** `xcam` as every recording of the P2S has it (firmware 01.03.00.00). */
const RECORDED: JsonObject = {
  allow_skip_parts: false,
  buildplate_marker_detector: true,
  cfg: 8_089_015,
  first_layer_inspector: true,
  halt_print_sensitivity: 'medium',
  print_halt: true,
  printing_monitor: true,
  spaghetti_detector: true,
};
const CHECKS = {
  spaghetti_detector: true,
  print_halt: true,
  halt_print_sensitivity: 'medium',
  printing_monitor: true,
  first_layer_inspector: true,
  buildplate_marker_detector: true,
};

describe('what xcam says about the camera checks', () => {
  it('names the switches as the printer does, without the bit field nobody has read yet', () => {
    expect(decodeCameraChecks({ xcam: RECORDED })).toEqual(CHECKS);
    expect(decodeCameraChecks({ xcam: { ...RECORDED, print_halt: false } })).toEqual({
      ...CHECKS,
      print_halt: false,
    });
  });

  it('says null for a switch the report leaves out or fills with something else, never off', () => {
    expect(decodeCameraChecks({ xcam: { spaghetti_detector: 0, print_halt: false } })).toEqual({
      spaghetti_detector: null,
      print_halt: false,
      halt_print_sensitivity: null,
      printing_monitor: null,
      first_layer_inspector: null,
      buildplate_marker_detector: null,
    });
  });

  it.each([{}, { xcam: null }, { xcam: 'on' }, { xcam: {} }, { xcam: { cfg: 1 } }])(
    'knows nothing with %j',
    (report) => {
      expect(decodeCameraChecks(report as JsonObject)).toBeNull();
    },
  );
});

describe('the camera checks in the merged state', () => {
  const at = (n: number) => `2026-12-22T10:00:0${n}Z`;
  const message = (n: number, print: JsonObject) => ({
    type: 'message' as const,
    at: at(n),
    payload: { print: { command: 'push_status', gcode_state: 'IDLE', ...print } },
  });

  it('follows a switch, keeps the rest across a partial report and everything across an outage', () => {
    let state = reducePrinterState(initialPrinterState(null), { type: 'connected', at: at(0) });
    state = reducePrinterState(state, message(1, { xcam: RECORDED }));
    expect(readingOf(state).camera_checks).toEqual(CHECKS);
    state = reducePrinterState(state, message(2, { xcam: { spaghetti_detector: false } }));
    expect(readingOf(state).camera_checks).toEqual({ ...CHECKS, spaghetti_detector: false });
    state = reducePrinterState(state, { type: 'disconnected', at: at(3) });
    expect(readingOf(state).camera_checks).toEqual({ ...CHECKS, spaghetti_detector: false });
  });

  it('is absent before any report and null for a printer that reports none', () => {
    expect(readingOf(initialPrinterState(null)).camera_checks).toBeUndefined();
    const reading = readingOf(reducePrinterState(initialPrinterState(null), message(1, {})));
    expect(reading.camera_checks).toBeNull();
    expect(PrinterReadingSchema.parse(reading).camera_checks).toBeNull();
  });
});

describe('the recordings', () => {
  it.each(recordingFiles())('%s: every check is on in every report', (file) => {
    const steps = replay(file);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.reading.camera_checks).toEqual(CHECKS);
  });
});
