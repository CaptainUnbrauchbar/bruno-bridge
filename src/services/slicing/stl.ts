// What the bridge needs to know of an STL file (AP-60): whether a file is one at all, before OrcaSlicer is started
// for it, a turned copy of one that shares its plate with others, and – for the mock slicer and the fake app – the box
// around a model and a model to slice. No dependency.
//
// A binary STL is 80 bytes of free text, the number of triangles (uint32, little endian) and 50 bytes per triangle
// (a normal and three corners as float32, two bytes of attributes). An ASCII STL starts with `solid` and names its
// corners as `vertex x y z`. Nothing else tells an STL apart, so this is all the check there is.

import { open, type FileHandle } from 'node:fs/promises';
import { turnMatrix, type Matrix, type Turn } from './project/matrix.ts';

const HEADER_BYTES = 80;
const TRIANGLE_BYTES = 50;

export type StlKind = 'binary' | 'ascii';

/** The size in bytes of a binary STL with this many triangles. */
const binarySize = (triangles: number) => HEADER_BYTES + 4 + triangles * TRIANGLE_BYTES;

/**
 * What kind of STL the first bytes and the size of a file make it, or `null` when it is none: a binary one has
 * exactly the size its triangle count says (and at least one triangle), an ASCII one starts with `solid`.
 */
export function stlKind(head: Uint8Array, sizeBytes: number): StlKind | null {
  if (head.length >= HEADER_BYTES + 4) {
    const triangles = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(
      HEADER_BYTES,
      true,
    );
    if (triangles > 0 && binarySize(triangles) === sizeBytes) return 'binary';
  }
  const text = Buffer.from(head.subarray(0, 256)).toString('latin1').trimStart();
  return /^solid\b/i.test(text) && sizeBytes > 15 ? 'ascii' : null;
}

/** `stlKind` of a file on the disk; `null` also for one that cannot be read. */
export async function stlKindOfFile(path: string): Promise<StlKind | null> {
  try {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      const head = Buffer.alloc(Math.min(size, 512));
      await file.read(head, 0, head.length, 0);
      return stlKind(head, size);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** Triangles turned in one go, with a look at the signal and a turn of the event loop between two of them. */
const TRIANGLES_AT_ONCE = 20_000;
const FLOATS_PER_TRIANGLE = 12;

/** Turns the normal and the corners of a binary triangle where it lies. */
function turnTriangle(view: DataView, at: number, m: Matrix): void {
  for (let point = 0; point < FLOATS_PER_TRIANGLE; point += 3) {
    const [x, y, z] = [0, 4, 8].map((offset) => view.getFloat32(at + point * 4 + offset, true)) as [
      number,
      number,
      number,
    ];
    for (let axis = 0; axis < 3; axis += 1)
      view.setFloat32(at + (point + axis) * 4, x * m[axis]! + y * m[axis + 3]! + z * m[axis + 6]!, true);
  }
}

/** The triangles of an ASCII STL as binary ones, in pieces; its normals stay 0, as slicers work them out themselves. */
async function* asciiTriangles(from: FileHandle): AsyncGenerator<Buffer> {
  let rest = '';
  /** Between `outer loop` and `endloop`: a word of the solid's name is no keyword. */
  let inLoop = false;
  let corner: number[] | null = null;
  let corners: number[] = [];
  let triangles: number[] = [];
  const pack = () => {
    const count = triangles.length / 9;
    const bytes = Buffer.alloc(count * TRIANGLE_BYTES);
    for (let index = 0; index < triangles.length; index += 1)
      bytes.writeFloatLE(triangles[index]!, Math.floor(index / 9) * TRIANGLE_BYTES + 12 + (index % 9) * 4);
    triangles = [];
    return bytes;
  };
  const take = (word: string) => {
    // Before the first and after the last word of a piece; as a number it would be a 0.
    if (word === '') return;
    if (corner) {
      const value = Number(word);
      if (!Number.isFinite(value)) throw new StlError();
      corner.push(value);
      if (corner.length === 3) {
        corners.push(...corner);
        corner = null;
      }
    } else if (/^(?:end)?loop$/i.test(word)) inLoop = /^loop$/i.test(word);
    else if (inLoop && /^vertex$/i.test(word)) corner = [];
    else if (/^endfacet$/i.test(word)) {
      // A facet with more corners than three is none of an STL.
      if (corners.length !== 9) throw new StlError();
      triangles.push(...corners);
      corners = [];
    }
  };
  for await (const chunk of from.createReadStream({ encoding: 'latin1', autoClose: false, start: 0 })) {
    const words = (rest + String(chunk)).split(/\s+/);
    rest = words.pop() ?? '';
    // Longer than any number or keyword: no text of an STL.
    if (rest.length > 1000) throw new StlError();
    words.forEach(take);
    if (triangles.length > 0) yield pack();
  }
  take(rest);
  if (corner || corners.length > 0) throw new StlError();
  if (triangles.length > 0) yield pack();
}

/** A file that is no readable STL. */
export class StlError extends Error {
  constructor() {
    super('No readable STL');
    this.name = 'StlError';
  }
}

/**
 * Writes `from` turned to `to`, as a binary STL, whatever kind it is: OrcaSlicer's command line turns all models of a
 * plate alike, so one of several is turned here. In pieces, never the whole model in the memory. Rejects with an
 * `StlError` for a file that is no STL, and with the signal's reason once it is aborted.
 */
export async function turnStl(
  from: string,
  to: string,
  turn: Turn,
  { signal }: { signal?: AbortSignal } = {},
): Promise<void> {
  const matrix = turnMatrix(turn);
  const source = await open(from, 'r');
  try {
    const { size } = await source.stat();
    const head = Buffer.alloc(Math.min(size, 512));
    await source.read(head, 0, head.length, 0);
    const kind = stlKind(head, size);
    if (kind === null) throw new StlError();
    const target = await open(to, 'w', 0o640);
    try {
      let triangles = 0;
      const write = async (bytes: Buffer) => {
        signal?.throwIfAborted();
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let at = 0; at < bytes.length; at += TRIANGLE_BYTES) turnTriangle(view, at, matrix);
        await target.write(bytes, 0, bytes.length, binarySize(triangles));
        triangles += bytes.length / TRIANGLE_BYTES;
      };
      if (kind === 'binary') {
        for (let at = binarySize(0); at < size; at += TRIANGLES_AT_ONCE * TRIANGLE_BYTES) {
          const bytes = Buffer.alloc(Math.min(TRIANGLES_AT_ONCE * TRIANGLE_BYTES, size - at));
          const { bytesRead } = await source.read(bytes, 0, bytes.length, at);
          if (bytesRead !== bytes.length) throw new StlError();
          await write(bytes);
        }
      } else for await (const bytes of asciiTriangles(source)) await write(bytes);
      if (triangles === 0) throw new StlError();
      const header = Buffer.alloc(binarySize(0));
      // The free text of a binary one stays; an ASCII one must not begin like one of its kind.
      if (kind === 'binary') head.copy(header, 0, 0, HEADER_BYTES);
      header.writeUInt32LE(triangles, HEADER_BYTES);
      await target.write(header, 0, header.length, 0);
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

export type Box = { min: [number, number, number]; max: [number, number, number] };

/** The free text of a binary STL's header, without the padding; `''` for an ASCII one. */
export function stlHeaderText(bytes: Uint8Array): string {
  if (stlKind(bytes.subarray(0, 512), bytes.length) !== 'binary') return '';
  return Buffer.from(bytes.subarray(0, HEADER_BYTES)).toString('latin1').replace(/\0+$/, '').trim();
}

/** The box around every corner of an STL (binary or ASCII), or `null` for a file that is none or has no corner. */
export function stlBounds(bytes: Uint8Array): Box | null {
  const kind = stlKind(bytes.subarray(0, 512), bytes.length);
  if (kind === null) return null;
  const box: Box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const take = (axis: 0 | 1 | 2, value: number) => {
    if (!Number.isFinite(value)) return;
    if (value < box.min[axis]) box.min[axis] = value;
    if (value > box.max[axis]) box.max[axis] = value;
  };
  if (kind === 'binary') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triangles = view.getUint32(HEADER_BYTES, true);
    for (let index = 0; index < triangles; index += 1) {
      // Past the normal: three corners of three floats each.
      const corners = HEADER_BYTES + 4 + index * TRIANGLE_BYTES + 12;
      for (let value = 0; value < 9; value += 1) {
        take((value % 3) as 0 | 1 | 2, view.getFloat32(corners + value * 4, true));
      }
    }
  } else {
    const text = Buffer.from(bytes).toString('latin1');
    for (const match of text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi)) {
      take(0, Number(match[1]));
      take(1, Number(match[2]));
      take(2, Number(match[3]));
    }
  }
  return box.min.every(Number.isFinite) && box.max.every(Number.isFinite) ? box : null;
}

/**
 * A binary STL of a box with one corner at the origin, twelve triangles, for the fake app and the tests. `header`
 * is the free text at its start (at most 80 ASCII characters).
 */
export function boxStl(size: readonly [number, number, number], header = 'bruno test box'): Buffer {
  const [x, y, z] = size;
  const corners: [number, number, number][] = [
    [0, 0, 0],
    [x, 0, 0],
    [x, y, 0],
    [0, y, 0],
    [0, 0, z],
    [x, 0, z],
    [x, y, z],
    [0, y, z],
  ];
  // Two triangles per face, counter-clockwise seen from outside.
  const faces: [number, number, number][] = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  const bytes = Buffer.alloc(binarySize(faces.length));
  bytes.write(header.slice(0, HEADER_BYTES), 0, 'latin1');
  bytes.writeUInt32LE(faces.length, HEADER_BYTES);
  faces.forEach((face, index) => {
    // The normal stays 0: every slicer computes it from the corners.
    let offset = HEADER_BYTES + 4 + index * TRIANGLE_BYTES + 12;
    for (const corner of face) {
      for (const value of corners[corner] ?? [0, 0, 0]) {
        bytes.writeFloatLE(value, offset);
        offset += 4;
      }
    }
  });
  return bytes;
}
