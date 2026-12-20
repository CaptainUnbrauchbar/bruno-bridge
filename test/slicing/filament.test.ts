import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NO_FILAMENT_PRESETS, type P2sFilamentPresets } from '../../src/services/slicing/bundle.ts';
import {
  filamentIdOfPreset,
  genericName,
  NO_FILAMENT_IDS,
  parseFilamentIds,
  planFilamentPresets,
  readFilamentIds,
  slotFilament,
  spoolPreset,
  type SlotFilament,
} from '../../src/services/slicing/filament.ts';
import { readPresetLibrary, type Nozzle, type PresetLibrary } from '../../src/services/slicing/presets.ts';
import {
  SERVER_MACHINE,
  serverMachine,
  slicingDirs,
  slot,
  spool,
  SYSTEM_MACHINE,
  writeFilamentIds,
  writePreset,
  writeServerPresets,
  type SlicingDirs,
} from './fixtures.ts';

const NO_PRESETS: PresetLibrary = { machine: [], process: [], filament: [] };

const filament = (overrides: Partial<SlotFilament> = {}): SlotFilament => ({
  material: 'PLA',
  filamentId: 'GFA00',
  colorHex: '#FFFFFF',
  nozzleTempMin: 190,
  nozzleTempMax: 230,
  spoolId: null,
  slicerPreset: null,
  ...overrides,
});

describe('what is in a slot', () => {
  it('is what the printer reports, without an assigned spool', () => {
    expect(slotFilament(slot())).toEqual({
      material: 'PLA',
      filamentId: 'GFA00',
      colorHex: '#FFFFFF',
      nozzleTempMin: 190,
      nozzleTempMax: 230,
      spoolId: null,
      slicerPreset: null,
    });
  });

  it("takes the preset and the id of the assigned spool, and the printer's values for the rest", () => {
    const assigned = spool({ id: 12, color_hex: '#101010', slicer_preset: ' Sunlu PLA+ @BBL P2S ' });

    expect(slotFilament(slot({ spool: assigned }))).toMatchObject({
      colorHex: '#FFFFFF',
      spoolId: 12,
      slicerPreset: 'Sunlu PLA+ @BBL P2S',
    });
  });

  it('fills in from the spool what the slot does not say', () => {
    const reported = { ...slot().reported!, tray_info_idx: null, color_hex: '00000000' };
    const bare = slot({
      reported: { ...reported, nozzle_temp_min: 0, nozzle_temp_max: 0 },
      spool: spool({
        color_hex: '#FFAA00',
        filament_id: 'GFL99',
        nozzle_temp_min: 200,
        nozzle_temp_max: 220,
      }),
    });

    expect(slotFilament(bare)).toMatchObject({
      filamentId: 'GFL99',
      colorHex: '#FFAA00',
      nozzleTempMin: 200,
      nozzleTempMax: 220,
    });
  });

  it('ignores an assigned spool of another material: the assignment is stale', () => {
    const stale = slot({ spool: spool({ material: 'PETG', slicer_preset: 'eSUN PETG @BBL P2S' }) });

    expect(slotFilament(stale)).toMatchObject({ material: 'PLA', spoolId: null, slicerPreset: null });
  });

  it('goes by the spool alone for the external holder, which reports nothing until it is set', () => {
    const holder = slot({
      ams_id: 255,
      tray_id: 254,
      external: true,
      present: null,
      state: null,
      reported: null,
      spool: spool({ material: 'petg', color_hex: '#1a1a1a', filament_id: 'GFG99' }),
    });

    expect(slotFilament(holder)).toMatchObject({
      material: 'PETG',
      colorHex: '#1A1A1A',
      filamentId: 'GFG99',
    });
  });

  it('says why a slot cannot be sliced for', () => {
    expect(slotFilament(slot({ present: false }))).toBe('empty');
    expect(slotFilament(slot({ reported: null }))).toBe('material_unknown');
    expect(slotFilament(slot({ reported: { ...slot().reported!, tray_type: ' ' } }))).toBe(
      'material_unknown',
    );
  });
});

describe("OrcaSlicer's list of filament IDs", () => {
  let dirs: SlicingDirs;
  beforeEach(() => {
    dirs = slicingDirs();
  });
  afterEach(() => dirs.remove());

  it('names the system preset of a filament ID, the generic one of a material, and the ID of a preset', async () => {
    writeFilamentIds(dirs.slicer.filamentIdsFile);

    const ids = await readFilamentIds(dirs.slicer.filamentIdsFile);

    expect(ids.byId.get('GFG97')).toBe('Generic PCTG');
    expect(ids.genericByMaterial.get('TPU-AMS')).toBe('Generic TPU for AMS');
    expect(ids.genericByMaterial.has('PCTG')).toBe(true);
    expect(filamentIdOfPreset('Generic PLA @BBL P2S', ids)).toBe('GFL99');
    expect(filamentIdOfPreset('My own PLA', ids)).toBeNull();
  });

  it('is empty for a file that is missing or no JSON, and skips entries it cannot read', async () => {
    expect(await readFilamentIds(dirs.slicer.filamentIdsFile)).toBe(NO_FILAMENT_IDS);
    expect(parseFilamentIds('not json').byId.size).toBe(0);
    const partial = parseFilamentIds(
      JSON.stringify({
        filaments: { a: { bambu_id: 'GFL99', name: 'Generic PLA' }, b: { name: 'No id' }, c: 7 },
      }),
    );
    expect([...partial.byId]).toEqual([['GFL99', 'Generic PLA']]);
  });

  it('takes of two entries for one ID always the same one', () => {
    const text = (first: string, second: string) =>
      JSON.stringify({
        filaments: { x: { bambu_id: 'GFX00', name: first }, y: { bambu_id: 'GFX00', name: second } },
      });

    expect(parseFilamentIds(text('B preset', 'A preset')).byId.get('GFX00')).toBe('A preset');
    expect(parseFilamentIds(text('A preset', 'B preset')).byId.get('GFX00')).toBe('A preset');
  });
});

describe('the presets a spool is sliced with', () => {
  const ids = parseFilamentIds(
    JSON.stringify({
      filaments: {
        a: { bambu_id: 'GFA00', vendor: 'Bambu Lab', type: 'PLA', name: 'Bambu PLA Basic' },
        b: { bambu_id: 'GFU98', vendor: 'Generic', type: 'TPU-AMS', name: 'Generic TPU for AMS' },
        c: { bambu_id: 'GFG03', vendor: 'Bambu Lab', type: 'PETG', name: 'Bambu PETG Matte' },
        d: { bambu_id: 'GFA08', vendor: 'Bambu Lab', type: 'PLA', name: 'Bambu PLA Sparkle' },
        e: { bambu_id: 'GFL99', vendor: 'Generic', type: 'PLA', name: 'Generic PLA' },
        f: { bambu_id: 'GFG97', vendor: 'Generic', type: 'PCTG', name: 'Generic PCTG' },
        g: { bambu_id: 'GFB51', vendor: 'Bambu Lab', type: 'ASA-CF', name: 'Bambu ASA-CF' },
        h: { bambu_id: 'GFG96', vendor: 'Generic', type: 'PETG', name: 'Generic PETG HF' },
        i: { bambu_id: 'GFG99', vendor: 'Generic', type: 'PETG', name: 'Generic PETG' },
      },
    }),
  );
  /**
   * Some of OrcaSlicer 2.5.4's filament presets for the P2S with the nozzles each lists, as its bundle says: a
   * preset without a nozzle in its name for 0.4 mm alone, for three nozzles, or for two of the others; one that
   * carries the nozzle although it is the 0.4 mm one; one named for 0.6 mm that is for 0.8 mm as well; filaments
   * without any preset for 0.2 mm.
   */
  const KNOWN: P2sFilamentPresets = new Map([
    ['Bambu PLA Basic @BBL P2S', [0.4]],
    ['Bambu PLA Basic @BBL P2S 0.2 nozzle', [0.2]],
    ['Bambu PLA Basic @BBL P2S 0.6 nozzle', [0.6]],
    ['Bambu PLA Basic @BBL P2S 0.8 nozzle', [0.8]],
    ['Bambu PETG Matte @BBL P2S 0.2 nozzle', [0.2]],
    ['Bambu PETG Matte @BBL P2S 0.4 nozzle', [0.4]],
    ['Bambu PETG Matte @BBL P2S 0.6 nozzle', [0.6]],
    ['Bambu PETG Matte @BBL P2S 0.8 nozzle', [0.8]],
    ['Bambu PLA Sparkle @BBL P2S', [0.4]],
    ['Bambu PLA Sparkle @BBL P2S 0.6 nozzle', [0.6]],
    ['Bambu PLA Sparkle @BBL P2S 0.8 nozzle', [0.8]],
    ['Bambu ASA-CF @BBL P2S 0.4 nozzle', [0.4]],
    ['Bambu ASA-CF @BBL P2S 0.6 nozzle', [0.6, 0.8]],
    ['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]],
    ['Generic PLA @BBL P2S 0.2 nozzle', [0.2]],
    ['Generic PETG @BBL P2S', [0.4, 0.6, 0.8]],
    ['Generic PETG @BBL P2S 0.2 nozzle', [0.2]],
    ['Generic PETG HF @BBL P2S', [0.6, 0.8]],
    ['Generic PETG HF @BBL P2S 0.2 nozzle', [0.2]],
    ['Generic PETG HF @BBL P2S 0.4 nozzle', [0.4]],
    ['Generic PCTG @BBL P2S', [0.4, 0.6, 0.8]],
    ['Generic TPU for AMS @BBL P2S', [0.4, 0.6, 0.8]],
  ]);
  const nozzle = (diameter: number, flow: Nozzle['flow'] = 'standard'): Nozzle => ({ diameter, flow });
  const plan = (
    slot: Partial<SlotFilament>,
    diameter = 0.4,
    known: P2sFilamentPresets = KNOWN,
    library = NO_PRESETS,
  ) => planFilamentPresets({ filament: filament(slot), ids, library, nozzle: nozzle(diameter), known });
  const names = (slot: Partial<SlotFilament>, diameter = 0.4, known: P2sFilamentPresets = KNOWN) =>
    plan(slot, diameter, known).candidates.map((candidate) => candidate.preset);

  describe("by OrcaSlicer's own presets for the nozzle", () => {
    it.each([
      // The preset of the slot's filament ID, then the generic one of its material: each the one for the nozzle.
      [0.2, ['Bambu PLA Basic @BBL P2S 0.2 nozzle', 'Generic PLA @BBL P2S 0.2 nozzle']],
      [0.4, ['Bambu PLA Basic @BBL P2S', 'Generic PLA @BBL P2S']],
      [0.6, ['Bambu PLA Basic @BBL P2S 0.6 nozzle', 'Generic PLA @BBL P2S']],
      [0.8, ['Bambu PLA Basic @BBL P2S 0.8 nozzle', 'Generic PLA @BBL P2S']],
    ])('takes for the %s mm nozzle the presets that list it', (diameter, presets) => {
      expect(plan({}, diameter)).toEqual({
        candidates: [
          { preset: presets[0], preset_source: 'filament_id' },
          { preset: presets[1], preset_source: 'material' },
        ],
        wanted: presets[0],
        unverified: [],
        skipped: null,
      });
    });

    it('finds the preset that carries the 0.4 mm nozzle in its name: Bambu PETG Matte', () => {
      // On the server a spool of GFG03 fell back to the generic preset: `Bambu PETG Matte @BBL P2S` does not exist.
      expect(names({ material: 'PETG', filamentId: 'GFG03' })).toEqual([
        'Bambu PETG Matte @BBL P2S 0.4 nozzle',
        'Generic PETG @BBL P2S',
      ]);
    });

    it('is the same for a standard and a high-flow nozzle: the preset holds the values of both', () => {
      const of = (flow: Nozzle['flow']) =>
        planFilamentPresets({
          filament: filament(),
          ids,
          library: NO_PRESETS,
          nozzle: nozzle(0.8, flow),
          known: KNOWN,
        });

      expect(of('high_flow')).toEqual(of('standard'));
    });

    it("takes the preset named on the spool's filament type for the nozzle, however it was typed", () => {
      for (const typed of [
        'Bambu PETG Matte',
        'Bambu PETG Matte @BBL P2S',
        'Bambu PETG Matte @BBL P2S 0.4 nozzle',
        'Bambu PETG Matte @BBL P2S 0.8 nozzle',
        // For another printer, or OrcaSlicer's base preset: it stands for the filament all the same.
        'Bambu PETG Matte @BBL X1C',
        'Bambu PETG Matte @base',
      ]) {
        expect(plan({ material: 'PETG', filamentId: null, slicerPreset: typed }, 0.6)).toEqual({
          candidates: [
            { preset: 'Bambu PETG Matte @BBL P2S 0.6 nozzle', preset_source: 'spool' },
            { preset: 'Generic PETG @BBL P2S', preset_source: 'material' },
          ],
          wanted: 'Bambu PETG Matte @BBL P2S 0.6 nozzle',
          unverified: [],
          skipped: null,
        });
      }
    });

    it('takes the named preset before the one of the filament ID, and each once', () => {
      expect(plan({ slicerPreset: 'Bambu PLA Sparkle' }).candidates).toEqual([
        { preset: 'Bambu PLA Sparkle @BBL P2S', preset_source: 'spool' },
        { preset: 'Bambu PLA Basic @BBL P2S', preset_source: 'filament_id' },
        { preset: 'Generic PLA @BBL P2S', preset_source: 'material' },
      ]);
      // A generic preset the slot names itself is its own choice, not a fallback.
      expect(plan({ filamentId: 'GFL99' })).toEqual({
        candidates: [{ preset: 'Generic PLA @BBL P2S', preset_source: 'filament_id' }],
        wanted: 'Generic PLA @BBL P2S',
        unverified: [],
        skipped: null,
      });
    });

    it('goes on to the generic preset for a filament OrcaSlicer has no preset of for this nozzle', () => {
      // No Sparkle for the 0.2 mm nozzle: never the 0.4 mm preset in its place.
      expect(plan({ filamentId: 'GFA08' }, 0.2)).toEqual({
        candidates: [{ preset: 'Generic PLA @BBL P2S 0.2 nozzle', preset_source: 'material' }],
        wanted: 'Bambu PLA Sparkle @BBL P2S 0.2 nozzle',
        unverified: [],
        skipped: null,
      });
      // A name typed for a filament OrcaSlicer does not have at all, for the P2S or for another printer.
      for (const typed of ['Sunlu PLA+ @BBL P2S', 'Sunlu PLA+ @BBL X1C']) {
        expect(names({ filamentId: null, slicerPreset: typed })).toEqual(['Generic PLA @BBL P2S']);
      }
    });

    it('takes a preset that lists the nozzle whatever its name says of it', () => {
      // OrcaSlicer's preset of ASA-CF for the 0.8 mm nozzle is the one named for 0.6 mm.
      expect(names({ material: 'ASA-CF', filamentId: 'GFB51' }, 0.8)[0]).toBe(
        'Bambu ASA-CF @BBL P2S 0.6 nozzle',
      );
      // And the generic PETG HF without a nozzle in its name is for 0.6 and 0.8 mm, not for 0.4 mm.
      expect(names({ material: 'PETG', filamentId: 'GFG96' }, 0.4)).toEqual([
        'Generic PETG HF @BBL P2S 0.4 nozzle',
        'Generic PETG @BBL P2S',
      ]);
      expect(names({ material: 'PETG', filamentId: 'GFG96' }, 0.8)).toEqual([
        'Generic PETG HF @BBL P2S',
        'Generic PETG @BBL P2S',
      ]);
    });

    it("ends at the library's preset, which is for every printer, where the P2S has no generic one", () => {
      // PCTG has no preset for the 0.2 mm nozzle: what OrcaSlicer offers on the desktop then.
      expect(plan({ material: 'PCTG', filamentId: 'GFG97' }, 0.2)).toEqual({
        candidates: [{ preset: 'Generic PCTG @System', preset_source: 'material' }],
        wanted: 'Generic PCTG @BBL P2S 0.2 nozzle',
        unverified: [],
        skipped: null,
      });
      // A material OrcaSlicer's list does not name: `Generic <material>`.
      expect(plan({ material: 'PA6-GF', filamentId: null })).toEqual({
        candidates: [{ preset: 'Generic PA6-GF @System', preset_source: 'material' }],
        wanted: null,
        unverified: [],
        skipped: null,
      });
      expect(names({ material: 'TPU-AMS', filamentId: null })).toEqual(['Generic TPU for AMS @BBL P2S']);
    });

    it('takes a name of the library as it is: that preset is for every printer', () => {
      expect(plan({ filamentId: null, slicerPreset: 'Generic PLA Matte @System' }, 0.6)).toEqual({
        candidates: [
          { preset: 'Generic PLA Matte @System', preset_source: 'spool' },
          { preset: 'Generic PLA @BBL P2S', preset_source: 'material' },
        ],
        wanted: 'Generic PLA Matte @System',
        unverified: [],
        skipped: null,
      });
    });
  });

  describe("without OrcaSlicer's bundle, by the names alone", () => {
    it("tries the owner's order: with the nozzle, then without, then the generic preset the same way", () => {
      expect(plan({ material: 'PETG', filamentId: 'GFG03' }, 0.4, NO_FILAMENT_PRESETS)).toEqual({
        candidates: [
          { preset: 'Bambu PETG Matte @BBL P2S 0.4 nozzle', preset_source: 'filament_id' },
          { preset: 'Bambu PETG Matte @BBL P2S', preset_source: 'filament_id' },
          { preset: 'Generic PETG @BBL P2S 0.4 nozzle', preset_source: 'material' },
          { preset: 'Generic PETG @BBL P2S', preset_source: 'material' },
          // The library's, which is for every printer, in case OrcaSlicer has none of these.
          { preset: 'Generic PETG @System', preset_source: 'material' },
        ],
        wanted: 'Bambu PETG Matte @BBL P2S 0.4 nozzle',
        unverified: [],
        skipped: null,
      });
    });

    it('never takes a name without a nozzle for another nozzle than 0.4 mm: it may be the 0.4 mm preset alone', () => {
      expect(plan({}, 0.6, NO_FILAMENT_PRESETS)).toEqual({
        candidates: [
          { preset: 'Bambu PLA Basic @BBL P2S 0.6 nozzle', preset_source: 'filament_id' },
          { preset: 'Generic PLA @BBL P2S 0.6 nozzle', preset_source: 'material' },
          { preset: 'Generic PLA @System', preset_source: 'material' },
        ],
        wanted: 'Bambu PLA Basic @BBL P2S 0.6 nozzle',
        unverified: [],
        skipped: null,
      });
      // Nor for a name typed without a nozzle, or with another one.
      for (const typed of ['Bambu PLA Matte @BBL P2S', 'Bambu PLA Matte @BBL P2S 0.4 nozzle']) {
        expect(names({ filamentId: null, slicerPreset: typed }, 0.2, NO_FILAMENT_PRESETS)).toEqual([
          'Bambu PLA Matte @BBL P2S 0.2 nozzle',
          'Generic PLA @BBL P2S 0.2 nozzle',
          'Generic PLA @System',
        ]);
      }
    });

    it('goes by the material alone for a slot that names nothing else, without a fallback to tell', () => {
      expect(plan({ filamentId: 'GFX99' }, 0.6, NO_FILAMENT_PRESETS)).toEqual({
        candidates: [
          { preset: 'Generic PLA @BBL P2S 0.6 nozzle', preset_source: 'material' },
          { preset: 'Generic PLA @System', preset_source: 'material' },
        ],
        wanted: null,
        unverified: [],
        skipped: null,
      });
      expect(genericName('TPU-AMS', ids)).toBe('Generic TPU for AMS');
      expect(genericName('PETG', NO_FILAMENT_IDS)).toBe('Generic PETG');
    });

    it('puts the printer of this server to a name typed without one', () => {
      expect(names({ filamentId: null, slicerPreset: 'Bambu PLA Matte' }, 0.4, NO_FILAMENT_PRESETS)).toEqual([
        'Bambu PLA Matte @BBL P2S 0.4 nozzle',
        'Bambu PLA Matte @BBL P2S',
        'Generic PLA @BBL P2S 0.4 nozzle',
        'Generic PLA @BBL P2S',
        'Generic PLA @System',
      ]);
    });
  });

  describe('with preset files', () => {
    let dirs: SlicingDirs;
    beforeEach(() => {
      dirs = slicingDirs();
      writeServerPresets(dirs.slicer.baseDir);
      const user = dirs.slicer.profilesDir;
      writePreset(user, 'filament', 'My PETG base', { filament_type: ['PETG'] }, 'base');
      writePreset(user, 'filament', 'My PETG', { inherits: 'My PETG base' });
      writePreset(user, 'filament', 'My tuned PLA', { inherits: 'Bambu PLA Basic @BBL P2S' });
      writePreset(user, 'filament', 'My 0.6 PLA', {
        inherits: 'Bambu PLA Basic @BBL P2S 0.6 nozzle',
      });
      // What the desktop writes when a preset is saved for one printer: the printers it is for.
      writePreset(user, 'machine', 'My P2S 0.8', { inherits: 'Bambu Lab P2S 0.8 nozzle' });
      writePreset(user, 'filament', 'My PLA for 0.8', {
        inherits: 'Bambu PLA Basic @BBL P2S',
        compatible_printers: ['My P2S 0.8'],
      });
      writePreset(user, 'filament', 'My PLA for the server', {
        inherits: 'Generic PLA @System',
        compatible_printers: [serverMachine('0.6', true)],
      });
      writePreset(user, 'filament', 'My PLA for an X1C', {
        compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle'],
      });
    });
    afterEach(() => dirs.remove());

    it('takes a preset of the desktop by its name where it is for the nozzle', async () => {
      const library = await readPresetLibrary(dirs.slicer);

      expect(plan({ slicerPreset: 'My tuned PLA' }, 0.4, KNOWN, library)).toEqual({
        candidates: [
          { preset: 'My tuned PLA', preset_source: 'spool' },
          { preset: 'Bambu PLA Basic @BBL P2S', preset_source: 'filament_id' },
          { preset: 'Generic PLA @BBL P2S', preset_source: 'material' },
        ],
        wanted: 'My tuned PLA',
        unverified: [],
        skipped: null,
      });
      expect(plan({ slicerPreset: 'My 0.6 PLA' }, 0.6, KNOWN, library).candidates[0]).toEqual({
        preset: 'My 0.6 PLA',
        preset_source: 'spool',
      });
    });

    it('goes by the printers its files list, which say more than what it inherits', async () => {
      const library = await readPresetLibrary(dirs.slicer);
      const first = (preset: string, diameter: number) =>
        plan({ slicerPreset: preset }, diameter, KNOWN, library).candidates[0]?.preset;

      // A printer preset of the desktop, by the system preset it builds on.
      expect(first('My PLA for 0.8', 0.8)).toBe('My PLA for 0.8');
      expect(first('My PLA for 0.8', 0.4)).toBe('Bambu PLA Basic @BBL P2S');
      // One of the server's, whatever its flow.
      expect(first('My PLA for the server', 0.6)).toBe('My PLA for the server');
      expect(first('My PLA for the server', 0.8)).toBe('Bambu PLA Basic @BBL P2S 0.8 nozzle');
      // Another printer's alone: never this one's.
      expect(first('My PLA for an X1C', 0.4)).toBe('Bambu PLA Basic @BBL P2S');
    });

    it("leaves out the spool's preset for another nozzle, and says so", async () => {
      const library = await readPresetLibrary(dirs.slicer);

      // It builds on the 0.4 mm preset, which OrcaSlicer's bundle lists for nothing else.
      expect(plan({ slicerPreset: 'My tuned PLA' }, 0.6, KNOWN, library)).toEqual({
        candidates: [
          { preset: 'Bambu PLA Basic @BBL P2S 0.6 nozzle', preset_source: 'filament_id' },
          { preset: 'Generic PLA @BBL P2S', preset_source: 'material' },
        ],
        wanted: 'My tuned PLA',
        unverified: [],
        skipped: 'My tuned PLA',
      });
      expect(plan({ slicerPreset: 'My 0.6 PLA' }, 0.2, KNOWN, library).skipped).toBe('My 0.6 PLA');
    });

    it('takes a preset whose nozzle cannot be told, and marks it for a warning', async () => {
      const library = await readPresetLibrary(dirs.slicer);

      // It lists no printer and builds on no preset the bridge knows.
      expect(
        plan({ material: 'PETG', filamentId: null, slicerPreset: 'My PETG' }, 0.4, KNOWN, library),
      ).toEqual({
        candidates: [
          { preset: 'My PETG', preset_source: 'spool' },
          { preset: 'Generic PETG @BBL P2S', preset_source: 'material' },
        ],
        wanted: 'My PETG',
        unverified: ['My PETG'],
        skipped: null,
      });
      // Without the bundle a name without a nozzle may be the 0.4 mm preset alone, or one for more nozzles.
      const unread = plan({ slicerPreset: 'My tuned PLA' }, 0.6, NO_FILAMENT_PRESETS, library);
      expect(unread.candidates[0]).toEqual({ preset: 'My tuned PLA', preset_source: 'spool' });
      expect(unread.unverified).toEqual(['My tuned PLA']);
      // A name that carries the nozzle says it.
      const named = plan({ slicerPreset: 'My 0.6 PLA' }, 0.6, NO_FILAMENT_PRESETS, library);
      expect(named.unverified).toEqual([]);
      expect(plan({ slicerPreset: 'My 0.6 PLA' }, 0.8, NO_FILAMENT_PRESETS, library).skipped).toBe(
        'My 0.6 PLA',
      );
    });

    it('refuses a named preset whose files say another material, and goes on by the filament ID', async () => {
      const library = await readPresetLibrary(dirs.slicer);

      expect(plan({ slicerPreset: 'My PETG' }, 0.4, KNOWN, library)).toEqual({
        candidates: [
          { preset: 'Bambu PLA Basic @BBL P2S', preset_source: 'filament_id' },
          { preset: 'Generic PLA @BBL P2S', preset_source: 'material' },
        ],
        wanted: 'Bambu PLA Basic @BBL P2S',
        unverified: [],
        skipped: null,
      });
    });
  });
});

describe("the spool's own preset", () => {
  const machines = [SERVER_MACHINE, SYSTEM_MACHINE];

  it('inherits the chosen preset and adds the filament ID, the colour and the temperature range', () => {
    expect(
      spoolPreset({
        inherits: 'Bambu PLA Basic @BBL P2S',
        filament: filament(),
        machines,
        version: '2.5.4.0',
      }),
    ).toEqual({
      type: 'filament',
      from: 'User',
      name: 'bruno spool',
      inherits: 'Bambu PLA Basic @BBL P2S',
      version: '2.5.4.0',
      filament_id: 'GFA00',
      default_filament_colour: ['#FFFFFF'],
      nozzle_temperature_range_low: ['190'],
      nozzle_temperature_range_high: ['230'],
      compatible_printers: machines,
    });
  });

  it('never sets a temperature to print at: that stays the preset the spool builds on', () => {
    const preset = spoolPreset({ inherits: 'X', filament: filament(), machines, version: '2.5.4.0' });

    expect(Object.keys(preset).filter((key) => /temp/i.test(key))).toEqual([
      'nozzle_temperature_range_low',
      'nozzle_temperature_range_high',
    ]);
  });

  it('leaves out what the slot does not say, and always has a version', () => {
    const bare = filament({ filamentId: null, colorHex: null, nozzleTempMin: null, nozzleTempMax: 240 });

    expect(
      spoolPreset({ inherits: 'Generic PLA @BBL P2S', filament: bare, machines, version: null }),
    ).toEqual({
      type: 'filament',
      from: 'User',
      name: 'bruno spool',
      inherits: 'Generic PLA @BBL P2S',
      version: '2.5.4.0',
      compatible_printers: machines,
    });
  });

  it('leaves out a range that is the wrong way round', () => {
    const odd = filament({ nozzleTempMin: 240, nozzleTempMax: 200 });

    expect(spoolPreset({ inherits: 'X', filament: odd, machines, version: null })).not.toHaveProperty(
      'nozzle_temperature_range_low',
    );
  });
});
