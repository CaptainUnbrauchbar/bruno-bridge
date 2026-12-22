// What the slicing tests share: folders with presets as the server and the desktop hold them, a slot as the slot
// list shows it, and G-code in the form OrcaSlicer writes.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SlicerConfig } from '../../src/config.ts';
import type { PresetKind } from '../../src/services/slicing/presets.ts';
import type { Slot } from '../../src/shared/slots.ts';
import type { Spool } from '../../src/shared/spools.ts';
import { writeCleanCopy } from '../../src/services/slicing/project/copy.ts';
import { colourMapOf, type copyInProcess } from '../../src/services/slicing/project/process.ts';

export const SERVER_MACHINE = 'P2S 0.4 nozzle (server)';
export const SYSTEM_MACHINE = 'Bambu Lab P2S 0.4 nozzle';

export type SlicingDirs = {
  root: string;
  dataDir: string;
  slicer: SlicerConfig;
  /** Removes everything again. */
  remove(): void;
};

/** A fresh set of folders: the data folder and the slicer's three, all empty. */
export function slicingDirs(): SlicingDirs {
  const root = mkdtempSync(join(tmpdir(), 'bruno-slicing-'));
  const slicer: SlicerConfig = {
    kind: 'mock',
    workDir: join(root, 'work'),
    baseDir: join(root, 'base'),
    profilesDir: join(root, 'profiles'),
    filamentIdsFile: join(root, 'bambu_filament_ids.json'),
    systemPresetsFile: join(root, 'BBL.opc'),
    command: ['slice', '{id}'],
    stopCommand: ['slice', '--stop', '{id}'],
    timeoutSeconds: 30,
  };
  return {
    root,
    dataDir: join(root, 'data'),
    slicer,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Writes a preset file as OrcaSlicer does: `<name>.json` in the kind's folder, or in a sub-folder of it. */
export function writePreset(
  dir: string,
  kind: PresetKind,
  name: string,
  values: Record<string, unknown> = {},
  folder = '',
): string {
  const file = join(dir, kind, folder, `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: kind, from: 'User', name, version: '2.5.4.0', ...values }));
  return file;
}

/** The server's printer preset for a nozzle, as its role names them. */
export const serverMachine = (diameter: string, highFlow = false) =>
  `P2S ${diameter} nozzle${highFlow ? ' HF' : ''} (server)`;
/** One of the server's process profiles for the 0.4 mm nozzle, and its file. */
export const SERVER_PROFILE = '0.20mm Standard @BBL P2S (server)';
export const SERVER_TREE_PROFILE = '0.20mm Standard @BBL P2S - tree supports (server)';

/**
 * The server's presets as its role installs them, in part: the printer presets of the 0.4, 0.6 and 0.8 mm nozzles
 * (standard and high flow), four of the ten process profiles of the 0.4 mm nozzle, and one of the 0.6 and one of
 * the 0.8 mm nozzle.
 */
export function writeServerPresets(baseDir: string): void {
  for (const diameter of ['0.4', '0.6', '0.8']) {
    const inherits = `Bambu Lab P2S ${diameter} nozzle`;
    writePreset(baseDir, 'machine', serverMachine(diameter), {
      inherits,
      default_nozzle_volume_type: ['Standard'],
    });
    writePreset(baseDir, 'machine', serverMachine(diameter, true), {
      inherits,
      default_nozzle_volume_type: ['High Flow'],
    });
  }
  writePreset(baseDir, 'process', SERVER_PROFILE, {
    inherits: '0.20mm Standard @BBL P2S',
    enable_support: '0',
  });
  writePreset(baseDir, 'process', SERVER_TREE_PROFILE, {
    inherits: '0.20mm Standard @BBL P2S',
    enable_support: '1',
    support_type: 'tree(auto)',
  });
  writePreset(baseDir, 'process', '0.16mm High Quality @BBL P2S (server)', {
    inherits: '0.16mm High Quality @BBL P2S',
    enable_support: '0',
  });
  writePreset(baseDir, 'process', '0.24mm Standard @BBL P2S (server)', {
    inherits: '0.24mm Standard @BBL P2S',
    enable_support: '0',
  });
  writePreset(baseDir, 'process', '0.30mm Standard @BBL P2S 0.6 nozzle (server)', {
    inherits: '0.30mm Standard @BBL P2S 0.6 nozzle',
    enable_support: '0',
  });
  writePreset(baseDir, 'process', '0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)', {
    inherits: '0.24mm Balanced Quality @BBL P2S 0.8 nozzle',
    enable_support: '0',
  });
}

/** OrcaSlicer's list of filament IDs, in its form, with made-up ids of its own. */
export function writeFilamentIds(file: string): void {
  writeFileSync(
    file,
    JSON.stringify({
      filaments: {
        OFtest001: { bambu_id: 'GFA00', vendor: 'Bambu Lab', type: 'PLA', name: 'Bambu PLA Basic' },
        OFtest002: { bambu_id: 'GFL99', vendor: 'Generic', type: 'PLA', name: 'Generic PLA' },
        OFtest003: { bambu_id: 'GFG99', vendor: 'Generic', type: 'PETG', name: 'Generic PETG' },
        OFtest004: { bambu_id: 'GFG97', vendor: 'Generic', type: 'PCTG', name: 'Generic PCTG' },
        OFtest005: { bambu_id: 'GFU98', vendor: 'Generic', type: 'TPU-AMS', name: 'Generic TPU for AMS' },
        OFtest006: { bambu_id: 'GFG03', vendor: 'Bambu Lab', type: 'PETG', name: 'Bambu PETG Matte' },
      },
    }),
  );
}

export const spool = (overrides: Partial<Spool> = {}): Spool => ({
  id: 7,
  name: 'PLA Basic White',
  material: 'PLA',
  color_name: 'White',
  color_hex: '#FFFFFF',
  maker: 'Bambu Lab',
  diameter_mm: 1.75,
  nozzle_temp_min: 190,
  nozzle_temp_max: 230,
  bed_temp_min: 35,
  bed_temp_max: 55,
  quantity_g: 800,
  nominal_weight_g: 1000,
  nfc_uid: null,
  bambu_tray_uuid: null,
  tray_info_idx: 'GFA00',
  filament_id: 'GFA00',
  slicer_preset: null,
  updated_at: '2026-12-20T10:00:00Z',
  synced_at: '2026-12-20T10:00:00Z',
  ...overrides,
});

/** AMS slot A1 with white PLA as the printer reports it, without an assigned spool. */
export const slot = (overrides: Partial<Slot> = {}): Slot => ({
  ams_id: 0,
  tray_id: 0,
  external: false,
  present: true,
  state: 11,
  in_use: false,
  reported: {
    tray_type: 'PLA',
    tray_info_idx: 'GFA00',
    color_hex: '#FFFFFFFF',
    nozzle_temp_min: 190,
    nozzle_temp_max: 230,
    cali_idx: -1,
    bambu: true,
    tray_uuid: null,
    remain_percent: 80,
  },
  assignment: null,
  spool: null,
  unverified: false,
  unknown_bambu_spool: false,
  ...overrides,
});

/** G-code as chunks, as a stream hands it in. */
export async function* chunks(text: string, size = 64): AsyncIterable<Uint8Array> {
  const bytes = Buffer.from(text, 'latin1');
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

/**
 * A few layers of a 20 mm square as OrcaSlicer 2.5.4 writes them for the P2S: its header and settings, the start
 * sequence with a relative move and the purge line, per layer an inner wall, the outer wall (with one of the
 * printer's indented lines in it and a wipe after it), sparse infill and a support square beside the model; then
 * the end sequence, with a move that prints after the end of the print.
 */
export function squareGcode(layers = 3, layerHeight = 0.2): string {
  const lines = [
    '; HEADER_BLOCK_START',
    '; generated by OrcaSlicer 2.5.4 on 2026-12-20 at 12:00:00',
    `; total layer number: ${layers}`,
    '; HEADER_BLOCK_END',
    '',
    '; CONFIG_BLOCK_START',
    '; filament_colour = #F2754E',
    '; CONFIG_BLOCK_END',
    '',
    '; EXECUTABLE_BLOCK_START',
    '; FEATURE: Custom',
    'M83 ; use relative distances for extrusion',
    'G91',
    'G1 Z10 F1200',
    'G90',
    'G1 X50 Y0 F18000',
    'G1 X100 E20 F1200', // the purge line: printed, but no part of the model
  ];
  for (let layer = 1; layer <= layers; layer += 1) {
    const z = (layer * layerHeight).toFixed(2);
    lines.push(
      '; CHANGE_LAYER',
      `; Z_HEIGHT: ${z}`,
      `; LAYER_HEIGHT: ${layerHeight}`,
      'G1 E-.8 F1800',
      `G1 X100.45 Y100.45 Z${z} F60000`,
      'G1 E.8 F1800',
      '; FEATURE: Inner wall',
      '; LINE_WIDTH: 0.45',
      'G1 F8425',
      'G1 X119.55 Y100.45 E.6',
      'G1 X119.55 Y119.55 E.6',
      'G1 X100.45 Y119.55 E.6',
      'G1 X100.45 Y100.45 E.6',
      'G1 X100 Y100 F60000',
      '; FEATURE: Outer wall',
      '; LINE_WIDTH: 0.42',
      'G1 F8425',
      'G1 X110 Y100 E.3',
      'G1 X120 Y100 E.3',
      'G1 X120 Y120 E.6',
      '  M971 S11 C10 O0',
      'G1 X100 Y120 E.6',
      'G1 X100 Y100 E.6',
      'G1 E-.5 F1800',
      '; WIPE_START',
      'G1 F12000',
      'G1 X102 Y100 E-.3',
      '; WIPE_END',
      'G1 X101 Y101 F60000',
      '; FEATURE: Sparse infill',
      '; LINE_WIDTH: 0.45',
      'G1 X119 Y119 E.8',
      'G1 X130 Y100 F60000',
      '; FEATURE: Support',
      '; LINE_WIDTH: 0.42',
      'G1 X136 Y100 E.2',
      'G1 X136 Y106 E.2',
      'G1 X130 Y106 E.2',
      'G1 X130 Y100 E.2',
    );
  }
  lines.push(
    '; FEATURE: Custom',
    'G1 X0 Y250 F18000',
    'M104 S0',
    '; EXECUTABLE_BLOCK_END',
    '; FEATURE: Outer wall',
    'G1 X50 Y250 E5',
    '',
  );
  return lines.join('\n');
}

/** A text as OrcaSlicer's profile bundle stores one: its length in eight bytes, little endian, then the text. */
export function packedText(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(bytes.length));
  return Buffer.concat([length, bytes]);
}

/** A count in eight bytes, little endian, as the bundle writes the length of a list. */
const count64 = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

/**
 * The setting keys of a made-up bundle, a few of 2.5.4's: the bundle names each key once, in a table near its
 * start, and a preset names a setting by its index there.
 */
export const BUNDLE_KEYS = [
  'bottom_shell_layers',
  'compatible_printers_condition',
  'filament_type',
  'filament_vendor',
  'inherits',
  'nozzle_temperature',
  'required_nozzle_HRC',
  'upward_compatible_machine',
  'compatible_printers',
  'filament_start_gcode',
] as const;

/** A setting of a preset as the bundle stores it: the index of its key (2 bytes), then its value. */
export function packedSetting(key: (typeof BUNDLE_KEYS)[number], value: Buffer): Buffer {
  const index = Buffer.alloc(2);
  index.writeUInt16LE(BUNDLE_KEYS.indexOf(key));
  return Buffer.concat([index, value]);
}

/** A list of texts as a setting's value: the number of entries (8 bytes), then the entries. */
export const packedList = (texts: readonly string[]) =>
  Buffer.concat([count64(texts.length), ...texts.map(packedText)]);

/** The start of a bundle: its magic, the vendor and the version, and the table of setting keys. */
export function bundleHead(keys: readonly string[] = BUNDLE_KEYS): Buffer {
  return Buffer.concat([
    Buffer.from('ZCRO\u0002\u0000\u0000\u0000', 'latin1'),
    count64(0),
    Buffer.from([0xff, 0xe3, 0x00, 0x4f, 2, 0, 0, 0]),
    packedText('BBL'),
    packedText('2.8.0.16'),
    count64(keys.length),
    ...keys.map(packedText),
  ]);
}

/**
 * A filament preset as it stands in the bundle: its name, the path of its file, then its own settings – their
 * number (4 bytes), `compatible_printers` with the printer presets it is for among them. `file`: the file's name
 * where it differs from the preset's (a name with a `/`). `settings`: more settings, after `compatible_printers`.
 */
export function packedFilament(
  name: string,
  printers: readonly string[] | null,
  file = name,
  settings: readonly Buffer[] = [],
): Buffer {
  const own = [
    ...(printers === null ? [] : [packedSetting('compatible_printers', packedList(printers))]),
    packedSetting('filament_start_gcode', packedList(['; filament start gcode\n'])),
    packedSetting('filament_vendor', packedText('Bambu Lab')),
    ...settings,
  ];
  const number = Buffer.alloc(4);
  number.writeUInt32LE(own.length);
  return Buffer.concat([
    packedText('GFSA00_00'),
    packedText(name),
    packedText(`filament/${file}.json`),
    number,
    ...own,
    Buffer.from([0, 0, 0x24, 0x40, 0, 0, 0, 0, 0, 0, 0x28, 0x40]),
  ]);
}

/** A bundle of filament presets for the P2S: `[name, the nozzles it lists]`. */
export function filamentBundle(presets: readonly (readonly [string, readonly number[]])[]): Buffer {
  return Buffer.concat([
    bundleHead(),
    ...presets.map(([name, nozzles]) =>
      packedFilament(
        name,
        nozzles.map((nozzle) => `Bambu Lab P2S ${nozzle.toFixed(1)} nozzle`),
      ),
    ),
  ]);
}

/**
 * Some of OrcaSlicer 2.5.4's filament presets for the P2S with the nozzles each lists, as its bundle says: enough
 * for the filaments of these tests.
 */
export const SYSTEM_FILAMENTS: readonly (readonly [string, readonly number[]])[] = [
  ['Bambu PLA Basic @BBL P2S', [0.4]],
  ['Bambu PLA Basic @BBL P2S 0.2 nozzle', [0.2]],
  ['Bambu PLA Basic @BBL P2S 0.6 nozzle', [0.6]],
  ['Bambu PLA Basic @BBL P2S 0.8 nozzle', [0.8]],
  ['Bambu PETG Matte @BBL P2S 0.2 nozzle', [0.2]],
  ['Bambu PETG Matte @BBL P2S 0.4 nozzle', [0.4]],
  ['Bambu PETG Matte @BBL P2S 0.6 nozzle', [0.6]],
  ['Bambu PETG Matte @BBL P2S 0.8 nozzle', [0.8]],
  ['Generic PLA @BBL P2S', [0.4, 0.6, 0.8]],
  ['Generic PLA @BBL P2S 0.2 nozzle', [0.2]],
  ['Generic PETG @BBL P2S', [0.4, 0.6, 0.8]],
  ['Generic PETG @BBL P2S 0.2 nozzle', [0.2]],
  ['Generic PCTG @BBL P2S', [0.4, 0.6, 0.8]],
  ['Generic TPU for AMS @BBL P2S', [0.4, 0.6, 0.8]],
];

/** Writes OrcaSlicer's bundle of system presets, as far as the bridge reads it. */
export function writeSystemPresets(file: string, presets = SYSTEM_FILAMENTS): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, filamentBundle(presets));
}

/** The clean copy without a process for each: `process.test.ts` and `entry.test.ts` have the real one. */
export const copyHere: typeof copyInProcess = async ({ filaments, ...input }) => {
  const { plate, ...copy } = await writeCleanCopy({
    ...input,
    colours: (used) => colourMapOf(filaments, used),
  });
  return { ...copy, plate: plate.number, colours: plate.colours };
};
