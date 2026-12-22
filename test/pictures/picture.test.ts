// The picture of a job: what the G-code prints, and the copy of the file that carries it to the printer.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drawnColour } from '../../src/services/pictures/draw.ts';
import { drawPlate } from '../../src/services/pictures/picture.ts';
import { decodeOwnPng, encodePng, pngSize, shrink } from '../../src/services/pictures/png.ts';
import { copyWithPicture } from '../../src/services/pictures/printer-copy.ts';
import { drawInProcess, PICTURE_LIMITS } from '../../src/services/pictures/process.ts';
import { extractThreeMfThumbnail, withPlateGcode } from '../../src/services/threemf/index.ts';
import { gcode, orcaArchive, plainPng, type Piece } from './fixtures.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'bruno-pictures-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (data: Buffer, name = 'from.gcode.3mf') => {
  writeFileSync(join(dir, name), data);
  return join(dir, name);
};
const SIZE = 256;
const top = (box: Piece['box'], filament = 0): Piece => ({ feature: 'Top surface', box, filament });
/** Draws the layers; `at(x, y, z)` is the pixel where that point in mm would be, for a print from 0 to `to`. */
async function drawn(text: string, to: readonly [number, number, number]) {
  const rgba = (await drawPlate(file(orcaArchive(text)), 1, SIZE))!;
  const [w, d, h] = to;
  const scale = SIZE / 1.05 / Math.max((w + d) * Math.SQRT1_2, ((w + d) * Math.SQRT1_2 + h) * Math.SQRT1_2);
  return {
    rgba,
    at(x: number, y: number, z: number) {
      const right = (x - y - (w - d) / 2) * Math.SQRT1_2;
      const down = (-(x + y - (w + d) / 2) * Math.SQRT1_2 - (z - h / 2)) * Math.SQRT1_2;
      const pixel = (Math.round(SIZE / 2 + down * scale) * SIZE + Math.round(SIZE / 2 + right * scale)) * 4;
      return [...rgba.subarray(pixel, pixel + 4)];
    },
  };
}

describe('the picture drawn from the G-code', () => {
  it('shows a block as a closed surface from the front left, its top lighter than its sides', async () => {
    const { at, rgba } = await drawn(
      gcode(10, () => [top([0, 0, 40, 40])]),
      [40, 40, 10],
    );
    for (const [x, y] of [
      [5, 5],
      [20, 20],
      [35, 8],
      [8, 35],
    ] as const)
      expect(at(x, y, 10)).toEqual([235, 0, 0, 255]);
    const [left, front] = [at(0, 20, 5), at(20, 0, 5)];
    expect(left[3]).toBe(255);
    expect(front[3]).toBe(255);
    expect(at(20, 20, 10)[0]).toBeGreaterThan(left[0]!);
    expect(left[0]).toBeGreaterThan(front[0]!);
    // Nothing around it, and nothing half there within: no line lets the background through.
    expect([...rgba.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    let holes = 0;
    for (let row = 1; row < SIZE - 1; row += 1)
      for (let column = 1; column < SIZE - 1; column += 1) {
        const alpha = (r: number, c: number) => rgba[(r * SIZE + c) * 4 + 3]!;
        if (alpha(row, column) < 255 && alpha(row, column - 1) === 255 && alpha(row, column + 1) === 255)
          holes += 1;
      }
    expect(holes).toBe(0);
  });

  it('leaves a cut-out open: one sees through it', async () => {
    const around = () => [
      top([0, 0, 40, 10]),
      top([0, 30, 40, 40]),
      top([0, 10, 10, 30]),
      top([30, 10, 40, 30]),
    ];
    const { at } = await drawn(gcode(2, around), [40, 40, 2]);
    expect(at(20, 20, 0)).toEqual([0, 0, 0, 0]);
    expect(at(5, 20, 2)[3]).toBe(255);
  });

  it('has each part in the colour of its filament, and no support, skirt, brim or prime tower', async () => {
    const beside = (feature: string): Piece => ({ feature, box: [60, 60, 100, 100] });
    const { at } = await drawn(
      gcode(4, () => [
        top([0, 0, 20, 40]),
        top([20, 0, 40, 40], 1),
        ...['Support', 'Support interface', 'Skirt', 'Brim', 'Prime tower'].map(beside),
      ]),
      [40, 40, 4],
    );
    expect(at(10, 20, 4)).toEqual([235, 0, 0, 255]);
    expect(at(30, 20, 4)).toEqual([0, 235, 0, 255]);
  });

  it('is none for a plate without G-code or one that prints nothing', async () => {
    const empty = file(orcaArchive(gcode(3, () => [])));
    expect(await drawPlate(empty, 1)).toBeNull();
    expect(await drawPlate(empty, 2)).toBeNull();
  });

  it('leaves out what lies where no printer prints, and is none when nothing else is left', async () => {
    const block = gcode(4, () => [top([0, 0, 40, 40])]);
    const draw = (text: string) => drawPlate(file(orcaArchive(text)), 1, 128);
    const plain = (await draw(block))!;
    const end = '; EXECUTABLE_BLOCK_END';
    const layer = (z: string, h = '1') =>
      `; CHANGE_LAYER\n; Z_HEIGHT: ${z}\n; LAYER_HEIGHT: ${h}\n; FEATURE: Outer wall\n`;
    const line = 'G1 X10 Y10\nG1 X30 Y10 E1\n';
    for (const stray of [
      'G1 X2000 Y10\nG1 X2010 Y10 E1\n',
      'G1 X10 Y-1000\nG1 X20 Y-1000 E1\n',
      `${layer('5000')}${line}`,
      `${layer('1e300')}${line}`,
      `${layer('-900')}${line}`,
      `${layer('5', '4000')}G1 X1500 Y0\nG1 X1600 Y0 E1\n`,
      `; LINE_WIDTH: 90\n${line}`,
    ])
      expect(Buffer.from((await draw(block.replace(end, stray + end)))!).equals(plain), stray).toBe(true);
    // One path that goes out and comes back keeps what it prints on the bed.
    const out = `${layer('5')}G1 X0 Y0\nG1 X40 Y0 E1\nG1 X2000 Y0 E1\nG1 X40 Y40 E1\nG1 X0 Y40 E1\n`;
    const { at } = await drawn(block.replace(end, out + end), [40, 40, 5]);
    expect(at(20, 0, 5)[3]).toBeGreaterThan(128);
    expect(at(20, 40, 5)[3]).toBeGreaterThan(128);

    // Nothing but such paths: no picture, instead of an empty one.
    const head = '; filament_colour = #FF0000\n';
    for (const text of [
      `${head}${layer('5000')}${line}`,
      `${head}${layer('1')}G1 X90000 Y0\nG1 X90010 Y0 E1\n`,
      `${head}${layer('1', '1e300')}; LINE_WIDTH: 90\n${line}`,
    ])
      expect(await draw(text), text).toBeNull();
  });

  it('leaves out supports, skirt and tower by the names PrusaSlicer gives them', async () => {
    const names = ['Support material', 'Support material interface', 'Skirt', 'Skirt/Brim', 'Wipe tower'];
    const others = names.map((feature): Piece => ({ feature, box: [60, 60, 100, 100] }));
    const block = top([0, 0, 40, 40]);
    const text = gcode(3, () => [block, ...others]).replaceAll('; FEATURE:', ';TYPE:');
    const alone = gcode(3, () => [block]).replaceAll('; FEATURE:', ';TYPE:');
    const draw = async (one: string) => Buffer.from((await drawPlate(file(orcaArchive(one)), 1, 128))!);
    expect((await draw(text)).equals(await draw(alone))).toBe(true);
  });

  it('draws black lighter than it is, and still darker than any grey', () => {
    const greys = ['#000000', '#1A1A1A', '#444444', '#6E6E6E', '#8E9089', '#FFFFFF'].map(
      (hex) => drawnColour(hex)[1],
    );
    expect(greys).toEqual([...greys].sort((a, b) => a - b));
    expect(greys[0]).toBeGreaterThan(85);
    expect(greys[4]! - greys[0]!).toBeGreaterThan(45);
    // A colour that is no dark one stays as it is.
    expect(drawnColour('#1E88C9')).toEqual([0x1e, 0x88, 0xc9]);
  });
});

describe('the process that draws it', { timeout: 60_000 }, () => {
  it('writes the picture, and says why there is none', async () => {
    const from = file(orcaArchive(gcode(3, () => [top([0, 0, 20, 20])])));
    const to = join(dir, 'picture.png');
    expect(await drawInProcess({ from, plate: 1, to })).toBeNull();
    expect(pngSize(readFileSync(to))).toEqual({ width: 512, height: 512 });
    expect(await drawInProcess({ from, plate: 7, to })).toBe('nothing to draw');
    const limits = { ...PICTURE_LIMITS, timeMs: 1 };
    expect(await drawInProcess({ from, plate: 1, to }, { limits })).toBe('too much time');
    // The disk is no fault of the file.
    await expect(drawInProcess({ from, plate: 1, to: join(dir, 'gone', 'x.png') })).rejects.toThrow('ENOENT');
  });
});

describe('a PNG of the bridge', () => {
  it('is read back as it was, and made smaller; another one is not taken', () => {
    const rgba = Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => (i * 37) % 256);
    expect(decodeOwnPng(encodePng(rgba, 16, 16))).toEqual({ rgba, width: 16, height: 16 });
    // Half red, half nothing: red at half its cover, not a dark red.
    const half = new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 255, 0, 0, 0, 0]);
    expect([...shrink(half, 2, 1)!]).toEqual([255, 0, 0, 127]);
    expect(shrink(half, 2, 3)).toBeNull();
    expect(decodeOwnPng(Buffer.from('no png'))).toBeNull();
  });
});

describe('the copy for the printer', () => {
  const picture = encodePng(new Uint8Array(512 * 512 * 4).fill(90), 512, 512);
  const text = gcode(3, () => [top([0, 0, 20, 20])]);
  const copy = async (data: Buffer) => {
    const to = join(dir, `copy-${Math.random()}.gcode.3mf`);
    await copyWithPicture({ from: file(data), to, plate: 1, picture });
    return to;
  };
  /** Every entry as it lies in the archive, header, data and sizes, and its record in the directory. */
  const entriesOf = (archive: Buffer) => {
    const from = archive.readUInt32LE(archive.length - 6);
    const found = new Map<string, { bytes: Buffer; record: Buffer; start: number }>();
    for (let at = from; at < archive.length - 22;) {
      const end = at + 46 + archive.readUInt16LE(at + 28);
      const record = Buffer.from(archive.subarray(at, end));
      const start = record.readUInt32LE(42);
      const next = end < archive.length - 22 ? archive.readUInt32LE(end + 42) : from;
      record.writeUInt32LE(0, 42);
      found.set(record.toString('utf8', 46), { bytes: archive.subarray(start, next), record, start });
      at = end;
    }
    return found;
  };

  it('has the two pictures of the plate replaced in their sizes, and every other byte as it was', async () => {
    const original = orcaArchive(text);
    const to = await copy(original);

    const [before, after] = [entriesOf(original), entriesOf(readFileSync(to))];
    expect([...after.keys()]).toEqual([...before.keys()]);
    const changed = [...before].filter(([name, { bytes, record }]) => {
      const there = after.get(name)!;
      return !there.bytes.equals(bytes) || !there.record.equals(record);
    });
    expect(changed.map(([name]) => name)).toEqual(['Metadata/plate_1.png', 'Metadata/plate_1_small.png']);

    // Another reader takes it: the picture is the new one, the G-code the old one.
    expect((await extractThreeMfThumbnail(to, 1))!.equals(picture)).toBe(true);
    const small = after.get('Metadata/plate_1_small.png')!.bytes;
    expect(pngSize(small.subarray(30 + small.readUInt16LE(26)))).toEqual({ width: 128, height: 128 });
    const read = await withPlateGcode(to, 1, async (chunks) => {
      const all: Uint8Array[] = [];
      for await (const chunk of chunks) all.push(chunk);
      return Buffer.concat(all).toString();
    });
    expect(read).toBe(text);
    expect(readFileSync(join(dir, 'from.gcode.3mf')).equals(original)).toBe(true);
  });

  it('is refused for an archive of another shape, a damaged one and one without a fitting picture', async () => {
    const good = orcaArchive(text);
    const damaged = Buffer.from(good);
    damaged[good.indexOf('IDAT') + 20]! ^= 1;
    const cases: Buffer[] = [
      orcaArchive(text, { packPictures: true }),
      orcaArchive(text, { comment: 'hello' }),
      orcaArchive(text, { small: 100 }),
      damaged,
      good.subarray(0, good.length - 30),
      Buffer.from('no archive at all, but long enough'),
    ];
    for (const data of cases) await expect(copy(data)).rejects.toThrow();
    const to = join(dir, 'other.gcode.3mf');
    await expect(copyWithPicture({ from: file(good), to, plate: 2, picture })).rejects.toThrow('plate_2');
    const notOurs = Buffer.from(plainPng(8)).subarray(0, 60);
    await expect(copyWithPicture({ from: file(good), to, plate: 1, picture: notOurs })).rejects.toThrow();
  });
});
