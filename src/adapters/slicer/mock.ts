// A stand-in for the slicer on the server (AP-60), for `MOCK_HARDWARE=true` and the tests: it reads the work folder
// as the server's wrapper does and writes an `out/` as OrcaSlicer would – a `.gcode.3mf` the bridge's own parser
// accepts, `result.json`, `exit_code` – without slicing anything. What it "prints" is the box around the model,
// turned as asked: an outer wall per layer, a little infill and, with a profile that generates supports, a support
// column beside it. Time and grams are rough guesses from that box. Enough to build and test everything around the
// slicer; never a preview of a real print.
//
// The clean copy of a 3MF project (`model.3mf`) it reads with the bridge's own reader and prints the boxes of its
// parts: a filament per colour, a change of the filament per colour and layer, a prime tower and the purged grams. A
// colour it was given no filament for it prints in the first one without a word, as OrcaSlicer does.
//
// Several copies (`copies`) and several STLs (`others`) it lays in rows, a project's objects each on their own, as many as
// fit; what does not fit it leaves out without a word, too. Of an object with several places it copies all of them once
// for each, as 2.5.4 does.
//
// It refuses and fails as the real one does, so that those paths can be tried:
//   - a `job.json` it cannot read or with a key it does not know, a model of another name than the two, a preset file it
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
import { emptyBox, addBox, combine } from '../../services/slicing/project/matrix.ts';
import { plateBox, readProject, type Plate } from '../../services/slicing/project/read.ts';
import { stlBounds, stlHeaderText, type Box } from '../../services/slicing/stl.ts';
import {
  JOB_FILE,
  MODEL_FILE,
  ORCA_BED_TYPES,
  otherModelFile,
  PROJECT_FILE,
  RUN_LOG_FILE,
  workFolder,
  type SlicerJob,
} from '../../services/slicing/workdir.ts';
import { normalizePlateType } from '../../shared/plate.ts';
import { SLICING_MAX_COPIES, SLICING_MAX_MODELS } from '../../shared/slicing.ts';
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
  /** Every filament given, and the numbers (from 1) of those something is printed in, each with its boxes. */
  filaments: { material: string; colour: string; filamentId: string }[];
  prints: { filament: number; boxes: Rectangle[] }[];
  /** Their names. */
  objects: string[];
  bedType: string;
  thumbnails: boolean;
};

/** What is printed of a part: a box on the bed, in mm. */
type Rectangle = { x0: number; y0: number; x1: number; y1: number; z0: number; z1: number };

/** g of filament purged at a change, and in the prime tower per layer. */
const PURGED_PER_CHANGE = 0.14;
const TOWER_PER_LAYER = 0.02;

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

type Used = { id: number; grams: number; model: number; support: number; tower: number; flush: number };

function gcodeOf(plan: Plan): {
  gcode: string;
  layers: number;
  seconds: number;
  grams: number;
  changes: number;
  used: Used[];
} {
  const [sx, sy, sz] = plan.size;
  const layers = Math.max(1, Math.min(MAX_LAYERS, Math.round(sz / plan.layerHeight)));
  const x0 = BED_CENTRE - sx / 2;
  const y0 = BED_CENTRE - sy / 2;
  const perimeter = 2 * (sx + sy);
  const used = new Map<number, Used>(
    plan.prints.map(({ filament }) => [
      filament,
      { id: filament, grams: 0, model: 0, support: 0, tower: 0, flush: 0 },
    ]),
  );
  // The column of supports: a square of 6 mm beside the model, up to half its height.
  const supportLayers = plan.supports ? Math.ceil(layers / 2) : 0;
  const lines = [
    '; HEADER_BLOCK_START',
    '; generated by the mock slicer of bruno-bridge',
    `; total layer number: ${layers}`,
    `; max_z_height: ${number(layers * plan.layerHeight)}`,
    '; HEADER_BLOCK_END',
    '',
    '; CONFIG_BLOCK_START',
    `; filament_colour = ${plan.filaments.map((entry) => entry.colour).join(';')}`,
    '; CONFIG_BLOCK_END',
    '',
    '; EXECUTABLE_BLOCK_START',
    '; FEATURE: Custom',
    'G90',
    'M83 ; use relative distances for extrusion',
    'G28',
  ];
  let filament = plan.prints[0]?.filament ?? 1;
  let changes = 0;
  if (filament !== 1) lines.push(`T${filament - 1}`);
  for (let layer = 0; layer < layers; layer += 1) {
    const z = (layer + 0.5) * plan.layerHeight;
    lines.push(
      '; CHANGE_LAYER',
      `; Z_HEIGHT: ${number((layer + 1) * plan.layerHeight)}`,
      `; LAYER_HEIGHT: ${number(plan.layerHeight)}`,
      `G1 Z${number((layer + 1) * plan.layerHeight)}`,
    );
    // What is in the layer, the filament that is loaded first: no change more than needed.
    const here = plan.prints
      .map((print) => ({ ...print, boxes: print.boxes.filter((box) => box.z0 <= z && z < box.z1) }))
      .filter((print) => print.boxes.length > 0)
      .sort((a, b) => Number(b.filament === filament) - Number(a.filament === filament));
    for (const print of here) {
      const of = used.get(print.filament) as Used;
      if (print.filament !== filament) {
        filament = print.filament;
        changes += 1;
        of.flush += PURGED_PER_CHANGE;
        lines.push('G1 E-.8 F1800', '; FEATURE: Custom', `T${filament - 1}`);
        lines.push(...rectangle(x0 + sx + 12, y0, x0 + sx + 32, y0 + 20, 'Prime tower'));
      }
      for (const box of print.boxes) {
        of.model += (box.x1 - box.x0) * (box.y1 - box.y0) * plan.layerHeight * FILL * DENSITY;
        lines.push(
          ...rectangle(box.x0 + 0.45, box.y0 + 0.45, box.x1 - 0.45, box.y1 - 0.45, 'Inner wall'),
          ...rectangle(box.x0, box.y0, box.x1, box.y1, 'Outer wall'),
          'G1 E-.8 F1800',
          `G1 X${number(box.x0 + 1)} Y${number(box.y0 + 1)} F60000`,
          '; FEATURE: Sparse infill',
          `G1 X${number(box.x1 - 1)} Y${number(box.y1 - 1)} E${number(Math.hypot(box.x1 - box.x0, box.y1 - box.y0) * 0.033)}`,
        );
      }
    }
    const loaded = used.get(filament) as Used;
    if (plan.prints.length > 1) loaded.tower += TOWER_PER_LAYER;
    if (layer < supportLayers) {
      loaded.support += plan.layerHeight * 36 * 0.4 * DENSITY;
      lines.push(...rectangle(x0 + sx + 2, y0, x0 + sx + 8, y0 + 6, 'Support'));
    }
  }
  lines.push('; FEATURE: Custom', 'M104 S0', '; EXECUTABLE_BLOCK_END', '');
  const all = [...used.values()].map((of) => ({ ...of, grams: of.model + of.support + of.tower + of.flush }));
  return {
    gcode: lines.join('\n'),
    layers,
    seconds: Math.round(PREPARE_SECONDS + layers * (perimeter / 80 + 3) + changes * 90),
    grams: all.reduce((sum, of) => sum + of.grams, 0),
    changes,
    used: all,
  };
}

function threeMfOf(plan: Plan): Buffer {
  const { gcode, layers, seconds, grams, changes, used } = gcodeOf(plan);
  const md5 = createHash('md5').update(gcode).digest('hex').toUpperCase();
  const [sx, sy] = plan.size;
  const bbox = [BED_CENTRE - sx / 2, BED_CENTRE - sy / 2, BED_CENTRE + sx / 2, BED_CENTRE + sy / 2].map(
    (value) => Number(value.toFixed(2)),
  );
  const meters = (of: Used) => (of.grams * MM_PER_GRAM) / 1000;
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
    ...plan.objects.map(
      (name, index) => `    <object identify_id="${index + 1}" name="${name}" skipped="false"/>`,
    ),
    ...used.map((of) => {
      const { filamentId, material, colour } = plan.filaments[of.id - 1] as Plan['filaments'][number];
      return `    <filament id="${of.id}" tray_info_idx="${filamentId}" type="${material}" color="${colour}" used_m="${meters(of).toFixed(2)}" used_g="${of.grams.toFixed(2)}" group_id="0" nozzle_diameter="${plan.nozzle.diameter.toFixed(2)}" volume_type="${volumeType}"/>`;
    }),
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
      filament_changes: changes,
      filaments: used.map((of) => ({
        id: of.id,
        length: Number((meters(of) * 1000).toFixed(2)),
        weight: Number(of.grams.toFixed(4)),
        model: { weight: Number(of.model.toFixed(4)) },
        support: { weight: Number(of.support.toFixed(4)) },
        prime_tower: { weight: Number(of.tower.toFixed(4)) },
        flush: { weight: Number(of.flush.toFixed(4)) },
      })),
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
    ...(plan.thumbnails
      ? [{ name: 'Metadata/plate_1.png', data: plainPng(96, plan.filaments[0]?.colour ?? '#808080') }]
      : []),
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
  'filaments',
  'filament_colours',
  'arrange',
  'copies',
  'others',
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
  const { model, machine, process, filament, filaments, filament_colours: colours } = value;
  const arrange = value.arrange ?? true;
  const copies = value.copies ?? 1;
  const others = value.others ?? [];
  const rotate = value.rotate ?? { x: 0, y: 0, z: 0 };
  const orient = value.orient ?? false;
  const bedType = value.bed_type ?? 'Textured PEI Plate';
  const thumbnails = value.thumbnails ?? true;
  const colour = value.filament_colour;
  if (model !== MODEL_FILE && model !== PROJECT_FILE)
    return `job.json: model must be ${MODEL_FILE} or ${PROJECT_FILE}`;
  if ((filament === undefined) === (filaments === undefined))
    return 'job.json: exactly one of filament and filaments must be given';
  if (filaments !== undefined && (!Array.isArray(filaments) || filaments.length < 1 || filaments.length > 16))
    return 'job.json: filaments must be a list of 1 to 16 preset paths';
  const list = (filaments ?? [filament]) as unknown[];
  if (
    filaments === undefined
      ? colours !== undefined
      : !Array.isArray(colours) ||
        colours.length !== list.length ||
        !colours.every((entry) => typeof entry === 'string' && /^#[0-9A-Fa-f]{6}$/.test(entry))
  )
    return 'job.json: filament_colours must have one colour per filament';
  for (const [key, name] of [
    ['machine', machine],
    ['process', process],
    ...list.map((entry) => ['filament', entry] as const),
  ] as const) {
    if (typeof name !== 'string' || !isPresetReference(name)) return `job.json names no ${key} preset`;
  }
  if (
    !isRecord(rotate) ||
    ![rotate.x, rotate.y, rotate.z].every((angle) => typeof angle === 'number' && Number.isFinite(angle)) ||
    typeof orient !== 'boolean' ||
    typeof bedType !== 'string' ||
    typeof thumbnails !== 'boolean' ||
    typeof arrange !== 'boolean' ||
    (colour !== undefined && (typeof colour !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(colour)))
  ) {
    return 'job.json has a value of the wrong kind';
  }
  const isCount = (count: unknown): count is number =>
    typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= SLICING_MAX_COPIES;
  if (!isCount(copies)) return `job.json: copies must be a whole number from 1 to ${SLICING_MAX_COPIES}`;
  if (!Array.isArray(others) || others.length >= SLICING_MAX_MODELS || !others.every(isCount))
    return `job.json: others must be a list of at most ${SLICING_MAX_MODELS - 1} whole numbers`;
  if (others.length > 0 && model !== MODEL_FILE) return 'job.json: others are only for an STL';
  if (others.length > 0 && [rotate.x, rotate.y, rotate.z].some((angle) => angle !== 0))
    return 'job.json: with others there is no rotate, which would turn every model';
  const pieces = others.reduce((all, count) => all + count, copies);
  if (pieces > SLICING_MAX_COPIES)
    return `job.json: more than ${SLICING_MAX_COPIES} copies of all models together`;
  if (pieces > 1 && !arrange) return 'job.json: several copies are always arranged';
  return {
    model,
    machine: machine as string,
    process: process as string,
    ...(filaments === undefined
      ? { filament: filament as string }
      : { filaments: list as string[], filament_colours: colours as string[] }),
    arrange,
    copies,
    others,
    rotate: { x: rotate.x as number, y: rotate.y as number, z: rotate.z as number },
    orient,
    bed_type: bedType,
    thumbnails,
    ...(typeof colour === 'string' ? { filament_colour: colour } : {}),
  };
}

/** What OrcaSlicer leaves between two copies, in mm, and what it keeps free at the edge of the bed. */
const COPY_GAP = 2;
const COPY_EDGE = 5;

/**
 * Copies of what takes `width` by `depth` in rows around the middle of the bed: how far each lies from there, and what
 * all of them take. Only as many as fit, without a word, as OrcaSlicer does it; one is always there.
 */
function copiesOnBed(width: number, depth: number, copies: number) {
  const fitting = (length: number) =>
    Math.max(1, Math.floor((2 * BED_CENTRE - 2 * COPY_EDGE + COPY_GAP) / (length + COPY_GAP)));
  const count = Math.min(copies, fitting(width) * fitting(depth));
  const columns = Math.min(
    fitting(width),
    Math.max(Math.ceil(Math.sqrt(count)), Math.ceil(count / fitting(depth))),
  );
  const rows = Math.ceil(count / columns);
  const at = (index: number, of: number, length: number) => (index - (of - 1) / 2) * (length + COPY_GAP);
  const all = (of: number, length: number) => of * (length + COPY_GAP) - COPY_GAP;
  return {
    offsets: Array.from({ length: count }, (_, index) => ({
      x: at(index % columns, columns, width),
      y: at(Math.floor(index / columns), rows, depth),
    })),
    width: all(columns, width),
    depth: all(rows, depth),
  };
}

/** What the copies are made of: a thing with its boxes in the middle of the bed, and its name. */
type Piece = { name: string; prints: Plan['prints'] };

/** The objects of a plate and their copies, in the order they are laid: one set after the other. */
function piecesOf(plate: Plate, given: number, copies: number): Piece[] {
  const placed = plate.placed.filter(({ object }) =>
    object.parts.some((part) => part.kind === 'normal_part'),
  );
  const places = (of: (typeof placed)[number]) => placed.filter(({ object }) => object === of.object).length;
  return Array.from({ length: copies }, (_, set) =>
    placed.flatMap((entry) => {
      const piece = {
        name: `object ${entry.object.id}${set === 0 ? '' : `_${set}`}`,
        prints: printsOf({ ...plate, placed: [entry] }, given),
      };
      return Array.from({ length: set === 0 ? 1 : places(entry) }, () => piece);
    }),
  ).flat();
}

/** The whole model as one box in the middle of the bed. */
const wholeBox = ([sx, sy, sz]: [number, number, number]): Rectangle => ({
  x0: BED_CENTRE - sx / 2,
  y0: BED_CENTRE - sy / 2,
  x1: BED_CENTRE + sx / 2,
  y1: BED_CENTRE + sy / 2,
  z0: 0,
  z1: sz + 1,
});

/**
 * The boxes of a plate's parts by the filament that prints them, moved to the middle of the bed. A painted colour is
 * a box half as wide at the middle of its part. A number without a filament is printed in the first.
 */
function printsOf(plate: Plate, given: number): Plan['prints'] {
  const whole = plateBox(plate);
  const [dx, dy] = [0, 1].map(
    (axis) => BED_CENTRE - ((whole.min[axis] as number) + (whole.max[axis] as number)) / 2,
  ) as [number, number];
  const prints = new Map<number, Rectangle[]>();
  const add = (colour: number, box: Rectangle) => {
    const filament = colour > given ? 1 : colour;
    prints.set(filament, [...(prints.get(filament) ?? []), box]);
  };
  for (const { object, matrix } of plate.placed) {
    for (const part of object.parts) {
      if (part.kind !== 'normal_part') continue;
      const placed = emptyBox();
      addBox(placed, part.mesh.box, combine(part.matrix, matrix));
      const box: Rectangle = {
        x0: placed.min[0] + dx,
        y0: placed.min[1] + dy,
        x1: placed.max[0] + dx,
        y1: placed.max[1] + dy,
        z0: placed.min[2] - whole.min[2],
        z1: placed.max[2] - whole.min[2],
      };
      if (part.mesh.ownColourShows) add(part.colour, box);
      const quarter = (box.x1 - box.x0) / 4;
      for (const colour of part.mesh.painted)
        add(colour, { ...box, x0: box.x0 + quarter, x1: box.x1 - quarter });
    }
  }
  return [...prints].sort(([a], [b]) => a - b).map(([filament, boxes]) => ({ filament, boxes }));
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
    const names = job.filaments ?? [job.filament as string];
    const filaments: Record<string, unknown>[] = [];
    for (const name of names) {
      const values = (await inFile(name)) ?? findPreset(library, 'filament', name)?.values;
      if (!values) return refuse(`filament preset not found: ${name}`);
      filaments.push(values);
    }
    if (!machine) return refuse(`machine preset not found: ${job.machine}`);
    if (!processInput && !processFile) return refuse(`process preset not found: ${job.process}`);
    // OrcaSlicer skips a user preset without these, and then cannot load it.
    const presets: [string, Record<string, unknown>][] = [
      ['machine', machine],
      ['process', processInput ?? processFile?.values ?? {}],
      ...filaments.map((values): [string, Record<string, unknown>] => ['filament', values]),
    ];
    for (const [kind, preset] of presets) {
      if (typeof preset.name !== 'string' || typeof preset.version !== 'string' || preset.from !== 'User') {
        return refuse(`${kind} preset needs "name", "version" and "from": "User"`);
      }
    }

    const counts = [job.copies ?? 1, ...(job.others ?? [])];
    const models: { name: string; bytes: Buffer }[] = [];
    for (const [index] of counts.entries()) {
      const name = index === 0 ? job.model : otherModelFile(index - 1);
      try {
        models.push({ name, bytes: await readFile(join(folder.in, name)) });
      } catch {
        return refuse(`model not found: ${name}`);
      }
    }
    const model = models[0]!.bytes;
    const isProject = job.model === PROJECT_FILE;
    const directives = isProject ? '' : models.map(({ bytes }) => stlHeaderText(bytes)).join(' ');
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
    // The clean copy has one plate; one the bridge's own reader refuses is none OrcaSlicer would read either.
    const plate = isProject
      ? await readProject(join(folder.in, job.model)).then(
          (project) => project.plates[0] ?? null,
          () => null,
        )
      : null;
    const box = isProject ? plate && plateBox(plate) : stlBounds(model);
    const otherBoxes = models.slice(1).map(({ bytes }) => stlBounds(bytes));
    if (!box || otherBoxes.includes(null)) return fail(-6);

    const inheritedBy = (values: Record<string, unknown>) =>
      typeof values.inherits === 'string' ? values.inherits : null;
    const bundled = options.systemPresetsFile
      ? await readFilamentPresets(options.systemPresetsFile)
      : NO_FILAMENT_PRESETS;
    const knows =
      options.knowsPreset ??
      ((name: string) =>
        (bundled.size > 0 ? bundled.has(name) : / @BBL P2S(?: \d+(?:\.\d+)? nozzle)?$/.test(name)) ||
        name.includes('Generic') ||
        library.filament.some((preset) => preset.name === name));
    for (const values of filaments) {
      const inherits = inheritedBy(values);
      if (inherits !== null && !knows(inherits)) return fail(-5);
    }

    // What the process says, as far as its files go: the layer height and whether it generates supports.
    const chain = processFile ? presetChain(library, processFile) : null;
    const setting = (key: string): unknown => processInput?.[key] ?? chain?.value(key);
    const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
    const name = String(processInput?.inherits ?? chain?.system ?? processFile?.name ?? '');
    const height = Number(first(setting('layer_height')) ?? /^(\d+(?:\.\d+)?)\s*mm/.exec(name)?.[1] ?? 0.2);
    const supports = ['1', 'true'].includes(String(first(setting('enable_support')) ?? '0').toLowerCase());

    const sizeOf = (of: Box) => {
      const size = turnedSize(of, job.orient ? { x: 0, y: 0, z: 0 } : job.rotate);
      // "Auto-orient": the flattest way round.
      return job.orient ? (size.sort((a, b) => b - a) as [number, number, number]) : size;
    };
    const sizes = [box, ...otherBoxes].map((of) => sizeOf(of!));
    if (sizes.flat().some((length) => length > 256)) return fail(-50);

    const colours = job.filament_colours ?? [job.filament_colour ?? '#FFFFFF'];
    const given = filaments.map((values, index) => {
      const name = inheritedBy(values) ?? String(values.name ?? '');
      const file = library.filament.find((preset) => preset.name === name);
      const type = file ? first(presetChain(library, file).value('filament_type')) : undefined;
      return {
        material: typeof type === 'string' && type.trim() !== '' ? type.trim() : materialOf(name),
        colour: (colours[index] ?? '#FFFFFF').toUpperCase(),
        filamentId: typeof values.filament_id === 'string' ? values.filament_id : '',
      };
    });
    // The nozzle the printer preset is for; one the files do not say is the 0.4 mm standard one.
    const machineChain = machineFile ? presetChain(library, machineFile) : null;
    const nozzle: Nozzle = {
      diameter: (machineChain && machineDiameter(machineChain)) ?? 0.4,
      flow: (machineChain && machineFlow(machineChain)) ?? 'standard',
    };
    const boxes = sizes.map((size) => size.map((value) => Math.max(value, 0.4)) as [number, number, number]);
    // The room each of them is given: that of the largest.
    const printed = [0, 1, 2].map((axis) => Math.max(...boxes.map((size) => size[axis]!))) as [
      number,
      number,
      number,
    ];
    const copies = job.copies ?? 1;
    const inColours =
      plate !== null && plate.shown.concat(plate.colours).some((colour) => colour > 1) && !job.orient;
    // OrcaSlicer arranges the objects of a plate on their own, here in rows with room for the largest.
    const apart = plate !== null && plate.placed.length > 1 && copies > 1;
    const pieces = apart
      ? piecesOf(plate, given.length, copies)
      : counts.flatMap((count, index) =>
          Array.from({ length: count }, (_, copy) => ({
            name: `${isProject ? 'object 1' : models[index]!.name}${copy ? `_${copy}` : ''}`,
            prints: inColours
              ? printsOf(plate, given.length)
              : [{ filament: 1, boxes: [wholeBox(boxes[index]!)] }],
          })),
        );
    const sides = (axis: 0 | 1) =>
      apart ? Math.max(...plate.placed.map(({ box }) => box.max[axis]! - box.min[axis]!)) : printed[axis];
    const { offsets, width, depth } = copiesOnBed(sides(0), sides(1), pieces.length);
    const laid = offsets.map((offset, index) => ({ ...pieces[index]!, ...offset }));
    const prints = new Map<number, Rectangle[]>();
    for (const { prints: of, x, y } of laid)
      for (const { filament, boxes } of of)
        prints.set(filament, [
          ...(prints.get(filament) ?? []),
          ...boxes.map((box) => ({ ...box, x0: box.x0 + x, x1: box.x1 + x, y0: box.y0 + y, y1: box.y1 + y })),
        ]);
    const archive = threeMfOf({
      size: [width, depth, printed[2]],
      nozzle,
      layerHeight: Number.isFinite(height) && height > 0 ? height : 0.2,
      supports,
      filaments: given,
      prints: [...prints].sort(([a], [b]) => a - b).map(([filament, boxes]) => ({ filament, boxes })),
      objects:
        plate && !apart
          ? plate.placed.flatMap(() => laid.map(({ name }) => name))
          : laid.map(({ name }) => name),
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
