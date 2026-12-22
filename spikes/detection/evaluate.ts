// Answers the questions of docs/DETECTION_TESTS.md from a recorded run.
//
//   node detection/evaluate.ts <run folder | recording.ndjson[.gz]> [--test 1|2|4]     (from spikes/)
//
// Without --test it prints everything. The times are UTC, as in the recording and in the names of the stills. It names
// no serial number and no address, so its output may go into docs/HARDWARE.md after a look.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { CliError, run } from '../lib/cli.ts';
import type { CodeSeen, Line, Timeline } from './evaluate-lib.ts';
import {
  changesAround,
  pauses,
  readTimeline,
  spaghettiResult,
  stops,
  switchesThatFollow,
  switchSteps,
} from './evaluate-lib.ts';
import { stillName, stillTime } from './stills.ts';

/** What the overview shows; the AMS fields are for the runs with a spool that runs out. */
const OVERVIEW =
  /^(gcode_state|stg_cur|mc_print_stage|ams_status|ams\.tray_(now|tar|exist_bits)|refill\..+)$/;

const clock = (t: number): string => new Date(t).toISOString().slice(11, 19);
const say = (text = ''): void => console.log(text);

function recordingsOf(path: string): string[] {
  if (!existsSync(path)) throw new CliError(`${path} does not exist`);
  if (!statSync(path).isDirectory()) return [path];
  const files = readdirSync(path).filter((name) => /\.ndjson(\.gz)?$/.test(name));
  if (files.length === 0) throw new CliError(`${path} holds no recording (*.ndjson)`);
  return files.sort().map((name) => join(path, name));
}

function linesOf(file: string): Line[] {
  const raw = readFileSync(file);
  const text = (file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8');
  return text.split('\n').flatMap((line) => {
    try {
      return line.trim() === '' ? [] : [JSON.parse(line) as Line];
    } catch {
      return []; // the last line of a recording that was cut off
    }
  });
}

function stillsOf(path: string): number[] {
  const dir = join(path, 'stills');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => stillTime(name)?.getTime() ?? [])
    .sort((a, b) => a - b);
}

const note = (c: CodeSeen): string =>
  (c.meaning ?? c.blind) === undefined ? '' : ` – ${c.meaning ?? c.blind}`;

/** The still nearest to a moment, by name. */
const stillAt = (stills: number[], t: number): string => {
  const best = stills.reduce<number | undefined>(
    (a, b) => (a === undefined || Math.abs(b - t) < Math.abs(a - t) ? b : a),
    undefined,
  );
  return best === undefined ? '' : `   [${stillName(new Date(best))}]`;
};

function overview(timeline: Timeline, stills: number[]): void {
  say(
    `${new Date(timeline.start).toISOString()} to ${clock(timeline.end)}: ${timeline.reports} reports, ${stills.length} stills`,
  );
  const gaps = stills.flatMap((t, i) => {
    const before = stills[i - 1];
    return before !== undefined && t - before > 10_000 ? [`${clock(before)}–${clock(t)}`] : [];
  });
  if (gaps.length > 0) say(`  no stills for over 10 s: ${gaps.join(', ')}`);
  say();
  const shown = timeline.changes.filter((c) => OVERVIEW.test(c.path));
  const rows = [
    ...shown.map((c) => ({ t: c.t, text: `${c.path} ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}` })),
    ...timeline.codes.map((c) => ({ t: c.t, text: `${c.where} ${c.code}${note(c)}` })),
    ...timeline.commands.map((c) => ({ t: c.t, text: `${c.command} by ${c.by}: ${c.text}` })),
  ].sort((a, b) => a.t - b.t);
  say('What happened');
  for (const row of rows) say(`  ${clock(row.t)}  ${row.text}`);
  if (rows.length === 0) say('  nothing');
  say();
}

function test1(timeline: Timeline): void {
  say('Test 1: does the report mirror the screen?');
  const steps = switchSteps(timeline);
  for (const step of steps) say(`  ${clock(step.t)}  ${step.what.join('; ')}`);
  const switches = switchesThatFollow(timeline);
  for (const s of switches) say(`  ${s.name}: ${s.followed ? 'changed and came back' : 'changed, not back'}`);
  const camera = switches.some((s) => s.name.startsWith('xcam.'));
  const refill = switches.some((s) => /^refill\..*bit/.test(s.name));
  say(
    `  => camera checks: ${camera ? 'the report follows the switches named above' : 'no named switch changed'}`,
  );
  say(
    `  => AMS auto refill: ${refill ? 'the flags named above follow' : 'neither of the two flags changed'}`,
  );
  say();
}

function test2(timeline: Timeline, stills: number[]): void {
  say('Test 2: spaghetti after a resume');
  const r = spaghettiResult(timeline);
  if (r.resumedAt !== undefined) say(`  resumed at ${clock(r.resumedAt)}${stillAt(stills, r.resumedAt)}`);
  if (r.detection)
    say(
      `  ${clock(r.detection.t)}  ${r.detection.where} ${r.detection.code} (${r.detection.meaning}), ${r.afterS?.toFixed(0)} s after the resume${stillAt(stills, r.detection.t)}`,
    );
  if (r.pausedAt !== undefined) say(`  ${clock(r.pausedAt)}  the printer paused by itself`);
  const xcam = timeline.changes.filter((c) => c.path.startsWith('xcam.'));
  say(`  camera settings during the run: ${xcam.length === 0 ? 'unchanged' : 'CHANGED, see test 1'}`);
  const blind = timeline.codes.find((c) => c.blind !== undefined);
  if (blind) say(`  ${clock(blind.t)}  the printer cannot watch: ${blind.code}, ${blind.blind}`);
  const verdicts: Record<typeof r.verdict, string> = {
    paused: 'detected, and the printer paused by itself',
    warned: 'detected, but the printer did not pause by itself',
    nothing: `nothing detected in ${r.afterS?.toFixed(0)} s of printing after the resume`,
    no_resume: 'no print was resumed in this recording: it answers nothing about test 2',
  };
  say(`  => ${verdicts[r.verdict]}`);
  say();
}

function test4(timeline: Timeline): void {
  say('Test 4: a pause and a stop at the screen');
  for (const p of pauses(timeline)) {
    const codes = p.codes.map((c) => c.code).join(', ');
    say(
      `  ${clock(p.t)}  PAUSE, ${p.asked ? 'asked for by a program in the network' : 'by nobody in the network: the screen or the printer itself'}${codes ? `; codes ${codes}` : ''}`,
    );
    if (p.asked) continue;
    for (const c of changesAround(timeline, p.t))
      say(`      ${clock(c.t)} ${c.path} ${short(c.from)} → ${short(c.to)}`);
  }
  for (const s of stops(timeline))
    say(
      `  ${clock(s.t)}  FAILED, ${s.asked ? 'stopped by a program in the network' : 'no stop from the network'}; the stop's code ${s.codeAfterS === undefined ? 'did not come' : `came ${s.codeAfterS.toFixed(0)} s later`}`,
    );
  say();
}

const short = (value: unknown): string => {
  const text = JSON.stringify(value) ?? 'absent';
  return text.length > 70 ? `${text.slice(0, 67)}…` : text;
};

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { test: { type: 'string' } },
  });
  const path = positionals[0];
  if (path === undefined) throw new CliError('which run? evaluate.ts <run folder or recording>');
  if (values.test !== undefined && !/^[124]$/.test(values.test)) throw new CliError('--test is 1, 2 or 4');
  const stills = stillsOf(path);
  const lines = recordingsOf(path).flatMap(linesOf);
  const timeline = readTimeline(lines);
  if (timeline.reports === 0) throw new CliError(`${path} holds no report of the printer`);
  overview(timeline, stills);
  const wanted = (n: string): boolean => values.test === undefined || values.test === n;
  if (wanted('1')) test1(timeline);
  if (wanted('2')) test2(timeline, stills);
  if (wanted('4')) test4(timeline);
}

run(main);
