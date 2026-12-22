// The process that reads a stranger's project: whatever a file does there, the bridge goes on.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentEnd } from '../../../src/lib/limited-process.ts';
import { zipArchive } from '../../../src/adapters/slicer/zip.ts';
import { writeCleanCopy } from '../../../src/services/slicing/project/copy.ts';
import {
  colourMapOf,
  copyInProcess,
  filamentsOfPlate,
  PROCESS_LIMITS,
  silentError,
  type CopyInput,
} from '../../../src/services/slicing/project/process.ts';
import { exampleProject } from '../../../src/shared/example-projects.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'bruno-process-'))));
// Fails on Windows while a process still has one of the files open.
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const input = (data: Uint8Array, more: Partial<CopyInput> = {}): CopyInput => {
  writeFileSync(join(dir, 'from.3mf'), data);
  return {
    from: join(dir, 'from.3mf'),
    to: join(dir, 'to.3mf'),
    plate: null,
    filaments: [null],
    orient: false,
    turn: { x: 0, y: 0, z: 0 },
    ...more,
  };
};

/** A project that takes long: hundreds of megabytes of comments. */
function slowProject(): Buffer {
  const comment = `<!--${' '.repeat(4_000_000)}-->`;
  return zipArchive([
    {
      name: '_rels/.rels',
      data:
        '<Relationships><Relationship Target="/m.model" ' +
        'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>',
    },
    { name: 'm.model', data: `<model>${comment.repeat(80)}<build/></model>` },
  ]);
}

describe('the process that reads a project', { timeout: 60_000 }, () => {
  it('writes the same copy as the reader itself, and says what the slicing needs', async () => {
    const painted = input(exampleProject('painted.3mf'), { filaments: [[1, 9], [7], [2, 3], [4]] });
    const { plate, ...direct } = await writeCleanCopy({
      ...painted,
      to: join(dir, 'direct.3mf'),
      colours: (used) => colourMapOf(painted.filaments, used),
    });

    const copy = await copyInProcess(painted);

    expect(copy).toEqual({ ...direct, plate: plate.number, colours: [1, 2, 3, 4] });
    expect(copy.used).toEqual([1, 2, 3]);
    expect(filamentsOfPlate(painted.filaments, copy.colours)).toEqual([
      { index: 0, colours: [1] },
      { index: 2, colours: [2, 3] },
      { index: 3, colours: [4] },
    ]);
    expect(readFileSync(painted.to).equals(readFileSync(join(dir, 'direct.3mf')))).toBe(true);
  });

  it('hands on why a project is refused, and a fault of the disk as none of the project’s', async () => {
    await expect(copyInProcess(input(exampleProject('sliced.3mf')))).rejects.toMatchObject({
      name: 'ProjectError',
      code: 'project_sliced',
    });
    const nowhere = input(exampleProject('cut-out.3mf'), { to: join(dir, 'gone', 'to.3mf') });
    await expect(copyInProcess(nowhere)).rejects.toMatchObject({ name: 'Error' });
  });

  it('ends for a project that takes too long or too much memory: too large', async () => {
    const slow = input(slowProject());
    // Less than a process needs to start, however fast the machine.
    await expect(copyInProcess(slow, { limits: { ...PROCESS_LIMITS, timeMs: 50 } })).rejects.toMatchObject({
      code: 'project_too_large',
      detail: 'reading the project took too long',
    });
    // So little that it cannot even begin.
    await expect(copyInProcess(slow, { limits: { ...PROCESS_LIMITS, heapMb: 4 } })).rejects.toMatchObject({
      code: 'project_too_large',
      detail: 'reading the project took too much memory',
    });
  });

  it('says of an end without a word whether it was stopped, ran out of memory or broke', () => {
    const said = (code: number | null, killed: NodeJS.Signals | null) => silentError(silentEnd(code, killed));
    expect(said(null, 'SIGTERM')).toMatchObject({ name: 'ReadingStopped' });
    expect(said(null, 'SIGINT')).toMatchObject({ name: 'ReadingStopped' });
    for (const [code, killed] of [
      [null, 'SIGABRT'],
      [null, 'SIGKILL'],
      [134, null],
    ] as const)
      expect(said(code, killed)).toMatchObject({ code: 'project_too_large' });
    expect(said(1, null)).toMatchObject({ code: 'project_invalid' });
    expect(said(null, 'SIGSEGV')).toMatchObject({ code: 'project_invalid' });
  });

  it('is killed at a cancel, and not started after one', async () => {
    const slow = input(slowProject());
    const cancel = new AbortController();
    const settled = expect(copyInProcess(slow, { signal: cancel.signal })).rejects.toBe('cancel');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const at = Date.now();
    cancel.abort('cancel');
    await settled;
    expect(Date.now() - at).toBeLessThan(2000);
    await expect(copyInProcess(slow, { signal: cancel.signal })).rejects.toBe('cancel');
  });
});
