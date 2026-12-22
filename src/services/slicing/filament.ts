// The filament of a slicing (AP-60): what is in the chosen slot, which OrcaSlicer filament preset stands for it, and
// the small preset of its own that the bridge writes for the spool (`in/filament.json`). Pure, no I/O but reading the
// list of filament IDs.
//
// The spool's preset inherits a preset OrcaSlicer knows and adds what the bridge knows better: the filament ID of the
// slot (so that the file names the filament the AMS reports) and the range of nozzle temperatures of the spool. The
// temperatures a print runs at stay the preset's: a spool knows a range, not a setting, and the same holds on the
// desktop, where the plug-in picks the preset and nothing else. The colour is no setting of a filament preset for
// OrcaSlicer's command line; it travels in `job.json` (`filament_colour`).
//
// Which preset it inherits, in this order (the plug-in's rules, `orca-plugin/`):
//   1. `spool`        the preset named on the spool's filament type in the app (`slicer_preset`): a file of that
//                     name as it is, unless its files say it is for another material or another nozzle (by the
//                     printers its `compatible_printers` lists, else by the system preset it builds on); the
//                     library's `… @System` as typed; any other name stands for its filament (`Bambu PLA Basic
//                     @BBL X1C` for Bambu PLA Basic);
//   2. `filament_id`  the system preset of the slot's filament ID, from OrcaSlicer's own list of filament IDs;
//   3. `material`     the generic preset of the slot's material.
// Each of them **for the nozzle in the printer** (owner, 2026-12-20). OrcaSlicer names its filament presets for the
// P2S `<name> @BBL P2S <d> nozzle` or `<name> @BBL P2S`, and which of the two is for a nozzle differs from
// filament to filament (`bundle.ts`): the bridge takes the one that lists the nozzle, by OrcaSlicer's own bundle.
// A filament without a preset for the nozzle (most have none for 0.2 mm) goes on to the next rule; the last resort
// is the library's `Generic <material> @System`, which is for every printer and is what OrcaSlicer offers on the
// desktop then. Where the bundle cannot be read the bridge goes by the names alone, in the owner's order – with the
// nozzle, then without it, the latter only for the 0.4 mm nozzle, whose preset that name is –, then the library's
// preset, and by OrcaSlicer's answer: a name it does not have ends the run with -5, and the next one is tried.
// A preset of the files whose nozzle cannot be told is taken, and the slicing says so (`filament_preset_unverified`).

import { readFile } from 'node:fs/promises';
import type { Slot } from '../../shared/slots.ts';
import type { Spool } from '../../shared/spools.ts';
import type { SlicingFilament } from '../../shared/slicing.ts';
import type { P2sFilamentPresets } from './bundle.ts';
import {
  machineDiameter,
  presetChain,
  sameDiameter,
  systemMachine,
  textList,
  type Nozzle,
  type PresetFile,
  type PresetLibrary,
} from './presets.ts';

/** How OrcaSlicer's system filament presets for the P2S go on after the filament's name. */
const P2S_FILAMENT_SUFFIX = ' @BBL P2S';
/** A system filament preset for the P2S, with or without its nozzle: what stands before is the filament's name. */
const P2S_FILAMENT_NAME = /^(.*?) @BBL P2S(?: \d+(?:\.\d+)? nozzle)?$/;
/** The same, with the nozzle the name carries. */
const P2S_FILAMENT_NOZZLE = / @BBL P2S(?: (\d+(?:\.\d+)?) nozzle)?$/;
/** The nozzle OrcaSlicer's filament presets for the P2S stand for when their name carries none. */
const UNNAMED_NOZZLE = 0.4;
/** OrcaSlicer's library of filament presets that are for every printer (`Generic PLA @System`). */
const LIBRARY_SUFFIX = ' @System';
/** The name of the spool's own preset inside the file; it shows in the sliced file's settings, nowhere else. */
export const SPOOL_PRESET_NAME = 'bruno spool';
/** A preset written without a version is skipped by OrcaSlicer; this one is taken when no file of the server says one. */
const FALLBACK_PRESET_VERSION = '2.5.4.0';
const MAX_IDS_BYTES = 2 * 1024 * 1024;

/** What a slicing needs to know of the filament in a slot. */
export type SlotFilament = {
  /** As the slot reports it, else as the assigned spool says; upper case. */
  material: string;
  /** The filament ID of the slot (`tray_info_idx`), else the assigned spool's. */
  filamentId: string | null;
  /** `#RRGGBB`. */
  colorHex: string | null;
  nozzleTempMin: number | null;
  nozzleTempMax: number | null;
  /** The spool of the app in the slot, when its material is the slot's. */
  spoolId: number | null;
  /** The OrcaSlicer preset named on that spool's filament type. */
  slicerPreset: string | null;
};

const upper = (value: string | null | undefined) => {
  const trimmed = value?.trim().toUpperCase() ?? '';
  return trimmed === '' ? null : trimmed;
};

/** `#RRGGBB` of a colour with or without `#` and alpha; `null` for none, and for the printer's "no colour" (all 0). */
function rgb(value: string | null | undefined): string | null {
  const hex = value?.trim().replace(/^#/, '').toUpperCase() ?? '';
  if (!/^[0-9A-F]{6}([0-9A-F]{2})?$/.test(hex) || hex === '00000000') return null;
  return `#${hex.slice(0, 6)}`;
}

const temperature = (value: number | null | undefined) =>
  typeof value === 'number' && value >= 100 && value <= 500 ? Math.round(value) : null;

/**
 * Why a slot cannot be sliced for: it is known empty, or nothing says which material it holds. The external holder
 * has no sensor, so only its material decides.
 */
export type SlotProblem = 'empty' | 'material_unknown';

/**
 * What is in a slot, from what the printer reports of it and the spool the bridge has assigned to it. The printer's
 * values come first, since the pre-flight compares the file with them; the spool fills in what the slot does not
 * say, and counts only while its material is the slot's (an assignment may be stale).
 */
export function slotFilament(slot: Slot): SlotFilament | SlotProblem {
  if (slot.present === false) return 'empty';
  const reported = slot.reported;
  const reportedMaterial = upper(reported?.tray_type);
  const spoolMaterial = upper(slot.spool?.material);
  const spool =
    slot.spool && spoolMaterial !== null && (reportedMaterial === null || reportedMaterial === spoolMaterial)
      ? slot.spool
      : null;
  const material = reportedMaterial ?? (spool ? spoolMaterial : null);
  if (material === null) return 'material_unknown';
  return {
    material,
    filamentId: upper(reported?.tray_info_idx) ?? upper(spool?.filament_id),
    colorHex: rgb(reported?.color_hex) ?? rgb(spool?.color_hex),
    nozzleTempMin: temperature(reported?.nozzle_temp_min) ?? temperature(spool?.nozzle_temp_min),
    nozzleTempMax: temperature(reported?.nozzle_temp_max) ?? temperature(spool?.nozzle_temp_max),
    spoolId: spool?.id ?? null,
    slicerPreset: spool?.slicer_preset?.trim() || null,
  };
}

/**
 * The filament of a spool of the app, for a slicing a person started through the app (docs/SLICING_CHANNEL.md of the
 * main repository): the spool alone says what it is, as a slot's assigned spool does when the printer says nothing.
 * No slot is given: the job's release pre-flight maps one by material and colour.
 */
export function spoolFilament(spool: Spool): SlotFilament | 'material_unknown' {
  const material = upper(spool.material);
  if (material === null) return 'material_unknown';
  return {
    material,
    filamentId: upper(spool.filament_id),
    colorHex: rgb(spool.color_hex),
    nozzleTempMin: temperature(spool.nozzle_temp_min),
    nozzleTempMax: temperature(spool.nozzle_temp_max),
    spoolId: spool.id,
    slicerPreset: spool.slicer_preset?.trim() || null,
  };
}

/** A material without a spool (the app has no filament in its inventory): OrcaSlicer's generic preset of it. */
export function materialFilament(
  material: string,
  colorHex: string | null,
): SlotFilament | 'material_unknown' {
  const name = upper(material);
  if (name === null) return 'material_unknown';
  return {
    material: name,
    filamentId: null,
    colorHex: rgb(colorHex),
    nozzleTempMin: null,
    nozzleTempMax: null,
    spoolId: null,
    slicerPreset: null,
  };
}

/** OrcaSlicer's list of filament IDs, as far as the bridge reads it. */
export type FilamentIds = {
  /** The base name of the system preset per Bambu filament ID (`GFG97` → `Generic PCTG`). */
  byId: Map<string, string>;
  /** The base name of the generic preset per material (`TPU-AMS` → `Generic TPU for AMS`). */
  genericByMaterial: Map<string, string>;
  /** The Bambu filament ID per base name of a system preset (`Generic PLA` → `GFL99`). */
  idByName: Map<string, string>;
};

export const NO_FILAMENT_IDS: FilamentIds = {
  byId: new Map(),
  genericByMaterial: new Map(),
  idByName: new Map(),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads `resources/printers/bambu_filament_ids.json` of OrcaSlicer: `{ "filaments": { "<OrcaSlicer's id>": {
 * "bambu_id", "name", "type", "vendor" } } }`. An entry it cannot read is left out.
 */
export function parseFilamentIds(text: string): FilamentIds {
  const ids: FilamentIds = { byId: new Map(), genericByMaterial: new Map(), idByName: new Map() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return ids;
  }
  const filaments = isRecord(parsed) && isRecord(parsed.filaments) ? Object.values(parsed.filaments) : [];
  const entries = filaments
    .flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const id = upper(typeof entry.bambu_id === 'string' ? entry.bambu_id : null);
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (id === null || name === '') return [];
      const material = upper(typeof entry.type === 'string' ? entry.type : null);
      const generic = typeof entry.vendor === 'string' && entry.vendor.trim().toLowerCase() === 'generic';
      return [{ id, name, material, generic }];
    })
    // By name, so that of two entries for one ID or material always the same one is taken.
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!ids.byId.has(entry.id)) ids.byId.set(entry.id, entry.name);
    if (!ids.idByName.has(entry.name)) ids.idByName.set(entry.name, entry.id);
    if (entry.generic && entry.material !== null && !ids.genericByMaterial.has(entry.material)) {
      ids.genericByMaterial.set(entry.material, entry.name);
    }
  }
  return ids;
}

/** The list from the file; an empty one when the file is missing or cannot be read (the bridge then goes by material). */
export async function readFilamentIds(file: string): Promise<FilamentIds> {
  try {
    const text = await readFile(file, 'utf8');
    return text.length > MAX_IDS_BYTES ? NO_FILAMENT_IDS : parseFilamentIds(text);
  } catch {
    return NO_FILAMENT_IDS;
  }
}

/** A material as the AMS names it and without its AMS mark: `TPU-AMS` is also `TPU`. */
function materialBases(material: string): string[] {
  const bases = [material];
  for (const suffix of ['-AMS', ' FOR AMS']) {
    if (material.endsWith(suffix)) bases.push(material.slice(0, -suffix.length));
  }
  return bases;
}

/** The name of the generic preset of a material, without a printer: OrcaSlicer's own for it, else `Generic <material>`. */
export function genericName(material: string, ids: FilamentIds): string {
  return ids.genericByMaterial.get(material) ?? `Generic ${material}`;
}

/** `<name> @BBL P2S 0.6 nozzle`: how OrcaSlicer names a filament preset that carries its nozzle. */
const withNozzle = (name: string, nozzle: Nozzle) =>
  `${name}${P2S_FILAMENT_SUFFIX} ${nozzle.diameter.toFixed(1)} nozzle`;

/** The nozzle OrcaSlicer's name of a filament preset for the P2S stands for: its own, the 0.4 mm one for none. */
function namedNozzle(preset: string): number | null {
  const match = P2S_FILAMENT_NOZZLE.exec(preset);
  if (!match) return null;
  return match[1] === undefined ? UNNAMED_NOZZLE : Number(match[1]);
}

/**
 * The system presets of a filament that may be the one for a nozzle, the likeliest first. By OrcaSlicer's bundle:
 * the presets of that filament that list the nozzle, whatever their name says of it (`Bambu ASA-CF @BBL P2S 0.6
 * nozzle` is the one for 0.8 mm as well) – none for a filament that has no preset for the nozzle. Without the
 * bundle only what the names vouch for: the one that carries the nozzle, and for the 0.4 mm nozzle the one without
 * a nozzle, which is OrcaSlicer's name for that one – never a bare name for another nozzle, which may be the 0.4 mm
 * preset alone (OrcaSlicer would slice with it all the same).
 */
function presetsFor(name: string, nozzle: Nozzle, known: P2sFilamentPresets): string[] {
  const names = [withNozzle(name, nozzle), `${name}${P2S_FILAMENT_SUFFIX}`];
  if (known.size === 0) {
    return sameDiameter(nozzle.diameter, UNNAMED_NOZZLE) ? names : [withNozzle(name, nozzle)];
  }
  const fitting = [...known]
    .filter(
      ([preset, nozzles]) =>
        P2S_FILAMENT_NAME.exec(preset)?.[1] === name &&
        nozzles.some((diameter) => sameDiameter(diameter, nozzle.diameter)),
    )
    .map(([preset]) => preset);
  return [
    ...names.filter((preset) => fitting.includes(preset)),
    ...fitting.filter((p) => !names.includes(p)),
  ];
}

/** Whether a preset is for the nozzle: it is, it is not, or nothing the bridge can read says it. */
type Fit = 'fits' | 'other' | 'unknown';

/**
 * Whether a printer preset a filament preset lists is for the nozzle: OrcaSlicer's system preset of the P2S with
 * that nozzle (`Bambu Lab P2S 0.4 nozzle`), or a printer preset of the files for it (the server's or the desktop's).
 */
function printerFits(name: string, nozzle: Nozzle, library: PresetLibrary): boolean {
  if (name === systemMachine(nozzle.diameter)) return true;
  const preset = library.machine.find((entry) => entry.name === name);
  const diameter = preset ? machineDiameter(presetChain(library, preset)) : null;
  return diameter !== null && sameDiameter(diameter, nozzle.diameter);
}

/** Whether a system filament preset, by its name, is for the nozzle (`known`: OrcaSlicer's bundle, maybe empty). */
function systemPresetFits(preset: string, nozzle: Nozzle, known: P2sFilamentPresets): Fit {
  // OrcaSlicer's library preset is for every printer.
  if (preset.endsWith(LIBRARY_SUFFIX)) return 'fits';
  const listed = known.get(preset);
  if (listed) return listed.some((diameter) => sameDiameter(diameter, nozzle.diameter)) ? 'fits' : 'other';
  const named = namedNozzle(preset);
  // Another printer's preset (`… @BBL X1C`) is not this one's; a base preset (`… @base`) does not say.
  if (named === null) return / @BBL /.test(preset) ? 'other' : 'unknown';
  if (sameDiameter(named, nozzle.diameter)) return 'fits';
  // A bare name is the 0.4 mm preset's, and may be another nozzle's as well; one that carries a nozzle is that one's.
  return P2S_FILAMENT_NOZZLE.exec(preset)?.[1] === undefined ? 'unknown' : 'other';
}

/**
 * Whether a preset of the files (the owner's, from the desktop) is for the nozzle: by the printers its
 * `compatible_printers` lists where its files list any – OrcaSlicer's own rule –, else by the system preset it
 * builds on.
 */
function presetFileFits(
  library: PresetLibrary,
  file: PresetFile,
  nozzle: Nozzle,
  known: P2sFilamentPresets,
): Fit {
  const chain = presetChain(library, file);
  const listed = textList(chain.value('compatible_printers'));
  if (listed.length > 0) return listed.some((name) => printerFits(name, nozzle, library)) ? 'fits' : 'other';
  return chain.system === null ? 'unknown' : systemPresetFits(chain.system, nozzle, known);
}

/**
 * The filament ID of a system preset by its name (`Generic PLA @BBL P2S` → `GFL99`), for a slot that names none: a
 * preset written without one leaves the file's filament without an ID.
 */
export function filamentIdOfPreset(preset: string, ids: FilamentIds): string | null {
  return ids.idByName.get(preset.split(' @', 1)[0]?.trim() ?? '') ?? null;
}

export type FilamentChoice = Pick<SlicingFilament, 'preset' | 'preset_source'>;

export type FilamentPlan = {
  /**
   * The presets to slice with, the first choice first; never empty. The next one is taken when OrcaSlicer cannot
   * load the one before (a name it does not have). The last is always a generic preset of the material.
   */
  candidates: FilamentChoice[];
  /**
   * The preset the slot asked for by its spool or its filament ID, as OrcaSlicer would name it for the nozzle;
   * `null` for a slot that names none. Said in the warning when a preset of a later rule is used in its place.
   */
  wanted: string | null;
  /**
   * Candidates whose nozzle the bridge cannot tell – a preset of the desktop whose files list no printer and build
   * on nothing the bridge knows: a slicing with one is told, for it may be another nozzle's.
   */
  unverified: string[];
  /** The spool's own preset of the files, left out because its files say it is for another nozzle; told. */
  skipped: string | null;
};

/**
 * The presets the spool's own preset may inherit, in the order of the rules at the top, each for `nozzle`.
 * `library` tells which names are files: such a name is taken as it is, unless its files say it is for another
 * material or another nozzle. `known`: OrcaSlicer's filament presets for the P2S from its bundle, empty when unread.
 */
export function planFilamentPresets(input: {
  filament: SlotFilament;
  ids: FilamentIds;
  library: PresetLibrary;
  nozzle: Nozzle;
  known: P2sFilamentPresets;
}): FilamentPlan {
  const { filament, ids, library, nozzle, known } = input;
  const candidates: FilamentChoice[] = [];
  const unverified: string[] = [];
  let skipped: string | null = null;
  let wanted: string | null = null;
  const want = (preset: string) => {
    wanted ??= preset;
  };
  const add = (presets: readonly string[], source: FilamentChoice['preset_source']) => {
    for (const preset of presets) {
      if (!candidates.some((candidate) => candidate.preset === preset))
        candidates.push({ preset, preset_source: source });
    }
  };

  const named = filament.slicerPreset;
  if (named) {
    const file = library.filament.find((preset) => preset.name === named);
    if (file) {
      const type = presetChain(library, file).value('filament_type');
      const material = upper(
        Array.isArray(type) ? String(type[0] ?? '') : typeof type === 'string' ? type : null,
      );
      if (material === null || materialBases(filament.material).includes(material)) {
        want(named);
        // A preset of the desktop for another nozzle is left out (the next rule takes over, and that is told).
        const fit = presetFileFits(library, file, nozzle, known);
        if (fit === 'other') skipped = named;
        else add([named], 'spool');
        if (fit === 'unknown') unverified.push(named);
      }
    } else if (named.endsWith(LIBRARY_SUFFIX)) {
      // OrcaSlicer's library preset, which is for every printer: as typed.
      add([named], 'spool');
      want(named);
    } else {
      // A system preset, typed for the P2S – with a nozzle, with another one, or with none –, for another printer
      // or without a printer: it stands for the filament, and the preset of that filament for the nozzle in the
      // printer is taken.
      const own = (named.includes(' @') ? named.slice(0, named.indexOf(' @')) : named).trim();
      if (own !== '') {
        const presets = presetsFor(own, nozzle, known);
        add(presets, 'spool');
        want(presets[0] ?? withNozzle(own, nozzle));
      }
    }
  }
  const byId = filament.filamentId ? ids.byId.get(filament.filamentId) : undefined;
  if (byId) {
    const presets = presetsFor(byId, nozzle, known);
    add(presets, 'filament_id');
    want(presets[0] ?? withNozzle(byId, nozzle));
  }
  const generic = genericName(filament.material, ids);
  const generics = presetsFor(generic, nozzle, known);
  // A generic preset the slot named itself stays its own choice: it is not added a second time.
  add(generics, 'material');
  // OrcaSlicer has no generic preset of this material for this nozzle, or the bridge cannot tell: its library's,
  // which is for every printer, at the end. (For a name it lacks OrcaSlicer takes that one by itself, too.)
  if (generics.length === 0 || known.size === 0) add([`${generic}${LIBRARY_SUFFIX}`], 'material');
  return { candidates, wanted, unverified, skipped };
}

/**
 * The spool's own filament preset as OrcaSlicer reads it (`in/filament.json`): a user preset that inherits
 * `inherits`, for the printer preset of the slicing. `version` is the one of the server's presets.
 */
export function spoolPreset(input: {
  inherits: string;
  filament: SlotFilament;
  /** The names of the printer preset (its own and its system preset's). */
  machines: readonly string[];
  version: string | null;
  /** Its number, where a print has several: OrcaSlicer knows a preset by its name. */
  number?: number;
}): Record<string, unknown> {
  const { inherits, filament, machines, version, number } = input;
  const range =
    filament.nozzleTempMin !== null &&
    filament.nozzleTempMax !== null &&
    filament.nozzleTempMin <= filament.nozzleTempMax;
  return {
    type: 'filament',
    from: 'User',
    name: number === undefined ? SPOOL_PRESET_NAME : `${SPOOL_PRESET_NAME} ${number}`,
    inherits,
    version: version ?? FALLBACK_PRESET_VERSION,
    ...(filament.filamentId ? { filament_id: filament.filamentId } : {}),
    ...(filament.colorHex ? { default_filament_colour: [filament.colorHex] } : {}),
    ...(range
      ? {
          nozzle_temperature_range_low: [String(filament.nozzleTempMin)],
          nozzle_temperature_range_high: [String(filament.nozzleTempMax)],
        }
      : {}),
    compatible_printers: [...machines],
  };
}
