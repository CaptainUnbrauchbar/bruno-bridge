import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boxStl,
  StlError,
  stlBounds,
  stlHeaderText,
  stlKind,
  stlKindOfFile,
  turnStl,
} from '../../src/services/slicing/stl.ts';

const ASCII = `solid box
 facet normal 0 0 1
  outer loop
   vertex 0 0 5
   vertex 10 0 5
   vertex 10 -4.5 5
  endloop
 endfacet
endsolid box
`;

describe('an STL file', () => {
  it('is binary when its size is what its triangle count says', () => {
    const box = boxStl([20, 30, 10]);

    expect(box).toHaveLength(84 + 12 * 50);
    expect(stlKind(box, box.length)).toBe('binary');
    expect(stlKind(box, box.length + 1)).toBeNull();
    expect(stlKind(Buffer.alloc(84), 84)).toBeNull(); // no triangle
  });

  it('is ASCII when it starts with solid; a binary one whose text does stays binary', () => {
    expect(stlKind(Buffer.from(ASCII), ASCII.length)).toBe('ascii');
    expect(stlKind(Buffer.from('  \n solid x'), 200)).toBe('ascii');
    const solid = boxStl([1, 1, 1], 'solid made by a CAD program');
    expect(stlKind(solid, solid.length)).toBe('binary');
  });

  it.each([
    ['a ZIP', Buffer.from('PK\u0003\u0004 and more bytes to make it longer than a header')],
    ['a text', Buffer.from('G1 X10 Y10 E1\n'.repeat(20))],
    ['nothing', Buffer.alloc(0)],
  ])('is none for %s', (_name, bytes) => {
    expect(stlKind(bytes, bytes.length)).toBeNull();
    expect(stlBounds(bytes)).toBeNull();
  });

  it('is told from a file by its start and size alone, and is none when the file is not there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bruno-stl-'));
    try {
      writeFileSync(join(dir, 'box.stl'), boxStl([5, 5, 5]));
      writeFileSync(join(dir, 'text.stl'), 'just a text');

      expect(await stlKindOfFile(join(dir, 'box.stl'))).toBe('binary');
      expect(await stlKindOfFile(join(dir, 'text.stl'))).toBeNull();
      expect(await stlKindOfFile(join(dir, 'missing.stl'))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has a box around its corners, binary or ASCII', () => {
    expect(stlBounds(boxStl([20, 30, 10]))).toEqual({ min: [0, 0, 0], max: [20, 30, 10] });
    expect(stlBounds(Buffer.from(ASCII))).toEqual({ min: [0, -4.5, 5], max: [10, 0, 5] });
  });

  it('carries a free text at its start', () => {
    expect(stlHeaderText(boxStl([1, 1, 1], 'mock:exit=206'))).toBe('mock:exit=206');
    expect(stlHeaderText(Buffer.from(ASCII))).toBe('');
  });
});

describe('a turned copy of an STL', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'bruno-stl-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const turned = async (bytes: Buffer | string, turn: { x: number; y: number; z: number }) => {
    writeFileSync(join(dir, 'from.stl'), bytes);
    await turnStl(join(dir, 'from.stl'), join(dir, 'to.stl'), turn);
    return readFileSync(join(dir, 'to.stl'));
  };
  const rounded = (bytes: Buffer) => {
    const { min, max } = stlBounds(bytes)!;
    return [...min, ...max].map((value) => Math.round(value * 1000) / 1000 + 0);
  };

  it('is turned about X, then Y, then Z, as OrcaSlicer turns; its text and its triangles stay', async () => {
    const box = boxStl([20, 30, 10], 'mock:exit=206');
    box.writeFloatLE(1, 92); // The normal of the first triangle: up.

    expect(rounded(await turned(box, { x: 90, y: 0, z: 0 }))).toEqual([0, -10, 0, 20, 0, 30]);
    // About X: (x, -z, y); about Y by -90: (-y, -z, x); about Z by 90: (z, -y, x).
    const all = await turned(box, { x: 90, y: -90, z: 90 });
    expect(rounded(all)).toEqual([0, -30, 0, 10, 0, 20]);
    expect(all).toHaveLength(box.length);
    expect(stlHeaderText(all)).toBe('mock:exit=206');
    // Its normals turn with it.
    expect([84, 88, 92].map((at) => Math.round(all.readFloatLE(at)) + 0)).toEqual([1, 0, 0]);
  });

  it('becomes a binary one from an ASCII one, wherever the text is cut while it is read', async () => {
    const facet = (index: number) =>
      ` facet normal 0 0 1\n  outer loop\n   vertex 1 2 ${index}\n   vertex 10.25 2 5\n   vertex 10 -4.5e0 5\n  endloop\n endfacet\n`;
    const count = 5000;
    // A name with the words of the format in it.
    const text = `solid vertex of a box\n${Array.from({ length: count }, (_, index) => facet(index)).join('')}endsolid vertex\n`;
    expect(text.length).toBeGreaterThan(6 * 65_536);

    const binary = await turned(text, { x: 0, y: 0, z: 180 });

    expect(stlKind(binary, binary.length)).toBe('binary');
    expect(binary.readUInt32LE(80)).toBe(count);
    expect(rounded(binary)).toEqual([-10.25, -2, 0, -1, 4.5, count - 1]);
    const heights = Array.from({ length: count }, (_, index) => binary.readFloatLE(84 + index * 50 + 20));
    expect(heights.every((height, index) => Math.abs(height - index) < 1e-3)).toBe(true);
  });

  it.each([
    ['no STL', 'just a text'],
    ['an STL without a facet', 'solid nothing\nendsolid nothing\n'],
    ['a corner that is none', ASCII.replace('-4.5', 'left')],
    ['a facet with two corners', ASCII.replace('   vertex 10 0 5\n', '')],
    ['one that ends in the middle', ASCII.slice(0, 80)],
  ])('is none of %s', async (_name, text) => {
    await expect(turned(text, { x: 90, y: 0, z: 0 })).rejects.toBeInstanceOf(StlError);
  });

  it('stops when it is told to', async () => {
    writeFileSync(join(dir, 'from.stl'), boxStl([1, 1, 1]));
    const reason = new Error('cancelled');
    await expect(
      turnStl(
        join(dir, 'from.stl'),
        join(dir, 'to.stl'),
        { x: 90, y: 0, z: 0 },
        { signal: AbortSignal.abort(reason) },
      ),
    ).rejects.toBe(reason);
  });
});
