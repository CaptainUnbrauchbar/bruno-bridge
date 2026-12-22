// The jobs of the queue get their pictures: one after the other, never while a print is being started.

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createPictureService, type PictureService } from '../../src/services/pictures/service.ts';
import type { drawInProcess, PictureInput } from '../../src/services/pictures/process.ts';
import { createJobFileRetention } from '../../src/services/retention/service.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { queueSavedThreeMf } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { capturingLogger } from '../helpers.ts';
import { makeOrcaThreeMf } from '../upload-fixtures.ts';
import { Readable } from 'node:stream';

type Draw = {
  input: PictureInput;
  end(failure: string | null): void;
  fail(error: Error): void;
  aborted: boolean;
};

let dir: string;
let db: Database;
let queue: QueueService;
let files: JobFileStore;
let service: PictureService | null;
let draws: Draw[];
let log: ReturnType<typeof capturingLogger>;

/** Draws when the test says so. */
const draw: typeof drawInProcess = (input, { signal } = {}) =>
  new Promise((resolve, reject) => {
    const own: Draw = {
      input,
      aborted: false,
      end(failure) {
        if (failure === null) writeFileSync(input.to, 'drawn');
        resolve(failure);
      },
      fail: reject,
    };
    signal?.addEventListener('abort', () => {
      own.aborted = true;
      reject(signal.reason as Error);
    });
    draws.push(own);
  });

const start = (options: Partial<Parameters<typeof createPictureService>[0]> = {}) => {
  service = createPictureService({ queue, files, log: log.log, forPrinter: false, draw, ...options });
  service.start();
  return service;
};
const add = async () =>
  queueSavedThreeMf({
    queue,
    files,
    saved: await files.saveNodeUpload(Readable.from([makeOrcaThreeMf([1])]), 'part.gcode.3mf'),
  });
const drawing = (count: number) => vi.waitFor(() => expect(draws).toHaveLength(count));
const settled = () => new Promise((resolve) => setTimeout(resolve, 30));
const thumbnails = () => readdirSync(join(dir, 'thumbnails')).length;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bruno-picture-service-'));
  db = openDatabase(':memory:');
  migrate(db);
  log = capturingLogger();
  queue = createQueueService({ db, log: log.log });
  files = createJobFileStore(dir);
  draws = [];
  service = null;
});
afterEach(async () => {
  await service?.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the pictures of the jobs', () => {
  it('are drawn one after the other, for the jobs already there and for new ones', async () => {
    const first = await add();
    const second = await add();
    start();
    await drawing(1);
    const third = await add();
    await settled();
    expect(draws).toHaveLength(1);
    expect(queue.job(first.id)).toMatchObject({ picture: null, thumbnailPath: first.thumbnailPath });

    draws[0]!.end(null);
    await drawing(2);
    const drawnJob = queue.job(first.id);
    expect(drawnJob.picture).toBe('drawn');
    expect(readFileSync(files.resolvePath(drawnJob.thumbnailPath!), 'utf8')).toBe('drawn');
    // The one from the file is gone.
    expect(existsSync(files.resolvePath(first.thumbnailPath!))).toBe(false);

    draws[1]!.end(null);
    await drawing(3);
    draws[2]!.end(null);
    await vi.waitFor(() => expect(queue.job(third.id).picture).toBe('drawn'));
    expect(queue.job(second.id).picture).toBe('drawn');
    await settled();
    expect(draws).toHaveLength(3);
    expect(thumbnails()).toBe(3);
  });

  it('keep the one from the file when none can be drawn, and do not try again', async () => {
    const job = await add();
    start();
    await drawing(1);
    draws[0]!.end('too much memory');
    await vi.waitFor(() => expect(queue.job(job.id).picture).toBe('failed'));
    expect(queue.job(job.id).thumbnailPath).toBe(job.thumbnailPath);
    await service!.close();
    start();
    await settled();
    expect(draws).toHaveLength(1);
    expect(thumbnails()).toBe(1);
  });

  it('stay when the one from the file cannot be deleted: that one is swept later', async () => {
    const job = await add();
    const second = await add();
    const locked = {
      ...files,
      resolvePath: files.resolvePath.bind(files),
      readThumbnail: files.readThumbnail.bind(files),
      removeFile(path: string) {
        if (path === job.thumbnailPath) throw new Error('EBUSY');
        files.removeFile(path);
      },
    };
    start({ files: locked });
    await drawing(1);
    draws[0]!.end(null);
    await drawing(2);
    const { picture, thumbnailPath } = queue.job(job.id);
    expect(picture).toBe('drawn');
    expect(readFileSync(files.resolvePath(thumbnailPath!), 'utf8')).toBe('drawn');
    draws[1]!.end(null);
    await vi.waitFor(() => expect(queue.job(second.id).picture).toBe('drawn'));

    // The hourly look for files no job names takes it once it is a day old.
    const left = files.resolvePath(job.thumbnailPath!);
    expect(existsSync(left)).toBe(true);
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(left, old, old);
    const limits = { keep: 1000, maxBytes: Number.MAX_SAFE_INTEGER } as never;
    const retention = createJobFileRetention({ queue, db, files, limits, log: log.log });
    retention.start();
    await vi.waitFor(() => expect(existsSync(left)).toBe(false));
    retention.stop();
    expect(existsSync(files.resolvePath(thumbnailPath!))).toBe(true);
  });

  it('are tried again after the next start when the disk was at fault', async () => {
    const job = await add();
    start();
    await drawing(1);
    draws[0]!.fail(new Error('ENOSPC'));
    await settled();
    await add();
    await drawing(2);
    expect(draws[1]!.input.from).not.toBe(draws[0]!.input.from);
    expect(queue.job(job.id).picture).toBeNull();
    await service!.close();
    start();
    await drawing(3);
    expect(draws[2]!.input.from).toBe(draws[0]!.input.from);
  });

  it('wait while a print is being started: one under way is ended, and drawn once it prints', async () => {
    const job = await add();
    await add();
    start();
    await drawing(1);
    const starting = vi
      .spyOn(queue, 'openJobs')
      .mockImplementation(() => [{ ...queue.job(job.id), status: 'UPLOADING' }]);
    queue.setPowerOffAfter(job.id, false);
    queue.setPlateType('textured_plate');
    await vi.waitFor(() => expect(draws[0]!.aborted).toBe(true));
    await settled();
    expect(draws).toHaveLength(1);
    expect(queue.job(job.id).picture).toBeNull();

    starting.mockRestore();
    queue.setPlateType('hot_plate');
    await drawing(2);
    expect(draws[1]!.input.from).toBe(draws[0]!.input.from);
  });

  it('are shared by a job and its copy, and dropped with a job deleted meanwhile', async () => {
    const job = await add();
    db.run("UPDATE jobs SET status = 'COMPLETED', queue_position = NULL, on_hold = 0 WHERE id = ?", job.id);
    const copy = queue.requeue(job.id);
    start();
    await drawing(1);
    draws[0]!.end(null);
    await vi.waitFor(() => expect(queue.job(copy.id).picture).toBe('drawn'));
    expect(queue.job(job.id).thumbnailPath).toBe(queue.job(copy.id).thumbnailPath);
    expect(thumbnails()).toBe(1);

    const gone = await add();
    await drawing(2);
    queue.remove(gone.id);
    draws[1]!.end(null);
    await vi.waitFor(() => expect(thumbnails()).toBe(2));
    // The file's own picture is its deleter's (`removeJobFiles`); the drawn one is nobody's.
    expect(existsSync(files.resolvePath(gone.thumbnailPath!))).toBe(true);
  });

  it('go to the printer only where that is on, in a copy that is removed, else the file goes as it is', async () => {
    const job = await add();
    const own = files.resolvePath(job.filePath);
    const copy = vi.fn(({ to }: { to: string }) => Promise.resolve(writeFileSync(to, 'copy')));
    start({ forPrinter: true, copy: copy as never });
    // Not drawn yet.
    expect((await service!.printerFile(job)).path).toBe(own);
    await drawing(1);
    draws[0]!.end(null);
    await vi.waitFor(() => expect(queue.job(job.id).picture).toBe('drawn'));

    const sent = await service!.printerFile(queue.job(job.id));
    expect(sent.path).not.toBe(own);
    expect(readFileSync(sent.path, 'utf8')).toBe('copy');
    sent.done();
    expect(existsSync(sent.path)).toBe(false);

    copy.mockRejectedValueOnce(new Error('another shape'));
    expect((await service!.printerFile(queue.job(job.id))).path).toBe(own);
    expect(readdirSync(join(dir, 'printer-copies'))).toEqual([]);

    await service!.close();
    copy.mockClear();
    start({ copy: copy as never });
    expect((await service!.printerFile(queue.job(job.id))).path).toBe(own);
    expect(copy).not.toHaveBeenCalled();
  });
});
