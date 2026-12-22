// The stills of prints (AP-48): what is saved when, how long it stays, and that nothing of it reaches the print, the
// queue or the log more than once when the camera, the disk or the print records fail.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrintStills, STILLS, type PrintStillsDeps } from '../../src/services/stills/service.ts';
import type { PrinterStateName } from '../../src/shared/printer.ts';
import { createLogger } from '../../src/lib/log.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const START = Date.parse('2026-12-22T15:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

type Row = {
  id: number;
  job_id: number | null;
  started_at: string | null;
  finished_at: string | null;
  result: string | null;
  failure_reason: string | null;
};
let dir: string;
let clock: number;
let row: Row | null;
let printer: { state: PrinterStateName; print_error: number | null; hms: { code: string }[] };
let take: ReturnType<typeof vi.fn<(signal: AbortSignal) => Promise<Buffer>>>;
let lines: string[];

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'bruno-stills-')), 'stills');
  clock = START;
  row = null;
  printer = { state: 'printing', print_error: null, hms: [] };
  take = vi.fn(async () => JPEG);
  lines = [];
});
afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }));

const begin = (id = 57, jobId: number | null = 31): Row =>
  (row = {
    id,
    job_id: jobId,
    started_at: new Date(clock).toISOString(),
    finished_at: null,
    result: null,
    failure_reason: null,
  });

const service = (over: Partial<PrintStillsDeps> = {}) =>
  createPrintStills({
    dir,
    camera: { take: (signal) => take(signal) },
    history: { page: () => ({ records: row ? [row] : [], next_before: null }) as never },
    reading: () => ({ ...printer, job: { layer_current: 12, progress_percent: 40 } }) as never,
    everyMs: 30_000,
    maxBytes: 1024 ** 3,
    freeBytes: async () => 100 * 1024 ** 3,
    now: () => clock,
    log: createLogger({ level: 'debug', write: (line) => lines.push(line) }),
    ...over,
  });

/** Looks every 2 s for this many seconds, as the service's timer does. */
async function run(stills: ReturnType<typeof service>, seconds: number): Promise<void> {
  for (let s = 0; s < seconds; s += 2) {
    await stills.look();
    clock += 2000;
  }
}
const folders = () => (existsSync(dir) ? readdirSync(dir).sort() : []);
const pictures = (folder = folders()[0]) =>
  folder ? readdirSync(join(dir, folder)).filter((name) => name.endsWith('.jpg')) : [];
const events = (folder = folders()[0] ?? '') =>
  readFileSync(join(dir, folder, 'events.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
const warnings = () => lines.filter((line) => line.includes('"warn"'));

describe('what is saved of a print', () => {
  it('a picture every 30 s, in a folder named by the start, the record and the job', async () => {
    begin();
    await run(service(), 62);
    expect(folders()).toEqual(['2026-12-22T15-00-00Z_print-57_job-31']);
    expect(pictures()).toEqual([
      '2026-12-22T15-00-00Z.jpg',
      '2026-12-22T15-00-30Z.jpg',
      '2026-12-22T15-01-00Z.jpg',
    ]);
    expect(readFileSync(join(dir, folders()[0]!, pictures()[0]!))).toEqual(JPEG);
  });

  it('nothing without a print, before the printer shows it, or while it is out of reach', async () => {
    const stills = service();
    await run(stills, 40);
    begin().started_at = null;
    await run(stills, 40);
    begin();
    printer.state = 'unknown';
    await run(stills, 40);
    expect(take).not.toHaveBeenCalled();
  });

  it('one picture of a pause, not one every 30 s of whoever stands at the printer', async () => {
    begin(58, null);
    const stills = service();
    await run(stills, 10);
    printer = { state: 'paused', print_error: 0x03008003, hms: [{ code: '0C00-0300-0003-0008' }] };
    await run(stills, 300);
    expect(folders()).toEqual(['2026-12-22T15-00-00Z_print-58_screen']);
    expect(pictures()).toEqual(['2026-12-22T15-00-00Z.jpg', '2026-12-22T15-00-10Z.jpg']);
    printer = { state: 'printing', print_error: null, hms: [] };
    await run(stills, 2);
    expect(pictures()).toHaveLength(3);
  });

  it('a last picture at the end, and what the printer reported and how the print ended beside the pictures', async () => {
    begin();
    const stills = service();
    await run(stills, 6);
    printer = { state: 'failed', print_error: 0x03008003, hms: [] };
    Object.assign(row!, {
      finished_at: new Date(clock).toISOString(),
      result: 'failed',
      failure_reason: 'print_failed',
    });
    await run(stills, 60);
    expect(pictures()).toEqual(['2026-12-22T15-00-00Z.jpg', '2026-12-22T15-00-06Z.jpg']);
    expect(events()).toEqual([
      {
        at: '2026-12-22T15:00:00.000Z',
        state: 'printing',
        layer: 12,
        percent: 40,
        print_error: null,
        hms: [],
      },
      {
        at: '2026-12-22T15:00:06.000Z',
        state: 'failed',
        layer: 12,
        percent: 40,
        print_error: '0300-8003',
        hms: [],
        result: 'failed',
        failure_reason: 'print_failed',
      },
    ]);
  });

  it('goes on in the same folder after a restart of the bridge', async () => {
    begin();
    await run(service(), 4);
    clock += 60_000;
    await run(service(), 4);
    expect(folders()).toHaveLength(1);
    expect(pictures()).toHaveLength(2);
  });

  it('takes nothing when switched off, or without a camera', async () => {
    begin();
    await run(service({ camera: null }), 60);
    expect(folders()).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('only for the bridge’s own account', async () => {
    begin();
    await run(service(), 2);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, folders()[0]!, pictures()[0]!)).mode & 0o777).toBe(0o600);
  });
});

describe('what goes wrong stays here', () => {
  it('a camera that fails: logged once, tried again, never an exception', async () => {
    begin();
    take.mockRejectedValue(
      Object.assign(new Error('http://127.0.0.1:1984 refused'), { code: 'ECONNREFUSED' }),
    );
    const stills = service();
    await run(stills, 120);
    expect(take).toHaveBeenCalledTimes(4);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('ECONNREFUSED');
    expect(warnings()[0]).not.toContain('127.0.0.1');
    take.mockResolvedValue(JPEG);
    await run(stills, 30);
    expect(pictures()).toHaveLength(1);
  });

  it.each([
    ['no JPEG', Buffer.from('<html>')],
    ['an empty answer', Buffer.alloc(0)],
  ])('%s is not saved', async (_name, answer) => {
    begin();
    take.mockResolvedValue(answer);
    await run(service(), 2);
    expect(pictures()).toEqual([]);
    expect(warnings()).toHaveLength(1);
  });

  it('a camera that hangs holds up nothing: one request at a time, given up after its time limit', async () => {
    begin();
    let signal: AbortSignal | undefined;
    take.mockImplementation((given) => {
      signal = given;
      return new Promise((_, reject) => given.addEventListener('abort', () => reject(given.reason as Error)));
    });
    const stills = service({ timeoutMs: 20 });
    const first = stills.look();
    await vi.waitFor(() => expect(take).toHaveBeenCalled());
    await stills.look();
    expect(take).toHaveBeenCalledTimes(1);
    await first;
    expect(signal?.aborted).toBe(true);
  });

  it('leaves the disk to the database: below 5 GiB free nothing is written', async () => {
    begin();
    await run(service({ freeBytes: async () => STILLS.minFreeBytes - 1 }), 60);
    expect(take).not.toHaveBeenCalled();
    expect(warnings()).toHaveLength(1);
  });

  it('a folder that cannot be written and print records that cannot be read: logged, no exception', async () => {
    begin();
    writeFileSync(dir, 'a file where the folder should be');
    await run(service(), 60);
    expect(warnings()).toHaveLength(1);
    rmSync(dir);
    const broken = {
      page: () => {
        throw new Error('database is locked');
      },
    };
    await run(service({ history: broken }), 10);
    expect(warnings()).toHaveLength(2);
  });

  it('stopping cuts off a picture under way and takes no other', async () => {
    begin();
    take.mockImplementation(
      (given) => new Promise((_, reject) => given.addEventListener('abort', () => reject(new Error('cut')))),
    );
    const stills = service();
    const look = stills.look();
    await vi.waitFor(() => expect(take).toHaveBeenCalled());
    await stills.stop();
    await look;
    await stills.look();
    expect(take).toHaveBeenCalledTimes(1);
    expect(warnings()).toEqual([]);
  });
});

describe('how long they stay', () => {
  const put = (name: string, bytes = 1000) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, '2026-12-01T00-00-00Z.jpg'), Buffer.alloc(bytes));
  };
  const OLD = '2026-11-22T14-59-59Z_print-3_job-2';
  const KEPT = '2026-11-22T15-00-01Z_print-4_screen';

  it('30 days from the start of the print, also with the stills switched off', async () => {
    put(OLD);
    put(KEPT);
    await service({ camera: null }).sweep();
    expect(folders()).toEqual([KEPT]);
  });

  it('above the size limit the oldest prints go first, never the running one', async () => {
    for (const name of ['2026-12-10T00-00-00Z_print-5_job-3', '2026-12-11T00-00-00Z_print-6_job-4'])
      put(name, 600);
    put('2026-12-12T00-00-00Z_print-7_job-5', 600);
    begin();
    const stills = service({ maxBytes: 1300 });
    await stills.sweep();
    expect(folders()).toEqual(['2026-12-11T00-00-00Z_print-6_job-4', '2026-12-12T00-00-00Z_print-7_job-5']);
    // A print that would not fit alone: the others go, its first pictures stay, and no more are taken.
    take.mockResolvedValue(Buffer.concat([JPEG, Buffer.alloc(490)]));
    await run(stills, 300);
    expect(folders()).toEqual(['2026-12-22T15-00-00Z_print-57_job-31']);
    expect(pictures()).toHaveLength(2);
    expect(warnings()).toHaveLength(1);
  });

  it('removes only folders of its own form, and says how many', async () => {
    put(OLD);
    put('2026-11-01-mine');
    writeFileSync(join(dir, 'note.txt'), 'x');
    await service().sweep();
    expect(folders()).toEqual(['2026-11-01-mine', 'note.txt']);
    expect(lines.filter((line) => line.includes('Removed the stills')).length).toBe(1);
  });

  it('has nothing to do without a folder', async () => {
    await service().sweep();
    expect(folders()).toEqual([]);
    expect(lines).toEqual([]);
    expect(DAY * 30).toBe(STILLS.maxAgeMs);
  });
});
