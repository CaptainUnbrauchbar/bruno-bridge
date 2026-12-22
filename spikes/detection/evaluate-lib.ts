// What a recording says about the questions of docs/DETECTION_TESTS.md. Pure functions over its lines, no I/O.

import { isObject } from '../printer/status.ts';
import type { Json, JsonObject } from '../printer/status.ts';

export interface Line {
  t: string;
  topic: string;
  payload: unknown;
}

/** A value of the report that changed, by its path below `print` (`xcam.spaghetti_detector`). */
export interface Change {
  t: number;
  path: string;
  from: Json | undefined;
  to: Json | undefined;
}

export interface Command {
  t: number;
  command: string;
  /** Who gave it: the printer's own camera (`camera`), a program in the network (`network`), or not said. */
  by: 'camera' | 'network' | 'unknown';
  text: string;
}

export interface CodeSeen {
  t: number;
  where: 'hms' | 'print_error';
  code: string;
  /** What the code means for these tests; undefined for a code that is no detection. */
  meaning: string | undefined;
  /** The printer cannot watch, by this code. */
  blind: string | undefined;
}

export interface Timeline {
  start: number;
  end: number;
  reports: number;
  changes: Change[];
  commands: Command[];
  codes: CodeSeen[];
}

/** The codes the tests watch for (DETECTION_TESTS.md; the meanings shortened by us). */
export const DETECTIONS: Readonly<Record<string, string>> = {
  '0C00-0300-0003-0008': 'possible spaghetti (a warning)',
  '0C00-0300-0003-001B': 'possible spaghetti (a warning)',
  '0300-8003': 'spaghetti',
  '0C00-8042': 'spaghetti',
  '0C00-C004': 'spaghetti',
  '0500-8099': 'a print shifted or collapsed',
  '0C00-803F': 'nozzle clumping',
  '0C00-8043': 'nozzle clumping',
  '0C00-8040': 'air printing',
  '0300-802F': 'air printing',
  '0300-0900-0002-0007': 'air printing',
  '0C00-0300-0003-0006': 'waste chute piling up',
  '0C00-8005': 'waste chute piling up',
  '0C00-C006': 'waste chute piling up',
};

/** The printer says that it cannot watch: no detection, but the reason why none may come. */
export const BLIND: Readonly<Record<string, string>> = {
  '0C00-0100-0002-0008': 'no camera image: no spaghetti detection',
  '0C00-0400-0002-0026': 'no camera image: no spaghetti detection',
};

const hex8 = (n: number): string => (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
const dashed = (hex: string): string => hex.replace(/(.{4})(?=.)/g, '$1-');
export const errorCode = (n: number): string => dashed(hex8(n));
export const hmsCode = (attr: number, code: number): string => dashed(hex8(attr) + hex8(code));

/** A number, or a string of hex digits, as its bits. */
function numberOf(v: Json | undefined): bigint | undefined {
  // `home_flag` is a signed 32-bit number and mostly negative.
  if (typeof v === 'number' && Number.isInteger(v)) return v < 0 ? BigInt.asUintN(32, BigInt(v)) : BigInt(v);
  if (typeof v === 'string' && /^[0-9A-Fa-f]+$/.test(v)) return BigInt(`0x${v}`);
  return undefined;
}

/** Every leaf that differs between two values. An array counts as one value. */
function leaves(path: string, a: Json | undefined, b: Json | undefined, t: number, out: Change[]): void {
  if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      leaves(path === '' ? key : `${path}.${key}`, a[key], b[key], t, out);
  } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ t, path, from: a, to: b });
}

const hmsCodes = (print: JsonObject): string[] =>
  Array.isArray(print.hms)
    ? print.hms.flatMap((e) =>
        isObject(e) && typeof e.attr === 'number' && typeof e.code === 'number'
          ? [hmsCode(e.attr, e.code)]
          : [],
      )
    : [];

/** The printer's own camera sends its G-code with this source (recordings of 2026-12-16 and 17). */
const CAMERA_SOURCE = 3072;

function commandOf(t: number, print: JsonObject): Command | undefined {
  const command = String(print.command ?? '?');
  const param = typeof print.param === 'string' ? print.param.trim().replace(/\s*\n\s*/g, ' / ') : '';
  if (command === 'gcode_line') {
    // The answers without a parameter only count the lines the printer has taken.
    if (print.source !== CAMERA_SOURCE || !/\bM9[78]\d\b/.test(param)) return undefined;
    return { t, command, by: 'camera', text: param };
  }
  const rest = Object.entries(print)
    .filter(([key]) =>
      ['result', 'reason', 'module_name', 'control', 'print_halt', 'enable', 'param'].includes(key),
    )
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}=${String(value)}`);
  return {
    t,
    command,
    by: print.is_from_mqtt === true ? 'network' : 'unknown',
    text: rest.join(' '),
  };
}

/**
 * Where the switch "AMS auto refill" is guessed to be (a guess until test 1): two flags, and for each slot the bit
 * mask of the slots with the same filament that stand in for each other (`filam_bak`, recording `slot-insert`).
 */
function refillOf(print: JsonObject): JsonObject {
  const bit = (v: Json | undefined, n: bigint): Json => {
    const bits = numberOf(v);
    return bits === undefined ? null : Number((bits >> n) & 1n);
  };
  const device = isObject(print.device) ? print.device : {};
  const extruder = isObject(device.extruder) ? device.extruder : {};
  const info = Array.isArray(extruder.info) ? extruder.info : [];
  return {
    'home_flag bit 10': bit(print.home_flag, 10n),
    'cfg bit 18': bit(print.cfg, 18n),
    filam_bak: info.map((e) => (isObject(e) ? (e.filam_bak ?? null) : null)),
  };
}

const seen = (t: number, where: CodeSeen['where'], code: string): CodeSeen => ({
  t,
  where,
  code,
  meaning: DETECTIONS[code],
  blind: BLIND[code],
});

/** Reads a recording: what changed, which commands were confirmed, which codes came. */
export function readTimeline(lines: Iterable<Line>): Timeline {
  const out: Timeline = { start: 0, end: 0, reports: 0, changes: [], commands: [], codes: [] };
  let last: JsonObject | undefined;
  let hms = new Set<string>();
  let error = 0;
  for (const line of lines) {
    const t = Date.parse(line.t);
    out.start ||= t;
    out.end = t;
    if (!line.topic.endsWith('/report') || !isObject(line.payload)) continue;
    const print = line.payload.print;
    if (!isObject(print)) continue;
    if (print.command !== 'push_status') {
      const command = commandOf(t, print);
      if (command) out.commands.push(command);
      continue;
    }
    out.reports += 1;
    const next: JsonObject = last === undefined ? print : { ...last, ...print };
    if (last !== undefined) {
      leaves('', last, next, t, out.changes);
      leaves('refill', refillOf(last), refillOf(next), t, out.changes);
    }
    last = next;

    const active = new Set(hmsCodes(next));
    for (const code of active) if (!hms.has(code)) out.codes.push(seen(t, 'hms', code));
    hms = active;
    const now = typeof next.print_error === 'number' ? next.print_error : 0;
    if (now !== error && now !== 0) out.codes.push(seen(t, 'print_error', errorCode(now)));
    error = now;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Test 1: does the report mirror the screen's switches?
// ---------------------------------------------------------------------------------------------------------

/** The bits that differ between two numbers or two hex strings: `["+5", "-23"]` (switched on, switched off). */
export function bitChanges(from: Json | undefined, to: Json | undefined): string[] {
  const [a, b] = [numberOf(from), numberOf(to)];
  if (a === undefined || b === undefined) return [];
  const out: string[] = [];
  for (let bit = 0n, d = a ^ b; d >> bit !== 0n; bit += 1n)
    if ((d >> bit) & 1n) out.push(`${(b >> bit) & 1n ? '+' : '-'}${bit}`);
  return out;
}

/** The fields that may carry a camera setting. `stat` and `aux` carry others (the door), listed to tell them apart. */
const SETTING = /^(xcam\..+|xcam_status|refill\..+|home_flag|cfg|fun|fun2|stat|aux|flag3)$/;
const BITS = /^(xcam\.cfg|home_flag|cfg|fun|fun2|stat|aux|flag3)$/;

export interface SwitchStep {
  t: number;
  what: string[];
}

/** What changed among the settings, everything within 3 s as one step: one step for one press on the screen. */
export function switchSteps(timeline: Timeline): SwitchStep[] {
  const steps: SwitchStep[] = [];
  let last = -Infinity;
  for (const c of timeline.changes) {
    if (!SETTING.test(c.path)) continue;
    const bits = BITS.test(c.path) ? bitChanges(c.from, c.to) : [];
    const text = `${c.path} ${bits.length > 0 ? `bits ${bits.join(' ')}` : `${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`}`;
    if (c.t - last > 3_000) steps.push({ t: c.t, what: [] });
    last = c.t;
    steps.at(-1)?.what.push(text);
  }
  return steps;
}

/** The named switches of `xcam`, and what may be the AMS auto refill, that went off and on again. */
export function switchesThatFollow(timeline: Timeline): { name: string; followed: boolean }[] {
  const seen = new Map<string, Json[]>();
  for (const c of timeline.changes)
    if ((c.path.startsWith('xcam.') && c.path !== 'xcam.cfg') || c.path.startsWith('refill.'))
      seen.set(c.path, [...(seen.get(c.path) ?? [c.from ?? null]), c.to ?? null]);
  return [...seen].map(([name, values]) => ({
    name,
    followed: values.length > 2 && JSON.stringify(values[0]) === JSON.stringify(values.at(-1)),
  }));
}

// ---------------------------------------------------------------------------------------------------------
// Test 2 (and 3): was the spaghetti detected, how fast, and who paused?
// ---------------------------------------------------------------------------------------------------------

const stateChanges = (timeline: Timeline, to: string, from?: string): Change[] =>
  timeline.changes.filter(
    (c) => c.path === 'gcode_state' && c.to === to && (from === undefined || c.from === from),
  );

/** Whether a program in the network asked for it shortly before (a pause from the panel, the app, the slicer). */
const askedFor = (timeline: Timeline, command: string, t: number): boolean =>
  timeline.commands.some((c) => c.command === command && c.t <= t + 1_000 && c.t >= t - 15_000);

export interface Pause {
  t: number;
  /** A program asked for it; otherwise the printer itself or a person at its screen. */
  asked: boolean;
  /** The printer's codes from 15 s before to 30 s after. */
  codes: CodeSeen[];
  resumedAt: number | undefined;
}

export const pauses = (timeline: Timeline): Pause[] =>
  stateChanges(timeline, 'PAUSE').map(({ t }) => ({
    t,
    asked: askedFor(timeline, 'pause', t),
    codes: timeline.codes.filter((c) => c.t >= t - 15_000 && c.t <= t + 30_000),
    resumedAt: stateChanges(timeline, 'RUNNING', 'PAUSE').find((c) => c.t > t)?.t,
  }));

export type Verdict = 'paused' | 'warned' | 'nothing' | 'no_resume';

export interface DetectionResult {
  verdict: Verdict;
  resumedAt: number | undefined;
  detection: CodeSeen | undefined;
  /** From the resume to the first detection, or to the end of the printing when there was none. */
  afterS: number | undefined;
  pausedAt: number | undefined;
}

/** The first detection after a resume; without one, how long the printer printed on after the last resume. */
export function spaghettiResult(timeline: Timeline): DetectionResult {
  const resumes = stateChanges(timeline, 'RUNNING', 'PAUSE').map((c) => c.t);
  const first = resumes[0];
  const none = { detection: undefined, pausedAt: undefined };
  if (first === undefined) return { verdict: 'no_resume', resumedAt: undefined, afterS: undefined, ...none };
  const detection = timeline.codes.find((c) => c.meaning !== undefined && c.t > first);
  const resumedAt = resumes.filter((t) => detection === undefined || t < detection.t).at(-1) ?? first;
  if (detection === undefined) {
    const ended = timeline.changes.find(
      (c) => c.path === 'gcode_state' && c.from === 'RUNNING' && c.t > resumedAt,
    );
    return {
      verdict: 'nothing',
      resumedAt,
      afterS: ((ended?.t ?? timeline.end) - resumedAt) / 1000,
      ...none,
    };
  }
  const pausedAt = pauses(timeline).find(
    (p) => !p.asked && p.t >= detection.t - 15_000 && p.t <= detection.t + 60_000 && p.t > resumedAt,
  )?.t;
  return {
    verdict: pausedAt === undefined ? 'warned' : 'paused',
    resumedAt,
    detection,
    afterS: (detection.t - resumedAt) / 1000,
    pausedAt,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Test 4: what tells a pause at the screen, and how late does the stop's code come?
// ---------------------------------------------------------------------------------------------------------

/**
 * What changed from 3 s before to 12 s after a moment and had been still for the minute before: temperatures, fans and
 * the signal, which change all the time, are left out that way.
 */
export function changesAround(timeline: Timeline, t: number): Change[] {
  const restless = new Set(
    timeline.changes.filter((c) => c.t < t - 3_000 && c.t >= t - 63_000).map((c) => c.path),
  );
  return timeline.changes.filter((c) => c.t >= t - 3_000 && c.t <= t + 12_000 && !restless.has(c.path));
}

export const STOP_CODE = '0300-400C';

export interface Stop {
  t: number;
  asked: boolean;
  /** Seconds from `FAILED` to the code of a stop; undefined when it did not come. */
  codeAfterS: number | undefined;
}

export const stops = (timeline: Timeline): Stop[] =>
  stateChanges(timeline, 'FAILED').map(({ t }) => {
    const code = timeline.codes.find((c) => c.code === STOP_CODE && c.t >= t - 5_000);
    return { t, asked: askedFor(timeline, 'stop', t), codeAfterS: code && (code.t - t) / 1000 };
  });
