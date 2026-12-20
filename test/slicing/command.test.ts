// The command that slices, with a small Node script in place of `systemctl`: what the bridge makes of its end.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCommandSlicer } from '../../src/adapters/slicer/command.ts';
import { capturingLogger } from '../helpers.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** Plays the unit: what it does is its first word, the id its last. */
const SCRIPT = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [workDir, mode, id] = process.argv.slice(2);
const out = join(workDir, id, 'out');
const leave = (code) => { mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'exit_code'), String(code) + '\\n'); };
if (mode === 'ok') { leave(0); }
else if (mode === 'orca') { leave(251); process.exit(1); }
else if (mode === 'silent-ok') { }
else if (mode === 'denied') { console.error('Failed to start unit: Access denied'); process.exit(4); }
else if (mode === 'garbage') { mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'exit_code'), 'oops'); process.exit(1); }
else if (mode === 'hang') { setTimeout(() => {}, 60000); }
else if (mode === 'stop') { writeFileSync(join(workDir, 'stopped-' + id), ''); }
`;

let dir: string;
let script: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bruno-slicer-command-'));
  script = join(dir, 'unit.mjs');
  writeFileSync(script, SCRIPT);
  mkdirSync(join(dir, ID), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function slicer(mode: string, timeoutMs = 20_000) {
  const { log, lines } = capturingLogger();
  const runner = createCommandSlicer({
    command: [process.execPath, script, dir, mode, '{id}'],
    stopCommand: [process.execPath, script, dir, 'stop', '{id}'],
    workDir: dir,
    timeoutMs,
    log,
  });
  return { runner, lines };
}
const run = (mode: string, signal = new AbortController().signal, timeoutMs?: number) =>
  slicer(mode, timeoutMs).runner.run(ID, { signal });
const stopped = () => existsSync(join(dir, `stopped-${ID}`));

describe('the command that slices', () => {
  it('ends with the exit code the unit left in out/exit_code', async () => {
    expect(await run('ok')).toEqual({ kind: 'exited', code: 0 });
    // systemctl only says that the unit failed; the code is OrcaSlicer's.
    expect(await run('orca')).toEqual({ kind: 'exited', code: 251 });
    expect(stopped()).toBe(false);
  });

  it('takes a command that succeeds without a code for a run that ended well', async () => {
    expect(await run('silent-ok')).toEqual({ kind: 'exited', code: 0 });
  });

  it('could not run the slicer when the command fails and leaves no code, and says why in the log', async () => {
    const { runner, lines } = slicer('denied');

    expect(await runner.run(ID, { signal: new AbortController().signal })).toEqual({
      kind: 'not_run',
      detail: 'Failed to start unit: Access denied',
    });
    expect(lines.find((line) => line.msg === 'The slicer could not be run')).toMatchObject({
      level: 'warn',
      slicing: ID,
      command_exit: 4,
    });
  });

  it('does not take what is no exit code for one', async () => {
    expect((await run('garbage')).kind).toBe('not_run');
  });

  it('could not run a command that does not exist', async () => {
    const { log } = capturingLogger();
    const runner = createCommandSlicer({
      command: [join(dir, 'no-such-program'), '{id}'],
      stopCommand: [process.execPath, script, dir, 'stop', '{id}'],
      workDir: dir,
      timeoutMs: 5000,
      log,
    });

    expect((await runner.run(ID, { signal: new AbortController().signal })).kind).toBe('not_run');
  });

  it('stops the unit as well when its own time limit runs out', async () => {
    expect(await run('hang', undefined, 300)).toEqual({ kind: 'timeout' });
    expect(stopped()).toBe(true);
  });

  it('stops the unit as well when it is aborted, also when that came before it began', async () => {
    const abort = new AbortController();
    const running = run('hang', abort.signal);
    setTimeout(() => abort.abort(), 200);

    expect(await running).toEqual({ kind: 'aborted' });
    expect(stopped()).toBe(true);
    expect(await run('hang', AbortSignal.abort())).toEqual({ kind: 'aborted' });
  });

  it('stops what may still run for an id, and never fails doing so', async () => {
    await slicer('ok').runner.stop(ID);
    expect(stopped()).toBe(true);

    const { log } = capturingLogger();
    const broken = createCommandSlicer({
      command: [process.execPath, script, dir, 'ok', '{id}'],
      stopCommand: [join(dir, 'no-such-program'), '{id}'],
      workDir: dir,
      timeoutMs: 5000,
      log,
    });
    await expect(broken.stop(ID)).resolves.toBeUndefined();
  });
});
