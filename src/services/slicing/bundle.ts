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
// length before it (8 bytes, little endian). A preset stands there as its name, then the path of the file it was
// packed from (`filament/<file>.json`; `process/…` and `machine/…` for the others), then its settings, the printer
// presets it is for (`compatible_printers`) among them as such texts. This reads exactly that and nothing else: the
// names of the filament presets for the P2S and, per preset, the nozzles of the `Bambu Lab P2S <d> nozzle` texts up
// to the next preset of any kind. Checked against
// OrcaSlicer's source at tag v2.5.4 (2026-12-20): all 174 presets, each with exactly its printers – also the five
// whose name has a `/` and so differs from its file. A bundle in another form gives nothing, never something wrong:
// a text counts only with its length before it, and without presets the bridge goes by the names alone
// (`filament.ts`).

import { open } from 'node:fs/promises';

/** The nozzle diameters (mm) each of OrcaSlicer's filament presets for the P2S lists, by the preset's name. */
export type P2sFilamentPresets = ReadonlyMap<string, readonly number[]>;

export const NO_FILAMENT_PRESETS: P2sFilamentPresets = new Map();

/** The bundle of 2.5.4 is 2.4 MB; a file many times that is none the bridge reads into memory. */
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
/** A preset's name is short; the longest of 2.5.4 has 49 characters. */
const MAX_NAME_BYTES = 200;
const FILAMENT_PATH = Buffer.from('filament/', 'latin1');
/** The folders a bundle's presets were packed from; a preset ends where the next one of any kind begins. */
const PRESET_PATHS = [FILAMENT_PATH, Buffer.from('process/', 'latin1'), Buffer.from('machine/', 'latin1')];
const JSON_ENDING = Buffer.from('.json', 'latin1');
const PRINTER = /^Bambu Lab P2S (\d+(?:\.\d+)?) nozzle$/;
const PRINTER_START = Buffer.from('Bambu Lab P2S ', 'latin1');
/** `… @BBL P2S` and `… @BBL P2S 0.6 nozzle`: OrcaSlicer's filament presets for the P2S. */
const P2S_FILAMENT = / @BBL P2S(?: \d+(?:\.\d+)? nozzle)?$/;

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
 * The filament presets for the P2S in a profile bundle, each with the nozzles it is for. Pure; an empty map for
 * anything that is no such bundle.
 */
export function parseFilamentPresets(data: Buffer): P2sFilamentPresets {
  const marks = presetMarks(data);
  const presets = new Map<string, number[]>();
  marks.forEach((mark, index) => {
    if (!mark.filament || mark.name === null || !P2S_FILAMENT.test(mark.name)) return;
    // A preset reaches up to the next one of any kind – up to its name, which for a printer preset is such a text
    // itself.
    const until = marks[index + 1]?.start ?? data.length;
    const nozzles = new Set<number>();
    for (
      let at = data.indexOf(PRINTER_START, mark.end);
      at !== -1 && at < until;
      at = data.indexOf(PRINTER_START, at + 1)
    ) {
      const length = lengthBefore(data, at);
      if (length === null || at + length > until) continue;
      const nozzle = Number(PRINTER.exec(text(data, at, at + length) ?? '')?.[1]);
      if (Number.isFinite(nozzle) && nozzle > 0) nozzles.add(nozzle);
    }
    // A name that stands twice keeps what both say; 2.5.4 has none.
    presets.set(mark.name, [...new Set([...(presets.get(mark.name) ?? []), ...nozzles])].sort());
  });
  return presets;
}

/**
 * The presets of the bundle file; an empty map when the file is missing, too large, or cannot be read. Never
 * throws: without it the bridge chooses a filament preset by the names alone.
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
