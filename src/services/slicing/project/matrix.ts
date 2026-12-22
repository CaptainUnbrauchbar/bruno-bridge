// The transforms of a 3MF: twelve numbers, a point as a row before the matrix (3MF core specification, 3.3).

import { invalid } from './error.ts';

export type Matrix = readonly number[];
export type Box = { min: [number, number, number]; max: [number, number, number] };

export const IDENTITY: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
/** Nothing of a model is a kilometre away. */
const MAX_NUMBER = 1_000_000;

/** A number of the file; anything else makes the project invalid. */
export function finite(text: string | undefined): number {
  const value = text === undefined || text.length > 64 || text.trim() === '' ? Number.NaN : Number(text);
  if (!(Math.abs(value) <= MAX_NUMBER)) throw invalid('a number of a model is none');
  return value;
}

/** A transform, its shift in mm (`unit`: mm per unit of the file). */
export function matrixOf(text: string | undefined, unit: number): Matrix {
  if (text === undefined) return IDENTITY;
  if (text.length > 1000) throw invalid('a transform has not twelve numbers');
  const values = text.trim().split(/\s+/);
  if (values.length !== 12) throw invalid('a transform has not twelve numbers');
  return values.map((value, index) => finite(value) * (index >= 9 ? unit : 1));
}

/** First `inner`, then `outer`. */
export function combine(inner: Matrix, outer: Matrix): Matrix {
  const result: number[] = [];
  for (let row = 0; row < 4; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      let value = row === 3 ? outer[9 + column]! : 0;
      for (let k = 0; k < 3; k += 1) value += inner[row * 3 + k]! * outer[k * 3 + column]!;
      result.push(value);
    }
  }
  return result;
}

/** Degrees about the bed's axes: about x first, then y, then z, as the app shows them. */
export type Turn = { x: number; y: number; z: number };

export function turnMatrix(turn: Turn): Matrix {
  const about = (degrees: number, from: number, to: number): Matrix => {
    const m = [...IDENTITY];
    // Exact for quarter turns, whose sine and cosine are none as floating point numbers.
    const exact = (value: number) => (degrees % 90 === 0 ? Math.round(value) : value);
    const [cos, sin] = [
      exact(Math.cos((degrees * Math.PI) / 180)),
      exact(Math.sin((degrees * Math.PI) / 180)),
    ];
    m[from * 3 + from] = cos;
    m[from * 3 + to] = sin;
    m[to * 3 + from] = -sin;
    m[to * 3 + to] = cos;
    return m;
  };
  return [about(turn.x, 1, 2), about(turn.y, 2, 0), about(turn.z, 0, 1)].reduce(combine);
}

export const emptyBox = (): Box => ({
  min: [Infinity, Infinity, Infinity],
  max: [-Infinity, -Infinity, -Infinity],
});

export function addPoint(box: Box, x: number, y: number, z: number): void {
  if (x < box.min[0]) box.min[0] = x;
  if (y < box.min[1]) box.min[1] = y;
  if (z < box.min[2]) box.min[2] = z;
  if (x > box.max[0]) box.max[0] = x;
  if (y > box.max[1]) box.max[1] = y;
  if (z > box.max[2]) box.max[2] = z;
}

/** Adds the corners of `box` after `matrix`: never too small, for a turned part a little too large. */
export function addBox(to: Box, box: Box, m: Matrix): void {
  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        addPoint(
          to,
          x * m[0]! + y * m[3]! + z * m[6]! + m[9]!,
          x * m[1]! + y * m[4]! + z * m[7]! + m[10]!,
          x * m[2]! + y * m[5]! + z * m[8]! + m[11]!,
        );
      }
    }
  }
}

/** Adds a box that lies where it is. */
export function addPlacedBox(to: Box, box: Box): void {
  addPoint(to, ...box.min);
  addPoint(to, ...box.max);
}

/** Whether the lowest point of a box after `m` is the lowest one of what is in it: no tilt, only turns about z. */
export const heightIsExact = (m: Matrix) =>
  [m[2]!, m[5]!, m[8]!].filter((value) => Math.abs(value) > 1e-9).length <= 1;

export const matrixText = (m: Matrix) => m.map((value) => String(value)).join(' ');
