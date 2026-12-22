// Draws a print from its paths, as OrcaSlicer draws the picture of a plate: parallel, over the corner at the front
// left, 45° from above, the whole print just inside the square, on nothing. Every path is a bar as wide as its line and
// as high as its layer, of which one sees the top and the sides that face the viewer; bars lie on and beside each other
// without a gap, so they close to the surface of the object. Pure: paths in, pixels out.

/** The space a print takes, in mm. */
export type Bounds = { min: [number, number, number]; max: [number, number, number] };

export type Colour = readonly [number, number, number];

/** A print that names no colours. */
const GREY: Colour = [160, 160, 160];
const HALF = Math.SQRT1_2;
/** The corners of the print's space fill the square up to this share, as in OrcaSlicer's pictures. */
const FILL = 1 / 1.05;
/** Drawn this many times finer in each direction, and averaged at the end. */
const FINER = 5;

/** How bright a face is by where it looks: read off OrcaSlicer's pictures of a box. */
const LIGHT = { side: 0.36, top: 0.92, left: 0.27, front: 0.18 };

/** To the right and down the picture, and towards the viewer, for a point in mm. */
const rightOf = (x: number, y: number) => (x - y) * HALF;
const downOf = (x: number, y: number, z: number) => (-(x + y) * HALF - z) * HALF;
const nearOf = (x: number, y: number, z: number) => (-(x + y) * HALF + z) * HALF;

/** Colours darker than this are lifted, the darkest to `DARKEST`: just enough to be told from a dark card. */
const LIFTED_BELOW = 0.45;
const DARKEST = 0.36;

/**
 * `#RRGGBB` as it is drawn. A dark filament is lighter than it is, or nothing of the object could be told apart on the
 * panel's cards; a darker one stays darker than a lighter one, so that black and grey in one print still differ.
 */
export function drawnColour(hex: string): Colour {
  const value = Number.parseInt(hex.slice(1, 7), 16);
  const rgb = [(value >> 16) & 255, (value >> 8) & 255, value & 255] as const;
  // Half by its strongest part: a pure blue or red is seen well, though it is no light colour.
  const light = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  const brightness = (light + Math.max(...rgb)) / 2 / 255;
  const lift = DARKEST * Math.max(0, 1 - brightness / LIFTED_BELOW) * 255;
  return [Math.min(255, rgb[0] + lift), Math.min(255, rgb[1] + lift), Math.min(255, rgb[2] + lift)];
}

/**
 * Where within a fine row its points are looked at, from 0 to 1: another place in every row (steps of the golden
 * ratio). In the same place each time, layers about as high as a row would fall in step with the rows and leave rings
 * and bands on round surfaces.
 */
const rowOffset = (row: number) => (row * 0.6180339887) % 1;

/** How far, in halves of a width, two bars go on past the corner between them, so that their outer edges meet. */
function past(ax: number, ay: number, bx: number, by: number): number {
  const lengths = Math.hypot(ax, ay) * Math.hypot(bx, by);
  if (lengths === 0) return 0;
  const cos = (ax * bx + ay * by) / lengths;
  const sin = Math.abs(ax * by - ay * bx) / lengths;
  return cos <= -0.99 ? 1 : Math.min(1, sin / (1 + cos));
}

export class Drawing {
  private readonly out: number;
  private readonly size: number;
  private readonly scale: number;
  private readonly left: number;
  private readonly over: number;
  private readonly depth: Float32Array;
  /** How bright each fine pixel is (255: as its colour), and whose filament it shows, from 1 (below 64). */
  private readonly light: Uint8Array;
  private readonly shown: Uint8Array;

  constructor(
    bounds: Bounds,
    /** Width and height of the picture. */
    out: number,
  ) {
    this.out = out;
    const { min, max } = bounds;
    this.size = out * FINER;
    const minU = rightOf(min[0], max[1]);
    const maxU = rightOf(max[0], min[1]);
    const minV = downOf(max[0], max[1], max[2]);
    const maxV = downOf(min[0], min[1], min[2]);
    this.scale = (this.size * FILL) / Math.max(maxU - minU, maxV - minV, 0.01);
    this.left = this.size / 2 - ((minU + maxU) / 2) * this.scale;
    this.over = this.size / 2 - ((minV + maxV) / 2) * this.scale;
    this.depth = new Float32Array(this.size * this.size).fill(-Infinity);
    this.light = new Uint8Array(this.size * this.size);
    this.shown = new Uint8Array(this.size * this.size);
  }

  /** A path `[x0, y0, x1, y1, …]`, its line `width` wide, from `top - height` up to `top`. */
  path(points: ArrayLike<number>, width: number, top: number, height: number, filament: number): void {
    const own = filament + 1;
    const last = points.length - 2;
    const closed = last > 2 && points[0] === points[last] && points[1] === points[last + 1];
    const half = width / 2;
    for (let at = 0; at < last; at += 2) {
      let ax = points[at]!;
      let ay = points[at + 1]!;
      const length = Math.hypot(points[at + 2]! - ax, points[at + 3]! - ay);
      if (length === 0) continue;
      const dx = (points[at + 2]! - ax) / length;
      const dy = (points[at + 3]! - ay) / length;
      const before = at > 0 ? at - 2 : closed ? last - 2 : -1;
      const after = at + 4 <= last ? at + 4 : closed ? 2 : -1;
      const start = before < 0 ? 0 : half * past(ax - points[before]!, ay - points[before + 1]!, dx, dy);
      const end =
        after < 0
          ? 0
          : half * past(dx, dy, points[after]! - points[at + 2]!, points[after + 1]! - points[at + 3]!);
      ax -= dx * start;
      ay -= dy * start;
      const full = length + start + end;
      const [lx, ly] = [dx * full, dy * full];
      // Across the bar, to its left.
      const [wx, wy] = [-dy * half, dx * half];
      this.quad(ax - wx, ay - wy, top, lx, ly, 2 * wx, 2 * wy, 0, own, LIGHT.top);
      // The long side and the end that face the viewer.
      const long = -dy + dx < 0 ? 1 : -1;
      this.side(ax + wx * long, ay + wy * long, lx, ly, -dy * long, dx * long, top, height, own);
      const far = dx + dy < 0 ? 1 : 0;
      const sign = far ? 1 : -1;
      this.side(
        ax + lx * far - wx,
        ay + ly * far - wy,
        2 * wx,
        2 * wy,
        dx * sign,
        dy * sign,
        top,
        height,
        own,
      );
    }
  }

  /** An upright face from (x, y) along (lx, ly) that looks to (nx, ny), towards the viewer. */
  private side(
    x: number,
    y: number,
    lx: number,
    ly: number,
    nx: number,
    ny: number,
    top: number,
    height: number,
    filament: number,
  ) {
    const light = LIGHT.side + LIGHT.left * Math.max(0, -nx) + LIGHT.front * Math.max(0, -ny);
    this.quad(x, y, top - height, lx, ly, 0, 0, height, filament, light);
  }

  /** The parallelogram from a point along (ex, ey) and along (fx, fy, fz), where it is nearer than what is there. */
  private quad(
    x: number,
    y: number,
    z: number,
    ex: number,
    ey: number,
    fx: number,
    fy: number,
    fz: number,
    filament: number,
    light: number,
  ) {
    const { size, scale, depth } = this;
    const pu = rightOf(x, y) * scale + this.left;
    const pv = downOf(x, y, z) * scale + this.over;
    const eu = rightOf(ex, ey) * scale;
    const ev = downOf(ex, ey, 0) * scale;
    const fu = rightOf(fx, fy) * scale;
    const fv = downOf(fx, fy, fz) * scale;
    const det = eu * fv - ev * fu;
    if (Math.abs(det) < 1e-9) return;
    const bright = Math.round(light * 255);
    const near = nearOf(x, y, z);
    const nearE = nearOf(ex, ey, 0);
    const nearF = nearOf(fx, fy, fz);
    // A point of the picture is p + s e + t f; both grow evenly along a row.
    const sStep = fv / det;
    const tStep = -ev / det;
    const nearStep = sStep * nearE + tStep * nearF;
    const first = Math.max(0, Math.floor(pv + Math.min(0, ev) + Math.min(0, fv)));
    const lastRow = Math.min(size - 1, Math.floor(pv + Math.max(0, ev) + Math.max(0, fv)));
    for (let row = first; row <= lastRow; row += 1) {
      const dv = row + rowOffset(row) - pv;
      // At the left edge of the picture, then where both lie between 0 and 1.
      const s0 = ((0.5 - pu) * fv - dv * fu) / det;
      const t0 = (eu * dv - ev * (0.5 - pu)) / det;
      let from = 0;
      let to = size - 1;
      if (sStep !== 0) {
        const one = -s0 / sStep;
        const two = (1 - s0) / sStep;
        from = Math.max(from, Math.min(one, two));
        to = Math.min(to, Math.max(one, two));
      } else if (s0 < 0 || s0 > 1) continue;
      if (tStep !== 0) {
        const one = -t0 / tStep;
        const two = (1 - t0) / tStep;
        from = Math.max(from, Math.min(one, two));
        to = Math.min(to, Math.max(one, two));
      } else if (t0 < 0 || t0 > 1) continue;
      from = Math.ceil(from - 1e-6);
      to = Math.floor(to + 1e-6);
      let here = near + (s0 + from * sStep) * nearE + (t0 + from * tStep) * nearF;
      for (let at = row * size + from, end = row * size + to; at <= end; at += 1, here += nearStep) {
        if (here <= depth[at]!) continue;
        depth[at] = here;
        this.light[at] = bright;
        this.shown[at] = filament;
      }
    }
  }

  /**
   * Evens out the light over about a pixel of the picture, only within a surface: the steps of the layers are finer
   * than a pixel and would make patterns on a sloping wall that are none of the object's.
   */
  private smooth(): Uint8Array {
    const { size, depth, scale, shown } = this;
    // A surface comes nearer by about as much as it goes along; what jumps by more is another one.
    const jump = (2.5 * FINER) / scale;
    let from = this.light;
    for (const step of [1, size]) {
      const to = new Uint8Array(from.length);
      for (let at = 0; at < from.length; at += 1) {
        if (shown[at] === 0) continue;
        let sum = from[at]!;
        let count = 1;
        for (const direction of [-step, step]) {
          for (let away = 1, there = at + direction; away <= FINER; away += 1, there += direction) {
            if (!shown[there] || Math.abs(depth[there]! - depth[at]!) > jump) break;
            sum += from[there]!;
            count += 1;
          }
        }
        to[at] = Math.round(sum / count);
      }
      from = to;
    }
    return from;
  }

  /** The picture, RGBA. `colours`: by filament, known only once the G-code is read to its end. */
  finish(colours: readonly Colour[]): Uint8Array {
    const { out, size, shown } = this;
    const light = this.smooth();
    const picture = new Uint8Array(out * out * 4);
    for (let row = 0; row < out; row += 1) {
      for (let column = 0; column < out; column += 1) {
        let covered = 0;
        const sum = [0, 0, 0];
        for (let fine = 0; fine < FINER * FINER; fine += 1) {
          const at = (row * FINER + Math.floor(fine / FINER)) * size + column * FINER + (fine % FINER);
          if (shown[at] === 0) continue;
          covered += 1;
          const colour = colours[shown[at]! - 1] ?? colours[0] ?? GREY;
          for (let channel = 0; channel < 3; channel += 1)
            sum[channel]! += (colour[channel]! * light[at]!) / 255;
        }
        if (covered === 0) continue;
        const to = (row * out + column) * 4;
        for (let channel = 0; channel < 3; channel += 1) picture[to + channel] = sum[channel]! / covered;
        picture[to + 3] = (covered / (FINER * FINER)) * 255;
      }
    }
    return picture;
  }
}
