import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearOutput,
  createWorkFolder,
  findSlicedFile,
  openSlicedFile,
  readExitCode,
  readOutputText,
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

/** A link to a folder; a junction on Windows, which needs no privilege and reads as a link all the same. */
const linkFolder = (target: string, path: string) => symlinkSync(target, path, 'junction');

/** A link to a file; `false` where the system does not let this account make one (Windows without the privilege). */
function linkFile(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch {
    return false;
  }
}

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

  it.skipIf(process.platform === 'win32')(
    'lets the group read and pass, and only the bridge write: the slicer cannot swap in/ or out/',
    () => {
      expect(statSync(folder.root).mode & 0o7777).toBe(0o2750);
      expect(statSync(folder.in).mode & 0o7777).toBe(0o2750);
    },
  );

  it('writes into in/ only while that is a folder of its own, and never through a link', async () => {
    const elsewhere = join(dirs.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'secret.json'), 'untouched');
    // A file of in/ that is a link to something else.
    if (linkFile(join(elsewhere, 'secret.json'), join(folder.in, 'filament.json'))) {
      if (process.platform !== 'win32') {
        await expect(writeInput(folder, 'filament.json', { name: 'x' })).rejects.toThrow();
        expect(readFileSync(join(elsewhere, 'secret.json'), 'utf8')).toBe('untouched');
      }
    }
    // in/ itself swapped for a link.
    renameSync(folder.in, join(folder.root, 'in.real'));
    linkFolder(elsewhere, folder.in);

    await expect(writeInput(folder, 'job.json', { model: 'model.stl' })).rejects.toThrow(
      'no folder of its own',
    );
    expect(readdirSync(elsewhere)).toEqual(['secret.json']);
  });

  it('reads nothing of an out/ that is a link, however right its content looks', async () => {
    const planted = join(dirs.root, 'planted');
    mkdirSync(planted);
    writeFileSync(join(planted, 'exit_code'), '0\n');
    writeFileSync(join(planted, 'result.json'), '{"return_code":0}');
    writeFileSync(join(planted, 'run.log'), '[slice] exit code 0\n');
    writeFileSync(join(planted, 'model.gcode.3mf'), 'x');
    linkFolder(planted, folder.out);

    expect(await readExitCode(folder)).toBeNull();
    expect(await readOutputText(folder, 'result.json', 1024)).toBeNull();
    expect(await readRunNotes(folder)).toEqual({ wrapper: null, ended: null });
    expect(await findSlicedFile(folder)).toBeNull();
  });

  it('reads a plain file of out/ only: no link, no folder, nothing over its size', async () => {
    writeOut('exit_code', '251\n');
    writeOut('result.json', '{"return_code":-5}');
    expect(await readExitCode(folder)).toBe(251);
    expect(await readOutputText(folder, 'result.json', 1024)).toBe('{"return_code":-5}');
    // From its start a larger file is none; from its end, its last bytes.
    expect(await readOutputText(folder, 'result.json', 8)).toBeNull();
    expect(await readOutputText(folder, 'result.json', 3, 'end')).toBe('-5}');
    expect(await readOutputText(folder, 'missing.json', 1024)).toBeNull();
    mkdirSync(join(folder.out, 'a-folder'));
    expect(await readOutputText(folder, 'a-folder', 1024)).toBeNull();

    const secret = join(dirs.root, 'secret.txt');
    writeFileSync(secret, '7\n');
    if (linkFile(secret, join(folder.out, 'linked'))) {
      expect(await readOutputText(folder, 'linked', 1024)).toBeNull();
      writeFileSync(join(folder.out, 'only.gcode.3mf.real'), 'x');
      linkFile(join(folder.out, 'only.gcode.3mf.real'), join(folder.out, 'only.gcode.3mf'));
      expect(await findSlicedFile(folder)).toBeNull();
    }
    for (const text of ['oops', '256', '-1', '']) {
      writeOut('exit_code', text);
      expect(await readExitCode(folder)).toBeNull();
    }
  });

  it('opens the sliced file as a plain file, and nothing else', async () => {
    writeOut('model.gcode.3mf', 'sliced');
    const stream = await openSlicedFile(join(folder.out, 'model.gcode.3mf'));
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('sliced');

    await expect(openSlicedFile(join(folder.out, 'gone.gcode.3mf'))).rejects.toThrow();
    mkdirSync(join(folder.out, 'folder.gcode.3mf'));
    await expect(openSlicedFile(join(folder.out, 'folder.gcode.3mf'))).rejects.toThrow();
  });

  it('removes a link of a slicing’s name as the link it is, never what it points to', async () => {
    const target = join(dirs.root, 'precious');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    const linked = '22222222-3333-4444-8555-666666666666';
    linkFolder(target, join(dirs.slicer.workDir, linked));

    expect((await workFolderIds(dirs.slicer.workDir)).sort()).toEqual([ID, linked].sort());
    expect(await removeWorkFolder(dirs.slicer.workDir, linked)).toBe(true);

    expect(existsSync(join(dirs.slicer.workDir, linked))).toBe(false);
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep');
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
