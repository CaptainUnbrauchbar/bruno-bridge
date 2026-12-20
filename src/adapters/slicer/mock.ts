// A stand-in for the slicer on the server (AP-60), for `MOCK_HARDWARE=true` and the tests: it reads the work folder
// as the server's wrapper does and writes an `out/` as OrcaSlicer would – a `.gcode.3mf` the bridge's own parser
// accepts, `result.json`, `exit_code` – without slicing anything. What it "prints" is the box around the model,
// turned as asked: an outer wall per layer, a little infill and, with a profile that generates supports, a support
// column beside it. Time and grams are rough guesses from that box. Enough to build and test everything around the
// slicer; never a preview of a real print.
//
// It refuses and fails as the real one does, so that those paths can be tried:
//   - a `job.json` it cannot read or with a key it does not know, a model other than `model.stl`, a preset file it
//     does not find, or a preset without `name`, `version` and `"from": "User"`: exit code 125 with the reason in
//     `out/run.log`, as the wrapper refuses;
//   - a model that is no STL: OrcaSlicer's -6; a filament preset that inherits a name it does not know: -5;
//   - on demand, by the free text at the start of a binary STL: `mock:exit=<code>` ends with that exit code (a byte:
//     206 is OrcaSlicer's -50, 124 the time limit), `mock:ended=<result>` ends as a run the kernel stopped
//     (`oom-kill`: exit code 1, `signal`: 255, with systemd-run's summary in `out/run.log` and no word of
//     OrcaSlicer), `mock:delay=<ms>` takes that long. The fake app has such a model.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NO_FILAMENT_PRESETS, readFilamentPresets } from '../../services/slicing/bundle.ts';
import {
  machineDiameter,
  machineFlow,
  presetChain,
  readPresetLibrary,
  systemMachine,
  type Nozzle,
  type PresetFile,
  type PresetKind,
  type PresetLibrary,
} from '../../services/slicing/presets.ts';
import { stlBounds, stlHeaderText, type Box } from '../../services/slicing/stl.ts';
import {
  JOB_FILE,
  MODEL_FILE,
  ORCA_BED_TYPES,
  RUN_LOG_FILE,
  workFolder,
  type SlicerJob,
} from '../../services/slicing/workdir.ts';
import { normalizePlateType } from '../../shared/plate.ts';
import type { SlicerRunner } from './command.ts';
import { plainPng, zipArchive } from './zip.ts';

export type MockSlicerOptions = {
  workDir: string;
  baseDir: string;
  profilesDir: string;
  /** How long a slicing takes, so that its progress can be watched. Default 1500 ms; the tests take 0. */
  delayMs?: number;
  /** OrcaSlicer's bundle of system presets, if there is one: the mock then knows the filament presets in it. */
  systemPresetsFile?: string;
  /**
   * Whether a filament preset may inherit this name. Default: the system presets for the P2S – those of the bundle,
   * or without one every name built as theirs (`… @BBL P2S`, `… @BBL P2S 0.6 nozzle`) –, every filament preset that
   * is a file, and – as OrcaSlicer itself, which takes its library's preset for a generic one it does not have –
   * every name with `Generic` in it.
   */
  knowsPreset?: (name: string) => boolean;
};

export type MockSlicer = SlicerRunner & {
  /** The ids it sliced or tried to, in order; and those it was asked to stop. */
  runs(): string[];
  stopped(): string[];
};

const BED_CENTRE = 128;
const PREPARE_SECONDS = 313;
const MAX_LAYERS = 4000;
/** g per mm³ of PLA, and how much of the box a print with walls and sparse infill fills. */
const DENSITY = 0.00124;
const FILL = 0.25;
/** mm of filament per g at 1.75 mm. */
const MM_PER_GRAM = 330;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const number = (value: number) => Number(value.toFixed(3)).toString();

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The size of the box around a model after turning it about X, then Y, then Z. */
function turnedSize(box: Box, rotate: SlicerJob['rotate']): [number, number, number] {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const [ax, ay, az] = [rad(rotate.x), rad(rotate.y), rad(rotate.z)];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const cx of [box.min[0], box.max[0]]) {
    for (const cy of [box.min[1], box.max[1]]) {
      for (const cz of [box.min[2], box.max[2]]) {
        // About X, then about Y, then about Z.
        const y1 = cy * Math.cos(ax) - cz * Math.sin(ax);
        const z1 = cy * Math.sin(ax) + cz * Math.cos(ax);
        const x2 = cx * Math.cos(ay) + z1 * Math.sin(ay);
        const z2 = -cx * Math.sin(ay) + z1 * Math.cos(ay);
        const x3 = x2 * Math.cos(az) - y1 * Math.sin(az);
        const y3 = x2 * Math.sin(az) + y1 * Math.cos(az);
        [x3, y3, z2].forEach((value, axis) => {
          min[axis] = Math.min(min[axis] as number, value);
          max[axis] = Math.max(max[axis] as number, value);
        });
      }
    }
  }
  return [0, 1, 2].map((axis) => (max[axis] as number) - (min[axis] as number)) as [number, number, number];
}

/** The material a filament preset is for, by its name: the mock has no presets to look it up in. */
function materialOf(name: string): string {
  const known = ['PETG-CF', 'PLA-CF', 'PA-CF', 'PCTG', 'PETG', 'PLA', 'ABS', 'ASA', 'TPU', 'PVA', 'PC', 'PA'];
  const upper = name.toUpperCase();
  return known.find((material) => new RegExp(`(^|[^A-Z])${material}([^A-Z]|$)`).test(upper)) ?? 'PLA';
}

type Plan = {
  size: [number, number, number];
  /** The nozzle of the printer preset: the file says what it was sliced for, as OrcaSlicer's does. */
  nozzle: Nozzle;
  layerHeight: number;
  supports: boolean;
  material: string;
  colour: string;
  filamentId: string;
  bedType: string;
  thumbnails: boolean;
};

/** A rectangle as G-code that prints: the travel to its first corner, then its four sides. */
function rectangle(x0: number, y0: number, x1: number, y1: number, feature: string): string[] {
  const side = (x: number, y: number, length: number) =>
    `G1 X${number(x)} Y${number(y)} E${number(length * 0.033)}`;
  return [
    `G1 X${number(x0)} Y${number(y0)} F60000`,
    `; FEATURE: ${feature}`,
    'G1 F8000',
    side(x1, y0, x1 - x0),
    side(x1, y1, y1 - y0),
    side(x0, y1, x1 - x0),
    side(x0, y0, y1 - y0),
  ];
}

function gcodeOf(plan: Plan): {
  gcode: string;
  layers: number;
  seconds: number;
  grams: number;
  support: number;
} {
  const [sx, sy, sz] = plan.size;
  const layers = Math.max(1, Math.min(MAX_LAYERS, Math.round(sz / plan.layerHeight)));
  const x0 = BED_CENTRE - sx / 2;
  const y0 = BED_CENTRE - sy / 2;
  const perimeter = 2 * (sx + sy);
  const seconds = Math.round(PREPARE_SECONDS + layers * (perimeter / 80 + 3));
  const model = sx * sy * sz * FILL * DENSITY;
  // The column of supports: a square of 6 mm beside the model, up to half its height.
  const supportLayers = plan.supports ? Math.ceil(layers / 2) : 0;
  const support = supportLayers * plan.layerHeight * 36 * 0.4 * DENSITY;
  const grams = model + support;
  const lines = [
    '; HEADER_BLOCK_START',
    '; generated by the mock slicer of bruno-bridge',
    `; total layer number: ${layers}`,
    `; max_z_height: ${number(layers * plan.layerHeight)}`,
    '; HEADER_BLOCK_END',
    '',
    '; EXECUTABLE_BLOCK_START',
    '; FEATURE: Custom',
    'G90',
    'M83 ; use relative distances for extrusion',
    'G28',
  ];
  for (let layer = 0; layer < layers; layer += 1) {
    lines.push(
      '; CHANGE_LAYER',
      `; Z_HEIGHT: ${number((layer + 1) * plan.layerHeight)}`,
      `; LAYER_HEIGHT: ${number(plan.layerHeight)}`,
      `G1 Z${number((layer + 1) * plan.layerHeight)}`,
      ...rectangle(x0 + 0.45, y0 + 0.45, x0 + sx - 0.45, y0 + sy - 0.45, 'Inner wall'),
      ...rectangle(x0, y0, x0 + sx, y0 + sy, 'Outer wall'),
      'G1 E-.8 F1800',
      `G1 X${number(x0 + 1)} Y${number(y0 + 1)} F60000`,
      '; FEATURE: Sparse infill',
      `G1 X${number(x0 + sx - 1)} Y${number(y0 + sy - 1)} E${number(Math.hypot(sx, sy) * 0.033)}`,
    );
    if (layer < supportLayers) {
      lines.push(...rectangle(x0 + sx + 2, y0, x0 + sx + 8, y0 + 6, 'Support'));
    }
  }
  lines.push('; FEATURE: Custom', 'M104 S0', '; EXECUTABLE_BLOCK_END', '');
  return { gcode: lines.join('\n'), layers, seconds, grams, support };
}

function threeMfOf(plan: Plan): Buffer {
  const { gcode, layers, seconds, grams, support } = gcodeOf(plan);
  const md5 = createHash('md5').update(gcode).digest('hex').toUpperCase();
  const [sx, sy] = plan.size;
  const bbox = [BED_CENTRE - sx / 2, BED_CENTRE - sy / 2, BED_CENTRE + sx / 2, BED_CENTRE + sy / 2].map(
    (value) => Number(value.toFixed(2)),
  );
  const meters = (grams * MM_PER_GRAM) / 1000;
  // As OrcaSlicer 2.5.4 writes the nozzle: the diameter, and the volume type as its number (0 standard, 1 high
  // flow) for the plate and in words for the filament and the nozzle.
  const diameter = number(plan.nozzle.diameter);
  const highFlow = plan.nozzle.flow === 'high_flow';
  const volumeType = highFlow ? 'High Flow' : 'Standard';
  const sliceInfo = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<config>',
    '  <header>',
    '    <header_item key="X-BBL-Client-Type" value="slicer"/>',
    '    <header_item key="X-BBL-Client-Version" value="02.05.04.00"/>',
    '  </header>',
    '  <plate>',
    '    <metadata key="index" value="1"/>',
    '    <metadata key="extruder_type" value="0"/>',
    `    <metadata key="nozzle_volume_type" value="${highFlow ? 1 : 0}"/>`,
    '    <metadata key="printer_model_id" value="N7"/>',
    `    <metadata key="nozzle_diameters" value="${diameter}"/>`,
    `    <metadata key="prediction" value="${seconds}"/>`,
    `    <metadata key="weight" value="${grams.toFixed(2)}"/>`,
    `    <metadata key="support_used" value="${plan.supports}"/>`,
    '    <object identify_id="1" name="model.stl" skipped="false"/>',
    `    <filament id="1" tray_info_idx="${plan.filamentId}" type="${plan.material}" color="${plan.colour}" used_m="${meters.toFixed(2)}" used_g="${grams.toFixed(2)}" group_id="0" nozzle_diameter="${plan.nozzle.diameter.toFixed(2)}" volume_type="${volumeType}"/>`,
    `    <nozzle id="0" extruder_id="1" nozzle_diameter="${diameter}" volume_type="${volumeType}"/>`,
    '  </plate>',
    '</config>',
    '',
  ].join('\n');
  const statistics = {
    version: 1,
    generator: 'bruno-bridge mock slicer',
    units: { time: 's', length: 'mm', volume: 'mm3', weight: 'g' },
    summary: {
      time: seconds,
      prepare_time: PREPARE_SECONDS,
      layer_count: layers,
      weight: Number(grams.toFixed(4)),
      filaments: [
        {
          id: 1,
          length: Number((meters * 1000).toFixed(2)),
          weight: Number(grams.toFixed(4)),
          model: { weight: Number((grams - support).toFixed(4)) },
          support: { weight: Number(support.toFixed(4)) },
        },
      ],
    },
  };
  return zipArchive([
    { name: 'Metadata/plate_1.gcode', data: gcode },
    { name: 'Metadata/plate_1.gcode.md5', data: md5 },
    {
      name: 'Metadata/plate_1.json',
      data: JSON.stringify({
        bed_type: plan.bedType,
        nozzle_diameter: plan.nozzle.diameter,
        bbox_objects: [{ id: 1, name: 'model.stl', bbox }],
      }),
    },
    {
      name: 'Metadata/project_settings.config',
      data: JSON.stringify({
        printer_model: 'Bambu Lab P2S',
        nozzle_diameter: [diameter],
        nozzle_volume_type: [volumeType],
      }),
    },
    { name: 'Metadata/slice_info.config', data: sliceInfo },
    { name: 'Metadata/plate_1.statistics.json', data: JSON.stringify(statistics) },
    ...(plan.thumbnails ? [{ name: 'Metadata/plate_1.png', data: plainPng(96, plan.colour) }] : []),
  ]);
}

/** OrcaSlicer's `result.json` for a return code; its text for the codes the mock can end with. */
function resultJson(code: number, triangles = 12): string {
  const texts: Record<number, string> = {
    0: 'Success.',
    [-2]: 'Invalid parameters to the slicer.',
    [-5]: 'The input preset file is invalid and can not be parsed.',
    [-6]: 'The input model file to the slicer can not be parsed.',
    [-50]:
      'The plate has nothing to slice: it is empty, or no object on it is both printable and fully inside the print volume.',
    [-100]:
      'Failed slicing the model. Please verify the slicing of all plates on Orca Slicer before uploading.',
  };
  return `${JSON.stringify(
    {
      error_string: texts[code] ?? 'The mock slicer was asked to fail.',
      plate_index: 0,
      return_code: code,
      sliced_plates:
        code === 0 ? [{ id: 1, sliced_time: 0, triangle_count: triangles, warning_message: '' }] : [],
      strict_mode: false,
      warnings: [],
    },
    null,
    '\t',
  )}\n`;
}

/** A preset file as the wrapper finds it: in `in/`, then among the server's presets, then the desktop's. */
function findPreset(library: PresetLibrary, kind: PresetKind, file: string): PresetFile | null {
  return (
    library[kind].find((preset) => preset.source === 'server' && preset.file === file) ??
    library[kind].find((preset) => preset.source === 'desktop' && preset.file === file) ??
    null
  );
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** The keys of `job.json` the slicer knows; any other makes it refuse the job. */
const JOB_KEYS = new Set([
  'model',
  'machine',
  'process',
  'filament',
  'rotate',
  'orient',
  'bed_type',
  'thumbnails',
  'filament_colour',
]);

/**
 * A reference to a preset, by the wrapper's rule: `<name>.json`, or one with up to three folders before it; no part
 * hidden, with a control character or a `;`, and so never a way out of the folders.
 */
function isPresetReference(name: string): boolean {
  const parts = name.split('/');
  const file = parts.pop() ?? '';
  return (
    parts.length <= 3 &&
    /^[^./;\u0000-\u001f\u007f][^/;\u0000-\u001f\u007f]{0,195}\.json$/.test(file) &&
    parts.every((part) => /^[^./;\u0000-\u001f\u007f][^/;\u0000-\u001f\u007f]{0,99}$/.test(part))
  );
}

/** `job.json` as the slicer takes it, or the reason it refuses it. What is left out takes the wrapper's default. */
function jobOf(value: Record<string, unknown> | null): SlicerJob | string {
  if (!value) return 'job.json cannot be read';
  const unknown = Object.keys(value).find((key) => !JOB_KEYS.has(key));
  if (unknown !== undefined) return `job.json has an unknown key: ${unknown}`;
  const { model, machine, process, filament } = value;
  const rotate = value.rotate ?? { x: 0, y: 0, z: 0 };
  const orient = value.orient ?? false;
  const bedType = value.bed_type ?? 'Textured PEI Plate';
  const thumbnails = value.thumbnails ?? true;
  const colour = value.filament_colour;
  if (model !== MODEL_FILE) return `job.json: model must be ${MODEL_FILE}`;
  for (const [key, name] of Object.entries({ machine, process, filament })) {
    if (typeof name !== 'string' || !isPresetReference(name)) return `job.json names no ${key} preset`;
  }
  if (
    !isRecord(rotate) ||
    ![rotate.x, rotate.y, rotate.z].every((angle) => typeof angle === 'number' && Number.isFinite(angle)) ||
    typeof orient !== 'boolean' ||
    typeof bedType !== 'string' ||
    typeof thumbnails !== 'boolean' ||
    (colour !== undefined && (typeof colour !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(colour)))
  ) {
    return 'job.json has a value of the wrong kind';
  }
  return {
    model,
    machine: machine as string,
    process: process as string,
    filament: filament as string,
    rotate: { x: rotate.x as number, y: rotate.y as number, z: rotate.z as number },
    orient,
    bed_type: bedType,
    thumbnails,
    ...(typeof colour === 'string' ? { filament_colour: colour } : {}),
  };
}

export function createMockSlicer(options: MockSlicerOptions): MockSlicer {
  const { workDir, baseDir, profilesDir, delayMs = 1500 } = options;
  const runs: string[] = [];
  const stopped: string[] = [];

  /** Slices one folder; resolves with the exit code the wrapper would leave. */
  async function slice(id: string, signal: AbortSignal): Promise<number> {
    const folder = workFolder(workDir, id);
    /** Refuses the job as the wrapper does: its reason in `run.log`, exit code 125. */
    const refuse = async (reason: string) => {
      await writeFile(join(folder.out, RUN_LOG_FILE), `[slice] ${reason}\n`);
      return 125;
    };
    const job = jobOf(await readJson(join(folder.in, JOB_FILE)));
    if (typeof job === 'string') return refuse(job);
    const library = await readPresetLibrary({ baseDir, profilesDir });
    // A plain name is a file in `in/` first; one with folders only a preset of the server or the desktop.
    const inFile = (name: string) => (name.includes('/') ? null : readJson(join(folder.in, name)));

    const machineFile = findPreset(library, 'machine', job.machine);
    const machine = (await inFile(job.machine)) ?? machineFile?.values ?? null;
    const processInput = await inFile(job.process);
    const processFile = findPreset(library, 'process', job.process);
    const filament = (await inFile(job.filament)) ?? findPreset(library, 'filament', job.filament)?.values;
    if (!machine) return refuse(`machine preset not found: ${job.machine}`);
    if (!processInput && !processFile) return refuse(`process preset not found: ${job.process}`);
    if (!filament) return refuse(`filament preset not found: ${job.filament}`);
    // OrcaSlicer skips a user preset without these, and then cannot load it.
    const presets = { machine, process: processInput ?? processFile?.values ?? {}, filament };
    for (const [kind, preset] of Object.entries(presets)) {
      if (typeof preset.name !== 'string' || typeof preset.version !== 'string' || preset.from !== 'User') {
        return refuse(`${kind} preset needs "name", "version" and "from": "User"`);
      }
    }

    let model: Buffer;
    try {
      model = await readFile(join(folder.in, job.model));
    } catch {
      return refuse(`model not found: ${job.model}`);
    }
    const directives = stlHeaderText(model);
    const delay = Number(/mock:delay=(\d+)/.exec(directives)?.[1] ?? delayMs);
    await wait(delay, signal);
    if (signal.aborted) return 143;

    const fail = async (orcaCode: number) => {
      await writeFile(join(folder.out, 'result.json'), resultJson(orcaCode));
      return 256 + orcaCode;
    };
    // A plate type OrcaSlicer does not know ends its run as invalid parameters.
    if (!Object.values(ORCA_BED_TYPES).includes(job.bed_type)) return fail(-2);
    const ended = /mock:ended=(oom-kill|signal)/.exec(directives)?.[1];
    if (ended !== undefined) {
      // The kernel ended OrcaSlicer: no `result.json`, systemd-run's summary and the wrapper's lines in the log.
      const oom = ended === 'oom-kill';
      const code = oom ? 1 : 255;
      await writeFile(
        join(folder.out, RUN_LOG_FILE),
        `[systemd-run] Finished with result: ${ended}\n` +
          (oom ? '[slice] memory limit of 3G reached\n' : '') +
          `[slice] exit code ${code} after 0.1 s\n`,
      );
      return code;
    }
    const forced = /mock:exit=(\d+)/.exec(directives)?.[1];
    if (forced !== undefined) {
      const code = Number(forced) & 0xff;
      // The wrapper's own codes leave no word of OrcaSlicer.
      return code >= 128 ? fail(code - 256) : code;
    }
    const box = stlBounds(model);
    if (!box) return fail(-6);

    const inherits = typeof filament.inherits === 'string' ? filament.inherits : null;
    const bundled = options.systemPresetsFile
      ? await readFilamentPresets(options.systemPresetsFile)
      : NO_FILAMENT_PRESETS;
    const knows =
      options.knowsPreset ??
      ((name: string) =>
        (bundled.size > 0 ? bundled.has(name) : / @BBL P2S(?: \d+(?:\.\d+)? nozzle)?$/.test(name)) ||
        name.includes('Generic') ||
        library.filament.some((preset) => preset.name === name));
    if (inherits !== null && !knows(inherits)) return fail(-5);

    // What the process says, as far as its files go: the layer height and whether it generates supports.
    const chain = processFile ? presetChain(library, processFile) : null;
    const setting = (key: string): unknown => processInput?.[key] ?? chain?.value(key);
    const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
    const name = String(processInput?.inherits ?? chain?.system ?? processFile?.name ?? '');
    const height = Number(first(setting('layer_height')) ?? /^(\d+(?:\.\d+)?)\s*mm/.exec(name)?.[1] ?? 0.2);
    const supports = ['1', 'true'].includes(String(first(setting('enable_support')) ?? '0').toLowerCase());

    let size = turnedSize(box, job.orient ? { x: 0, y: 0, z: 0 } : job.rotate);
    // "Auto-orient": the flattest way round.
    if (job.orient) size = [...size].sort((a, b) => b - a) as [number, number, number];
    if (size[0] > 256 || size[1] > 256 || size[2] > 256) return fail(-50);

    const filamentName = inherits ?? String(filament.name ?? '');
    const filamentFile = library.filament.find((preset) => preset.name === filamentName);
    const type = filamentFile ? first(presetChain(library, filamentFile).value('filament_type')) : undefined;
    // The nozzle the printer preset is for; one the files do not say is the 0.4 mm standard one.
    const machineChain = machineFile ? presetChain(library, machineFile) : null;
    const nozzle: Nozzle = {
      diameter: (machineChain && machineDiameter(machineChain)) ?? 0.4,
      flow: (machineChain && machineFlow(machineChain)) ?? 'standard',
    };
    const archive = threeMfOf({
      size: size.map((value) => Math.max(value, 0.4)) as [number, number, number],
      nozzle,
      layerHeight: Number.isFinite(height) && height > 0 ? height : 0.2,
      supports,
      material: typeof type === 'string' && type.trim() !== '' ? type.trim() : materialOf(filamentName),
      colour: (job.filament_colour ?? '#FFFFFF').toUpperCase(),
      filamentId: typeof filament.filament_id === 'string' ? filament.filament_id : '',
      bedType: normalizePlateType(job.bed_type) ?? 'cool_plate',
      thumbnails: job.thumbnails,
    });
    if (signal.aborted) return 143;
    await writeFile(join(folder.out, 'model.gcode.3mf'), archive);
    await writeFile(join(folder.out, 'result.json'), resultJson(0, (model.length - 84) / 50));
    return 0;
  }

  return {
    runs: () => [...runs],
    stopped: () => [...stopped],

    async stop(id) {
      stopped.push(id);
    },

    async run(id, { signal }) {
      runs.push(id);
      const folder = workFolder(workDir, id);
      await mkdir(folder.out, { recursive: true });
      let code: number;
      try {
        code = await slice(id, signal);
      } catch {
        // Whatever went wrong inside the mock: the slicer "crashed".
        code = 1;
      }
      if (signal.aborted) return { kind: 'aborted' };
      await writeFile(join(folder.out, 'exit_code'), `${code}\n`);
      return { kind: 'exited', code };
    },
  };
}

/** What the mock writes as the version of its presets: the OrcaSlicer version the server pins. */
const MOCK_PRESET_VERSION = '2.5.4.0';

/**
 * The process presets the server brings per nozzle, by OrcaSlicer's own names without the printer (role
 * `orcaslicer`): for the 0.4 mm nozzle the owner's choice of OrcaSlicer 2.5.4's presets for the P2S, for the others
 * all of them.
 */
export const SERVER_PROCESS_PRESETS: Readonly<Record<string, readonly string[]>> = {
  '0.2': ['0.08mm High Quality', '0.10mm Standard', '0.12mm Balanced Quality'],
  '0.4': [
    '0.16mm High Quality',
    '0.16mm Standard',
    '0.20mm High Quality',
    '0.20mm Standard',
    '0.24mm Standard',
  ],
  '0.6': ['0.18mm Balanced Quality', '0.24mm Balanced Quality', '0.30mm Standard'],
  '0.8': ['0.24mm Balanced Quality', '0.32mm Balanced Quality', '0.40mm Standard'],
};

/**
 * Writes presets into an empty base folder, the same as the server's own (a test compares them with the role's
 * files): per nozzle of the P2S a printer preset for the standard and one for the high-flow nozzle, and its process
 * profiles, each without and with tree supports. Leaves a folder that has a printer preset as it is.
 */
export async function seedMockPresets(baseDir: string): Promise<void> {
  const machines = await readdir(join(baseDir, 'machine')).catch(() => [] as string[]);
  if (machines.some((name) => name.toLowerCase().endsWith('.json'))) return;
  const write = async (kind: PresetKind, name: string, values: Record<string, unknown>) => {
    await mkdir(join(baseDir, kind), { recursive: true });
    const preset = { type: kind, from: 'User', name, ...values };
    await writeFile(join(baseDir, kind, `${name}.json`), `${JSON.stringify(preset, null, 2)}\n`);
  };
  await mkdir(join(baseDir, 'filament'), { recursive: true });
  for (const [nozzle, names] of Object.entries(SERVER_PROCESS_PRESETS)) {
    const machine = { inherits: systemMachine(Number(nozzle)), version: MOCK_PRESET_VERSION };
    await write('machine', `P2S ${nozzle} nozzle (server)`, {
      ...machine,
      default_nozzle_volume_type: ['Standard'],
    });
    await write('machine', `P2S ${nozzle} nozzle HF (server)`, {
      ...machine,
      default_nozzle_volume_type: ['High Flow'],
    });
    for (const name of names) {
      // OrcaSlicer names the preset of the 0.4 mm nozzle without the nozzle.
      const system = `${name} @BBL P2S${nozzle === '0.4' ? '' : ` ${nozzle} nozzle`}`;
      const process = { inherits: system, version: MOCK_PRESET_VERSION };
      await write('process', `${system} (server)`, { ...process, enable_support: '0' });
      await write('process', `${system} - tree supports (server)`, {
        ...process,
        enable_support: '1',
        support_type: 'tree(auto)',
        // OrcaSlicer refuses its own default here: the tip of a tree must not be thinner than the support line,
        // which is 0.82 mm for this nozzle.
        ...(nozzle === '0.8' ? { tree_support_tip_diameter: '0.82' } : {}),
      });
    }
  }
}
