// OrcaSlicer's filament presets for the P2S, read from its profile bundle. The bundles here are made up in the
// form the real one has (2.5.4: every text with its length before it, a preset as its name, its file's path and
// its settings); the real file is OrcaSlicer's and is not in the repository.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NO_FILAMENT_PRESETS,
  parseFilamentPresets,
  readFilamentPresets,
} from '../../src/services/slicing/bundle.ts';
import { filamentBundle, packedFilament, packedText, slicingDirs, type SlicingDirs } from './fixtures.ts';

const P2S = (nozzle: string) => `Bambu Lab P2S ${nozzle} nozzle`;

describe("the filament presets in OrcaSlicer's bundle", () => {
  it('are read with the nozzles each lists, whatever the name says of them', () => {
    const presets = parseFilamentPresets(
      filamentBundle([
        // For the 0.4 mm nozzle alone, without a nozzle in its name.
        ['Bambu PLA Basic @BBL P2S', [0.4]],
        ['Bambu PLA Basic @BBL P2S 0.2 nozzle', [0.2]],
        // The 0.4 mm one with the nozzle in its name.
        ['Bambu PETG Matte @BBL P2S 0.4 nozzle', [0.4]],
        // For three nozzles.
        ['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]],
        // Named for one nozzle, for two.
        ['Bambu ASA-CF @BBL P2S 0.6 nozzle', [0.6, 0.8]],
      ]),
    );

    expect([...presets]).toEqual([
      ['Bambu PLA Basic @BBL P2S', [0.4]],
      ['Bambu PLA Basic @BBL P2S 0.2 nozzle', [0.2]],
      ['Bambu PETG Matte @BBL P2S 0.4 nozzle', [0.4]],
      ['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]],
      ['Bambu ASA-CF @BBL P2S 0.6 nozzle', [0.6, 0.8]],
    ]);
  });

  it("take the preset's name, not its file's: a name with a slash", () => {
    const presets = parseFilamentPresets(
      Buffer.concat([
        packedFilament(
          'Bambu Support For PLA/PETG @BBL P2S',
          [P2S('0.4')],
          'Bambu Support For PLA-PETG @BBL P2S',
        ),
      ]),
    );

    expect([...presets.keys()]).toEqual(['Bambu Support For PLA/PETG @BBL P2S']);
  });

  it('are only those for the P2S, and only filament presets', () => {
    const presets = parseFilamentPresets(
      Buffer.concat([
        packedFilament('Bambu PLA Basic @BBL X1C', ['Bambu Lab X1 Carbon 0.4 nozzle']),
        packedFilament('Bambu PLA Basic @base', []),
        packedFilament('Bambu PLA Basic @BBL P2S', [P2S('0.4')]),
        // A process preset with its printer, and a printer preset, whose own name is such a text: neither is the
        // filament preset's before them.
        packedText('0.30mm Standard @BBL P2S 0.6 nozzle'),
        packedText('process/0.30mm Standard @BBL P2S 0.6 nozzle.json'),
        packedText(P2S('0.6')),
        packedText(P2S('0.8')),
        packedText('machine/Bambu Lab P2S 0.8 nozzle.json'),
        packedText(P2S('0.2')),
      ]),
    );

    expect([...presets]).toEqual([['Bambu PLA Basic @BBL P2S', [0.4]]]);
  });

  it("keep each preset's printers to itself: up to the next preset, and no other printer's", () => {
    const presets = parseFilamentPresets(
      Buffer.concat([
        packedFilament('Bambu PLA Tough @BBL P2S', [P2S('0.4'), 'Bambu Lab H2S 0.6 nozzle', P2S('0.8')]),
        packedFilament('Bambu TPU 85A @BBL P2S', [P2S('0.6')]),
        packedFilament('Generic PVA @BBL P2S', []),
      ]),
    );

    expect([...presets]).toEqual([
      ['Bambu PLA Tough @BBL P2S', [0.4, 0.8]],
      ['Bambu TPU 85A @BBL P2S', [0.6]],
      // A preset that lists no nozzle of the P2S is known, and is for none.
      ['Generic PVA @BBL P2S', []],
    ]);
  });

  it('count a text only with its length before it', () => {
    const plain = (text: string) => Buffer.from(text, 'utf8');
    const presets = parseFilamentPresets(
      Buffer.concat([
        // A path and a printer as they would stand inside some G-code or a note: no preset, no printer.
        plain('filament/Generic PLA @BBL P2S 0.2 nozzle.json'),
        packedFilament('Generic PLA @BBL P2S', [P2S('0.4')]),
        plain(P2S('0.6')),
        // A length that points beyond the end of the file.
        Buffer.from([0xff, 0, 0, 0, 0, 0, 0, 0]),
        plain(P2S('0.8')),
      ]),
    );

    expect([...presets]).toEqual([['Generic PLA @BBL P2S', [0.4]]]);
  });

  it('are none for anything that is no such bundle', () => {
    expect(parseFilamentPresets(Buffer.alloc(0)).size).toBe(0);
    expect(parseFilamentPresets(Buffer.from('{"name": "Generic PLA @BBL P2S"}')).size).toBe(0);
    expect(parseFilamentPresets(Buffer.from('filament/'.repeat(1000))).size).toBe(0);
    expect(parseFilamentPresets(Buffer.alloc(4096, 0xff)).size).toBe(0);
  });

  describe('from the file', () => {
    let dirs: SlicingDirs;
    beforeEach(() => {
      dirs = slicingDirs();
    });
    afterEach(() => dirs.remove());

    it('are read, and none when the file is missing or a folder', async () => {
      const file = dirs.slicer.systemPresetsFile;
      expect(await readFilamentPresets(file)).toBe(NO_FILAMENT_PRESETS);

      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, filamentBundle([['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]]]));
      expect([...(await readFilamentPresets(file))]).toEqual([['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]]]);

      expect(await readFilamentPresets(dirname(file))).toBe(NO_FILAMENT_PRESETS);
    });
  });
});
