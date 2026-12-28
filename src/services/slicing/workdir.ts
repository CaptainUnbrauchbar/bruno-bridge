// The work folder of a slicing (AP-60), `<SLICER_WORK_DIR>/<id>/`: the only thing the bridge and the slicer share.
//
//   in/model.stl       the model, fetched from the app – or in/model.3mf, the clean copy of a project (`project/`)
//   in/model-2.stl, …  the further STLs on the same plate, each with its count in `others` of the job
//   in/job.json        what to slice with (`SlicerJob`); the slicer refuses a key it does not know
//   in/filament.json   the spool's own filament preset; for a project in/filament-1.json, -2.json, … per filament
//   project.3mf        a stranger's project while its clean copy is written: never in `in/`, gone before the slicer runs
//   out/               made by the slicer's wrapper, written by OrcaSlicer and the wrapper: `model.gcode.3mf`,
//                      `result.json`, `exit_code`, `run.log`
//
// The bridge creates the folder and `in/`, the slicer runs as another user of the same group: both are made readable
// for the group, whatever the bridge's umask says, and **writable for the bridge only**. The server's wrapper makes
// `out/` and its data folder as root, so OrcaSlicer's account never needs to write into `<id>/` itself – and so
// cannot rename `in/` or `out/` and put a link in their place. The slicer hands `out/` back to the folder's owner
// when it ends, so the bridge can remove it all – when it is done with a slicing, and at its start every folder a
// restart left behind.
//
// What comes back in `out/` was written by OrcaSlicer, which read a stranger's model: the bridge reads it as
// something that may be planted. `in/` and `out/` have to be folders of their own, a file is opened without
// following a link and has to be a plain file, and nothing is read beyond a size.

import { constants, type ReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlateType } from '../../shared/plate.ts';
import { SLICING_ID_PATTERN } from '../../shared/slicing.ts';

/** OrcaSlicer's names of the plate types, as its option `--curr-bed-type` takes them (`curr_bed_type`, 2.5.4). */
export const ORCA_BED_TYPES: Record<PlateType, string> = {
  cool_plate: 'Cool Plate',
  eng_plate: 'Engineering Plate',
  hot_plate: 'High Temp Plate',
  textured_plate: 'Textured PEI Plate',
  textured_cool_plate: 'Textured Cool Plate',
  supertack_plate: 'Supertack Plate',
};

/** `in/job.json`, as the slicer on the server reads it (the shared interface of the role `orcaslicer`). */
export type SlicerJob = {
  /** The model's file in `in/`. */
  model: string;
  /**
   * Preset files. A plain name is looked up in `in/`, then among the server's presets, then the desktop's; one with
   * folders (`base/My PETG.json`, three at most) only among those two.
   */
  machine: string;
  process: string;
  /** Exactly one of `filament` and `filaments`: the latter for a project, in the order of its filament numbers. */
  filament?: string;
  filaments?: string[];
  /** Degrees about the bed's axes, applied in the order X, Y, Z; the model is then set down on the bed. */
  rotate: { x: number; y: number; z: number };
  /** OrcaSlicer lays the model down itself. */
  orient: boolean;
  bed_type: string;
  /** Pictures of the plate in the file, for the printer's screen, the panel and the app. */
  thumbnails: boolean;
  /** `#RRGGBB`: OrcaSlicer's command line takes the colour of a filament only as an option, not from a preset. */
  filament_colour?: string;
  /** With `filaments`: the colour of each. */
  filament_colours?: string[];
  /** `false`: the objects stay where the clean copy of a project puts them. Default `true`. */
  arrange?: boolean;
  /** How often the model or the plate lies on the bed, arranged by OrcaSlicer. Left out: once. */
  copies?: number;
  /** How often each further STL lies there: `in/model-2.stl`, `in/model-3.stl`, … Never together with a turn. */
  others?: number[];
};

export const MODEL_FILE = 'model.stl';
/** A further STL of the job, by its place in `others`. */
export const otherModelFile = (index: number) => `model-${index + 2}.stl`;
/** The clean copy of a 3MF project (`project/copy.ts`). */
export const PROJECT_FILE = 'model.3mf';
/** The project as the app has it, beside `in/`, while its copy is written. */
export const SOURCE_FILE = 'project.3mf';
/** The turned copy of an STL, beside `in/`, until it takes the place of the model. */
export const TURNED_FILE = 'turned.stl';
export const JOB_FILE = 'job.json';
export const FILAMENT_FILE = 'filament.json';
export const filamentFile = (number: number) => `filament-${number}.json`;
/** Where the slicer's wrapper says in `out/` why it refused or how the run went. */
export const RUN_LOG_FILE = 'run.log';
/** The real exit code of a run: `systemctl` only says whether the unit succeeded. */
export const EXIT_CODE_FILE = 'exit_code';
/** OrcaSlicer's own word on a run. */
export const RESULT_FILE = 'result.json';

export type WorkFolder = { root: string; in: string; out: string };

export function workFolder(workDir: string, id: string): WorkFolder {
  const root = join(workDir, id);
  return { root, in: join(root, 'in'), out: join(root, 'out') };
}

/** A mode the file system may not know (Windows): not worth failing for. */
async function setMode(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch {
    // Left as it was created.
  }
}

/** Never through a link, where the system has the flag (not on Windows, where only development runs). */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
/** How the bridge opens a file of `out/` to read it. */
const READ_NO_FOLLOW = constants.O_RDONLY | NO_FOLLOW;

/** Whether a path is a folder of its own: there, and no link to one. */
async function isRealFolder(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Creates the folder with an empty `in/`. The group may read both and pass through, nothing more: only the bridge
 * writes into the folder and into `in/`. What is made there takes the folder's group (setgid).
 */
export async function createWorkFolder(workDir: string, id: string): Promise<WorkFolder> {
  const folder = workFolder(workDir, id);
  await rm(folder.root, { recursive: true, force: true });
  await mkdir(folder.in, { recursive: true });
  await setMode(folder.root, 0o2750);
  await setMode(folder.in, 0o2750);
  return folder;
}

/**
 * Writes a JSON file into `in/`, readable by the group. Rejects when `in/` is no folder of its own any more or the
 * file is a link: the bridge writes nowhere else.
 */
export async function writeInput(folder: WorkFolder, name: string, value: unknown): Promise<void> {
  if (!(await isRealFolder(folder.in))) throw new Error('The in/ of a work folder is no folder of its own');
  const file = await open(
    join(folder.in, name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW,
    0o640,
  );
  try {
    await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await file.chmod(0o640).catch(() => undefined);
  } finally {
    await file.close();
  }
}

/**
 * A file of `out/` as text: at most `maxBytes` of it, from its start (a larger file is none the bridge reads) or
 * its end. `null` when `out/` is no folder of its own, the file is not there, is a link or anything but a plain
 * file, or cannot be read.
 */
export async function readOutputText(
  folder: WorkFolder,
  name: string,
  maxBytes: number,
  from: 'start' | 'end' = 'start',
): Promise<string | null> {
  if (!(await isRealFolder(folder.out))) return null;
  const path = join(folder.out, name);
  try {
    // The flag keeps a link out where the system has it; the look before keeps it out everywhere.
    if (!(await lstat(path)).isFile()) return null;
    const file = await open(path, READ_NO_FOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || (from === 'start' && info.size > maxBytes)) return null;
      const length = Math.min(info.size, maxBytes);
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, info.size - length);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** The exit code the slicer left in `out/exit_code`; `null` without a file that holds a number from 0 to 255. */
export async function readExitCode(folder: WorkFolder): Promise<number | null> {
  const text = (await readOutputText(folder, EXIT_CODE_FILE, 16))?.trim() ?? '';
  if (!/^\d{1,3}$/.test(text)) return null;
  const code = Number(text);
  return code <= 255 ? code : null;
}

/** Removes `out/` and whatever else the slicer left beside `in/`, before the slicer runs once more. */
export async function clearOutput(folder: WorkFolder): Promise<void> {
  for (const entry of await readdir(folder.root)) {
    if (entry !== 'in') await rm(join(folder.root, entry), { recursive: true, force: true });
  }
}

/** What `out/run.log` says of a run beside OrcaSlicer's own output. */
export type RunNotes = {
  /**
   * The wrapper's own lines (`[slice] …`), the last few in one: the reason when it refused a job, the limit that
   * ended a run. `null` without any.
   */
  wrapper: string | null;
  /**
   * How systemd says the sandboxed run of OrcaSlicer ended (`[systemd-run] Finished with result: …`): `success`,
   * `exit-code`, `signal`, `oom-kill`, `timeout`. `null` when the log does not say – OrcaSlicer never ran, or the
   * command is not the server's wrapper.
   */
  ended: string | null;
};

/** At most this much of `run.log` is read, from its end: the notes are its last lines. */
const RUN_LOG_TAIL_BYTES = 256 * 1024;

/** Reads the notes of `out/run.log`; a log that is not there says nothing. */
export async function readRunNotes(folder: WorkFolder): Promise<RunNotes> {
  const log = await readOutputText(folder, RUN_LOG_FILE, RUN_LOG_TAIL_BYTES, 'end');
  if (log === null) return { wrapper: null, ended: null };
  const lines = log.split(/\r?\n/);
  const marked = (mark: string) =>
    lines.filter((line) => line.startsWith(mark)).map((line) => line.slice(mark.length).trim());
  const wrapper = marked('[slice]').filter(Boolean);
  const ended = marked('[systemd-run]').flatMap(
    (line) => /^Finished with result: ([a-z-]+)$/.exec(line)?.[1] ?? [],
  );
  return {
    wrapper: wrapper.length > 0 ? wrapper.slice(-3).join(' ').slice(0, 500) : null,
    ended: ended.at(-1) ?? null,
  };
}

/** Removes the folder. Resolves `false` when something of it could not be removed (it is then left for the next start). */
export async function removeWorkFolder(workDir: string, id: string): Promise<boolean> {
  if (!SLICING_ID_PATTERN.test(id)) return false;
  try {
    await rm(workFolder(workDir, id).root, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The ids of the work folders that are there; a name that is no id of a slicing is not the bridge's and stays. A
 * link of such a name counts as well: `removeWorkFolder` removes the link and never what it points to.
 */
export async function workFolderIds(workDir: string): Promise<string[]> {
  try {
    const entries = await readdir(workDir, { withFileTypes: true });
    return entries
      .filter(
        (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && SLICING_ID_PATTERN.test(entry.name),
      )
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * The sliced file in `out/`: the one `.gcode.3mf` there, or `null` for none or several, for an `out/` that is no
 * folder of its own and for a file that is a link. Read it through `openSlicedFile`.
 */
export async function findSlicedFile(folder: WorkFolder): Promise<string | null> {
  if (!(await isRealFolder(folder.out))) return null;
  try {
    const entries = await readdir(folder.out, { withFileTypes: true });
    const files = entries.filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.gcode.3mf'),
    );
    const path = files.length === 1 && files[0] ? join(folder.out, files[0].name) : null;
    return path !== null && (await lstat(path)).isFile() ? path : null;
  } catch {
    return null;
  }
}

/**
 * Opens the sliced file to read it, never through a link; rejects for anything but a plain file. The stream closes
 * the file when it ends or is destroyed.
 */
export async function openSlicedFile(path: string): Promise<ReadStream> {
  const file = await open(path, READ_NO_FOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error('The sliced file is no plain file');
    return file.createReadStream();
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
}
