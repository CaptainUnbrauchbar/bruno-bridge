import { describe, expect, it } from 'vitest';
import { failureOf, parseSlicerResult, type SlicerResult } from '../../src/services/slicing/outcome.ts';

/** `result.json` as OrcaSlicer 2.5.4's command line wrote it on the server (spike D), tabs and all. */
const SUCCESS = `{
	"error_string": "Success.",
	"export_time": 0,
	"layer_height": 0.20000000298023224,
	"plate_index": 0,
	"prepare_time": 1,
	"return_code": 0,
	"sliced_plates": [
		{
			"id": 1,
			"sliced_time": 0,
			"sliced_time_with_cache": 0,
			"triangle_count": 36,
			"warning_message": ""
		}
	],
	"sparse_infill_density": 15.0,
	"strict_mode": false,
	"wall_loops": 2,
	"warnings": []
}`;

const result = (returnCode: number | null, errorText: string | null = null): SlicerResult => ({
  returnCode,
  errorText,
  warnings: [],
});

describe("OrcaSlicer's result.json", () => {
  it('reads a success: no error text, no warnings', () => {
    expect(parseSlicerResult(SUCCESS)).toEqual({ returnCode: 0, errorText: null, warnings: [] });
  });

  it('reads the code, the text and the warnings of a run', () => {
    const text = JSON.stringify({
      return_code: -50,
      error_string: 'The plate has nothing to slice.',
      sliced_plates: [
        { id: 1, warning_message: ' Floating regions were found. ' },
        { id: 2, warning_message: '' },
      ],
      warnings: [
        { class: 'config_value_substituted', file: 'process.json', key: 'support_type', old_value: 'x' },
        { class: 'bare' },
        'not an object',
      ],
    });

    expect(parseSlicerResult(text)).toEqual({
      returnCode: -50,
      errorText: 'The plate has nothing to slice.',
      warnings: [
        'Floating regions were found.',
        'config_value_substituted (file: process.json, key: support_type, old_value: x)',
        'bare',
      ],
    });
  });

  it('tells a warning once: OrcaSlicer reports it as the plate’s message and as an entry with a class', () => {
    const floating =
      'It seems object model.stl has floating regions. Please re-orient the object or enable support generation.';
    const text = JSON.stringify({
      return_code: 0,
      error_string: 'Success.',
      sliced_plates: [{ id: 1, warning_message: floating }],
      warnings: [
        // The same one again, with what a program wants to know of it.
        {
          class: 'slicing_warning_non_critical',
          plate_id: 1,
          text: `  ${floating.replace(' has ', '  has ')}\n`,
        },
        // Another one that only the list has.
        { class: 'slicing_warning_non_critical', plate_id: 1, text: 'The bridge speed was limited.' },
        // One without a text of its own keeps its class and values.
        { class: 'config_value_substituted', key: 'support_type' },
        { class: 'config_value_substituted', key: 'support_type' },
      ],
    });

    expect(parseSlicerResult(text)?.warnings).toEqual([
      floating,
      'The bridge speed was limited.',
      'config_value_substituted (key: support_type)',
    ]);
  });

  describe('told once', () => {
    const result = (warnings: unknown[], plates: string[] = []) =>
      parseSlicerResult(
        JSON.stringify({
          return_code: 0,
          sliced_plates: plates.map((warning_message, index) => ({ id: index + 1, warning_message })),
          warnings,
        }),
      )?.warnings;
    const entry = (text: string) => ({ class: 'slicing_warning_non_critical', plate_id: 1, text });

    it('takes a warning for said when another says each of its sentences, and keeps the fuller of two', () => {
      const several = 'First thing.\nSecond thing.';
      // The plate says both in one message, the list each on its own: nothing is added.
      expect(result([entry('First thing.'), entry('second   thing')], [several])).toEqual([several]);
      // The other way round: the fuller one comes last, takes the place of the first and the second goes.
      expect(
        result([
          entry('First thing.'),
          entry('Another.'),
          entry('Second thing.'),
          entry(`${several} Third!`),
        ]),
      ).toEqual([`${several} Third!`, 'Another.']);
      // An empty text is none.
      expect(result([{ class: 'w', text: '  ' }], ['', '  '])).toEqual(['w']);
    });

    it('compares whole sentences: a short warning is not swallowed by a longer one that holds its words', () => {
      const floating = 'It seems object model.stl has floating regions. Please enable support generation.';

      expect(
        result([entry('support'), entry('Support generation'), entry('floating regions')], [floating]),
      ).toEqual([floating, 'support', 'Support generation', 'floating regions']);
      // And one that only begins like another is its own warning.
      expect(result([entry('Overhangs were found: at layer 12.')], ['Overhangs were found'])).toEqual([
        'Overhangs were found',
        'Overhangs were found: at layer 12.',
      ]);
    });

    it('keeps the first twenty, and does not work its way through the rest', () => {
      // A megabyte of distinct short warnings, as large as the bridge reads a result at all: comparing each with
      // all before it took 26 s, in which the bridge watched no printer.
      const many = Array.from({ length: 33_000 }, (_, index) => entry(`Warning number ${index}.`));
      const text = JSON.stringify({ return_code: 0, sliced_plates: [], warnings: many });
      expect(text.length).toBeGreaterThan(900_000);

      const began = performance.now();
      const read = parseSlicerResult(text);
      const took = performance.now() - began;

      expect(read?.warnings).toHaveLength(20);
      expect(read?.warnings[19]).toBe('Warning number 19.');
      expect(took).toBeLessThan(500);
    });

    it('is not slowed by a result that repeats itself without end, or by one endless warning', () => {
      // Never twenty distinct ones: every entry is one of nineteen, so none of them ends the reading early.
      const same = Array.from({ length: 33_000 }, (_, index) => entry(`Warning number ${index % 19}.`));
      const plates = Array.from({ length: 5000 }, (_, index) => `Plate warning ${index % 7}.`);
      // And one warning of very many sentences, of which a bounded part is compared.
      const endless = entry('Something is odd here. '.repeat(20_000).concat('The end.'));

      const began = performance.now();
      const read = parseSlicerResult(
        JSON.stringify({
          return_code: 0,
          sliced_plates: plates.map((warning_message, index) => ({ id: index, warning_message })),
          warnings: [endless, ...same],
        }),
      );
      const took = performance.now() - began;

      // Of each list the first thousand entries are looked at: seven of the plates, the endless one, nineteen less
      // the cap of twenty.
      expect(read?.warnings).toHaveLength(20);
      expect(read?.warnings.slice(0, 8)).toEqual([
        ...Array.from({ length: 7 }, (_, index) => `Plate warning ${index}.`),
        `${'Something is odd here. '.repeat(22).slice(0, 499)}…`,
      ]);
      expect(took).toBeLessThan(500);
    });
  });

  it('is null for what is no JSON object, and tolerant of what is missing', () => {
    expect(parseSlicerResult('')).toBeNull();
    expect(parseSlicerResult('[]')).toBeNull();
    expect(parseSlicerResult('{}')).toEqual({ returnCode: null, errorText: null, warnings: [] });
    expect(parseSlicerResult('{"return_code":"-5"}')?.returnCode).toBeNull();
  });

  it('cuts a very long text', () => {
    const parsed = parseSlicerResult(JSON.stringify({ return_code: -100, error_string: 'x'.repeat(2000) }));

    expect(parsed?.errorText).toHaveLength(500);
  });
});

describe('how a run ended', () => {
  it('worked when OrcaSlicer says 0', () => {
    expect(failureOf({ kind: 'exited', code: 0 }, result(0))).toBeNull();
    expect(failureOf({ kind: 'exited', code: 0 }, null)).toBeNull();
  });

  it("believes OrcaSlicer's own code before the exit code", () => {
    // A crash while leaving, after the result was written.
    expect(failureOf({ kind: 'exited', code: 139 }, result(0))).toBeNull();
    expect(failureOf({ kind: 'exited', code: 1 }, result(-6, 'cannot be parsed'))).toEqual({
      code: 'model_invalid',
      detail: 'cannot be parsed',
      exitCode: -6,
    });
  });

  it.each([
    [-1, 'slicer_unavailable'],
    [-2, 'settings_refused'],
    [-3, 'profile_missing'],
    [-5, 'preset_invalid'],
    [-6, 'model_invalid'],
    [-14, 'too_complex'],
    [-17, 'preset_invalid'],
    [-21, 'does_not_fit'],
    [-22, 'slicing_failed'],
    [-50, 'does_not_fit'],
    [-51, 'settings_refused'],
    [-52, 'does_not_fit'],
    [-58, 'too_complex'],
    [-59, 'too_complex'],
    [-61, 'filament_plate_mismatch'],
    [-100, 'slicing_failed'],
    [-102, 'slicing_failed'],
  ] as const)("maps OrcaSlicer's %i to %s, read from the byte it left with", (orca, code) => {
    expect(failureOf({ kind: 'exited', code: 256 + orca }, null)).toEqual({
      code,
      detail: null,
      exitCode: orca,
    });
    expect(failureOf({ kind: 'exited', code: 256 + orca }, result(orca, 'why'))).toEqual({
      code,
      detail: 'why',
      exitCode: orca,
    });
  });

  it.each([
    [124, 'timeout'],
    [125, 'job_refused'],
    [126, 'slicer_busy'],
    [143, 'interrupted'],
  ] as const)("maps the wrapper's %i to %s, whatever a result says", (exit, code) => {
    expect(failureOf({ kind: 'exited', code: exit }, null)).toEqual({ code, detail: null, exitCode: exit });
    expect(failureOf({ kind: 'exited', code: exit }, result(0))?.code).toBe(code);
  });

  it('takes a kill without a word of OrcaSlicer for the memory limit, another signal for a crash', () => {
    expect(failureOf({ kind: 'exited', code: 137 }, null)).toEqual({
      code: 'too_complex',
      detail: 'ended by signal 9',
      exitCode: null,
    });
    expect(failureOf({ kind: 'exited', code: 139 }, null)).toEqual({
      code: 'slicing_failed',
      detail: 'ended by signal 11',
      exitCode: null,
    });
  });

  it("believes systemd's word for a run the kernel ended: the memory limit, or a crash", () => {
    // systemd-run answers 1 for a kill at the memory limit and 255 for any other signal.
    expect(failureOf({ kind: 'exited', code: 1 }, null, 'oom-kill')).toEqual({
      code: 'too_complex',
      detail: 'ended at the memory limit',
      exitCode: null,
    });
    expect(failureOf({ kind: 'exited', code: 255 }, null, 'signal')).toEqual({
      code: 'slicing_failed',
      detail: 'ended by a signal',
      exitCode: null,
    });
    // OrcaSlicer's own word stands before it, and so do an ordinary end and the wrapper's codes.
    expect(failureOf({ kind: 'exited', code: 255 }, result(-6, 'why'), 'signal')?.code).toBe('model_invalid');
    expect(failureOf({ kind: 'exited', code: 0 }, null, 'success')).toBeNull();
    expect(failureOf({ kind: 'exited', code: 250 }, null, 'exit-code')?.code).toBe('model_invalid');
    expect(failureOf({ kind: 'exited', code: 124 }, null, 'timeout')?.code).toBe('timeout');
    // Without it, 255 reads as OrcaSlicer's -1.
    expect(failureOf({ kind: 'exited', code: 255 }, null)?.code).toBe('slicer_unavailable');
  });

  it('takes a small positive code for a command that could not run the slicer', () => {
    expect(failureOf({ kind: 'exited', code: 1 }, null)?.code).toBe('slicer_unavailable');
    expect(failureOf({ kind: 'exited', code: 127 }, null)?.code).toBe('slicer_unavailable');
  });

  it('knows the ends the bridge itself brought about', () => {
    expect(failureOf({ kind: 'timeout' }, null)).toEqual({ code: 'timeout', detail: null, exitCode: null });
    expect(failureOf({ kind: 'not_run', detail: 'Access denied' }, null)).toEqual({
      code: 'slicer_unavailable',
      detail: null,
      exitCode: null,
    });
    // Stopped by the bridge: no failure of the slicer, the caller knows why.
    expect(failureOf({ kind: 'aborted' }, null)).toBeNull();
    // The command that waited was ended from outside, and the slicer stopped: no fault of the server's.
    expect(failureOf({ kind: 'interrupted' }, null)).toEqual({
      code: 'interrupted',
      detail: null,
      exitCode: null,
    });
  });
});
