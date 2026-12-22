// A PNG of 8 bits per channel with transparency (PNG specification, 3rd edition), as OrcaSlicer's own pictures are.

import { crc32, deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

/** Width and height of a PNG, or `null` for something else. */
export function pngSize(png: Uint8Array): { width: number; height: number } | null {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** The pixels of a PNG this file wrote; `null` for any other (it has more chunks, filters or formats). */
export function decodeOwnPng(png: Uint8Array): { rgba: Uint8Array; width: number; height: number } | null {
  const size = pngSize(png);
  if (!size || size.width * size.height > 4096 * 4096) return null;
  const { width, height } = size;
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.readUInt32BE(24) !== 0x08060000 || bytes.toString('latin1', 37, 41) !== 'IDAT') return null;
  const stride = width * 4;
  let rows: Buffer;
  try {
    rows = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)), {
      maxOutputLength: height * (stride + 1),
    });
  } catch {
    return null;
  }
  if (rows.length !== height * (stride + 1)) return null;
  const rgba = new Uint8Array(height * stride);
  for (let row = 0; row < height; row += 1) {
    const from = row * (stride + 1);
    if (rows[from] !== (row === 0 ? 0 : 2)) return null;
    for (let at = 0; at < stride; at += 1)
      rgba[row * stride + at] = rows[from + 1 + at]! + (row === 0 ? 0 : rgba[(row - 1) * stride + at]!);
  }
  return { rgba, width, height };
}

/** A square picture made smaller by a whole number of times, or `null` when it is not one. */
export function shrink(rgba: Uint8Array, size: number, to: number): Uint8Array | null {
  const times = size / to;
  if (!Number.isInteger(times) || times < 1) return null;
  const small = new Uint8Array(to * to * 4);
  for (let row = 0; row < to; row += 1) {
    for (let column = 0; column < to; column += 1) {
      const sum = [0, 0, 0, 0];
      for (let y = 0; y < times; y += 1) {
        for (let x = 0; x < times; x += 1) {
          const at = ((row * times + y) * size + column * times + x) * 4;
          const cover = rgba[at + 3]!;
          for (let channel = 0; channel < 3; channel += 1) sum[channel]! += rgba[at + channel]! * cover;
          sum[3]! += cover;
        }
      }
      if (sum[3] === 0) continue;
      const at = (row * to + column) * 4;
      for (let channel = 0; channel < 3; channel += 1) small[at + channel] = sum[channel]! / sum[3]!;
      small[at + 3] = sum[3]! / (times * times);
    }
  }
  return small;
}
