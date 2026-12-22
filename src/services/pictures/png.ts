// A PNG of 8 bits per channel with transparency (PNG specification, 3rd edition), as OrcaSlicer's own pictures are.

import { crc32, deflateSync } from 'node:zlib';

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const around = Buffer.alloc(8);
  around.writeUInt32BE(data.length, 0);
  around.writeUInt32BE(crc32(body) >>> 0, 4);
  return Buffer.concat([around.subarray(0, 4), body, around.subarray(4)]);
}

/** `rgba`: four bytes a pixel, row by row. */
export function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  // Every row as the difference to the one above ("up"): even faces become nothing.
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let row = 0; row < height; row += 1) {
    const to = row * (width * 4 + 1);
    rows[to] = row === 0 ? 0 : 2;
    for (let at = 0; at < width * 4; at += 1) {
      const above = row === 0 ? 0 : rgba[(row - 1) * width * 4 + at]!;
      rows[to + 1 + at] = rgba[row * width * 4 + at]! - above;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
