// The run-out prompt of a release (to-do `release-runout-prompt`, owner 2026-12-19): a client that shows it sends
// `acknowledge_runout: false` and hears of a job expected to empty a spool – its grams and those of the jobs before it
// on the same slot – as a 409 with the forecast; with `true` the job is released. Never a blocker, never a state of
// its own, no part of `preflight_fingerprint`; a client before the prompt (no field) releases as before.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import type { SpoolRemainingInfo } from '../../src/services/preflight/mapping.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { JobSchema, ReleaseConflictSchema, type Job } from '../../src/shared/queue.ts';
import { OctoPrintUploadResponseSchema } from '../../src/shared/slicer.ts';
import { as, capturingLogger, TEST_TOKENS, testApp } from '../helpers.ts';
import { buildMultipart, makeOrcaThreeMf, readyP2sSource } from '../upload-fixtures.ts';

let dataDir: string;
let db: Database;
let queue: QueueService;
let printer: PrinterService;
let jobFiles: JobFileStore;
let app: ReturnType<typeof testApp>;
let logged: ReturnType<typeof capturingLogger>;
/** What the copy of the app's spools says is left in the slots. */
let left: SpoolRemainingInfo[];

const A1 = { kind: 'ams', unit: 0, slot: 0 } as const;
const inA1 = (grams: number): SpoolRemainingInfo[] => [{ target: A1, remaining_grams: grams }];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-release-runout-'));
  db = openDatabase(':memory:');
  migrate(db);
  jobFiles = createJobFileStore(dataDir);
  left = [];
  logged = capturingLogger();
  queue = createQueueService({ db, log: logged.log, now: () => '2026-12-19T10:00:00Z' });
  printer = createPrinterService({
    source: readyP2sSource(),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-19T10:05:00Z',
    spoolRemaining: () => left,
  });
  app = testApp({}, undefined, printer, { queue, jobFiles });
  queue.setPlateType('textured_plate');
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A white PLA job of 15 g as OrcaSlicer uploads it: mapped to A1, on hold with its pre-flight passed. */
async function slicerUpload(): Promise<Job> {
  const mp = buildMultipart([
    {
      kind: 'file',
      name: 'file',
      filename: 'clip.gcode.3mf',
      data: makeOrcaThreeMf([1], { material: 'PLA', color: '#FFFFFF', plateType: 'textured_plate' }),
    },
  ]);
  const res = await app.request('/api/files/local', {
    method: 'POST',
    headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': mp.contentType },
    body: new Uint8Array(mp.body),
  });
  expect(res.status).toBe(201);
  return OctoPrintUploadResponseSchema.parse(await res.json()).job;
}

/** A release as the panel sends it: the value it was shown and, unless left out, `acknowledge_runout`. */
const release = (job: Job, acknowledge?: boolean, language = 'en') =>
  app.request(`/api/jobs/${job.id}/release`, {
    method: 'POST',
    headers: as('panel', { 'Accept-Language': language, 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      preflight_fingerprint: job.preflight_fingerprint,
      ...(acknowledge === undefined ? {} : { acknowledge_runout: acknowledge }),
    }),
  });

const runoutLines = () =>
  logged.lines.filter((line) => line.msg === 'Released a job expected to empty a spool');

describe('the run-out prompt of a release', () => {
  it('refuses a job that would empty the spool with the jobs before it, until the person confirms', async () => {
    left = inA1(20);
    const first = await slicerUpload();
    const second = await slicerUpload();
    // Each alone fits (15 g of 20 g), without the reserve of 20 g: a low_filament warning that says tight.
    expect(second.preflight_result?.warnings).toEqual([
      expect.objectContaining({
        code: 'low_filament',
        required_grams: 15,
        remaining_grams: 20,
        tight: true,
        message: expect.stringContaining('tight'),
      }),
    ]);

    // The first: nothing ahead, but tight – the prompt says so in its own words, and names no run-out.
    const tight = await release(first, false, 'de');
    expect(tight.status).toBe(409);
    const tightBody = ReleaseConflictSchema.parse(await tight.json());
    expect(tightBody.error.details).toEqual([
      { path: 'queue.runout_unacknowledged', message: expect.stringContaining('knapp') },
    ]);
    expect(tightBody.error.message).not.toContain('geht wahrscheinlich eine Spule aus');
    expect(tightBody.runout).toEqual([
      { target: A1, remaining_grams: 20, needed_grams: 15, ahead_grams: 0, estimated: false, tight: true },
    ]);
    expect((await release(first, true)).status).toBe(200);
    logged.lines.length = 0;

    // The second: 15 g + 15 g of the first, released ahead of it, > 20 g.
    const refused = await release(second, false, 'de');
    expect(refused.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await refused.json());
    expect(body.error.code).toBe('conflict');
    expect(body.error.details).toEqual([
      {
        path: 'queue.runout_unacknowledged',
        message: expect.stringContaining('geht wahrscheinlich eine Spule aus'),
      },
    ]);
    expect(body.runout).toEqual([
      { target: A1, remaining_grams: 20, needed_grams: 15, ahead_grams: 15, estimated: false },
    ]);
    expect(body.job).toBeUndefined();
    // Nothing released; the state and the value of the job are as they were.
    expect(queue.job(second.id)).toMatchObject({ status: 'QUEUED', onHold: true, preflight: 'passed' });
    const after = JobSchema.parse(
      await (await app.request(`/api/jobs/${second.id}`, { headers: as('panel') })).json(),
    );
    expect(after.preflight_fingerprint).toBe(second.preflight_fingerprint);
    expect(runoutLines()).toEqual([]);

    // Confirmed: released as any other job, and logged without names.
    const confirmed = await release(second, true);
    expect(confirmed.status).toBe(200);
    expect(JobSchema.parse(await confirmed.json())).toMatchObject({ status: 'QUEUED', on_hold: false });
    expect(runoutLines()).toEqual([
      expect.objectContaining({
        level: 'info',
        job: second.id,
        slot: 'ams:0:0',
        needed_grams: 15,
        ahead_grams: 15,
        remaining_grams: 20,
        estimated: false,
        tight: false,
        acknowledged: true,
      }),
    ]);
  });

  it('does not count a job on hold ahead of it, only a released one', async () => {
    // Each alone fits with more than the reserve (15 g + 20 g of 36 g); two of them do not.
    left = inA1(36);
    const first = await slicerUpload();
    const second = await slicerUpload();
    // The first waits on hold: it is not confirmed to take filament before the second.
    expect((await release(second, false)).status).toBe(200);
    queue.hold(second.id);
    // Released, it counts.
    expect((await release(first, false)).status).toBe(200);
    const shown = JobSchema.parse(
      await (await app.request(`/api/jobs/${second.id}`, { headers: as('panel') })).json(),
    );
    const refused = await release(shown, false);
    expect(refused.status).toBe(409);
    expect(ReleaseConflictSchema.parse(await refused.json()).runout?.[0]).toMatchObject({ ahead_grams: 15 });
  });

  it('releases as before for a client before the prompt, and logs the forecast', async () => {
    left = inA1(36);
    const first = await slicerUpload();
    const second = await slicerUpload();
    expect((await release(first)).status).toBe(200);
    expect((await release(second)).status).toBe(200);
    expect(runoutLines()).toEqual([
      expect.objectContaining({ job: second.id, tight: true, acknowledged: null }),
    ]);
    // Without any body it is refused for the missing value (to-do `release-seen-required`), never for the prompt.
    const third = await slicerUpload();
    const res = await app.request(`/api/jobs/${third.id}/release`, { method: 'POST', headers: as('admin') });
    expect(res.status).toBe(400);
    const body = ReleaseConflictSchema.parse(await res.json());
    expect(body.runout).toBeUndefined();
    expect(body.error.details?.map((d) => d.path)).toEqual(['preflight_fingerprint']);
  });

  it("asks nothing when the spool's weight is unknown or enough is left", async () => {
    // No copy; the Bambu spool's own estimate: 80 % of no known spool weight in this fixture → unknown.
    const first = await slicerUpload();
    const second = await slicerUpload();
    expect((await release(first, false)).status).toBe(200);
    expect((await release(second, false)).status).toBe(200);

    left = inA1(500);
    const third = await slicerUpload();
    expect((await release(third, false)).status).toBe(200);
  });

  it('never replaces a refusal before it: a blocked job is refused for its blockers, not for the prompt', async () => {
    left = inA1(1);
    const job = await slicerUpload();
    queue.setPlateType('supertack_plate');
    const refused = await release(job, false);
    expect(refused.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await refused.json());
    expect(body.runout).toBeUndefined();
    expect(body.error.details?.map((d) => d.path)).toContain('preflight.plate_type_mismatch');
  });

  it('refuses a misspelt or wrongly typed field', async () => {
    const job = await slicerUpload();
    const res = await app.request(`/api/jobs/${job.id}/release`, {
      method: 'POST',
      headers: as('panel', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ acknowledge_runout: 'yes' }),
    });
    expect(res.status).toBe(400);
  });
});
