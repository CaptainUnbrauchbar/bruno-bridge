// The spool service over the in-memory fake app: refreshing the copy, lookups and the search, creating and linking.

import { describe, expect, it, vi } from 'vitest';
import { AppRequestError, type AppInventory, type CallOptions } from '../../src/adapters/app/client.ts';
import { createFakeApp, FAKE_APP_SPOOLS } from '../../src/adapters/app/fake.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { createSpoolCopyStore } from '../../src/services/spools/copy.ts';
import {
  createSpoolService,
  SpoolConflictError,
  type SpoolServiceOptions,
} from '../../src/services/spools/service.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { isBambuMaker, SpoolCreateSchema, SpoolLinkSchema } from '../../src/shared/spools.ts';
import { capturingLogger } from '../helpers.ts';

const UID = '04A1B2C3D4E5F6'; // the PETG Black of the fake app
const PETG = 2;
const NEW_UID = '04C0FFEE123456';
const OTHER_UID = '04BADC0DE98765';
const TRAY = '0123456789ABCDEF0123456789ABCDEF'; // the PLA Basic White
const NEW_TRAY = 'FEDCBA9876543210FEDCBA9876543210';

function setup(
  options: { app?: AppInventory | null; log?: Logger; extra?: Partial<SpoolServiceOptions> } = {},
) {
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  const app = options.app === undefined ? fake.inventory : options.app;
  const spools = createSpoolService({
    db,
    app,
    source: app ? 'fake' : null,
    syncIntervalMinutes: 10,
    log: options.log ?? silentLogger,
    now: () => new Date('2026-12-18T12:00:00Z'),
    ...options.extra,
  });
  return { db, spools, fake };
}

/** The fake app with each method wrapped, to count, hold back or fail calls. */
function wrapped(inner: AppInventory, around: Partial<AppInventory>): AppInventory {
  return { ...inner, ...around };
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.then(
    () => {
      throw new Error('did not fail');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

const text = (error: AppError) => error.text(API_MESSAGES.en);

describe('app access off', () => {
  it('says so and refuses lookups, the search, a create and a refresh', async () => {
    const { spools } = setup({ app: null });

    expect(spools.state()).toMatchObject({ configured: false, source: null, reachable: null, spoolCount: 0 });
    expect(() => spools.byNfcUid(UID)).toThrow(AppError);
    expect(() => spools.search('', 10)).toThrow(AppError);
    expect((await rejection(spools.refresh())).status).toBe(503);
    const create = await rejection(spools.create(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: UID })));
    expect(text(create)).toContain('APP_URL');
  });
});

describe('refresh', () => {
  it('fills the copy and replaces it as a whole', async () => {
    const { spools, fake } = setup();
    await spools.refresh();
    expect(spools.state()).toMatchObject({
      configured: true,
      reachable: true,
      spoolCount: 3,
      lastSuccessAt: '2026-12-18T12:00:00Z',
      lastError: null,
    });

    fake.controls.remove(1);
    fake.controls.edit(2, { quantity: 120 });
    await spools.refresh();

    expect(spools.search('', 50).spools.map((s) => [s.id, s.quantity_g])).toEqual([
      [2, 120],
      [3, 1000],
    ]);
    expect(() => spools.byTrayUuid(TRAY)).toThrow(/Bambu spool ID/);
  });

  it('keeps the copy when a refresh fails, and records why', async () => {
    const { spools, fake } = setup();
    await spools.refresh();
    fake.controls.remove(3);
    fake.controls.setFailure('network');

    const error = await rejection(spools.refresh());

    expect(error).toMatchObject({ status: 503, code: 'unavailable' });
    expect(text(error)).toBe('The bridge cannot reach the app.');
    expect(spools.state()).toMatchObject({
      reachable: false,
      spoolCount: 3,
      lastSuccessAt: '2026-12-18T12:00:00Z',
      lastAttemptAt: '2026-12-18T12:00:00Z',
      lastError: { code: 'network', at: '2026-12-18T12:00:00Z' },
    });

    fake.controls.setFailure(null);
    await spools.refresh();
    expect(spools.state()).toMatchObject({ reachable: true, spoolCount: 2, lastError: null });
  });

  it('tells a refused token from an unreachable app, and a time-out from both', async () => {
    const { spools, fake } = setup();
    fake.controls.setFailure('unauthorized');
    const refused = await rejection(spools.refresh());
    expect(text(refused)).toContain('APP_API_TOKEN');
    expect(spools.state()).toMatchObject({ reachable: true, lastError: { code: 'unauthorized' } });

    fake.controls.setFailure('timeout');
    expect(await rejection(spools.refresh())).toMatchObject({ status: 504, code: 'timeout' });
  });

  it('warns at the first failure of a row only, and says when the app is back', async () => {
    const { log, lines } = capturingLogger();
    const { spools, fake } = setup({ log });
    fake.controls.setFailure('server_error');
    await rejection(spools.refresh());
    await rejection(spools.refresh());
    fake.controls.setFailure(null);
    await spools.refresh();

    expect(lines.filter((line) => line.level === 'warn')).toHaveLength(1);
    expect(lines.some((line) => line.msg === 'The app is reachable again')).toBe(true);
  });

  it('joins a refresh under way', async () => {
    let calls = 0;
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        listFilaments: async () => {
          calls += 1;
          return fake.inventory.listFilaments();
        },
      }),
    });

    await Promise.all([spools.refresh(), spools.refresh()]);

    expect(calls).toBe(1);
  });

  it('follows a refresh under way with one more when asked to refresh after it, shared by every such caller', async () => {
    let calls = 0;
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        listFilaments: async () => {
          calls += 1;
          return fake.inventory.listFilaments();
        },
      }),
    });

    // The first list is read before the edit: a caller that knows of the edit asks for a refresh after it.
    const first = spools.refresh();
    fake.controls.edit(2, { quantity: 427 });
    await Promise.all([first, spools.refresh({ after: true }), spools.refresh({ after: true })]);
    expect(calls).toBe(2);
    expect(spools.find(2)?.quantity_g).toBe(427);

    // Nothing under way: `after` is an ordinary refresh.
    await spools.refresh({ after: true });
    expect(calls).toBe(3);

    // Closed while one is under way: the one asked to follow it never reaches the app.
    const last = spools.refresh();
    const follower = spools.refresh({ after: true });
    await spools.close();
    await Promise.allSettled([last, follower]);
    expect(calls).toBe(4);
  });

  it('follows a failed refresh under way with one more, and tells the listeners of each success', async () => {
    const { spools, fake } = setup();
    let changes = 0;
    const unsubscribe = spools.subscribe(() => (changes += 1));
    fake.controls.setFailure('network');
    const first = spools.refresh();
    fake.controls.setFailure(null);
    const [firstResult] = await Promise.allSettled([first, spools.refresh({ after: true })]);
    expect(firstResult.status).toBe('rejected');
    expect(changes).toBe(1);

    await spools.create(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: 'AABBCCDD' }));
    expect(changes).toBe(2);
    unsubscribe();
    await spools.refresh();
    expect(changes).toBe(2);
  });

  it('sets what a booking left on a spool of the copy and tells the listeners; a spool it lacks stays out', async () => {
    const { spools } = setup();
    await spools.refresh();
    let changes = 0;
    spools.subscribe(() => (changes += 1));
    spools.setQuantity(2, 123.4);
    expect(spools.find(2)?.quantity_g).toBe(123.4);
    expect(changes).toBe(1);
    spools.setQuantity(999, 50);
    expect(spools.find(999)).toBeNull();
    expect(changes).toBe(1);
    await spools.close();
  });

  it('keeps a spool created while a refresh was under way', async () => {
    const { fake } = setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        listFilaments: async () => {
          const list = await fake.inventory.listFilaments(); // taken before the create
          await gate;
          return list;
        },
      }),
    });

    const refreshing = spools.refresh();
    expect(spools.state().refreshing).toBe(true);
    const created = await spools.create(SpoolCreateSchema.parse({ material: 'ASA', nfc_uid: NEW_UID }));
    release();
    await refreshing;

    expect(spools.byNfcUid(NEW_UID).id).toBe(created.id);
    expect(spools.state().spoolCount).toBe(4);
  });

  it('keeps what a booking’s answer left in a spool while a refresh was under way; the other rows follow the list', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
    let clock = Date.parse('2026-12-18T12:00:00Z');
    let release: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    const app = wrapped(fake.inventory, {
      listFilaments: async () => {
        const list = await fake.inventory.listFilaments(); // the list before the booking
        if (gate) await gate;
        return list;
      },
    });
    const spools = createSpoolService({
      db,
      app,
      source: 'fake',
      syncIntervalMinutes: 10,
      log: silentLogger,
      now: () => new Date(clock),
    });
    await spools.refresh();
    const quantity = (appId: number) =>
      db.get<{ quantity_g: number }>('SELECT quantity_g FROM spool_copy WHERE app_id = ?', appId)?.quantity_g;
    const [first, second] = db.all<{ app_id: number; quantity_g: number }>(
      'SELECT app_id, quantity_g FROM spool_copy ORDER BY app_id',
    );
    if (!first || !second) throw new Error('the fake app has spools');
    // Another spool changed by hand in the copy (as if out of date): the refresh puts the list's value back.
    db.run('UPDATE spool_copy SET quantity_g = 1 WHERE app_id = ?', second.app_id);

    clock += 600_000;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshing = spools.refresh();
    // A booking is answered while the list is on its way: the copy follows at once.
    clock += 1000;
    createSpoolCopyStore(db).setQuantity(first.app_id, first.quantity_g - 23.4, isoNow(new Date(clock)));
    clock += 1000;
    release();
    await refreshing;

    expect(quantity(first.app_id)).toBeCloseTo(first.quantity_g - 23.4);
    expect(quantity(second.app_id)).toBe(second.quantity_g);
    expect(spools.state().spoolCount).toBe(3);
    await spools.close();
  });

  it('refreshes at the start and stops at close', async () => {
    const { spools } = setup();
    spools.start();
    await spools.close();
    expect(spools.state().spoolCount).toBe(3);
  });
});

describe('fresh reads by tag (owner, 2026-12-19)', () => {
  /** A clock the test moves, for the fresh reads' windows. */
  function clock() {
    let ms = 1_000_000;
    return { monotonicMs: () => ms, advance: (by: number) => (ms += by) };
  }

  /** The fake app, counting the list reads and keeping their call options; `hold` makes the next ones wait. */
  function counted(fake: ReturnType<typeof createFakeApp>) {
    const calls: (CallOptions | undefined)[] = [];
    let gate: Promise<void> | null = null;
    const app = wrapped(fake.inventory, {
      listFilaments: async (callOptions) => {
        calls.push(callOptions);
        const list = await fake.inventory.listFilaments(callOptions);
        if (gate) await gate;
        return list;
      },
    });
    return {
      app,
      calls,
      hold(): () => void {
        let release: () => void = () => undefined;
        gate = new Promise<void>((resolve) => (release = resolve));
        return () => {
          gate = null;
          release();
        };
      },
    };
  }

  function freshSetup() {
    const time = clock();
    const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
    const app = counted(fake);
    const { spools } = setup({
      app: app.app,
      extra: { monotonicMs: time.monotonicMs, freshWaitMs: 50, freshMaxAgeMs: 2000, freshBackoffMs: 15_000 },
    });
    return { spools, fake, app, time };
  }

  it('takes a refresh that began a moment ago as fresh, without asking the app again', async () => {
    const { spools, app } = freshSetup();
    await spools.refresh();
    expect(await spools.fresh()).toBe(true);
    expect(app.calls).toHaveLength(1);
  });

  it('reads the app’s current data into the copy, with one attempt and a short time limit', async () => {
    const { spools, fake, app, time } = freshSetup();
    await spools.refresh();
    fake.controls.edit(PETG, { quantity: 427 });
    time.advance(2000);

    expect(await spools.fresh()).toBe(true);

    expect(spools.findByNfcUid(UID)?.quantity_g).toBe(427);
    expect(spools.status()).toEqual({ stale: false, syncedAt: '2026-12-18T12:00:00Z' });
    expect(app.calls).toHaveLength(2);
    expect(app.calls[1]).toMatchObject({ timeoutMs: 50, retries: 0 });
  });

  it('serves every read of one moment with one request, and joins one under way', async () => {
    const { spools, app, time } = freshSetup();
    await spools.refresh();
    time.advance(5000);
    const reads = await Promise.all([spools.fresh(), spools.fresh(), spools.fresh()]);
    expect(reads).toEqual([true, true, true]);
    time.advance(500);
    expect(await spools.fresh()).toBe(true);
    expect(app.calls).toHaveLength(2);
  });

  it('answers from the copy when the app is slow, and takes its answer when it comes', async () => {
    const { spools, fake, app, time } = freshSetup();
    await spools.refresh();
    let changes = 0;
    spools.subscribe(() => (changes += 1));
    fake.controls.edit(PETG, { quantity: 427 });
    time.advance(5000);
    const release = app.hold();

    expect(await spools.fresh()).toBe(false);

    expect(spools.findByNfcUid(UID)?.quantity_g).toBe(930);
    expect(changes).toBe(0);
    // A read meanwhile does not wait again for the refresh the app keeps waiting.
    time.advance(100);
    expect(await spools.fresh()).toBe(false);
    expect(app.calls).toHaveLength(2);

    release();
    await vi.waitFor(() => expect(spools.findByNfcUid(UID)?.quantity_g).toBe(427));
    expect(changes).toBe(1);
  });

  it('says the copy is stale while the app cannot be reached, and pauses asking it', async () => {
    const { spools, fake, app, time } = freshSetup();
    await spools.refresh();
    let changes = 0;
    spools.subscribe(() => (changes += 1));
    expect(spools.search('', 50).stale).toBe(false);
    fake.controls.setFailure('network');
    time.advance(5000);

    expect(await spools.fresh()).toBe(false);

    expect(spools.status()).toEqual({ stale: true, syncedAt: '2026-12-18T12:00:00Z' });
    expect(spools.search('', 50)).toMatchObject({ stale: true, synced_at: '2026-12-18T12:00:00Z' });
    // The copy still answers, and whoever shows it hears that it is stale now.
    expect(spools.findByNfcUid(UID)?.name).toBe('PETG Black');
    expect(changes).toBe(1);
    // Within the pause the copy answers at once.
    time.advance(5000);
    expect(await spools.fresh()).toBe(false);
    expect(app.calls).toHaveLength(2);

    fake.controls.setFailure(null);
    time.advance(10_000);
    expect(await spools.fresh()).toBe(true);
    expect(app.calls).toHaveLength(3);
    expect(spools.status().stale).toBe(false);
    expect(changes).toBe(2);
  });

  it('is stale before the first refresh, and with the access off answers from the copy at once', async () => {
    const { spools } = freshSetup();
    expect(spools.status()).toEqual({ stale: true, syncedAt: null });
    const off = setup({ app: null }).spools;
    expect(await off.fresh()).toBe(false);
    expect(off.status()).toEqual({ stale: true, syncedAt: null });
  });
});

describe('lookups and search', () => {
  it('finds a spool by its tag UID in any case and by its Bambu spool ID', async () => {
    const { spools } = setup();
    await spools.refresh();

    expect(spools.byNfcUid(UID.toLowerCase())).toMatchObject({ name: 'PETG Black', nfc_uid: UID });
    expect(spools.byTrayUuid(TRAY.toLowerCase())).toMatchObject({
      name: 'PLA Basic White',
      tray_info_idx: 'GFA00',
      nozzle_temp_min: 190,
      nozzle_temp_max: 230,
    });
    const missing = (() => {
      try {
        spools.byNfcUid('04000000000000');
      } catch (error) {
        return error as AppError;
      }
      throw new Error('found');
    })();
    expect(missing.status).toBe(404);
  });

  it('searches every word in name, material, colour and maker, by name', async () => {
    const { spools } = setup();
    await spools.refresh();

    expect(spools.search('pla', 50).spools.map((s) => s.name)).toEqual(['PLA Basic White', 'PLA Matte Grey']);
    expect(spools.search('pla polymaker', 50).spools.map((s) => s.name)).toEqual(['PLA Matte Grey']);
    expect(spools.search('#1a1a', 50).spools.map((s) => s.name)).toEqual(['PETG Black']);
    expect(spools.search('', 1).spools).toHaveLength(1);
    expect(spools.search('nylon', 50)).toEqual({
      spools: [],
      synced_at: '2026-12-18T12:00:00Z',
      stale: false,
    });
  });
});

describe('create', () => {
  it('creates the spool in the app and puts it into the copy at once', async () => {
    const { spools, fake } = setup();
    await spools.refresh();

    const spool = await spools.create(
      SpoolCreateSchema.parse({
        material: 'PLA',
        variant: 'Silk',
        color_name: 'Gold',
        color_hex: 'D4AF37',
        nominal_weight_g: 1000,
        nfc_uid: NEW_UID.toLowerCase(),
      }),
    );

    expect(spool).toMatchObject({
      name: 'PLA Silk Gold',
      color_hex: '#D4AF37',
      quantity_g: 1000,
      nfc_uid: NEW_UID,
    });
    expect(spools.byNfcUid(NEW_UID).id).toBe(spool.id);
    expect(fake.controls.items().find((item) => item.id === spool.id)?.attributes).toMatchObject({
      zusatz: 'Silk',
      nfc_uid: NEW_UID,
    });
  });

  it('creates no Bambu spool with an NFC tag', async () => {
    const { spools, fake } = setup();
    await spools.refresh();
    const before = fake.controls.items().length;

    for (const maker of ['Bambu Lab', 'Bambu', 'BambuLab']) {
      const error = await rejection(
        spools.create(
          SpoolCreateSchema.parse({ material: 'PLA', maker, color_name: 'Red', nfc_uid: NEW_UID }),
        ),
      );
      expect((error as SpoolConflictError).reason).toBe('bambu_spool');
      expect(error.toBody(API_MESSAGES.en).error.message).toContain('“PLA Red” is an original Bambu spool');
    }
    expect(fake.controls.items()).toHaveLength(before);
  });

  it('refuses a tag another spool of the copy has, naming that spool', async () => {
    const { spools, fake } = setup();
    await spools.refresh();

    const error = await rejection(spools.create(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: UID })));

    expect(error).toBeInstanceOf(SpoolConflictError);
    expect(error.toBody(API_MESSAGES.de)).toMatchObject({
      error: {
        code: 'conflict',
        message: 'Dieser Tag gehört schon zur Spule „PETG Black“ (#2).',
        details: [{ path: 'spools.nfc_uid_taken' }],
      },
      spool: { id: 2, name: 'PETG Black' },
    });
    expect(fake.controls.items()).toHaveLength(3);
  });

  it('names the spool after the app’s 409 when the copy did not know it yet', async () => {
    const { spools, fake } = setup();
    await spools.refresh();
    fake.controls.edit(3, { attributes: { material: 'PLA', nfc_uid: NEW_UID } });

    const error = await rejection(
      spools.create(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: NEW_UID })),
    );

    expect(error).toMatchObject({ status: 409 });
    expect((error as SpoolConflictError).spool).toMatchObject({ id: 3, nfc_uid: NEW_UID });
  });

  it('creates the spool when the copy was out of date about the tag', async () => {
    const { spools, fake } = setup();
    await spools.refresh();
    fake.controls.edit(2, { attributes: { material: 'PETG' } }); // the tag was taken off in the app

    const spool = await spools.create(SpoolCreateSchema.parse({ material: 'PETG', nfc_uid: UID }));

    expect(spools.byNfcUid(UID).id).toBe(spool.id);
  });

  it('passes the app’s refusal on as a validation error with its fields', async () => {
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        createItem: async () => {
          throw new AppRequestError('rejected', 400, {
            code: 'validation_error',
            message: 'Ungültige Eingabe – attributes.temp_duese: …',
            details: [{ path: 'attributes.temp_duese', message: '…' }],
          });
        },
      }),
    });

    const error = await rejection(
      spools.create(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: NEW_UID }), { language: 'de' }),
    );

    expect(error.toBody(API_MESSAGES.de)).toEqual({
      error: {
        code: 'validation_error',
        message: 'Die App hat die Werte abgelehnt: Ungültige Eingabe – attributes.temp_duese: …',
        details: [{ path: 'app.attributes.temp_duese', message: '…' }],
      },
    });
  });
});

describe('an original Bambu spool by its maker', () => {
  it('is any spelling of Bambu Lab, and nothing else', () => {
    for (const maker of ['Bambu Lab', 'bambu lab', 'BAMBU LAB', 'Bambu', 'BambuLab', ' Bambu-Lab ']) {
      expect(isBambuMaker(maker), maker).toBe(true);
    }
    for (const maker of ['eSUN', 'Polymaker', 'Sunlu', '', null, undefined]) {
      expect(isBambuMaker(maker), String(maker)).toBe(false);
    }
  });
});

describe('link', () => {
  it('adds the tag to the spool and keeps all its other attributes', async () => {
    const { spools, fake } = setup();
    await spools.refresh();

    const spool = await spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID, tray_info_idx: 'GFA05' }));

    expect(spool).toMatchObject({ id: 3, nfc_uid: NEW_UID, tray_info_idx: 'GFA05' });
    expect(fake.controls.items().find((item) => item.id === 3)?.attributes).toEqual({
      material: 'PLA',
      zusatz: 'Matte',
      hersteller: 'Polymaker',
      farbe_name: 'Grey',
      farbe_hex: '#8E9089',
      durchmesser_mm: 1.75,
      temp_duese: '190–220',
      nenngewicht_g: 1000,
      nfc_uid: NEW_UID,
      tray_info_idx: 'GFA05',
    });
    expect(spools.byNfcUid(NEW_UID).id).toBe(3);
  });

  it('refuses to replace another tag unless asked to', async () => {
    const { spools } = setup();
    await spools.refresh();

    const error = await rejection(spools.link(2, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));
    expect(error.toBody(API_MESSAGES.en)).toMatchObject({
      error: { details: [{ path: 'spools.already_linked' }] },
      spool: { id: 2, nfc_uid: UID },
    });

    const replaced = await spools.link(2, SpoolLinkSchema.parse({ nfc_uid: NEW_UID, replace: true }));
    expect(replaced.nfc_uid).toBe(NEW_UID);
    expect(() => spools.byNfcUid(UID)).toThrow(AppError);
  });

  it('gives an original Bambu spool no NFC tag – by its maker or its Bambu spool ID – and sends nothing', async () => {
    let patches = 0;
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        setSpoolFields: async (...args) => {
          patches += 1;
          return fake.inventory.setSpoolFields(...args);
        },
      }),
    });
    // The grey spool as most Bambu spools are in the app: the maker only, no spool ID until the AMS read it.
    fake.controls.edit(3, { attributes: { ...FAKE_APP_SPOOLS[2]?.attributes, hersteller: 'bambu lab' } });
    await spools.refresh();

    for (const id of [1, 3]) {
      const error = await rejection(spools.link(id, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));
      expect((error as SpoolConflictError).reason).toBe('bambu_spool');
      expect(error.status).toBe(409);
      expect((error as SpoolConflictError).spool?.id).toBe(id);
    }
    const error = await rejection(spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));
    expect(error.toBody(API_MESSAGES.de)).toMatchObject({
      error: {
        message:
          '„PLA Matte Grey“ ist eine Original-Bambu-Spule: Sie hat eigene RFID-Tags und bekommt keinen NFC-Tag. Es wurde nichts geändert.',
        details: [{ path: 'spools.bambu_spool' }],
      },
    });
    // Nor with a Bambu spool ID given in the same link.
    expect(
      (
        (await rejection(
          spools.link(
            2,
            SpoolLinkSchema.parse({ nfc_uid: NEW_UID, bambu_tray_uuid: 'F'.repeat(32), replace: true }),
          ),
        )) as SpoolConflictError
      ).reason,
    ).toBe('bambu_spool');
    expect(patches).toBe(0);
    expect(fake.controls.items().find((item) => item.id === 3)?.attributes.nfc_uid).toBeUndefined();

    // The UID of the spool's own RFID tag (4 bytes, as the load window learns it) is taken.
    const learned = await spools.link(1, SpoolLinkSchema.parse({ nfc_uid: 'A1B2C3D4' }));
    expect(learned).toMatchObject({ id: 1, nfc_uid: 'A1B2C3D4' });
    expect(patches).toBe(1);
  });

  it('refuses a tag another spool has', async () => {
    const { spools } = setup();
    await spools.refresh();

    const error = await rejection(spools.link(3, SpoolLinkSchema.parse({ nfc_uid: UID })));

    expect((error as SpoolConflictError).reason).toBe('nfc_uid_taken');
    expect((error as SpoolConflictError).spool?.id).toBe(2);
  });

  it('sends nothing when the spool is linked this way already', async () => {
    let patches = 0;
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        setSpoolFields: async (...args) => {
          patches += 1;
          return fake.inventory.setSpoolFields(...args);
        },
      }),
    });

    expect((await spools.link(2, SpoolLinkSchema.parse({ nfc_uid: UID.toLowerCase() }))).nfc_uid).toBe(UID);
    expect(patches).toBe(0);
  });

  it('answers 404 for a spool the app does not have', async () => {
    const { spools } = setup();

    const error = await rejection(
      spools.link(99, SpoolLinkSchema.parse({ bambu_tray_uuid: TRAY.toLowerCase() })),
    );

    expect(error.status).toBe(404);
    expect(text(error)).toBe('There is no spool #99 in the app.');
  });

  it('sends only the keys that change through the key-only route, for a tag and for a Bambu spool', async () => {
    const sent: { id: number; fields: unknown }[] = [];
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        setSpoolFields: async (id, fields, options) => {
          sent.push({ id, fields: { ...fields } });
          return fake.inventory.setSpoolFields(id, fields, options);
        },
      }),
    });

    await spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID.toLowerCase() }));
    await spools.link(
      3,
      SpoolLinkSchema.parse({ bambu_tray_uuid: NEW_TRAY.toLowerCase(), tray_info_idx: 'GFA05' }),
    );
    // A Bambu spool whose filament ID is set already: only its spool ID goes.
    await spools.link(
      2,
      SpoolLinkSchema.parse({ bambu_tray_uuid: TRAY.replace('0', 'A'), tray_info_idx: 'GFG99' }),
    );

    // Each key that changes carries what the bridge read of it as the precondition (`null` = the spool had none).
    expect(sent).toEqual([
      { id: 3, fields: { nfc_uid: NEW_UID, if_current: { nfc_uid: null } } },
      {
        id: 3,
        fields: { bambu_tray_uuid: NEW_TRAY, tray_info_idx: 'GFA05', if_current: { bambu_tray_uuid: null } },
      },
      {
        id: 2,
        fields: { bambu_tray_uuid: TRAY.replace('0', 'A'), if_current: { bambu_tray_uuid: null } },
      },
    ]);
  });

  it('keeps a weight the app took between the bridge’s read of the spool and its link', async () => {
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        getItem: async (id, options) => {
          const read = await fake.inventory.getItem(id, options);
          // A weighing (or a booking the outbox sends) reaches the app right after the bridge read the spool.
          fake.controls.edit(id, {
            quantity: 500,
            attributes: { ...read.attributes, leergewicht_g: 200, bruttogewicht_g: 700 },
          });
          return read;
        },
      }),
    });

    const spool = await spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID }));

    expect(fake.controls.items().find((item) => item.id === 3)).toMatchObject({
      quantity: 500,
      attributes: { leergewicht_g: 200, bruttogewicht_g: 700, nfc_uid: NEW_UID },
    });
    expect(spool).toMatchObject({ id: 3, nfc_uid: NEW_UID, quantity_g: 500 });
  });

  it('names the spool that has the tag after the route’s 409 when the copy did not know it yet', async () => {
    const { spools, fake } = setup();
    await spools.refresh();
    const first = fake.controls.items().find((item) => item.id === 1);
    fake.controls.edit(1, { attributes: { ...first?.attributes, nfc_uid: NEW_UID } });

    const error = await rejection(spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));

    expect(error.status).toBe(409);
    expect((error as SpoolConflictError).reason).toBe('nfc_uid_taken');
    expect((error as SpoolConflictError).spool?.id).toBe(1);
    expect(fake.controls.items().find((item) => item.id === 3)?.attributes.nfc_uid).toBeUndefined();
  });

  it('refuses a link to an app older than v1.8.1 clearly, without falling back to a whole-item write', async () => {
    const { log, lines } = capturingLogger();
    const { spools, fake } = setup({ log });
    fake.controls.setSpoolFieldsRoute(false);
    await spools.refresh();
    const before = fake.controls.items().find((item) => item.id === 3);

    const error = await rejection(spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));

    expect(error.status).toBe(503);
    expect(text(error)).toBe(
      'The app is too old to link spools: it needs version 1.8.1 or newer. Update the app; nothing was changed.',
    );
    expect(error.text(API_MESSAGES.de)).toBe(
      'Die App ist zu alt, um Spulen zu verknüpfen: Sie braucht Version 1.8.1 oder neuer. Aktualisiere die App; es wurde nichts geändert.',
    );
    expect(fake.controls.items().find((item) => item.id === 3)).toEqual(before);
    expect(spools.find(3)?.nfc_uid).toBeNull();
    expect(lines.map((line) => line.msg)).toContain(
      'The app has no key-only route for spool fields; a link needs app version 1.8.1 or newer',
    );
  });

  describe('two links for one spool at the same moment', () => {
    /** An app whose reads wait until `readers` of them are under way, so that all read before any writes. */
    function readTogether(
      fake: ReturnType<typeof setup>['fake'],
      readers: number,
      around?: Partial<AppInventory>,
    ) {
      let reading = 0;
      let release: () => void = () => undefined;
      const everyoneRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      return wrapped(fake.inventory, {
        getItem: async (id, options) => {
          const read = await fake.inventory.getItem(id, options);
          reading += 1;
          if (reading >= readers) release();
          await everyoneRead;
          return read;
        },
        ...around,
      });
    }

    it('lets the first write, refuses the other as already linked and leaves no partial state', async () => {
      const { fake } = setup();
      const { spools } = setup({ app: readTogether(fake, 2) });
      await spools.refresh();

      const results = await Promise.allSettled([
        spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID, tray_info_idx: 'GFA05' })),
        spools.link(3, SpoolLinkSchema.parse({ nfc_uid: OTHER_UID, tray_info_idx: 'GFB99' })),
      ]);

      const [won] = results.filter((r) => r.status === 'fulfilled');
      const [lost] = results.filter((r) => r.status === 'rejected');
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const winner = (won as PromiseFulfilledResult<{ nfc_uid: string | null }>).value;
      const error = (lost as PromiseRejectedResult).reason as SpoolConflictError;
      expect(error).toBeInstanceOf(SpoolConflictError);
      expect(error.reason).toBe('already_linked');
      expect(error.status).toBe(409);
      expect(error.toBody(API_MESSAGES.en)).toMatchObject({
        error: { details: [{ path: 'spools.already_linked' }] },
        spool: { id: 3, nfc_uid: winner.nfc_uid },
      });
      // The app holds the winner's values only, the loser's filament ID included, and so does the copy.
      const stored = fake.controls.items().find((item) => item.id === 3)?.attributes;
      const winnerIdx = winner.nfc_uid === NEW_UID ? 'GFA05' : 'GFB99';
      expect(stored).toMatchObject({ nfc_uid: winner.nfc_uid, tray_info_idx: winnerIdx });
      expect(spools.find(3)).toMatchObject({ nfc_uid: winner.nfc_uid, tray_info_idx: winnerIdx });
      expect([NEW_UID, OTHER_UID]).toContain(winner.nfc_uid);
    });

    it('refuses the replacement of a tag that another link replaced first', async () => {
      const { fake } = setup();
      const { spools } = setup({ app: readTogether(fake, 2) });
      await spools.refresh();

      const results = await Promise.allSettled([
        spools.link(2, SpoolLinkSchema.parse({ nfc_uid: NEW_UID, replace: true })),
        spools.link(2, SpoolLinkSchema.parse({ nfc_uid: OTHER_UID, replace: true })),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const error = (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason;
      expect((error as SpoolConflictError).reason).toBe('already_linked');
      const stored = fake.controls.items().find((item) => item.id === 2)?.attributes.nfc_uid;
      expect([NEW_UID, OTHER_UID]).toContain(stored);
      expect(spools.find(2)?.nfc_uid).toBe(stored);
    });

    it('answers both with the spool when they want the same tag', async () => {
      const { fake } = setup();
      const { spools } = setup({ app: readTogether(fake, 2) });
      await spools.refresh();

      const both = await Promise.all([
        spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })),
        spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })),
      ]);

      expect(both.map((spool) => spool.nfc_uid)).toEqual([NEW_UID, NEW_UID]);
      expect(fake.controls.items().find((item) => item.id === 3)?.attributes.nfc_uid).toBe(NEW_UID);
    });

    it('works against an app without the precondition: it ignores it and the later write wins, as before', async () => {
      const { fake } = setup();
      const withoutPrecondition = readTogether(fake, 2, {
        setSpoolFields: async (id, fields, options) => {
          const { if_current: ignored, ...rest } = fields;
          expect(ignored).toBeDefined();
          return fake.inventory.setSpoolFields(id, rest, options);
        },
      });
      const { spools } = setup({ app: withoutPrecondition });
      await spools.refresh();

      const results = await Promise.all([
        spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })),
        spools.link(3, SpoolLinkSchema.parse({ nfc_uid: OTHER_UID })),
      ]);

      expect(results).toHaveLength(2);
      expect(fake.controls.items().find((item) => item.id === 3)?.attributes.nfc_uid).toBe(OTHER_UID);
    });

    it('a link that finds the spool changed by someone else before its write is refused the same way', async () => {
      const { fake } = setup();
      const { spools } = setup({
        app: wrapped(fake.inventory, {
          getItem: async (id, options) => {
            const read = await fake.inventory.getItem(id, options);
            // A person links another tag in the app (or at the panel) right after the bridge read the spool.
            await fake.inventory.setSpoolFields(id, { nfc_uid: OTHER_UID });
            return read;
          },
        }),
      });

      const error = await rejection(spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));

      expect((error as SpoolConflictError).reason).toBe('already_linked');
      expect((error as SpoolConflictError).spool).toMatchObject({ id: 3, nfc_uid: OTHER_UID });
      expect(fake.controls.items().find((item) => item.id === 3)?.attributes.nfc_uid).toBe(OTHER_UID);
    });
  });

  it('answers 404 when the spool is removed in the app between the read and the link', async () => {
    const { fake } = setup();
    const { spools } = setup({
      app: wrapped(fake.inventory, {
        setSpoolFields: async (id, fields, options) => {
          fake.controls.remove(id);
          return fake.inventory.setSpoolFields(id, fields, options);
        },
      }),
    });

    const error = await rejection(spools.link(3, SpoolLinkSchema.parse({ nfc_uid: NEW_UID })));

    expect(error.status).toBe(404);
    expect(text(error)).toBe('There is no spool #3 in the app.');
  });
});
