// The kind of nozzle a job's file is sliced for – a standard or a high-flow one – from the upload to the release
// (to-do `slicing-nozzle-profiles`, owner 2026-12-20: a file for another nozzle is never started). The start itself
// is in `runner.test.ts` ("a nozzle that is not the one the file is sliced for").

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import type { PrinterStateSource } from '../../src/services/printer/source.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { backfillNozzleFlow, releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import type { NozzleFlow } from '../../src/shared/printer.ts';
import { JobSchema, ReleaseConflictSchema, type Job } from '../../src/shared/queue.ts';
import { OctoPrintUploadResponseSchema } from '../../src/shared/slicer.ts';
import { parseThreeMf } from '../../src/services/threemf/index.ts';
import { as, capturingLogger, TEST_TOKENS, testApp } from '../helpers.ts';
import { buildMultipart, makeOrcaThreeMf, readyP2sSource } from '../upload-fixtures.ts';

type VolumeType = 'Standard' | 'High Flow' | 'Hybrid' | null;

let dataDir: string;
let db: Database;
let queue: QueueService;
let printer: PrinterService;
let jobFiles: JobFileStore;
let app: ReturnType<typeof testApp>;
let logged: ReturnType<typeof capturingLogger>;
/** The nozzle in the printer: the 0.4 mm standard one unless a test changes it. */
let nozzle: { nozzle_diameter: number | null; nozzle_type: string | null; nozzle_flow: NozzleFlow | null };

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-nozzle-flow-'));
  db = openDatabase(':memory:');
  migrate(db);
  jobFiles = createJobFileStore(dataDir);
  logged = capturingLogger();
  queue = createQueueService({ db, log: logged.log, now: () => '2026-12-20T10:00:00Z' });
  nozzle = { nozzle_diameter: 0.4, nozzle_type: 'HS01', nozzle_flow: 'standard' };
  const ready = readyP2sSource();
  const source: PrinterStateSource = { kind: 'printer', current: () => ({ ...ready.current(), ...nozzle }) };
  printer = createPrinterService({
    source,
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-20T10:05:00Z',
  });
  app = testApp({}, undefined, printer, { queue, jobFiles });
  queue.setPlateType('textured_plate');
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const threeMf = (nozzleVolumeType: VolumeType) =>
  makeOrcaThreeMf([1], { material: 'PLA', color: '#FFFFFF', plateType: 'textured_plate', nozzleVolumeType });

/** A white PLA job as OrcaSlicer uploads it, sliced for a kind of nozzle. */
async function upload(nozzleVolumeType: VolumeType): Promise<Job> {
  const mp = buildMultipart([
    { kind: 'file', name: 'file', filename: 'clip.gcode.3mf', data: threeMf(nozzleVolumeType) },
  ]);
  const res = await app.request('/api/files/local', {
    method: 'POST',
    headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': mp.contentType },
    body: new Uint8Array(mp.body),
  });
  expect(res.status).toBe(201);
  return OctoPrintUploadResponseSchema.parse(await res.json()).job;
}

const blockersOf = (job: Job) => job.preflight_result?.blockers.map((blocker) => blocker.code);
const shown = async (id: number) =>
  JobSchema.parse(await (await app.request(`/api/jobs/${id}`, { headers: as('admin') })).json());
const release = (job: Job, role: 'admin' | 'panel' = 'panel') =>
  app.request(`/api/jobs/${job.id}/release`, {
    method: 'POST',
    headers: as(role, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ preflight_fingerprint: job.preflight_fingerprint }),
  });

describe('the kind of nozzle of an uploaded file', () => {
  it('is kept with the job and shown: standard, high flow, or none', async () => {
    expect(await upload('Standard')).toMatchObject({ nozzle_diameter: 0.4, nozzle_flow: 'standard' });
    expect(await upload('High Flow')).toMatchObject({ nozzle_diameter: 0.4, nozzle_flow: 'high_flow' });
    // A kind the bridge does not print with, and a file that says nothing: no kind.
    expect((await upload('Hybrid')).nozzle_flow).toBeNull();
    expect((await upload(null)).nozzle_flow).toBeNull();
  });

  it('passes the pre-flight on the nozzle it is for, and only there', async () => {
    const standard = await upload('Standard');
    const highFlow = await upload('High Flow');
    expect(standard.preflight).toBe('passed');
    expect(highFlow.preflight).toBe('blocked');
    expect(blockersOf(highFlow)).toEqual(['nozzle_flow_mismatch']);

    // The high-flow nozzle goes in: now it is the other way round.
    nozzle = { nozzle_diameter: 0.4, nozzle_type: 'HH01', nozzle_flow: 'high_flow' };
    const check = releasePreflightCheck(printer);
    expect(queue.checkPreflight(standard.id, check).preflightResult?.blockers.map((b) => b.code)).toEqual([
      'nozzle_flow_mismatch',
    ]);
    expect(queue.checkPreflight(highFlow.id, check).preflight).toBe('passed');
  });

  it.each([
    ['a file that does not say its kind', null, 'nozzle_flow_unknown_in_file'],
    ['a file for a kind the bridge does not print with', 'Hybrid', 'nozzle_flow_unknown_in_file'],
  ] as const)('blocks %s, whatever nozzle is in the printer', async (_name, volumeType, code) => {
    const job = await upload(volumeType);
    expect(blockersOf(job)).toEqual([code]);

    nozzle = { nozzle_diameter: 0.4, nozzle_type: 'HH01', nozzle_flow: 'high_flow' };
    expect(
      queue
        .checkPreflight(job.id, releasePreflightCheck(printer))
        .preflightResult?.blockers.map((b) => b.code),
    ).toEqual([code]);
  });

  it('blocks every job while the printer does not say the kind of its nozzle', async () => {
    nozzle = { nozzle_diameter: 0.4, nozzle_type: 'HU01', nozzle_flow: null };

    expect(blockersOf(await upload('Standard'))).toEqual(['nozzle_flow_unknown_on_printer']);
    expect(blockersOf(await upload('High Flow'))).toEqual(['nozzle_flow_unknown_on_printer']);
  });
});

describe('a release', () => {
  it.each(['panel', 'admin'] as const)(
    'of a job for the other kind of nozzle is refused, at the %s as anywhere',
    async (role) => {
      const job = await upload('High Flow');

      const refused = await release(job, role);

      expect(refused.status).toBe(409);
      const body = ReleaseConflictSchema.parse(await refused.json());
      expect(body.error.details?.map((detail) => detail.path)).toEqual(['preflight.nozzle_flow_mismatch']);
      expect(body.error.details?.[0]?.message).toContain('sliced for a high-flow nozzle');
      expect(await shown(job.id)).toMatchObject({ status: 'QUEUED', on_hold: true, preflight: 'blocked' });
      expect(queue.decision().action).not.toBe('start');
    },
  );

  it('of a job that passed is refused when the nozzle was changed since it was shown', async () => {
    const job = await upload('Standard');
    expect(job.preflight).toBe('passed');

    // Between the look and the tap the nozzle was changed, for another diameter or for the other kind.
    for (const changed of [
      { nozzle_diameter: 0.6, nozzle_type: 'HS01', nozzle_flow: 'standard' },
      { nozzle_diameter: 0.4, nozzle_type: 'HH01', nozzle_flow: 'high_flow' },
    ] as const) {
      nozzle = changed;
      const refused = await release(job);
      expect(refused.status).toBe(409);
      expect(await shown(job.id)).toMatchObject({ on_hold: true });
    }
    expect(queue.decision().action).not.toBe('start');
  });

  it('of a job on the nozzle it is for goes through', async () => {
    nozzle = { nozzle_diameter: 0.4, nozzle_type: 'HH01', nozzle_flow: 'high_flow' };
    const job = await upload('High Flow');

    expect((await release(job)).status).toBe(200);
    expect(await shown(job.id)).toMatchObject({ on_hold: false, preflight: 'passed' });
  });
});

describe('the jobs from before the kind of nozzle was kept', () => {
  /** A job as a bridge from before the column left it: its file is there, its row says no kind. */
  function oldJob(name: string, nozzleVolumeType: VolumeType, file = true) {
    const filePath = `files/${name}.gcode.3mf`;
    if (file) writeFileSync(jobFiles.resolvePath(filePath), threeMf(nozzleVolumeType));
    return queue.add({
      filename: `${name}.gcode.3mf`,
      filePath,
      plate: 1,
      metadata: {
        nozzleDiameter: 0.4,
        nozzleFlow: null,
        printerModel: 'Bambu Lab P2S',
        plateType: 'textured_plate',
      },
    });
  }
  const backfill = (parse = parseThreeMf) =>
    backfillNozzleFlow({ queue, files: jobFiles, log: logged.log, parse });

  beforeEach(() => {
    // The folder the file store keeps job files in.
    mkdirSync(join(dataDir, 'files'), { recursive: true });
  });

  it('get it from their files at the start of the bridge, so that they do not wait blocked for nothing', async () => {
    const standard = oldJob('standard', 'Standard');
    const highFlow = oldJob('high-flow', 'High Flow');

    expect(await backfill()).toBe(2);

    expect(queue.job(standard.id).nozzleFlow).toBe('standard');
    expect(queue.job(highFlow.id).nozzleFlow).toBe('high_flow');
    expect(logged.lines.map((line) => line.msg)).toContain(
      'Read the kind of nozzle of the jobs from before it was kept',
    );
    // And the next pre-flight reads it.
    const check = releasePreflightCheck(printer);
    expect(
      queue.checkPreflight(standard.id, check).preflightResult?.blockers.map((b) => b.code),
    ).not.toContain('nozzle_flow_unknown_in_file');
    expect(queue.checkPreflight(highFlow.id, check).preflightResult?.blockers.map((b) => b.code)).toContain(
      'nozzle_flow_mismatch',
    );
  });

  it('stay without one, and blocked, when the file says none, is gone or cannot be read', async () => {
    const silent = oldJob('silent', null);
    const hybrid = oldJob('hybrid', 'Hybrid');
    const gone = oldJob('gone', 'Standard', false);
    const broken = oldJob('broken', 'Standard');
    writeFileSync(jobFiles.resolvePath('files/broken.gcode.3mf'), 'no archive');

    expect(await backfill()).toBe(0);

    for (const job of [silent, hybrid, gone, broken]) {
      expect(queue.job(job.id).nozzleFlow).toBeNull();
      expect(
        queue
          .checkPreflight(job.id, releasePreflightCheck(printer))
          .preflightResult?.blockers.map((b) => b.code),
      ).toContain('nozzle_flow_unknown_in_file');
    }
    // A file that cannot be read is said, with the job and never its path.
    const warnings = logged.lines.filter((line) => line.level === 'warn');
    expect(warnings.map((line) => line.job).sort()).toEqual([gone.id, broken.id].sort());
  });

  it('never read a file again for a job that has its kind, nor for one that has ended', async () => {
    const known = await upload('High Flow');
    const ended = oldJob('ended', 'Standard');
    queue.setPreflight(ended.id, 'passed', {
      ams_mapping: [0],
      ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
      use_ams: true,
    });
    queue.release(ended.id);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.cancel(ended.id);
    expect(queue.job(ended.id).status).toBe('CANCELLED');
    let parsed = 0;

    const filled = await backfill((path) => {
      parsed += 1;
      return parseThreeMf(path);
    });

    expect(filled).toBe(0);
    expect(parsed).toBe(0);
    expect(queue.job(known.id).nozzleFlow).toBe('high_flow');
    expect(queue.job(ended.id).nozzleFlow).toBeNull();
  });

  it('get it from their file when one is requeued, so that the new job is not blocked for nothing', async () => {
    const ended = oldJob('again', 'High Flow');
    queue.setPreflight(ended.id, 'passed', {
      ams_mapping: [0],
      ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
      use_ams: true,
    });
    queue.release(ended.id);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.cancel(ended.id);
    expect(queue.job(ended.id)).toMatchObject({ status: 'CANCELLED', nozzleFlow: null });

    const res = await app.request(`/api/jobs/${ended.id}/requeue`, { method: 'POST', headers: as('admin') });

    expect(res.status).toBe(201);
    const requeued = JobSchema.parse(await res.json());
    expect(requeued.nozzle_flow).toBe('high_flow');
    expect(queue.job(requeued.id).nozzleFlow).toBe('high_flow');
    // The ended job stays as it was.
    expect(queue.job(ended.id).nozzleFlow).toBeNull();
  });

  it('never write over a kind that is there', () => {
    const job = oldJob('one', 'Standard');

    expect(queue.fillNozzleFlow(job.id, 'high_flow')).toBe(true);
    expect(queue.fillNozzleFlow(job.id, 'standard')).toBe(false);
    expect(queue.job(job.id).nozzleFlow).toBe('high_flow');
  });
});
