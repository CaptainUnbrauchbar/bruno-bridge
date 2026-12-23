// A job keeps the spools a person chose for it, not the slots they were in (to-do `slicing-spool-slot-at-release`): two
// spools that change places never print in swapped colours, and nothing is released or started that a person did not see.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import type { ChosenSpool, SpoolPlace } from '../../src/services/preflight/mapping.ts';
import { prepareStart, StartRefusedError, startInputForJob } from '../../src/services/printer/control.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { offSpoolService } from '../../src/services/spools/service.ts';
import type { FilamentTarget } from '../../src/shared/preflight.ts';
import type { AmsTray } from '../../src/shared/printer.ts';
import { JobSchema, type Job } from '../../src/shared/queue.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import type { Spool } from '../../src/shared/spools.ts';
import { as, capturingLogger, testApp } from '../helpers.ts';
import { spool } from '../slots/fixtures.ts';
import { readyP2sSource } from '../upload-fixtures.ts';

const BLACK = '#000000';
const WHITE = '#FFFFFF';
/** The inventory: F004 black, F005 white, F007 another black one of the same filament. */
const INVENTORY = new Map<number, Spool>(
  [
    { id: 4, name: 'PLA Schwarz', code: 'F004', color_hex: BLACK },
    { id: 5, name: 'PLA Weiß', code: 'F005', color_hex: WHITE },
    { id: 7, name: 'PLA Schwarz', code: 'F007', color_hex: BLACK },
  ].map((one) => [one.id, spool({ ...one, material: 'PLA', filament_id: 'GFL99', tray_info_idx: 'GFL99' })]),
);

let dataDir: string;
let db: Database;
let queue: QueueService;
let printer: PrinterService;
let jobFiles: JobFileStore;
let app: ReturnType<typeof testApp>;
/** The spool in each AMS slot; `null`: empty. */
let inSlots: (number | null)[];
let unread: number[];

const at = (slot: number): FilamentTarget => ({ kind: 'ams', unit: 0, slot });
const trays = (): AmsTray[] =>
  inSlots.map((id, slot) => ({
    slot,
    present: id !== null,
    material: id === null ? null : 'PLA',
    name: null,
    color_hex: id === null ? null : `${INVENTORY.get(id)!.color_hex}FF`,
    remain_percent: null,
    bambu_spool: false,
    in_use: false,
    filament_id: id === null ? null : 'GFL99',
  }));
const places = (): SpoolPlace[] =>
  inSlots.flatMap((id, slot) => {
    if (id === null) return [];
    const { name, code } = INVENTORY.get(id)!;
    return [{ spool_id: id, name, code: code ?? null, target: at(slot), read: !unread.includes(slot) }];
  });

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bruno-chosen-spools-'));
  mkdirSync(join(dataDir, 'files'));
  db = openDatabase(':memory:');
  migrate(db);
  jobFiles = createJobFileStore(dataDir);
  inSlots = [4, 5, null, null];
  unread = [];
  queue = createQueueService({ db, log: capturingLogger().log, now: () => '2026-12-23T10:00:00Z' });
  const base = readyP2sSource();
  printer = createPrinterService({
    source: {
      ...base,
      current: () => {
        const snapshot = base.current();
        snapshot.ams[0]!.trays = trays();
        return snapshot;
      },
    },
    plate: () => queue.plate(),
    now: () => '2026-12-23T10:05:00Z',
    spoolPlaces: places,
  });
  app = testApp({}, undefined, printer, {
    queue,
    jobFiles,
    spools: { ...offSpoolService(10), find: (id: number) => INVENTORY.get(id) ?? null },
  });
  queue.setPlateType('textured_plate');
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const chosen = (filamentId: number, id: number, target: FilamentTarget | null): ChosenSpool => {
  const { name, code, filament_id: idx } = INVENTORY.get(id)!;
  return { filament_id: filamentId, spool_id: id, name, code: code ?? null, tray_info_idx: idx, target };
};

/** A job in black and white, sliced for F004 in slot A1 and F005 in slot A2 unless said otherwise. */
function sliced(filamentSpools: ChosenSpool[] = [chosen(1, 4, at(0)), chosen(2, 5, at(1))]) {
  const filePath = `files/${Math.random()}.gcode.3mf`;
  writeFileSync(join(dataDir, filePath), 'x');
  const filament = { type: 'PLA', tray_info_idx: 'GFL99', used_grams: 10, used_meters: 3 };
  return queue.add({
    filename: 'sign.gcode.3mf',
    filePath,
    plate: 1,
    filamentSpools,
    metadata: {
      md5: '6C196557369032C6C4DD846594A41BD5',
      printerModelId: 'N7',
      printerModel: 'Bambu Lab P2S',
      nozzleDiameter: 0.4,
      nozzleFlow: 'standard',
      plateType: 'textured_plate',
      filaments: [
        { ...filament, id: 1, color_hex: BLACK },
        { ...filament, id: 2, color_hex: WHITE },
      ],
    },
  });
}

const call = (method: string, path: string, body?: unknown, language = 'en') =>
  app.request(path, {
    method,
    headers: as('panel', { 'Content-Type': 'application/json', 'Accept-Language': language }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const jobOf = async (response: Response | Promise<Response>): Promise<Job> =>
  JobSchema.parse(await (await response).json());
const checked = (id: number, language = 'en') =>
  jobOf(call('POST', `/api/jobs/${id}/preflight`, undefined, language));
const release = (id: number, seen: string) =>
  call('POST', `/api/jobs/${id}/release`, { preflight_fingerprint: seen });
const patch = (id: number, body: unknown) => call('PATCH', `/api/jobs/${id}`, body);
const recheck = () => queue.recheckQueued(releasePreflightCheck(printer));
const codes = (job: Job) => job.preflight_result?.blockers.map((blocker) => blocker.code);
const startWith = (id: number) => () =>
  prepareStart(startInputForJob(queue.job(id), 'bonzai-1-sign.gcode.3mf', '123456789'), '1', {
    reading: printer.snapshot(),
    plate: { state: 'clear', type: 'textured_plate' },
    filamentChanging: false,
    spoolIds: printer.spoolIds(),
    spoolPlaces: printer.spoolPlaces(),
  });

describe('a job with chosen spools', () => {
  it('names them, and maps each filament to the slot its spool is in', async () => {
    const job = await checked(sliced().id);
    expect(job.filament_spools).toEqual([
      { filament_id: 1, spool_id: 4, name: 'PLA Schwarz', code: 'F004' },
      { filament_id: 2, spool_id: 5, name: 'PLA Weiß', code: 'F005' },
    ]);
    expect(job.filament_overrides).toEqual([]);
    expect(job.preflight_result).toMatchObject({ status: 'passed', print_mapping: { ams_mapping: [0, 1] } });
    expect(job.preflight_result).not.toHaveProperty('notes');
    expect(job.preflight_result?.filaments?.map((entry) => entry.match_kind)).toEqual(['spool', 'spool']);
  });

  it('follows two spools that change places, says so calmly, and releases only what was seen', async () => {
    const { id } = sliced();
    const before = await checked(id);
    inSlots = [5, 4, null, null];

    const refused = await release(id, before.preflight_fingerprint);
    expect(refused.status).toBe(409);
    expect(queue.job(id).onHold).toBe(true);

    const after = await checked(id, 'de');
    expect(after.preflight_fingerprint).not.toBe(before.preflight_fingerprint);
    expect(after.preflight_result).toMatchObject({
      status: 'passed',
      warnings: [],
      print_mapping: { ams_mapping: [1, 0] },
      notes: [
        {
          code: 'spool_moved',
          message: 'PLA Schwarz (F004) liegt jetzt in Fach A2 statt A1. Der Druck nimmt sie von dort.',
        },
        {
          code: 'spool_moved',
          message: 'PLA Weiß (F005) liegt jetzt in Fach A1 statt A2. Der Druck nimmt sie von dort.',
        },
      ],
    });
    expect((await release(id, after.preflight_fingerprint)).status).toBe(200);
    expect(startWith(id)().payload).toMatchObject({ print: { ams_mapping: [1, 0] } });
  });

  it('released, goes back on hold when they change places, and a start in between is refused', async () => {
    const { id } = sliced();
    expect((await release(id, (await checked(id)).preflight_fingerprint)).status).toBe(200);
    inSlots = [5, 4, null, null];

    expect(startWith(id)).toThrow(StartRefusedError);
    try {
      startWith(id)();
    } catch (error) {
      expect(error).toMatchObject({
        reason: 'mapping_changed',
        preflight: { print_mapping: { ams_mapping: [1, 0] } },
      });
    }
    recheck();
    expect(queue.job(id)).toMatchObject({ onHold: true, holdReason: 'mapping_changed', preflight: 'passed' });
  });

  it('waits for a spool in no slot, and takes another one only when a person says so', async () => {
    const { id } = sliced();
    expect((await release(id, (await checked(id)).preflight_fingerprint)).status).toBe(200);
    inSlots = [null, 5, 7, null];
    recheck();
    expect(queue.job(id)).toMatchObject({ onHold: true, holdReason: 'preflight_blocked' });

    const blocked = await checked(id, 'de');
    expect(blocked.preflight_result?.blockers).toMatchObject([
      {
        code: 'spool_not_loaded',
        message:
          'PLA Schwarz (F004) ist in keinem Fach. Leg sie ein und weise sie dem Fach zu (verknüpfte Bambu-Spulen erkennt das AMS selbst), oder nimm eine gleiche, die schon geladen ist.',
        substitutes: [{ spool_id: 7, name: 'PLA Schwarz', code: 'F007', target: at(2) }],
      },
    ]);
    expect((await release(id, blocked.preflight_fingerprint)).status).toBe(409);

    const taken = await jobOf(patch(id, { filament_spools: [{ filament_id: 1, spool_id: 7 }] }));
    expect(taken).toMatchObject({ on_hold: true, preflight: 'passed' });
    expect(taken.filament_spools.map((entry) => entry.spool_id)).toEqual([7, 5]);
    expect(taken.preflight_result).toMatchObject({ print_mapping: { ams_mapping: [2, 1] }, warnings: [] });
    expect(taken.preflight_result).not.toHaveProperty('notes');

    // From now on this one is followed.
    inSlots = [7, 5, 4, null];
    expect((await checked(id)).preflight_result).toMatchObject({
      print_mapping: { ams_mapping: [0, 1] },
      notes: [{ spool: 'PLA Schwarz (F007)', from: at(2), target: at(0) }],
    });
  });

  it('is released as seen only: another spool taken into the same slot is another value', async () => {
    const { id } = sliced();
    const seen = await checked(id);
    expect(seen.preflight_result?.filaments?.map((entry) => entry.spool_id)).toEqual([4, 5]);
    // F004 out, F007 of the same filament and colour into its slot, and a person takes it.
    inSlots = [7, 5, null, null];
    const taken = await jobOf(patch(id, { filament_spools: [{ filament_id: 1, spool_id: 7 }] }));
    expect(taken.preflight_result?.print_mapping).toEqual(seen.preflight_result?.print_mapping);
    const refused = await release(id, seen.preflight_fingerprint);
    expect(refused.status).toBe(409);
    expect(queue.job(id).onHold).toBe(true);
    expect((await release(id, taken.preflight_fingerprint)).status).toBe(200);
  });

  it('never prints from a slot the AMS has not read', async () => {
    const { id } = sliced();
    unread = [1];
    expect(codes(await checked(id))).toEqual(['spool_slot_unverified']);
    unread = [];
    expect(codes(await checked(id))).toEqual([]);
  });

  it('keeps a slot set by hand, warns about another spool in it, and follows its spool again without it', async () => {
    const { id } = sliced();
    inSlots = [4, 5, 7, null];
    const byHand = await jobOf(patch(id, { filament_overrides: [{ filament_id: 1, target: at(2) }] }));
    expect(byHand.preflight_result).toMatchObject({
      status: 'passed',
      print_mapping: { ams_mapping: [2, 1] },
      warnings: [
        { code: 'other_spool_in_slot', actual: 'PLA Schwarz (F007)', expected: 'PLA Schwarz (F004)' },
      ],
    });
    // Another spool comes into the slot: the mapping stays, and what was seen no longer stands.
    inSlots = [7, 5, 4, null];
    expect((await checked(id)).preflight_result).toMatchObject({
      print_mapping: { ams_mapping: [2, 1] },
      warnings: [],
    });
    inSlots = [4, 7, 5, null];
    const other = await release(id, byHand.preflight_fingerprint);
    expect(other.status).toBe(409);

    inSlots = [4, 5, 7, null];
    const again = await jobOf(patch(id, { filament_overrides: null }));
    expect(again.preflight_result?.print_mapping?.ams_mapping).toEqual([0, 1]);
    // A spool chosen after a slot: the slot goes.
    await patch(id, { filament_overrides: [{ filament_id: 1, target: at(1) }] });
    const later = await jobOf(patch(id, { filament_spools: [{ filament_id: 1, spool_id: 7 }] }));
    expect(later.filament_overrides).toEqual([]);
    expect(later.preflight_result?.print_mapping?.ams_mapping).toEqual([2, 1]);
  });

  it('is refused an unknown spool, one for a filament the print does not use, and two for one', async () => {
    const { id } = sliced();
    const refused = async (filament_spools: unknown) => {
      const response = await patch(id, { filament_spools });
      expect(response.status).toBe(400);
      return ((await response.json()) as ErrorResponse).error.message;
    };
    expect(await refused([{ filament_id: 1, spool_id: 99 }])).toBe('Spool 99 is not in the inventory.');
    expect(await refused([{ filament_id: 3, spool_id: 7 }])).toContain('Filament 3');
    expect(await refused([1, 1].map((filament_id, i) => ({ filament_id, spool_id: [4, 7][i] })))).toBe(
      'Filament 1 was given more than one spool.',
    );
    expect(queue.job(id).filamentSpools.map((entry) => entry.spool_id)).toEqual([4, 5]);
    // Only on hold, like every other change.
    await release(id, (await checked(id)).preflight_fingerprint);
    expect((await patch(id, { filament_spools: [{ filament_id: 1, spool_id: 7 }] })).status).toBe(409);
  });

  it('keeps them through a restart and when it is queued again, but not its hand-set slots', async () => {
    const { id } = sliced();
    await patch(id, { filament_overrides: [{ filament_id: 1, target: at(0) }] });
    db.run("UPDATE jobs SET status = 'COMPLETED', queue_position = NULL, on_hold = 0 WHERE id = ?", id);
    queue = createQueueService({ db, log: capturingLogger().log });
    const again = queue.requeue(id);
    expect(again.filamentSpools).toEqual(queue.job(id).filamentSpools);
    expect(again.filamentSpools.map((entry) => entry.name)).toEqual(['PLA Schwarz', 'PLA Weiß']);
    expect(again.filamentOverrides).toEqual([]);
  });
});

describe('a job without chosen spools', () => {
  it('– an upload, or one from before – keeps the slots it was given, and is mapped as before', async () => {
    const { id } = sliced([]);
    const byColour = await checked(id);
    expect(byColour.filament_spools).toEqual([]);
    expect(byColour.preflight_result?.filaments?.map((entry) => entry.match_kind)).toEqual([
      'auto_exact',
      'auto_exact',
    ]);

    // As a slicing stored it until now: the slots by hand, no spool.
    const slots = [
      { filament_id: 1, target: at(0) },
      { filament_id: 2, target: at(1) },
    ];
    db.run('UPDATE jobs SET filament_overrides_json = ? WHERE id = ?', JSON.stringify(slots), id);
    expect(db.get('SELECT filament_spools_json AS spools FROM jobs WHERE id = ?', id)).toEqual({
      spools: null,
    });
    inSlots = [5, 4, null, null];
    const old = await checked(id);
    expect(old.preflight_result).toMatchObject({ status: 'passed', print_mapping: { ams_mapping: [0, 1] } });
    expect(old.preflight_result?.warnings.map((warning) => warning.code)).toEqual([
      'color_mismatch',
      'color_mismatch',
    ]);
  });
});
