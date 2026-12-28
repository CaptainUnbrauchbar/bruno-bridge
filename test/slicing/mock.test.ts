// The mock slicer: it reads a work folder as the server's wrapper does and leaves what OrcaSlicer would.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMockSlicer, seedMockPresets } from '../../src/adapters/slicer/mock.ts';
import { readPresetLibrary } from '../../src/services/slicing/presets.ts';
import { buildPreview, decodePreview } from '../../src/services/slicing/preview.ts';
import { boxStl } from '../../src/services/slicing/stl.ts';
import type { SlicerJob } from '../../src/services/slicing/workdir.ts';
import { parseThreeMf, readThreeMfText, withPlateGcode } from '../../src/services/threemf/index.ts';
import {
  SERVER_MACHINE,
  SERVER_PROFILE,
  SERVER_TREE_PROFILE,
  serverMachine,
  slicingDirs,
  writePreset,
  writeServerPresets,
  type SlicingDirs,
} from './fixtures.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

let dirs: SlicingDirs;

beforeEach(() => {
  dirs = slicingDirs();
  writeServerPresets(dirs.slicer.baseDir);
});
afterEach(() => dirs.remove());

const JOB: SlicerJob = {
  model: 'model.stl',
  machine: `${SERVER_MACHINE}.json`,
  process: `${SERVER_PROFILE}.json`,
  filament: 'filament.json',
  rotate: { x: 0, y: 0, z: 0 },
  orient: false,
  bed_type: 'Textured PEI Plate',
  thumbnails: true,
  filament_colour: '#00AE42',
};

const FILAMENT = {
  type: 'filament',
  from: 'User',
  name: 'bruno spool',
  inherits: 'Bambu PETG Basic @BBL P2S',
  version: '2.5.4.0',
  filament_id: 'GFG00',
};

/** Writes `in/` as the bridge does and runs the mock; answers its exit and where `out/` is. */
async function slice(
  job: Record<string, unknown> = JOB,
  options: {
    model?: Buffer;
    others?: Buffer[];
    filament?: Record<string, unknown> | null;
    signal?: AbortSignal;
  } = {},
) {
  const folder = join(dirs.slicer.workDir, ID);
  mkdirSync(join(folder, 'in'), { recursive: true });
  writeFileSync(join(folder, 'in', 'model.stl'), options.model ?? boxStl([40, 30, 10]));
  for (const [index, bytes] of (options.others ?? []).entries())
    writeFileSync(join(folder, 'in', `model-${index + 2}.stl`), bytes);
  writeFileSync(join(folder, 'in', 'job.json'), JSON.stringify(job));
  if (options.filament !== null) {
    writeFileSync(join(folder, 'in', 'filament.json'), JSON.stringify(options.filament ?? FILAMENT));
  }
  const mock = createMockSlicer({ ...dirs.slicer, delayMs: 0 });
  const exit = await mock.run(ID, { signal: options.signal ?? new AbortController().signal });
  const out = join(folder, 'out');
  const read = (name: string) => (existsSync(join(out, name)) ? readFileSync(join(out, name), 'utf8') : null);
  return { exit, out, sliced: join(out, 'model.gcode.3mf'), read, mock };
}

describe('the mock slicer', () => {
  it("leaves a sliced file the bridge's own parser reads, with the filament it was given", async () => {
    const { exit, sliced, read } = await slice();

    expect(exit).toEqual({ kind: 'exited', code: 0 });
    expect(read('exit_code')).toBe('0\n');
    expect(JSON.parse(read('result.json')!)).toMatchObject({ return_code: 0, error_string: 'Success.' });
    const parsed = await parseThreeMf(sliced);
    expect(parsed).toMatchObject({
      printer_model_id: 'N7',
      printer_model: 'Bambu Lab P2S',
      nozzle_diameter: 0.4,
    });
    expect(parsed.plates).toHaveLength(1);
    expect(parsed.plates[0]).toMatchObject({
      index: 1,
      plate_type: 'textured_plate',
      has_thumbnail: true,
      support_used: false,
      filaments: [{ id: 1, type: 'PETG', color_hex: '#00AE42', tray_info_idx: 'GFG00' }],
    });
    expect(parsed.plates[0]!.prediction_seconds).toBeGreaterThan(300);
    expect(parsed.plates[0]!.weight_grams).toBeGreaterThan(0);
    expect(parsed.plates[0]!.md5).toMatch(/^[0-9A-F]{32}$/);
  });

  it.each([
    ['the 0.4 mm standard nozzle', SERVER_MACHINE, SERVER_PROFILE, 0.4, '0', 'Standard'],
    ['the 0.4 mm high-flow nozzle', serverMachine('0.4', true), SERVER_PROFILE, 0.4, '1', 'High Flow'],
    [
      'the 0.6 mm standard nozzle',
      serverMachine('0.6'),
      '0.30mm Standard @BBL P2S 0.6 nozzle (server)',
      0.6,
      '0',
      'Standard',
    ],
    [
      'the 0.8 mm high-flow nozzle',
      serverMachine('0.8', true),
      '0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)',
      0.8,
      '1',
      'High Flow',
    ],
  ])(
    'says the nozzle of the printer preset in the file, as OrcaSlicer does: %s',
    async (_name, machine, process, diameter, volumeType, words) => {
      const { exit, sliced } = await slice({
        ...JOB,
        machine: `${machine}.json`,
        process: `${process}.json`,
      });

      expect(exit).toEqual({ kind: 'exited', code: 0 });
      expect((await parseThreeMf(sliced)).nozzle_diameter).toBe(diameter);
      const info = (await readThreeMfText(sliced, 'Metadata/slice_info.config', 1e6))!;
      expect(info).toContain(`<metadata key="nozzle_diameters" value="${diameter}"/>`);
      expect(info).toContain(`<metadata key="nozzle_volume_type" value="${volumeType}"/>`);
      expect(info).toContain(`nozzle_diameter="${diameter.toFixed(2)}" volume_type="${words}"/>`);
      expect(info).toContain(
        `<nozzle id="0" extruder_id="1" nozzle_diameter="${diameter}" volume_type="${words}"/>`,
      );
    },
  );

  it('prints the box around the model in layers of the profile, with statistics to match', async () => {
    const { sliced } = await slice();

    const preview = await withPlateGcode(sliced, 1, (gcode) => buildPreview(gcode));
    const { header, layers } = decodePreview(preview!.file);
    // 10 mm in layers of 0.2 mm, a box of 40 × 30 mm in the middle of the bed.
    expect(header.layer_count).toBe(50);
    expect(header.bbox_mm).toEqual([108, 113, 0, 148, 143, 10]);
    expect(new Set(layers[0]!.paths.map((path) => path.feature))).toEqual(
      new Set(['inner_wall', 'outer_wall', 'sparse_infill']),
    );
    const statistics = JSON.parse((await readThreeMfText(sliced, 'Metadata/plate_1.statistics.json', 1e6))!);
    expect(statistics.summary).toMatchObject({ layer_count: 50 });
    expect(statistics.summary.filaments[0].support.weight).toBe(0);
  });

  it('lays several copies in rows, and leaves out without a word what does not fit', async () => {
    const objects = async (file: string) => (await parseThreeMf(file)).plates[0]!.objects.length;

    const four = await slice({ ...JOB, copies: 4 });
    expect(await objects(four.sliced)).toBe(4);
    const preview = await withPlateGcode(four.sliced, 1, (gcode) => buildPreview(gcode));
    // Two by two boxes of 40 × 30 mm, 2 mm apart, around the middle of the bed.
    expect(decodePreview(preview!.file).header.bbox_mm).toEqual([87, 97, 0, 169, 159, 10]);

    const many = await slice({ ...JOB, copies: 100 });
    expect(many.exit).toEqual({ kind: 'exited', code: 0 });
    expect(await objects(many.sliced)).toBe(35);
  });

  it('lays several STLs on one plate, each as often as asked, by the names OrcaSlicer gives them', async () => {
    const others = [boxStl([60, 60, 20]), boxStl([10, 10, 5])];
    const { sliced } = await slice({ ...JOB, copies: 2, others: [1, 3] }, { others });
    const names = (await parseThreeMf(sliced)).plates[0]!.objects.map((object) => object.name);
    expect(names).toEqual([
      'model.stl',
      'model.stl_1',
      'model-2.stl',
      'model-3.stl',
      'model-3.stl_1',
      'model-3.stl_2',
    ]);
    const preview = await withPlateGcode(sliced, 1, (gcode) => buildPreview(gcode));
    // As high as the highest of them.
    expect(decodePreview(preview!.file).header.bbox_mm[5]).toBe(20);

    const refused = async (more: Record<string, unknown>) =>
      (await slice({ ...JOB, ...more }, { others })).exit;
    const refusal = { kind: 'exited', code: 125 };
    expect(await refused({ others: [1], rotate: { x: 90, y: 0, z: 0 } })).toEqual(refusal);
    expect(await refused({ others: [1], arrange: false })).toEqual(refusal);
    expect(await refused({ others: [0] })).toEqual(refusal);
    expect(await refused({ copies: 60, others: [41] })).toEqual(refusal);
    expect(await refused({ others: Array.from({ length: 16 }, () => 1) })).toEqual(refusal);
  });

  it('adds supports with a profile that generates them, and turns the model as asked', async () => {
    const tree = { ...JOB, process: `${SERVER_TREE_PROFILE}.json` };
    const supported = await slice({ ...tree, rotate: { x: 90, y: 0, z: 0 } });

    const preview = await withPlateGcode(supported.sliced, 1, (gcode) => buildPreview(gcode));
    const { header, layers } = decodePreview(preview!.file);
    // Turned about X the box stands 30 mm high and 10 mm deep; the support column stands beside it.
    expect(header.layer_count).toBe(150);
    expect(header.bbox_mm).toEqual([108, 123, 0, 156, 133, 30]);
    expect(layers[0]!.paths.some((path) => path.feature === 'support')).toBe(true);
    expect((await parseThreeMf(supported.sliced)).plates[0]!.support_used).toBe(true);
  });

  it('lays the model flat when asked to orient it, whatever the turn says', async () => {
    const { sliced } = await slice(
      { ...JOB, orient: true, rotate: { x: 90, y: 0, z: 0 } },
      { model: boxStl([10, 20, 60]) },
    );

    const preview = await withPlateGcode(sliced, 1, (gcode) => buildPreview(gcode));
    expect(decodePreview(preview!.file).header.bbox_mm.slice(3)).toEqual([158, 138, 10]);
  });

  it('leaves the pictures out when asked to', async () => {
    const { sliced } = await slice({ ...JOB, thumbnails: false });

    expect((await parseThreeMf(sliced)).plates[0]!.has_thumbnail).toBe(false);
  });

  it('takes a preset by a reference with folders among the presets, and what job.json leaves out as its default', async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'Deep', { inherits: '0.16mm Standard @BBL P2S' }, 'a/b');
    const { model, machine, filament } = JOB;

    const { exit, sliced } = await slice({ model, machine, filament, process: 'a/b/Deep.json' });

    expect(exit).toEqual({ kind: 'exited', code: 0 });
    const parsed = await parseThreeMf(sliced);
    // The wrapper's defaults: the textured plate, and no colour of its own.
    expect(parsed.plates[0]).toMatchObject({ plate_type: 'textured_plate' });
    expect(parsed.plates[0]!.filaments[0]!.color_hex).toBe('#FFFFFF');
  });

  it.each([
    ['a key it does not know', { ...JOB, speed: 'fast' }, 'unknown key: speed'],
    ['a model in a folder', { ...JOB, model: '../model.stl' }, 'model must be model.stl'],
    ['a model of another name', { ...JOB, model: 'model.step' }, 'model must be model.stl or model.3mf'],
    ['one filament and a list of them', { ...JOB, filaments: ['a.json'] }, 'exactly one of filament'],
    ['a preset with a separator in its name', { ...JOB, process: 'a;b.json' }, 'names no process preset'],
    ['a hidden preset', { ...JOB, process: '.hidden.json' }, 'names no process preset'],
    ['a preset that climbs out', { ...JOB, process: '../../etc/passwd.json' }, 'names no process preset'],
    ['a preset it does not find', { ...JOB, process: 'Gone.json' }, 'process preset not found: Gone.json'],
    ['a turn that is no number', { ...JOB, rotate: { x: '90', y: 0, z: 0 } }, 'value of the wrong kind'],
  ])('refuses %s with 125 and says why in run.log', async (_name, job, reason) => {
    const { exit, read, sliced } = await slice(job);

    expect(exit).toEqual({ kind: 'exited', code: 125 });
    expect(read('run.log')).toContain(`[slice] `);
    expect(read('run.log')).toContain(reason);
    expect(read('result.json')).toBeNull();
    expect(existsSync(sliced)).toBe(false);
  });

  it('refuses a job without its filament preset', async () => {
    expect((await slice(JOB, { filament: null })).exit).toEqual({ kind: 'exited', code: 125 });
  });

  it.each([
    ['a model that is no STL', {}, { model: Buffer.from('not a model at all') }, -6],
    [
      'a filament preset that inherits a name it does not know',
      {},
      { filament: { ...FILAMENT, inherits: 'Sunlu PLA+' } },
      -5,
    ],
    ['a plate OrcaSlicer does not know', { bed_type: 'textured_plate' }, {}, -2],
    ['a model larger than the bed', {}, { model: boxStl([300, 20, 10]) }, -50],
    ['a model that asks for it in its header', {}, { model: boxStl([20, 20, 10], 'mock:exit=156') }, -100],
  ] as const)('fails for %s as OrcaSlicer does', async (_name, change, options, code) => {
    const { exit, read, sliced } = await slice({ ...JOB, ...change }, options);

    expect(exit).toEqual({ kind: 'exited', code: 256 + code });
    expect(JSON.parse(read('result.json')!)).toMatchObject({ return_code: code });
    expect(read('exit_code')).toBe(`${256 + code}\n`);
    expect(existsSync(sliced)).toBe(false);
  });

  it("ends with one of the wrapper's own codes when a model asks for it, without a word of OrcaSlicer", async () => {
    const { exit, read } = await slice(JOB, { model: boxStl([20, 20, 10], 'mock:exit=124') });

    expect(exit).toEqual({ kind: 'exited', code: 124 });
    expect(read('result.json')).toBeNull();
  });

  it.each([
    ['oom-kill', 1, 'memory limit'],
    ['signal', 255, 'exit code 255'],
  ] as const)('ends as a run the kernel stopped (%s) when a model asks for it', async (ended, code, line) => {
    const { exit, read } = await slice(JOB, { model: boxStl([20, 20, 10], `mock:ended=${ended}`) });

    expect(exit).toEqual({ kind: 'exited', code });
    expect(read('result.json')).toBeNull();
    expect(read('run.log')).toContain(`[systemd-run] Finished with result: ${ended}\n`);
    expect(read('run.log')).toContain(line);
  });

  it('is aborted like the real one, and leaves no exit code then', async () => {
    const abort = new AbortController();
    const running = slice(JOB, { model: boxStl([20, 20, 10], 'mock:delay=5000'), signal: abort.signal });
    setTimeout(() => abort.abort(), 50);

    const { exit, read } = await running;
    expect(exit).toEqual({ kind: 'aborted' });
    expect(read('exit_code')).toBeNull();
  });

  it('remembers what it ran and what it was asked to stop', async () => {
    const { mock } = await slice();
    await mock.stop('some-id');

    expect(mock.runs()).toEqual([ID]);
    expect(mock.stopped()).toEqual(['some-id']);
  });
});

describe("the mock's own presets", () => {
  it("are the server's: the same files as the role installs", async () => {
    const base = join(dirs.root, 'fresh-base');
    await seedMockPresets(base);

    const role = join(import.meta.dirname, '../../deploy/ansible/roles/orcaslicer/files/presets');
    const seeded = await readPresetLibrary({ baseDir: base, profilesDir: dirs.slicer.profilesDir });
    const installed = await readPresetLibrary({ baseDir: role, profilesDir: dirs.slicer.profilesDir });
    for (const kind of ['machine', 'process'] as const) {
      const files = (library: typeof seeded) =>
        Object.fromEntries(library[kind].map((preset) => [preset.file, preset.values]));
      expect(files(seeded)).toEqual(files(installed));
    }
    expect(seeded.machine).toHaveLength(8);
    expect(seeded.process).toHaveLength(28);
    expect(seeded.filament).toEqual([]);
  });

  it('are never written over presets that are there', async () => {
    await seedMockPresets(dirs.slicer.baseDir);

    const library = await readPresetLibrary(dirs.slicer);
    expect(library.machine).toHaveLength(6);
    expect(library.process).toHaveLength(6);
  });
});
