// The transforms of a 3MF: twelve numbers, a point as a row before the matrix (3MF core specification, 3.3).

import { invalid } from './error.ts';

export type Matrix = readonly number[];
export type Box = { min: [number, number, number]; max: [number, number, number] };

export const IDENTITY: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
/** Nothing of a model is a kilometre away. */
const MAX_NUMBER = 1_000_000;

/** A number of the file; anything else makes the project invalid. */
export function finite(text: string | undefined): number {
  const value = text === undefined || text.trim() === '' || text.length > 64 ? Number.NaN : Number(text);
  if (!(Math.abs(value) <= MAX_NUMBER)) throw invalid('a number of a model is none');
  return value;
}

/** A transform, its shift in mm (`unit`: mm per unit of the file). */
export function matrixOf(text: string | undefined, unit: number): Matrix {
  if (text === undefined) return IDENTITY;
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

export const matrixText = (m: Matrix) => m.map((value) => String(value)).join(' ');
