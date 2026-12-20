import { describe, expect, it } from 'vitest';
import {
  buildPreview,
  decodePreview,
  PREVIEW_MAX_LAYERS,
  PREVIEW_MAX_LINE_CHARS,
  PREVIEW_MAX_PATH_POINTS,
  PreviewAbortedError,
  PreviewTooLargeError,
  simplifyPath,
} from '../../src/services/slicing/preview.ts';
import { BLP_FEATURES } from '../../src/shared/slicing.ts';
import { chunks, squareGcode } from './fixtures.ts';

const build = (gcode: string, options?: Parameters<typeof buildPreview>[1]) =>
  buildPreview(chunks(gcode), options);
const decoded = async (gcode: string, options?: Parameters<typeof buildPreview>[1]) =>
  decodePreview((await build(gcode, options)).file);

/** One layer with the lines given, after the marks a layer starts with. */
const layer = (...lines: string[]) =>
  ['M83', 'G90', '; CHANGE_LAYER', '; Z_HEIGHT: 0.2', '; LAYER_HEIGHT: 0.2', ...lines, ''].join('\n');

describe('the preview file (BLP v1)', () => {
  it('starts with the magic, the versions and the length of its JSON header', async () => {
    const { file, header } = await build(squareGcode(2));

    expect(file.toString('latin1', 0, 4)).toBe('BLPV');
    expect([file[4], file[5], file[6], file[7]]).toEqual([1, 0, 0, 0]);
    const length = file.readUInt32LE(8);
    expect(JSON.parse(file.toString('utf8', 12, 12 + length))).toEqual(header);
    // After the header come the layers' blocks, and nothing else.
    expect(file.length).toBe(12 + length + header.layers.bytes.reduce((sum, bytes) => sum + bytes, 0));
  });

  it('says in its header what it holds', async () => {
    const { header, unknownFeatures } = await build(squareGcode(3));

    expect(header).toEqual({
      format: 'bruno-layer-preview',
      version: 1,
      source: 'OrcaSlicer 2.5.4',
      filaments: ['#F2754E'],
      xy_quantum_mm: 0.02,
      z_quantum_mm: 0.01,
      features: [...BLP_FEATURES],
      // The model and the support beside it, from the bed to the top of the third layer.
      bbox_mm: [100, 100, 0, 136, 120, 0.6],
      layer_count: 3,
      path_count: 12,
      point_count: 51,
      layers: {
        z: [20, 40, 60],
        h: [20, 20, 20],
        bytes: header.layers.bytes,
        paths: [4, 4, 4],
        // Two closed squares of five points, the outer wall's five and the two of the infill.
        points: [17, 17, 17],
      },
    });
    expect(header.layers.bytes.every((bytes) => bytes > 0)).toBe(true);
    expect(unknownFeatures).toEqual([]);
  });

  it('holds the paths of a layer by feature, with their width, in the order they are printed', async () => {
    const { layers } = await decoded(squareGcode(1));

    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({ zMm: 0.2, heightMm: 0.2 });
    expect(layers[0]!.paths).toEqual([
      {
        feature: 'inner_wall',
        filament: 0,
        widthMm: 0.45,
        points: [100.46, 100.46, 119.56, 100.46, 119.56, 119.56, 100.46, 119.56, 100.46, 100.46],
      },
      {
        feature: 'outer_wall',
        filament: 0,
        widthMm: 0.42,
        // The point in the middle of the first side is gone: it lay on the line.
        points: [100, 100, 120, 100, 120, 120, 100, 120, 100, 100],
      },
      { feature: 'sparse_infill', filament: 0, widthMm: 0.45, points: [101, 101, 119, 119] },
      {
        feature: 'support',
        filament: 0,
        widthMm: 0.42,
        points: [130, 100, 136, 100, 136, 106, 130, 106, 130, 100],
      },
    ]);
  });

  it('draws nothing of the start sequence, of a wipe, or of what comes after the end of the print', async () => {
    const { layers, header } = await decoded(squareGcode(1));
    const all = layers.flatMap((entry) => entry.paths.flatMap((path) => path.points));

    // The purge line ran along y = 0, the wipe to x = 102 at the end of the outer wall, the last move at y = 250.
    expect(header.bbox_mm).toEqual([100, 100, 0, 136, 120, 0.2]);
    expect(all).not.toContain(250);
    expect(layers[0]!.paths.find((path) => path.feature === 'outer_wall')!.points.slice(-2)).toEqual([
      100, 100,
    ]);
  });

  it('packs a path as kind, width and points, each point as the step from the one before', async () => {
    const { file, header } = await build(
      layer(
        'G1 X1 Y2 F60000',
        '; FEATURE: Outer wall',
        '; LINE_WIDTH: 0.4',
        'G1 X3 Y2 E.1',
        'G1 X0 Y0 F60000',
        '; FEATURE: Support',
        'G1 X0 Y1 E.1',
      ),
    );
    const body = [...file.subarray(12 + file.readUInt32LE(8))];

    expect(body).toEqual([
      // Outer wall (1), 0.40 mm, 2 points: (50, 100) from (0, 0), then +100 in x. Zigzag: 50 → 100, 100 → 200.
      1,
      40, 2, 100, 200, 0x01, 200, 0x01, 0,
      // Support (12), 0.40 mm, 2 points: (0, 0) from (150, 100) → -150, -100 → 299, 199; then +50 in y.
      12, 40, 2, 0xab, 0x02, 0xc7, 0x01, 0, 100,
    ]);
    expect(header.layers.bytes).toEqual([body.length]);
  });

  it('ends a path where the feature, the width or the filament changes, and at every travel', async () => {
    const { layers } = await decoded(
      layer(
        'G1 X10 Y10 F60000',
        '; FEATURE: Outer wall',
        '; LINE_WIDTH: 0.42',
        'G1 X20 Y10 E.3',
        '; LINE_WIDTH: 0.6',
        'G1 X20 Y20 E.3',
        '; FEATURE: Overhang wall',
        'G1 X10 Y20 E.3',
        'T1',
        'G1 X10 Y10 E.3',
        'G1 X30 Y30 F60000',
        'G1 X40 Y30 E.3',
        'G1 Z.6',
        'G1 E-.8 F1800',
        'G1 E.8 F1800',
        'G1 X40 Y40 E.3',
      ),
    );

    expect(layers[0]!.paths.map((path) => [path.feature, path.filament, path.widthMm, path.points])).toEqual([
      ['outer_wall', 0, 0.42, [10, 10, 20, 10]],
      ['outer_wall', 0, 0.6, [20, 10, 20, 20]],
      ['overhang_wall', 0, 0.6, [20, 20, 10, 20]],
      ['overhang_wall', 1, 0.6, [10, 20, 10, 10]],
      // A move in z, a retraction and its return do not end a path; the travel before it did.
      ['overhang_wall', 1, 0.6, [30, 30, 40, 30, 40, 40]],
    ]);
  });

  it("takes the printer's own tool numbers for no filament", async () => {
    const { layers } = await decoded(
      layer('; FEATURE: Outer wall', 'G1 X5 Y0 E.1', 'T255', 'T1000', 'G1 X5 Y5 E.1'),
    );

    expect(layers[0]!.paths).toHaveLength(1);
    expect(layers[0]!.paths[0]!.filament).toBe(0);
  });

  it('turns an arc into straight pieces that stay within 0.05 mm of it', async () => {
    // A half circle of radius 10 around (10, 0), clockwise from (0, 0) over (10, 10) to (20, 0).
    const { layers } = await decoded(layer('; FEATURE: Outer wall', 'G2 X20 Y0 I10 J0 E1'), {
      toleranceMm: 0,
    });
    const points = layers[0]!.paths[0]!.points;

    expect(points.slice(0, 2)).toEqual([0, 0]);
    expect(points.slice(-2)).toEqual([20, 0]);
    // 16 pieces: at this radius a piece of 11.5° leaves the arc by 0.05 mm.
    expect(points.length / 2).toBe(17);
    for (let index = 0; index < points.length; index += 2) {
      const radius = Math.hypot(points[index]! - 10, points[index + 1]!);
      expect(Math.abs(radius - 10)).toBeLessThan(0.05);
      expect(points[index + 1]).toBeGreaterThanOrEqual(0);
    }
    // The other way round runs below the line.
    const ccw = await decoded(layer('; FEATURE: Outer wall', 'G3 X20 Y0 I10 J0 E1'), { toleranceMm: 0 });
    expect(ccw.layers[0]!.paths[0]!.points.every((value, index) => index % 2 === 0 || value <= 0)).toBe(true);
  });

  it('follows relative positions and an absolute extruder', async () => {
    const { layers } = await decoded(
      [
        'M82',
        'G92 E0',
        '; CHANGE_LAYER',
        '; Z_HEIGHT: 0.2',
        '; LAYER_HEIGHT: 0.2',
        '; FEATURE: Outer wall',
        'G1 X10 Y0 E1',
        'G1 X10 Y10 E2',
        'G1 X0 Y10 E2', // the extruder stands still: a travel
        'G91',
        'G1 X-5 Y5 E3',
        'G90',
        '',
      ].join('\n'),
    );

    expect(layers[0]!.paths.map((path) => path.points)).toEqual([
      [0, 0, 10, 0, 10, 10],
      [0, 10, -5, 15],
    ]);
  });

  it('reads the marks of other slicers as fallbacks', async () => {
    const { layers } = await decoded(
      [
        'M83',
        ';LAYER_CHANGE',
        ';Z:0.3',
        ';HEIGHT:0.3',
        ';TYPE:Outer wall',
        ';WIDTH:0.5',
        'G1 X10 Y0 E1',
        '',
      ].join('\n'),
    );

    expect(layers).toEqual([
      {
        zMm: 0.3,
        heightMm: 0.3,
        paths: [{ feature: 'outer_wall', filament: 0, widthMm: 0.5, points: [0, 0, 10, 0] }],
      },
    ]);
  });

  it('draws a feature it does not know as other, and names it', async () => {
    const { file, unknownFeatures } = await build(
      layer('; FEATURE: Fuzzy skin', 'G1 X5 Y0 E.1', '; FEATURE: Custom', 'G1 X9 Y0 E.1'),
    );

    expect(unknownFeatures).toEqual(['Fuzzy skin']);
    expect(decodePreview(file).layers[0]!.paths.map((path) => path.feature)).toEqual(['other']);
  });

  it("takes a layer's first height: a second one belongs to one of its features", async () => {
    const { header } = await build(layer('; FEATURE: Support', '; LAYER_HEIGHT: 0.1', 'G1 X5 Y0 E.1'));

    expect(header.layers.h).toEqual([20]);
  });

  it('simplifies a path, rounds it to the grid and drops points that fall together', async () => {
    const { layers } = await decoded(
      layer(
        '; FEATURE: Outer wall',
        'G1 X5 Y0.02 E.1', // within 0.03 mm of the line: gone
        'G1 X10 Y0 E.1',
        'G1 X10.004 Y0.004 E.1', // the same point of the grid
        'G1 X10 Y5.011 E.1',
      ),
    );

    expect(layers[0]!.paths[0]!.points).toEqual([0, 0, 10, 0, 10, 5.02]);
    expect(simplifyPath([0, 0, 5, 0.02, 10, 0], 0.03)).toEqual([0, 0, 10, 0]);
    expect(simplifyPath([0, 0, 5, 0.04, 10, 0], 0.03)).toEqual([0, 0, 5, 0.04, 10, 0]);
    // A closed outline keeps its shape: its ends fall together, so the distance to that point counts.
    expect(simplifyPath([0, 0, 10, 0, 10, 10, 0, 10, 0, 0], 0.03)).toHaveLength(10);
  });

  it('reads lines that end in CR LF, and lines cut anywhere by the chunks', async () => {
    const gcode = squareGcode(2);
    const expected = (await build(gcode)).file;

    expect((await buildPreview(chunks(gcode.replaceAll('\n', '\r\n'), 7))).file.equals(expected)).toBe(true);
    expect((await buildPreview(chunks(gcode, 1))).file.equals(expected)).toBe(true);
  });

  it('is a file without layers for a G-code without layer marks', async () => {
    const { header, file } = await build('G28\nG1 X10 Y10 E5\nM104 S0\n');

    expect(header).toMatchObject({
      layer_count: 0,
      path_count: 0,
      point_count: 0,
      bbox_mm: [0, 0, 0, 0, 0, 0],
    });
    expect(decodePreview(file).layers).toEqual([]);
  });
});

describe('a print over the budget of segments', () => {
  /** Per layer: an outer wall of 4 segments, a support of 4 and sparse infill of `infill` zigzag segments. */
  function busy(layers: number, infill: number): string {
    const lines = ['M83', 'G90'];
    for (let index = 1; index <= layers; index += 1) {
      lines.push(
        '; CHANGE_LAYER',
        `; Z_HEIGHT: ${(index * 0.2).toFixed(1)}`,
        '; LAYER_HEIGHT: 0.2',
        'G1 X0 Y0 F60000',
        '; FEATURE: Outer wall',
        'G1 X50 Y0 E1',
        'G1 X50 Y50 E1',
        'G1 X0 Y50 E1',
        'G1 X0 Y0 E1',
        'G1 X1 Y1 F60000',
        '; FEATURE: Sparse infill',
      );
      for (let step = 1; step <= infill; step += 1) {
        lines.push(`G1 X${step} Y${step % 2 === 0 ? 1 : 49} E1`);
      }
      lines.push(
        'G1 X60 Y0 F60000',
        '; FEATURE: Support',
        'G1 X70 Y0 E1',
        'G1 X70 Y10 E1',
        'G1 X60 Y10 E1',
        'G1 X60 Y0 E1',
      );
    }
    return `${lines.join('\n')}\n`;
  }
  const segmentsOf = (header: { point_count: number; path_count: number }) =>
    header.point_count - header.path_count;

  it('is whole and not marked while it is within the budget', async () => {
    const { header } = await build(busy(4, 20), { maxSegments: 112 });

    expect(segmentsOf(header)).toBe(4 * 28);
    expect(header).not.toHaveProperty('reduced');
  });

  it('has its sparse infill thinned: in every second layer, every fourth, then in none', async () => {
    const perLayer = async (maxSegments: number) => {
      const { file, header } = await build(busy(8, 20), { maxSegments });
      const infill = decodePreview(file).layers.map((entry) =>
        entry.paths.some((path) => path.feature === 'sparse_infill'),
      );
      return { infill, reduced: header.reduced, segments: segmentsOf(header) };
    };

    // 8 layers of 28 segments are 224. Simplifying more does not help a zigzag; half the infill gone leaves 144.
    expect(await perLayer(150)).toEqual({
      infill: [true, false, true, false, true, false, true, false],
      reduced: true,
      segments: 144,
    });
    expect((await perLayer(110)).infill).toEqual([true, false, false, false, true, false, false, false]);
    expect(await perLayer(64)).toMatchObject({ infill: Array<boolean>(8).fill(false), segments: 64 });
  });

  it('keeps only walls and supports at last, and has no preview when even that is twice too much', async () => {
    const { file, header } = await build(busy(8, 20), { maxSegments: 40 });
    const features = new Set(
      decodePreview(file).layers.flatMap((entry) => entry.paths.map((path) => path.feature)),
    );

    expect(header.reduced).toBe(true);
    expect([...features].sort()).toEqual(['outer_wall', 'support']);
    await expect(build(busy(8, 20), { maxSegments: 20 })).rejects.toBeInstanceOf(PreviewTooLargeError);
  });

  it('simplifies more before it drops anything', async () => {
    // A wall with a wave of 0.05 mm: kept at 0.03 mm, flat at 0.06 mm.
    const lines = [
      'M83',
      '; CHANGE_LAYER',
      '; Z_HEIGHT: 0.2',
      '; LAYER_HEIGHT: 0.2',
      '; FEATURE: Outer wall',
    ];
    for (let step = 1; step <= 40; step += 1) lines.push(`G1 X${step} Y${step % 2 === 0 ? 0 : 0.05} E.1`);
    const gcode = `${lines.join('\n')}\n`;

    expect(segmentsOf((await build(gcode)).header)).toBe(40);
    const reduced = (await build(gcode, { maxSegments: 20 })).header;
    expect(reduced.reduced).toBe(true);
    expect(segmentsOf(reduced)).toBeLessThanOrEqual(2);
  });
});

describe('a G-code that is broken, or made to break the bridge', () => {
  const START = [
    'M83',
    'G90',
    '; CHANGE_LAYER',
    '; Z_HEIGHT: 0.2',
    '; LAYER_HEIGHT: 0.2',
    '; FEATURE: Outer wall',
  ];

  const segmentsIn = (header: { point_count: number; path_count: number }) =>
    header.point_count - header.path_count;
  /** One wall of this many moves, a zigzag that nothing simplifies away, and never a travel in between. */
  const zigzag = (moves: number) => {
    const lines = [...START, 'G1 X0 Y0'];
    for (let step = 1; step <= moves; step += 1) lines.push(`G1 X${step / 10} Y${step % 2} E.1`);
    return `${lines.join('\n')}\n`;
  };

  it('has a path without an end closed in pieces, each of them counted', async () => {
    // Three full pieces and a rest: a piece of 1024 points has 1023 segments.
    const moves = (PREVIEW_MAX_PATH_POINTS - 1) * 3 + 500;

    const { file, header } = await build(zigzag(moves));

    const paths = decodePreview(file).layers[0]!.paths;
    expect(paths.map((path) => path.points.length / 2)).toEqual([
      PREVIEW_MAX_PATH_POINTS,
      PREVIEW_MAX_PATH_POINTS,
      PREVIEW_MAX_PATH_POINTS,
      501,
    ]);
    // A piece begins where the one before it ended: the wall has no gap.
    for (let index = 1; index < paths.length; index += 1) {
      expect(paths[index]!.points.slice(0, 2)).toEqual(paths[index - 1]!.points.slice(-2));
    }
    expect(segmentsIn(header)).toBe(moves);
  });

  it('lets the rest of the bridge run while it works through a long one', async () => {
    let turns = 0;
    let building = true;
    const spin = () => {
      turns += 1;
      if (building) setImmediate(spin);
    };
    setImmediate(spin);

    // The chunks come without any I/O in between: every turn of the event loop is one the build gave away.
    const { header } = await buildPreview(chunks(zigzag(300_000), 1 << 16)).finally(() => {
      building = false;
    });

    expect(segmentsIn(header)).toBe(300_000);
    expect(turns).toBeGreaterThan(3);
  });

  it('counts the pieces of an endless path in its budget, and gives up on what is too much', async () => {
    // Nothing ends the wall, and it is still weighed as it grows: no preview once it is twice too much.
    await expect(build(zigzag(5000), { maxSegments: 1000 })).rejects.toBeInstanceOf(PreviewTooLargeError);
    // Within the budget it is whole.
    expect(segmentsIn((await build(zigzag(5000), { maxSegments: 5000 })).header)).toBe(5000);
  });

  it('skips a line that is too long, whole, wherever the chunks cut it', async () => {
    const long = `G1 X50 Y50 E1 ;${'x'.repeat(PREVIEW_MAX_LINE_CHARS)}`;
    const gcode = [...START, 'G1 X0 Y0', 'G1 X10 Y0 E1', long, 'G1 X10 Y10 E1', ''].join('\n');
    const expected = [0, 0, 10, 0, 10, 10];

    for (const size of [7, 64, 1 << 20]) {
      const paths = decodePreview((await buildPreview(chunks(gcode, size))).file).layers[0]!.paths;
      expect(paths.map((path) => path.points)).toEqual([expected]);
    }
    // One of exactly the limit is still read.
    const edge = `G1 X50 Y50 E1 ;${'x'.repeat(PREVIEW_MAX_LINE_CHARS - 15)}`;
    expect(edge).toHaveLength(PREVIEW_MAX_LINE_CHARS);
    const read = await decoded([...START, 'G1 X0 Y0', edge, ''].join('\n'));
    expect(read.layers[0]!.paths[0]!.points).toEqual([0, 0, 50, 50]);
  });

  it('keeps nothing of a stream that never ends a line, and reads on after it', async () => {
    async function* endless(): AsyncIterable<Uint8Array> {
      yield Buffer.from(`${[...START, 'G1 X0 Y0', 'G1 X10 Y0 E1'].join('\n')}\n`);
      // 32 MiB without a line end, as one "move".
      const filler = Buffer.alloc(1 << 20, 'G1 X5 Y5 E1 ');
      for (let index = 0; index < 32; index += 1) yield filler;
      yield Buffer.from('\nG1 X10 Y10 E1\n');
    }

    const { file } = await buildPreview(endless());

    expect(decodePreview(file).layers[0]!.paths.map((path) => path.points)).toEqual([[0, 0, 10, 0, 10, 10]]);
    // And one that ends inside such a line leaves nothing half-read behind.
    async function* cut(): AsyncIterable<Uint8Array> {
      yield Buffer.from(`${START.join('\n')}\nG1 X0 Y0\nG1 X10 Y0 E1\n`);
      yield Buffer.alloc(PREVIEW_MAX_LINE_CHARS * 2, 'G1 X5 Y5 E1 ');
    }
    expect(decodePreview((await buildPreview(cut())).file).layers[0]!.paths[0]!.points).toEqual([
      0, 0, 10, 0,
    ]);
  });

  it('draws an arc around a centre out of this world as a straight line, at once', async () => {
    const far = '9'.repeat(30);
    const { layers } = await decoded([...START, 'G1 X0 Y0', `G2 X10 Y0 I5 J${far} E1`, ''].join('\n'));

    expect(layers[0]!.paths.map((path) => path.points)).toEqual([[0, 0, 10, 0]]);
  });

  it('makes no move to a place no printer reaches, and ends the path there', async () => {
    const huge = '9'.repeat(400);
    const gcode = [
      ...START,
      'G1 X0 Y0',
      'G1 X10 Y0 E1',
      `G1 X${huge} Y0 E1`,
      'G1 X200000 Y0 E1',
      'G1 X10 Y10 E1',
      '; LINE_WIDTH: 9999',
      'G1 X20 Y10 E1',
      '',
    ].join('\n');

    const { header, layers } = await decoded(gcode);

    expect(layers[0]!.paths.map((path) => path.points)).toEqual([
      [0, 0, 10, 0],
      [10, 0, 10, 10, 20, 10],
    ]);
    // A width that is none leaves the one before it.
    expect(layers[0]!.paths.map((path) => path.widthMm)).toEqual([0.42, 0.42]);
    expect(header.bbox_mm).toEqual([0, 0, 0, 20, 10, 0.2]);
  });

  it('has no preview for a file of more layers than a printer could stack', async () => {
    const marks = '; CHANGE_LAYER\n'.repeat(PREVIEW_MAX_LAYERS);
    expect((await build(marks)).header.layer_count).toBe(PREVIEW_MAX_LAYERS);

    const error = await build(`${marks}; CHANGE_LAYER\n`).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PreviewTooLargeError);
    expect((error as Error).message).toContain(`more than ${PREVIEW_MAX_LAYERS} layers`);
  });

  it('ends when it is told to stop, before it begins and while it reads', async () => {
    await expect(build(squareGcode(2), { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      PreviewAbortedError,
    );

    const abort = new AbortController();
    async function* slow(): AsyncIterable<Uint8Array> {
      yield Buffer.from(squareGcode(2));
      abort.abort();
      yield Buffer.from(squareGcode(2));
    }
    await expect(buildPreview(slow(), { signal: abort.signal })).rejects.toBeInstanceOf(PreviewAbortedError);
  });
});
