// The preview of a sliced result (AP-60, choice B19): a plate's G-code turned into a "bruno layer preview" file
// (BLP v1, the format in `src/shared/slicing.ts`) – per layer the paths the G-code prints, by feature, quantised and
// packed – which the app decodes and draws with its own three.js, with a slider through the layers. Ported from the
// reference converter of the format's design (2026-12-20).
//
// Pure: G-code in, the file out. No Hono, no database, no file names – the slicing service hands in the stream and
// stores what comes out, so another converter can take this one's place behind `PreviewBuilder`.
//
// What it reads of the G-code: `../gcode/reader.ts`.
//
// A path ends where the feature, the width or the filament changes. Every path is simplified (Ramer–Douglas–Peucker,
// 0.03 mm), rounded to the grid of 0.02 mm and freed of repeated points, as it ends – so the G-code is never held,
// only the paths. A print over the budget of segments is reduced step by step (`reduced` in the header): simplified
// further, then its sparse infill thinned, at last only walls and supports kept. One that is still over twice the
// budget has no preview.
//
// The G-code is a stranger's by way of OrcaSlicer, and this runs inside the bridge, which has a printer to watch:
// nothing it reads grows without a bound (a line, a path, the pieces of an arc, a coordinate, the layers), and the
// long steps – reducing, writing the file – let the rest of the bridge run in between and can be told to stop.
//
// The paths are kept packed (`PreviewPathStore`): three small numbers per path and its points in one row of whole
// numbers, 8 bytes a path and 8 a point. As objects a path cost about 250 bytes before its first point, and a print
// of a million short lines ran the bridge out of memory long before the budget of segments said a word. A long path
// is read and simplified in pieces (`maxPathPoints`), and the pieces are joined again when the file is written, so a
// long wall or a line of gyroid infill is one path in the file.

import {
  BLP_FEATURES,
  BLP_FORMAT,
  BLP_MAGIC,
  BLP_MAJOR,
  BLP_MINOR,
  BLP_PREAMBLE_BYTES,
  BLP_XY_QUANTUM_MM,
  BLP_Z_QUANTUM_MM,
  type BlpFeature,
  type SlicingPreviewHeader,
} from '../../shared/slicing.ts';
import { readGcode, TooManyLayersError, type GcodeLayer } from '../gcode/reader.ts';

export type PreviewFile = {
  /** The BLP file, not compressed. */
  file: Buffer;
  header: SlicingPreviewHeader;
  /** The names of features in the G-code that the bridge does not know; drawn as `other`. */
  unknownFeatures: string[];
};

/**
 * What turns a plate's G-code into the preview the app draws; the slicing service knows nothing else of it.
 * Aborting `signal` ends the build with a `PreviewAbortedError`.
 */
export type PreviewBuilder = (
  gcode: AsyncIterable<Uint8Array>,
  options?: { signal?: AbortSignal },
) => Promise<PreviewFile>;

export type PreviewOptions = {
  /**
   * Above this many segments the preview is reduced; a path counts for at least two of them. Default 2 million.
   */
  maxSegments?: number;
  /** How far a simplified path may leave the printed one, in mm. Default 0.03. */
  toleranceMm?: number;
  /**
   * A path is read and simplified in pieces of this many points, joined again in the file. Default
   * `PREVIEW_MAX_PATH_POINTS`; the tests take other values to compare.
   */
  maxPathPoints?: number;
  /** Ends the build early, with a `PreviewAbortedError`. */
  signal?: AbortSignal;
};

export const PREVIEW_DEFAULTS = { maxSegments: 2_000_000, toleranceMm: 0.03 } as const;

/** A print whose paths or layers are too many even after every reduction: it gets no preview. */
export class PreviewTooLargeError extends Error {
  constructor(what: string) {
    super(`No preview: ${what}`);
    this.name = 'PreviewTooLargeError';
  }
}

/** A build that was told to stop. */
export class PreviewAbortedError extends Error {
  constructor() {
    super('The preview was not finished: its build was stopped');
    this.name = 'PreviewAbortedError';
  }
}

/**
 * A path is closed and begun again at this many points, so that an endless one is counted and simplified in pieces.
 * Small on purpose: simplifying takes time with the square of the points where none can go (a zigzag), and a path
 * is simplified in one go – a thousand points are a millisecond or two, a hundred thousand ten seconds in which the
 * bridge would do nothing else. The pieces are joined again when the file is written: the cut costs a path nothing
 * but the point it was made at.
 */
export const PREVIEW_MAX_PATH_POINTS = 1024;
/** After this long the build lets the rest of the bridge run before it goes on. */
const TURN_MS = 15;

const featureId = (feature: BlpFeature) => BLP_FEATURES.indexOf(feature);
const SPARSE_INFILL = featureId('sparse_infill');
/** What stays when everything else has to go: the outline of the model and what holds it up. */
const OUTLINE = new Set(
  (['outer_wall', 'overhang_wall', 'support', 'support_interface', 'support_transition'] as const).map(
    featureId,
  ),
);
/** `kind` is the feature id plus 32 times the filament. */
const KIND_FILAMENT = 32;

/** In `kind` of a stored path: it goes on where the path before it ended (a long path, cut for its length). */
const KIND_CONTINUES = 0x8000;
const KIND_MASK = 0x7fff;
/** The feature id in `kind`: its lowest five bits. */
const FEATURE_MASK = KIND_FILAMENT - 1;

const grown = <T extends Uint16Array | Uint32Array | Int32Array>(array: T, needed: number): T => {
  if (needed <= array.length) return array;
  // Half as much again: a full double would hold up to twice what is used.
  const larger = new (array.constructor as new (length: number) => T)(
    Math.max(needed, Math.ceil(array.length * 1.5)),
  );
  larger.set(array);
  return larger;
};

/**
 * The paths kept so far, packed, in the order they were printed: per path its `kind` (feature id plus 32 times the
 * filament, as in the file, and `KIND_CONTINUES`), its width in steps of 0.01 mm and the number of its points; the
 * points of all paths one after the other, `x, y` on the grid. 8 bytes a path and 8 a point, whatever their number.
 * A layer knows only how many of the paths are its own.
 */
export class PreviewPathStore {
  /** Paths in the store. */
  count = 0;
  /** Numbers of `points` in use: two per point. */
  used = 0;
  kinds = new Uint16Array(256);
  widths = new Uint16Array(256);
  sizes = new Uint32Array(256);
  points = new Int32Array(2048);

  /** Appends a path of at least two points, given as `[x0, y0, x1, y1, …]` on the grid. */
  add(kind: number, width: number, points: ArrayLike<number>): void {
    this.kinds = grown(this.kinds, this.count + 1);
    this.widths = grown(this.widths, this.count + 1);
    this.sizes = grown(this.sizes, this.count + 1);
    this.points = grown(this.points, this.used + points.length);
    this.kinds[this.count] = kind;
    this.widths[this.count] = Math.min(0xffff, Math.max(0, width));
    this.sizes[this.count] = points.length / 2;
    this.points.set(points, this.used);
    this.count += 1;
    this.used += points.length;
  }

  /** Segments of all paths: a path of n points has n - 1. */
  get segments(): number {
    return this.used / 2 - this.count;
  }

  /** The memory the store holds, in bytes. */
  get byteLength(): number {
    return this.kinds.byteLength + this.widths.byteLength + this.sizes.byteLength + this.points.byteLength;
  }
}

/** A layer, and how many of the stored paths are its own. */
type Layer = { read: GcodeLayer; paths: number };

/**
 * Ramer–Douglas–Peucker over absolute points `[x0, y0, x1, y1, …]`: drops every point that lies within `tolerance`
 * of the line between the points kept around it. First and last point always stay.
 */
export function simplifyPath(points: ArrayLike<number>, tolerance: number): number[] {
  const count = points.length / 2;
  if (count <= 2 || tolerance <= 0) return Array.from(points);
  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const stack: number[] = [0, count - 1];
  const limit = tolerance * tolerance;
  while (stack.length > 0) {
    const last = stack.pop() as number;
    const first = stack.pop() as number;
    const ax = points[first * 2] as number;
    const ay = points[first * 2 + 1] as number;
    const dx = (points[last * 2] as number) - ax;
    const dy = (points[last * 2 + 1] as number) - ay;
    const length = dx * dx + dy * dy;
    let worst = -1;
    let worstDistance = limit;
    for (let index = first + 1; index < last; index += 1) {
      const px = (points[index * 2] as number) - ax;
      const py = (points[index * 2 + 1] as number) - ay;
      // The distance to the piece between the two ends, not to the endless line: a closed outline has no line.
      const along = length === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / length));
      const ox = px - along * dx;
      const oy = py - along * dy;
      const distance = ox * ox + oy * oy;
      if (distance > worstDistance) {
        worst = index;
        worstDistance = distance;
      }
    }
    if (worst !== -1) {
      keep[worst] = 1;
      stack.push(first, worst, worst, last);
    }
  }
  const kept: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (keep[index]) kept.push(points[index * 2] as number, points[index * 2 + 1] as number);
  }
  return kept;
}

/** Points in mm to the grid, without a point that falls on the one before it. */
function toGrid(points: readonly number[]): number[] {
  const grid: number[] = [];
  for (let index = 0; index < points.length; index += 2) {
    const qx = Math.round((points[index] as number) / BLP_XY_QUANTUM_MM);
    const qy = Math.round((points[index + 1] as number) / BLP_XY_QUANTUM_MM);
    if (grid.length > 0 && grid[grid.length - 2] === qx && grid[grid.length - 1] === qy) continue;
    grid.push(qx, qy);
  }
  return grid;
}

/** Bytes that grow, with the format's varints. */
class Bytes {
  private buffer = Buffer.alloc(1 << 16);
  length = 0;

  private room(bytes: number) {
    if (this.length + bytes <= this.buffer.length) return;
    const larger = Buffer.alloc(Math.max(this.buffer.length * 2, this.length + bytes));
    this.buffer.copy(larger, 0, 0, this.length);
    this.buffer = larger;
  }

  /** An unsigned whole number below 2^32 as LEB128. */
  unsigned(value: number) {
    this.room(5);
    let rest = value >>> 0;
    while (rest >= 0x80) {
      this.buffer[this.length++] = (rest & 0x7f) | 0x80;
      rest >>>= 7;
    }
    this.buffer[this.length++] = rest;
  }

  /** A signed whole number, zigzag: 0, -1, 1, -2 … as 0, 1, 2, 3 … */
  signed(value: number) {
    this.unsigned(value >= 0 ? value * 2 : -value * 2 - 1);
  }

  bytes(): Buffer {
    return this.buffer.subarray(0, this.length);
  }
}

/**
 * Builds the preview file from a plate's G-code, read as it comes. A G-code without layer marks gives a file
 * without layers, never an error. Throws `PreviewTooLargeError` for a print over twice the budget of segments after
 * every reduction.
 */
export async function buildPreview(
  gcode: AsyncIterable<Uint8Array>,
  options: PreviewOptions = {},
): Promise<PreviewFile> {
  const maxSegments = options.maxSegments ?? PREVIEW_DEFAULTS.maxSegments;
  const baseTolerance = options.toleranceMm ?? PREVIEW_DEFAULTS.toleranceMm;
  const maxPathPoints = Math.max(2, options.maxPathPoints ?? PREVIEW_MAX_PATH_POINTS);
  const { signal } = options;

  let turnSince = performance.now();
  /** Whether this build has had the processor for its turn. */
  const due = () => performance.now() - turnSince >= TURN_MS;
  /** Lets the rest of the bridge run when this build has had its turn, and ends it when it was told to stop. */
  async function breathe(): Promise<void> {
    if (signal?.aborted) throw new PreviewAbortedError();
    if (!due()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    turnSince = performance.now();
    if (signal?.aborted) throw new PreviewAbortedError();
  }

  const layers: Layer[] = [];
  const store = new PreviewPathStore();

  // How far the preview is reduced, and what that means for the paths still to come.
  let level = 0;
  let tolerance = baseTolerance;
  /**
   * What the budget weighs: the segments kept, a path counting for at least two. A path of one segment costs as
   * much to keep as one of two (its two points and itself), so a print of nothing but single lines would
   * otherwise hold twice the memory before the budget speaks.
   */
  let load = 0;
  const loadOf = (points: number) => Math.max(2, points - 1);
  /** Sparse infill is kept in every this many layers; 0: in none. */
  let infillEvery = 1;
  let outlineOnly = false;
  const keeps = (candidate: number, layerIndex: number) => {
    if (outlineOnly) return OUTLINE.has(candidate);
    if (candidate !== SPARSE_INFILL) return true;
    return infillEvery !== 0 && layerIndex % infillEvery === 0;
  };

  /**
   * One step further: simplify more, then thin the sparse infill, at last keep the outline only. Goes over every
   * path there is, so it takes its turns. The store is packed down in place: what is kept never lies behind where
   * it was read.
   */
  async function reduce(): Promise<void> {
    level += 1;
    if (level <= 2) tolerance = baseTolerance * 2 ** level;
    else if (level === 3) infillEvery = 2;
    else if (level === 4) infillEvery = 4;
    else if (level === 5) infillEvery = 0;
    else outlineOnly = true;
    const gridTolerance = tolerance / BLP_XY_QUANTUM_MM;
    let read = 0;
    let readAt = 0;
    let write = 0;
    let writeAt = 0;
    let weighed = 0;
    for (let index = 0; index < layers.length; index += 1) {
      const entry = layers[index] as Layer;
      let kept = 0;
      for (let left = entry.paths; left > 0; left -= 1, read += 1) {
        const from = readAt;
        let length = (store.sizes[read] as number) * 2;
        readAt += length;
        const kind = store.kinds[read] as number;
        // The pieces of one long path share their feature and their layer: they stay or go together.
        if (!keeps(kind & FEATURE_MASK, index)) continue;
        if (level <= 2) {
          const simplified = simplifyPath(store.points.subarray(from, from + length), gridTolerance);
          store.points.set(simplified, writeAt);
          length = simplified.length;
        } else if (writeAt !== from) {
          store.points.copyWithin(writeAt, from, from + length);
        }
        store.kinds[write] = kind;
        store.widths[write] = store.widths[read] as number;
        store.sizes[write] = length / 2;
        write += 1;
        writeAt += length;
        kept += 1;
        weighed += loadOf(length / 2);
        if (due()) await breathe();
      }
      entry.paths = kept;
      if (due()) await breathe();
    }
    // Nothing was read meanwhile: this is the whole of it.
    store.count = write;
    store.used = writeAt;
    load = weighed;
  }

  /** Brings the preview back under its budget once a line took it over, or gives up on it. */
  async function fit(): Promise<void> {
    while (load > maxSegments && level < 6) await reduce();
    if (load > maxSegments * 2) {
      throw new PreviewTooLargeError(
        `${store.segments} segments in ${store.count} paths after every reduction`,
      );
    }
  }

  const { source, filaments, unknownFeatures } = await readGcode(
    gcode,
    {
      layer(read) {
        layers.push({ read, paths: 0 });
      },
      path(path) {
        const feature = path.feature === null ? 0 : featureId(path.feature);
        if (!keeps(feature, layers.length - 1)) return false;
        const points = toGrid(simplifyPath(path.points, tolerance));
        if (points.length < 4) return false;
        store.add(
          feature + KIND_FILAMENT * path.filament + (path.continues ? KIND_CONTINUES : 0),
          Math.round(path.width * 100),
          points,
        );
        (layers[layers.length - 1] as Layer).paths += 1;
        // Counted here, weighed after the line that ended the path (`fit`).
        load += loadOf(points.length / 2);
        return true;
      },
      chunk: breathe,
      line() {
        if (load > maxSegments) return fit().then(breathe);
        // A chunk of nothing but paths that are slow to simplify is not read in one go either.
        return due() ? breathe() : undefined;
      },
    },
    maxPathPoints,
  ).catch((error: unknown) => {
    throw error instanceof TooManyLayersError ? new PreviewTooLargeError(error.message) : error;
  });
  await fit();

  // --- The file ----------------------------------------------------------------------------------------------------
  const body = new Bytes();
  const list = {
    z: [] as number[],
    h: [] as number[],
    bytes: [] as number[],
    paths: [] as number[],
    points: [] as number[],
  };
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  let pathCount = 0;
  let pointCount = 0;
  let below = 0;
  let thickness = 0.2;
  /** The path being written, and where its points lie in the store. */
  let at = 0;
  let pointsAt = 0;
  for (const entry of layers) {
    if (due()) await breathe();
    const start = body.length;
    let px = 0;
    let py = 0;
    let points = 0;
    let paths = 0;
    for (const end = at + entry.paths; at < end;) {
      // A long path was kept in pieces: those that go on from the one before them – the same feature, filament and
      // width, begun at the point the other ended at – are one path in the file, the points they share written
      // once.
      const kind = (store.kinds[at] as number) & KIND_MASK;
      const width = store.widths[at] as number;
      let pieces = 1;
      let count = store.sizes[at] as number;
      let lastAt = pointsAt + (count - 1) * 2;
      for (let next = at + 1; next < end; next += 1) {
        const firstAt = lastAt + 2;
        if (
          store.kinds[next] !== (kind | KIND_CONTINUES) ||
          store.widths[next] !== width ||
          store.points[firstAt] !== store.points[lastAt] ||
          store.points[firstAt + 1] !== store.points[lastAt + 1]
        ) {
          break;
        }
        const size = store.sizes[next] as number;
        pieces += 1;
        count += size - 1;
        lastAt = firstAt + (size - 1) * 2;
      }
      body.unsigned(kind);
      body.unsigned(width);
      body.unsigned(count);
      for (let piece = 0; piece < pieces; piece += 1) {
        const size = store.sizes[at + piece] as number;
        // The first point of a piece that goes on is the last one of the piece before it.
        for (let index = piece === 0 ? 0 : 1; index < size; index += 1) {
          const qx = store.points[pointsAt + index * 2] as number;
          const qy = store.points[pointsAt + index * 2 + 1] as number;
          body.signed(qx - px);
          body.signed(qy - py);
          px = qx;
          py = qy;
          if (qx < box.minX) box.minX = qx;
          if (qx > box.maxX) box.maxX = qx;
          if (qy < box.minY) box.minY = qy;
          if (qy > box.maxY) box.maxY = qy;
        }
        pointsAt += size * 2;
      }
      at += pieces;
      points += count;
      paths += 1;
      // A layer of very many paths is not written in one go either.
      if ((paths & 1023) === 0 && due()) await breathe();
    }
    // A layer that never said its height takes the one before it; one that never said its top, the top below plus that.
    thickness = entry.read.h ?? thickness;
    const z = entry.read.z > 0 ? entry.read.z : below + thickness;
    below = z;
    list.z.push(Math.round(z / BLP_Z_QUANTUM_MM));
    list.h.push(Math.round(thickness / BLP_Z_QUANTUM_MM));
    list.bytes.push(body.length - start);
    list.paths.push(paths);
    list.points.push(points);
    pathCount += paths;
    pointCount += points;
  }
  const mm = (value: number) => Math.round(value * 100) / 100;
  const firstZ = list.z[0] ?? 0;
  const firstH = list.h[0] ?? 0;
  const lastZ = list.z[list.z.length - 1] ?? 0;
  const header: SlicingPreviewHeader = {
    format: BLP_FORMAT,
    version: BLP_MAJOR,
    source,
    filaments,
    xy_quantum_mm: BLP_XY_QUANTUM_MM,
    z_quantum_mm: BLP_Z_QUANTUM_MM,
    features: [...BLP_FEATURES],
    bbox_mm:
      pointCount === 0
        ? [0, 0, 0, 0, 0, 0]
        : [
            mm(box.minX * BLP_XY_QUANTUM_MM),
            mm(box.minY * BLP_XY_QUANTUM_MM),
            mm((firstZ - firstH) * BLP_Z_QUANTUM_MM),
            mm(box.maxX * BLP_XY_QUANTUM_MM),
            mm(box.maxY * BLP_XY_QUANTUM_MM),
            mm(lastZ * BLP_Z_QUANTUM_MM),
          ],
    layer_count: layers.length,
    path_count: pathCount,
    point_count: pointCount,
    ...(level > 0 ? { reduced: true as const } : {}),
    layers: list,
  };
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const preamble = Buffer.alloc(BLP_PREAMBLE_BYTES);
  preamble.write(BLP_MAGIC, 0, 'latin1');
  preamble.writeUInt8(BLP_MAJOR, 4);
  preamble.writeUInt8(BLP_MINOR, 5);
  preamble.writeUInt32LE(json.length, 8);
  return { file: Buffer.concat([preamble, json, body.bytes()]), header, unknownFeatures };
}

export type DecodedPath = {
  feature: BlpFeature | 'other';
  filament: number;
  widthMm: number;
  /** Absolute points `[x0, y0, x1, y1, …]` in mm. */
  points: number[];
};

/**
 * Reads a BLP v1 file back: its header and, per layer, its paths with their points in mm. What the app's decoder
 * does, in the bridge for its tests and as the format's second reader. Throws for a file that is no BLP v1.
 */
export function decodePreview(file: Uint8Array): {
  header: SlicingPreviewHeader;
  layers: { zMm: number; heightMm: number; paths: DecodedPath[] }[];
} {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (bytes.length < BLP_PREAMBLE_BYTES || bytes.toString('latin1', 0, 4) !== BLP_MAGIC) {
    throw new Error('Not a BLP file');
  }
  if (bytes.readUInt8(4) !== BLP_MAJOR) throw new Error(`BLP version ${bytes.readUInt8(4)} is not supported`);
  const headerLength = bytes.readUInt32LE(8);
  const header = JSON.parse(
    bytes.toString('utf8', BLP_PREAMBLE_BYTES, BLP_PREAMBLE_BYTES + headerLength),
  ) as SlicingPreviewHeader;
  let at = BLP_PREAMBLE_BYTES + headerLength;
  const unsigned = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = bytes.readUInt8(at);
      at += 1;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if ((byte & 0x80) === 0) return value;
    }
  };
  const signed = () => {
    const value = unsigned();
    return value % 2 === 1 ? -(value + 1) / 2 : value / 2;
  };
  const layers = header.layers.bytes.map((length, index) => {
    const end = at + length;
    const paths: DecodedPath[] = [];
    let px = 0;
    let py = 0;
    while (at < end) {
      const kind = unsigned();
      const widthMm = unsigned() / 100;
      const count = unsigned();
      const points: number[] = [];
      for (let point = 0; point < count; point += 1) {
        px += signed();
        py += signed();
        points.push(
          Math.round(px * header.xy_quantum_mm * 100) / 100,
          Math.round(py * header.xy_quantum_mm * 100) / 100,
        );
      }
      paths.push({
        feature: BLP_FEATURES[kind % KIND_FILAMENT] ?? 'other',
        filament: Math.floor(kind / KIND_FILAMENT),
        widthMm,
        points,
      });
    }
    return {
      zMm: (header.layers.z[index] ?? 0) * header.z_quantum_mm,
      heightMm: (header.layers.h[index] ?? 0) * header.z_quantum_mm,
      paths,
    };
  });
  return { header, layers };
}
