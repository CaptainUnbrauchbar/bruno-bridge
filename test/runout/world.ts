// The run-out of a running print with everything that works on it inside one process: the printer's reports go through
// the state store, the queue, the slot assignment and the print records as `src/index.ts` wires them; the spools are
// the app's, and the bookings are those that would go to the app. For the cases of the review of 2026-12-22, whose
// point is the order of events: a slot that is empty long before the print stops, at the stop, or after it.

import { afterEach } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { bookingOf, planUsage } from '../../src/services/channel/bookings.ts';
import { createPrintHistory, type PrintHistory } from '../../src/services/history/service.ts';
import {
  createReadOnlyPrinterControl,
  type PrinterControlService,
} from '../../src/services/printer/control.ts';
import { createPrinterStateStore, type PrinterStateStore } from '../../src/services/printer/state.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { wirePrinterStoreToQueue, type PrinterWiring } from '../../src/services/queue/wiring.ts';
import { createRunoutService, type RunoutService } from '../../src/services/runout/service.ts';
import { createSlotService, type SlotService } from '../../src/services/slots/service.ts';
import { slotSourceFromStore } from '../../src/services/slots/source.ts';
import { createSlotAssignmentStore } from '../../src/services/slots/store.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import type { Booking } from '../../src/shared/channel.ts';
import type { RecordSegment } from '../../src/shared/history.ts';

/** The printer's code of a run-out in the AMS, and of one on the external holder. */
export const RUNOUT_CODE = 0x0700_8011;
export const RUNOUT_CODE_EXTERNAL = 0x07ff_8011;
/** The code of a stop at the printer's screen. */
export const STOPPED_CODE = 0x0300_400c;
/** The HMS entry of a run-out in slot A2, which the printer may list on (`0700-2100-0002-0001`). */
export const HMS_A2_RAN_OUT = { attr: 0x0700_2100, code: 0x0002_0001 };

export const BLACK = '161616';
export const WHITE = 'F0EFE9';
const EXTERNAL = { ams_id: 255, tray_id: 254 };

/** When the slot of the filament that ends is reported empty: long before the print stops, with the stop, or after. */
export const ORDERS = ['before', 'at', 'after'] as const;
export type RunoutOrder = (typeof ORDERS)[number];

type Tray = { material: string; filament: string; color: string } | null;
export const pla = (color = BLACK): Tray => ({ material: 'PLA', filament: 'GFL99', color });

/** What the printer reports; a report repeats what is not said anew. */
type Look = {
  state: 'RUNNING' | 'PAUSE' | 'FAILED' | 'FINISH';
  percent: number;
  layer: number;
  /** The four slots of the one AMS. */
  trays: Tray[];
  /** The slot it names as feeding: 0–3, `ext`, or none. */
  feed: number | 'ext' | null;
  error: number;
  hms: { attr: number; code: number }[];
  /** The slot the AMS is reading. */
  reading: number | null;
};

export type WorldSpool = { id: number; name: string; quantity: number; color?: string };

export type WorldOptions = {
  /** The filaments of the file: grams (`null`: the file names none) and the slot (0–3) or `ext`. */
  filaments: { grams: number | null; slot: number | 'ext'; color?: string }[];
  /** The spools in the slots at the start: 0–3, `ext`. */
  spools: Partial<Record<'0' | '1' | '2' | '3' | 'ext', WorldSpool>>;
  /** More spools of the inventory. */
  others?: WorldSpool[];
  trays: Tray[];
  feed: number | 'ext';
  percent?: number;
  layer?: number;
  layerTotal?: number;
};

const worlds: { close(): void }[] = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.close();
});

export async function startWorld(options: WorldOptions) {
  const db: Database = openDatabase(':memory:');
  migrate(db);
  const all = [...Object.values(options.spools), ...(options.others ?? [])];
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
  const date = () => new Date(clock);
  const now = () => date().toISOString().replace('.000', '');
  const spools = createSpoolService({
    db,
    app: {
      ...fake.inventory,
      listFilaments: async () => ({
        items: all.map((spool) => ({
          id: spool.id,
          item_type: 'filament',
          name: spool.name,
          quantity: spool.quantity,
          attributes: {
            material: 'PLA',
            farbe_hex: `#${spool.color ?? BLACK}`,
            farbe_name: spool.color === WHITE ? 'White' : 'Black',
            tray_info_idx: 'GFL99',
          },
          updated_at: '2026-12-20T10:00:00Z',
          slicer_preset: null,
        })),
        skipped: 0,
      }),
    },
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
    now: date,
    freshMaxAgeMs: Number.MAX_SAFE_INTEGER,
  });
  await spools.refresh();

  const look: Look = {
    state: 'RUNNING',
    percent: options.percent ?? 40,
    layer: options.layer ?? 80,
    trays: options.trays,
    feed: options.feed,
    error: 0,
    hms: [],
    reading: null,
  };
  const layerTotal = options.layerTotal ?? 200;
  const external = options.filaments.some((filament) => filament.slot === 'ext');
  const report = () => ({
    print: {
      command: 'push_status',
      gcode_state: look.state,
      print_error: look.error,
      hms: look.hms,
      task_id: '4711',
      subtask_name: 'lampshade',
      mc_percent: look.percent,
      layer_num: look.layer,
      total_layer_num: layerTotal,
      ams_status: 768,
      sdcard: true,
      nozzle_diameter: '0.4',
      nozzle_type: 'HS01',
      device: {
        extruder: {
          info: [
            {
              id: 0,
              snow: look.feed === null ? 0xffff : look.feed === 'ext' ? 0xff00 : look.feed,
              filam_bak: [],
            },
          ],
        },
        nozzle: { info: [{ diameter: 0.4, type: 'HS01' }] },
      },
      ams: {
        tray_exist_bits: look.trays
          .reduce((bits, tray, slot) => bits | (tray ? 1 << slot : 0), 0)
          .toString(16),
        tray_reading_bits: look.reading === null ? '0' : (1 << look.reading).toString(16),
        tray_hall_out_bits: '0',
        ams: [
          {
            id: '0',
            tray: look.trays.map((tray, slot) =>
              tray === null
                ? { id: String(slot), state: 10 }
                : {
                    id: String(slot),
                    state: look.reading === slot ? 5 : 11,
                    tray_type: tray.material,
                    tray_info_idx: tray.filament,
                    tray_color: `${tray.color}FF`,
                    tray_uuid: '0'.repeat(32),
                    tag_uid: '0'.repeat(16),
                    nozzle_temp_min: '190',
                    nozzle_temp_max: '230',
                    cali_idx: -1,
                    remain: -1,
                  },
            ),
          },
        ],
      },
      vir_slot: [
        external
          ? { id: '255', tray_type: 'PLA', tray_info_idx: 'GFL99', tray_color: `${BLACK}FF` }
          : { id: '255', tray_type: '', tray_info_idx: '', tray_color: '00000000' },
      ],
    },
  });

  const assignments = createSlotAssignmentStore(db);
  for (const [slot, spool] of Object.entries(options.spools)) {
    assignments.put({
      ...(slot === 'ext' ? EXTERNAL : { ams_id: 0, tray_id: Number(slot) }),
      spool_id: spool.id,
      source: 'manual',
      tray_uuid: null,
      assigned_at: '2026-12-22T09:00:00Z',
      cali_idx: null,
      cali_nozzle: null,
    });
  }

  /** The bookings of the print, as they would go to the app. */
  let bookings: Booking[] = [];
  let store: PrinterStateStore;
  let history: PrintHistory;
  let queue: QueueService;
  let wiring: PrinterWiring;
  let slots: SlotService;
  let runout: RunoutService;
  let unwatch: () => void;
  let monotonic = 0;
  /** No write may reach the printer while a print feeds from the slot. */
  const control: PrinterControlService = {
    ...createReadOnlyPrinterControl(silentLogger),
    writeSlot: () => Promise.reject(new Error('a slot was written during the print')),
  };

  const send = () => wiring({ type: 'message', at: date().toISOString(), payload: report() });

  /** A start of the bridge. */
  function open(): void {
    store = createPrinterStateStore({ kind: 'printer', startedAt: now() });
    history = createPrintHistory({
      db,
      log: silentLogger,
      now,
      onRecordEnded: (record) => {
        const plan = planUsage(record);
        bookings = (plan?.bookings ?? []).map((entry, index) =>
          bookingOf(record, plan as NonNullable<typeof plan>, entry, `booking-${index}`),
        );
      },
    });
    queue = createQueueService({ db, log: silentLogger, now, onJobSaved: history.jobSaved });
    wiring = wirePrinterStoreToQueue(store, queue, {
      log: silentLogger,
      monotonicMs: () => (monotonic += 1000),
      timers: { setTimeout: () => null, clearTimeout: () => undefined },
    });
    slots = createSlotService({
      db,
      source: slotSourceFromStore(store, () => clock),
      control,
      spools,
      log: silentLogger,
      now: date,
      printsFrom: (amsId, trayId) => history.printsFrom(amsId, trayId),
    });
    slots.subscribe((event) => {
      if (event) history.slotsChanged();
    });
    slots.start();
    unwatch = history.watch({ queue, reading: () => store.current(), foreignPrints: true });
    runout = createRunoutService({
      history,
      reading: () => store.current(),
      slots,
      spools,
      booked: true,
      now,
    });
  }

  function shut(): void {
    unwatch();
    slots.stop();
    wiring.stop();
  }

  open();
  wiring!({ type: 'connected', at: date().toISOString() });
  // The queue's own way to a print that runs.
  queue!.printerObserved({ at: (monotonic += 1000), connected: true, gcodeState: 'IDLE', printRef: null });
  queue!.confirmPlate();
  const job = queue!.add({
    filename: 'lampshade.gcode.3mf',
    filePath: 'files/lampshade.gcode.3mf',
    plate: 1,
    requestId: 17,
    metadata: {
      filaments: options.filaments.map((filament, index) => ({
        id: index + 1,
        type: 'PLA',
        color_hex: `#${filament.color ?? BLACK}`,
        tray_info_idx: 'GFL99',
        used_grams: filament.grams,
        used_meters: 30,
      })),
      estimatedTimeSeconds: 9000,
      weightGrams: 100,
    },
  });
  queue!.setPreflight(
    job.id,
    'passed',
    external
      ? { use_ams: false, ams_mapping: [], ams_mapping2: [] }
      : {
          use_ams: true,
          ams_mapping: options.filaments.map(({ slot }) => slot as number),
          ams_mapping2: options.filaments.map(({ slot }) => ({ ams_id: 0, slot_id: slot as number })),
        },
  );
  queue!.release(job.id);
  // What the slots are set to is known when the record begins.
  store!.handle({ type: 'message', at: date().toISOString(), payload: report() });
  if (!('started' in queue!.beginStart())) throw new Error('nothing started');
  queue!.startSent(job.id, '4711');
  send();

  const world = {
    /** Sends as many reports, two seconds apart, with these changes. */
    say(change: Partial<Look> = {}, reports = 1): void {
      Object.assign(look, change);
      for (let count = 0; count < reports; count += 1) {
        clock += 2000;
        send();
      }
    },
    look: () => ({ ...look }),
    runout: () => runout.state().runout,
    answer: (empty: boolean) => {
      const current = runout.state().runout;
      if (!current) throw new Error('no run-out');
      return runout.answer(current.id, empty).runout;
    },
    requireResumable: () => runout.requireResumable(),
    assign: (slot: number | 'ext', spool: WorldSpool) =>
      slots.assign(slot === 'ext' ? EXTERNAL : { ams_id: 0, tray_id: slot }, spool.id),
    /** The spool sits in another slot now, which the print has nothing to do with. */
    moved: (spool: WorldSpool, slot: number): void => {
      assignments.put({
        ams_id: 0,
        tray_id: slot,
        spool_id: spool.id,
        source: 'manual',
        tray_uuid: null,
        assigned_at: now(),
        cali_idx: null,
        cali_nozzle: null,
      });
    },
    slots: () => slots.list(),
    record: () => history.byJob(job.id),
    segments: (): RecordSegment[] => history.byJob(job.id)?.segments ?? [],
    /** The segments in short: slot, spool, span, how it ended. */
    spans: () =>
      (history.byJob(job.id)?.segments ?? []).map((segment) => [
        segment.fed_from
          ? `A${segment.slot.tray_id + 1}<A${segment.fed_from.tray_id + 1}`
          : segment.slot.ams_id === 255
            ? 'ext'
            : `A${segment.slot.tray_id + 1}`,
        segment.spool_id,
        segment.from_percent,
        segment.to_percent,
        segment.ended_by,
      ]),
    restart(): void {
      shut();
      open();
      wiring({ type: 'connected', at: date().toISOString() });
      send();
    },
    /** The print ends well. */
    finish(): Booking[] {
      world.say({ state: 'FINISH', percent: 100, layer: layerTotal });
      return bookings;
    },
    /** The print is stopped at the printer's screen. */
    stop(): Booking[] {
      world.say({ state: 'FAILED', error: STOPPED_CODE });
      return bookings;
    },
    /** The bookings in short: spool, grams, and the answer when a run-out ended it (`null`: open). */
    booked: () =>
      bookings.map((booking) => [
        booking.spool_id,
        booking.grams,
        booking.runout ? booking.runout.empty : 'no run-out',
      ]),
  };
  worlds.push({
    close: () => {
      shut();
      db.close();
    },
  });
  return world;
}
export type World = Awaited<ReturnType<typeof startWorld>>;

/** The spools of the cases: the one that ends, a full one, one in another slot. */
export const OLD: WorldSpool = { id: 7, name: 'PLA Black', quantity: 140 };
export const NEW: WorldSpool = { id: 9, name: 'PLA Black new', quantity: 1000 };
export const STANDBY: WorldSpool = { id: 11, name: 'PLA Black standby', quantity: 500 };

/** A print of 100 g from A2, at 60 % of 200 layers. */
export const fromA2 = (options: Partial<WorldOptions> = {}): Promise<World> =>
  startWorld({
    filaments: [{ grams: 100, slot: 1 }],
    spools: { 1: OLD },
    others: [NEW, STANDBY],
    trays: [null, pla(), null, null],
    feed: 1,
    percent: 60,
    layer: 120,
    ...options,
  });

/** The filament of A2 ends and the printer pauses at 63 %, layer 126; `order`: when A2 is reported empty. */
export function runDry(world: World, order: RunoutOrder, change: Partial<Look> = {}): void {
  const without = world.look().trays.map((tray, slot) => (slot === 1 ? null : tray));
  if (order === 'before') {
    world.say({ percent: 60, layer: 120, trays: without });
    world.say({ percent: 61, layer: 122 });
  }
  world.say({
    state: 'PAUSE',
    error: RUNOUT_CODE,
    feed: null,
    percent: 63,
    layer: 126,
    ...(order === 'at' ? { trays: without } : {}),
    ...change,
  });
  if (order === 'after') world.say({ trays: without }, 2);
}
