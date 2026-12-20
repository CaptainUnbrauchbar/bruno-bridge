import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boxStl, stlBounds, stlHeaderText, stlKind, stlKindOfFile } from '../../src/services/slicing/stl.ts';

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
