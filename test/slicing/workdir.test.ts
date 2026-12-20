import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearOutput,
  createWorkFolder,
  findSlicedFile,
  readRunNotes,
  removeWorkFolder,
  workFolderIds,
  writeInput,
  type WorkFolder,
} from '../../src/services/slicing/workdir.ts';
import { slicingDirs, type SlicingDirs } from './fixtures.ts';

const ID = '0b7e3c52-4a55-4a0e-9d0f-7d3a3c1f9a10';

let dirs: SlicingDirs;
let folder: WorkFolder;

beforeEach(async () => {
  dirs = slicingDirs();
  folder = await createWorkFolder(dirs.slicer.workDir, ID);
});
afterEach(() => dirs.remove());

const writeOut = (name: string, data: string) => {
  mkdirSync(folder.out, { recursive: true });
  writeFileSync(join(folder.out, name), data);
};

describe('the work folder of a slicing', () => {
  it('is made with an empty in/ only: out/ is the slicer’s to make', async () => {
    expect(existsSync(folder.in)).toBe(true);
    expect(existsSync(folder.out)).toBe(false);

    await writeInput(folder, 'job.json', { model: 'model.stl' });
    writeOut('exit_code', '0\n');
    mkdirSync(join(folder.root, 'datadir'));
    await clearOutput(folder);

    expect(existsSync(join(folder.in, 'job.json'))).toBe(true);
    expect(existsSync(folder.out)).toBe(false);
    expect(existsSync(join(folder.root, 'datadir'))).toBe(false);
  });

  it('is found again by its id, and removed whole; a folder of another name is not the bridge’s', async () => {
    mkdirSync(join(dirs.slicer.workDir, 'not-a-slicing'));

    expect(await workFolderIds(dirs.slicer.workDir)).toEqual([ID]);
    expect(await removeWorkFolder(dirs.slicer.workDir, 'not-a-slicing')).toBe(false);
    expect(await removeWorkFolder(dirs.slicer.workDir, ID)).toBe(true);
    expect(existsSync(folder.root)).toBe(false);
    expect(existsSync(join(dirs.slicer.workDir, 'not-a-slicing'))).toBe(true);
    expect(await workFolderIds(join(dirs.slicer.workDir, 'gone'))).toEqual([]);
  });

  it('has its sliced file when out/ holds exactly one', async () => {
    expect(await findSlicedFile(folder)).toBeNull();
    writeOut('model.gcode.3mf', 'x');
    writeOut('plate_1.gcode', 'x');
    expect(await findSlicedFile(folder)).toBe(join(folder.out, 'model.gcode.3mf'));
    writeOut('second.gcode.3mf', 'x');
    expect(await findSlicedFile(folder)).toBeNull();
  });
});

describe("the notes of a run's log", () => {
  it('are none without a log', async () => {
    expect(await readRunNotes(folder)).toEqual({ wrapper: null, ended: null });
    writeOut('run.log', '');
    expect(await readRunNotes(folder)).toEqual({ wrapper: null, ended: null });
  });

  it("are the wrapper's own lines and systemd's word for how the run ended", async () => {
    writeOut(
      'run.log',
      [
        'OrcaSlicer wrote: Finished with result: nothing of the kind',
        '[systemd-run] Running as unit: bruno-slicer-orca-x.service',
        '[systemd-run] Finished with result: oom-kill',
        '[systemd-run] Main processes terminated with: code=killed, status=9/KILL',
        '[slice] memory limit of 3G reached',
        '[slice] exit code 1 after 12.3 s',
        '',
      ].join('\r\n'),
    );

    expect(await readRunNotes(folder)).toEqual({
      wrapper: 'memory limit of 3G reached exit code 1 after 12.3 s',
      ended: 'oom-kill',
    });
  });

  it('are read from the end of a long log, the last few lines of the wrapper only', async () => {
    const noise = 'a line of OrcaSlicer that says nothing\n'.repeat(20_000);
    writeOut(
      'run.log',
      `[slice] far above\n${noise}[systemd-run] Finished with result: exit-code\n` +
        '[slice] one\n[slice] two\n[slice] three\n[slice] four\n',
    );

    expect(await readRunNotes(folder)).toEqual({ wrapper: 'two three four', ended: 'exit-code' });
  });
});
