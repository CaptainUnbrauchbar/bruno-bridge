import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chooseFilamentPreset,
  filamentIdOfPreset,
  genericPreset,
  NO_FILAMENT_IDS,
  parseFilamentIds,
  readFilamentIds,
  slotFilament,
  spoolPreset,
  type SlotFilament,
} from '../../src/services/slicing/filament.ts';
import { readPresetLibrary, type PresetLibrary } from '../../src/services/slicing/presets.ts';
import {
  SERVER_MACHINE,
  slicingDirs,
  slot,
  spool,
  SYSTEM_MACHINE,
  writeFilamentIds,
  writePreset,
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

describe('the preset a spool is sliced with', () => {
  const ids = parseFilamentIds(
    JSON.stringify({
      filaments: {
        a: { bambu_id: 'GFA00', vendor: 'Bambu Lab', type: 'PLA', name: 'Bambu PLA Basic' },
        b: { bambu_id: 'GFU98', vendor: 'Generic', type: 'TPU-AMS', name: 'Generic TPU for AMS' },
      },
    }),
  );

  it("is the one named on the spool's filament type, as typed", () => {
    expect(chooseFilamentPreset(filament({ slicerPreset: 'Sunlu PLA+ @BBL P2S' }), ids, NO_PRESETS)).toEqual({
      preset: 'Sunlu PLA+ @BBL P2S',
      preset_source: 'spool',
    });
  });

  it('gets the printer of this server when the name was typed without one', () => {
    expect(chooseFilamentPreset(filament({ slicerPreset: 'Bambu PLA Matte' }), ids, NO_PRESETS).preset).toBe(
      'Bambu PLA Matte @BBL P2S',
    );
  });

  it('is else the system preset of the filament ID', () => {
    expect(chooseFilamentPreset(filament(), ids, NO_PRESETS)).toEqual({
      preset: 'Bambu PLA Basic @BBL P2S',
      preset_source: 'filament_id',
    });
  });

  it('is else the generic preset of the material, by the name OrcaSlicer gives it', () => {
    expect(chooseFilamentPreset(filament({ filamentId: 'GFX99' }), ids, NO_PRESETS)).toEqual({
      preset: 'Generic PLA @BBL P2S',
      preset_source: 'material',
    });
    expect(
      chooseFilamentPreset(filament({ material: 'TPU-AMS', filamentId: null }), ids, NO_PRESETS).preset,
    ).toBe('Generic TPU for AMS @BBL P2S');
    expect(genericPreset('PETG', NO_FILAMENT_IDS)).toBe('Generic PETG @BBL P2S');
  });

  describe('with preset files', () => {
    let dirs: SlicingDirs;
    beforeEach(() => {
      dirs = slicingDirs();
      writePreset(dirs.slicer.profilesDir, 'filament', 'My PETG base', { filament_type: ['PETG'] }, 'base');
      writePreset(dirs.slicer.profilesDir, 'filament', 'My PETG', { inherits: 'My PETG base' });
      writePreset(dirs.slicer.profilesDir, 'filament', 'My tuned PLA', {
        inherits: 'Bambu PLA Basic @BBL P2S',
      });
    });
    afterEach(() => dirs.remove());

    it('takes a preset of the desktop by its name, whatever it inherits', async () => {
      const library = await readPresetLibrary(dirs.slicer);

      expect(chooseFilamentPreset(filament({ slicerPreset: 'My tuned PLA' }), ids, library)).toEqual({
        preset: 'My tuned PLA',
        preset_source: 'spool',
      });
      expect(
        chooseFilamentPreset(filament({ material: 'PETG', slicerPreset: 'My PETG' }), ids, library).preset,
      ).toBe('My PETG');
    });

    it('refuses a named preset whose files say another material, and goes on by the filament ID', async () => {
      const library = await readPresetLibrary(dirs.slicer);

      expect(chooseFilamentPreset(filament({ slicerPreset: 'My PETG' }), ids, library)).toEqual({
        preset: 'Bambu PLA Basic @BBL P2S',
        preset_source: 'filament_id',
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
