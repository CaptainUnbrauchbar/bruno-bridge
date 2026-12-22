// The bridge's side of the process that reads a stranger's project and writes its clean copy (`main.ts`). A process of
// its own, because nothing a file does there may hold up the bridge or take it along: the queue, the panel and the
// channel go on while it reads, it has a memory and a time limit, and a cancel kills it whatever it is at. (A worker
// thread would not do: when one runs out of memory, Node ends the whole process in many cases.) One at a time: only one
// slicing runs (`service.ts`), and it waits for the end of the process also after a cancel.

import { fork } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CleanCopy, ColourMap } from './copy.ts';
import type { Turn } from './matrix.ts';
import { ProjectError, ReadingStopped, tooLarge, type ProjectErrorCode } from './error.ts';

export const PROCESS_LIMITS = {
  /**
   * V8's heap for objects. What reading takes beside it (buffers, the program itself) is below 150 MB, so that all of
   * it stays under half of the 768 MB the bridge's unit has for its processes together (role `bridge`).
   */
  heapMb: 192,
  /** The largest file the limits allow takes a quarter of it on the home server. */
  timeMs: 180_000,
} as const;

/** The colours of the project a filament is for; `null`: all of them. */
export type FilamentColours = readonly number[] | null;

/**
 * The filaments a plate needs of those chosen, each with the colours of it that the plate uses: the first is filament 1
 * of the slicing. One whose colours the plate does not use is none of the print's.
 */
export function filamentsOfPlate(
  chosen: readonly FilamentColours[],
  used: readonly number[],
): { index: number; colours: number[] }[] {
  return chosen
    .map((colours, index) => ({
      index,
      colours: colours ? colours.filter((c) => used.includes(c)) : [...used],
    }))
    .filter((entry) => entry.colours.length > 0);
}

export const colourMapOf = (chosen: readonly FilamentColours[], used: readonly number[]): ColourMap =>
  new Map(
    filamentsOfPlate(chosen, used).flatMap(({ colours }, at) => colours.map((c) => [c, at + 1] as const)),
  );

export type CopyInput = {
  from: string;
  to: string;
  plate: number | null;
  /** Per filament chosen, in their order. */
  filaments: FilamentColours[];
  orient: boolean;
  turn: Turn;
};

/** The clean copy without what was read: only this crosses over. */
export type CopyResult = Omit<CleanCopy, 'plate'> & { plate: number; colours: number[] };

export type CopyAnswer =
  | { copy: CopyResult }
  | { refused: { code: ProjectErrorCode; detail: string | null } }
  /** Something else went wrong: the disk (`disk`), or a fault of the reader's own over this file. */
  | { broken: { disk: boolean; message: string } };

/** The `.ts` source in development, the compiled `.js` from `dist/`. */
const entry = () =>
  fileURLToPath(new URL(`./main${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url));

/**
 * Behind everything else on the server, and the first to go when the bridge's unit runs out of memory. Set from here at
 * once, before the process has loaded anything: it may run out right then, and its later threads inherit it.
 */
function yieldToOthers(pid: number) {
  if (process.platform !== 'linux') return;
  for (const set of [() => setPriority(pid, 10), () => writeFileSync(`/proc/${pid}/oom_score_adj`, '1000')]) {
    try {
      set();
    } catch {
      // Then it runs like the rest.
    }
  }
}

/** Why that process ended without a word. */
export function silentEnd(code: number | null, killed: NodeJS.Signals | null): Error {
  if (killed === 'SIGTERM' || killed === 'SIGINT') return new ReadingStopped();
  // V8 aborts when the heap is full (Windows says that as 134), and the kernel kills it for the memory of the unit.
  if (killed === 'SIGABRT' || killed === 'SIGKILL' || code === 134)
    return tooLarge('reading the project took too much memory');
  return new ProjectError('project_invalid', 'the project cannot be read', { code, signal: killed });
}

/**
 * `writeCleanCopy` in that process. Rejects with a `ProjectError`, with `ReadingStopped`, with an `Error` for a fault
 * of the disk, or with the signal's reason; the process has ended in every case.
 */
export function copyInProcess(
  input: CopyInput,
  {
    signal,
    limits = PROCESS_LIMITS,
  }: { signal?: AbortSignal; limits?: { heapMb: number; timeMs: number } } = {},
): Promise<CopyResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const child = fork(entry(), [], {
      execArgv: ['--disable-warning=ExperimentalWarning', `--max-old-space-size=${limits.heapMb}`],
      // None of the bridge's environment: it holds its tokens. Windows starts no program without its folder.
      env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    });
    if (child.pid !== undefined) yieldToOthers(child.pid);
    let answer: CopyAnswer | null = null;
    let end: 'time' | 'cancel' | null = null;
    const kill = (why: 'time' | 'cancel') => {
      end ??= why;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => kill('time'), limits.timeMs);
    const cancel = () => kill('cancel');
    signal?.addEventListener('abort', cancel, { once: true });
    const done = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      settle();
    };

    child.on('message', (message) => (answer = message as CopyAnswer));
    // It could not be started, or not be told.
    child.on('error', (error) => {
      if (child.pid === undefined) done(() => reject(error));
    });
    child.on('exit', (code, killed) =>
      done(() => {
        if (end === 'cancel') return reject(signal?.reason as Error);
        if (end === 'time') return reject(tooLarge('reading the project took too long'));
        if (answer && 'copy' in answer) return resolve(answer.copy);
        if (answer && 'refused' in answer)
          return reject(new ProjectError(answer.refused.code, answer.refused.detail));
        if (answer?.broken.disk) return reject(new Error(answer.broken.message));
        if (answer)
          return reject(new ProjectError('project_invalid', 'the project cannot be read', answer.broken));
        reject(silentEnd(code, killed));
      }),
    );
    child.send(input, () => {});
  });
}
