// The work folder of a slicing (AP-60), `<SLICER_WORK_DIR>/<id>/`: the only thing the bridge and the slicer share.
//
//   in/model.stl       the model, fetched from the app
//   in/job.json        what to slice with (`SlicerJob`); the slicer refuses a key it does not know
//   in/filament.json   the spool's own filament preset
//   out/               made and written by the slicer: `model.gcode.3mf`, `result.json`, `exit_code`, `run.log`
//
// The bridge creates the folder and `in/`, the slicer runs as another user of the same group: both are made for the
// group, whatever the bridge's umask says. The slicer hands `out/` and whatever else it made back to the folder's
// owner when it ends, so the bridge can remove it all – when it is done with a slicing, and at its start every
// folder a restart left behind.

import { chmod, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises';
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
  filament: string;
  /** Degrees about the bed's axes, applied in the order X, Y, Z; the model is then set down on the bed. */
  rotate: { x: number; y: number; z: number };
  /** OrcaSlicer lays the model down itself. */
  orient: boolean;
  bed_type: string;
  /** Pictures of the plate in the file, for the printer's screen, the panel and the app. */
  thumbnails: boolean;
  /** `#RRGGBB`: OrcaSlicer's command line takes the colour of a filament only as an option, not from a preset. */
  filament_colour?: string;
};

export const MODEL_FILE = 'model.stl';
export const JOB_FILE = 'job.json';
export const FILAMENT_FILE = 'filament.json';
/** Where the slicer's wrapper says in `out/` why it refused or how the run went. */
export const RUN_LOG_FILE = 'run.log';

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

/**
 * Creates the folder with an empty `in/`. The group may read `in/` and write into the folder, and what is made
 * there takes the folder's group (setgid): the slicer's user makes `out/` in it, and the bridge can remove it all.
 */
export async function createWorkFolder(workDir: string, id: string): Promise<WorkFolder> {
  const folder = workFolder(workDir, id);
  await rm(folder.root, { recursive: true, force: true });
  await mkdir(folder.in, { recursive: true });
  await setMode(folder.root, 0o2770);
  await setMode(folder.in, 0o2750);
  return folder;
}

/** Writes a JSON file into `in/`, readable by the group. */
export async function writeInput(folder: WorkFolder, name: string, value: unknown): Promise<void> {
  const path = join(folder.in, name);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
  await setMode(path, 0o640);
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
  let log: string;
  try {
    const file = await open(join(folder.out, RUN_LOG_FILE), 'r');
    try {
      const { size } = await file.stat();
      const length = Math.min(size, RUN_LOG_TAIL_BYTES);
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
      log = buffer.toString('utf8');
    } finally {
      await file.close();
    }
  } catch {
    return { wrapper: null, ended: null };
  }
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

/** The ids of the work folders that are there; a name that is no id of a slicing is not the bridge's and stays. */
export async function workFolderIds(workDir: string): Promise<string[]> {
  try {
    const entries = await readdir(workDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && SLICING_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** The sliced file in `out/`: the one `.gcode.3mf` there, or `null` for none or several. */
export async function findSlicedFile(folder: WorkFolder): Promise<string | null> {
  try {
    const entries = await readdir(folder.out, { withFileTypes: true });
    const files = entries.filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.gcode.3mf'),
    );
    return files.length === 1 && files[0] ? join(folder.out, files[0].name) : null;
  } catch {
    return null;
  }
}
