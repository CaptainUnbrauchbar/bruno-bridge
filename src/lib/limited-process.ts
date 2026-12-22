// Work over a stranger's file in a process of its own, because nothing a file does there may hold up the bridge or take
// it along: the queue, the panel and the channel go on meanwhile, it has a memory and a time limit, and a cancel kills
// it whatever it is at. (A worker thread would not do: when one runs out of memory, Node ends the whole process in many
// cases.) One message in, one answer, and it ends.

import { fork } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';

export type ProcessLimits = { heapMb: number; timeMs: number };

export type ProcessEnd<Answer> =
  | { answer: Answer }
  /** Killed for its time. */
  | { ended: 'time' }
  /** V8 ends itself when the heap is full, and the kernel ends it for the memory of the bridge's unit. */
  | { ended: 'memory' }
  /** Told to stop from outside, as when the server shuts down. */
  | { ended: 'stopped' }
  | { ended: 'crashed'; code: number | null; signal: NodeJS.Signals | null };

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

/** What an end without an answer means. */
export function silentEnd(
  code: number | null,
  signal: NodeJS.Signals | null,
): Exclude<ProcessEnd<never>, { answer: never }> {
  if (signal === 'SIGTERM' || signal === 'SIGINT') return { ended: 'stopped' };
  // Windows says an abort as 134.
  if (signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134) return { ended: 'memory' };
  return { ended: 'crashed', code, signal };
}

/**
 * Runs `<folder of from>/<name>` (the `.ts` source in development, the compiled `.js` from `dist/`; it calls
 * `answerOnce`) with `input`. Rejects when it cannot be started and, with the signal's reason, after a cancel; the
 * process has ended in every case.
 */
export function runLimited<Input extends object, Answer>(
  from: string,
  name: string,
  input: Input,
  { signal, limits }: { signal?: AbortSignal; limits: ProcessLimits },
): Promise<ProcessEnd<Answer>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const entry = fileURLToPath(new URL(`./${name}${from.endsWith('.ts') ? '.ts' : '.js'}`, from));
    const child = fork(entry, [], {
      execArgv: ['--disable-warning=ExperimentalWarning', `--max-old-space-size=${limits.heapMb}`],
      // None of the bridge's environment: it holds its tokens. Windows starts no program without its folder.
      env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    });
    if (child.pid !== undefined) yieldToOthers(child.pid);
    let answer: { answer: Answer } | null = null;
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

    child.on('message', (message) => (answer = { answer: message as Answer }));
    // It could not be started, or not be told.
    child.on('error', (error) => {
      if (child.pid === undefined) done(() => reject(error));
    });
    child.on('exit', (code, killed) =>
      done(() => {
        if (end === 'cancel') return reject(signal?.reason as Error);
        resolve(end === 'time' ? { ended: 'time' } : (answer ?? silentEnd(code, killed)));
      }),
    );
    child.send(input, () => {});
  });
}

/** The process's side: `work` answers the one message. It never rejects. */
export function answerOnce<Input, Answer>(work: (input: Input) => Promise<Answer>): void {
  // The bridge is gone: nobody waits for the answer.
  process.on('disconnect', () => process.exit(1));
  process.once('message', (input) => {
    void work(input as Input).then((answer) => process.send?.(answer, () => process.exit(0)));
  });
}
