// Gives every job in the queue the picture of what it prints, drawn from its G-code (`process.ts`), in place of the one
// in its file, which the slicer draws without the cut-outs. After the upload or the slicing has been taken in, one at a
// time, and never while a print is being started: a drawing under way is ended then and done again later. Until it is
// there, and when there is none to be had, the picture from the file stays. The jobs from before this existed get theirs
// after the start of the bridge in the same way.
//
// Behind a setting of its own (`PRINTER_PICTURE`), the printer gets it as well: in a copy of the file made for the
// upload alone (`printer-copy.ts`).

import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { Logger } from '../../lib/log.ts';
import type { JobFileStore } from '../queue/files.ts';
import type { QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';
import { copyWithPicture } from './printer-copy.ts';
import { drawInProcess } from './process.ts';

/** Where the copies for the printer lie while they are sent, relative to the data folder. */
const COPIES_FOLDER = 'printer-copies';

/** The file to send for a job; `done` when it was sent, or not. */
export type PrinterFile = { path: string; done(): void };

export type PictureService = {
  start(): void;
  /** The file for the printer: with the drawn picture where it is on and can be done, else the job's own. Never throws. */
  printerFile(job: JobRecord): Promise<PrinterFile>;
  /** Ends what is under way and resolves once it has ended. */
  close(): Promise<void>;
};

const STARTING = Symbol('a print is being started');
const CLOSING = Symbol('the bridge stops');

export function createPictureService({
  queue,
  files,
  log,
  forPrinter,
  draw = drawInProcess,
  copy = copyWithPicture,
}: {
  queue: Pick<QueueService, 'openJobs' | 'jobs' | 'subscribe' | 'setPicture'>;
  files: Pick<JobFileStore, 'resolvePath' | 'readThumbnail' | 'removeFile'>;
  log: Logger;
  /** Whether the printer gets the drawn picture too. */
  forPrinter: boolean;
  draw?: typeof drawInProcess;
  copy?: typeof copyWithPicture;
}): PictureService {
  let closed = false;
  let looking = false;
  let current: { stop: AbortController; done: Promise<void> } | null = null;
  /** The files that failed for no fault of theirs: tried again after the next start of the bridge. */
  const later = new Set<string>();
  const keyOf = (job: JobRecord) => `${job.filePath}#${job.plate}`;

  async function drawFor(job: JobRecord, signal: AbortSignal) {
    const path = `thumbnails/${randomUUID()}.png`;
    const started = performance.now();
    try {
      const to = files.resolvePath(path);
      mkdirSync(files.resolvePath('thumbnails'), { recursive: true });
      const failure = await draw({ from: files.resolvePath(job.filePath), plate: job.plate, to }, { signal });
      if (closed) throw CLOSING;
      const replaced = queue.jobs().filter((other) => keyOf(other) === keyOf(job));
      const changed = queue.setPicture(job.filePath, job.plate, failure === null ? path : null);
      if (failure !== null || changed === 0) files.removeFile(path);
      if (failure !== null) {
        log.warn('No picture could be drawn for a job; the one from its file stays', {
          job: job.id,
          why: failure,
        });
        return;
      }
      if (changed === 0) return; // Deleted meanwhile.
      // From here on the jobs name the new one: whatever happens to the old one, it stays.
      try {
        const named = new Set(queue.jobs().map((other) => other.thumbnailPath));
        for (const old of new Set(replaced.map((other) => other.thumbnailPath)))
          if (old !== null && !named.has(old)) files.removeFile(old);
      } catch (err) {
        // The look for files no job names takes it (`src/services/retention/`), also after a restart.
        log.warn('The picture a drawn one replaced could not be deleted; it is swept later', {
          job: job.id,
          err,
        });
      }
      log.info('Drew the picture of a job from its G-code', {
        job: job.id,
        ms: Math.round(performance.now() - started),
      });
    } catch (error) {
      try {
        files.removeFile(path);
      } catch {
        // The hourly look for files no job names takes it.
      }
      if (error === STARTING || error === CLOSING) return;
      later.add(keyOf(job));
      log.warn('Drawing the picture of a job failed; it is tried again after the next start', {
        job: job.id,
        err: error,
      });
    }
  }

  function look() {
    looking = false;
    if (closed) return;
    const open = queue.openJobs();
    if (open.some((job) => job.status === 'UPLOADING' || job.status === 'STARTING')) {
      current?.stop.abort(STARTING);
      return;
    }
    if (current) return;
    const next = open.find((job) => job.picture === null && !later.has(keyOf(job)));
    if (!next) return;
    const stop = new AbortController();
    const done = drawFor(next, stop.signal).then(() => {
      current = null;
      lookSoon();
    });
    current = { stop, done };
  }

  /** After the change that told of it, once for many. */
  function lookSoon() {
    if (looking || closed) return;
    looking = true;
    setImmediate(() => {
      try {
        look();
      } catch (err) {
        log.error('Looking for a job without a picture failed', { err });
      }
    });
  }

  let unsubscribe = () => {};

  return {
    start() {
      // What a power cut left behind.
      rmSync(files.resolvePath(COPIES_FOLDER), { recursive: true, force: true });
      unsubscribe = queue.subscribe(lookSoon);
      lookSoon();
    },

    async printerFile(job) {
      const own = { path: files.resolvePath(job.filePath), done: () => {} };
      if (!forPrinter || job.picture !== 'drawn' || job.thumbnailPath === null) return own;
      const path = files.resolvePath(`${COPIES_FOLDER}/${randomUUID()}.gcode.3mf`);
      const done = () => {
        try {
          rmSync(path, { force: true });
        } catch {
          // Gone with the next start of the bridge.
        }
      };
      try {
        const picture = files.readThumbnail(job.thumbnailPath);
        if (!picture) return own;
        mkdirSync(files.resolvePath(COPIES_FOLDER), { recursive: true });
        await copy({ from: own.path, to: path, plate: job.plate, picture });
        return { path, done };
      } catch (err) {
        log.warn('The picture for the printer could not be put into the file; it is sent as it is', {
          job: job.id,
          err,
        });
        done();
        return own;
      }
    },

    async close() {
      closed = true;
      unsubscribe();
      current?.stop.abort(CLOSING);
      await current?.done;
    },
  };
}
