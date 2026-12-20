// OrcaSlicer's filament presets for the P2S, read from its profile bundle. The bundles here are made up in the
// form the real one has (2.5.4 as the server's Linux build installs it: every text with its length before it, a
// table of the setting keys near the start, a preset as its name, its file's path and its own settings, each by the
// index of its key); the real file is OrcaSlicer's and is not in the repository.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  keyTable,
  NO_FILAMENT_PRESETS,
  parseFilamentPresets,
  plausibleFilamentPresets,
  readFilamentPresets,
} from '../../src/services/slicing/bundle.ts';
import {
  BUNDLE_KEYS,
  bundleHead,
  filamentBundle,
  packedFilament,
  packedList,
  packedSetting,
  packedText,
  slicingDirs,
  type SlicingDirs,
} from './fixtures.ts';

const P2S = (nozzle: string) => `Bambu Lab P2S ${nozzle} nozzle`;
/** The preset every reading must find, and for the 0.4 mm nozzle (`plausibleFilamentPresets`). */
const GENERIC_PLA = packedFilament('Generic PLA @BBL P2S', [P2S('0.4'), P2S('0.6'), P2S('0.8')]);
/** A bundle of the given parts, with its table of keys and the generic PLA preset. */
const bundle = (...parts: Buffer[]) => Buffer.concat([bundleHead(), GENERIC_PLA, ...parts]);
/** What a reading says, without the generic PLA preset every bundle here has. */
const read = (data: Buffer) =>
  [...parseFilamentPresets(data)].filter(([name]) => name !== 'Generic PLA @BBL P2S');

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
    const presets = read(
      bundle(
        packedFilament(
          'Bambu Support For PLA/PETG @BBL P2S',
          [P2S('0.4')],
          'Bambu Support For PLA-PETG @BBL P2S',
        ),
      ),
    );

    expect(presets).toEqual([['Bambu Support For PLA/PETG @BBL P2S', [0.4]]]);
  });

  it('are only those for the P2S, and only filament presets', () => {
    const presets = read(
      bundle(
        packedFilament('Bambu PLA Basic @BBL X1C', ['Bambu Lab X1 Carbon 0.4 nozzle']),
        packedFilament('Bambu PLA Basic @base', []),
        packedFilament('Bambu PLA Basic @BBL P2S', [P2S('0.4')]),
        // A process preset with its printer, and a printer preset, whose own name is such a text: neither is the
        // filament preset's before them.
        packedText('0.30mm Standard @BBL P2S 0.6 nozzle'),
        packedText('process/0.30mm Standard @BBL P2S 0.6 nozzle.json'),
        packedSetting('compatible_printers', packedList([P2S('0.6')])),
        packedText(P2S('0.8')),
        packedText('machine/Bambu Lab P2S 0.8 nozzle.json'),
        packedSetting('compatible_printers', packedList([P2S('0.2')])),
      ),
    );

    expect(presets).toEqual([['Bambu PLA Basic @BBL P2S', [0.4]]]);
  });

  it("keep each preset's printers to itself: up to the next preset, and no other printer's", () => {
    const presets = read(
      bundle(
        packedFilament('Bambu PLA Tough @BBL P2S', [P2S('0.4'), 'Bambu Lab H2S 0.6 nozzle', P2S('0.8')]),
        packedFilament('Bambu TPU 85A @BBL P2S', [P2S('0.6')]),
        packedFilament('Generic PVA @BBL P2S', []),
      ),
    );

    expect(presets).toEqual([
      ['Bambu PLA Tough @BBL P2S', [0.4, 0.8]],
      ['Bambu TPU 85A @BBL P2S', [0.6]],
      // A preset that lists no nozzle of the P2S is known, and is for none.
      ['Generic PVA @BBL P2S', []],
    ]);
  });

  it('read only its own compatible_printers: a printer named in any other setting counts for nothing', () => {
    const presets = read(
      bundle(
        packedFilament(
          'Bambu PLA Matte @BBL P2S',
          [P2S('0.4')],
          'Bambu PLA Matte @BBL P2S',
          // A list of printers of another key, and a printer's name as a plain value.
          [
            packedSetting('upward_compatible_machine', packedList([P2S('0.2'), P2S('0.6')])),
            packedSetting('compatible_printers_condition', packedText(P2S('0.8'))),
          ],
        ),
        // Another setting first, then `compatible_printers`.
        packedFilament('Bambu PLA Silk @BBL P2S 0.6 nozzle', null, 'Bambu PLA Silk @BBL P2S 0.6 nozzle', [
          packedSetting('upward_compatible_machine', packedList([P2S('0.2')])),
          packedSetting('compatible_printers', packedList([P2S('0.6'), P2S('0.8')])),
        ]),
        // One that does not set it itself is for none – not for what another setting names.
        packedFilament('Bambu PLA Wood @BBL P2S', null, 'Bambu PLA Wood @BBL P2S', [
          packedSetting('upward_compatible_machine', packedList([P2S('0.4')])),
        ]),
      ),
    );

    expect(presets).toEqual([
      ['Bambu PLA Matte @BBL P2S', [0.4]],
      ['Bambu PLA Silk @BBL P2S 0.6 nozzle', [0.6, 0.8]],
      ['Bambu PLA Wood @BBL P2S', []],
    ]);
  });

  it('count a text only with its length before it', () => {
    const plain = (text: string) => Buffer.from(text, 'utf8');
    const presets = read(
      bundle(
        // A path and a printer as they would stand inside some G-code or a note: no preset, no printer.
        plain('filament/Generic PETG @BBL P2S 0.2 nozzle.json'),
        packedFilament('Generic PETG @BBL P2S', [P2S('0.4')]),
        plain(P2S('0.6')),
        // A length that points beyond the end of the file.
        Buffer.from([0xff, 0, 0, 0, 0, 0, 0, 0]),
        plain(P2S('0.8')),
      ),
    );

    expect(presets).toEqual([['Generic PETG @BBL P2S', [0.4]]]);
  });

  it('find the table of keys near the start, the keys by their index', () => {
    expect(keyTable(bundle())).toEqual([...BUNDLE_KEYS]);
    // Some keys of 2.5.4 have capital letters (`required_nozzle_HRC`).
    expect(keyTable(bundle())?.indexOf('required_nozzle_HRC')).toBe(6);
    expect(keyTable(Buffer.concat([packedText('BBL'), packedText('2.8.0.16')]))).toBeNull();
  });

  it('are none without the table of keys, or without compatible_printers in it', () => {
    const presets = [GENERIC_PLA, packedFilament('Bambu PLA Basic @BBL P2S', [P2S('0.4')])];

    expect(parseFilamentPresets(Buffer.concat(presets))).toBe(NO_FILAMENT_PRESETS);
    const withoutKey = BUNDLE_KEYS.map((key) =>
      key === 'compatible_printers' ? 'compatible_filaments' : key,
    );
    expect(parseFilamentPresets(Buffer.concat([bundleHead(withoutKey), ...presets]))).toBe(
      NO_FILAMENT_PRESETS,
    );
  });

  it('are none when the reading makes no sense: a bundle in another form, read wrong', () => {
    // No generic PLA for the P2S at all, or not for the 0.4 mm nozzle.
    expect(
      parseFilamentPresets(
        Buffer.concat([bundleHead(), packedFilament('Bambu PLA Basic @BBL P2S', [P2S('0.4')])]),
      ),
    ).toBe(NO_FILAMENT_PRESETS);
    expect(
      parseFilamentPresets(
        Buffer.concat([bundleHead(), packedFilament('Generic PLA @BBL P2S', [P2S('0.6'), P2S('0.8')])]),
      ),
    ).toBe(NO_FILAMENT_PRESETS);
    // A preset whose name carries a nozzle it does not list.
    expect(
      parseFilamentPresets(bundle(packedFilament('Bambu PLA Basic @BBL P2S 0.6 nozzle', [P2S('0.2')]))),
    ).toBe(NO_FILAMENT_PRESETS);
    // One that names its nozzle and lists none of the P2S.
    expect(parseFilamentPresets(bundle(packedFilament('Bambu PLA Basic @BBL P2S 0.2 nozzle', [])))).toBe(
      NO_FILAMENT_PRESETS,
    );
  });

  it('check a reading by the generic PLA preset and by the nozzle each name carries', () => {
    const generic: [string, number[]] = ['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]];
    expect(plausibleFilamentPresets(new Map([generic]))).toBe(true);
    expect(
      plausibleFilamentPresets(new Map([generic, ['Bambu ASA-CF @BBL P2S 0.6 nozzle', [0.6, 0.8]]])),
    ).toBe(true);
    expect(plausibleFilamentPresets(new Map([generic, ['Bambu ASA @BBL P2S 0.8 nozzle', [0.6]]]))).toBe(
      false,
    );
    expect(plausibleFilamentPresets(new Map([['Generic PLA @BBL P2S', [0.6]]]))).toBe(false);
    expect(plausibleFilamentPresets(new Map())).toBe(false);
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
