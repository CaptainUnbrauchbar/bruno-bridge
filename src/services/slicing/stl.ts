// What the bridge needs to know of an STL file (AP-60): whether a file is one at all, before OrcaSlicer is started
// for it, and – for the mock slicer and the fake app – the box around a model and a model to slice. No dependency.
//
// A binary STL is 80 bytes of free text, the number of triangles (uint32, little endian) and 50 bytes per triangle
// (a normal and three corners as float32, two bytes of attributes). An ASCII STL starts with `solid` and names its
// corners as `vertex x y z`. Nothing else tells an STL apart, so this is all the check there is.

import { open } from 'node:fs/promises';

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
