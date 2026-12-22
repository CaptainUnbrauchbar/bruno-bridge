// Writes the part of detection test 2 as a binary STL: an open box of 20 x 20 x 40 mm with walls of 0.84 mm (two lines
// of a 0.4 mm nozzle) and a floor of 1 mm, so any ordinary profile prints it hollow, without special settings.
//
//   node detection/make-test-part.ts [out file]

import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { run } from '../lib/cli.ts';

type Vec = [number, number, number];
type Tri = [Vec, Vec, Vec];

const quad = (a: Vec, b: Vec, c: Vec, d: Vec): Tri[] => [
  [a, b, c],
  [a, c, d],
];

/** A box open at the top; every face points away from the plastic. */
export function openBox(side: number, height: number, wall: number, floor: number): Tri[] {
  const ring = (inset: number, z: number): [Vec, Vec, Vec, Vec] => {
    const [lo, hi] = [inset, side - inset];
    return [
      [lo, lo, z],
      [hi, lo, z],
      [hi, hi, z],
      [lo, hi, z],
    ];
  };
  const [bottom, top] = [ring(0, 0), ring(0, height)];
  const [inBottom, inTop] = [ring(wall, floor), ring(wall, height)];
  const tris: Tri[] = [
    ...quad(bottom[0], bottom[3], bottom[2], bottom[1]),
    ...quad(inBottom[0], inBottom[1], inBottom[2], inBottom[3]),
  ];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const at = (corners: Vec[], k: number): Vec => corners[k] as Vec;
    tris.push(...quad(at(bottom, i), at(bottom, j), at(top, j), at(top, i)));
    tris.push(...quad(at(inBottom, j), at(inBottom, i), at(inTop, i), at(inTop, j)));
    tris.push(...quad(at(top, i), at(top, j), at(inTop, j), at(inTop, i)));
  }
  return tris;
}

/** The volume a closed mesh encloses, mm³: positive only when its faces point outwards. */
export const volume = (tris: Tri[]): number =>
  tris.reduce(
    (sum, [a, b, c]) =>
      sum +
      (a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])) /
        6,
    0,
  );

export function stl(tris: Tri[]): Buffer {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((tri, i) => {
    let offset = 84 + i * 50 + 12; // the normal stays zero: slicers compute it from the vertices
    for (const vertex of tri) for (const value of vertex) offset = buf.writeFloatLE(value, offset);
  });
  return buf;
}

async function main(): Promise<void> {
  const file = process.argv[2] ?? 'detection-test-box.stl';
  writeFileSync(file, stl(openBox(20, 40, 0.84, 1)));
  console.log(`wrote ${file}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) run(main);
