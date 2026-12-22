// The live printer feed behind the WebSocket (step 1.10): every connected client gets the snapshot at once and then
// each change of it, throttled per client. No Hono and no `ws` here – the route hands in each connection as a
// `LiveClient`.
//
// Where changes come from: the snapshot service, read every `checkMs` while at least one client is connected. It
// covers every source alike – the state store fed by MQTT or the replay, the clock-driven simulation, the plate of
// the queue – and costs one snapshot per tick and language (below), nothing while nobody listens or no client is
// due. A client gets a snapshot when it differs from the last one it got (`generated_at` aside) and its last one is
// at least `minIntervalMs` old: the first change after a quiet time goes out within one tick, a burst of changes is
// coalesced into one message per interval, and the last state always arrives.
//
// Dead clients: every `heartbeatMs` each client gets a WebSocket ping; one that has not answered the previous ping
// is cut off. A client that got nothing else in that time gets a `heartbeat` message, so that a browser – which
// never sees pings – can tell a quiet printer from a dead connection. A client that does not read (more than
// `maxBufferedBytes` waiting to be sent) is cut off too.
//
// NFC (AP-30): a client the route lets see the reader (admin and panel, not the slicer) gets an `nfc` message with
// the NFC state right after the first snapshot, and one for every event of the NFC service at once, unthrottled –
// a tag placed is something a person waits for, and such events are rare.
//
// Slots (AP-33): the same for the spools in the slots – a `slots` message with the list right after the first
// snapshot (after the NFC state), and one at every change of an assignment, for admin and panel. The message says
// whether the list is the printer's right now (`fresh`); that can change without any event – a printer that goes
// quiet – so every tick compares it with what each client was told and sends the list again when it differs.
//
// Load window (AP-33, step 2): the same again – a `spool_load` message with its state after the slots, and one at
// every event of the window (opened, slot detected, set up, ended), for admin and panel.
//
// Queue (to-do `live-queue-message`): for admin and panel, a `queue` message with the queue's revision right after the
// load window, and again whenever the revision changed – a change marker, the client fetches `GET /api/queue` itself
// (with its own `ended` and language). The revision is read at most once per `minIntervalMs` for all clients, and only
// reads the queue after it notified (`src/services/queue/revision.ts`), so a quiet queue costs nothing and a burst of
// changes is one message per second, the last state always arriving.
//
// Plug (AP-44): for admin and panel on a bridge with a smart plug, a `plug` message with the plug's status right after
// the queue's revision, and again whenever it changed – read at most once per `minIntervalMs` for all clients and
// compared with what each was told, so that a change no event names (a value that went stale, a printer that cooled
// down, which changes what an `off` would do) arrives too.
//
// Run-out (to-do `print-multi-spool-runout`): for admin and panel, a `runout` message with the run-out of the print
// that runs whenever it changed, compared and at most once per `minIntervalMs` like the plug's status; when the
// connection opens only if there is one.
//
// Slicing (AP-60): for the admin, a `slicing` message at every change of a slicing on the server, and one right after
// the plug's status when the connection opens while a slicing is under way. A slicing carries texts (why it failed),
// so it is serialised once per language of the clients it goes to. Its changes are few: a handful per slicing, and
// the bytes fetched at most once a second.
//
// Camera viewers: for admin and panel on a bridge with a camera, a `camera_viewers` message with everybody who watches
// when the connection opens (also an empty list: the display helper compares with it), and one at once at every change.
//
// Language (AP-43): the snapshot carries the texts of the printer's codes, so each client has a language (the route
// takes the ticket's, else the handshake's `Accept-Language`). A tick reads the snapshot once per language that a
// due client has, and once more for due clients opened without a language (the snapshot service's default; the
// route always gives one), and serialises each once for all of them. The texts follow the codes alone, so a change
// shows in every language at the same time.

import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { CameraViewer } from '../../shared/camera-viewers.ts';
import type { Language } from '../../shared/i18n/core.ts';
import type { PrinterLiveMessage } from '../../shared/live.ts';
import type { NfcEvent, NfcState } from '../../shared/nfc.ts';
import type { PlugStatus } from '../../shared/plug.ts';
import type { PrinterSnapshot } from '../../shared/printer.ts';
import type { RunoutState } from '../../shared/runout.ts';
import type { Slicing } from '../../shared/slicing.ts';
import type { SlotEvent, SlotFreshness, SlotList } from '../../shared/slots.ts';
import type { SpoolLoadEvent, SpoolLoadState } from '../../shared/spool-load.ts';
import type { QueueMark } from '../queue/revision.ts';
import type { PrinterService } from './snapshot.ts';

export const LIVE_DEFAULTS = {
  /** How often the snapshot is compared with what the clients have. */
  checkMs: 250,
  /** At most one snapshot per client in this time. */
  minIntervalMs: 1000,
  /** Ping and heartbeat. A dead client is gone after twice this time at most. */
  heartbeatMs: 30_000,
  /** Connections at once; the app, a phone or two and the panel need a handful. */
  maxClients: 16,
  /** Bytes waiting to be sent before a client counts as not reading. A snapshot is a few kilobytes. */
  maxBufferedBytes: 1024 * 1024,
  /** How long the stop waits for clients to answer the close before cutting them off. */
  closeGraceMs: 1000,
};

/** Close codes of RFC 6455 the feed uses. */
export const LIVE_CLOSE = {
  /** The bridge stops. */
  goingAway: 1001,
  /** The bridge could not read what a new connection gets first: reconnect as after any close. */
  internalError: 1011,
  /** Too many connections: try again later. */
  tryAgainLater: 1013,
} as const;

/** One WebSocket connection, as the route hands it in. */
export interface LiveClient {
  send(text: string): void;
  ping(): void;
  close(code: number, reason: string): void;
  /** Drops the connection without a closing handshake. */
  terminate(): void;
  /** Bytes queued and not yet sent. */
  buffered(): number;
}

/** What the route reports back about a connection it opened. */
export interface LiveSession {
  /** The client answered a ping. */
  pong(): void;
  /** The connection is closed, by either side. */
  closed(): void;
}

/** What the feed needs of the NFC service. */
export interface LiveNfcSource {
  state(): NfcState;
  subscribe(listener: (event: NfcEvent | null, state: NfcState) => void): () => void;
}

/** What the feed needs of the slot assignment. */
export interface LiveSlotSource {
  list(): SlotList;
  /** `event` is `null` when only the spools of the copy changed. */
  subscribe(listener: (event: SlotEvent | null, list: SlotList) => void): () => void;
  /**
   * Whether the list is the printer's now and its spools the app's, read every tick; without it only the events send
   * the list.
   */
  freshness?(): SlotFreshness & Partial<Pick<SlotList, 'spools_stale' | 'spools_synced_at'>>;
  /** Asks the app for the spools' current data in the background, as a client that shows the slots connects. */
  freshen?(): void;
}

/** What the feed needs of the load window. */
export interface LiveSpoolLoadSource {
  state(): SpoolLoadState;
  subscribe(listener: (event: SpoolLoadEvent | null, state: SpoolLoadState) => void): () => void;
}

/** What the feed needs of the list of who watches the camera. */
export interface LiveViewersSource {
  list(): CameraViewer[];
  subscribe(listener: (viewers: CameraViewer[]) => void): () => void;
}

/** What the feed needs of the smart plug: its status, read when the feed looks (AP-44). */
export interface LivePlugSource {
  status(): PlugStatus;
}

/** What the feed needs of the run-out of the print that runs, read when the feed looks. */
export interface LiveRunoutSource {
  state(): RunoutState;
}

/** What the feed needs of the queue: its revision, read when the feed looks (to-do `live-queue-message`). */
export interface LiveQueueSource {
  current(): QueueMark;
}

/** What the feed needs of the slicings (AP-60). */
export interface LiveSlicingSource {
  /** The slicing under way in a language (the default one without), or `null`. */
  active(language: Language | undefined): Slicing | null;
  /** Every change of a slicing; `view` gives the slicing afterwards in a language. */
  subscribe(listener: (view: (language: Language | undefined) => Slicing) => void): () => void;
}

export type LiveOpenOptions = {
  /** Whether this client gets the NFC messages (admin and panel). */
  nfc?: boolean;
  /** Whether this client gets the `slots` messages (admin and panel). */
  slots?: boolean;
  /** Whether this client gets the `spool_load` messages (admin and panel). */
  spoolLoad?: boolean;
  /** Whether this client gets the `queue` messages (admin and panel). */
  queue?: boolean;
  /** Whether this client gets the `plug` messages (admin and panel). */
  plug?: boolean;
  /** Whether this client gets the `runout` messages (admin and panel). */
  runout?: boolean;
  /** Whether this client gets the `camera_viewers` messages (admin and panel). */
  viewers?: boolean;
  /** Whether this client gets the `slicing` messages (admin). */
  slicing?: boolean;
  /** The language of the snapshot's texts for this client; the snapshot service's default unless given. */
  language?: Language;
};

export interface PrinterLive {
  /**
   * Registers a connection and sends it the snapshot; `null` when full or stopping (the route closes it then). When
   * what it gets first cannot be read, the connection is closed (1011) and gone at once, and the error is thrown.
   */
  open(client: LiveClient, options?: LiveOpenOptions): LiveSession | null;
  /** Whether a new connection would be accepted. */
  accepting(): boolean;
  /** Connections open now. */
  readonly size: number;
  /** Closes every connection (1001) and accepts no new one; resolves when all are gone. */
  close(): Promise<void>;
}

export type PrinterLiveOptions = Partial<typeof LIVE_DEFAULTS> & {
  printer: PrinterService;
  /** The NFC service; without one no client gets NFC messages. */
  nfc?: LiveNfcSource | null;
  /** The slot assignment; without one no client gets `slots` messages. */
  slots?: LiveSlotSource | null;
  /** The load window; without one no client gets `spool_load` messages. */
  spoolLoad?: LiveSpoolLoadSource | null;
  /** The queue's revision; without one no client gets `queue` messages. */
  queue?: LiveQueueSource | null;
  /** The smart plug; without one no client gets `plug` messages. */
  plug?: LivePlugSource | null;
  /** The run-out of the print that runs; without it no client gets `runout` messages. */
  runout?: LiveRunoutSource | null;
  /** Who watches the camera; without one (no camera) no client gets `camera_viewers` messages. */
  viewers?: LiveViewersSource | null;
  /** The slicings; without them no client gets `slicing` messages. */
  slicing?: LiveSlicingSource | null;
  log: Logger;
  now?: () => number;
};

type Entry = {
  client: LiveClient;
  /** The snapshot this client has, without `generated_at`. */
  lastKey: string | null;
  lastSnapshotAt: number;
  lastSentAt: number;
  /** What the last `slots` message told this client about the list's freshness; `null` before the first one. */
  slotsFreshness: string | null;
  /** Answered the last ping. */
  alive: boolean;
  /** Gets the NFC messages. */
  nfc: boolean;
  /** Gets the `slots` messages. */
  slots: boolean;
  /** Gets the `spool_load` messages. */
  spoolLoad: boolean;
  /** Gets the `queue` messages. */
  queue: boolean;
  /** The queue's revision the last `queue` message told this client; `null` before the first one. */
  queueRevision: string | null;
  /** Gets the `camera_viewers` messages. */
  viewers: boolean;
  /** Gets the `plug` messages. */
  plug: boolean;
  /** The `plug` message this client got last; `null` before the first one. */
  plugText: string | null;
  /** Gets the `runout` messages. */
  runout: boolean;
  /** The last `runout` message this client got; `null` before the first one: it knows of none. */
  runoutText: string | null;
  /** Gets the `slicing` messages. */
  slicing: boolean;
  /** The language of its snapshots; `undefined` the snapshot service's default. */
  language: Language | undefined;
  onGone?: () => void;
};

/** A snapshot in one language as a tick reads it, serialised once when the first client is due for it. */
type View = { snapshot: PrinterSnapshot; key: string; text?: string };

/** A snapshot as compared: everything but the time it was put together. */
function keyOf(snapshot: PrinterSnapshot): string {
  const { generated_at: _generatedAt, ...rest } = snapshot;
  return JSON.stringify(rest);
}

export function createPrinterLive(options: PrinterLiveOptions): PrinterLive {
  const {
    printer,
    log,
    now = Date.now,
    nfc = null,
    slots = null,
    spoolLoad = null,
    queue = null,
    plug = null,
    runout = null,
    viewers = null,
    slicing = null,
  } = options;
  // A limit given as `undefined` keeps its default.
  const given = Object.entries(options).filter(([key, value]) => key in LIVE_DEFAULTS && value !== undefined);
  const o: typeof LIVE_DEFAULTS = { ...LIVE_DEFAULTS, ...Object.fromEntries(given) };
  const entries = new Set<Entry>();
  let checkTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let stopping = false;

  function startTimers() {
    if (checkTimer) return;
    checkTimer = setInterval(check, o.checkMs);
    heartbeatTimer = setInterval(heartbeat, o.heartbeatMs);
  }

  function stopTimers() {
    clearInterval(checkTimer);
    clearInterval(heartbeatTimer);
    checkTimer = undefined;
    heartbeatTimer = undefined;
  }

  function remove(entry: Entry) {
    if (!entries.delete(entry)) return;
    if (entries.size === 0) stopTimers();
    entry.onGone?.();
  }

  function cutOff(entry: Entry, why: string) {
    log.info('Live client cut off', { why, clients: entries.size - 1 });
    remove(entry);
    try {
      entry.client.terminate();
    } catch {
      // Already gone.
    }
  }

  /** Sends one message; a client that cannot take it is cut off. */
  function deliver(entry: Entry, text: string): boolean {
    if (entry.client.buffered() > o.maxBufferedBytes) {
      cutOff(entry, 'not reading');
      return false;
    }
    try {
      entry.client.send(text);
    } catch {
      cutOff(entry, 'send failed');
      return false;
    }
    entry.lastSentAt = now();
    return true;
  }

  function sendSnapshot(entry: Entry, snapshot: PrinterSnapshot, key: string, text?: string) {
    const message: PrinterLiveMessage = { type: 'snapshot', snapshot };
    if (!deliver(entry, text ?? JSON.stringify(message))) return;
    entry.lastKey = key;
    entry.lastSnapshotAt = now();
  }

  /** The snapshot in `language`; `null` when it cannot be read (logged). */
  function read(language: Language | undefined): View | null {
    try {
      const snapshot = printer.snapshot(language);
      return { snapshot, key: keyOf(snapshot) };
    } catch (err) {
      log.error('The live feed could not read the printer snapshot', { err });
      return null;
    }
  }

  function check() {
    const at = now();
    // Read and serialised once per language for all clients that are due.
    const views = new Map<Language | undefined, View | null>();
    for (const entry of entries) {
      if (at - entry.lastSnapshotAt < o.minIntervalMs) continue;
      if (!views.has(entry.language)) views.set(entry.language, read(entry.language));
      const view = views.get(entry.language);
      if (!view || entry.lastKey === view.key) continue;
      view.text ??= JSON.stringify({
        type: 'snapshot',
        snapshot: view.snapshot,
      } satisfies PrinterLiveMessage);
      sendSnapshot(entry, view.snapshot, view.key, view.text);
    }
    checkSlots();
    checkQueue();
    checkPlug();
    checkRunout();
  }

  function nfcText(event: NfcEvent | null, state: NfcState): string {
    return JSON.stringify({ type: 'nfc', event, state } satisfies PrinterLiveMessage);
  }

  // Serialised once for all clients that see the reader.
  const unsubscribeNfc = nfc?.subscribe((event, state) => {
    let text: string | undefined;
    for (const entry of entries) {
      if (!entry.nfc) continue;
      text ??= nfcText(event, state);
      deliver(entry, text);
    }
  });

  function slotsText(event: SlotEvent | null, list: SlotList): string {
    return JSON.stringify({ type: 'slots', event, ...list } satisfies PrinterLiveMessage);
  }

  /**
   * The freshness of a slot list as compared: whether, why and since when, and whether the spools' copy is the app's
   * and as of when (a source without those counts as not stale, never synced).
   */
  const freshnessKey = (
    freshness: SlotFreshness & Partial<Pick<SlotList, 'spools_stale' | 'spools_synced_at'>>,
  ) =>
    [
      freshness.fresh,
      freshness.stale_reason,
      freshness.stale_since,
      freshness.spools_stale ?? false,
      freshness.spools_synced_at ?? null,
    ].join('|');

  /** Sends the slot list to one client and notes what it now knows of its freshness. */
  function sendSlots(entry: Entry, list: SlotList, text: string) {
    if (deliver(entry, text)) entry.slotsFreshness = freshnessKey(list);
  }

  // Serialised once for all clients that see the slots.
  const unsubscribeSlots = slots?.subscribe((event, list) => {
    let text: string | undefined;
    for (const entry of entries) {
      if (!entry.slots) continue;
      text ??= slotsText(event, list);
      sendSlots(entry, list, text);
    }
  });

  /** The list again for every client whose last `slots` message said something else about its freshness. */
  function checkSlots() {
    if (!slots?.freshness) return;
    let key: string | undefined;
    let list: SlotList | undefined;
    let text: string | undefined;
    for (const entry of entries) {
      if (!entry.slots) continue;
      try {
        key ??= freshnessKey(slots.freshness());
        if (entry.slotsFreshness === key) continue;
        list ??= slots.list();
        text ??= slotsText(null, list);
      } catch (err) {
        log.error('The live feed could not read the slots', { err });
        return;
      }
      sendSlots(entry, list, text);
    }
  }

  function spoolLoadText(event: SpoolLoadEvent | null, state: SpoolLoadState): string {
    return JSON.stringify({ type: 'spool_load', event, state } satisfies PrinterLiveMessage);
  }

  // Serialised once for all clients that see the load window.
  const unsubscribeSpoolLoad = spoolLoad?.subscribe((event, state) => {
    let text: string | undefined;
    for (const entry of entries) {
      if (!entry.spoolLoad) continue;
      text ??= spoolLoadText(event, state);
      deliver(entry, text);
    }
  });

  // --- The queue ---------------------------------------------------------------------------------------------------

  /** When the queue's revision was last read for the clients; at most once per `minIntervalMs`. */
  let queueLookAt = Number.NEGATIVE_INFINITY;
  /** Reading the revision failed last time: the next failure is not logged again. */
  let queueFailing = false;

  function queueText(mark: QueueMark): string {
    return JSON.stringify({ type: 'queue', ...mark } satisfies PrinterLiveMessage);
  }

  /** Sends the revision to one client and notes it. */
  function sendQueue(entry: Entry, mark: QueueMark, text: string) {
    if (deliver(entry, text)) entry.queueRevision = mark.revision;
  }

  /** The revision now, or `null` when it cannot be read (logged once for a run of failures). */
  function readQueue(): QueueMark | null {
    if (!queue) return null;
    try {
      const mark = queue.current();
      queueFailing = false;
      return mark;
    } catch (err) {
      if (!queueFailing) log.error('The live feed could not read the queue', { err });
      queueFailing = true;
      return null;
    }
  }

  /** The revision again for every client of the queue whose last `queue` message named another one. */
  function checkQueue() {
    if (!queue) return;
    const at = now();
    if (at - queueLookAt < o.minIntervalMs) return;
    if (![...entries].some((entry) => entry.queue)) return;
    queueLookAt = at;
    const mark = readQueue();
    if (!mark) return;
    let text: string | undefined;
    for (const entry of entries) {
      if (!entry.queue || entry.queueRevision === mark.revision) continue;
      text ??= queueText(mark);
      sendQueue(entry, mark, text);
    }
  }

  // --- The plug ----------------------------------------------------------------------------------------------------

  /** When the plug's status was last read for the clients; at most once per `minIntervalMs`. */
  let plugLookAt = Number.NEGATIVE_INFINITY;
  /** Reading the status failed last time: the next failure is not logged again. */
  let plugFailing = false;

  /** The `plug` message now, or `null` when the status cannot be read (logged once for a run of failures). */
  function plugText(): string | null {
    if (!plug) return null;
    try {
      const text = JSON.stringify({ type: 'plug', plug: plug.status() } satisfies PrinterLiveMessage);
      plugFailing = false;
      return text;
    } catch (err) {
      if (!plugFailing) log.error('The live feed could not read the plug', { err });
      plugFailing = true;
      return null;
    }
  }

  function sendPlug(entry: Entry, text: string) {
    if (deliver(entry, text)) entry.plugText = text;
  }

  /** The plug's status again for every client of the plug whose last `plug` message said something else. */
  function checkPlug() {
    if (!plug) return;
    const at = now();
    if (at - plugLookAt < o.minIntervalMs) return;
    if (![...entries].some((entry) => entry.plug)) return;
    plugLookAt = at;
    const text = plugText();
    if (text === null) return;
    for (const entry of entries) {
      if (entry.plug && entry.plugText !== text) sendPlug(entry, text);
    }
  }

  // --- The run-out ---------------------------------------------------------------------------------------------------

  /** When the run-out was last read for the clients; at most once per `minIntervalMs`. */
  let runoutLookAt = Number.NEGATIVE_INFINITY;
  /** Reading it failed last time: the next failure is not logged again. */
  let runoutFailing = false;
  const NO_RUNOUT = JSON.stringify({ type: 'runout', runout: null } satisfies PrinterLiveMessage);

  /** The `runout` message now, or `null` when it cannot be read (logged once for a run of failures). */
  function runoutText(): string | null {
    if (!runout) return null;
    try {
      const text = JSON.stringify({ type: 'runout', ...runout.state() } satisfies PrinterLiveMessage);
      runoutFailing = false;
      return text;
    } catch (err) {
      if (!runoutFailing) log.error('The live feed could not read the run-out', { err });
      runoutFailing = true;
      return null;
    }
  }

  /** The run-out to one client whose last `runout` message said something else; a client told of none knows of none. */
  function sendRunout(entry: Entry, text: string) {
    if ((entry.runoutText ?? NO_RUNOUT) === text) return;
    if (deliver(entry, text)) entry.runoutText = text;
  }

  function checkRunout() {
    if (!runout) return;
    const at = now();
    if (at - runoutLookAt < o.minIntervalMs) return;
    if (![...entries].some((entry) => entry.runout)) return;
    runoutLookAt = at;
    const text = runoutText();
    if (text === null) return;
    for (const entry of entries) if (entry.runout) sendRunout(entry, text);
  }

  // --- Who watches the camera ---------------------------------------------------------------------------------------

  function viewersText(list: CameraViewer[]): string {
    return JSON.stringify({ type: 'camera_viewers', viewers: list } satisfies PrinterLiveMessage);
  }

  const unsubscribeViewers = viewers?.subscribe((list) => {
    const text = viewersText(list);
    for (const entry of entries) if (entry.viewers) deliver(entry, text);
  });

  // --- The slicings ------------------------------------------------------------------------------------------------

  function slicingText(slicingNow: Slicing): string {
    return JSON.stringify({ type: 'slicing', slicing: slicingNow } satisfies PrinterLiveMessage);
  }

  // Serialised once per language for all clients that see the slicings.
  const unsubscribeSlicing = slicing?.subscribe((view) => {
    const texts = new Map<Language | undefined, string>();
    for (const entry of entries) {
      if (!entry.slicing) continue;
      try {
        if (!texts.has(entry.language)) texts.set(entry.language, slicingText(view(entry.language)));
      } catch (err) {
        log.error('The live feed could not read a slicing', { err });
        return;
      }
      deliver(entry, texts.get(entry.language) as string);
    }
  });

  function heartbeat() {
    const at = now();
    const message: PrinterLiveMessage = { type: 'heartbeat', sent_at: isoNow(new Date(at)) };
    for (const entry of entries) {
      if (!entry.alive) {
        cutOff(entry, 'no answer to the ping');
        continue;
      }
      entry.alive = false;
      try {
        entry.client.ping();
      } catch {
        cutOff(entry, 'ping failed');
        continue;
      }
      if (at - entry.lastSentAt >= o.heartbeatMs) deliver(entry, JSON.stringify(message));
    }
  }

  return {
    open(client, openOptions = {}) {
      if (stopping || entries.size >= o.maxClients) return null;
      const entry: Entry = {
        client,
        lastKey: null,
        lastSnapshotAt: 0,
        lastSentAt: 0,
        slotsFreshness: null,
        alive: true,
        nfc: nfc !== null && openOptions.nfc === true,
        slots: slots !== null && openOptions.slots === true,
        spoolLoad: spoolLoad !== null && openOptions.spoolLoad === true,
        queue: queue !== null && openOptions.queue === true,
        queueRevision: null,
        plug: plug !== null && openOptions.plug === true,
        viewers: viewers !== null && openOptions.viewers === true,
        plugText: null,
        runout: runout !== null && openOptions.runout === true,
        runoutText: null,
        slicing: slicing !== null && openOptions.slicing === true,
        language: openOptions.language,
      };
      entries.add(entry);
      startTimers();
      log.debug('Live client connected', { clients: entries.size });
      try {
        const snapshot = printer.snapshot(entry.language);
        sendSnapshot(entry, snapshot, keyOf(snapshot));
        if (entry.nfc && nfc && entries.has(entry)) deliver(entry, nfcText(null, nfc.state()));
        if (entry.slots && slots && entries.has(entry)) {
          const list = slots.list();
          sendSlots(entry, list, slotsText(null, list));
          slots.freshen?.();
        }
        if (entry.spoolLoad && spoolLoad && entries.has(entry)) {
          deliver(entry, spoolLoadText(null, spoolLoad.state()));
        }
      } catch (err) {
        // The route gets no session, so nothing would ever take the connection out of the list: without this it
        // kept a place, and the client an open socket without a snapshot, until the heartbeat cut it off.
        remove(entry);
        try {
          client.close(LIVE_CLOSE.internalError, 'The bridge could not read its state');
        } catch {
          // Already gone.
        }
        throw err;
      }
      if (entry.queue && entries.has(entry)) {
        const mark = readQueue();
        if (mark) sendQueue(entry, mark, queueText(mark));
      }
      if (entry.plug && entries.has(entry)) {
        const text = plugText();
        if (text !== null) sendPlug(entry, text);
      }
      if (entry.runout && entries.has(entry)) {
        const text = runoutText();
        if (text !== null) sendRunout(entry, text);
      }
      if (entry.viewers && viewers && entries.has(entry)) deliver(entry, viewersText(viewers.list()));
      if (entry.slicing && slicing && entries.has(entry)) {
        // Only one under way is worth a message to a client that just connected.
        try {
          const active = slicing.active(entry.language);
          if (active) deliver(entry, slicingText(active));
        } catch (err) {
          log.error('The live feed could not read the slicing under way', { err });
        }
      }
      return {
        pong: () => {
          entry.alive = true;
        },
        closed: () => {
          if (entries.has(entry)) log.debug('Live client disconnected', { clients: entries.size - 1 });
          remove(entry);
        },
      };
    },
    accepting: () => !stopping && entries.size < o.maxClients,
    get size() {
      return entries.size;
    },
    async close() {
      stopping = true;
      stopTimers();
      unsubscribeNfc?.();
      unsubscribeSlots?.();
      unsubscribeSpoolLoad?.();
      unsubscribeSlicing?.();
      unsubscribeViewers?.();
      const open = [...entries];
      if (open.length === 0) return;
      log.info('Closing live connections', { clients: open.length });
      await new Promise<void>((resolve) => {
        let left = open.length;
        const timer = setTimeout(() => {
          for (const entry of [...entries]) cutOff(entry, 'no answer to the close');
          resolve();
        }, o.closeGraceMs);
        const gone = () => {
          left -= 1;
          if (left === 0) {
            clearTimeout(timer);
            resolve();
          }
        };
        for (const entry of open) {
          entry.onGone = gone;
          try {
            entry.client.close(LIVE_CLOSE.goingAway, 'The bridge is stopping');
          } catch {
            remove(entry);
          }
        }
      });
    },
  };
}
