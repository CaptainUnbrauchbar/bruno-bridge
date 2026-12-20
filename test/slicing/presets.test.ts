import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  describeProfile,
  findProfile,
  fitsMachine,
  machineNames,
  machinePreset,
  presetChain,
  processProfiles,
  readPresetLibrary,
} from '../../src/services/slicing/presets.ts';
import {
  SERVER_MACHINE,
  slicingDirs,
  SYSTEM_MACHINE,
  writePreset,
  writeServerPresets,
  type SlicingDirs,
} from './fixtures.ts';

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

    expect(read.machine.map((preset) => [preset.source, preset.file])).toEqual([
      ['server', `${SERVER_MACHINE}.json`],
    ]);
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
    writePreset(dirs.slicer.profilesDir, 'process', '0.20mm Standard - Standard speed', {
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
    writePreset(dirs.slicer.profilesDir, 'process', '0.20mm Standard - Standard speed', {
      layer_height: '0.3',
    });

    const same = (await library()).process.filter((p) => p.name === '0.20mm Standard - Standard speed');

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
  it("is the server's preset that inherits the P2S with the 0.4 mm nozzle", async () => {
    writeServerPresets(dirs.slicer.baseDir);
    const read = await library();

    expect(machinePreset(read)?.name).toBe(SERVER_MACHINE);
    expect(machineNames(read, machinePreset(read)!)).toEqual([SERVER_MACHINE, SYSTEM_MACHINE]);
  });

  it('is also one that names the printer and the nozzle itself', async () => {
    writePreset(dirs.slicer.baseDir, 'machine', 'Detached P2S', {
      printer_model: 'Bambu Lab P2S',
      nozzle_diameter: ['0.4'],
    });

    expect(machinePreset(await library())?.name).toBe('Detached P2S');
  });

  it('is never one of another nozzle, and never one of the desktop', async () => {
    writePreset(dirs.slicer.baseDir, 'machine', 'P2S 0.6', { inherits: 'Bambu Lab P2S 0.6 nozzle' });
    writePreset(dirs.slicer.profilesDir, 'machine', 'P2S 0.4 - Bridge', { inherits: SYSTEM_MACHINE });

    expect(machinePreset(await library())).toBeNull();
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

    const profiles = processProfiles(read, machinePreset(read)!);

    expect(profiles.map((profile) => [profile.source, profile.layer_height_mm, profile.name])).toEqual([
      ['server', 0.16, '0.16mm Fine - High Quality speed'],
      ['server', 0.2, '0.20mm Standard - Standard speed'],
      ['server', 0.2, '0.20mm Standard - Standard speed - tree supports'],
      ['server', 0.24, '0.24mm Draft - High Quality speed'],
      ['desktop', 0.12, 'Fine PETG'],
      ['desktop', 0.2, 'Vase'],
    ]);
  });

  it('describes a profile by what its files say', async () => {
    const read = await library();
    const tree = read.process.find((preset) => preset.name.endsWith('tree supports'))!;
    const draft = read.process.find((preset) => preset.name.startsWith('0.24mm Draft'))!;

    expect(describeProfile(read, tree)).toEqual({
      id: 'server:0.20mm Standard - Standard speed - tree supports',
      name: '0.20mm Standard - Standard speed - tree supports',
      source: 'server',
      layer_height_mm: 0.2,
      supports: true,
      support_type: 'tree(auto)',
      inherits: '0.20mm Standard @BBL P2S',
      speed: 'standard',
      quality: 'standard',
      tree_supports: true,
    });
    // The layer height of the system preset it builds on, which the files do not hold.
    expect(describeProfile(read, draft)).toMatchObject({
      layer_height_mm: 0.24,
      supports: false,
      support_type: null,
      inherits: '0.24mm Standard @BBL P2S',
      // Its own name says the speed: the preset it inherits is the Standard one, with the speeds set in the file.
      speed: 'high_quality',
      quality: 'draft',
      tree_supports: false,
    });
  });

  it("says the facets of the server's twelve presets, read from the role's own files", async () => {
    // The presets as the role `orcaslicer` installs them: layer height × speed × tree supports, each one once.
    const baseDir = join(import.meta.dirname, '../../deploy/ansible/roles/orcaslicer/files/presets');
    const read = await readPresetLibrary({ baseDir, profilesDir: dirs.slicer.profilesDir });
    const machine = machinePreset(read)!;

    const profiles = processProfiles(read, machine);

    expect(machine.name).toBe(SERVER_MACHINE);
    expect(profiles).toHaveLength(12);
    const facets = profiles.map((profile) => [
      profile.layer_height_mm,
      profile.quality,
      profile.speed,
      profile.tree_supports,
    ]);
    const expected = [
      [0.16, 'fine'],
      [0.2, 'standard'],
      [0.24, 'draft'],
    ].flatMap(([height, quality]) =>
      ['high_quality', 'standard'].flatMap((speed) =>
        [false, true].map((tree) => [height, quality, speed, tree]),
      ),
    );
    expect(facets).toEqual(expect.arrayContaining(expected));
    expect(new Set(facets.map((entry) => entry.join('|'))).size).toBe(12);
    // Nothing is left to guess for them, and `supports` says the same as `tree_supports`.
    for (const profile of profiles) {
      expect(profile).toMatchObject({ source: 'server', supports: profile.tree_supports });
      expect(profile.name).toContain(profile.tree_supports ? '- tree supports' : 'speed');
    }
  });

  it.each([
    // A desktop preset says its speed by the system preset it inherits.
    ['My fine', { inherits: '0.16mm High Quality @BBL P2S' }, 'high_quality', null, false],
    ['My own', { inherits: '0.20mm Standard @BBL P2S' }, 'standard', null, false],
    // Its own name comes first, as for the server's.
    ['0.12mm Fine - Standard speed', { inherits: '0.12mm High Quality @BBL P2S' }, 'standard', 'fine', false],
    ['0.08mm Extra Fine', { compatible_printers: [SERVER_MACHINE] }, null, 'extra_fine', false],
    ['0.28mm Extra Draft, mine', { compatible_printers: [SERVER_MACHINE] }, null, 'extra_draft', false],
    ['0.20mm Strength', { compatible_printers: [SERVER_MACHINE] }, null, null, false],
    // Supports of a kind the files name, of another kind, and of a kind left to the system preset.
    [
      'Tree',
      { inherits: '0.20mm Standard @BBL P2S', enable_support: '1', support_type: 'tree(manual)' },
      'standard',
      null,
      true,
    ],
    [
      'Grid',
      { inherits: '0.20mm Standard @BBL P2S', enable_support: '1', support_type: 'normal(auto)' },
      'standard',
      null,
      false,
    ],
    ['Some', { inherits: '0.20mm Standard @BBL P2S', enable_support: '1' }, 'standard', null, null],
  ] as const)(
    'says the facets of the preset %s where its files or names say them',
    async (name, values, speed, quality, tree) => {
      writeServerPresets(dirs.slicer.baseDir);
      writePreset(dirs.slicer.profilesDir, 'process', name, values);
      const read = await library();

      const profile = processProfiles(read, machinePreset(read)!).find((entry) => entry.name === name);

      expect(profile).toMatchObject({ source: 'desktop', speed, quality, tree_supports: tree });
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
    ['a system preset of the P2S with the 0.4 mm nozzle', { inherits: '0.20mm Standard @BBL P2S' }, true],
    ['a system preset of another nozzle', { inherits: '0.24mm Balanced Quality @BBL P2S 0.6 nozzle' }, false],
    ['a system preset of another printer', { inherits: '0.20mm Standard @BBL X1C' }, false],
    ["a list with the server's printer preset", { compatible_printers: [SERVER_MACHINE] }, true],
    ['a list with the system printer preset', { compatible_printers: ['Other', SYSTEM_MACHINE] }, true],
    [
      'a list without either, whatever it inherits',
      { inherits: '0.20mm Standard @BBL P2S', compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle'] },
      false,
    ],
    ['nothing that says', {}, false],
  ])('fits by %s', async (_name, values, fits) => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Candidate', values);
    const read = await library();
    const machine = machinePreset(read)!;
    const candidate = read.process.find((preset) => preset.name === 'Candidate')!;

    expect(fitsMachine(presetChain(read, candidate), machineNames(read, machine))).toBe(fits);
    expect(findProfile(read, machine, 'desktop:Candidate') !== null).toBe(fits);
  });

  it('finds a profile by its id only', async () => {
    const read = await library();
    const machine = machinePreset(read)!;

    expect(findProfile(read, machine, 'server:0.20mm Standard - Standard speed')?.file).toBe(
      '0.20mm Standard - Standard speed.json',
    );
    expect(findProfile(read, machine, 'desktop:0.20mm Standard - Standard speed')).toBeNull();
    expect(findProfile(read, machine, '0.20mm Standard - Standard speed')).toBeNull();
  });
});
