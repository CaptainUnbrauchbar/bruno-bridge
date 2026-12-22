// The picture of a job, drawn from the G-code of its plate: what is really printed, where the slicer's own picture
// shows the model without its cut-outs. The object alone: no supports, skirt, brim or prime tower.

import type { BlpFeature } from '../../shared/slicing.ts';
import { readGcode, type GcodeLayer, type GcodePath } from '../gcode/reader.ts';
import { withPlateGcode } from '../threemf/index.ts';
import { Drawing, drawnColour, type Bounds } from './draw.ts';

/** As large as the slicer's own (`Metadata/plate_N.png`). */
export const PICTURE_SIZE = 512;

const LEFT_OUT: ReadonlySet<BlpFeature> = new Set([
  'skirt',
  'brim',
  'support',
  'support_interface',
  'support_transition',
  'prime_tower',
]);
/**
 * Where something can be printed, in mm: the P2S's 256 with room around it. What lies outside is no part of the object,
 * and one such path would make everything else a dot in the picture.
 */
const SPACE = { from: -50, to: 310 } as const;
/** A thicker layer and a wider line than any nozzle here makes. */
const MAX_LAYER_MM = 5;
const MAX_LINE_MM = 5;

/** The pieces of a path that lie where something can be printed: the path itself, but for a stray one. */
function* printable(points: number[]): Iterable<number[]> {
  // Never true for what is no number.
  const inside = (at: number) =>
    points[at]! >= SPACE.from &&
    points[at]! <= SPACE.to &&
    points[at + 1]! >= SPACE.from &&
    points[at + 1]! <= SPACE.to;
  let from = 0;
  for (let at = 0; at <= points.length; at += 2) {
    if (at < points.length && inside(at)) continue;
    if (at - from >= 4) yield at - from === points.length ? points : points.slice(from, at);
    from = at + 2;
  }
}

/** Paths come in pieces of this many points: only the drawing grows with nothing. */
const MAX_PATH_POINTS = 4096;

/** The paths of the object with the layer they are in: its top, and its thickness. */
async function readObject(
  gcode: AsyncIterable<Uint8Array>,
  draw: (path: GcodePath, top: number, thickness: number) => void,
): Promise<string[]> {
  let layer: GcodeLayer = { z: 0, h: null };
  let top = 0;
  let below = 0;
  let thickness = 0.2;
  let told = true;
  /** Whether the layer lies where something can be printed. */
  let real = false;
  const facts = await readGcode(
    gcode,
    {
      layer(next) {
        if (real) below = top;
        layer = next;
        told = false;
      },
      path(path) {
        // Its comments come before its first path. One that names no thickness takes that of the layer before it.
        if (!told) {
          if (layer.h !== null && layer.h > 0 && layer.h <= MAX_LAYER_MM) thickness = layer.h;
          top = layer.z !== 0 ? layer.z : below + thickness;
          real = top > 0 && top <= SPACE.to;
          told = true;
        }
        if (!real || path.width > MAX_LINE_MM) return true;
        if (path.feature !== null && LEFT_OUT.has(path.feature)) return true;
        for (const points of printable(path.points)) draw({ ...path, points }, top, thickness);
        return true;
      },
    },
    MAX_PATH_POINTS,
  );
  return facts.filaments;
}

/**
 * Draws the plate of a `.gcode.3mf`, RGBA; `null` when it has no G-code or nothing of it is to be seen. The G-code is read twice, for
 * the space the object takes and for its paths, so that none of it is held, however long the print.
 */
export async function drawPlate(
  file: string,
  plate: number,
  size = PICTURE_SIZE,
): Promise<Uint8Array | null> {
  const bounds: Bounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  const { min, max } = bounds;
  await withPlateGcode(file, plate, (gcode) =>
    readObject(gcode, ({ points, width }, top, thickness) => {
      for (let at = 0; at < points.length; at += 1) {
        const axis = at % 2;
        min[axis] = Math.min(min[axis]!, points[at]! - width / 2);
        max[axis] = Math.max(max[axis]!, points[at]! + width / 2);
      }
      min[2] = Math.min(min[2], top - thickness);
      max[2] = Math.max(max[2], top);
    }),
  );
  if (!(max[0] > min[0])) return null;
  const drawing = new Drawing(bounds, size);
  const colours = await withPlateGcode(file, plate, (gcode) =>
    readObject(gcode, (path, top, thickness) =>
      drawing.path(path.points, path.width, top, thickness, path.filament),
    ),
  );
  const rgba = drawing.finish((colours ?? []).map((colour) => drawnColour(colour)));
  // An empty picture is none: the one from the file is better.
  for (let at = 3; at < rgba.length; at += 4) if (rgba[at]! > 0) return rgba;
  return null;
}
