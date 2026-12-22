// A copy of a `.gcode.3mf` for the printer whose pictures of one plate are replaced: the printer shows on its screen the
// one inside the file. Everything else stays byte for byte as it is, in its order: every entry's header and data, the
// G-code and its MD5 among them. Only the archives OrcaSlicer writes are taken (their pictures stored, not packed; no
// ZIP64), and the copy is read again and compared before it is used. Anything unexpected throws, and the caller sends
// the file as it is: a file the printer refuses would be worse than a wrong picture.

import { open, type FileHandle } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { decodeOwnPng, encodePng, pngSize, shrink } from './png.ts';

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
/** Of the archive's directory: a plate has about twenty entries. */
const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const MAX_PICTURE_BYTES = 4 * 1024 * 1024;
const CHUNK = 1024 * 1024;

type Entry = {
  name: string;
  /** Its record in the directory, as it is. */
  record: Buffer;
  /** Where its local header begins, and where the next one or the directory does. */
  start: number;
  end: number;
};

const refuse = (why: string) => new Error(`Not an archive this can change: ${why}`);

async function readAt(file: FileHandle, from: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, from);
  if (bytesRead !== length) throw refuse('it ends early');
  return buffer;
}

async function readDirectory(file: FileHandle): Promise<{ entries: Entry[]; end: Buffer; size: number }> {
  const { size } = await file.stat();
  // No comment: the end record is the last 22 bytes.
  const end = await readAt(file, size - 22, 22);
  const count = end.readUInt16LE(10);
  const length = end.readUInt32LE(12);
  const from = end.readUInt32LE(16);
  if (end.readUInt32LE(0) !== END || end.readUInt16LE(20) !== 0)
    throw refuse('its end is not where it belongs');
  if (end.readUInt32LE(4) !== 0 || end.readUInt16LE(8) !== count) throw refuse('it has several parts');
  if (length > MAX_DIRECTORY_BYTES || from + length !== size - 22) throw refuse('its directory');
  const directory = await readAt(file, from, length);
  const entries: Entry[] = [];
  for (let at = 0; at < length;) {
    if (at + 46 > length || directory.readUInt32LE(at) !== CENTRAL) throw refuse('its directory');
    const bytes =
      46 +
      directory.readUInt16LE(at + 28) +
      directory.readUInt16LE(at + 30) +
      directory.readUInt16LE(at + 32);
    const record = directory.subarray(at, at + bytes);
    if (record.length !== bytes) throw refuse('its directory');
    const start = record.readUInt32LE(42);
    const last = entries.at(-1);
    if (last ? start <= last.start : start !== 0) throw refuse('its entries are not in order');
    if (last) last.end = start;
    const name = record.toString('utf8', 46, 46 + record.readUInt16LE(28));
    if (entries.some((entry) => entry.name === name)) throw refuse('a name twice');
    entries.push({ name, record, start, end: from });
    at += bytes;
  }
  if (entries.length !== count) throw refuse('its directory');
  return { entries, end, size };
}

/** A stored entry's own bytes, checked: header, data and the descriptor behind them. */
async function readStored(file: FileHandle, entry: Entry) {
  const { record, start, end } = entry;
  const length = record.readUInt32LE(20);
  if (record.readUInt16LE(10) !== 0 || record.readUInt32LE(24) !== length || length > MAX_PICTURE_BYTES)
    throw refuse(`${entry.name} is packed or too large`);
  const flags = record.readUInt16LE(8);
  if ((flags & 1) !== 0 || end - start > length + 4096) throw refuse(entry.name);
  const bytes = await readAt(file, start, end - start);
  if (bytes.readUInt32LE(0) !== LOCAL || bytes.readUInt16LE(6) !== flags) throw refuse(entry.name);
  const from = 30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
  const described = (flags & 8) !== 0;
  const behind = bytes.subarray(from + length);
  if (behind.length !== (described ? 16 : 0)) throw refuse(entry.name);
  if (described && behind.readUInt32LE(0) !== DESCRIPTOR) throw refuse(entry.name);
  const data = bytes.subarray(from, from + length);
  if (crc32(data) >>> 0 !== record.readUInt32LE(16)) throw refuse(`${entry.name} is damaged`);
  return { header: bytes.subarray(0, from), data, described };
}

/** The same entry around other data. */
function replaced(header: Buffer, described: boolean, data: Buffer): { bytes: Buffer; sums: Buffer } {
  const sums = Buffer.alloc(12);
  sums.writeUInt32LE(crc32(data) >>> 0, 0);
  sums.writeUInt32LE(data.length, 4);
  sums.writeUInt32LE(data.length, 8);
  const own = Buffer.from(header);
  if (!described) {
    sums.copy(own, 14);
    return { bytes: Buffer.concat([own, data]), sums };
  }
  const mark = Buffer.alloc(4);
  mark.writeUInt32LE(DESCRIPTOR, 0);
  return { bytes: Buffer.concat([own, data, mark, sums]), sums };
}

/** Whether both files have the same bytes there. */
async function same(
  a: FileHandle,
  atA: number,
  b: FileHandle,
  atB: number,
  length: number,
): Promise<boolean> {
  for (let done = 0; done < length; done += CHUNK) {
    const bytes = Math.min(CHUNK, length - done);
    const [one, two] = await Promise.all([readAt(a, atA + done, bytes), readAt(b, atB + done, bytes)]);
    if (!one.equals(two)) return false;
  }
  return true;
}

/**
 * Writes `from` to `to` (which must not exist) with `picture` – a PNG of `encodePng` – as `Metadata/plate_N.png` and
 * `Metadata/plate_N_small.png`, each as large as the one it replaces. Throws when it cannot be done safely.
 */
export async function copyWithPicture({
  from,
  to,
  plate,
  picture,
}: {
  from: string;
  to: string;
  plate: number;
  picture: Uint8Array;
}): Promise<void> {
  const drawn = decodeOwnPng(picture);
  if (!drawn || drawn.width !== drawn.height) throw new Error('The picture is none of the bridge');
  const source = await open(from, 'r');
  let target: FileHandle | null = null;
  try {
    const { entries, end } = await readDirectory(source);
    const changed = new Map<string, { bytes: Buffer; sums: Buffer }>();
    for (const name of [`Metadata/plate_${plate}.png`, `Metadata/plate_${plate}_small.png`]) {
      const entry = entries.find((one) => one.name === name);
      if (!entry) throw refuse(`no ${name}`);
      const { header, data, described } = await readStored(source, entry);
      const size = pngSize(data);
      const pixels = size && size.width === size.height ? shrink(drawn.rgba, drawn.width, size.width) : null;
      if (!size || !pixels) throw refuse(`the size of ${name}`);
      changed.set(name, replaced(header, described, encodePng(pixels, size.width, size.height)));
    }

    target = await open(to, 'wx+', 0o640);
    let at = 0;
    const write = async (bytes: Buffer) => {
      await (target as FileHandle).writeFile(bytes);
      at += bytes.length;
    };
    const directory: Buffer[] = [];
    for (const entry of entries) {
      const record = Buffer.from(entry.record);
      record.writeUInt32LE(at, 42);
      const other = changed.get(entry.name);
      if (other) {
        other.sums.copy(record, 16);
        await write(other.bytes);
      } else {
        for (let done = entry.start; done < entry.end; done += CHUNK)
          await write(await readAt(source, done, Math.min(CHUNK, entry.end - done)));
      }
      directory.push(record);
    }
    const last = Buffer.from(end);
    last.writeUInt32LE(at, 16);
    await write(Buffer.concat(directory));
    await write(last);

    // What the printer will read, from the disk: every other entry as it was.
    const copy = await readDirectory(target);
    if (copy.entries.length !== entries.length) throw new Error('The copy lost an entry');
    for (const [index, entry] of entries.entries()) {
      const there = copy.entries[index]!;
      if (there.name !== entry.name) throw new Error('The copy mixed up its entries');
      const other = changed.get(entry.name);
      if (other) {
        await readStored(target, there);
        continue;
      }
      const sameRecord =
        there.record.subarray(0, 42).equals(entry.record.subarray(0, 42)) &&
        there.record.subarray(46).equals(entry.record.subarray(46));
      if (
        !sameRecord ||
        there.end - there.start !== entry.end - entry.start ||
        !(await same(source, entry.start, target, there.start, entry.end - entry.start))
      )
        throw new Error(`The copy changed ${entry.name}`);
    }
  } finally {
    await target?.close();
    await source.close();
  }
}
