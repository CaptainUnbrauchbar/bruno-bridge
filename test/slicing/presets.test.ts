import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SERVER_PROCESS_PRESETS } from '../../src/adapters/slicer/mock.ts';
import {
  describeProfile,
  findProcess,
  findProfile,
  fitsMachine,
  machineDiameter,
  machineFlow,
  machineNames,
  machinePreset,
  presetChain,
  processProfiles,
  profileVariant,
  readPresetLibrary,
  systemPresetDiameter,
  type Nozzle,
} from '../../src/services/slicing/presets.ts';
import {
  SERVER_MACHINE,
  SERVER_PROFILE,
  SERVER_TREE_PROFILE,
  serverMachine,
  slicingDirs,
  SYSTEM_MACHINE,
  writePreset,
  writeServerPresets,
  type SlicingDirs,
} from './fixtures.ts';

/** The nozzle of most tests: the 0.4 mm standard one. */
const NOZZLE: Nozzle = { diameter: 0.4, flow: 'standard' };

let dirs: SlicingDirs;
const library = () => readPresetLibrary(dirs.slicer);

beforeEach(() => {
  dirs = slicingDirs();
});
afterEach(() => dirs.remove());

describe('the preset library', () => {
  it('is empty without folders, and never throws for one', async () => {
    expect(await library()).toEqual({ machine: [], process: [], filament: [] });
  });

  it("reads the server's presets and the desktop's, the desktop's also from sub-folders", async () => {
    writeServerPresets(dirs.slicer.baseDir);
    writePreset(dirs.slicer.profilesDir, 'process', 'My fine', { inherits: '0.16mm Standard @BBL P2S' });
    writePreset(dirs.slicer.profilesDir, 'filament', 'My PETG base', { filament_type: ['PETG'] }, 'base');
    writePreset(dirs.slicer.profilesDir, 'filament', 'My PETG', { inherits: 'My PETG base' });

    const read = await library();

    expect(read.machine.every((preset) => preset.source === 'server')).toBe(true);
    expect(read.machine.map((preset) => preset.file)).toContain(`${SERVER_MACHINE}.json`);
    expect(read.process.filter((preset) => preset.source === 'desktop').map((p) => p.name)).toEqual([
      'My fine',
    ]);
    expect(read.filament.map((preset) => preset.file).sort()).toEqual([
      'My PETG.json',
      'base/My PETG base.json',
    ]);
  });

  it('leaves out a file the slicer would not take by its name', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Fine', {});
    for (const name of ['.hidden', 'a;b', 'x'.repeat(197)])
      writePreset(dirs.slicer.profilesDir, 'process', name, {});
    writePreset(dirs.slicer.profilesDir, 'process', 'In a hidden folder', {}, '.git');
    writePreset(dirs.slicer.profilesDir, 'process', 'In an odd folder', {}, 'a;b');
    writeFileSync(join(dirs.slicer.profilesDir, 'process', 'Shouted.JSON'), '{"name":"Shouted"}');

    expect((await library()).process.map((preset) => preset.file)).toEqual(['Fine.json']);
  });

  it('leaves out a file the slicer would resolve to another one', async () => {
    writeServerPresets(dirs.slicer.baseDir);
    // The slicer looks a plain name up in the slicing's own in/ first, where the bridge's two files lie.
    for (const dir of [dirs.slicer.baseDir, dirs.slicer.profilesDir]) {
      writePreset(dir, 'process', 'job', { name: 'Named like the job file' });
      writePreset(dir, 'filament', 'filament', { name: 'Named like the spool preset' });
    }
    // In a sub-folder such a name is a path of its own.
    writePreset(dirs.slicer.profilesDir, 'filament', 'filament', { name: 'Fine in a folder' }, 'base');
    // A desktop file at a path the server's folder has as well: the server's is found first, whatever its name says.
    writePreset(dirs.slicer.profilesDir, 'process', SERVER_PROFILE, {
      name: 'Another name, the same file',
    });
    writePreset(dirs.slicer.baseDir, 'process', 'Shadow', { name: 'In a folder of the server' }, 'deep');
    writePreset(dirs.slicer.profilesDir, 'process', 'Shadow', { name: 'Shadowed from a folder' }, 'deep');
    writePreset(dirs.slicer.profilesDir, 'process', 'Mine', { inherits: '0.20mm Standard @BBL P2S' });

    const read = await library();

    const names = (kind: 'process' | 'filament') => read[kind].map((preset) => preset.name);
    expect(names('process')).not.toContain('Named like the job file');
    expect(names('process')).not.toContain('Another name, the same file');
    expect(names('process')).not.toContain('Shadowed from a folder');
    expect(names('process')).toContain('Mine');
    expect(names('filament')).toEqual(['Fine in a folder']);
    expect(read.process.filter((preset) => preset.source === 'desktop').map((preset) => preset.file)).toEqual(
      ['Mine.json'],
    );
  });

  it('never looks into sub-folders of the server, nor deeper than three folders of the desktop', async () => {
    writePreset(dirs.slicer.baseDir, 'process', 'Hidden', {}, 'sub');
    writePreset(dirs.slicer.profilesDir, 'process', 'Three', {}, 'a/b/c');
    writePreset(dirs.slicer.profilesDir, 'process', 'Four', {}, 'a/b/c/d');

    expect((await library()).process.map((preset) => preset.file)).toEqual(['a/b/c/Three.json']);
  });

  it('leaves out what is no preset: another ending, broken JSON, a list, a file that is too large', async () => {
    const folder = join(dirs.slicer.profilesDir, 'process');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'Good.json'), '{"name":"Good"}');
    writeFileSync(join(folder, 'Good.info'), 'sync_info = update');
    writeFileSync(join(folder, 'Broken.json'), '{"name":');
    writeFileSync(join(folder, 'List.json'), '[1,2]');
    writeFileSync(join(folder, 'Huge.json'), JSON.stringify({ name: 'Huge', pad: 'x'.repeat(600 * 1024) }));

    expect((await library()).process.map((preset) => preset.name)).toEqual(['Good']);
  });

  it('takes the name from the file when the preset says none', async () => {
    const folder = join(dirs.slicer.profilesDir, 'process');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'Nameless.json'), '{"inherits":"0.20mm Standard @BBL P2S"}');

    expect((await library()).process[0]).toMatchObject({ name: 'Nameless', file: 'Nameless.json' });
  });

  it("lists a name both have once, as the server's: the slicer finds that file first", async () => {
    writeServerPresets(dirs.slicer.baseDir);
    writePreset(dirs.slicer.profilesDir, 'process', SERVER_PROFILE, { layer_height: '0.3' });

    const same = (await library()).process.filter((p) => p.name === SERVER_PROFILE);

    expect(same.map((preset) => preset.source)).toEqual(['server']);
  });
});

describe('a chain of presets', () => {
  it('follows inherits through the files and ends at the system preset', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Base', {
      inherits: '0.20mm Standard @BBL P2S',
      layer_height: '0.28',
      enable_support: '1',
    });
    writePreset(dirs.slicer.profilesDir, 'process', 'Mine', { inherits: 'Base', enable_support: '0' });
    const read = await library();
    const mine = read.process.find((preset) => preset.name === 'Mine')!;

    const chain = presetChain(read, mine);

    expect(chain.files.map((file) => file.name)).toEqual(['Mine', 'Base']);
    expect(chain.system).toBe('0.20mm Standard @BBL P2S');
    // The preset's own value first, then its parent's; unknown when neither file says.
    expect(chain.value('enable_support')).toBe('0');
    expect(chain.value('layer_height')).toBe('0.28');
    expect(chain.value('wall_loops')).toBeUndefined();
  });

  it('ends at a preset without inherits with no system preset, and survives a loop', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Alone', { layer_height: '0.2' });
    writePreset(dirs.slicer.profilesDir, 'process', 'A', { inherits: 'B' });
    writePreset(dirs.slicer.profilesDir, 'process', 'B', { inherits: 'A' });
    const read = await library();
    const named = (name: string) => read.process.find((preset) => preset.name === name)!;

    expect(presetChain(read, named('Alone'))).toMatchObject({ system: null });
    expect(presetChain(read, named('A')).files.map((file) => file.name)).toEqual(['A', 'B']);
    expect(presetChain(read, named('A')).system).toBeNull();
  });
});

describe('the printer preset', () => {
  it("is the server's preset for the nozzle: its diameter and its flow type", async () => {
    writeServerPresets(dirs.slicer.baseDir);
    const read = await library();

    expect(machinePreset(read, NOZZLE)?.name).toBe(SERVER_MACHINE);
    expect(machinePreset(read, { diameter: 0.4, flow: 'high_flow' })?.name).toBe(serverMachine('0.4', true));
    expect(machinePreset(read, { diameter: 0.6, flow: 'standard' })?.name).toBe(serverMachine('0.6'));
    expect(machinePreset(read, { diameter: 0.8, flow: 'high_flow' })?.name).toBe(serverMachine('0.8', true));
    // The server has none for a nozzle the P2S does not have.
    expect(machinePreset(read, { diameter: 0.2, flow: 'standard' })).toBeNull();
    expect(machinePreset(read, { diameter: 1.0, flow: 'standard' })).toBeNull();
  });

  it('is named with its system preset and the other preset of the same diameter', async () => {
    writeServerPresets(dirs.slicer.baseDir);
    const read = await library();

    expect(machineNames(read, machinePreset(read, NOZZLE)!)).toEqual([
      SERVER_MACHINE,
      SYSTEM_MACHINE,
      serverMachine('0.4', true),
    ]);
  });

  it('is also one that names the printer and the nozzle itself', async () => {
    writePreset(dirs.slicer.baseDir, 'machine', 'Detached P2S', {
      printer_model: 'Bambu Lab P2S',
      nozzle_diameter: ['0.4'],
    });
    const read = await library();

    expect(machinePreset(read, NOZZLE)?.name).toBe('Detached P2S');
    expect(machineNames(read, machinePreset(read, NOZZLE)!)).toEqual(['Detached P2S', SYSTEM_MACHINE]);
  });

  it.each([
    ['none set: the system preset has the standard one', {}, 'standard'],
    ['Standard', { default_nozzle_volume_type: ['Standard'] }, 'standard'],
    ['High Flow', { default_nozzle_volume_type: ['High Flow'] }, 'high_flow'],
    ['as plain text', { default_nozzle_volume_type: 'High Flow' }, 'high_flow'],
    ['a type the bridge does not slice for', { default_nozzle_volume_type: ['Hybrid'] }, null],
  ] as const)('says its flow type with %s', async (_name, values, flow) => {
    writePreset(dirs.slicer.baseDir, 'machine', 'Printer', { inherits: SYSTEM_MACHINE, ...values });
    const read = await library();
    const chain = presetChain(read, read.machine[0]!);

    expect(machineDiameter(chain)).toBe(0.4);
    expect(machineFlow(chain)).toBe(flow);
    // A preset for a type the bridge does not know is never the one for a nozzle.
    if (flow === null) {
      expect(machinePreset(read, NOZZLE)).toBeNull();
      expect(machinePreset(read, { diameter: 0.4, flow: 'high_flow' })).toBeNull();
    }
  });

  it('is never one of another printer, and never one of the desktop', async () => {
    writePreset(dirs.slicer.baseDir, 'machine', 'X1C', { inherits: 'Bambu Lab X1 Carbon 0.4 nozzle' });
    writePreset(dirs.slicer.baseDir, 'machine', 'Detached X1C', {
      printer_model: 'Bambu Lab X1 Carbon',
      nozzle_diameter: ['0.4'],
    });
    writePreset(dirs.slicer.profilesDir, 'machine', 'P2S 0.4 - Bridge', { inherits: SYSTEM_MACHINE });

    expect(machinePreset(await library(), NOZZLE)).toBeNull();
  });
});

describe("OrcaSlicer's names", () => {
  it.each([
    ['0.20mm Standard @BBL P2S', 0.4],
    ['0.08mm High Quality @BBL P2S 0.2 nozzle', 0.2],
    ['0.24mm Balanced Quality @BBL P2S 0.6 nozzle', 0.6],
    ['0.40mm Standard @BBL P2S 0.8 nozzle', 0.8],
    ['Bambu PETG Matte @BBL P2S 0.4 nozzle', 0.4],
    ['0.20mm Standard @BBL X1C', null],
    ['0.20mm Standard @BBL P2S - Copy', null],
    ['My own', null],
    [null, null],
  ])('say the nozzle of the system preset %s', (name, diameter) => {
    expect(systemPresetDiameter(name)).toBe(diameter);
  });

  it.each([
    ['0.20mm High Quality @BBL P2S', 'high_quality'],
    ['0.16mm Standard @BBL P2S', 'standard'],
    ['0.24mm Balanced Quality @BBL P2S 0.6 nozzle', 'balanced_quality'],
    ['0.20mm High Quality @BBL P2S - Thick Walls', 'high_quality'],
    // Another printer's word, as it is.
    ['0.12mm Fine @BBL X1C', 'fine'],
    ['0.08mm Extra Fine @BBL X1C', 'extra_fine'],
    ['0.20mm Strength', null],
    ['Vase', null],
    [null, null],
  ])('say the variant of %s', (name, variant) => {
    expect(profileVariant(name)).toBe(variant);
  });
});

describe('the process profiles', () => {
  beforeEach(() => writeServerPresets(dirs.slicer.baseDir));

  it("lists the server's first, then the desktop's, each by layer height and name", async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Vase', { inherits: '0.20mm Standard @BBL P2S' });
    writePreset(dirs.slicer.profilesDir, 'process', 'Fine PETG', {
      inherits: '0.12mm High Quality @BBL P2S',
    });
    const read = await library();

    const profiles = processProfiles(read, machinePreset(read, NOZZLE)!);

    expect(profiles.map((profile) => [profile.source, profile.layer_height_mm, profile.name])).toEqual([
      ['server', 0.16, '0.16mm High Quality @BBL P2S (server)'],
      ['server', 0.2, SERVER_PROFILE],
      ['server', 0.2, SERVER_TREE_PROFILE],
      ['server', 0.24, '0.24mm Standard @BBL P2S (server)'],
      ['desktop', 0.12, 'Fine PETG'],
      ['desktop', 0.2, 'Vase'],
    ]);
  });

  it('lists for another nozzle only what is for that one, whatever its flow type', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Thick', {
      inherits: '0.30mm Standard @BBL P2S 0.6 nozzle',
    });
    writePreset(dirs.slicer.profilesDir, 'process', 'Vase', { inherits: '0.20mm Standard @BBL P2S' });
    const read = await library();
    const names = (nozzle: Nozzle) =>
      processProfiles(read, machinePreset(read, nozzle)!).map((profile) => profile.name);

    expect(names({ diameter: 0.6, flow: 'standard' })).toEqual([
      '0.30mm Standard @BBL P2S 0.6 nozzle (server)',
      'Thick',
    ]);
    expect(names({ diameter: 0.6, flow: 'high_flow' })).toEqual(names({ diameter: 0.6, flow: 'standard' }));
    expect(names({ diameter: 0.8, flow: 'high_flow' })).toEqual([
      '0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)',
    ]);
  });

  it('describes a profile by what its files say', async () => {
    const read = await library();
    const tree = read.process.find((preset) => preset.name === SERVER_TREE_PROFILE)!;
    const fine = read.process.find((preset) => preset.name.startsWith('0.16mm High Quality'))!;
    const wide = read.process.find((preset) => preset.name.startsWith('0.24mm Balanced Quality'))!;

    expect(describeProfile(read, tree)).toEqual({
      id: `server:${SERVER_TREE_PROFILE}`,
      name: SERVER_TREE_PROFILE,
      source: 'server',
      layer_height_mm: 0.2,
      variant: 'standard',
      supports: true,
      support_type: 'tree(auto)',
      inherits: '0.20mm Standard @BBL P2S',
      speed: 'standard',
      quality: 'standard',
      tree_supports: true,
    });
    // The layer height and the variant of the system preset it builds on, which the files do not hold.
    expect(describeProfile(read, fine)).toMatchObject({
      layer_height_mm: 0.16,
      variant: 'high_quality',
      supports: false,
      support_type: null,
      inherits: '0.16mm High Quality @BBL P2S',
      speed: 'high_quality',
      quality: null,
      tree_supports: false,
    });
    // A variant the two speeds of an older client do not have.
    expect(describeProfile(read, wide)).toMatchObject({
      layer_height_mm: 0.24,
      variant: 'balanced_quality',
      speed: null,
      quality: null,
    });
  });

  describe("read from the role's own files", () => {
    // The presets as the role `orcaslicer` installs them.
    const baseDir = join(import.meta.dirname, '../../deploy/ansible/roles/orcaslicer/files/presets');
    const roleLibrary = () => readPresetLibrary({ baseDir, profilesDir: dirs.slicer.profilesDir });
    const nozzles: Nozzle[] = Object.keys(SERVER_PROCESS_PRESETS).flatMap((diameter) => [
      { diameter: Number(diameter), flow: 'standard' },
      { diameter: Number(diameter), flow: 'high_flow' },
    ]);

    it('has one printer preset per nozzle of the P2S and flow type, each of its own', async () => {
      const read = await roleLibrary();

      const machines = nozzles.map((nozzle) => machinePreset(read, nozzle)?.name);

      expect(machines).toEqual([
        'P2S 0.2 nozzle (server)',
        'P2S 0.2 nozzle HF (server)',
        'P2S 0.4 nozzle (server)',
        'P2S 0.4 nozzle HF (server)',
        'P2S 0.6 nozzle (server)',
        'P2S 0.6 nozzle HF (server)',
        'P2S 0.8 nozzle (server)',
        'P2S 0.8 nozzle HF (server)',
      ]);
      expect(read.machine).toHaveLength(8);
    });

    it.each(nozzles)(
      "lists OrcaSlicer's presets for the $diameter mm nozzle ($flow), each without and with tree supports",
      async (nozzle) => {
        const read = await roleLibrary();

        const profiles = processProfiles(read, machinePreset(read, nozzle)!);

        const key = nozzle.diameter.toFixed(1);
        const suffix = key === '0.4' ? '' : ` ${key} nozzle`;
        const expected = SERVER_PROCESS_PRESETS[key]!.flatMap((name) => [
          `${name} @BBL P2S${suffix} (server)`,
          `${name} @BBL P2S${suffix} - tree supports (server)`,
        ]);
        expect(profiles.map((profile) => profile.name).sort()).toEqual(expected.sort());
        for (const profile of profiles) {
          // Nothing is left to guess, and `supports` says the same as `tree_supports`.
          const [height, ...words] = profile.name.split(' @')[0]!.split(' ');
          expect(profile).toMatchObject({
            source: 'server',
            layer_height_mm: Number(height!.replace('mm', '')),
            variant: words.join('_').toLowerCase(),
            supports: profile.tree_supports,
            tree_supports: profile.name.includes('- tree supports'),
            // Never the name of the system preset itself: OrcaSlicer would take that one.
            inherits: profile.name.replace(/(?: - tree supports)? \(server\)$/, ''),
          });
          expect(['high_quality', 'standard', 'balanced_quality']).toContain(profile.variant);
        }
      },
    );

    it('has every process preset for exactly one nozzle diameter, 28 in all', async () => {
      const read = await roleLibrary();

      const listed = [0.2, 0.4, 0.6, 0.8].flatMap((diameter) =>
        processProfiles(read, machinePreset(read, { diameter, flow: 'standard' })!).map((p) => p.id),
      );

      expect(read.process).toHaveLength(28);
      expect(listed).toHaveLength(28);
      expect(new Set(listed).size).toBe(28);
    });

    it('has the choice of the owner for the 0.4 mm nozzle: no Fine, no Draft, no 0.24 mm High Quality', async () => {
      const read = await roleLibrary();

      const facets = processProfiles(read, machinePreset(read, NOZZLE)!)
        .filter((profile) => profile.tree_supports === false)
        .map((profile) => [profile.layer_height_mm, profile.variant]);

      expect(facets).toEqual([
        [0.16, 'high_quality'],
        [0.16, 'standard'],
        [0.2, 'high_quality'],
        [0.2, 'standard'],
        [0.24, 'standard'],
      ]);
    });
  });

  it.each([
    // A desktop preset says its variant by the system preset it inherits, whatever its own name.
    ['My fine', { inherits: '0.16mm High Quality @BBL P2S' }, 'high_quality', 'high_quality', null, false],
    ['My own', { inherits: '0.20mm Standard @BBL P2S' }, 'standard', 'standard', null, false],
    [
      '0.20mm High Quality @BBL P2S - Thick Walls',
      { inherits: '0.20mm High Quality @BBL P2S' },
      'high_quality',
      'high_quality',
      null,
      false,
    ],
    [
      '0.12mm Fine - mine',
      { inherits: '0.12mm High Quality @BBL P2S' },
      'high_quality',
      'high_quality',
      'fine',
      false,
    ],
    // One that stands on its own says it by its own name, if that is built as OrcaSlicer's.
    [
      '0.08mm Extra Fine @home',
      { compatible_printers: [SERVER_MACHINE] },
      'extra_fine',
      null,
      'extra_fine',
      false,
    ],
    ['0.28mm Extra Draft, mine', { compatible_printers: [SERVER_MACHINE] }, null, null, 'extra_draft', false],
    ['0.20mm Strength', { compatible_printers: [SERVER_MACHINE] }, null, null, null, false],
    // A word that names a member of every JavaScript object is a word like any other: no speed, no quality.
    ['0.20mm constructor @home', { compatible_printers: [SERVER_MACHINE] }, 'constructor', null, null, false],
    ['0.20mm toString', { compatible_printers: [SERVER_MACHINE] }, null, null, null, false],
    // Supports of a kind the files name, of another kind, and of a kind left to the system preset.
    [
      'Tree',
      { inherits: '0.20mm Standard @BBL P2S', enable_support: '1', support_type: 'tree(manual)' },
      'standard',
      'standard',
      null,
      true,
    ],
    [
      'Grid',
      { inherits: '0.20mm Standard @BBL P2S', enable_support: '1', support_type: 'normal(auto)' },
      'standard',
      'standard',
      null,
      false,
    ],
    [
      'Some',
      { inherits: '0.20mm Standard @BBL P2S', enable_support: '1' },
      'standard',
      'standard',
      null,
      null,
    ],
  ] as const)(
    'says the facets of the preset %s where its files or names say them',
    async (name, values, variant, speed, quality, tree) => {
      writePreset(dirs.slicer.profilesDir, 'process', name, values);
      const read = await library();

      const profile = processProfiles(read, machinePreset(read, NOZZLE)!).find(
        (entry) => entry.name === name,
      );

      expect(profile).toMatchObject({ source: 'desktop', variant, speed, quality, tree_supports: tree });
    },
  );

  it("takes a preset's own layer height before the one in a name", async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Thick', {
      inherits: '0.20mm Standard @BBL P2S',
      layer_height: '0.28',
    });
    const read = await library();

    expect(
      describeProfile(
        read,
        read.process.find((p) => p.name === 'Thick')!,
      ).layer_height_mm,
    ).toBe(0.28);
  });

  it.each([
    ['a system preset of the P2S with the 0.4 mm nozzle', { inherits: '0.20mm Standard @BBL P2S' }, [0.4]],
    ['a system preset of another nozzle', { inherits: '0.24mm Balanced Quality @BBL P2S 0.6 nozzle' }, [0.6]],
    ['a system preset of another printer', { inherits: '0.20mm Standard @BBL X1C' }, []],
    ["a list with the server's printer preset", { compatible_printers: [SERVER_MACHINE] }, [0.4]],
    [
      "a list with the server's high-flow printer preset",
      { compatible_printers: [serverMachine('0.8', true)] },
      [0.8],
    ],
    ['a list with the system printer preset', { compatible_printers: ['Other', SYSTEM_MACHINE] }, [0.4]],
    [
      'a list for two nozzles',
      { compatible_printers: [SYSTEM_MACHINE, 'Bambu Lab P2S 0.6 nozzle'] },
      [0.4, 0.6],
    ],
    [
      'a list without any of them, whatever it inherits',
      { inherits: '0.20mm Standard @BBL P2S', compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle'] },
      [],
    ],
    [
      'a list for another nozzle than the preset it inherits: the list counts',
      { inherits: '0.20mm Standard @BBL P2S', compatible_printers: ['Bambu Lab P2S 0.6 nozzle'] },
      [0.6],
    ],
    ['nothing that says', {}, []],
  ])('fits by %s', async (_name, values, diameters) => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Candidate', values);
    const read = await library();
    const candidate = read.process.find((preset) => preset.name === 'Candidate')!;

    for (const diameter of [0.4, 0.6, 0.8]) {
      for (const flow of ['standard', 'high_flow'] as const) {
        const machine = machinePreset(read, { diameter, flow })!;
        const fits = (diameters as number[]).includes(diameter);
        expect(fitsMachine(presetChain(read, candidate), machineNames(read, machine), diameter)).toBe(fits);
        expect(findProfile(read, machine, 'desktop:Candidate') !== null).toBe(fits);
      }
    }
    // Whatever nozzle it is for, the preset itself is found by its id.
    expect(findProcess(read, 'desktop:Candidate')?.name).toBe('Candidate');
  });

  it('finds a profile by its id only', async () => {
    const read = await library();
    const machine = machinePreset(read, NOZZLE)!;

    expect(findProfile(read, machine, `server:${SERVER_PROFILE}`)?.file).toBe(`${SERVER_PROFILE}.json`);
    expect(findProfile(read, machine, `desktop:${SERVER_PROFILE}`)).toBeNull();
    expect(findProfile(read, machine, SERVER_PROFILE)).toBeNull();
    expect(findProcess(read, 'server:Gone')).toBeNull();
  });
});
