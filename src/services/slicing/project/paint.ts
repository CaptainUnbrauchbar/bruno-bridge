// The painted colours of a triangle (`paint_color`), read and written anew. Written from the format's behaviour – what
// OrcaSlicer 2.5.4 does with values made for the purpose (docs of the trials: docs/ARCHITECTURE.md, "Projects") –, not
// from any slicer's code.
//
// The value is a row of hex digits read from its end, one digit of four bits after the other. A digit describes the
// triangle or a piece of it: with the lower two bits 0 it is painted as a whole, and the upper two are its colour –
// 0 none (the part's own colour), 1 or 2 that filament, 3 a higher one, which the next digit says (3 more than it).
// With the lower two bits 1, 2 or 3 it is divided along that many sides into one piece more than that, which follow
// each in the same way; the upper two bits then name the side.

/** The longest value: the longest of 61 real projects has 1,944 digits. */
const MAX_DIGITS = 64 * 1024;
/** No painting tool divides deeper; the pieces are read by a function calling itself. */
const MAX_LEVELS = 64;
/** The digit 15 after a "higher colour" would begin a longer form, which the trials did not settle. */
const MAX_EXTENDED = 14;

/**
 * Goes through the pieces of a painted triangle in their order, keeping none: `painted` for each with its colour (0:
 * the part's own), `divided` with the digit of each division before its pieces. `false`: the bridge cannot read the
 * value, whatever was told by then.
 */
function walk(value: string, painted: (colour: number) => void, divided: (digit: number) => void): boolean {
  if (value.length > MAX_DIGITS || !/^[0-9A-Fa-f]+$/.test(value)) return false;
  let at = value.length;
  const next = () => (at === 0 ? -1 : Number.parseInt(value[(at -= 1)]!, 16));
  const piece = (level: number): boolean => {
    const digit = next();
    if (digit === -1 || level > MAX_LEVELS) return false;
    const sides = digit & 3;
    if (sides === 0) {
      const colour = digit >> 2;
      const more = colour < 3 ? 0 : next();
      if (more === -1 || more > MAX_EXTENDED) return false;
      painted(colour + more);
      return true;
    }
    divided(digit);
    for (let index = 0; index <= sides; index += 1) if (!piece(level + 1)) return false;
    return true;
  };
  return piece(0) && at === 0;
}

/** The colours in a value, 0 for the part's own; `null` when it cannot be read. */
export function paintedColours(value: string): Set<number> | null {
  const colours = new Set<number>();
  const readable = walk(
    value,
    (colour) => colours.add(colour),
    () => {},
  );
  return readable ? colours : null;
}

/**
 * The value with every colour replaced by `to(colour)`; `''` when nothing of it is painted any more. A value that
 * cannot be read has none: `null`.
 */
export function repaint(value: string, to: (colour: number) => number): string | null {
  const digits: string[] = [];
  let painted = false;
  const put = (digit: number) => digits.push(digit.toString(16).toUpperCase());
  const readable = walk(
    value,
    (from) => {
      const colour = from === 0 ? 0 : to(from);
      if (colour > 0) painted = true;
      if (colour < 3) put(colour << 2);
      else {
        put(12);
        put(colour - 3);
      }
    },
    put,
  );
  if (!readable) return null;
  return painted ? digits.reverse().join('') : '';
}
