// One run of a detection test (docs/DETECTION_TESTS.md): the printer's reports and a camera still every 2 s, in one
// folder outside the repository. It only listens: nothing is published to the printer, and the camera is read from
// go2rtc's loopback re-stream like by any other viewer.
//
//   node detection/session.ts <label> [--no-stills] [--every <s>] [--max-minutes <min>] [--out <dir>]
//        [--stream <rtsp url>]
//
// <label> names the folder: test1, or anything else to be recorded, e.g. runout. --no-stills records the reports
// alone. Stop with Ctrl+C; it stops by itself after --max-minutes (default 120).
//
//   ~/detection-tests/2026-12-22T14-54-41Z-test1/
//     2026-12-22T14-54-41-500Z-test1.ndjson   every report, and the requests the printer lets us see (record.ts)
//     stills/2026-12-22T14-54-43.120Z.jpg     named by the time the still arrived (UTC, the recording's clock)
//     session.json                            start, end, number of stills, what went wrong
//
// The folder holds the serial number, network data and pictures of the room: it stays on the server.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CliError, describeError, numberFlag, run } from '../lib/cli.ts';
import { safeLabel } from '../printer/recording.ts';
import { ffmpegArgs, JpegSplitter, stillName } from './stills.ts';

const RECORDER = fileURLToPath(new URL('../printer/record.ts', import.meta.url));
const AGAIN_MS = 5_000; // before a camera that stopped is read again
const KILL_MS = 8_000; // a child that does not end by itself by then is killed
const EARLY_MS = 20_000; // a recorder that ends sooner never connected: the run is worth nothing
const NEWS_MS = 30_000;

export interface Command {
  file: string;
  args: string[];
}

export interface SessionOptions {
  label: string;
  outDir: string;
  /** What writes the stills to its output; without it only the reports are recorded. */
  camera?: Command;
  recorder: (runDir: string) => Command;
  maxMs: number;
  againMs?: number;
  log?: (line: string) => void;
}

export interface SessionResult {
  dir: string;
  stills: number;
  /** What went wrong on the way, for session.json and the end's summary. */
  problems: string[];
  ok: boolean;
}

/** The git repository a folder lies in; undefined if none. */
export function repositoryOf(dir: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at;
    if (dirname(at) === at) return undefined;
  }
}

/** Starts the recorder and the camera; `stop()` ends both, `done` resolves once everything is written. */
export function startSession(options: SessionOptions): { stop: () => void; done: Promise<SessionResult> } {
  const log = options.log ?? ((line: string) => console.log(line));
  const inside = repositoryOf(options.outDir);
  if (inside !== undefined)
    throw new CliError(`${options.outDir} lies in the repository ${inside}; choose another --out`);

  const started = new Date();
  const label = safeLabel(options.label);
  const dir = join(options.outDir, `${started.toISOString().slice(0, 19).replace(/:/g, '-')}Z-${label}`);
  const stillsDir = join(dir, 'stills');
  mkdirSync(stillsDir, { recursive: true, mode: 0o700 });

  const problems: string[] = [];
  let stills = 0;
  let over = false;
  let ok = true;
  const problem = (text: string): void => {
    problems.push(`${new Date().toISOString()} ${text}`);
    log(`! ${text}`);
  };
  const summary = (ended: Date | null): void =>
    writeFileSync(
      join(dir, 'session.json'),
      `${JSON.stringify({ label: options.label, started, ended, stills, problems }, null, 2)}\n`,
      { mode: 0o600 },
    );
  summary(null);

  const children = new Map<ChildProcess, Promise<void>>();
  // Its own process group: Ctrl+C reaches only this process, which then ends each child once, in order.
  const start = (command: Command, onEnd: (code: number | null, ranMs: number) => void): ChildProcess => {
    const begun = Date.now();
    const child = spawn(command.file, command.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    children.set(
      child,
      new Promise((ended) => {
        let told = false;
        const end = (code: number | null): void => {
          if (told) return;
          told = true;
          children.delete(child);
          ended();
          onEnd(code, Date.now() - begun);
        };
        child.on('error', (err) => {
          problem(`${command.file}: ${describeError(err)}`);
          end(null);
        });
        child.on('close', end);
      }),
    );
    return child;
  };

  let again: NodeJS.Timeout | undefined;
  const camera = (command: Command): void => {
    const splitter = new JpegSplitter();
    let errors = '';
    const child = start(command, (code) => {
      if (over) return;
      problem(`the camera stopped (exit ${code ?? 'none'}) ${errors.trim().split('\n')[0] ?? ''}`.trim());
      again = setTimeout(() => camera(command), options.againMs ?? AGAIN_MS);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const jpeg of splitter.push(chunk)) {
        try {
          writeFileSync(join(stillsDir, stillName(new Date())), jpeg, { mode: 0o600 });
          stills += 1;
          if (stills === 1) log('the camera delivers: first still saved');
        } catch (err) {
          problem(`a still was not saved: ${describeError(err)}`);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => (errors = (errors + chunk.toString()).slice(-2_000)));
  };

  let finish: (result: SessionResult) => void;
  const done = new Promise<SessionResult>((resolveDone) => (finish = resolveDone));
  const stop = (): void => {
    if (over) return;
    over = true;
    clearTimeout(again);
    clearTimeout(limit);
    clearInterval(news);
    for (const child of children.keys()) child.kill('SIGINT');
    const force = setTimeout(() => {
      for (const child of children.keys()) child.kill('SIGKILL');
    }, KILL_MS);
    void Promise.all(children.values()).then(() => {
      clearTimeout(force);
      summary(new Date());
      finish({ dir, stills, problems, ok });
    });
  };

  const news = setInterval(() => log(`… running, ${stills} stills`), NEWS_MS);
  const limit = setTimeout(() => {
    log('the time limit is reached');
    stop();
  }, options.maxMs);

  const recorder = start(options.recorder(dir), (code, ranMs) => {
    if (over) return;
    ok = false;
    problem(
      ranMs < EARLY_MS
        ? `the recorder did not start (exit ${code ?? 'none'}): nothing is recorded, the run ends`
        : `THE RECORDER STOPPED (exit ${code ?? 'none'}): the run ends, start it again`,
    );
    stop();
  });
  for (const stream of [recorder.stdout, recorder.stderr])
    stream?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) if (line.trim() !== '') log(`  ${line.trimEnd()}`);
    });
  if (options.camera) camera(options.camera);
  log(`run "${options.label}" in ${dir} - stop with Ctrl+C`);
  return { stop, done };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'no-stills': { type: 'boolean' },
      out: { type: 'string' },
      every: { type: 'string' },
      'max-minutes': { type: 'string' },
      stream: { type: 'string' },
    },
  });
  const label = positionals[0];
  if (label === undefined || safeLabel(label) === '')
    throw new CliError('a label is missing, e.g. detection/session.ts test1');
  const stills = values['no-stills'] !== true;
  process.umask(0o077);
  const stream = values.stream ?? 'rtsp://127.0.0.1:8554/printer';
  const { stop, done } = startSession({
    label,
    outDir: values.out ?? join(homedir(), 'detection-tests'),
    ...(stills && {
      camera: { file: 'ffmpeg', args: ffmpegArgs(stream, numberFlag('every', values.every, 2)) },
    }),
    recorder: (dir) => ({
      file: process.execPath,
      args: [RECORDER, '--label', label, '--with-requests', '--listen-only', '--out-dir', dir],
    }),
    maxMs: numberFlag('max-minutes', values['max-minutes'], 120) * 60_000,
  });
  // A lost terminal ends the run too, with everything written; nobody is left to stop it otherwise.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop);
  process.stdout.on('error', stop);
  const result = await done;
  console.log(`\nsaved ${result.stills} stills and the recording in ${result.dir}`);
  if (!result.ok || (stills && result.stills === 0)) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) run(main);
