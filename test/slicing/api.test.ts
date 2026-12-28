// The slicing API as the app's slicing view uses it: profiles, a slicing from its start to its job, the preview.

import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeApp, type FakeAppControls } from '../../src/adapters/app/fake.ts';
import { createMockSlicer } from '../../src/adapters/slicer/mock.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { decodePreview } from '../../src/services/slicing/preview.ts';
import { createSlicingService, type SlicingService } from '../../src/services/slicing/service.ts';
import { JobSchema } from '../../src/shared/queue.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import {
  SlicingListSchema,
  SlicingPreviewHeaderSchema,
  SlicingProfileListSchema,
  SlicingSchema,
  type Slicing,
  type SlicingNozzleState,
} from '../../src/shared/slicing.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { as, testApp } from '../helpers.ts';
import { readyP2sSource } from '../upload-fixtures.ts';
import {
  copyHere,
  slicingDirs,
  slot,
  writeFilamentIds,
  writeSystemPresets,
  writePreset,
  writeServerPresets,
  type SlicingDirs,
} from './fixtures.ts';

const BODY = {
  request_id: 12,
  file_id: 1,
  profile_id: 'server:0.20mm Standard @BBL P2S (server)',
  target: { kind: 'ams', unit: 0, slot: 0 },
};

let dirs: SlicingDirs;
let db: Database;
let queue: QueueService;
let fake: FakeAppControls;
let slicing: SlicingService;
let app: ReturnType<typeof testApp>;
/** The nozzle in the printer, as the service is told it. */
let nozzle: SlicingNozzleState;

beforeEach(() => {
  dirs = slicingDirs();
  writeServerPresets(dirs.slicer.baseDir);
  writeFilamentIds(dirs.slicer.filamentIdsFile);
  writeSystemPresets(dirs.slicer.systemPresetsFile);
  nozzle = { diameter_mm: 0.4, flow: 'standard', known: true };
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log: silentLogger });
  queue.setPlateType('textured_plate');
  const jobFiles = createJobFileStore(dirs.dataDir);
  const printer = createPrinterService({
    source: readyP2sSource(),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-20T10:05:00Z',
  });
  const fakeApp = createFakeApp();
  fake = fakeApp.controls;
  slicing = createSlicingService({
    copyProject: copyHere,
    db,
    log: silentLogger,
    slicer: dirs.slicer,
    runner: createMockSlicer({ ...dirs.slicer, delayMs: 0 }),
    models: fakeApp.models,
    queue,
    files: jobFiles,
    dataDir: dirs.dataDir,
    check: releasePreflightCheck(printer),
    slots: () => ({
      slots: [slot()],
      fresh: true,
      stale_since: null,
      stale_reason: null,
      spools_stale: false,
      spools_synced_at: null,
    }),
    spool: () => null,
    nozzle: () => nozzle,
  });
  app = testApp({}, undefined, printer, { queue, jobFiles, slicing });
});

afterEach(async () => {
  await slicing.close();
  db.close();
  dirs.remove();
});

const get = (path: string, headers: Record<string, string> = {}) =>
  app.request(path, { headers: as('admin', headers) });
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: 'POST',
    headers: as('admin', { 'Content-Type': 'application/json', ...headers }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** Starts a slicing over the API and waits until it has ended. */
async function sliced(body: Record<string, unknown> = BODY, language = 'en'): Promise<Slicing> {
  const begun = await post('/api/slicings', body);
  expect(begun.status).toBe(202);
  const { id } = SlicingSchema.parse(await begun.json());
  for (let tries = 0; tries < 2000; tries += 1) {
    const shown = SlicingSchema.parse(
      await (await get(`/api/slicings/${id}`, { 'Accept-Language': language })).json(),
    );
    if (shown.ended_at !== null) return shown;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('The slicing did not end');
}

describe('GET /api/slicing/profiles', () => {
  it("lists the profiles that fit the printer preset, the server's and the desktop's", async () => {
    writePreset(dirs.slicer.profilesDir, 'process', 'My fine', { inherits: '0.16mm Standard @BBL P2S' });

    const res = await get('/api/slicing/profiles');

    expect(res.status).toBe(200);
    const list = SlicingProfileListSchema.parse(await res.json());
    expect(list).toMatchObject({
      nozzle: { diameter_mm: 0.4, flow: 'standard', known: true },
      machine: 'P2S 0.4 nozzle (server)',
      max_model_bytes: 64 * 1024 * 1024,
      formats: ['stl'],
      max_copies: 100,
      max_models: 16,
      mock: true,
    });
    expect(list.profiles.map((profile) => profile.id)).toEqual([
      'server:0.16mm High Quality @BBL P2S (server)',
      'server:0.20mm Standard @BBL P2S (server)',
      'server:0.20mm Standard @BBL P2S - tree supports (server)',
      'server:0.24mm Standard @BBL P2S (server)',
      'desktop:My fine',
    ]);
    expect(list.profiles[2]).toMatchObject({
      layer_height_mm: 0.2,
      supports: true,
      support_type: 'tree(auto)',
    });
    // The facets to choose by, without reading a name.
    expect(
      list.profiles.map(({ layer_height_mm, variant, tree_supports }) => [
        layer_height_mm,
        variant,
        tree_supports,
      ]),
    ).toEqual([
      [0.16, 'high_quality', false],
      [0.2, 'standard', false],
      [0.2, 'standard', true],
      [0.24, 'standard', false],
      // The owner's own: the variant of the system preset it inherits.
      [0.16, 'standard', false],
    ]);
    // What a client from before `variant` reads.
    expect(list.profiles.map(({ speed, quality }) => [speed, quality])).toEqual([
      ['high_quality', null],
      ['standard', 'standard'],
      ['standard', 'standard'],
      ['standard', 'standard'],
      ['standard', null],
    ]);
  });

  it('lists for the nozzle in the printer, and names it', async () => {
    nozzle = { diameter_mm: 0.8, flow: 'high_flow', known: true };

    const list = SlicingProfileListSchema.parse(await (await get('/api/slicing/profiles')).json());

    expect(list).toMatchObject({
      nozzle: { diameter_mm: 0.8, flow: 'high_flow', known: true },
      machine: 'P2S 0.8 nozzle HF (server)',
    });
    expect(list.profiles.map(({ id, layer_height_mm, variant }) => [id, layer_height_mm, variant])).toEqual([
      ['server:0.24mm Balanced Quality @BBL P2S 0.8 nozzle (server)', 0.24, 'balanced_quality'],
    ]);
  });

  it('lists nothing while the nozzle is not known, and says so', async () => {
    nozzle = { diameter_mm: null, flow: null, known: false };

    const list = SlicingProfileListSchema.parse(await (await get('/api/slicing/profiles')).json());

    expect(list).toMatchObject({
      profiles: [],
      nozzle: { diameter_mm: null, flow: null, known: false },
      machine: null,
    });
  });
});

describe('POST /api/slicings', () => {
  it('begins a slicing, which ends as a job on hold that the queue shows like any other', async () => {
    const done = await sliced();

    expect(done).toMatchObject({
      request_id: 12,
      file_id: 1,
      filename: 'box.stl',
      status: 'done',
      profile: { id: BODY.profile_id, name: '0.20mm Standard @BBL P2S (server)' },
      nozzle: { diameter_mm: 0.4, flow: 'standard' },
      target: BODY.target,
      spool_id: null,
      filament: {
        preset: 'Bambu PLA Basic @BBL P2S',
        preset_source: 'filament_id',
        filament_id: 'GFA00',
        material: 'PLA',
        color_hex: '#FFFFFF',
      },
      rotate: { x: 0, y: 0, z: 0 },
      orient: false,
      copies: 1,
      others: [],
      plate_type: 'textured_plate',
      replaces_job_id: null,
      // The last count of the download stays: the whole model.
      fetched_bytes: done.total_bytes,
      error: null,
      warnings: [],
      result: { layer_count: 50, support_grams: 0, preview: true },
    });
    const job = JobSchema.parse(await (await get(`/api/jobs/${done.job_id}`)).json());
    expect(job).toMatchObject({
      status: 'QUEUED',
      on_hold: true,
      request_id: 12,
      filename: 'box.gcode.3mf',
      preflight: 'passed',
      filament_overrides: [{ filament_id: 1, target: BODY.target }],
    });
    expect(job.estimated_time_s).toBe(done.result!.print_time_seconds);
    // Its picture is there for the queue, the panel and the printer's screen.
    expect((await get(`/api/jobs/${done.job_id}/thumbnail`)).headers.get('Content-Type')).toBe('image/png');
  });

  it('slices several copies, and says how many fit when that is fewer than asked for', async () => {
    const three = await sliced({ ...BODY, copies: 3 });
    expect(three).toMatchObject({ status: 'done', copies: 3 });
    const job = JobSchema.parse(await (await get(`/api/jobs/${three.job_id}`)).json());
    expect(job.objects).toHaveLength(3);

    // 40 × 30 mm: five in a row, seven rows.
    const many = await sliced({ ...BODY, copies: 100 });
    expect(many).toMatchObject({
      status: 'failed',
      copies: 100,
      job_id: null,
      error: { code: 'copies_do_not_fit', detail: '35 of 100' },
    });
    expect(many.error!.message).toContain('Only 35 of 100 copies fit');

    for (const copies of [0, 101, 1.5, '2'])
      expect((await post('/api/slicings', { ...BODY, copies })).status).toBe(400);
  });

  it('slices several STLs of a request on one plate', async () => {
    const done = await sliced({ ...BODY, copies: 2, others: [{ file_id: 2, copies: 2 }] });
    expect(done).toMatchObject({
      status: 'done',
      file_id: 1,
      copies: 2,
      others: [{ file_id: 2, filename: 'tower.stl', copies: 2 }],
    });
    const job = JobSchema.parse(await (await get(`/api/jobs/${done.job_id}`)).json());
    expect(job.objects).toHaveLength(4);
    expect(job.filename).toBe('box and 1 more.gcode.3mf');

    for (const [copies, others] of [
      [1, [{ file_id: 1, copies: 1 }]],
      [
        1,
        [
          { file_id: 2, copies: 1 },
          { file_id: 2, copies: 1 },
        ],
      ],
      [1, [{ file_id: 2, copies: 0 }]],
      [51, [{ file_id: 2, copies: 50 }]],
      [1, Array.from({ length: 16 }, (_, index) => ({ file_id: index + 2, copies: 1 }))],
    ])
      expect((await post('/api/slicings', { ...BODY, copies, others })).status).toBe(400);
  });

  it('replaces the job of an earlier result when asked to, and says when it could not', async () => {
    const first = await sliced();
    expect(first).toMatchObject({ status: 'done', replaces_job_id: null });

    // The same model again, in place of the first result.
    const second = await sliced({ ...BODY, replaces_job_id: first.job_id });
    expect(second).toMatchObject({ status: 'done', replaces_job_id: first.job_id, warnings: [] });
    expect((await get(`/api/jobs/${first.job_id}`)).status).toBe(404);
    expect((await (await get(`/api/slicings/${first.id}`)).json()) as Slicing).toMatchObject({
      job_id: null,
    });

    // A person releases the second result; a third slicing then leaves it alone and says why, in their language.
    const job = (await (await get(`/api/jobs/${second.job_id}`)).json()) as { preflight_fingerprint: string };
    const released = await post(`/api/jobs/${second.job_id}/release`, {
      preflight_fingerprint: job.preflight_fingerprint,
    });
    expect(released.status).toBe(200);
    const third = await sliced({ ...BODY, replaces_job_id: second.job_id }, 'de');
    expect(third.warnings).toEqual([
      {
        code: 'replaced_job_kept',
        detail: 'released',
        message:
          'Das frühere Ergebnis wurde nicht ersetzt: Sein Auftrag wurde inzwischen zum Druck freigegeben. Der neue Auftrag steht daneben in der Warteschlange.',
      },
    ]);
    expect((await get(`/api/jobs/${second.job_id}`)).status).toBe(200);
    expect((await get(`/api/jobs/${third.job_id}`)).status).toBe(200);
  });

  it('ignores an earlier job that is not there, takes `null` for none, and refuses what is no id', async () => {
    expect(await sliced({ ...BODY, replaces_job_id: 4711 })).toMatchObject({
      status: 'done',
      replaces_job_id: null,
      warnings: [],
    });
    expect((await sliced({ ...BODY, replaces_job_id: null })).status).toBe('done');
    for (const wrong of [0, -3, 1.5, '7']) {
      const res = await post('/api/slicings', { ...BODY, replaces_job_id: wrong });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { details: { path: string }[] } }).error.details[0]!.path).toBe(
        'replaces_job_id',
      );
    }
  });

  it('takes a turn, or lets OrcaSlicer lay the model down', async () => {
    const turned = await sliced({ ...BODY, rotate: { x: 90, z: -45 } });
    expect(turned.rotate).toEqual({ x: 90, y: 0, z: -45 });

    const oriented = await sliced({ ...BODY, orient: true, rotate: { x: 90 } });
    expect(oriented).toMatchObject({ orient: true, rotate: { x: 0, y: 0, z: 0 } });
  });

  it.each([
    ['no body', undefined],
    ['a request that is no number', { ...BODY, request_id: 'twelve' }],
    ['no profile', { ...BODY, profile_id: '' }],
    ['a slot that is none', { ...BODY, target: { kind: 'ams', unit: 0, slot: 9 } }],
    ['a turn beyond a full one', { ...BODY, rotate: { x: 720 } }],
  ])('refuses %s', async (_name, body) => {
    const res = await post('/api/slicings', body);

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorResponse).error.code).toBe('validation_error');
    expect(slicing.list().slicings).toEqual([]);
  });

  it.each([
    [
      'en',
      'The bridge does not know which nozzle is in the printer. Switch the printer on and wait until it reports its nozzle: the model is sliced for it.',
    ],
    [
      'de',
      'Die Bridge weiß nicht, welche Düse im Drucker ist. Schalte den Drucker ein und warte, bis er seine Düse meldet: Das Modell wird für sie geslict.',
    ],
  ])('refuses a slicing while the nozzle is not known, with its code (%s)', async (language, message) => {
    nozzle = { diameter_mm: null, flow: null, known: false };

    const res = await post('/api/slicings', BODY, { 'Accept-Language': language });

    expect(res.status).toBe(409);
    expect(((await res.json()) as ErrorResponse).error).toEqual({
      code: 'conflict',
      message,
      details: [{ path: 'slicing.nozzle_unknown', message }],
    });
    expect(slicing.list().slicings).toEqual([]);
  });

  it.each([
    [
      'en',
      'This profile is not for the nozzle in the printer (0.6 mm). Choose one of the profiles listed for it.',
    ],
    [
      'de',
      'Dieses Profil ist nicht für die Düse im Drucker (0,6 mm). Wähle eines der Profile, die dafür aufgelistet sind.',
    ],
  ])(
    'refuses a profile for another nozzle than the one in the printer, with its code (%s)',
    async (language, message) => {
      // The list was read with the 0.4 mm nozzle in the printer; since then the nozzle was changed.
      nozzle = { diameter_mm: 0.6, flow: 'standard', known: true };

      const res = await post('/api/slicings', BODY, { 'Accept-Language': language });

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorResponse).error).toEqual({
        code: 'conflict',
        message,
        details: [{ path: 'slicing.profile_wrong_nozzle', message }],
      });
      expect(slicing.list().slicings).toEqual([]);
    },
  );

  it('says for which nozzle the server has no printer preset', async () => {
    nozzle = { diameter_mm: 0.2, flow: 'high_flow', known: true };

    const res = await post('/api/slicings', BODY, { 'Accept-Language': 'de' });

    expect(res.status).toBe(503);
    expect(((await res.json()) as ErrorResponse).error).toEqual({
      code: 'unavailable',
      message:
        'Auf dem Server fehlt das Druckerprofil für den P2S mit der 0,2-mm-High-Flow-Düse, deshalb kann dafür nichts geslict werden.',
    });
  });

  it('names the field of a profile that is not there, in the language of the request', async () => {
    const res = await post(
      '/api/slicings',
      { ...BODY, profile_id: 'server:Gone' },
      { 'Accept-Language': 'de' },
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorResponse).error).toEqual({
      code: 'validation_error',
      message: 'Dieses Profil gibt es nicht mehr, oder es passt nicht zum Drucker. Wähle ein anderes.',
      details: [
        {
          path: 'profile_id',
          message: 'Dieses Profil gibt es nicht mehr, oder es passt nicht zum Drucker. Wähle ein anderes.',
        },
      ],
    });
  });

  it('refuses a second slicing while one runs, and one without a plate set', async () => {
    fake.setDownloadsHang(true);
    const first = SlicingSchema.parse(await (await post('/api/slicings', BODY)).json());

    const second = await post('/api/slicings', { ...BODY, file_id: 2 });
    expect(second.status).toBe(409);
    expect(((await second.json()) as ErrorResponse).error.code).toBe('conflict');

    expect((await post(`/api/slicings/${first.id}/cancel`)).status).toBe(200);
    queue.setPlateType(null);
    expect((await post('/api/slicings', BODY)).status).toBe(409);
  });

  it('refuses a body that is too large before it reads it', async () => {
    const res = await post('/api/slicings', { ...BODY, padding: 'x'.repeat(17_000) });

    expect(res.status).toBe(413);
  });
});

describe('a slicing that failed', () => {
  it('says why in the language of the request, with what OrcaSlicer said', async () => {
    const english = await sliced({ ...BODY, file_id: 3 });

    expect(english).toMatchObject({ status: 'failed', job_id: null, result: null });
    expect(english.error).toEqual({
      code: 'does_not_fit',
      message:
        'The model does not fit on the plate as it is turned: nothing of it could be sliced, or it reaches over the edge.',
      detail: expect.stringContaining('The plate has nothing to slice'),
      exit_code: -50,
    });
    const german = SlicingSchema.parse(
      await (await get(`/api/slicings/${english.id}`, { 'Accept-Language': 'de' })).json(),
    );
    expect(german.error?.message).toBe(
      'Das Modell passt so gedreht nicht auf die Platte: Nichts davon ließ sich slicen, oder es ragt über den Rand.',
    );
  });

  it('names the limit when the model is no STL or too large', async () => {
    const wrong = await sliced({ ...BODY, file_id: 5 });

    expect(wrong.error).toMatchObject({
      code: 'model_not_stl',
      message: expect.stringMatching(/STL.*3MF/),
    });
  });
});

describe('GET /api/slicings', () => {
  it('lists the slicings, the newest first, all or of one print request', async () => {
    const first = await sliced();
    const second = await sliced({ ...BODY, request_id: 13, file_id: 3 });

    const all = SlicingListSchema.parse(await (await get('/api/slicings')).json());
    expect(all.slicings.map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect(all.active_id).toBeNull();
    const one = SlicingListSchema.parse(await (await get('/api/slicings?request_id=12')).json());
    expect(one.slicings.map((entry) => entry.id)).toEqual([first.id]);
    expect((await get('/api/slicings?request_id=none')).status).toBe(400);
  });

  it('names the slicing under way', async () => {
    fake.setDownloadsHang(true);
    const running = SlicingSchema.parse(await (await post('/api/slicings', BODY)).json());

    const list = SlicingListSchema.parse(await (await get('/api/slicings?request_id=99')).json());
    expect(list).toEqual({ slicings: [], active_id: running.id });
    await post(`/api/slicings/${running.id}/cancel`);
  });
});

describe('GET /api/slicings/{id}', () => {
  it('no longer names a job that was deleted', async () => {
    const done = await sliced();

    expect((await app.request(`/api/jobs/${done.job_id}`, { method: 'DELETE', headers: as() })).status).toBe(
      204,
    );

    const shown = SlicingSchema.parse(await (await get(`/api/slicings/${done.id}`)).json());
    expect(shown).toMatchObject({ status: 'done', job_id: null });
  });

  it('answers 404 for an id it does not have and 400 for what is no id', async () => {
    expect((await get('/api/slicings/0f8fad5b-d9cb-469f-a165-70867728950e')).status).toBe(404);
    const res = await get('/api/slicings/1');
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorResponse).error.details?.[0]).toEqual({
      path: 'id',
      message: 'Must be the id of a slicing, as the bridge gave it.',
    });
  });
});

describe('POST /api/slicings/{id}/cancel', () => {
  it('cancels a slicing under way, and refuses one that has ended', async () => {
    fake.setDownloadsHang(true);
    const running = SlicingSchema.parse(await (await post('/api/slicings', BODY)).json());

    const res = await post(`/api/slicings/${running.id}/cancel`);

    expect(res.status).toBe(200);
    expect(SlicingSchema.parse(await res.json())).toMatchObject({ status: 'cancelled', job_id: null });
    const again = await post(`/api/slicings/${running.id}/cancel`, undefined, { 'Accept-Language': 'de' });
    expect(again.status).toBe(409);
    expect(((await again.json()) as ErrorResponse).error.message).toBe(
      'Dieser Slicing-Vorgang ist schon beendet, es gibt nichts abzubrechen.',
    );
  });
});

describe('GET /api/slicings/{id}/preview', () => {
  it('sends the BLP file of a finished slicing, gzipped to a client that takes it', async () => {
    const done = await sliced();

    const packed = await get(`/api/slicings/${done.id}/preview`, { 'Accept-Encoding': 'gzip, deflate, br' });
    expect(packed.status).toBe(200);
    expect(packed.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(packed.headers.get('Content-Encoding')).toBe('gzip');
    expect(packed.headers.get('Cache-Control')).toContain('immutable');
    expect(packed.headers.get('Vary')).toContain('Accept-Encoding');
    const file = gunzipSync(Buffer.from(await packed.arrayBuffer()));
    expect(file.toString('latin1', 0, 4)).toBe('BLPV');
    const { header } = decodePreview(file);
    expect(SlicingPreviewHeaderSchema.parse(header)).toMatchObject({ layer_count: 50 });

    const plain = await get(`/api/slicings/${done.id}/preview`);
    expect(plain.headers.get('Content-Encoding')).toBeNull();
    expect(Buffer.from(await plain.arrayBuffer()).equals(file)).toBe(true);
  });

  it('answers 404 for a slicing without one', async () => {
    const failed = await sliced({ ...BODY, file_id: 3 });

    const res = await get(`/api/slicings/${failed.id}/preview`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorResponse).error.message).toBe('This slicing has no preview.');
  });
});

describe('a bridge without a slicer', () => {
  it('answers 503 on every slicing route, and says so in its health', async () => {
    const off = testApp();
    const calls: [string, string][] = [
      ['GET', '/api/slicing/profiles'],
      ['GET', '/api/slicings'],
      ['POST', '/api/slicings'],
      ['GET', '/api/slicings/0f8fad5b-d9cb-469f-a165-70867728950e'],
      ['POST', '/api/slicings/0f8fad5b-d9cb-469f-a165-70867728950e/cancel'],
      ['GET', '/api/slicings/0f8fad5b-d9cb-469f-a165-70867728950e/preview'],
    ];

    for (const [method, path] of calls) {
      const res = await off.request(path, {
        method,
        headers: as('admin', { 'Content-Type': 'application/json' }),
        body: method === 'POST' && path === '/api/slicings' ? JSON.stringify(BODY) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(((await res.json()) as ErrorResponse).error).toEqual({
        code: 'unavailable',
        message: 'This bridge has no slicer set up (SLICER_ENABLED).',
      });
    }
    expect(await (await off.request('/api/health', { headers: as() })).json()).toMatchObject({
      slicing: false,
    });
    expect(await (await get('/api/health')).json()).toMatchObject({ slicing: true });
  });
});

describe('who may slice', () => {
  it('is the admin alone: the panel and the slicer key get none of it', async () => {
    const doc = (await (await get('/api/openapi.json')).json()) as {
      paths: Record<string, Record<string, { 'x-roles'?: string[]; tags?: string[] }>>;
    };
    const routes = Object.entries(doc.paths)
      .filter(([path]) => path.startsWith('/api/slicing'))
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
      );

    expect(routes.map(({ method, path }) => `${method.toUpperCase()} ${path}`).sort()).toEqual([
      'GET /api/slicing/profiles',
      'GET /api/slicings',
      'GET /api/slicings/{id}',
      'GET /api/slicings/{id}/preview',
      'POST /api/slicings',
      'POST /api/slicings/{id}/cancel',
    ]);
    for (const { operation } of routes) {
      expect(operation['x-roles']).toEqual(['admin']);
      expect(operation.tags).toEqual(['Slicing']);
    }
    for (const role of ['panel', 'slicer'] as const) {
      expect((await app.request('/api/slicings', { headers: as(role) })).status).toBe(403);
      const start = await app.request('/api/slicings', {
        method: 'POST',
        headers: as(role, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(BODY),
      });
      expect(start.status).toBe(403);
    }
    expect(slicing.list().slicings).toEqual([]);
  });

  it('describes the header of the preview file in the OpenAPI document', async () => {
    const doc = (await (await get('/api/openapi.json')).json()) as {
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
    };

    expect(Object.keys(doc.components.schemas.SlicingPreviewHeader?.properties ?? {})).toEqual(
      expect.arrayContaining(['format', 'version', 'features', 'bbox_mm', 'layers']),
    );
    expect(doc.components.schemas).toHaveProperty('Slicing');
    expect(doc.components.schemas).toHaveProperty('PrinterLiveSlicingMessage');
  });
});
