// The OrcaSlicer presets on the server, as files (AP-60): the server's own in `SLICER_BASE_DIR` and the owner's from
// the desktop in `SLICER_PROFILES_DIR`, each in `machine/`, `process/` and `filament/` (the desktop's also in
// sub-folders, as OrcaSlicer keeps them). The bridge only reads them: it lists the process profiles that fit the
// printer preset, and names the files for a slicing. It never edits one and never resolves a setting for OrcaSlicer –
// the command line does that itself.
//
// A user preset holds only what differs from the preset it inherits (`inherits`). The chain is followed as far as
// the files go; where it ends at a name no file has, that name is a system preset, packed inside OrcaSlicer, which
// the bridge cannot read. So a value is "what the files say", and may be unknown.

import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  SlicingNozzleFlow,
  SlicingProfile,
  SlicingProfileQuality,
  SlicingProfileSource,
  SlicingProfileSpeed,
} from '../../shared/slicing.ts';
import { FILAMENT_FILE, JOB_FILE } from './workdir.ts';

export const PRESET_KINDS = ['machine', 'process', 'filament'] as const;
export type PresetKind = (typeof PRESET_KINDS)[number];

/** The nozzle a slicing is for: its diameter in mm and whether it is a standard or a high-flow one. */
export type Nozzle = { diameter: number; flow: SlicingNozzleFlow };

/** The printer the server slices for, as OrcaSlicer's presets name its model. */
export const P2S_MODEL = 'Bambu Lab P2S';
/** OrcaSlicer's system preset of the P2S with a nozzle (`Bambu Lab P2S 0.4 nozzle`), which a server preset inherits. */
export const systemMachine = (diameter: number) => `${P2S_MODEL} ${diameter.toFixed(1)} nozzle`;
const SYSTEM_MACHINE = /^Bambu Lab P2S (\d+(?:\.\d+)?) nozzle$/;
/**
 * How OrcaSlicer names its system presets for the P2S: `… @BBL P2S` is the one for the 0.4 mm nozzle, the others
 * carry theirs (`… @BBL P2S 0.6 nozzle`). Read at tag v2.5.4: all sixteen process presets follow it, and each lists
 * exactly the printer preset of that nozzle as its `compatible_printers`.
 */
const P2S_PRESET = /@BBL P2S(?: (\d+(?:\.\d+)?) nozzle)?$/;
/** The nozzle of a system preset that names none. */
const UNNAMED_NOZZLE = 0.4;
/** Two diameters are the same nozzle: the printer says 0.4, a preset "0.4" or "0.40". */
export const sameDiameter = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Bounds for what is read: a preset is a few kilobytes, a user has a few dozen. */
const MAX_PRESET_BYTES = 512 * 1024;
const MAX_PRESETS_PER_KIND = 1000;
/** The slicer takes a preset by a reference with at most this many folders (`base/My PLA.json`). */
const MAX_FOLDERS = 3;
/** How far an `inherits` chain is followed; OrcaSlicer's own are two or three long. */
const MAX_CHAIN = 16;

export type PresetFile = {
  source: SlicingProfileSource;
  kind: PresetKind;
  /** Path below the kind's folder, with `/`: `0.20mm Standard (bruno).json`, `base/My PETG.json`. */
  file: string;
  /** The preset's name: its `name`, else the file's name without `.json`. */
  name: string;
  inherits: string | null;
  /** Everything the file says, as read. */
  values: Record<string, unknown>;
};

export type PresetLibrary = Record<PresetKind, PresetFile[]>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/**
 * A file or folder name the slicer takes in a reference (the wrapper's own rule, and the profile repository's): no
 * hidden one, no control character, no path of its own, and no `;`, which separates presets on OrcaSlicer's command
 * line. A file is at most 200 characters long, a folder 100.
 */
const safeSegment = (name: string, maxLength: number) =>
  name.length <= maxLength && !name.startsWith('.') && !/[\u0000-\u001f\u007f\\/;]/.test(name);
const MAX_FILE_NAME = 200;
const MAX_FOLDER_NAME = 100;

async function readKind(
  root: string,
  source: SlicingProfileSource,
  kind: PresetKind,
  recursive: boolean,
): Promise<PresetFile[]> {
  const found: PresetFile[] = [];
  async function walk(folder: string, prefix: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      // A folder that is not there holds no presets: a server without desktop presets is the normal case.
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= MAX_PRESETS_PER_KIND) return;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (recursive && depth < MAX_FOLDERS && safeSegment(entry.name, MAX_FOLDER_NAME)) {
          await walk(path, `${prefix}${entry.name}/`, depth + 1);
        }
        continue;
      }
      // The slicer takes a file by `<name>.json` in exactly this spelling.
      if (!entry.isFile() || !entry.name.endsWith('.json') || !safeSegment(entry.name, MAX_FILE_NAME))
        continue;
      try {
        if ((await stat(path)).size > MAX_PRESET_BYTES) continue;
        const values: unknown = JSON.parse(await readFile(path, 'utf8'));
        if (!isRecord(values)) continue;
        found.push({
          source,
          kind,
          file: `${prefix}${entry.name}`,
          name: text(values.name) ?? entry.name.slice(0, -'.json'.length),
          inherits: text(values.inherits),
          values,
        });
      } catch {
        // A file that cannot be read or is no JSON is no preset; OrcaSlicer would skip it as well.
      }
    }
  }
  await walk(join(root, kind), '', 0);
  return found;
}

/**
 * The plain file names the slicer finds in a slicing's own `in/` before it looks among the presets: a preset file
 * of such a name is never the one it would take.
 */
const IN_FOLDER_FILES: ReadonlySet<string> = new Set([JOB_FILE, FILAMENT_FILE]);

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

/**
 * Reads the presets of both folders. The server's come first, so that a name both have is the server's. A preset is
 * handed to the slicer by its path below the kind's folder, and the slicer looks that path up in the slicing's own
 * `in/`, then among the server's presets, then the desktop's – so a file the slicer would resolve to another one is
 * left out: one named like a file of `in/`, and a desktop file at a path the server's folder has as well. Never
 * throws: a folder or file that cannot be read is left out.
 */
export async function readPresetLibrary(dirs: {
  baseDir: string;
  profilesDir: string;
}): Promise<PresetLibrary> {
  const library: PresetLibrary = { machine: [], process: [], filament: [] };
  for (const kind of PRESET_KINDS) {
    const server = await readKind(dirs.baseDir, 'server', kind, false);
    const desktop = await readKind(dirs.profilesDir, 'desktop', kind, true);
    const names = new Set<string>();
    for (const preset of [...server, ...desktop]) {
      if (IN_FOLDER_FILES.has(preset.file)) continue;
      // Also below a sub-folder of the server's, which the bridge does not list but the slicer would search.
      if (
        preset.source === 'desktop' &&
        (await exists(join(dirs.baseDir, kind, ...preset.file.split('/'))))
      ) {
        continue;
      }
      if (names.has(preset.name)) continue;
      names.add(preset.name);
      library[kind].push(preset);
    }
  }
  return library;
}

export type PresetChain = {
  /** The preset and the presets it inherits, as far as the files go, the preset itself first. */
  files: PresetFile[];
  /** The name the chain ends at without a file: a system preset. `null` for a chain that ends in a file. */
  system: string | null;
  /** What the files say for a setting, the preset's own value first; `undefined` when none of them sets it. */
  value(key: string): unknown;
};

/** Follows `inherits` through the files of a kind. */
export function presetChain(library: PresetLibrary, preset: PresetFile): PresetChain {
  const byName = new Map(library[preset.kind].map((entry) => [entry.name, entry]));
  const files: PresetFile[] = [preset];
  let system: string | null = null;
  for (let current = preset; files.length <= MAX_CHAIN;) {
    if (current.inherits === null) break;
    const parent = byName.get(current.inherits);
    if (!parent || files.includes(parent)) {
      system = parent ? null : current.inherits;
      break;
    }
    files.push(parent);
    current = parent;
  }
  return {
    files,
    system,
    value: (key) => files.find((file) => file.values[key] !== undefined)?.values[key],
  };
}

/** A setting that OrcaSlicer writes as a string or as a list with one string per extruder: its first value. */
function firstText(value: unknown): string | null {
  if (Array.isArray(value)) return text(value[0]);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return text(value);
}

export function textList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => text(entry) ?? []);
  const one = text(value);
  return one === null ? [] : [one];
}

/**
 * The nozzle diameter a printer preset is for: the one of the system preset its chain ends at
 * (`Bambu Lab P2S 0.6 nozzle`), else the one a preset names itself together with the printer. `null` for any other
 * printer.
 */
export function machineDiameter(chain: PresetChain): number | null {
  const named = Number(SYSTEM_MACHINE.exec(chain.system ?? '')?.[1]);
  if (Number.isFinite(named) && named > 0) return named;
  const own = Number(firstText(chain.value('nozzle_diameter')));
  return firstText(chain.value('printer_model')) === P2S_MODEL && Number.isFinite(own) && own > 0
    ? own
    : null;
}

/**
 * Whether a printer preset slices for a standard or a high-flow nozzle: its `default_nozzle_volume_type`, which
 * OrcaSlicer's command line takes for a slicing without a project (`Standard`, `High Flow`; tried with 2.5.4:
 * `High Flow` gives the high-flow values of the process and the filament, and the sliced file says so). A preset
 * that leaves it to the system preset is a standard one: none of OrcaSlicer's P2S presets sets it. `null` for a
 * type the bridge does not slice for (`Hybrid`, `TPU High Flow`, …).
 */
export function machineFlow(chain: PresetChain): SlicingNozzleFlow | null {
  const type = firstText(chain.value('default_nozzle_volume_type'));
  if (type === null || type === 'Standard') return 'standard';
  return type === 'High Flow' ? 'high_flow' : null;
}

/**
 * The printer preset a slicing for a nozzle uses: the server's own preset for the P2S with that diameter and flow
 * type – the first one in `machine/` of the base folder that is for both. Never one from the desktop: those carry
 * the owner's print host and are made for sending.
 */
export function machinePreset(library: PresetLibrary, nozzle: Nozzle): PresetFile | null {
  for (const preset of library.machine) {
    if (preset.source !== 'server') continue;
    const chain = presetChain(library, preset);
    const diameter = machineDiameter(chain);
    if (diameter !== null && sameDiameter(diameter, nozzle.diameter) && machineFlow(chain) === nozzle.flow)
      return preset;
  }
  return null;
}

/**
 * The names a process or filament preset may list as its printer to fit `machine`: its own, its system preset's,
 * and the server's other presets for the same nozzle diameter (the standard one beside the high-flow one: a process
 * is for a diameter, whatever the flow).
 */
export function machineNames(library: PresetLibrary, machine: PresetFile): string[] {
  const chain = presetChain(library, machine);
  const diameter = machineDiameter(chain);
  const siblings =
    diameter === null
      ? []
      : library.machine.filter((other) => {
          if (other.source !== 'server') return false;
          const theirs = machineDiameter(presetChain(library, other));
          return theirs !== null && sameDiameter(theirs, diameter);
        });
  const system = chain.system ?? (diameter === null ? null : systemMachine(diameter));
  return [...new Set([machine.name, ...(system === null ? [] : [system]), ...siblings.map((m) => m.name)])];
}

/**
 * The nozzle diameter one of OrcaSlicer's system presets for the P2S is for, by its name (see `P2S_PRESET`); `null`
 * for a preset of another printer, and for no name.
 */
export function systemPresetDiameter(name: string | null): number | null {
  const match = P2S_PRESET.exec(name ?? '');
  if (!match) return null;
  const named = Number(match[1] ?? UNNAMED_NOZZLE);
  return Number.isFinite(named) && named > 0 ? named : null;
}

/**
 * Whether a process preset fits the printer preset, as far as the files say: by its `compatible_printers` when one
 * of its files lists any, else by the system preset it builds on, which OrcaSlicer names by the nozzle it is for.
 * A preset that says neither is left out; OrcaSlicer would decide, and refuse a wrong one.
 */
export function fitsMachine(chain: PresetChain, names: readonly string[], diameter: number): boolean {
  const listed = textList(chain.value('compatible_printers'));
  if (listed.length > 0) return listed.some((name) => names.includes(name));
  const built = systemPresetDiameter(chain.system);
  return built !== null && sameDiameter(built, diameter);
}

const enabled = (value: unknown) => {
  const first = firstText(value);
  return first !== null && first !== '0' && first.toLowerCase() !== 'false';
};

export const profileId = (preset: Pick<PresetFile, 'source' | 'name'>) => `${preset.source}:${preset.name}`;

/**
 * OrcaSlicer's word after the layer height in a preset's name, in snake case: `0.20mm High Quality @BBL P2S` →
 * `high_quality`, `0.24mm Balanced Quality @BBL P2S 0.6 nozzle` → `balanced_quality`. `null` for a name that is not
 * built that way.
 */
export function profileVariant(name: string | null): string | null {
  const words = /^\s*\d+(?:\.\d+)?\s*mm\s+([^@]+?)\s*@/i.exec(name ?? '')?.[1] ?? '';
  const snake = words
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return snake === '' ? null : snake;
}

// Maps, not plain objects: the words come from preset names, and one may name a member of every object.
const SPEEDS: ReadonlyMap<string, SlicingProfileSpeed> = new Map([
  ['high_quality', 'high_quality'],
  ['standard', 'standard'],
]);

/** The variant as the two speeds a client from before `variant` knows; `null` for any other (`balanced_quality`). */
export function profileSpeed(variant: string | null): SlicingProfileSpeed | null {
  return SPEEDS.get(variant ?? '') ?? null;
}

const QUALITIES: ReadonlyMap<string, SlicingProfileQuality> = new Map([
  ['extra fine', 'extra_fine'],
  ['fine', 'fine'],
  ['optimal', 'optimal'],
  ['standard', 'standard'],
  ['draft', 'draft'],
  ['extra draft', 'extra_draft'],
]);

/**
 * The word after the layer height in a preset's own name where it is one of OrcaSlicer's words for other printers
 * (`0.12mm Fine …` → `fine`); `null` for any other word. Kept for clients from before `variant`.
 */
export function profileQuality(name: string): SlicingProfileQuality | null {
  const word = /^\s*\d+(?:\.\d+)?\s*mm\s+([a-z ]+?)(?:\s*[-@,(]|$)/i.exec(name)?.[1];
  return QUALITIES.get((word ?? '').trim().toLowerCase()) ?? null;
}

/** What the API says of a process preset. */
export function describeProfile(library: PresetLibrary, preset: PresetFile): SlicingProfile {
  const chain = presetChain(library, preset);
  const own = Number(firstText(chain.value('layer_height')));
  const named = Number(/^(\d+(?:\.\d+)?)\s*mm\b/.exec(chain.system ?? preset.name)?.[1]);
  const height = Number.isFinite(own) && own > 0 ? own : Number.isFinite(named) && named > 0 ? named : null;
  const supports = enabled(chain.value('enable_support'));
  const supportType = firstText(chain.value('support_type'));
  // The system preset says it for a preset that builds on one, whatever that preset is called itself.
  const variant = profileVariant(chain.system) ?? profileVariant(preset.name);
  return {
    id: profileId(preset),
    name: preset.name,
    source: preset.source,
    layer_height_mm: height,
    variant,
    supports,
    support_type: supportType,
    inherits: chain.system,
    speed: profileSpeed(variant),
    quality: profileQuality(preset.name),
    // Supports of a type the files do not name are of a kind the bridge cannot tell.
    tree_supports: supports ? (supportType === null ? null : /^tree/i.test(supportType)) : false,
  };
}

/** Whether a process preset is for the nozzle of a printer preset. */
function fits(library: PresetLibrary, machine: PresetFile, preset: PresetFile): boolean {
  const diameter = machineDiameter(presetChain(library, machine));
  return (
    diameter !== null && fitsMachine(presetChain(library, preset), machineNames(library, machine), diameter)
  );
}

/**
 * The process presets that fit the printer preset: the server's first, each group by layer height and name. The
 * names are compared by their characters, not by a locale's rules: the same order on every machine, and a preset
 * without supports before the one with them (`… (server)` before `… - tree supports (server)`).
 */
export function processProfiles(library: PresetLibrary, machine: PresetFile): SlicingProfile[] {
  return library.process
    .filter((preset) => fits(library, machine, preset))
    .map((preset) => describeProfile(library, preset))
    .sort(
      (a, b) =>
        Number(a.source === 'desktop') - Number(b.source === 'desktop') ||
        (a.layer_height_mm ?? Infinity) - (b.layer_height_mm ?? Infinity) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}

/** The process preset a profile id names, if it is still there, whatever nozzle it is for. */
export function findProcess(library: PresetLibrary, id: string): PresetFile | null {
  return library.process.find((entry) => profileId(entry) === id) ?? null;
}

/** The process preset a profile id names, if it is still there and fits the printer preset. */
export function findProfile(library: PresetLibrary, machine: PresetFile, id: string): PresetFile | null {
  const preset = findProcess(library, id);
  return preset && fits(library, machine, preset) ? preset : null;
}
