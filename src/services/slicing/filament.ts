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
// Which preset it inherits, in this order (the plug-in's rules, `orca-plugin/`, without a catalog to look into):
//   1. `spool`        the preset named on the spool's filament type in the app (`slicer_preset`), unless a file of
//                     that name says it is for another material;
//   2. `filament_id`  the system preset of the slot's filament ID, from OrcaSlicer's own list of filament IDs;
//   3. `material`     the generic preset of the slot's material.
// System presets are packed inside OrcaSlicer, so the bridge cannot check that a name exists. A name OrcaSlicer does
// not know ends the slicing with `preset_invalid` – after one more try with the generic preset of rule 3.

import { readFile } from 'node:fs/promises';
import type { Slot } from '../../shared/slots.ts';
import type { SlicingFilament } from '../../shared/slicing.ts';
import { presetChain, type PresetLibrary } from './presets.ts';

/** How OrcaSlicer's system filament presets for the P2S with the 0.4 mm nozzle end. */
const P2S_FILAMENT_SUFFIX = ' @BBL P2S';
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

/** The generic system preset of a material: OrcaSlicer's own name for it, else `Generic <material>`. */
export function genericPreset(material: string, ids: FilamentIds): string {
  const base = ids.genericByMaterial.get(material) ?? `Generic ${material}`;
  return `${base}${P2S_FILAMENT_SUFFIX}`;
}

/**
 * The filament ID of a system preset by its name (`Generic PLA @BBL P2S` → `GFL99`), for a slot that names none: a
 * preset written without one leaves the file's filament without an ID.
 */
export function filamentIdOfPreset(preset: string, ids: FilamentIds): string | null {
  return ids.idByName.get(preset.split(' @', 1)[0]?.trim() ?? '') ?? null;
}

export type FilamentChoice = Pick<SlicingFilament, 'preset' | 'preset_source'>;

/**
 * The preset the spool's own preset inherits (rules at the top). `library` tells which names are files: such a name
 * is taken as it is, and refused when the file says it is for another material.
 */
export function chooseFilamentPreset(
  filament: SlotFilament,
  ids: FilamentIds,
  library: PresetLibrary,
): FilamentChoice {
  const named = filament.slicerPreset;
  if (named) {
    const file = library.filament.find((preset) => preset.name === named);
    if (file) {
      const type = presetChain(library, file).value('filament_type');
      const material = upper(
        Array.isArray(type) ? String(type[0] ?? '') : typeof type === 'string' ? type : null,
      );
      if (material === null || materialBases(filament.material).includes(material)) {
        return { preset: named, preset_source: 'spool' };
      }
    } else {
      // No file of that name: a system preset. Typed without its printer, it is the one for this printer.
      return {
        preset: named.includes(' @') ? named : `${named}${P2S_FILAMENT_SUFFIX}`,
        preset_source: 'spool',
      };
    }
  }
  const byId = filament.filamentId ? ids.byId.get(filament.filamentId) : undefined;
  if (byId) return { preset: `${byId}${P2S_FILAMENT_SUFFIX}`, preset_source: 'filament_id' };
  return { preset: genericPreset(filament.material, ids), preset_source: 'material' };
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
}): Record<string, unknown> {
  const { inherits, filament, machines, version } = input;
  const range =
    filament.nozzleTempMin !== null &&
    filament.nozzleTempMax !== null &&
    filament.nozzleTempMin <= filament.nozzleTempMax;
  return {
    type: 'filament',
    from: 'User',
    name: SPOOL_PRESET_NAME,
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
