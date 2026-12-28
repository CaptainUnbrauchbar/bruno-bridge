import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/lib/log.ts';
import { createCameraViewers } from '../../src/services/camera/viewers.ts';
import {
  createPrinterLive,
  LIVE_CLOSE,
  LIVE_DEFAULTS,
  type LiveClient,
  type LivePlugSource,
  type LiveQueueSource,
  type LiveSession,
  type LiveSlicingSource,
  type LiveSlotSource,
  type PrinterLiveOptions,
} from '../../src/services/printer/live.ts';
import type { PrinterService } from '../../src/services/printer/snapshot.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { PrinterLiveMessageSchema, type PrinterLiveMessage } from '../../src/shared/live.ts';
import { offPlugStatus } from '../../src/shared/plug.ts';
import { runoutOf } from '../../src/services/runout/rules.ts';
import type { Runout } from '../../src/shared/runout.ts';
import { ranOut, record } from '../runout/fixtures.ts';
import { PRINTER_SNAPSHOT_VERSION, type PrinterSnapshot } from '../../src/shared/printer.ts';
import type { Slicing } from '../../src/shared/slicing.ts';
import type { SlotEvent, SlotFreshness, SlotList } from '../../src/shared/slots.ts';

/**
 * A printer whose snapshot the test changes; `generated_at` follows the (fake) clock. The text of an HMS entry is its
 * code with the language, and `reads` counts the snapshots read per language (`default` without one).
 */
function fakePrinter() {
  let reading = emptyReading('2026-12-17T10:00:00Z');
  const reads = new Map<string, number>();
  const service: PrinterService = {
    spoolIds: () => new Map(),
    spools: () => [],
    spoolPlaces: () => [],
    snapshot: (language): PrinterSnapshot => {
      reads.set(language ?? 'default', (reads.get(language ?? 'default') ?? 0) + 1);
      return {
        schema_version: PRINTER_SNAPSHOT_VERSION,
        generated_at: new Date().toISOString(),
        source: 'simulation',
        ...structuredClone(reading),
        plate: { state: 'unknown', since: '2026-12-17T10:00:00Z', type: null },
        hms: (reading.hms ?? []).map((entry) => ({
          ...entry,
          message: `${entry.code} ${language ?? 'default'}`,
        })),
        stage: null,
        airduct_mode: null,
      };
    },
  };
  return {
    service,
    reads,
    setNozzle: (current: number) => {
      reading = { ...reading, temperatures: { ...reading.temperatures, nozzle: { current, target: 220 } } };
    },
    setHms: (codes: string[]) => {
      reading = { ...reading, hms: codes.map((code) => ({ code, severity: 'common' as const })) };
    },
  };
}

/** A connection that records what it got. */
function fakeClient() {
  const sent: PrinterLiveMessage[] = [];
  const events: string[] = [];
  let buffered = 0;
  const client: LiveClient = {
    send: (text) => {
      sent.push(PrinterLiveMessageSchema.parse(JSON.parse(text)));
    },
    ping: () => void events.push('ping'),
    close: (code) => void events.push(`close ${code}`),
    terminate: () => void events.push('terminate'),
    buffered: () => buffered,
  };
  const nozzles = () =>
    sent.flatMap((m) => (m.type === 'snapshot' ? [m.snapshot.temperatures.nozzle.current] : []));
  return { client, sent, events, nozzles, setBuffered: (bytes: number) => (buffered = bytes) };
}

function setup(options: Partial<PrinterLiveOptions> = {}) {
  const printer = fakePrinter();
  const live = createPrinterLive({ printer: printer.service, log: silentLogger, ...options });
  return { printer, live };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-17T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the live printer feed', () => {
  it('sends the snapshot first, right when a client connects', () => {
    const { live } = setup();
    const a = fakeClient();

    expect(live.open(a.client)).not.toBeNull();

    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]).toMatchObject({
      type: 'snapshot',
      snapshot: { schema_version: PRINTER_SNAPSHOT_VERSION },
    });
    expect(live.size).toBe(1);
  });

  it('sends nothing while the snapshot does not change, whatever its time says', () => {
    const { live } = setup();
    const a = fakeClient();
    live.open(a.client);

    vi.advanceTimersByTime(10_000);

    expect(a.sent).toHaveLength(1);
  });

  it('sends the first change after a quiet time within one check', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);
    vi.advanceTimersByTime(5_000);

    printer.setNozzle(100);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    expect(a.nozzles()).toEqual([null, 100]);
  });

  it('coalesces a burst of changes into at most one snapshot per second, and the last state arrives', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);
    vi.advanceTimersByTime(2_000);

    // A change every 100 ms for 2.5 s.
    for (let i = 1; i <= 25; i++) {
      printer.setNozzle(i);
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(2_000);

    const snapshots = a.sent.filter((m) => m.type === 'snapshot');
    // The first change within a check, then one per second: about 3 for 2.5 s, never one per change.
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    expect(snapshots.length).toBeLessThanOrEqual(5);
    expect(a.nozzles().at(-1)).toBe(25);
    const times = snapshots.map((m) => (m.type === 'snapshot' ? Date.parse(m.snapshot.generated_at) : 0));
    for (let i = 2; i < times.length; i++) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(LIVE_DEFAULTS.minIntervalMs);
    }
  });

  it('throttles each client on its own: a new one gets the snapshot at once', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);
    vi.advanceTimersByTime(2_000);
    printer.setNozzle(50);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    printer.setNozzle(60);

    const b = fakeClient();
    live.open(b.client);

    expect(b.nozzles()).toEqual([60]);
    expect(a.nozzles()).toEqual([null, 50]);
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);
    expect(a.nozzles()).toEqual([null, 50, 60]);
    expect(b.nozzles()).toEqual([60]);
  });

  it('sends each client the snapshot in its own language, read once per language and check', () => {
    const { live, printer } = setup();
    const english = fakeClient();
    const german = fakeClient();
    const german2 = fakeClient();
    const plain = fakeClient();
    live.open(english.client, { language: 'en' });
    live.open(german.client, { language: 'de' });
    live.open(german2.client, { language: 'de' });
    live.open(plain.client);
    vi.advanceTimersByTime(5_000);
    printer.reads.clear();

    printer.setHms(['0300-9600-0003-0001']);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    const lastMessage = (client: ReturnType<typeof fakeClient>) => {
      const last = client.sent.at(-1);
      return last?.type === 'snapshot' ? last.snapshot.hms?.[0]?.message : undefined;
    };
    expect(lastMessage(english)).toBe('0300-9600-0003-0001 en');
    expect(lastMessage(german)).toBe('0300-9600-0003-0001 de');
    expect(lastMessage(german2)).toBe('0300-9600-0003-0001 de');
    expect(lastMessage(plain)).toBe('0300-9600-0003-0001 default');
    expect(Object.fromEntries(printer.reads)).toEqual({ en: 1, de: 1, default: 1 });
  });

  it('reads no snapshot in a check in which no client is due', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client, { language: 'de' });
    printer.reads.clear();

    // Within the first second after the snapshot of the connection nobody is due.
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs - LIVE_DEFAULTS.checkMs);

    expect(printer.reads.size).toBe(0);
  });

  it('pings every 30 s and sends a heartbeat to a client that got nothing else', () => {
    const { live } = setup();
    const a = fakeClient();
    const session = live.open(a.client) as LiveSession;

    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);

    expect(a.events).toEqual(['ping']);
    expect(a.sent.at(-1)).toEqual({ type: 'heartbeat', sent_at: '2026-12-17T12:00:30Z' });
    session.pong();
    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);
    expect(a.events).toEqual(['ping', 'ping']);
    expect(a.sent.filter((m) => m.type === 'heartbeat')).toHaveLength(2);
  });

  it('sends no heartbeat to a client that got a snapshot in the meantime', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);

    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs - 5_000);
    printer.setNozzle(30);
    vi.advanceTimersByTime(5_000);

    expect(a.events).toEqual(['ping']);
    expect(a.sent.filter((m) => m.type === 'heartbeat')).toHaveLength(0);
  });

  it('cuts off a client that did not answer the last ping', () => {
    const { live } = setup();
    const a = fakeClient();
    const b = fakeClient();
    live.open(a.client);
    const sessionB = live.open(b.client) as LiveSession;

    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);
    sessionB.pong();
    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);

    expect(a.events).toEqual(['ping', 'terminate']);
    expect(b.events).toEqual(['ping', 'ping']);
    expect(live.size).toBe(1);
  });

  it('cuts off a client that does not read', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);

    a.setBuffered(LIVE_DEFAULTS.maxBufferedBytes + 1);
    printer.setNozzle(80);
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);

    expect(a.events).toEqual(['terminate']);
    expect(live.size).toBe(0);
  });

  it('accepts no more than the cap of connections', () => {
    const { live } = setup({ maxClients: 2 });

    expect(live.open(fakeClient().client)).not.toBeNull();
    const second = live.open(fakeClient().client) as LiveSession;
    expect(live.accepting()).toBe(false);
    expect(live.open(fakeClient().client)).toBeNull();

    second.closed();
    expect(live.accepting()).toBe(true);
  });

  it('closes a connection whose snapshot cannot be read, and frees its place at once', () => {
    const { live, printer } = setup({ maxClients: 1 });
    const read = printer.service.snapshot;
    printer.service.snapshot = () => {
      throw new Error('the printer state is broken');
    };
    const a = fakeClient();

    expect(() => live.open(a.client)).toThrow('the printer state is broken');

    expect(a.events).toEqual([`close ${LIVE_CLOSE.internalError}`]);
    expect(live.size).toBe(0);
    expect(live.accepting()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // The next connection gets its snapshot as ever.
    printer.service.snapshot = read;
    const b = fakeClient();
    expect(live.open(b.client)).not.toBeNull();
    expect(b.sent.map((m) => m.type)).toEqual(['snapshot']);
  });

  it('stops checking when the last client is gone', () => {
    const { live } = setup();
    const session = live.open(fakeClient().client) as LiveSession;
    expect(vi.getTimerCount()).toBe(2);

    session.closed();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes every connection with 1001 when the bridge stops, and takes no new one', async () => {
    const { live } = setup();
    const a = fakeClient();
    const b = fakeClient();
    const sessionA = live.open(a.client) as LiveSession;
    const sessionB = live.open(b.client) as LiveSession;

    const closing = live.close();
    expect(a.events).toEqual([`close ${LIVE_CLOSE.goingAway}`]);
    expect(b.events).toEqual([`close ${LIVE_CLOSE.goingAway}`]);
    sessionA.closed();
    sessionB.closed();
    await closing;

    expect(live.size).toBe(0);
    expect(live.accepting()).toBe(false);
    expect(live.open(fakeClient().client)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts off a client that does not answer the close in time', async () => {
    const { live } = setup();
    const a = fakeClient();
    live.open(a.client);

    const closing = live.close();
    await vi.advanceTimersByTimeAsync(LIVE_DEFAULTS.closeGraceMs);
    await closing;

    expect(a.events).toEqual([`close ${LIVE_CLOSE.goingAway}`, 'terminate']);
    expect(live.size).toBe(0);
  });

  it('stops at once without clients', async () => {
    const { live } = setup();

    await live.close();

    expect(live.accepting()).toBe(false);
  });
});

describe('the slots in the live feed', () => {
  const FRESH: SlotFreshness = { fresh: true, stale_since: null, stale_reason: null };
  const AWAITING: SlotFreshness = {
    fresh: false,
    stale_since: '2026-12-17T11:59:00Z',
    stale_reason: 'awaiting_slots',
  };

  /** A slot assignment whose freshness the test sets; `lists` counts how often the list was read. */
  function fakeSlots(options: { freshness?: boolean } = {}) {
    let freshness = FRESH;
    let lists = 0;
    const listeners = new Set<(event: SlotEvent, list: SlotList) => void>();
    const list = (): SlotList => {
      lists += 1;
      return { slots: [], spools_stale: false, spools_synced_at: null, ...freshness };
    };
    const source: LiveSlotSource = {
      list,
      subscribe(listener) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      ...(options.freshness === false ? {} : { freshness: () => freshness }),
    };
    return {
      source,
      lists: () => lists,
      set: (next: SlotFreshness) => {
        freshness = next;
      },
      assigned() {
        const event: SlotEvent = {
          kind: 'assigned',
          ams_id: 0,
          tray_id: 1,
          spool_id: 2,
          source: 'manual',
          reason: null,
        };
        for (const listener of listeners) {
          listener(event, { slots: [], ...freshness, spools_stale: false, spools_synced_at: null });
        }
      },
    };
  }
  const slotsOf = (client: ReturnType<typeof fakeClient>) =>
    client.sent.flatMap((m) => (m.type === 'slots' ? [m] : []));

  it('say with the list whether it is the printer’s right now', () => {
    const slots = fakeSlots();
    slots.set(AWAITING);
    const { live } = setup({ slots: slots.source });
    const panel = fakeClient();
    const slicer = fakeClient();

    live.open(panel.client, { slots: true });
    live.open(slicer.client);

    expect(slotsOf(panel)).toEqual([
      { type: 'slots', event: null, slots: [], ...AWAITING, spools_stale: false, spools_synced_at: null },
    ]);
    expect(slotsOf(slicer)).toEqual([]);
  });

  it('send the list again within one check when it stops or starts being the printer’s, and only then', () => {
    const slots = fakeSlots();
    const { live } = setup({ slots: slots.source });
    const panel = fakeClient();
    const slicer = fakeClient();
    live.open(panel.client, { slots: true });
    live.open(slicer.client);
    vi.advanceTimersByTime(10_000);
    expect(slotsOf(panel)).toHaveLength(1);
    const read = slots.lists();

    // The printer reconnects and has not said what is in the slots: no event of the slot assignment tells that.
    slots.set(AWAITING);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    expect(slotsOf(panel).at(-1)).toEqual({
      type: 'slots',
      event: null,
      slots: [],
      ...AWAITING,
      spools_stale: false,
      spools_synced_at: null,
    });
    // Eighty more checks, short of the time a client that answers no ping is cut off.
    vi.advanceTimersByTime(20_000);
    expect(slotsOf(panel)).toHaveLength(2);
    // The list was read once for the message, not at every check.
    expect(slots.lists()).toBe(read + 1);

    slots.set(FRESH);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    expect(slotsOf(panel)).toHaveLength(3);
    expect(slotsOf(panel).at(-1)).toMatchObject({ event: null, fresh: true, stale_reason: null });
    expect(slotsOf(slicer)).toEqual([]);
  });

  it('send the list again when only the spools’ copy stops or starts being the app’s', () => {
    const slots = fakeSlots();
    const { live } = setup({ slots: slots.source });
    const panel = fakeClient();
    live.open(panel.client, { slots: true });

    slots.set({ ...FRESH, spools_stale: true, spools_synced_at: '2026-12-17T11:50:00Z' } as SlotFreshness);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    expect(slotsOf(panel).at(-1)).toMatchObject({
      event: null,
      fresh: true,
      spools_stale: true,
      spools_synced_at: '2026-12-17T11:50:00Z',
    });
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs * 4);
    expect(slotsOf(panel)).toHaveLength(2);

    slots.set({ ...FRESH, spools_stale: false, spools_synced_at: '2026-12-17T12:00:00Z' } as SlotFreshness);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    expect(slotsOf(panel).at(-1)).toMatchObject({
      spools_stale: false,
      spools_synced_at: '2026-12-17T12:00:00Z',
    });
  });

  it('tell a change of the reason as well', () => {
    const slots = fakeSlots();
    const { live } = setup({ slots: slots.source });
    const panel = fakeClient();
    live.open(panel.client, { slots: true });

    slots.set({ fresh: false, stale_since: '2026-12-17T11:59:00Z', stale_reason: 'printer_unreachable' });
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    slots.set(AWAITING);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    expect(slotsOf(panel).map((m) => m.stale_reason)).toEqual([
      null,
      'printer_unreachable',
      'awaiting_slots',
    ]);
  });

  it('do not repeat what a message of an assignment has already said', () => {
    const slots = fakeSlots();
    const { live } = setup({ slots: slots.source });
    const panel = fakeClient();
    live.open(panel.client, { slots: true });

    slots.set(AWAITING);
    slots.assigned();
    vi.advanceTimersByTime(10_000);

    expect(slotsOf(panel)).toHaveLength(2);
    expect(slotsOf(panel).at(-1)).toMatchObject({ event: { kind: 'assigned' }, ...AWAITING });
  });

  it('send only the events where the slot assignment cannot say how fresh its list is', () => {
    const slots = fakeSlots({ freshness: false });
    const { live } = setup({ slots: slots.source });
    const panel = fakeClient();
    live.open(panel.client, { slots: true });

    slots.set(AWAITING);
    vi.advanceTimersByTime(10_000);

    expect(slotsOf(panel)).toHaveLength(1);
  });

  it('tell a client that connects later what the others were told before', () => {
    const slots = fakeSlots();
    const { live } = setup({ slots: slots.source });
    const first = fakeClient();
    live.open(first.client, { slots: true });
    slots.set(AWAITING);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    const late = fakeClient();
    live.open(late.client, { slots: true });
    vi.advanceTimersByTime(10_000);

    expect(slotsOf(first)).toHaveLength(2);
    expect(slotsOf(late)).toEqual([
      { type: 'slots', event: null, slots: [], ...AWAITING, spools_stale: false, spools_synced_at: null },
    ]);
  });

  it('close a connection whose list cannot be read, and take it out at once', () => {
    const slots = fakeSlots();
    const { live } = setup({ slots: slots.source });
    const other = fakeClient();
    live.open(other.client);
    slots.source.list = () => {
      throw new Error('the slot list is broken');
    };
    const panel = fakeClient();

    expect(() => live.open(panel.client, { slots: true })).toThrow('the slot list is broken');

    expect(panel.events).toEqual([`close ${LIVE_CLOSE.internalError}`]);
    expect(live.size).toBe(1);
    // Never pinged or cut off later: it is gone.
    vi.advanceTimersByTime(2 * LIVE_DEFAULTS.heartbeatMs);
    expect(panel.events).toEqual([`close ${LIVE_CLOSE.internalError}`]);
  });
});

describe('the queue in the live feed', () => {
  /** A queue whose revision the test moves; `reads` counts how often the feed asked for it. */
  function fakeQueue() {
    let count = 1;
    let reads = 0;
    const markOf = () => ({
      revision: `r-${count}`,
      changed_at: '2026-12-17T12:00:00Z',
      summary: {
        plate: 'clear' as const,
        active_job_id: null,
        queued: count,
        highest_job_id: count,
        ended_total: 0,
      },
    });
    const source: LiveQueueSource = {
      current: () => {
        reads += 1;
        return markOf();
      },
    };
    return {
      source,
      reads: () => reads,
      change: () => {
        count += 1;
      },
    };
  }
  const queueOf = (client: ReturnType<typeof fakeClient>) =>
    client.sent.flatMap((m) => (m.type === 'queue' ? [m] : []));

  it('sends the revision right after the snapshot to a client of the queue, and none to another', () => {
    const queue = fakeQueue();
    const { live } = setup({ queue: queue.source });
    const panel = fakeClient();
    const slicer = fakeClient();

    live.open(panel.client, { queue: true });
    live.open(slicer.client);

    expect(panel.sent.map((m) => m.type)).toEqual(['snapshot', 'queue']);
    expect(queueOf(panel)[0]).toMatchObject({ type: 'queue', revision: 'r-1', summary: { queued: 1 } });
    expect(queueOf(slicer)).toEqual([]);
  });

  it('sends a new revision within a check after a quiet time, nothing while it stays', () => {
    const queue = fakeQueue();
    const { live } = setup({ queue: queue.source });
    const panel = fakeClient();
    live.open(panel.client, { queue: true });
    vi.advanceTimersByTime(10_000);
    expect(queueOf(panel)).toHaveLength(1);

    queue.change();
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    expect(queueOf(panel).map((m) => m.revision)).toEqual(['r-1', 'r-2']);
  });

  it('coalesces a burst of changes into one message per second, the last state arriving', () => {
    const queue = fakeQueue();
    const { live } = setup({ queue: queue.source });
    const panel = fakeClient();
    live.open(panel.client, { queue: true });
    vi.advanceTimersByTime(5_000);

    for (let i = 0; i < 8; i++) {
      queue.change();
      vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    }
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);

    const revisions = queueOf(panel).map((m) => m.revision);
    expect(revisions.length).toBeLessThanOrEqual(1 + 3);
    expect(revisions.at(-1)).toBe('r-9');
  });

  it('reads the revision once per look for all clients, and not at all without a client of the queue', () => {
    const queue = fakeQueue();
    const { live } = setup({ queue: queue.source });
    const slicer = fakeClient();
    live.open(slicer.client);
    vi.advanceTimersByTime(10_000);
    expect(queue.reads()).toBe(0);

    const a = fakeClient();
    const b = fakeClient();
    live.open(a.client, { queue: true });
    live.open(b.client, { queue: true });
    const afterOpen = queue.reads();
    queue.change();
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);

    expect(queue.reads() - afterOpen).toBe(1);
    expect(queueOf(a).at(-1)?.revision).toBe('r-2');
    expect(queueOf(b).at(-1)?.revision).toBe('r-2');
  });

  it('cuts off a client that does not read, at the queue message', () => {
    const queue = fakeQueue();
    const { live } = setup({ queue: queue.source });
    const slow = fakeClient();
    live.open(slow.client, { queue: true });
    vi.advanceTimersByTime(5_000);

    slow.setBuffered(LIVE_DEFAULTS.maxBufferedBytes + 1);
    queue.change();
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    expect(slow.events).toContain('terminate');
    expect(live.size).toBe(0);
  });
});

describe('the run-out in the live feed', () => {
  const runoutsOf = (client: ReturnType<typeof fakeClient>) =>
    client.sent.flatMap((m) => (m.type === 'runout' ? [m.runout?.empty] : []));
  const RUNOUT = runoutOf({
    record: record(ranOut()),
    reading: { state: 'paused' },
    slots: { fresh: true, slots: [] },
    spool: () => null,
    taken: () => ({ grams: 0, carries: true }),
    booked: true,
  }) as Runout;

  it('goes to a client of it at once when there is one, on every change, and once more when it is over', () => {
    let runout: Runout | null = RUNOUT;
    const { live } = setup({ runout: { state: () => ({ runout }) } });
    const panel = fakeClient();
    const slicer = fakeClient();
    live.open(panel.client, { runout: true });
    live.open(slicer.client);
    expect(runoutsOf(panel)).toEqual([null]);

    vi.advanceTimersByTime(5_000);
    expect(runoutsOf(panel)).toEqual([null]);
    runout = { ...RUNOUT, empty: true };
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);
    expect(runoutsOf(panel)).toEqual([null, true]);
    runout = null;
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);
    expect(runoutsOf(panel)).toEqual([null, true, undefined]);
    expect(runoutsOf(slicer)).toEqual([]);
  });

  it('says nothing to a client while there is none', () => {
    const { live } = setup({ runout: { state: () => ({ runout: null }) } });
    const panel = fakeClient();
    live.open(panel.client, { runout: true });
    vi.advanceTimersByTime(10_000);
    expect(panel.sent.map((m) => m.type)).toEqual(['snapshot']);
  });
});

describe('the plug in the live feed', () => {
  /** A plug whose power the test moves; `reads` counts how often the feed asked for its status. */
  function fakePlug() {
    let power = 13.2;
    let reads = 0;
    const source: LivePlugSource = {
      status: () => {
        reads += 1;
        return { ...offPlugStatus(), configured: true, state: 'on', power_w: power };
      },
    };
    return {
      source,
      reads: () => reads,
      setPower: (watts: number) => {
        power = watts;
      },
    };
  }
  const plugOf = (client: ReturnType<typeof fakeClient>) =>
    client.sent.flatMap((m) => (m.type === 'plug' ? [m.plug.power_w] : []));

  it('sends the plug right after the queue to a client of the plug, and none to another', () => {
    const plug = fakePlug();
    const { live } = setup({ plug: plug.source });
    const panel = fakeClient();
    const slicer = fakeClient();

    live.open(panel.client, { plug: true });
    live.open(slicer.client);

    expect(panel.sent.map((m) => m.type)).toEqual(['snapshot', 'plug']);
    expect(plugOf(panel)).toEqual([13.2]);
    expect(plugOf(slicer)).toEqual([]);
  });

  it('sends a change within a second, at most one per second, and nothing while it stays', () => {
    const plug = fakePlug();
    const { live } = setup({ plug: plug.source });
    const panel = fakeClient();
    live.open(panel.client, { plug: true });
    vi.advanceTimersByTime(10_000);
    expect(plugOf(panel)).toEqual([13.2]);

    for (let i = 1; i <= 8; i++) {
      plug.setPower(13.2 + i);
      vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    }
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);

    const powers = plugOf(panel);
    expect(powers.length).toBeLessThanOrEqual(1 + 3);
    expect(powers.at(-1)).toBe(21.2);
  });

  it('reads the status once per look for all clients, and not at all without a client of the plug', () => {
    const plug = fakePlug();
    const { live } = setup({ plug: plug.source });
    live.open(fakeClient().client);
    vi.advanceTimersByTime(10_000);
    expect(plug.reads()).toBe(0);

    const a = fakeClient();
    const b = fakeClient();
    live.open(a.client, { plug: true });
    live.open(b.client, { plug: true });
    const afterOpen = plug.reads();
    plug.setPower(150);
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);

    expect(plug.reads() - afterOpen).toBe(1);
    expect(plugOf(a).at(-1)).toBe(150);
    expect(plugOf(b).at(-1)).toBe(150);
  });

  it('sends no plug message on a bridge without a plug', () => {
    const { live } = setup();
    const panel = fakeClient();
    live.open(panel.client, { plug: true });
    vi.advanceTimersByTime(5_000);
    expect(plugOf(panel)).toEqual([]);
  });
});

describe('the slicings in the live feed', () => {
  /** Slicings the test moves along; the text of a failure is its code with the language it was asked in. */
  function fakeSlicings() {
    let current: Slicing['status'] | null = null;
    const listeners = new Set<Parameters<LiveSlicingSource['subscribe']>[0]>();
    const shown =
      (status: Slicing['status']) =>
      (language: string | undefined): Slicing => ({
        id: '0f8fad5b-d9cb-469f-a165-70867728950e',
        request_id: 12,
        file_id: 1,
        filename: 'box.stl',
        plate: null,
        status,
        status_since: '2026-12-20T12:00:00Z',
        created_at: '2026-12-20T12:00:00Z',
        ended_at: status === 'failed' ? '2026-12-20T12:00:09Z' : null,
        profile: { id: 'server:Fine', name: 'Fine' },
        nozzle: { diameter_mm: 0.4, flow: 'standard' },
        target: { kind: 'external' },
        spool_id: null,
        origin: 'admin',
        filament: null,
        filaments: [],
        filament_changes: null,
        rotate: { x: 0, y: 0, z: 0 },
        orient: false,
        copies: 1,
        others: [],
        plate_type: 'textured_plate',
        replaces_job_id: null,
        fetched_bytes: null,
        total_bytes: 684,
        error:
          status === 'failed'
            ? { code: 'timeout', message: `timeout ${language ?? 'default'}`, detail: null, exit_code: 124 }
            : null,
        warnings: [],
        job_id: null,
        result: null,
      });
    const source: LiveSlicingSource = {
      active: (language) => (current === null || current === 'failed' ? null : shown(current)(language)),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    return {
      source,
      listeners,
      move(status: Slicing['status']) {
        current = status;
        for (const listener of listeners) listener(shown(status));
      },
    };
  }
  const statuses = (client: ReturnType<typeof fakeClient>) =>
    client.sent.flatMap((m) => (m.type === 'slicing' ? [m.slicing.status] : []));

  it('tell the admin of every change of a slicing at once, and nobody else', () => {
    const slicing = fakeSlicings();
    const { live } = setup({ slicing: slicing.source });
    const admin = fakeClient();
    const panel = fakeClient();
    live.open(admin.client, { slicing: true });
    live.open(panel.client);

    slicing.move('fetching');
    slicing.move('slicing');
    slicing.move('importing');

    expect(statuses(admin)).toEqual(['fetching', 'slicing', 'importing']);
    expect(statuses(panel)).toEqual([]);
  });

  it('send nothing to a client that connects while no slicing is under way', () => {
    const slicing = fakeSlicings();
    const { live } = setup({ slicing: slicing.source });
    const admin = fakeClient();

    live.open(admin.client, { slicing: true });
    vi.advanceTimersByTime(5_000);

    expect(admin.sent.map((m) => m.type)).toEqual(['snapshot']);
  });

  it('tell a client that connects during a slicing where it stands, after everything else', () => {
    const slicing = fakeSlicings();
    const { live } = setup({ slicing: slicing.source, plug: { status: () => offPlugStatus() } });
    slicing.move('slicing');
    const late = fakeClient();

    live.open(late.client, { plug: true, slicing: true });

    expect(late.sent.map((m) => m.type)).toEqual(['snapshot', 'plug', 'slicing']);
    expect(statuses(late)).toEqual(['slicing']);
  });

  it('send each client the texts of a slicing in its own language', () => {
    const slicing = fakeSlicings();
    const { live } = setup({ slicing: slicing.source });
    const german = fakeClient();
    const english = fakeClient();
    const plain = fakeClient();
    live.open(german.client, { slicing: true, language: 'de' });
    live.open(english.client, { slicing: true, language: 'en' });
    live.open(plain.client, { slicing: true });

    slicing.move('failed');

    const text = (client: ReturnType<typeof fakeClient>) =>
      client.sent.flatMap((m) => (m.type === 'slicing' ? [m.slicing.error?.message] : []));
    expect(text(german)).toEqual(['timeout de']);
    expect(text(english)).toEqual(['timeout en']);
    expect(text(plain)).toEqual(['timeout default']);
  });

  it('send none on a bridge that does not slice, and stop listening when the feed closes', async () => {
    const off = setup();
    const admin = fakeClient();
    off.live.open(admin.client, { slicing: true });
    expect(statuses(admin)).toEqual([]);

    const slicing = fakeSlicings();
    const { live } = setup({ slicing: slicing.source });
    expect(slicing.listeners.size).toBe(1);
    await live.close();
    expect(slicing.listeners.size).toBe(0);
  });
});

describe('who watches the camera in the live feed', () => {
  it('goes to a client of the list when it connects, also an empty one, and at once at every change', () => {
    const viewers = createCameraViewers({ log: silentLogger });
    const { live } = setup({ viewers });
    const panel = fakeClient();
    const slicer = fakeClient();
    live.open(panel.client, { viewers: true });
    live.open(slicer.client);
    const listsOf = (client: ReturnType<typeof fakeClient>) =>
      client.sent.flatMap((m) => (m.type === 'camera_viewers' ? [m.viewers.map(({ name }) => name)] : []));

    const guest = { id: 'user:7', name: 'Mara Beispiel', admin: false, since: '2026-12-17T14:00:00Z' };
    viewers.fromApp([guest]);
    viewers.fromApp([guest]);
    viewers.fromApp([]);

    expect(listsOf(panel)).toEqual([[], ['Mara Beispiel'], []]);
    expect(listsOf(slicer)).toEqual([]);
  });
});
