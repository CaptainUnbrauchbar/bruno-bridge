// OrcaSlicer's own filament presets for the P2S, read from its installed profile bundle (AP-60). Read only, and no
// part of OrcaSlicer is in the bridge: this reads names out of a file of its installation, as `filament.ts` reads
// its list of filament IDs.
//
// Why the bridge needs them. A filament preset is for some nozzles of the printer and not for others, and the name
// only half says which: `Bambu PLA Basic @BBL P2S` is for the 0.4 mm nozzle alone, `Generic PLA @BBL P2S` for 0.4,
// 0.6 and 0.8 mm, `Bambu PETG Matte @BBL P2S 0.4 nozzle` carries the nozzle although it is the 0.4 mm one, and for
// the 0.2 mm nozzle many filaments have no preset at all. OrcaSlicer's command line does not help (2.5.4, tried):
// it slices with a filament preset that does not list the printer – `Generic PLA @BBL P2S` on a 0.2 mm nozzle runs
// at 12 instead of 1.6 mm³/s – and a `Generic …` name it does not have does not fail: it takes the library's
// `Generic … @System` instead, without a word. So "try the name and see" picks wrong presets; the bridge has to
// know which preset is for which nozzle.
//
// The bundle (`resources/profiles/BBL.opc`, the file the slicer's data folder gets as `system/BBL.opc`) packs the
// vendor's presets in a binary form of its own. Nothing in it is compressed, and every text is stored with its
// length before it (8 bytes, little endian). Read from the bundle of 2.5.4 as the server's Linux build installs it
// (2026-12-20):
//
//   - Near its start, after the vendor's name and version, a table of the setting keys: their number (8 bytes),
//     then each key as such a text. A setting is named by its index in this table (`compatible_printers` is 151).
//   - A preset stands as its name, then the path of the file it was packed from (`filament/<file>.json`;
//     `process/…` and `machine/…` for the others), then its own settings: their number (4 bytes), then per
//     setting the index of its key (2 bytes) and its value. A list of texts is its number of entries (8 bytes) and
//     the entries.
//
// This reads exactly that and nothing else: the names of the filament presets for the P2S and, per preset, the
// nozzles of the `Bambu Lab P2S <d> nozzle` entries of its own `compatible_printers` – no other setting, so a
// printer named anywhere else counts for nothing. And it believes the result only when it makes sense: `Generic PLA
// @BBL P2S` is there and for the 0.4 mm nozzle, and every preset whose name carries a nozzle is for that nozzle.
// A bundle in another form, or one read wrong, gives nothing, never something wrong: the bridge then goes by the
// names alone (`filament.ts`), which it only does in ways the names vouch for.

import { open } from 'node:fs/promises';

/** The nozzle diameters (mm) each of OrcaSlicer's filament presets for the P2S lists, by the preset's name. */
export type P2sFilamentPresets = ReadonlyMap<string, readonly number[]>;

export const NO_FILAMENT_PRESETS: P2sFilamentPresets = new Map();

/** The bundle of 2.5.4 is 2.4 MB; a file many times that is none the bridge reads into memory. */
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
/** A preset's name is short; the longest of 2.5.4 has 49 characters. */
const MAX_NAME_BYTES = 200;
/** The table of keys stands before the first preset; 2.5.4's begins at byte 51 and has 357 keys. */
const KEY_TABLE_SEARCH_BYTES = 1024 * 1024;
const MIN_KEYS = 8;
const MAX_KEYS = 10_000;
const MAX_KEY_BYTES = 100;
const KEY_NAME = /^[A-Za-z0-9_]+$/;
const COMPATIBLE_PRINTERS = 'compatible_printers';
/** A preset is for a few printers; 2.5.4's list at most a handful. */
const MAX_PRINTERS = 64;
const FILAMENT_PATH = Buffer.from('filament/', 'latin1');
/** The folders a bundle's presets were packed from; a preset ends where the next one of any kind begins. */
const PRESET_PATHS = [FILAMENT_PATH, Buffer.from('process/', 'latin1'), Buffer.from('machine/', 'latin1')];
const JSON_ENDING = Buffer.from('.json', 'latin1');
const PRINTER = /^Bambu Lab P2S (\d+(?:\.\d+)?) nozzle$/;
/** `… @BBL P2S` and `… @BBL P2S 0.6 nozzle`: OrcaSlicer's filament presets for the P2S. */
const P2S_FILAMENT = / @BBL P2S(?: \d+(?:\.\d+)? nozzle)?$/;
/** The nozzle a preset's name carries (`… @BBL P2S 0.6 nozzle`). */
const NAMED_NOZZLE = / @BBL P2S (\d+(?:\.\d+)?) nozzle$/;
/** A preset every bundle for the P2S has, and for the 0.4 mm nozzle: one the check of a reading looks for. */
const KNOWN_PRESET = 'Generic PLA @BBL P2S';
const KNOWN_NOZZLE = 0.4;

const sameDiameter = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** The length written before a text at `at`, if the eight bytes before it are a plausible one. */
function lengthBefore(data: Buffer, at: number): number | null {
  if (at < 8) return null;
  const length = data.readBigUInt64LE(at - 8);
  return length <= BigInt(MAX_NAME_BYTES * 2) ? Number(length) : null;
}

/** A text of printable characters, or `null`: a name never holds a control character. */
function text(data: Buffer, start: number, end: number): string | null {
  for (let at = start; at < end; at += 1) if ((data[at] as number) < 0x20) return null;
  return data.toString('utf8', start, end);
}

/** The text that ends at `end` with its length before it, and where that length begins; `null` when there is none. */
function textBefore(data: Buffer, end: number): { text: string; start: number } | null {
  for (let length = 1; length <= MAX_NAME_BYTES && end - length >= 8; length += 1) {
    if (lengthBefore(data, end - length) === length) {
      const found = text(data, end - length, end);
      if (found !== null) return { text: found, start: end - length - 8 };
    }
  }
  return null;
}

/** The text with its length before it that begins at `at`, and where it ends; `null` when there is none. */
function textAt(
  data: Buffer,
  at: number,
  limit: number,
  maxBytes: number,
): { text: string; end: number } | null {
  if (at + 8 > limit) return null;
  const length = data.readBigUInt64LE(at);
  if (length < 1n || length > BigInt(maxBytes)) return null;
  const end = at + 8 + Number(length);
  if (end > limit) return null;
  const found = text(data, at + 8, end);
  return found === null ? null : { text: found, end };
}

/** A count (8 bytes) at `at` and that many texts after it, all before `limit`; `null` for anything else. */
function textsAt(
  data: Buffer,
  at: number,
  limit: number,
  bounds: { min: number; max: number; maxBytes: number },
): string[] | null {
  if (at + 8 > limit) return null;
  const count = data.readBigUInt64LE(at);
  if (count < BigInt(bounds.min) || count > BigInt(bounds.max)) return null;
  const texts: string[] = [];
  let next = at + 8;
  for (let index = 0; index < Number(count); index += 1) {
    const found = textAt(data, next, limit, bounds.maxBytes);
    if (!found) return null;
    texts.push(found.text);
    next = found.end;
  }
  return texts;
}

/** The table of setting keys near the bundle's start: the first run of key names with their number before them. */
export function keyTable(data: Buffer): string[] | null {
  const limit = Math.min(data.length, KEY_TABLE_SEARCH_BYTES);
  for (let at = 0; at + 8 <= limit; at += 1) {
    const keys = textsAt(data, at, data.length, { min: MIN_KEYS, max: MAX_KEYS, maxBytes: MAX_KEY_BYTES });
    if (keys && keys.every((key) => KEY_NAME.test(key))) return keys;
  }
  return null;
}

type Mark = {
  filament: boolean;
  /** Where the preset begins: at its name, or at its path when no name stands before it. */
  start: number;
  /** Where its path ends and its settings begin. */
  end: number;
  name: string | null;
};

/** Every preset of the bundle by the path of its file (`filament/…`, `process/…`, `machine/…`), in the file's order. */
function presetMarks(data: Buffer): Mark[] {
  const marks: Mark[] = [];
  for (const kind of PRESET_PATHS) {
    for (let at = data.indexOf(kind); at !== -1; at = data.indexOf(kind, at + 1)) {
      const length = lengthBefore(data, at);
      if (length === null || length <= kind.length + JSON_ENDING.length || at + length > data.length)
        continue;
      const end = at + length;
      if (!data.subarray(end - JSON_ENDING.length, end).equals(JSON_ENDING)) continue;
      if (text(data, at, end) === null) continue;
      // The preset's name is the text right before its path (and that path's length).
      const name = textBefore(data, at - 8);
      marks.push({
        filament: kind === FILAMENT_PATH,
        start: name?.start ?? at - 8,
        end,
        name: name?.text ?? null,
      });
    }
  }
  return marks.sort((a, b) => a.start - b.start);
}

/**
 * The entries of a preset's own `compatible_printers`: the key's index (2 bytes) followed by a list of texts, the
 * first such place between the end of the preset's path and the next preset. `[]` for a preset that does not set
 * it itself.
 */
function compatiblePrinters(data: Buffer, key: Buffer, from: number, until: number): string[] {
  for (
    let at = data.indexOf(key, from);
    at !== -1 && at + key.length + 8 <= until;
    at = data.indexOf(key, at + 1)
  ) {
    const printers = textsAt(data, at + key.length, until, {
      min: 1,
      max: MAX_PRINTERS,
      maxBytes: MAX_NAME_BYTES,
    });
    if (printers) return printers;
  }
  return [];
}

/**
 * Whether a reading of the bundle makes sense: `Generic PLA @BBL P2S` is there and for the 0.4 mm nozzle, and every
 * preset whose name carries a nozzle is for that nozzle. A reading that fails it is a bundle in a form this does not
 * know, read wrong.
 */
export function plausibleFilamentPresets(presets: P2sFilamentPresets): boolean {
  if (!presets.get(KNOWN_PRESET)?.some((diameter) => sameDiameter(diameter, KNOWN_NOZZLE))) return false;
  for (const [name, nozzles] of presets) {
    const named = Number(NAMED_NOZZLE.exec(name)?.[1]);
    if (Number.isFinite(named) && !nozzles.some((diameter) => sameDiameter(diameter, named))) return false;
  }
  return true;
}

/**
 * The filament presets for the P2S in a profile bundle, each with the nozzles its own `compatible_printers` lists.
 * Pure; an empty map for anything that is no such bundle, and for a reading that does not make sense
 * (`plausibleFilamentPresets`).
 */
export function parseFilamentPresets(data: Buffer): P2sFilamentPresets {
  const keys = keyTable(data);
  const index = keys?.indexOf(COMPATIBLE_PRINTERS) ?? -1;
  if (index < 0 || index > 0xffff) return NO_FILAMENT_PRESETS;
  const key = Buffer.alloc(2);
  key.writeUInt16LE(index);

  const marks = presetMarks(data);
  const presets = new Map<string, number[]>();
  marks.forEach((mark, at) => {
    if (!mark.filament || mark.name === null || !P2S_FILAMENT.test(mark.name)) return;
    // A preset's settings reach up to the next preset of any kind.
    const until = marks[at + 1]?.start ?? data.length;
    const nozzles = new Set<number>();
    for (const printer of compatiblePrinters(data, key, mark.end, until)) {
      const nozzle = Number(PRINTER.exec(printer)?.[1]);
      if (Number.isFinite(nozzle) && nozzle > 0) nozzles.add(nozzle);
    }
    // A name that stands twice keeps what both say; 2.5.4 has none.
    presets.set(mark.name, [...new Set([...(presets.get(mark.name) ?? []), ...nozzles])].sort());
  });
  return plausibleFilamentPresets(presets) ? presets : NO_FILAMENT_PRESETS;
}

/**
 * The presets of the bundle file; an empty map when the file is missing, too large, cannot be read or is read to
 * nothing that makes sense. Never throws: without it the bridge chooses a filament preset by the names alone.
 */
export async function readFilamentPresets(file: string): Promise<P2sFilamentPresets> {
  let handle;
  try {
    handle = await open(file, 'r');
    const { size } = await handle.stat();
    if (size > MAX_BUNDLE_BYTES) return NO_FILAMENT_PRESETS;
    return parseFilamentPresets(await handle.readFile());
  } catch {
    return NO_FILAMENT_PRESETS;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
