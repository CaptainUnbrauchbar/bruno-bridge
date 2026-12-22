// The painted colours of a triangle (`paint_color`), read and written anew. Written from the format's behaviour – what
// OrcaSlicer 2.5.4 does with values made for the purpose (docs of the trials: docs/ARCHITECTURE.md, "Projects") –, not
// from any slicer's code.
//
// The value is a row of hex digits read from its end, one digit of four bits after the other. A digit describes the
// triangle or a piece of it: with the lower two bits 0 it is painted as a whole, and the upper two are its colour –
// 0 none (the part's own colour), 1 or 2 that filament, 3 a higher one, which the next digit says (3 more than it).
// With the lower two bits 1, 2 or 3 it is divided along that many sides into one piece more than that, which follow
// each in the same way; the upper two bits then name the side.

/** One piece: a colour (0: the part's own), or a division (the digit) with its pieces. */
type Piece = number | { digit: number; pieces: Piece[] };

/** No painting tool divides deeper; the pieces are read by a function calling itself. */
const MAX_LEVELS = 64;
/** The digit 15 after a "higher colour" would begin a longer form, which the trials did not settle. */
const MAX_EXTENDED = 14;

/** The pieces of a painted triangle; `null` for a value the bridge cannot read. */
function parse(value: string): Piece | null {
  if (!/^[0-9A-Fa-f]+$/.test(value)) return null;
  let at = value.length;
  const next = () => (at === 0 ? -1 : Number.parseInt(value[(at -= 1)]!, 16));
  const piece = (level: number): Piece | null => {
    const digit = next();
    if (digit === -1 || level > MAX_LEVELS) return null;
    const sides = digit & 3;
    if (sides === 0) {
      const colour = digit >> 2;
      if (colour < 3) return colour;
      const more = next();
      return more === -1 || more > MAX_EXTENDED ? null : 3 + more;
    }
    const pieces: Piece[] = [];
    for (let index = 0; index <= sides; index += 1) {
      const child = piece(level + 1);
      if (child === null) return null;
      pieces.push(child);
    }
    return { digit, pieces };
  };
  const whole = piece(0);
  return at === 0 ? whole : null;
}

function collect(piece: Piece, into: Set<number>): void {
  if (typeof piece === 'number') into.add(piece);
  else for (const child of piece.pieces) collect(child, into);
}

/** The colours in a value, 0 for the part's own; `null` when it cannot be read. */
export function paintedColours(value: string): Set<number> | null {
  const piece = parse(value);
  if (piece === null) return null;
  const colours = new Set<number>();
  collect(piece, colours);
  return colours;
}

/**
 * The value with every colour replaced by `to(colour)`; `''` when nothing of it is painted any more. A value that
 * cannot be read has none: `null`.
 */
export function repaint(value: string, to: (colour: number) => number): string | null {
  const whole = parse(value);
  if (whole === null) return null;
  const digits: string[] = [];
  let painted = false;
  const put = (digit: number) => digits.push(digit.toString(16).toUpperCase());
  const write = (piece: Piece): void => {
    if (typeof piece !== 'number') {
      put(piece.digit);
      piece.pieces.forEach(write);
      return;
    }
    const colour = piece === 0 ? 0 : to(piece);
    if (colour > 0) painted = true;
    if (colour < 3) put(colour << 2);
    else {
      put(12);
      put(colour - 3);
    }
  };
  write(whole);
  return painted ? digits.reverse().join('') : '';
}
