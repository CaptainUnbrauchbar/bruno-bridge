// How a run of the slicer ended (AP-60): its exit code and OrcaSlicer's `result.json`, turned into "it worked" or one
// of the failures the API names (`SLICING_ERROR_CODES`). Pure, no I/O.
//
// Two layers speak. The server's wrapper answers 124 for its time limit, 125 for a job it refuses (a key of
// `job.json` it does not know, a preset it does not find, a model name it does not take), 126 when another slicing
// holds its lock, 143 when the unit was stopped and 1 when it failed itself. Everything else is OrcaSlicer's own
// return code, a small negative number (`src/libslic3r/Utils.hpp` of OrcaSlicer 2.5.4, read for its values only),
// which a process hands on as a byte: -5 leaves as 251. OrcaSlicer also writes the code, its text and its warnings
// into `result.json` (Linux only); where that file is there it is believed before the exit code.
//
// OrcaSlicer runs inside a transient systemd unit there, and a run the kernel ended leaves no code of its own:
// systemd-run answers 1 when the memory limit killed it and 255 for any other signal, and says which in its summary
// (`ended`, from `run.log`). A command without that summary – a shell's – says a signal as 128 plus its number.

import type { SlicingErrorCode } from '../../shared/slicing.ts';

/** How the command that slices ended, as the runner reports it. */
export type SlicerExit =
  /** It ran and left an exit code: the wrapper's or OrcaSlicer's, 0 to 255. */
  | { kind: 'exited'; code: number }
  /** The command failed and left no exit code: the server could not run the slicer. `detail` goes to the log. */
  | { kind: 'not_run'; detail: string | null }
  /** The bridge's own time limit ran out; the slicer was stopped. */
  | { kind: 'timeout' }
  /**
   * The command that waited for the slicer was ended from outside before the slicer left a code (a restart of the
   * bridge takes it along); the slicer was stopped.
   */
  | { kind: 'interrupted' }
  /** The bridge stopped it: a cancel, or the bridge is stopping. */
  | { kind: 'aborted' };

/** What the bridge reads of OrcaSlicer's `result.json`. */
export type SlicerResult = {
  returnCode: number | null;
  /** OrcaSlicer's text for the code; `null` for none and for its "Success.". */
  errorText: string | null;
  /** Warnings of a run, as short English texts. */
  warnings: string[];
};

export type SlicingFailure = {
  code: SlicingErrorCode;
  /** OrcaSlicer's own text, when it gave one. */
  detail: string | null;
  /** OrcaSlicer's return code (negative) or the wrapper's (124 to 126); `null` when none was said. */
  exitCode: number | null;
};

export const WRAPPER_EXIT = { timeout: 124, refused: 125, busy: 126, stopped: 143 } as const;

/** OrcaSlicer found no arrangement on the bed. */
export const NO_ROOM = -21;
/** Two printed paths in each other's way: with several filaments the prime tower in an object. */
export const PATH_CONFLICT = -101;

/** OrcaSlicer's return codes by what they mean for a person; any other negative code is `slicing_failed`. */
const ORCA_CODES = new Map<number, SlicingErrorCode>([
  [-1, 'slicer_unavailable'], // the environment could not be set up
  [-2, 'settings_refused'], // invalid parameters, e.g. an unknown plate type
  [-3, 'profile_missing'], // an input file was not found
  [-4, 'settings_refused'],
  [-5, 'preset_invalid'], // a preset cannot be parsed, or what it inherits is not there
  [-6, 'model_invalid'], // the model cannot be parsed
  [-7, 'preset_invalid'],
  [-8, 'settings_refused'],
  [-14, 'too_complex'], // out of memory
  [-15, 'preset_invalid'], // printer and process do not fit
  [-16, 'preset_invalid'],
  [-17, 'preset_invalid'],
  [-18, 'settings_refused'],
  [NO_ROOM, 'does_not_fit'], // could not be arranged on the plate
  [-50, 'does_not_fit'], // nothing printable inside the print volume
  [-51, 'settings_refused'], // the settings do not fit together
  [-52, 'does_not_fit'], // reaches over the edge of the bed
  [-58, 'too_complex'], // OrcaSlicer's own time limit per plate
  [-59, 'too_complex'], // too many triangles
  [-60, 'does_not_fit'],
  [-61, 'filament_plate_mismatch'],
  [-62, 'settings_refused'],
  [-63, 'settings_refused'],
  [-64, 'settings_refused'],
  [-65, 'settings_refused'],
  [PATH_CONFLICT, 'does_not_fit'], // the prime tower, or an object, in another one's way
  [-102, 'does_not_fit'], // something printed where the printer cannot
]);

/**
 * OrcaSlicer's lowest return code is -102 (154 as a byte). A byte that reads lower than that is a shell's way of
 * saying that a signal ended the process: 129 to 153, signals 1 to 25.
 */
const SIGNAL_BELOW = -103;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** At most this much of a text of OrcaSlicer is kept and shown. */
const MAX_TEXT = 500;
const short = (value: string) => (value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT - 1)}…` : value);

/** At most this many warnings of a run are kept and shown. */
const MAX_WARNINGS = 20;
/**
 * At most this many entries of a list of `result.json` are looked at, and this much of a warning is compared: the
 * file is OrcaSlicer's word on a stranger's model, read inside the bridge, so what is done with it has an end.
 */
const MAX_WARNING_ENTRIES = 1000;
const MAX_COMPARED_CHARS = 4000;

/** Where an entry of `warnings` holds its text for a person. */
const WARNING_TEXT_KEYS = ['text', 'message', 'msg', 'warning_message'] as const;

/**
 * The sentences of a warning as they are compared: by its lines and sentence ends, each without regard to spacing,
 * case and its last full stop. Whole sentences, never parts of one: `support` is no part of "… enable support
 * generation".
 */
function sentencesOf(text: string): Set<string> {
  const sentences = new Set<string>();
  for (const part of text.slice(0, MAX_COMPARED_CHARS).split(/\n+|(?<=[.!?])\s+/)) {
    const sentence = part
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.!?]+$/, '')
      .toLowerCase();
    if (sentence !== '') sentences.add(sentence);
  }
  return sentences;
}

const allIn = (part: Set<string>, whole: Set<string>): boolean => {
  if (part.size > whole.size) return false;
  for (const sentence of part) if (!whole.has(sentence)) return false;
  return true;
};

/**
 * The warnings of a run, each told once: OrcaSlicer reports the same one twice, as the plate's `warning_message`
 * and as an entry of `warnings` with a class and the plate's number. A warning whose every sentence another one
 * says as well is said already; of two such, the fuller one stays. Every warning is brought into the form it is
 * compared in once, and nothing more is taken once `MAX_WARNINGS` are kept – so the work is bounded by what is
 * read, not by its square.
 */
class Warnings {
  private readonly kept: { text: string; sentences: Set<string> }[] = [];

  get full(): boolean {
    return this.kept.length >= MAX_WARNINGS;
  }

  add(candidate: string): void {
    if (this.full) return;
    const sentences = sentencesOf(candidate);
    if (sentences.size === 0) return;
    if (this.kept.some((entry) => allIn(sentences, entry.sentences))) return;
    // It says what some kept ones say, and more: it takes the place of the first of them, and the others go.
    const said = this.kept.findIndex((entry) => allIn(entry.sentences, sentences));
    const entry = { text: candidate.trim(), sentences };
    if (said === -1) {
      this.kept.push(entry);
      return;
    }
    this.kept[said] = entry;
    for (let index = this.kept.length - 1; index > said; index -= 1) {
      if (allIn((this.kept[index] as (typeof this.kept)[number]).sentences, sentences))
        this.kept.splice(index, 1);
    }
  }

  texts(): string[] {
    return this.kept.map((entry) => short(entry.text));
  }
}

/**
 * Reads `result.json` as OrcaSlicer 2.5.4 writes it: `return_code`, `error_string`, a `warning_message` per sliced
 * plate and a list `warnings` of objects with a `class`. Anything else in it is ignored; `null` for a file that is
 * no JSON object. A warning is told once, in its own words: an entry of `warnings` that carries a text is that
 * text (its class and the plate's number are for programs), one without is its class and its plain values. At most
 * `MAX_WARNINGS` are kept, of the first `MAX_WARNING_ENTRIES` of each list.
 */
export function parseSlicerResult(text: string): SlicerResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const code = parsed.return_code;
  const error = typeof parsed.error_string === 'string' ? parsed.error_string.trim() : '';
  const warnings = new Warnings();
  const plates = Array.isArray(parsed.sliced_plates) ? parsed.sliced_plates : [];
  for (let index = 0; index < plates.length && index < MAX_WARNING_ENTRIES && !warnings.full; index += 1) {
    const plate: unknown = plates[index];
    if (isRecord(plate) && typeof plate.warning_message === 'string') warnings.add(plate.warning_message);
  }
  const listed = Array.isArray(parsed.warnings) ? parsed.warnings : [];
  for (let index = 0; index < listed.length && index < MAX_WARNING_ENTRIES && !warnings.full; index += 1) {
    const warning: unknown = listed[index];
    if (!isRecord(warning) || typeof warning.class !== 'string') continue;
    const own = WARNING_TEXT_KEYS.map((key) => warning[key]).find(
      (value): value is string => typeof value === 'string' && value.trim() !== '',
    );
    if (own !== undefined) {
      warnings.add(own);
      continue;
    }
    // What else it carries are a few plain values (a file, a key, the old and the new value).
    const rest = Object.entries(warning)
      .filter(
        ([key, value]) =>
          key !== 'class' &&
          ((typeof value === 'string' && value.trim() !== '') || typeof value === 'number'),
      )
      .map(([key, value]) => `${key}: ${String(value)}`);
    warnings.add(rest.length > 0 ? `${warning.class} (${rest.join(', ')})` : warning.class);
  }
  return {
    returnCode: typeof code === 'number' && Number.isInteger(code) ? code : null,
    errorText: error === '' || /^success\.?$/i.test(error) ? null : short(error),
    warnings: warnings.texts(),
  };
}

/**
 * Why a run failed, or `null` when it worked. An `aborted` run is no failure of the slicer: the caller knows why it
 * stopped it, and is told `null` as well. `ended` is systemd's word for how the sandboxed run ended, where the run's
 * log has one (`RunNotes.ended`).
 */
export function failureOf(
  exit: SlicerExit,
  result: SlicerResult | null,
  ended: string | null = null,
): SlicingFailure | null {
  if (exit.kind === 'aborted') return null;
  if (exit.kind === 'timeout') return { code: 'timeout', detail: null, exitCode: null };
  if (exit.kind === 'interrupted') return { code: 'interrupted', detail: null, exitCode: null };
  if (exit.kind === 'not_run') return { code: 'slicer_unavailable', detail: null, exitCode: null };

  const { code } = exit;
  if (code === WRAPPER_EXIT.timeout) return { code: 'timeout', detail: null, exitCode: code };
  if (code === WRAPPER_EXIT.refused) return { code: 'job_refused', detail: null, exitCode: code };
  if (code === WRAPPER_EXIT.busy) return { code: 'slicer_busy', detail: null, exitCode: code };
  // Stopped, and not by the bridge (that is `aborted`): the unit was stopped on the server.
  if (code === WRAPPER_EXIT.stopped) return { code: 'interrupted', detail: null, exitCode: code };

  const detail = result?.errorText ?? null;
  const signed = code > 127 ? code - 256 : code;
  if (result === null && code !== 0 && (ended === 'oom-kill' || ended === 'signal')) {
    // The kernel ended OrcaSlicer before it could say anything: at the unit's memory limit, or by a crash.
    return ended === 'oom-kill'
      ? { code: 'too_complex', detail: 'ended at the memory limit', exitCode: null }
      : { code: 'slicing_failed', detail: 'ended by a signal', exitCode: null };
  }
  if (result === null && signed <= SIGNAL_BELOW) {
    // No word of OrcaSlicer, and a byte that is none of its codes: a signal ended it (128 plus its number). 9 is a
    // kill, as the unit's memory limit does it.
    const signal = code - 128;
    return {
      code: signal === 9 ? 'too_complex' : 'slicing_failed',
      detail: `ended by signal ${signal}`,
      exitCode: null,
    };
  }
  // OrcaSlicer's own word first: the code it wrote, else the byte it left with read as a signed number.
  const orca = result?.returnCode ?? signed;
  if (orca === 0) return null;
  if (orca < 0) return { code: ORCA_CODES.get(orca) ?? 'slicing_failed', detail, exitCode: orca };
  // A small positive code is neither OrcaSlicer's nor the wrapper's: the command itself failed (127: not found).
  return { code: 'slicer_unavailable', detail, exitCode: null };
}
