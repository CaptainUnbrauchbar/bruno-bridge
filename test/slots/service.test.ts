// The slot assignment over the fake app's spools, a slot source fed by hand and a fake control service: assigning
// (third-party and Bambu slots), moving, releasing, the watcher's rules, the feed check and the re-read, a
// restart, and the copy behind the slots (refreshed on an assignment, the list sent again when it changes).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp, FAKE_APP_SPOOLS } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError, conflict, gatewayTimeout } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import {
  createReadOnlyPrinterControl,
  slotsAwaitedError,
  type PrinterControlService,
  type SlotWriteResult,
  type WriteSlotInput,
} from '../../src/services/printer/control.ts';
import type { SlotDetail } from '../../src/services/printer/model.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import type { SlotObservation, SlotSource } from '../../src/services/slots/source.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { SlotEvent, SlotList } from '../../src/shared/slots.ts';
import { capturingLogger } from '../helpers.ts';
import { slot } from './fixtures.ts';

/** The fake app's spools: 1 PLA Basic White (original Bambu spool), 2 PETG Black (tag), 3 PLA Matte Grey. */
const WHITE = 1;
const PETG = 2;
const GREY = 3;
const WHITE_UUID = '0123456789ABCDEF0123456789ABCDEF';
const OTHER_UUID = 'F0E1D2C3B4A5968778695A4B3C2D1E0F';

/** AMS 0: slot 0 third-party, 1 the White Bambu spool, 2 an unknown Bambu spool, 3 empty; the external holder. */
const SLOTS: SlotDetail[] = [
  slot(0, 0),
  slot(0, 1, { tray_type: 'PLA', bambu: true, tray_uuid: WHITE_UUID, tag_uid: '1122334455667788' }),
  slot(0, 2, { tray_type: 'PETG', bambu: true, tray_uuid: OTHER_UUID }),
  slot(0, 3, { state: 10, present: false, tray_type: null, bambu: null }),
  slot(255, 254),
];

function fakeSource(initial: SlotObservation | null) {
  let current = initial;
  /** Whether the reports to come are of a printer that works on a print. */
  let printActive = initial?.printActive ?? false;
  const listeners = new Set<(observation: SlotObservation) => void>();
  const source: SlotSource = {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    source,
    listeners,
    /** A report: `fresh` unless said otherwise. */
    report(slots: SlotDetail[], fresh = true) {
      current = { slots, fresh, printActive };
      for (const listener of [...listeners]) listener(current);
    },
    /** The printer begins or ends a print: said by the reports from now on. */
    printing(active: boolean) {
      printActive = active;
      if (current) current = { ...current, printActive };
    },
    /** A report the watcher misses (the simulation is polled once a second). */
    replace(slots: SlotDetail[]) {
      current = { slots, fresh: true, printActive };
    },
  };
}

/**
 * A control service whose `writeSlot` records the call and answers what the test says; `clearExternalHolder` is the
 * read-only one's (503) unless the test gives its own.
 */
function fakeControl(
  answer: (input: WriteSlotInput) => Promise<SlotWriteResult>,
  clear?: PrinterControlService['clearExternalHolder'],
) {
  const calls: WriteSlotInput[] = [];
  const readOnly = createReadOnlyPrinterControl(silentLogger);
  const control: PrinterControlService = {
    ...readOnly,
    writeSlot: (input) => {
      calls.push(input);
      return answer(input);
    },
    clearExternalHolder: clear ?? readOnly.clearExternalHolder,
  };
  return { control, calls };
}

/** A re-read the fake control answers after letting `during` report what the AMS shows meanwhile. */
const reread =
  (during: () => void, slotAfter: () => SlotDetail): PrinterControlService['rereadSlot'] =>
  async () => {
    during();
    return { started_at: '2026-12-18T12:00:03Z', finished_at: '2026-12-18T12:00:25Z', slot: slotAfter() };
  };

const written: SlotWriteResult = {
  confirmed_at: '2026-12-18T12:00:01Z',
  k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
  nozzle_diameter: 0.4,
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// An assignment refreshes the copy in the background: a test that changes the app afterwards and wants the copy to
// follow asks for a refresh `after` the one under way, as the slot service itself does.
async function setup(
  options: {
    db?: Database;
    readOnly?: boolean;
    slots?: SlotDetail[] | null;
    answer?: (input: WriteSlotInput) => Promise<SlotWriteResult>;
    clear?: PrinterControlService['clearExternalHolder'];
    appOff?: boolean;
    log?: typeof silentLogger;
    now?: () => Date;
    /** The printer works on a print (`SlotObservation.printActive`). */
    printActive?: boolean;
    /** The slots the running print's record maps a filament to (`PrintHistory.printsFrom`). */
    printsFrom?: (amsId: number, trayId: number) => boolean;
  } = {},
) {
  const db = options.db ?? openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  const spools = createSpoolService({
    db,
    app: options.appOff ? null : fake.inventory,
    source: options.appOff ? null : 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
    now: () => new Date('2026-12-18T12:00:00Z'),
    // Every fresh read asks the fake app: a test edits it right after the refresh below.
    freshMaxAgeMs: 0,
  });
  if (!options.appOff) await spools.refresh();
  const feed = fakeSource(
    options.slots === null
      ? null
      : { slots: options.slots ?? SLOTS, fresh: true, printActive: options.printActive ?? false },
  );
  const { control, calls } = fakeControl(options.answer ?? (() => Promise.resolve(written)), options.clear);
  const service = createSlotService({
    db,
    source: feed.source,
    control,
    spools,
    log: options.log ?? silentLogger,
    now: options.now ?? (() => new Date('2026-12-18T12:00:02Z')),
    readOnly: options.readOnly,
    printsFrom: options.printsFrom,
  });
  const events: SlotEvent[] = [];
  /** The lists sent because only the copy changed (event `null`). */
  const copyLists: SlotList[] = [];
  service.subscribe((event, list) => {
    if (event) events.push(event);
    else copyLists.push(list);
  });
  return { db, service, feed, calls, events, copyLists, fake, spools, control };
}

async function rejection(promise: Promise<unknown> | (() => unknown)): Promise<AppError> {
  const error = await (typeof promise === 'function' ? Promise.resolve().then(promise) : promise).then(
    () => {
      throw new Error('did not fail');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

const text = (error: AppError) => error.text(API_MESSAGES.en);
const at = (amsId: number, trayId: number) => ({ ams_id: amsId, tray_id: trayId });
/** AMS 0 slot 1 reported empty. */
const emptySlot = () => slot(0, 1, { state: 10, present: false, tray_type: null, bambu: null });

describe('the list', () => {
  it('names every reported slot and the external holder, with what the printer reports', async () => {
    const { service } = await setup();
    const { slots } = service.list();

    expect(slots.map((s) => [s.ams_id, s.tray_id, s.external])).toEqual([
      [0, 0, false],
      [0, 1, false],
      [0, 2, false],
      [0, 3, false],
      [255, 254, true],
    ]);
    expect(slots[0]).toEqual({
      ams_id: 0,
      tray_id: 0,
      external: false,
      present: true,
      state: 11,
      in_use: false,
      reported: {
        tray_type: 'PLA',
        tray_info_idx: 'GFL99',
        color_hex: '#FFFFFFFF',
        nozzle_temp_min: 190,
        nozzle_temp_max: 230,
        cali_idx: -1,
        bambu: false,
        tray_uuid: null,
        remain_percent: null,
      },
      assignment: null,
      spool: null,
      unverified: false,
      unknown_bambu_spool: false,
    });
    // Slot 2 holds an original Bambu spool the copy does not know.
    expect(slots.map((s) => s.unknown_bambu_spool)).toEqual([false, false, true, false, false]);
  });

  it('names the external holder and the assigned slots before the first report', async () => {
    const { service } = await setup({ slots: null });

    expect(service.list().slots).toMatchObject([
      { ams_id: 255, tray_id: 254, present: null, reported: null, assignment: null },
    ]);
  });
});

describe('assigning a third-party slot', () => {
  it('writes the slot with the spool’s values first, then keeps the assignment and the K profile', async () => {
    const { service, calls, events } = await setup();

    const result = await service.assign(at(0, 0), PETG);

    expect(calls).toEqual([
      {
        amsId: 0,
        trayId: 0,
        setting: {
          tray_type: 'PETG',
          tray_info_idx: 'GFG99',
          tray_color: '1A1A1AFF',
          nozzle_temp_min: 230,
          nozzle_temp_max: 250,
        },
      },
    ]);
    expect(result.k_profile).toEqual(written.k_profile);
    expect(result.slot).toMatchObject({
      assignment: { spool_id: PETG, source: 'manual', assigned_at: '2026-12-18T12:00:02Z', cali_idx: 1 },
      spool: { id: PETG, name: 'PETG Black' },
    });
    expect(events).toEqual([
      { kind: 'assigned', ams_id: 0, tray_id: 0, spool_id: PETG, source: 'manual', reason: null },
    ]);
  });

  it('keeps no K profile when its step failed, and nothing at all when the write failed', async () => {
    const failedK = await setup({
      answer: () =>
        Promise.resolve({
          ...written,
          k_profile: { status: 'failed', cali_idx: null, name: null, reason: null },
        }),
    });
    expect((await failedK.service.assign(at(0, 0), PETG)).slot.assignment?.cali_idx).toBeNull();

    const failed = await setup({ answer: () => Promise.reject(gatewayTimeout((m) => m.slots.timeoutWrite)) });
    expect((await rejection(failed.service.assign(at(0, 0), PETG))).status).toBe(504);
    expect(failed.service.list().slots[0]?.assignment).toBeNull();
    expect(failed.events).toEqual([]);
  });

  it('moves a spool assigned elsewhere and replaces the slot’s spool', async () => {
    const { service, events } = await setup({ slots: [slot(0, 0), slot(0, 3), slot(255, 254)] });
    await service.assign(at(0, 0), PETG);
    await service.assign(at(255, 254), GREY);
    events.length = 0;

    await service.assign(at(0, 3), PETG);
    await service.assign(at(255, 254), PETG);

    const assigned = service.list().slots.map((s) => s.assignment?.spool_id ?? null);
    expect(assigned).toEqual([null, null, PETG]);
    expect(events.map((e) => [e.kind, e.ams_id, e.tray_id, e.reason])).toEqual([
      ['released', 0, 0, 'moved'],
      ['assigned', 0, 3, null],
      ['released', 0, 3, 'moved'],
      ['released', 255, 254, 'replaced'],
      ['assigned', 255, 254, null],
    ]);
  });

  it('logs the spool a slot held before as replaced', async () => {
    const { log, lines } = capturingLogger();
    const { service, events } = await setup({ log });
    await service.assign(at(0, 0), GREY);
    events.length = 0;
    lines.length = 0;

    await service.assign(at(0, 0), PETG);

    expect(events.map((e) => [e.kind, e.spool_id, e.reason])).toEqual([
      ['released', GREY, 'replaced'],
      ['assigned', PETG, null],
    ]);
    expect(lines.map((line) => [line.msg, line.spool_id, line.reason ?? line.source])).toEqual([
      ['Released the spool of a slot', GREY, 'replaced'],
      ['Assigned a spool to a slot', PETG, 'manual'],
    ]);
    // The same spool again: nothing is released.
    events.length = 0;
    await service.assign(at(0, 0), PETG);
    expect(events.map((e) => e.kind)).toEqual(['assigned']);
  });

  it('refuses a spool that lacks a value, before anything is sent', async () => {
    const { service, calls, fake, spools } = await setup();
    fake.controls.edit(PETG, { attributes: { material: 'PETG', farbe_name: 'Black' } });
    await spools.refresh();

    const error = await rejection(service.assign(at(0, 0), PETG));
    expect(error.status).toBe(409);
    expect(text(error)).toContain('has no colour');
    expect(calls).toEqual([]);
  });
});

describe('assigning a slot with an original Bambu spool', () => {
  it('only keeps the spool with its spool ID and never writes the slot', async () => {
    const { service, calls } = await setup();

    const result = await service.assign(at(0, 1), WHITE);
    expect(result).toMatchObject({
      k_profile: null,
      slot: { assignment: { spool_id: WHITE, source: 'bambu', cali_idx: null }, unknown_bambu_spool: false },
    });

    const error = await rejection(service.assign(at(0, 2), PETG));
    expect(error.status).toBe(409);
    expect(text(error)).toContain('not this spool');
    expect(calls).toEqual([]);
  });

  it('puts an original Bambu spool by hand only onto the external holder, never into another AMS slot', async () => {
    const { service, calls } = await setup();

    const error = await rejection(service.assign(at(0, 0), WHITE));
    expect(error.status).toBe(409);
    expect(text(error)).toContain('external spool holder');
    expect(error.text(API_MESSAGES.de)).toContain('externen Spulenhalter');
    expect(calls).toEqual([]);

    const result = await service.assign(at(255, 254), WHITE);
    expect(result.slot.assignment).toMatchObject({ spool_id: WHITE, source: 'manual' });
    expect(calls).toHaveLength(1);
  });
});

describe('assigning during a print (to-do print-multi-spool-runout, decision 3)', () => {
  /** The slot the printer feeds from: third-party PLA with the filament ID `GFL99`, as the fake app's Grey has it. */
  const feeding = (change: Partial<SlotDetail> = {}) => slot(0, 0, { state: 27, in_use: true, ...change });

  it('takes a spool with the slot’s material and filament ID into the slot the print feeds from, and writes nothing', async () => {
    const { service, calls, events } = await setup({ slots: [feeding(), slot(255, 254)], printActive: true });
    expect(service.feedsPrint(at(0, 0))).toBe(true);
    expect(() => service.requireFitsPrint(at(0, 0), GREY)).not.toThrow();

    const result = await service.assign(at(0, 0), GREY);

    expect(calls).toEqual([]);
    expect(result.k_profile).toBeNull();
    expect(result.slot).toMatchObject({
      in_use: true,
      assignment: { spool_id: GREY, source: 'manual', assigned_at: '2026-12-18T12:00:02Z', cali_idx: null },
      spool: { id: GREY },
    });
    expect(events).toEqual([
      { kind: 'assigned', ams_id: 0, tray_id: 0, spool_id: GREY, source: 'manual', reason: null },
    ]);
    // After a scan it is kept as such.
    const scanned = await setup({ slots: [feeding()], printActive: true });
    const viaScan = await scanned.service.assign(at(0, 0), GREY, { source: 'scan' });
    expect(viaScan.slot.assignment?.source).toBe('scan');
    expect(scanned.calls).toEqual([]);
  });

  it('compares material and filament ID only, whatever the case and the colour', async () => {
    const lower = feeding({ tray_type: 'pla ', tray_info_idx: ' gfl99', tray_color: '000000FF' });
    const { service, calls } = await setup({ slots: [lower], printActive: true });
    expect((await service.assign(at(0, 0), GREY)).slot.assignment?.spool_id).toBe(GREY);
    expect(calls).toEqual([]);
  });

  it('refuses any other spool with what the slot is set to, in English and German, and assigns nothing', async () => {
    const { service, calls, events } = await setup({ slots: [feeding(), slot(255, 254)], printActive: true });

    const refused = await rejection(service.assign(at(0, 0), PETG));
    expect(refused.status).toBe(409);
    expect(text(refused)).toBe(
      'A print is running from this slot, so the bridge writes nothing to it now. During the print it takes only a ' +
        'spool with the material and filament ID the slot is set to (PLA, GFL99); this spool has PETG, GFG99. Use ' +
        'a matching spool, or assign this one after the print.',
    );
    expect(refused.text(API_MESSAGES.de)).toContain(
      'Während des Drucks nimmt es nur eine Spule mit dem Material und der Filament-ID, auf die das Fach ' +
        'eingestellt ist (PLA, GFL99); diese Spule hat PETG, GFG99.',
    );
    // The same material with another filament ID is another setting.
    const white = await rejection(service.assign(at(0, 0), WHITE));
    expect(text(white)).toContain('(PLA, GFL99); this spool has PLA, GFA00');
    // The same words before a slot is set by hand (the load window).
    const early = await rejection(() => service.requireFitsPrint(at(0, 0), PETG));
    expect(text(early)).toBe(text(refused));
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
    expect(service.list().slots[0]?.assignment).toBeNull();
  });

  it('refuses when the printer names no material or filament ID for the slot, or the spool has none', async () => {
    const unset = feeding({ tray_type: null, tray_info_idx: null });
    const { service, calls, fake, spools } = await setup({ slots: [unset], printActive: true });
    const refused = await rejection(service.assign(at(0, 0), GREY));
    expect(refused.status).toBe(409);
    expect(text(refused)).toContain('reports no material and filament ID for the slot');
    expect(refused.text(API_MESSAGES.de)).toContain('kein Material und keine Filament-ID');

    fake.controls.edit(GREY, {
      attributes: { ...fake.controls.items()[GREY - 1]?.attributes, material: '' },
    });
    await spools.refresh();
    expect(text(await rejection(service.assign(at(0, 0), GREY)))).toContain('has no material');
    expect(calls).toEqual([]);
  });

  it('takes no spool into a slot of the print that is reported empty: the spool is pushed in first', async () => {
    // The slot that ran out, before the refill; it may still name the values it was set to.
    const ranOut = slot(0, 0, { state: 10, present: false });
    const { service, events } = await setup({ slots: [ranOut], printsFrom: () => true });
    const refused = await rejection(service.assign(at(0, 0), GREY));
    expect(refused.status).toBe(409);
    expect(text(refused)).toBe('There is no spool in this slot.');
    expect(events).toEqual([]);
  });

  it('writes as ever: a slot the print does not feed from, and the loaded slot of a printer that does not print', async () => {
    const other = await setup({ slots: [feeding(), slot(0, 1)], printActive: true });
    expect(other.service.feedsPrint(at(0, 1))).toBe(false);
    await other.service.assign(at(0, 1), PETG);
    expect(other.calls).toHaveLength(1);

    // Loaded but idle: the control decides, as before (it refuses the loaded slot).
    const idle = await setup({ slots: [feeding()], printActive: false });
    expect(idle.service.feedsPrint(at(0, 0))).toBe(false);
    expect(() => idle.service.requireFitsPrint(at(0, 0), PETG)).not.toThrow();
    await idle.service.assign(at(0, 0), PETG);
    expect(idle.calls).toHaveLength(1);
  });

  it('counts every slot the running print maps a filament to, loaded right now or not', async () => {
    // A two-colour print: slot 1 waits for its turn, and the printer reports no print state yet.
    const { service, calls } = await setup({
      slots: [feeding(), slot(0, 1)],
      printsFrom: (amsId, trayId) => amsId === 0 && trayId === 1,
    });
    expect(service.feedsPrint(at(0, 1))).toBe(true);
    expect(service.feedsPrint(at(0, 0))).toBe(false);

    expect((await rejection(service.assign(at(0, 1), PETG))).status).toBe(409);
    expect((await service.assign(at(0, 1), GREY)).k_profile).toBeNull();
    expect(calls).toEqual([]);
  });

  it('the external holder: the same rule, and no write', async () => {
    const holder = slot(255, 254, { present: true, in_use: true });
    const { service, calls } = await setup({ slots: [slot(0, 0), holder], printActive: true });
    expect(service.feedsPrint(at(255, 254))).toBe(true);
    expect((await rejection(service.assign(at(255, 254), PETG))).status).toBe(409);
    expect((await service.assign(at(255, 254), GREY)).slot.assignment).toMatchObject({
      spool_id: GREY,
      source: 'manual',
    });
    expect(calls).toEqual([]);
  });

  it('a slot whose original Bambu spool the AMS has read goes by its spool ID during a print too', async () => {
    const read = slot(0, 1, {
      state: 27,
      in_use: true,
      bambu: true,
      tray_uuid: WHITE_UUID,
      tray_info_idx: 'GFL99',
    });
    const { service, calls } = await setup({ slots: [read], printActive: true });
    expect(service.feedsPrint(at(0, 1))).toBe(false);
    expect(text(await rejection(service.assign(at(0, 1), GREY)))).toContain('not this spool');
    expect((await service.assign(at(0, 1), WHITE)).slot.assignment?.source).toBe('bambu');
    expect(calls).toEqual([]);
  });

  it('keeps such an assignment while the slot still shows the Bambu spool before it, until the AMS reads the slot', async () => {
    // The spool before: an original Bambu spool the copy does not know, set to the generic PLA ID for the test.
    const before = { bambu: true, tray_uuid: OTHER_UUID, tray_info_idx: 'GFL99' };
    const { service, feed, events, calls } = await setup({
      slots: [slot(0, 1, { ...before })],
      printActive: true,
    });
    service.start();
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change })]);

    // It ran out during the print: emptied, filled again and fed, without a read – the values of the spool before.
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, { ...before, in_use: true });
    expect(service.list().slots[0]).toMatchObject({ unverified: true, assignment: null });
    expect(service.feedsPrint(at(0, 1))).toBe(true);

    // The third-party spool pushed in fits what the slot is set to: assigned, nothing written.
    await service.assign(at(0, 1), GREY);
    expect(calls).toEqual([]);
    // Ready without a read: the tag fields are still the old spool's, and end nothing.
    report(11, { ...before });
    report(11, { ...before });
    expect(service.list().slots[0]?.assignment).toMatchObject({ spool_id: GREY, source: 'manual' });
    expect(events.map((e) => e.kind)).toEqual(['assigned']);

    // Pulled out, it is released as ever.
    report(10, { present: false, tray_type: null, bambu: null });
    expect(events.map((e) => [e.kind, e.reason])).toEqual([
      ['assigned', null],
      ['released', 'removed'],
    ]);
  });

  it('an original Bambu spool swapped in keeps its own spool ID, and stays once the AMS has read it', async () => {
    const before = { bambu: true, tray_uuid: OTHER_UUID, tray_info_idx: 'GFA00' };
    const { service, feed, events } = await setup({ slots: [slot(0, 1, { ...before })], printActive: true });
    service.start();
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change })]);
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, { ...before, in_use: true });

    // By hand an original Bambu spool goes into no AMS slot – but this one is in it, and the print feeds from it.
    await service.assign(at(0, 1), WHITE);
    expect(service.list().slots[0]?.assignment).toMatchObject({ spool_id: WHITE, source: 'bambu' });
    report(11, { ...before });
    expect(service.list().slots[0]?.assignment?.spool_id).toBe(WHITE);

    // The print is over and the AMS reads the tag: the spool ID it shows is the one kept.
    feed.printing(false);
    report(5, { tray_type: null, bambu: null });
    report(11, { bambu: true, tray_uuid: WHITE_UUID, tray_info_idx: 'GFA00' });
    expect(service.list().slots[0]).toMatchObject({ unverified: false, assignment: { spool_id: WHITE } });
    expect(events.map((e) => [e.kind, e.reason])).toEqual([['assigned', null]]);
  });

  it('an original Bambu spool assigned so gives way when the AMS reads a third-party spool there at the boot', async () => {
    const before = { bambu: true, tray_uuid: OTHER_UUID, tray_info_idx: 'GFA00' };
    const { service, feed, events } = await setup({ slots: [slot(0, 1, { ...before })], printActive: true });
    service.start();
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change })]);
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, { ...before, in_use: true });
    await service.assign(at(0, 1), WHITE);
    report(11, { ...before });
    feed.printing(false);

    // Zeros for a moment – not ready yet, or empty for a moment – end nothing and verify nothing.
    const noTag = { bambu: false, tray_uuid: null, tag_uid: null };
    report(3, { ...noTag, tray_type: null });
    report(27, { ...noTag });
    report(10, { ...noTag });
    expect(service.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: WHITE } });

    // The printer was off and a third-party spool was swapped in; the AMS read it at the boot, before the first
    // report: ready, no tag, no read state. White has left the slot.
    report(11, { ...noTag });
    expect(service.list().slots[0]).toMatchObject({ unverified: false, assignment: null });
    expect(events.map((e) => [e.kind, e.reason])).toEqual([
      ['assigned', null],
      ['released', 'tray_changed'],
    ]);
  });

  it('a third-party spool assigned over the tag of the spool before stays when the AMS reads it at the boot', async () => {
    const before = { bambu: true, tray_uuid: OTHER_UUID, tray_info_idx: 'GFL99' };
    const { service, feed, events } = await setup({ slots: [slot(0, 1, { ...before })], printActive: true });
    service.start();
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change })]);
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, { ...before, in_use: true });
    await service.assign(at(0, 1), GREY);
    feed.printing(false);

    // Grey itself, read at the boot: verified, and it stays.
    report(11);
    expect(service.list().slots[0]).toMatchObject({ unverified: false, assignment: { spool_id: GREY } });
    expect(events.map((e) => e.kind)).toEqual(['assigned']);
  });

  it('a third-party spool assigned in a slot that held one before: no tag says anything, only a read verifies', async () => {
    const { service, feed, events } = await setup({ slots: [slot(0, 1)], printActive: true });
    service.start();
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change })]);
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, { in_use: true });
    await service.assign(at(0, 1), GREY);
    feed.printing(false);
    report(11);
    expect(service.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: GREY } });

    report(5, { tray_type: null, bambu: null });
    report(11);
    expect(service.list().slots[0]).toMatchObject({ unverified: false, assignment: { spool_id: GREY } });
    expect(events.map((e) => e.kind)).toEqual(['assigned']);
  });

  it('a third-party spool assigned so gives way once the AMS reads an original Bambu spool there', async () => {
    const { service, feed, events } = await setup({ slots: [slot(0, 1)], printActive: true });
    service.start();
    const before = { bambu: true, tray_uuid: WHITE_UUID, tray_info_idx: 'GFL99' };
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change })]);
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, { ...before, in_use: true });
    await service.assign(at(0, 1), GREY);

    feed.printing(false);
    report(5, { tray_type: null, bambu: null });
    report(11, { ...before });
    expect(events.map((e) => [e.kind, e.spool_id, e.reason])).toEqual([
      ['assigned', GREY, null],
      ['released', GREY, 'bambu_spool'],
      ['assigned', WHITE, null],
    ]);
  });

  it('says of no slot that a print feeds from it without a fresh report, and never in the replay', async () => {
    const stale = await setup({ slots: [feeding()], printActive: true });
    stale.feed.report([feeding()], false);
    expect(stale.service.feedsPrint(at(0, 0))).toBe(false);
    expect(stale.service.feedsPrint(at(0, 3))).toBe(false);

    const replay = await setup({ slots: [feeding()], printActive: true, readOnly: true });
    expect(replay.service.feedsPrint(at(0, 0))).toBe(false);
    expect(() => replay.service.requireFitsPrint(at(0, 0), PETG)).not.toThrow();
  });
});

describe('refusals of an assignment', () => {
  it('refuses without a fresh report, an unknown slot or spool, and with the app access off', async () => {
    const stale = await setup();
    stale.feed.report(SLOTS, false);
    expect((await rejection(stale.service.assign(at(0, 0), PETG))).status).toBe(503);

    const { service } = await setup();
    expect((await rejection(service.assign(at(1, 0), PETG))).status).toBe(404);
    expect(text(await rejection(service.assign(at(0, 0), 99)))).toContain('#99');
    expect((await rejection(service.assign(at(9, 0), PETG))).status).toBe(400);

    const off = await setup({ appOff: true });
    expect(text(await rejection(off.service.assign(at(0, 0), PETG)))).toContain('APP_URL');
  });
});

describe('the external holder’s reported values', () => {
  it('send the list again when the holder reports another material or filament ID, and only then', async () => {
    const { service, feed, copyLists, events } = await setup();
    service.start();
    copyLists.length = 0;
    events.length = 0;

    feed.report(SLOTS);
    expect(copyLists).toEqual([]);
    const emptied = SLOTS.map((s) => (s.ams_id === 255 ? { ...s, tray_type: null, tray_info_idx: null } : s));
    feed.report(emptied);
    expect(copyLists).toHaveLength(1);
    expect(copyLists[0]?.slots.find((s) => s.external)?.reported).toMatchObject({ tray_type: null });
    feed.report(emptied);
    expect(copyLists).toHaveLength(1);
    // A filament ID alone counts too (the bridge's own rule for an empty holder).
    feed.report(SLOTS.map((s) => (s.ams_id === 255 ? { ...s, tray_type: null } : s)));
    expect(copyLists).toHaveLength(2);
    feed.report(SLOTS);
    expect(copyLists).toHaveLength(3);
    // An AMS slot's values send nothing; a report that is not fresh, nothing.
    feed.report(SLOTS.map((s) => (s.ams_id === 0 && s.tray_id === 0 ? { ...s, tray_type: 'PETG' } : s)));
    feed.report(emptied, false);
    expect(copyLists).toHaveLength(3);
    expect(events).toEqual([]);
  });
});

describe('the holder’s spool moving to an AMS slot', () => {
  it('resets the external holder in the background, never for a move onto the holder', async () => {
    const clear = vi.fn(() => Promise.resolve({ status: 'cleared' as const, at: '2026-12-18T12:00:03Z' }));
    const { log, lines } = capturingLogger();
    const { service, events } = await setup({ clear, log });
    await service.assign(at(255, 254), PETG);
    expect(clear).not.toHaveBeenCalled();

    const moved = await service.assign(at(0, 0), PETG);
    expect(moved.slot.assignment?.spool_id).toBe(PETG);
    expect(events.at(-2)).toMatchObject({ kind: 'released', ams_id: 255, tray_id: 254, reason: 'moved' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(lines.some((line) => line.msg.includes('Reset the external holder after its spool moved'))).toBe(
      true,
    );

    // Back onto the holder: it is written with the spool, nothing to reset.
    await service.assign(at(255, 254), PETG);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('never fails a stored assignment, also when the reset throws at once', async () => {
    const clear = vi.fn((): ReturnType<PrinterControlService['clearExternalHolder']> => {
      throw new Error('synchronous');
    });
    const { log, lines } = capturingLogger();
    const { service } = await setup({ clear, log });
    await service.assign(at(255, 254), PETG);
    expect((await service.assign(at(0, 0), PETG)).slot.assignment?.spool_id).toBe(PETG);
    await new Promise((resolve) => setImmediate(resolve));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(lines.find((line) => line.msg.includes('Kept the external holder as it is'))).toMatchObject({
      reason: 'unknown',
    });
  });

  it('skips the reset when the watcher takes a Bambu spool back right after it was written to the holder', async () => {
    const clear = vi.fn(() => Promise.resolve({ status: 'cleared' as const, at: '2026-12-18T12:00:03Z' }));
    let clock = Date.parse('2026-12-18T12:00:02Z');
    // Slot 1 shows no Bambu spool yet: the White spool goes onto the holder by hand.
    const plain = SLOTS.map((s) =>
      s.ams_id === 0 && s.tray_id === 1 ? { ...s, bambu: false, tray_uuid: null, tag_uid: null } : s,
    );
    const { service, feed } = await setup({ clear, slots: plain, now: () => new Date(clock) });
    service.start();
    await service.assign(at(255, 254), WHITE);

    // Five seconds later the AMS shows it in slot 1: the watcher takes it there, the holder is left as written.
    clock += 5_000;
    feed.report(SLOTS);
    expect(service.list().slots[1]?.assignment).toMatchObject({ spool_id: WHITE, source: 'bambu' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(clear).not.toHaveBeenCalled();

    // Later than that, the same move resets the holder.
    await service.assign(at(255, 254), WHITE);
    feed.report(plain);
    clock += 11_000;
    feed.report(SLOTS);
    expect(service.list().slots[1]?.assignment).toMatchObject({ spool_id: WHITE, source: 'bambu' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('keeps the move when the reset is refused or not confirmed, and only logs it', async () => {
    const { log, lines } = capturingLogger();
    const refused = await setup({
      clear: () => Promise.reject(conflict((m) => m.slots.externalPrinting)),
      log,
    });
    await refused.service.assign(at(255, 254), PETG);
    const result = await refused.service.assign(at(0, 0), PETG);
    expect(result.slot.assignment?.spool_id).toBe(PETG);
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines.find((line) => line.msg.includes('Kept the external holder as it is'))).toMatchObject({
      spool_id: PETG,
      reason: 'conflict',
    });
    expect(refused.service.list().slots.find((slot) => slot.external)?.assignment).toBeNull();

    const ignored = await setup({
      clear: () => Promise.resolve({ status: 'not_confirmed' as const, at: null }),
    });
    await ignored.service.assign(at(255, 254), PETG);
    expect((await ignored.service.assign(at(0, 0), PETG)).slot.assignment?.spool_id).toBe(PETG);
  });
});

describe('releasing', () => {
  it('forgets the assignment and sends nothing to the printer', async () => {
    const { service, calls, events } = await setup();
    await service.assign(at(0, 0), PETG);
    calls.length = 0;

    expect(await service.release(at(0, 0))).toMatchObject({
      ams_id: 0,
      tray_id: 0,
      assignment: null,
      spool: null,
      printer_reset: null,
    });
    expect(calls).toEqual([]);
    expect(events.at(-1)).toEqual({
      kind: 'released',
      ams_id: 0,
      tray_id: 0,
      spool_id: PETG,
      source: null,
      reason: 'released',
    });
    // Again: answered as it is.
    expect((await service.release(at(0, 0))).assignment).toBeNull();
    expect((await service.release(at(255, 254))).external).toBe(true);
  });

  it('never asks the printer to reset an AMS slot', async () => {
    const clear = vi.fn(() => Promise.resolve({ status: 'cleared' as const, at: '2026-12-18T12:00:03Z' }));
    const { service } = await setup({ clear });
    await service.assign(at(0, 0), PETG);

    expect((await service.release(at(0, 0))).printer_reset).toBeNull();
    expect(clear).not.toHaveBeenCalled();
  });

  it('resets the external holder at the printer, then forgets its spool', async () => {
    let assignedDuringReset: unknown = 'not asked';
    const box: { service?: Awaited<ReturnType<typeof setup>>['service'] } = {};
    const clear = vi.fn(() => {
      assignedDuringReset = box.service?.list().slots.find((s) => s.external)?.assignment?.spool_id;
      return Promise.resolve({ status: 'cleared' as const, at: '2026-12-18T12:00:03Z' });
    });
    const { service, events } = await setup({ clear });
    box.service = service;
    await service.assign(at(255, 254), PETG);

    const released = await service.release(at(255, 254));
    expect(clear).toHaveBeenCalledTimes(1);
    // The reset comes first: a refusal keeps the assignment.
    expect(assignedDuringReset).toBe(PETG);
    expect(released).toMatchObject({
      external: true,
      assignment: null,
      printer_reset: { status: 'cleared', at: '2026-12-18T12:00:03Z' },
    });
    expect(events.at(-1)).toMatchObject({ kind: 'released', ams_id: 255, tray_id: 254, reason: 'released' });
    // Without an assignment too: the way out for a holder that still shows what an assignment wrote.
    expect((await service.release(at(255, 254))).printer_reset?.status).toBe('cleared');
    expect(clear).toHaveBeenCalledTimes(2);
  });

  it('keeps the external holder assigned when the reset is refused (it feeds, a print may load it)', async () => {
    const clear = vi.fn(() => Promise.reject(conflict((m) => m.slots.externalPrinting)));
    const { service, events } = await setup({ clear });
    await service.assign(at(255, 254), PETG);
    const before = events.length;

    const error = await rejection(service.release(at(255, 254)));
    expect(error.status).toBe(409);
    expect(text(error)).toContain('after the print');
    expect(service.list().slots.find((s) => s.external)?.assignment?.spool_id).toBe(PETG);
    expect(events.length).toBe(before);
  });

  it('keeps the external holder assigned in the seconds after a reconnect (awaiting_slots), for a retry', async () => {
    const clear = vi.fn(() => Promise.reject(slotsAwaitedError()));
    const { service, events } = await setup({ clear });
    await service.assign(at(255, 254), PETG);
    const before = events.length;

    const error = await rejection(service.release(at(255, 254)));
    expect(error.status).toBe(503);
    expect(error.details?.[0]?.path).toBe('slots.awaiting_slots');
    expect(service.list().slots.find((s) => s.external)?.assignment?.spool_id).toBe(PETG);
    expect(events.length).toBe(before);
  });

  it('forgets the external holder’s spool when the printer cannot be reached or does not show it empty', async () => {
    const { log, lines } = capturingLogger();
    const unreachable = await setup({ log });
    await unreachable.service.assign(at(255, 254), PETG);
    expect(await unreachable.service.release(at(255, 254))).toMatchObject({
      assignment: null,
      printer_reset: { status: 'not_sent', at: null },
    });
    expect(lines.some((line) => line.msg.includes('without resetting it'))).toBe(true);

    const ignored = await setup({
      clear: () => Promise.resolve({ status: 'not_confirmed' as const, at: null }),
    });
    await ignored.service.assign(at(255, 254), PETG);
    expect(await ignored.service.release(at(255, 254))).toMatchObject({
      assignment: null,
      printer_reset: { status: 'not_confirmed', at: null },
    });
  });

  it('refuses a slot that is neither reported nor assigned', async () => {
    const { service } = await setup();

    expect((await rejection(() => service.release(at(1, 2)))).status).toBe(404);
    expect((await rejection(() => service.release(at(0, 9)))).status).toBe(400);
  });
});

describe('the watcher', () => {
  it('assigns a known Bambu spool at the start and releases an emptied slot on a fresh report only', async () => {
    const { service, feed, events } = await setup();
    service.start();
    expect(service.list().slots[1]?.assignment).toMatchObject({ spool_id: WHITE, source: 'bambu' });
    await service.assign(at(0, 0), PETG);
    await service.assign(at(255, 254), GREY);
    events.length = 0;

    const emptied = SLOTS.map((s) =>
      s.ams_id === 0 && s.tray_id < 2 ? { ...s, present: false, state: 10, bambu: null, tray_uuid: null } : s,
    );
    // Not fresh: nothing happens.
    feed.report(emptied, false);
    expect(events).toEqual([]);
    // Unknown presence keeps the assignment; the external holder is never released.
    feed.report(SLOTS.map((s) => ({ ...s, present: null })));
    feed.report(SLOTS.map((s) => (s.ams_id === 255 ? { ...s, present: false } : s)));
    expect(events).toEqual([]);

    feed.report(emptied);
    expect(events.map((e) => [e.kind, e.tray_id, e.spool_id, e.reason])).toEqual([
      ['released', 0, PETG, 'removed'],
      ['released', 1, WHITE, 'removed'],
    ]);
    expect(service.list().slots.map((s) => s.assignment?.spool_id ?? null)).toEqual([
      null,
      null,
      null,
      null,
      GREY,
    ]);
    service.stop();
    expect(feed.listeners.size).toBe(0);
  });

  it('releases a slot that now shows a Bambu spool, and assigns that spool when the copy knows it', async () => {
    const { service, feed, events } = await setup({ slots: [slot(0, 0), slot(255, 254)] });
    service.start();
    await service.assign(at(0, 0), PETG);
    events.length = 0;

    feed.report([slot(0, 0, { bambu: true, tray_uuid: WHITE_UUID }), slot(255, 254)]);

    expect(events.map((e) => [e.kind, e.spool_id, e.source, e.reason])).toEqual([
      ['released', PETG, null, 'bambu_spool'],
      ['assigned', WHITE, 'bambu', null],
    ]);
  });

  it('releases a Bambu slot whose spool ID changed, and moves a Bambu spool to the slot it is in now', async () => {
    const { service, feed, events } = await setup({
      slots: [slot(0, 0, { bambu: true, tray_uuid: WHITE_UUID })],
    });
    service.start();
    events.length = 0;

    feed.report([slot(0, 0, { bambu: true, tray_uuid: OTHER_UUID })]);
    expect(events.map((e) => [e.kind, e.reason])).toEqual([['released', 'tray_changed']]);

    feed.report([slot(0, 0, { bambu: true, tray_uuid: WHITE_UUID })]);
    events.length = 0;
    // Pulled from slot 0 and pushed into slot 1 between two reports: slot 0 still shows it, slot 1 too.
    feed.report([
      slot(0, 0, { bambu: true, tray_uuid: WHITE_UUID }),
      slot(0, 1, { bambu: true, tray_uuid: WHITE_UUID }),
    ]);
    expect(events).toEqual([]);
    feed.report([
      slot(0, 0, { present: false, bambu: null }),
      slot(0, 1, { bambu: true, tray_uuid: WHITE_UUID }),
    ]);
    expect(events.map((e) => [e.kind, e.tray_id, e.reason])).toEqual([
      ['released', 0, 'removed'],
      ['assigned', 1, null],
    ]);
  });

  it('trusts no stale Bambu values in a slot filled again without a read (print-external 00:15:04–00:15:14)', async () => {
    // Empty when the bridge starts: it never saw the spool before, so no tag the slot shows clears the mark.
    const { service, feed, events } = await setup({ slots: [emptySlot(), slot(255, 254)] });
    service.start();
    const stale = { bambu: true, tray_uuid: WHITE_UUID, tag_uid: '1122334455667788' };
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change }), slot(255, 254)]);
    const slot1 = () => service.list().slots[0];

    // Emptied, then filled again during a print: 10 → 3 → 27 → 11, the old spool's values and no read state.
    report(10, { present: false, tray_type: null, bambu: null });
    report(3, { tray_type: null, bambu: null });
    report(27, { ...stale });
    report(11, { ...stale });
    expect(events).toEqual([]);
    expect(slot1()).toMatchObject({ unverified: true, unknown_bambu_spool: false, assignment: null });

    // Nor by hand: its spool ID proves nothing until the tag is read again.
    const refused = await rejection(service.assign(at(0, 1), WHITE));
    expect(refused.status).toBe(409);
    expect(text(refused)).toContain('Re-read the tag');

    // The same with a spool ID the copy does not know: no offer to create it either.
    report(11, { bambu: true, tray_uuid: OTHER_UUID });
    expect(slot1()).toMatchObject({ unverified: true, unknown_bambu_spool: false });

    // A read (5 reading, then ready): now the values are the spool's.
    report(5, { tray_type: null, bambu: null });
    expect(slot1()?.unverified).toBe(false);
    report(11, { ...stale });
    expect(events.map((e) => [e.kind, e.spool_id, e.source])).toEqual([['assigned', WHITE, 'bambu']]);
    expect(slot1()).toMatchObject({ unverified: false, assignment: { spool_id: WHITE } });
  });

  it('counts a slot never seen empty as read, and never marks the external holder', async () => {
    const { service, feed } = await setup({ slots: [slot(0, 1, { bambu: true, tray_uuid: OTHER_UUID })] });
    service.start();
    feed.report([slot(0, 1, { bambu: true, tray_uuid: OTHER_UUID }), slot(255, 254, { present: false })]);

    expect(service.list().slots.map((s) => [s.tray_id, s.unverified, s.unknown_bambu_spool])).toEqual([
      [1, false, true],
      [254, false, false],
    ]);
  });

  it('logs assignments and releases', async () => {
    const { log, lines } = capturingLogger();
    const { service } = await setup({ log });
    await service.assign(at(0, 0), PETG);
    await service.release(at(0, 0));

    expect(lines.map((line) => [line.msg, line.spool_id, line.reason ?? line.source])).toEqual([
      ['Assigned a spool to a slot', PETG, 'manual'],
      ['Released the spool of a slot', PETG, 'released'],
    ]);
  });
});

describe('the feed check and the re-read', () => {
  it('keeps a third-party slot’s assignment through a re-read: 5 → 27 → 11', async () => {
    const { service, feed, events, control } = await setup();
    service.start();
    await service.assign(at(0, 0), PETG);
    events.length = 0;
    const others = SLOTS.slice(1);
    control.rereadSlot = reread(
      () => {
        feed.report([slot(0, 0, { state: 5, reading: true, tray_type: null, bambu: null }), ...others]);
        feed.report([slot(0, 0, { state: 27 }), ...others]);
        feed.report([slot(0, 0), ...others]);
      },
      () => slot(0, 0),
    );

    const result = await service.reread(at(0, 0));
    expect(result).toMatchObject({
      started_at: '2026-12-18T12:00:03Z',
      finished_at: '2026-12-18T12:00:25Z',
      slot: { ams_id: 0, tray_id: 0, unverified: false, assignment: { spool_id: PETG, source: 'manual' } },
    });
    expect(events).toEqual([]);
  });

  it('keeps a Bambu spool’s assignment through a re-read, its tag fields zeros for a moment', async () => {
    const { service, feed, events, control } = await setup();
    service.start();
    expect(service.list().slots[1]?.assignment).toMatchObject({ spool_id: WHITE, source: 'bambu' });
    events.length = 0;
    const white = SLOTS[1] as SlotDetail;
    const rest = (one: SlotDetail) => [SLOTS[0] as SlotDetail, one, ...SLOTS.slice(2)];
    control.rereadSlot = reread(
      () => {
        feed.report(rest({ ...white, state: 5, reading: true, bambu: null, tray_uuid: null, tag_uid: null }));
        feed.report(rest({ ...white, state: 27, remain: -1 }));
        feed.report(rest({ ...white, remain: 69 }));
      },
      () => ({ ...white, remain: 69 }),
    );

    const result = await service.reread(at(0, 1));
    expect(result.slot).toMatchObject({
      unverified: false,
      assignment: { spool_id: WHITE },
      reported: { bambu: true, tray_uuid: WHITE_UUID, remain_percent: 69 },
    });
    expect(events).toEqual([]);
  });

  it('verifies an unverified slot and assigns the Bambu spool the copy knows', async () => {
    const { service, feed, events, control } = await setup({ slots: [emptySlot(), slot(255, 254)] });
    service.start();
    const stale = { bambu: true, tray_uuid: WHITE_UUID, tag_uid: '1122334455667788' };
    const report = (state: number, change: Partial<SlotDetail> = {}) =>
      feed.report([slot(0, 1, { state, ...change }), slot(255, 254)]);
    // Filled again during a print, without a read: unverified.
    report(10, { present: false, tray_type: null, bambu: null });
    report(27, stale);
    report(11, stale);
    expect(service.list().slots[0]).toMatchObject({ unverified: true, assignment: null });

    control.rereadSlot = reread(
      () => {
        report(1, { tray_type: null, bambu: null });
        report(21, { reading: true, tray_type: null, bambu: null });
        report(27, stale);
        report(11, stale);
      },
      () => slot(0, 1, stale),
    );
    const result = await service.reread(at(0, 1));

    expect(result.slot).toMatchObject({
      unverified: false,
      assignment: { spool_id: WHITE, source: 'bambu' },
    });
    expect(events.map((e) => [e.kind, e.spool_id, e.source])).toEqual([['assigned', WHITE, 'bambu']]);
  });

  it('counts a confirmed re-read as read even when the watcher missed its reports', async () => {
    const { service, feed, control } = await setup({ slots: [slot(0, 1), slot(255, 254)] });
    service.start();
    const stale = { bambu: true, tray_uuid: WHITE_UUID };
    feed.report([slot(0, 1, { state: 10, present: false, tray_type: null, bambu: null }), slot(255, 254)]);
    feed.report([slot(0, 1, stale), slot(255, 254)]);
    control.rereadSlot = reread(
      () => feed.replace([slot(0, 1, stale), slot(255, 254)]),
      () => slot(0, 1, stale),
    );

    expect((await service.reread(at(0, 1))).slot).toMatchObject({
      unverified: false,
      assignment: { spool_id: WHITE },
    });
  });

  it('passes the feed check through and answers with the slot; refuses the external holder first', async () => {
    const { service, control } = await setup();
    const checked: unknown[] = [];
    control.checkSlotFeed = async (address) => {
      checked.push(address);
      return { moved_at: '2026-12-18T12:00:03Z', finished_at: '2026-12-18T12:00:05Z' };
    };

    expect(await service.checkFeed(at(0, 0))).toMatchObject({
      moved_at: '2026-12-18T12:00:03Z',
      slot: { ams_id: 0, tray_id: 0, present: true },
    });
    expect(checked).toEqual([{ amsId: 0, trayId: 0 }]);
    expect((await rejection(service.checkFeed(at(255, 254)))).status).toBe(400);
    expect((await rejection(service.reread(at(255, 254)))).status).toBe(400);
    // The read-only control (the fake's default) refuses the re-read itself.
    expect((await rejection(service.reread(at(0, 0)))).status).toBe(503);
  });
});

describe('the K profiles for the start (AP-33 step 3)', () => {
  it('names every slot with a spool the bridge wrote, its K profile and filament ID – never a Bambu spool', async () => {
    const { service } = await setup({
      answer: (input) =>
        Promise.resolve(
          input.amsId === 255
            ? { ...written, k_profile: { status: 'failed', cali_idx: null, name: null, reason: null } }
            : written,
        ),
    });
    service.start();
    await service.assign(at(0, 0), PETG);
    await service.assign(at(255, 254), GREY);
    // The watcher assigned the known Bambu spool of slot 1 by itself.
    expect(service.list().slots[1]?.assignment?.source).toBe('bambu');

    expect(service.assignedProfiles()).toEqual([
      // The nozzle the choice was made for is kept with it.
      { amsId: 0, trayId: 0, caliIdx: 1, caliNozzle: 0.4, filamentId: 'GFG99' },
      // The external holder's K step failed: no choice kept, and no nozzle; the start chooses again.
      { amsId: 255, trayId: 254, caliIdx: null, caliNozzle: null, filamentId: 'GFL99' },
    ]);
  });

  it('names no filament ID for a spool the copy no longer has, and nothing in the replay', async () => {
    const { service, db, spools } = await setup();
    await service.assign(at(0, 0), PETG);
    db.run('DELETE FROM spool_copy WHERE app_id = ?', PETG);
    expect(spools.find(PETG)).toBeNull();
    expect(service.assignedProfiles()).toEqual([
      { amsId: 0, trayId: 0, caliIdx: 1, caliNozzle: 0.4, filamentId: null },
    ]);

    expect((await setup({ readOnly: true })).service.assignedProfiles()).toEqual([]);
  });

  it('keeps the K profile a start chose again, for a written slot only', async () => {
    const { service } = await setup();
    service.start();
    await service.assign(at(0, 0), PETG);
    service.keepKProfile({ amsId: 0, trayId: 0 }, 5, 0.6);
    expect(service.assignedProfiles()).toEqual([
      { amsId: 0, trayId: 0, caliIdx: 5, caliNozzle: 0.6, filamentId: 'GFG99' },
    ]);
    expect(service.list().slots[0]?.assignment?.cali_idx).toBe(5);
    // The known Bambu spool of slot 1 (assigned by the watcher) and a slot without a spool take nothing.
    service.keepKProfile({ amsId: 0, trayId: 1 }, 7, 0.4);
    service.keepKProfile({ amsId: 0, trayId: 3 }, 7, 0.4);
    expect(service.list().slots[1]?.assignment).toMatchObject({ source: 'bambu', cali_idx: null });
    expect(service.list().slots[3]?.assignment ?? null).toBeNull();
  });

  it('keeps the nozzle with the choice across a restart, and knows none for a row from before it', async () => {
    const first = await setup();
    await first.service.assign(at(0, 0), PETG);
    first.service.keepKProfile({ amsId: 0, trayId: 0 }, 4, 0.6);
    // A restart: a new service over the same database.
    const restarted = await setup({ db: first.db });
    expect(restarted.service.assignedProfiles()).toEqual([
      { amsId: 0, trayId: 0, caliIdx: 4, caliNozzle: 0.6, filamentId: 'GFG99' },
    ]);
    // A row written before migration 0018 has no nozzle (the column's NULL).
    first.db.run('UPDATE slot_assignment SET cali_nozzle = NULL');
    expect((await setup({ db: first.db })).service.assignedProfiles()).toMatchObject([
      { caliIdx: 4, caliNozzle: null },
    ]);
  });

  it('keeps no nozzle for a choice that failed', async () => {
    const failed = await setup({
      answer: () =>
        Promise.resolve({
          ...written,
          k_profile: { status: 'failed', cali_idx: null, name: null, reason: null },
        }),
    });
    await failed.service.assign(at(0, 0), PETG);
    expect(failed.service.assignedProfiles()).toMatchObject([{ caliIdx: null, caliNozzle: null }]);
  });
});

describe('read-only (the replay)', () => {
  it('refuses assigning and releasing with 503 and does not watch', async () => {
    const { service, feed, calls, events } = await setup({ readOnly: true });
    service.start();

    for (const attempt of [() => service.assign(at(0, 0), PETG), () => service.release(at(0, 0))]) {
      const error = await rejection(attempt);
      expect(error.status).toBe(503);
      expect(text(error)).toContain('replayed recording');
    }
    expect(feed.listeners.size).toBe(0);
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
    // The list is still there; the known Bambu spool of slot 1 was not assigned.
    expect(service.list().slots[1]?.assignment).toBeNull();
  });
});

describe('a restart', () => {
  it('keeps the assignments in the database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-slots-'));
    dirs.push(dir);
    const file = join(dir, 'bridge.sqlite');
    const first = await setup({ db: openDatabase(file) });
    await first.service.assign(at(0, 0), PETG);
    await first.service.assign(at(0, 1), WHITE);
    first.db.close();

    const second = await setup({ db: openDatabase(file) });
    expect(second.service.list().slots.map((s) => s.assignment?.spool_id ?? null)).toEqual([
      PETG,
      WHITE,
      null,
      null,
      null,
    ]);
    second.db.close();
  });

  it('lists an assignment whose spool left the copy without the spool', async () => {
    const { service, fake, spools } = await setup();
    await service.assign(at(0, 0), PETG);
    fake.controls.remove(PETG);
    await spools.refresh({ after: true });

    expect(service.list().slots[0]).toMatchObject({ assignment: { spool_id: PETG }, spool: null });
  });
});

describe('the OrcaSlicer preset per slot', () => {
  // The fake app's presets: White 'Bambu PLA Basic @BBL P2S', PETG 'eSUN PETG @BBL P2S', Grey none.
  const presets = (service: Awaited<ReturnType<typeof setup>>['service']) => {
    const lookup = service.slicerPresets();
    return SLOTS.map((s) => lookup(s.ams_id, s.tray_id));
  };
  /** The slots once PETG was written to slot 0 and the holder: the report shows the written material. */
  const WRITTEN = SLOTS.map((s) =>
    (s.ams_id === 0 && s.tray_id === 0) || s.ams_id === 255 ? { ...s, tray_type: 'PETG' } : s,
  );
  /** The slots with one slot's reported values changed. */
  const changed = (base: SlotDetail[], amsId: number, change: Partial<SlotDetail>) =>
    base.map((s) => (s.ams_id === amsId && (amsId === 255 || s.tray_id === 0) ? { ...s, ...change } : s));

  it('names the preset of the spool assigned to each slot, and none for a slot without one', async () => {
    const { service } = await setup({ slots: changed(WRITTEN, 255, { tray_type: 'PLA' }) });
    service.start(); // assigns the White Bambu spool to slot 1 by its spool ID
    await service.assign(at(0, 0), PETG);
    await service.assign(at(255, 254), GREY);

    expect(presets(service)).toEqual([
      'eSUN PETG @BBL P2S',
      'Bambu PLA Basic @BBL P2S',
      null, // an unknown Bambu spool: no assignment
      null, // empty
      null, // Grey's type names no preset
    ]);
  });

  it('names none after the release, for an emptied slot, without fresh values and in the replay', async () => {
    const { service, feed, db } = await setup({ slots: WRITTEN });
    await service.assign(at(0, 0), PETG);
    expect(presets(service)[0]).toBe('eSUN PETG @BBL P2S');

    // The values are not the printer's now: an old name could be a spool's that left meanwhile.
    feed.report(WRITTEN, false);
    expect(service.freshness().fresh).toBe(false);
    expect(presets(service)[0]).toBeNull();
    // A fresh report shows the slot empty before the watcher released it (it is not started here).
    feed.report(changed(WRITTEN, 0, { present: false, state: 10 }));
    expect(presets(service)[0]).toBeNull();
    feed.report(WRITTEN);
    expect(presets(service)[0]).toBe('eSUN PETG @BBL P2S');
    await service.release(at(0, 0));
    expect(presets(service)[0]).toBeNull();

    // The replay of a recording over the same database: its slots are no printer's now.
    await service.assign(at(0, 0), PETG);
    const replay = await setup({ db, readOnly: true });
    expect(presets(replay.service)[0]).toBeNull();
  });

  it('names the external holder unless it is known empty: it has no sensor', async () => {
    const { service, feed } = await setup({ slots: WRITTEN });
    await service.assign(at(255, 254), PETG);
    expect(presets(service)[4]).toBe('eSUN PETG @BBL P2S'); // presence unknown, as the P2S reports it
    feed.report(changed(WRITTEN, 255, { present: false }));
    expect(presets(service)[4]).toBeNull();
  });

  it("names none where the slot reports another material than the spool's, or either is unknown", async () => {
    const { service, feed, fake, spools } = await setup({ slots: WRITTEN });
    await service.assign(at(0, 0), PETG);
    await service.assign(at(255, 254), WHITE); // the external holder takes an original Bambu spool by hand

    // A stale holder assignment: no report ends it, and while the holder feeds PETG a PLA name would reach the
    // slicer as the bridge's choice.
    feed.report(changed(WRITTEN, 255, { present: true }));
    expect(presets(service)[4]).toBeNull();
    feed.report(changed(WRITTEN, 255, { present: true, tray_type: 'PLA' }));
    expect(presets(service)[4]).toBe('Bambu PLA Basic @BBL P2S');
    feed.report(changed(WRITTEN, 255, { tray_type: null }));
    expect(presets(service)[4]).toBeNull();

    // An AMS slot: compared as the pre-flight compares them (case and spaces do not count).
    feed.report(changed(WRITTEN, 0, { tray_type: 'PLA' }));
    expect(presets(service)[0]).toBeNull();
    feed.report(changed(WRITTEN, 0, { tray_type: ' petg ' }));
    expect(presets(service)[0]).toBe('eSUN PETG @BBL P2S');
    feed.report(changed(WRITTEN, 0, { tray_type: null }));
    expect(presets(service)[0]).toBeNull();

    // The spool's material unknown in the copy.
    feed.report(WRITTEN);
    fake.controls.edit(PETG, { attributes: { farbe_name: 'Black' } });
    await spools.refresh({ after: true });
    expect(spools.find(PETG)?.material).toBeNull();
    expect(presets(service)[0]).toBeNull();
  });

  it('follows a name changed in the app at the next refresh, and an app without the field names none', async () => {
    const { service, fake, spools } = await setup({ slots: WRITTEN });
    await service.assign(at(0, 0), PETG);

    // A property of the spool's category in the app: the item's updated_at stays.
    const before = fake.controls.items().find((item) => item.id === PETG)?.updated_at;
    fake.controls.setSlicerPreset(PETG, 'eSUN PETG+ @BBL P2S');
    expect(fake.controls.items().find((item) => item.id === PETG)?.updated_at).toBe(before);
    expect(presets(service)[0]).toBe('eSUN PETG @BBL P2S');
    await spools.refresh({ after: true });
    expect(presets(service)[0]).toBe('eSUN PETG+ @BBL P2S');

    fake.controls.setSlicerPresetField(false); // an app of v1.9.0
    await spools.refresh({ after: true });
    expect(presets(service)[0]).toBeNull();
    expect(spools.find(PETG)).toMatchObject({ name: 'PETG Black', slicer_preset: null });
  });
});

describe('what is left on the spools in the slots (to-do preflight-spool-remaining)', () => {
  const WRITTEN = SLOTS.map((s) =>
    (s.ams_id === 0 && s.tray_id === 0) || s.ams_id === 255 ? { ...s, tray_type: 'PETG' } : s,
  );

  it('gives the copy weight of each assigned spool by the rules of the presets, and none for 0 g', async () => {
    const { service, feed, fake, spools } = await setup({ slots: WRITTEN });
    await service.assign(at(0, 0), PETG);
    await service.assign(at(255, 254), PETG);
    fake.controls.edit(PETG, { quantity: 427 });
    await spools.refresh({ after: true });
    // PETG sits in one slot at most: the second assignment moved it to the holder.
    // With the spool's colour from the app (the pre-flight's `spool_color_mismatch`).
    const black = service.list().slots.find((s) => s.external)?.spool?.color_hex;
    expect(black).toMatch(/^#/);
    expect(service.spoolRemaining()).toEqual([
      { target: { kind: 'external' }, remaining_grams: 427, color_hex: black },
    ]);

    await service.assign(at(0, 0), PETG);
    expect(service.spoolRemaining()).toEqual([
      { target: { kind: 'ams', unit: 0, slot: 0 }, remaining_grams: 427, color_hex: black },
    ]);

    // Not fresh, or the slot reports another material: nothing is known of the slot's spool.
    feed.report(WRITTEN, false);
    expect(service.spoolRemaining()).toEqual([]);
    feed.report(WRITTEN.map((s) => (s.ams_id === 0 && s.tray_id === 0 ? { ...s, tray_type: 'PLA' } : s)));
    expect(service.spoolRemaining()).toEqual([]);
    feed.report(WRITTEN);

    // 0 g on a loaded spool is a spool entered without a weight: unknown, no weight.
    fake.controls.edit(PETG, { quantity: 0 });
    await spools.refresh({ after: true });
    expect(service.spoolRemaining()).toEqual([]);
  });
});

describe('where the spools are (to-do slicing-spool-slot-at-release)', () => {
  const places = (service: Awaited<ReturnType<typeof setup>>['service']) =>
    service.spoolPlaces().map((place) => [place.spool_id, place.target, place.read]);
  const A = (trayId: number) => ({ kind: 'ams', unit: 0, slot: trayId });
  const empty = (trayId: number) =>
    slot(0, trayId, { state: 10, present: false, tray_type: null, bambu: null });
  const white = (trayId: number, change: Partial<SlotDetail> = {}) =>
    slot(0, trayId, { bambu: true, tray_uuid: WHITE_UUID, tag_uid: '1122334455667788', ...change });

  it('names each assigned spool with its slot, as the inventory names it', async () => {
    const { service } = await setup();
    service.start();
    await service.assign(at(0, 0), PETG);
    expect(places(service)).toEqual([
      [PETG, A(0), true],
      [WHITE, A(1), true],
    ]);
    const { name, code } = service.list().slots[0]!.spool!;
    expect(service.spoolPlaces()[0]).toMatchObject({ name, code: code ?? null });
    await service.assign(at(255, 254), PETG);
    expect(places(service)).toEqual([
      [WHITE, A(1), true],
      [PETG, { kind: 'external' }, true],
    ]);
    service.stop();
  });

  it('knows no place of a spool that was pulled out, and of one put back only once it is assigned', async () => {
    const { service, feed } = await setup();
    service.start();
    await service.assign(at(0, 0), PETG);
    feed.report([empty(0), ...SLOTS.slice(1)]);
    expect(places(service)).toEqual([[WHITE, A(1), true]]);
    feed.report([slot(0, 0, { state: 1 }), ...SLOTS.slice(1)]);
    feed.report(SLOTS);
    expect(places(service)).toEqual([[WHITE, A(1), true]]);
    service.stop();
  });

  it('believes a person who says what is in a slot the AMS has not read since it was empty', async () => {
    const { service, feed } = await setup();
    service.start();
    feed.report([empty(0), ...SLOTS.slice(1)]);
    // Filled again without a read: nobody knows with what.
    feed.report(SLOTS);
    expect(places(service)).toEqual([[WHITE, A(1), true]]);
    // The assignment came after the slot was empty, which ends every one before it.
    await service.assign(at(0, 0), PETG);
    expect(service.list().slots[0]).toMatchObject({ unverified: true, assignment: { spool_id: PETG } });
    expect(places(service)).toEqual([
      [PETG, A(0), true],
      [WHITE, A(1), true],
    ]);
    // Out again: it is in no slot, and what comes next is not it.
    feed.report([empty(0), ...SLOTS.slice(1)]);
    feed.report(SLOTS);
    expect(places(service)).toEqual([[WHITE, A(1), true]]);
    service.stop();
  });

  it('has the place of the new spool after a run-out, which a person put into the same slot during the print', async () => {
    const { service, feed } = await setup({
      slots: [slot(0, 0, { state: 27, in_use: true })],
      printActive: true,
    });
    service.start();
    feed.report([empty(0)]);
    feed.report([slot(0, 0, { in_use: true })]);
    await service.assign(at(0, 0), GREY);
    feed.printing(false);
    feed.report([slot(0, 0)]);
    expect(places(service)).toEqual([[GREY, A(0), true]]);
    service.stop();
  });

  it('names a Bambu spool put back during a print as not certain, not as missing', async () => {
    const { service, feed } = await setup({ slots: [white(0)], printActive: true });
    service.start();
    feed.report([white(0)]);
    feed.report([empty(0)]);
    expect(places(service)).toEqual([]);
    // The slot shows the tag of the spool before it, whatever was put in.
    feed.report([white(0)]);
    expect(places(service)).toEqual([[WHITE, A(0), false]]);
    // The AMS reads it: certain.
    feed.report([white(0, { state: 5, reading: true })]);
    feed.report([white(0)]);
    expect(places(service)).toEqual([[WHITE, A(0), true]]);
    service.stop();
  });

  it('takes a tag that was not read for no second place, nor for the spool a person says is there', async () => {
    const { service, feed } = await setup({ slots: [white(0), slot(0, 1)], printActive: true });
    service.start();
    feed.report([white(0), slot(0, 1)]);
    feed.report([empty(0), slot(0, 1)]);
    // Read in slot 1; slot 0, filled with another spool, still shows the tag of before.
    feed.report([white(0), white(1, { state: 5, reading: true })]);
    feed.report([white(0), white(1)]);
    expect(places(service).filter(([id]) => id === WHITE)).toEqual([[WHITE, A(1), true]]);
    service.stop();

    const other = await setup({ slots: [white(0, { in_use: true })], printActive: true });
    other.service.start();
    other.feed.report([white(0, { in_use: true })]);
    other.feed.report([empty(0)]);
    other.feed.report([white(0, { in_use: true, tray_info_idx: 'GFL99' })]);
    await other.service.assign(at(0, 0), GREY);
    expect(places(other.service)).toEqual([[GREY, A(0), true]]);
    other.service.stop();
  });

  it('does not take the external holder for a certain place: it has no sensor', async () => {
    const holder = slot(255, 254);
    const { service, feed } = await setup({ slots: [white(0), holder] });
    service.start();
    feed.report([white(0), holder]);
    feed.report([empty(0), holder]);
    await service.assign(at(255, 254), WHITE);
    expect(places(service)).toEqual([[WHITE, { kind: 'external' }, true]]);
    // Taken off the holder and put back into slot 0 during a print: no read, and nothing tells the holder.
    feed.printing(true);
    feed.report([white(0), holder]);
    expect(places(service)).toEqual([
      [WHITE, { kind: 'external' }, true],
      [WHITE, A(0), false],
    ]);
    // The way out: the AMS reads the slot, and the spool leaves the holder.
    feed.printing(false);
    feed.report([white(0, { state: 5, reading: true }), holder]);
    feed.report([white(0), holder]);
    expect(places(service)).toEqual([[WHITE, A(0), true]]);
    service.stop();
  });

  it('assigns nothing when the slot was empty while it was being written', async () => {
    let finish: (() => void) | undefined;
    const { service, feed, events } = await setup({
      slots: [slot(0, 0), slot(0, 1)],
      answer: () => new Promise((resolve) => (finish = () => resolve(written))),
    });
    service.start();
    const assigning = async (during: () => void) => {
      finish = undefined;
      const result = service.assign(at(0, 0), GREY);
      result.catch(() => {});
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      during();
      finish!();
      return result;
    };
    // Another spool came into the slot meanwhile.
    const error = await rejection(
      assigning(() => {
        feed.report([empty(0), slot(0, 1)]);
        feed.report([slot(0, 0), slot(0, 1)]);
      }),
    );
    expect(error.status).toBe(409);
    expect(text(error)).toContain('assign it again');
    expect(places(service)).toEqual([]);
    expect(events).toEqual([]);
    // Another slot does not matter; and the second try goes through.
    await assigning(() => feed.report([slot(0, 0), empty(1)]));
    expect(places(service)).toEqual([[GREY, A(0), true]]);
    service.stop();
  });

  it('gives both slots of a Bambu spool that two slots show, and never the one its assignment is about to leave', async () => {
    const { service, feed } = await setup();
    service.start();
    // Between pulling and pushing, two slots show its tag.
    feed.report([white(0), ...SLOTS.slice(1)]);
    expect(places(service)).toEqual([
      [WHITE, A(1), true],
      [WHITE, A(0), true],
    ]);
    // The watcher has not seen this report yet: slot 1 shows another tag, so the spool is not there any more.
    feed.replace([white(0), white(1, { tray_uuid: OTHER_UUID }), ...SLOTS.slice(2)]);
    expect(places(service)).toEqual([[WHITE, A(0), true]]);
    // Not by a tag of a slot that is being read.
    feed.replace([white(0, { state: 5, reading: true }), white(1, { tray_uuid: OTHER_UUID })]);
    expect(places(service)).toEqual([]);
    service.stop();
  });

  it('keeps what was last known while the printer is off, and knows nothing before the first report or in a replay', async () => {
    const { service, feed, db } = await setup();
    service.start();
    feed.report(SLOTS, false);
    expect(places(service)).toEqual([[WHITE, A(1), true]]);
    service.stop();
    expect(places((await setup({ db, readOnly: true })).service)).toEqual([]);
    expect(places((await setup({ slots: null })).service)).toEqual([]);
  });
});

describe('the copy behind the slots (to-do spool-copy-stale-weight)', () => {
  const quantityIn = (service: Awaited<ReturnType<typeof setup>>['service'], trayId: number) =>
    service.list().slots.find((s) => s.ams_id === 0 && s.tray_id === trayId)?.spool?.quantity_g;

  it('refreshes the copy on an assignment, so a spool weighed in the app since shows its new weight', async () => {
    const { service, fake, copyLists } = await setup();
    service.start();
    // Weighed in the app after the last refresh: the copy still has the old weight.
    fake.controls.edit(PETG, { quantity: 427 });
    await service.assign(at(0, 0), PETG);
    await vi.waitFor(() => expect(quantityIn(service, 0)).toBe(427));
    // The list went out again with the new weight, for the panel.
    expect(copyLists.at(-1)?.slots.find((s) => s.tray_id === 0)?.spool?.quantity_g).toBe(427);
    service.stop();
  });

  it('refreshes the copy when the watcher assigns an original Bambu spool by its spool ID', async () => {
    const { service, fake } = await setup();
    fake.controls.edit(WHITE, { quantity: 312 });
    // The first report shows the White Bambu spool: the watcher assigns it.
    service.start();
    expect(service.list().slots[1]?.assignment).toMatchObject({ spool_id: WHITE, source: 'bambu' });
    await vi.waitFor(() => expect(quantityIn(service, 1)).toBe(312));
    service.stop();
  });

  it('sends the list again on every change of the copy while a slot holds a spool, and only while started', async () => {
    const { service, spools, fake, copyLists } = await setup({ slots: SLOTS.filter((s) => s.tray_id !== 1) });
    service.start();
    // No assignment: a refresh says nothing.
    await spools.refresh();
    expect(copyLists).toEqual([]);

    await service.assign(at(0, 0), PETG);
    await vi.waitFor(() => expect(spools.state().refreshing).toBe(false));
    // The fresh read after the assignment found the copy as it was: nothing to send again.
    expect(copyLists).toEqual([]);
    // The periodic refresh brings a new weight: the list goes out with it.
    fake.controls.edit(PETG, { quantity: 500 });
    await spools.refresh({ after: true });
    expect(copyLists.map((list) => list.slots.find((s) => s.tray_id === 0)?.spool?.quantity_g)).toEqual([
      500,
    ]);
    // A refresh that changes nothing sends nothing.
    await spools.refresh();
    expect(copyLists).toHaveLength(1);

    service.stop();
    copyLists.length = 0;
    await spools.refresh();
    expect(copyLists).toEqual([]);
  });

  it('answers the list from the copy at once and sends it again once a fresh read brings new data', async () => {
    const { service, fake, spools, copyLists } = await setup();
    service.start();
    await service.assign(at(0, 0), PETG);
    await vi.waitFor(() => expect(spools.state().refreshing).toBe(false));
    expect(service.list()).toMatchObject({ spools_stale: false, spools_synced_at: '2026-12-18T12:00:00Z' });
    // Weighed in the app: the panel opens the AMS view.
    fake.controls.edit(PETG, { quantity: 427 });
    service.freshen();
    expect(quantityIn(service, 0)).toBe(930);
    await vi.waitFor(() => expect(quantityIn(service, 0)).toBe(427));
    expect(copyLists.at(-1)?.slots.find((s) => s.tray_id === 0)?.spool?.quantity_g).toBe(427);
    service.stop();
  });

  it('writes a slot from the app’s current data of the spool, read just before', async () => {
    const { service, fake, calls } = await setup();
    // Changed in the app after the last refresh.
    fake.controls.edit(PETG, { attributes: { ...FAKE_APP_SPOOLS[1]?.attributes, farbe_hex: '#00FF00' } });
    await service.assign(at(0, 0), PETG);
    expect(calls.at(-1)).toMatchObject({ setting: { tray_color: '00FF00FF' } });
  });

  it('says the spools are the last known state while the app cannot be reached', async () => {
    const { service, fake, spools, copyLists } = await setup();
    service.start();
    await service.assign(at(0, 0), PETG);
    await vi.waitFor(() => expect(spools.state().refreshing).toBe(false));
    copyLists.length = 0;
    fake.controls.setFailure('network');
    service.freshen();
    await vi.waitFor(() => expect(service.list().spools_stale).toBe(true));
    expect(service.list().spools_synced_at).toBe('2026-12-18T12:00:00Z');
    // The list went out again, saying so; the spool stays as the copy has it.
    expect(copyLists.at(-1)).toMatchObject({ spools_stale: true });
    expect(quantityIn(service, 0)).toBe(930);
    service.stop();
  });

  it('keeps an assignment when the refresh after it fails, and keeps the copy', async () => {
    const { service, fake, spools } = await setup();
    service.start();
    fake.controls.setFailure('network');
    fake.controls.edit(PETG, { quantity: 427 });
    const result = await service.assign(at(0, 0), PETG);
    expect(result.slot.assignment).toMatchObject({ spool_id: PETG, source: 'manual' });
    await vi.waitFor(() => expect(spools.state().lastError?.code).toBe('network'));
    expect(service.list().slots[0]?.assignment?.spool_id).toBe(PETG);
    expect(quantityIn(service, 0)).toBe(930);
    service.stop();
  });
});
