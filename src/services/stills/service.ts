// The stills of prints (AP-48, the owner's decision of 2026-12-22): while a print runs, a picture of the printer's
// camera every `everyMs`, so that real prints – good and failed ones – can be scored later. No Hono, no route: the
// pictures lie under DATA_DIR/stills/ on this server only, readable by the bridge's account, and nothing sends or
// serves them. docs/ARCHITECTURE.md, "Stills of prints".
//
// One folder per print, `<start>_print-<record>_<job-<job> | screen>/`, times in UTC:
// - `<time>.jpg`: every `everyMs` while the printer says `printing`, one when it pauses (not more: someone may be
//   standing at the open printer), and one when the print has ended.
// - `events.ndjson`: a line whenever the state, `print_error` or the HMS codes changed, and one at the end with the
//   record's `result` and `failure_reason`. Whether a person called the finished print bad comes later and is in the
//   print record alone (`outcome` in `GET /api/history`, by the record's id).
//
// It only looks: every 2 s at the newest print record and at the printer's state as the bridge knows it. It hooks into
// neither the queue nor the printer's connection, holds no database transaction, and whatever fails – the camera, the
// disk, the records – ends in one line of the log until it changes. Below `minFreeBytes` of free disk it writes nothing:
// the queue's database lies on the same disk.
//
// A print's folder goes 30 days after the print began, above `maxBytes` the oldest first, never the running print's;
// a print that fills the limit by itself gets no more pictures. This clean-up runs at the start and every hour, also
// with the stills switched off, and removes nothing but folders of the form above (no links, no other names).

import { appendFile, lstat, mkdir, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StillCamera } from '../../adapters/camera/still.ts';
import type { Logger } from '../../lib/log.ts';
import type { PrintRecord } from '../../shared/history.ts';
import { formatPrintErrorCode, type PrinterReading } from '../../shared/printer.ts';
import type { PrintHistory } from '../history/service.ts';

/** The folder under DATA_DIR. */
export const STILLS_FOLDER = 'stills';

export const STILLS = {
  /** How often the service looks at the print and the printer. */
  lookMs: 2_000,
  /** How often the clean-up runs. */
  sweepMs: 60 * 60 * 1000,
  /** How long a picture may take: go2rtc needs about a second when it has to open the camera first. */
  timeoutMs: 10_000,
  /** How long the stills of a print stay, from its beginning (the owner's decision). */
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  /** Free disk below which nothing is written. */
  minFreeBytes: 5 * 1024 ** 3,
} as const;

/** The name of a print's folder: its start, its record, and its job or `screen`. */
const FOLDER = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z_print-(\d+)_(?:job-\d+|screen)$/;

export type PrintStillsDeps = {
  /** The folder of the stills; made when the first picture is saved. */
  dir: string;
  /** `null`: no pictures (switched off, or no camera); only the clean-up runs. */
  camera: StillCamera | null;
  history: Pick<PrintHistory, 'page'>;
  /** The printer as it reads now. */
  reading: () => Pick<PrinterReading, 'state' | 'print_error' | 'hms' | 'job'>;
  everyMs: number;
  maxBytes: number;
  log: Logger;
  timeoutMs?: number;
  now?: () => number;
  /** Free bytes on the disk of the folder. */
  freeBytes?: () => Promise<number>;
};

export type PrintStills = {
  /** Looks now and from then on every 2 s. Never throws. */
  start(): void;
  /** One look: a picture if one is due, the clean-up if its hour has come. Never rejects. */
  look(): Promise<void>;
  /** The clean-up. */
  sweep(): Promise<void>;
  /** Ends a picture under way; nothing is taken or written after it. */
  stop(): Promise<void>;
};

/** The print whose stills are being saved. */
type Run = {
  recordId: number;
  folder: string;
  /** When a picture was last tried. */
  triedAt: number;
  /** The pause has its picture. */
  pauseTaken: boolean;
  /** The size limit is reached by this print alone: no more pictures. */
  full: boolean;
  /** The last line of `events.ndjson` without its time, layer and percentage. */
  noted: string;
};

/** A time in a file name: UTC to the second, without the colons Windows refuses. */
const fileTime = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replaceAll(':', '-')}Z`;

/** The error's code or name: a message may hold an address or a path. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const cause = error.cause as { code?: unknown } | undefined;
  const code = (error as { code?: unknown }).code ?? cause?.code;
  return typeof code === 'string' ? code : error.name;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const isJpeg = (data: Buffer) => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

export function createPrintStills({
  dir,
  camera,
  history,
  reading,
  everyMs,
  maxBytes,
  log,
  timeoutMs = STILLS.timeoutMs,
  now = Date.now,
  freeBytes = async () => {
    const disk = await statfs(dirname(dir));
    return disk.bavail * disk.bsize;
  },
}: PrintStillsDeps): PrintStills {
  const stopping = new AbortController();
  let timer: ReturnType<typeof setInterval> | null = null;
  let looking: Promise<void> | null = null;
  let run: Run | null = null;
  let sweptAt = -Infinity;
  /** Bytes in the folder, as of the last clean-up and what was saved since. */
  let used = 0;
  /** Why nothing is saved right now, logged once per reason. */
  let failing: string | null = null;

  const problem = (what: string, error?: unknown): void => {
    const reason = error === undefined ? what : `${what} (${reasonOf(error)})`;
    if (reason === failing || stopping.signal.aborted) return;
    failing = reason;
    log.warn('No stills of the print for now; the print and the queue go on', { reason });
  };

  const folderOf = async (record: PrintRecord, startedAt: string): Promise<string> => {
    // After a restart of the bridge the print goes on in its folder.
    const names = await readdir(dir).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const known = names.find((name) => FOLDER.exec(name)?.[5] === String(record.id));
    const source = record.job_id === null ? 'screen' : `job-${record.job_id}`;
    return known ?? `${fileTime(Date.parse(startedAt))}_print-${record.id}_${source}`;
  };

  async function sizeOf(folder: string): Promise<number> {
    let bytes = 0;
    for (const name of await readdir(folder)) bytes += (await lstat(join(folder, name))).size;
    return bytes;
  }

  /** Removes what is too old, then the oldest until `need` more bytes fit. */
  async function clean(need = 0): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) throw error;
      used = 0;
      return;
    }
    const prints: { name: string; startedAt: number; bytes: number }[] = [];
    for (const entry of entries) {
      const match = entry.isDirectory() ? FOLDER.exec(entry.name) : null;
      if (!match) continue;
      const startedAt = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
      prints.push({ name: entry.name, startedAt, bytes: await sizeOf(join(dir, entry.name)) });
    }
    prints.sort((a, b) => a.startedAt - b.startedAt);
    let bytes = prints.reduce((sum, print) => sum + print.bytes, 0);
    let removed = 0;
    let removedBytes = 0;
    for (const print of prints) {
      if (print.name === run?.folder) continue;
      if (now() - print.startedAt <= STILLS.maxAgeMs && bytes + need <= maxBytes) continue;
      try {
        await rm(join(dir, print.name), { recursive: true });
      } catch (error) {
        log.warn('The stills of a print could not be removed; tried again at the next clean-up', {
          folder: print.name,
          reason: reasonOf(error),
        });
        continue;
      }
      bytes -= print.bytes;
      removed += 1;
      removedBytes += print.bytes;
    }
    used = bytes;
    if (removed > 0)
      log.info('Removed the stills of old prints', { prints: removed, bytes: removedBytes, kept: bytes });
  }

  async function sweep(): Promise<void> {
    await clean();
    sweptAt = now();
  }

  /** Saves one picture; `false` when none was saved. */
  async function save(print: Run): Promise<boolean> {
    if (!camera || print.full) return false;
    print.triedAt = now();
    if ((await freeBytes()) < STILLS.minFreeBytes) {
      problem('less than 5 GiB of the disk are free');
      return false;
    }
    let picture: Buffer;
    try {
      picture = await camera.take(AbortSignal.any([stopping.signal, AbortSignal.timeout(timeoutMs)]));
    } catch (error) {
      problem('the camera gave no picture', error);
      return false;
    }
    if (stopping.signal.aborted) return false;
    if (!isJpeg(picture)) {
      problem('the camera gave something else than a picture');
      return false;
    }
    if (used + picture.length > maxBytes) await clean(picture.length);
    if (used + picture.length > maxBytes) {
      print.full = true;
      problem('this print alone reaches PRINT_STILLS_MAX_GIB');
      return false;
    }
    const target = join(dir, print.folder, `${fileTime(print.triedAt)}.jpg`);
    await mkdir(join(dir, print.folder), { recursive: true, mode: 0o700 });
    try {
      // Under another name until it is whole.
      await writeFile(`${target}.part`, picture, { mode: 0o600 });
      await rename(`${target}.part`, target);
    } catch (error) {
      await rm(`${target}.part`, { force: true }).catch(() => undefined);
      throw error;
    }
    used += picture.length;
    if (failing !== null) log.info('The stills of the print are saved again');
    failing = null;
    return true;
  }

  /** A line in the print's `events.ndjson` when something changed, or with how the print ended. */
  async function note(print: Run, ended?: Pick<PrintRecord, 'result' | 'failure_reason'>): Promise<void> {
    const { state, print_error: code, hms, job } = reading();
    const said = {
      state,
      print_error: code ? formatPrintErrorCode(code) : null,
      hms: (hms ?? []).map((entry) => entry.code),
    };
    const key = JSON.stringify(said);
    if (key === print.noted && !ended) return;
    const line = {
      at: new Date(now()).toISOString(),
      state,
      layer: job?.layer_current ?? null,
      percent: job?.progress_percent ?? null,
      print_error: said.print_error,
      hms: said.hms,
      ...(ended ? { result: ended.result, failure_reason: ended.failure_reason } : {}),
    };
    const text = `${JSON.stringify(line)}\n`;
    // Only beside pictures: a print without any (the camera is off) leaves no folder.
    try {
      await appendFile(join(dir, print.folder, 'events.ndjson'), text, { mode: 0o600 });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    print.noted = key;
    used += text.length;
  }

  async function follow(): Promise<void> {
    if (now() - sweptAt >= STILLS.sweepMs) await sweep();
    if (!camera) return;
    const { state } = reading();
    const working = state === 'printing' || state === 'paused';
    // Nothing to follow: the print records are not even read while the printer rests.
    if (!run && !working) return;
    const newest = history.page(1).records[0];
    const running = newest?.started_at && !newest.finished_at ? newest : null;
    if (run && run.recordId !== running?.id) {
      const print = run;
      run = null;
      if (state !== 'unknown') await save(print);
      const record = history.page(1, print.recordId + 1).records[0];
      if (record?.id === print.recordId) await note(print, record);
    }
    if (!running?.started_at || !working) return;
    run ??= {
      recordId: running.id,
      folder: await folderOf(running, running.started_at),
      triedAt: -Infinity,
      pauseTaken: false,
      full: false,
      noted: '',
    };
    if (state === 'printing') run.pauseTaken = false;
    const wanted = state === 'printing' || !run.pauseTaken;
    // A pause has its picture at once, unless the last try failed: then as often as the others.
    const due = now() - run.triedAt >= everyMs || (state === 'paused' && failing === null);
    if (wanted && due && (await save(run)) && state === 'paused') run.pauseTaken = true;
    await note(run);
  }

  const look = (): Promise<void> => {
    if (looking) return Promise.resolve();
    if (stopping.signal.aborted) return Promise.resolve();
    looking = follow()
      .catch((error: unknown) => problem('it failed', error))
      .finally(() => {
        looking = null;
      });
    return looking;
  };

  return {
    start() {
      if (timer) return;
      void look();
      timer = setInterval(() => void look(), camera ? STILLS.lookMs : STILLS.sweepMs);
      timer.unref();
    },
    look,
    sweep,
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      stopping.abort();
      await looking;
    },
  };
}
