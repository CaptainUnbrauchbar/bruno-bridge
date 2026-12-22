// The archive of a 3MF project, opened with the limits of docs/SLICING_3MF.md, section 4 – all of them checked on the
// directory, before anything is unpacked –, and a small writer for the clean copy. Reading is `yauzl`'s, which also
// refuses an entry that unpacks to more than its directory says.

import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { crc32, createDeflateRaw, type DeflateRaw } from 'node:zlib';
import { finished } from 'node:stream/promises';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { invalid, ProjectError, tooLarge } from './error.ts';

export const PROJECT_LIMITS = {
  entries: 2000,
  /** Everything in the archive together, unpacked. */
  unpackedBytes: 400 * 1024 * 1024,
  /** Each of the two configs. */
  configBytes: 4 * 1024 * 1024,
  /** A name; the longest of 61 real projects has 154 characters. */
  nameChars: 255,
  /** What else the directory says of an entry: its extra field and its comment. */
  extraBytes: 4096,
} as const;
export type ProjectLimits = { [K in keyof typeof PROJECT_LIMITS]: number };

export type Archive = {
  names(): string[];
  has(name: string): boolean;
  /** An entry by its name in any case, as the archive writes it; two that differ only in that are refused. */
  find(name: string): string | null;
  /** The name of an entry as the archive holds it, for keeping: the text given may be cut from a large one. */
  own(name: string): string;
  /** Unpacked, in bytes. */
  size(name: string): number;
  /** The entry's bytes as they are unpacked. A missing entry makes the project invalid. */
  read(name: string): AsyncIterable<Uint8Array>;
  /** A small entry as a text; one larger than the limit of the configs is refused. */
  text(name: string): Promise<string>;
  close(): void;
};

/** Whether what went wrong is the disk's and not the file's: then it is no fault of the project. */
const ofTheDisk = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z]+$/.test(code);
};
const asProjectError = (error: unknown): unknown =>
  error instanceof ProjectError || ofTheDisk(error) ? error : invalid('the archive cannot be read');

/** `signal`: ends every reading, for a cancel. */
export async function openArchive(
  path: string,
  limits: ProjectLimits = PROJECT_LIMITS,
  signal?: AbortSignal,
): Promise<Archive> {
  let zip: ZipFile;
  try {
    zip = await yauzl.openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: false });
  } catch (error) {
    throw asProjectError(error);
  }
  const entries = new Map<string, Entry>();
  try {
    if (zip.entryCount > limits.entries) throw tooLarge('too many files in the archive');
    let unpacked = 0;
    let count = 0;
    for await (const entry of zip.eachEntry()) {
      count += 1;
      if (count > limits.entries) throw tooLarge('too many files in the archive');
      if (entry.generalPurposeBitFlag & 1) throw invalid('the archive is encrypted');
      // Before anything is kept of it: the directory alone could hold hundreds of megabytes of names.
      if (entry.fileNameLength > limits.nameChars) throw invalid('a name in the archive is too long');
      if (entry.extraFieldLength + entry.fileCommentLength > limits.extraBytes)
        throw invalid('the directory of the archive says too much');
      const name = entry.fileName;
      // `yauzl` refuses `..`, a drive and a leading slash; a folder is an entry of its own and holds nothing.
      if (name.endsWith('/')) continue;
      if (entries.has(name)) throw invalid('a file stands twice in the archive');
      unpacked += entry.uncompressedSize;
      if (unpacked > limits.unpackedBytes) throw tooLarge('the archive unpacks to too much');
      entries.set(name, entry);
    }
  } catch (error) {
    zip.close();
    throw asProjectError(error);
  }

  const own = (name: string): string => {
    const entry = entries.get(name);
    if (!entry) throw invalid('a file the project names is not in it');
    return entry.fileName;
  };

  async function* read(name: string): AsyncIterable<Uint8Array> {
    const entry = entries.get(own(name));
    if (!entry) return;
    try {
      const stream = await zip.openReadStreamPromise(entry);
      try {
        for await (const chunk of stream) {
          signal?.throwIfAborted();
          yield chunk as Uint8Array;
        }
      } finally {
        stream.destroy();
      }
    } catch (error) {
      throw asProjectError(error);
    }
  }

  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    find(name) {
      const found = [...entries.keys()].filter((key) => key.toLowerCase() === name.toLowerCase());
      if (found.length > 1) throw invalid('a file stands twice in the archive');
      return found[0] ?? null;
    },
    own,
    size: (name) => entries.get(name)?.uncompressedSize ?? 0,
    read,
    async text(name) {
      if ((entries.get(name)?.uncompressedSize ?? 0) > limits.configBytes)
        throw tooLarge('a settings file of the project is too large');
      const chunks: Uint8Array[] = [];
      for await (const chunk of read(name)) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    },
    close: () => zip.close(),
  };
}

const LOCAL_HEADER_BYTES = 30;
/** 1980-01-01 00:00: the copy says nothing of when it was made. */
const DOS_DATE = 0x21;
/** Text is handed to the packer in pieces of about this many characters. */
const PIECE_CHARS = 256 * 1024;

/** Writes an archive entry by entry; nothing but the piece at hand is held. */
export async function createArchive(path: string, mode: number, maxBytes: number) {
  const file: FileHandle = await open(path, 'wx', mode);
  const directory: Buffer[] = [];
  let offset = 0;
  let count = 0;
  const append = async (data: Uint8Array) => {
    if (offset + data.length > maxBytes) throw tooLarge('the cleaned project is too large');
    await file.write(data, 0, data.length, offset);
    offset += data.length;
  };

  return {
    /** Adds a file whose text `write` puts piece by piece. */
    async add(name: string, write: (put: (text: string) => Promise<void> | void) => Promise<void>) {
      const start = offset;
      const nameBytes = Buffer.from(name, 'utf8');
      const local = Buffer.alloc(LOCAL_HEADER_BYTES);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(8, 8);
      local.writeUInt16LE(DOS_DATE, 12);
      local.writeUInt16LE(nameBytes.length, 26);
      await append(local);
      await append(nameBytes);
      const packed = offset;
      let checksum = 0;
      let size = 0;
      let held = '';
      const deflate: DeflateRaw = createDeflateRaw({ level: 3 });
      const drained = (async () => {
        for await (const chunk of deflate) await append(chunk as Buffer);
      })();
      // Looked at below; a failure while text is still put must not count as unhandled.
      drained.catch(() => deflate.destroy());
      const flush = async () => {
        const bytes = Buffer.from(held, 'utf8');
        held = '';
        checksum = crc32(bytes, checksum);
        size += bytes.length;
        if (deflate.destroyed) await drained;
        if (!deflate.write(bytes))
          await Promise.race([new Promise((resolve) => deflate.once('drain', resolve)), drained]);
      };
      try {
        await write((text) => {
          held += text;
          return held.length >= PIECE_CHARS ? flush() : undefined;
        });
        await flush();
        deflate.end();
        await finished(deflate, { readable: false });
      } catch (error) {
        deflate.destroy();
        await drained.catch(() => undefined);
        throw error;
      }
      await drained;
      const sizes = Buffer.alloc(12);
      sizes.writeUInt32LE(checksum >>> 0, 0);
      sizes.writeUInt32LE(offset - packed, 4);
      sizes.writeUInt32LE(size, 8);
      await file.write(sizes, 0, sizes.length, start + 14);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      local.copy(central, 6, 4, 14);
      sizes.copy(central, 16);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt32LE(start, 42);
      directory.push(central, nameBytes);
      count += 1;
    },
    /** Writes the directory and closes the file. */
    async end() {
      const start = offset;
      const all = Buffer.concat(directory);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(count, 8);
      end.writeUInt16LE(count, 10);
      end.writeUInt32LE(all.length, 12);
      end.writeUInt32LE(start, 16);
      await append(all);
      await append(end);
    },
    close: () => file.close(),
  };
}
