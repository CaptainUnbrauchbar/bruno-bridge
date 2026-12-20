// The slicer on the server (AP-60), as the bridge reaches it: a command that slices one work folder, and one that
// stops it. On the home server these are `systemctl start --wait bruno-slicer@<id>.service` and `systemctl stop …`:
// a template unit of the role `orcaslicer` runs OrcaSlicer's command line confined – its own user, no network, writing
// only to the folder, limits on memory, CPU and time – and a polkit rule lets the bridge's user start and stop
// exactly that unit. The bridge never runs OrcaSlicer itself, and no shell reads the command.
//
// `systemctl` only says whether the unit succeeded, so the unit writes its real exit code into `<id>/out/exit_code`:
// OrcaSlicer's own, 124 for the unit's time limit, 125 for a `job.json` it refuses, 126 when another slicing holds
// its lock. A command that fails and leaves no such file could not run the slicer at all.
//
// Stopping: ending the `systemctl` that waits does not end the unit, so every stop – a cancel, the bridge's own time
// limit, the bridge going down, a folder left from before a restart – runs the stop command as well. That holds
// when somebody else ends the waiting command, too: systemd stops the bridge's unit with a signal to every process
// in it, so at a restart of the bridge the `systemctl` that waits dies with it, often before the bridge's own
// shutdown comes to the slicing. A command ended by a signal that left no exit code is therefore taken for exactly
// that: the unit is stopped, and the run is `interrupted`, never "the slicer could not be run".

import { spawn as nodeSpawn } from 'node:child_process';
import type { Logger } from '../../lib/log.ts';
import type { SlicerExit } from '../../services/slicing/outcome.ts';
import { readExitCode, workFolder } from '../../services/slicing/workdir.ts';

/** What the slicing service needs of the slicer. The server's command and, without OrcaSlicer, the mock. */
export interface SlicerRunner {
  /**
   * Slices the work folder of `id` (`in/` is written, there is no `out/`) and resolves when it has ended, however:
   * never rejects. Aborting `signal` stops it (`aborted`).
   */
  run(id: string, options: { signal: AbortSignal }): Promise<SlicerExit>;
  /** Stops what may still run for `id`, as after a restart of the bridge. Resolves either way; never rejects. */
  stop(id: string): Promise<void>;
}

export type CommandSlicerOptions = {
  /** The words of the command, `{id}` in place of the slicing's id. */
  command: readonly string[];
  stopCommand: readonly string[];
  workDir: string;
  /** The bridge's own time limit for one run. */
  timeoutMs: number;
  log: Logger;
  /** How long the stop command may take. Default 15 s. */
  stopTimeoutMs?: number;
  spawn?: typeof nodeSpawn;
};

/** At most this much of what a command printed is kept, its end: enough for the reason in the log. */
const MAX_OUTPUT = 2000;

const withId = (words: readonly string[], id: string) => words.map((word) => word.replaceAll('{id}', id));

/** The exit code the server's wrapper leaves when the unit is stopped. */
const STOPPED_EXIT_CODE = 143;

export function createCommandSlicer(options: CommandSlicerOptions): SlicerRunner {
  const {
    command,
    stopCommand,
    workDir,
    timeoutMs,
    log,
    stopTimeoutMs = 15_000,
    spawn = nodeSpawn,
  } = options;

  /**
   * Runs a command to its end; resolves with its exit code (`null`: it could not be started or was killed) and,
   * when a signal ended it, the signal's name. `cut` says that the bridge itself ended it, and why.
   */
  function execute(
    words: string[],
    limitMs: number,
    signal?: AbortSignal,
  ): Promise<{
    code: number | null;
    killedBy: string | null;
    output: string;
    cut: 'timeout' | 'aborted' | null;
  }> {
    return new Promise((resolve) => {
      const [file, ...args] = words;
      let output = '';
      let cut: 'timeout' | 'aborted' | null = null;
      let done = false;
      const finish = (code: number | null, killedBy: string | null = null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ code, killedBy, output: output.trim(), cut });
      };
      const child = spawn(file ?? '', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const collect = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT);
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.on('error', (error) => {
        output = error.message;
        finish(null);
      });
      child.on('close', (code, killedBy) => finish(code, killedBy));
      const end = (why: 'timeout' | 'aborted') => {
        cut ??= why;
        child.kill();
      };
      const timer = setTimeout(() => end('timeout'), limitMs);
      const onAbort = () => end('aborted');
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function stop(id: string): Promise<void> {
    const { code, output } = await execute(withId(stopCommand, id), stopTimeoutMs);
    // A unit that is not running any more is the usual case; only a stop that could not be asked is worth a line.
    if (code !== 0) log.debug('The stop command of the slicer did not succeed', { slicing: id, output });
  }

  return {
    stop,

    async run(id, { signal }) {
      const folder = workFolder(workDir, id);
      const { code, killedBy, output, cut } = await execute(withId(command, id), timeoutMs, signal);
      if (cut !== null) {
        // The command that waited is gone; the unit behind it has to be stopped as well.
        await stop(id);
        return { kind: cut };
      }
      const exitCode = await readExitCode(folder);
      if (exitCode !== null) return { kind: 'exited', code: exitCode };
      if (killedBy !== null) {
        // Somebody else ended the command that waited – the bridge is being stopped, most likely – and the unit
        // behind it runs on. It is stopped like after a cancel; only a unit that had just ended by itself keeps
        // its own end.
        log.warn('The command that waits for the slicer was ended from outside; stopping the slicer', {
          slicing: id,
          signal: killedBy,
        });
        await stop(id);
        const after = await readExitCode(folder);
        if (after !== null && after !== STOPPED_EXIT_CODE) return { kind: 'exited', code: after };
        return { kind: 'interrupted' };
      }
      // The command said it worked and the unit left no code: it ended well.
      if (code === 0) return { kind: 'exited', code: 0 };
      log.warn('The slicer could not be run', { slicing: id, command_exit: code, output });
      return { kind: 'not_run', detail: output === '' ? null : output };
    },
  };
}
