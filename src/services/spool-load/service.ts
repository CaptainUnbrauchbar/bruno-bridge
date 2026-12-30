// The load window (AP-33, step 2): a scanned spool goes into the slot it is pushed into. No Hono.
//
// One window at a time, in memory. A tag placed on the NFC reader opens it (./rules.ts says for which tags); it
// waits `windowMs` (120 s) for the AMS to report filament pushed into a slot that this window saw empty, or for a slot
// chosen by hand (the external holder only that way). With a slot set it waits until the AMS has read the slot –
// and, with an original Bambu spool, measured what is left on it – then sets it up through the slot assignment: a
// third-party spool's slot is written (`ams_filament_setting`, K profile, both read back) and assigned with the
// source `scan`; an original Bambu spool is never written, only assigned by the spool ID the AMS read – and a tag
// scanned for it that the copy did not know is stored on the spool in the app (`learn`), if the AMS read that
// very tag.
//
//   waiting ──insertion / slot chosen──▶ reading ──read, ready──▶ writing ──▶ assigned | unknown_spool | failed
//      │  ▲                                 │                        │
//      │  └────────── spool pulled out again (slot_lost) ◀───────────┘
//      └─▶ expired (no insertion in time) · cancelled (by a person, another tag was scanned, or another tag showed)
//
// Rules besides those of ./rules.ts:
//   - Only a tag a person placed opens a window. One that lay on the reader when the reader came up – a start of
//     the bridge, the reader plugged in again, PC/SC restarted – is no scan (`already_on_reader` of the NFC
//     service), nor is one the reader has held and shows again (`back_on_reader`): it opens nothing (`no_window`
//     with the same reason). A spool parked on the reader must never give its values to whatever is pushed in
//     next. `rescan` is the deliberate way for such a tag.
//   - But a tag the reader has held that shows again after it was away for `LOAD_RETAP_EMPTY_MS` (1.5 s, `empty_ms`
//     of the NFC service) is no gap of the reader: a person held it to the reader again – after closing the link
//     sheet or the banner, say; at a reader nothing can rest on that is the normal gesture. It counts as a scan
//     while no window is open (a tag no spool has is `unknown_tag` again, a linked one opens its window), and while
//     its own window waits (its time starts anew). A waiting window of another tag ends as for any tag that shows
//     (`other_tag`), and nothing opens: picked up again or found under a scanned one, the reader cannot tell. A
//     window whose slot is being read or set up is never touched.
//   - A tag held to the reader for a write request that waits for that very tag (`expected_uid`: the panel writes
//     the spool's record after a link) is no scan either (`no_window`, `tag_write`): its window opens once the write
//     is through, by `rescan` with the UID – one window, opened once, whether the reader counted the tap as placed
//     or as back on it.
//   - Never values the bridge is not sure of (owner, 2026-12-18): a waiting window is its tag's only as long as no
//     other tag shows on the reader. The same tag scanned again starts its time anew; shown again without a scan
//     (back on the reader, found when it came up) it changes nothing. Another tag that is scanned ends the window
//     (`cancelled`, `replaced`) and opens its own if it has one. Any other card that shows ends it too
//     (`cancelled`, `other_tag`, with a text for the person) and opens nothing: a tag back on the reader or found
//     when it came up that is not the window's own, and a card that could not be read, of which nobody knows
//     whose it is – but for one: a card not read at all that shows within `LOAD_OWN_TAG_BACK_MS` (2 s) after the
//     window's own tag, read as such, left the reader is that tag, which the reader lost and cannot connect to
//     again (the adapter reports it half a second after the refused connect); the window stays. Later than that,
//     or after any other card left, such a card ends the window. The reader cannot tell a spool picked up again
//     (white, black, white within seconds) from a parked tag that shows when the scanned one leaves, so both end
//     the window: what is pushed in then gets nothing written, and the person scans again – after 10 s of an empty
//     reader, or through `rescan`. The price: while a tag rests on the reader, no window outlives its spool being
//     lifted off.
//   - While a slot is being read or written, no card on the reader changes anything (`no_window`, `busy` for a
//     scan): what was pushed in is finished first. That holds for the window's own tag too, which `rescan` answers
//     with `busy`, not with a window opened.
//   - The first slot filled after the scan is the slot; a second one filled later is not looked at. Several filled in
//     the same report are `candidates`: the detection stops, the time starts anew, a person chooses.
//   - Detection needs fresh reports. While the printer is out of sight nothing is detected; a slot seen empty before
//     and filled when the reports come back counts. Where the slot source says why its values are not the printer's
//     and that is `awaiting_slots` – connected, but the slots not reported again since – the window says so too
//     (failure `awaiting_slots`, the 503 of a slot choice), not `printer_unreachable`.
//   - The spool of the window assigned to a slot by hand meanwhile (`PUT /api/slots/…`) ends the window as
//     `assigned`. The slot assignment recognising the scanned original Bambu spool by its spool ID does not end it
//     yet: the AMS still turns that spool to measure what is left, so the window goes on – on that slot – until the
//     AMS is done or `levelTimeoutMs` has passed, and holds the queue runner that long.
//   - A window holds its slot – and the queue runner – for `holdLimitMs` (75 s) at most before the set-up is sent:
//     the AMS reading the slot, measuring a Bambu spool and the wait for a busy control share that time. The two
//     fresh reads of the spools (2.5 s at most each) and a set-up that was sent, which ends within the control's
//     own limits (25 s), come on top, so the whole hold stays below the time the runner waits for a busy control
//     with a job that is ready to start (120 s), and such a job never goes back on hold because of a window.
//   - A slot chosen by hand must be ready, being read, or hold a Bambu spool the AMS still measures. Any other one
//     is refused at once – the slot the printer feeds from would never become ready, and the window would hold the
//     queue runner until the read's time is up for nothing.
//   - A slot the running print feeds from (`SlotService.feedsPrint`: the spool swapped in after a run-out) is neither
//     read nor written while the print lasts – the AMS reads no tag then, and the loaded slot never stands ready. A
//     window of a known spool (`load`) set on such a slot, by an insertion or by hand, is set up as the slot stands
//     once the slot reports what it is set to: the slot assignment takes the spool without writing if its material
//     and filament ID are the slot's, and refuses it otherwise (`write_failed` with that text; a choice by hand at
//     once, 409). An unknown tag (`learn`) needs the AMS's read, as ever.
//   - While the AMS changes filament (`filamentChanging` of the slot source, `ams_status` high byte 1) the window's
//     own time stands still – the 120 s of waiting, the hold limit, the fill-level measurement – and nothing is
//     set up or written: not until the AMS has been at rest for `LOAD_CHANGE_REST_MS`. The changes of one window
//     may take `LOAD_CHANGE_WAIT_MAX_MS` together: then it ends (`expired` while waiting, else `filament_change`).
//   - The set-up waits for a busy printer control (a re-read of another slot, a plate scan) for what is left of the
//     hold limit. While it runs the window cannot be cancelled: a slot half set up helps nobody.
//   - Only a tag the AMS itself read is learned (`tag_uid` of the slot begins with the scanned UID). With any other
//     one the spool in the slot is assigned by its spool ID all the same, and `teach` says `not_verified`: it may be
//     the spool's other tag, or another spool that was pushed in instead of the scanned one.
//   - Learning a tag needs the app, and the app may be slow or away: so the link runs after the window has ended.
//     The window ends `assigned` as soon as the spool is assigned by its spool ID (which needs no internet), with
//     `teach` `pending`; from then on it holds nothing up. The link's result is filled into `teach` of that window
//     and goes out as the event `taught` – if the window is still the one in the state. After another scan opened a
//     new window the result is only logged: it never changes another window. Links run one after the other, so two
//     tags learned for the same spool do not cross. A link never undoes the assignment and never fails the window;
//     one that fails stores nothing and nothing is queued: the next scan followed by an insertion tries again.
//   - Nothing of a window is kept in the database: after a restart of the bridge there is none, and nothing was
//     assigned that the slot assignment had not confirmed. A tag still on the reader is reported as one that lay
//     there and opens nothing.
//   - `rescan` takes the tag that lies on the reader as placed just now: for the panel once it has created or linked
//     a spool for a tag that opened no window, to try again after a window expired, and for a tag that lay on the
//     reader when the reader came up. With a UID it takes the last tag the reader read – within `windowMs`, no
//     other card since – which may have left it: at a reader nothing can rest on, a tag is only held to it for a
//     moment.
//   - The spool of a tag is the app's, matched by the tag ID (owner, 2026-12-19; `SpoolService.fresh`). A scan is
//     classified from the copy at once – a person waits for the window – and asks the app meanwhile: a tag the copy
//     did not know yet (linked in the app since the last refresh) that opened no window opens it once the app knows
//     it, if it still lies on the reader and nothing happened since; a waiting window takes the spool's current data.
//     The set-up reads the app again (the same read, if it was a moment ago) and takes the spool the tag belongs to
//     now; a tag the app no longer has on any spool fails the window (`write_failed`, `not_found`) and nothing is
//     written. While the app cannot be reached the copy decides, as before.

import { nodeTimers, type Timers } from '../../adapters/printer/connection.ts';
import { AppError, conflict, notFound, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import { API_MESSAGES, type Msg } from '../../shared/i18n/api/index.ts';
import type { NfcEvent, NfcState, NfcTag, NfcWrite } from '../../shared/nfc.ts';
import type { SlotEvent } from '../../shared/slots.ts';
import type {
  LocalisedText,
  SpoolLoadEvent,
  SpoolLoadEventKind,
  SpoolLoadFailureCode,
  SpoolLoadNoWindowReason,
  SpoolLoadScanResult,
  SpoolLoadSlot,
  SpoolLoadState,
  SpoolLoadTeach,
  SpoolLoadWindow,
} from '../../shared/spool-load.ts';
import { validateSlotAddress } from '../printer/commands.ts';
import { findSlot, slotsAwaitedError, type PrinterControlService } from '../printer/control.ts';
import { EXTERNAL_AMS_ID, TRAY_READY_UNSET, type SlotDetail } from '../printer/model.ts';
import type { SlotService } from '../slots/service.ts';
import type { SlotObservation, SlotSource } from '../slots/source.ts';
import { SpoolConflictError, type SpoolService } from '../spools/service.ts';
import {
  advanceRead,
  classifyScan,
  decideLoad,
  isReading,
  LOAD_BUSY_POLL_MS,
  LOAD_CHANGE_REST_MS,
  LOAD_CHANGE_WAIT_MAX_MS,
  LOAD_HOLD_LIMIT_MS,
  LOAD_LEVEL_TIMEOUT_MS,
  LOAD_OWN_TAG_BACK_MS,
  LOAD_RETAP_EMPTY_MS,
  LOAD_SETTLE_MS,
  LOAD_WINDOW_MS,
  manualChoice,
  measuringLevel,
  NEW_READ_WATCH,
  READ_WATCH_AFTER_READ,
  readyAsItStands,
  slotKey,
  watchInsertion,
  type ReadWatch,
} from './rules.ts';

export type SpoolLoadListener = (event: SpoolLoadEvent | null, state: SpoolLoadState) => void;

export interface SpoolLoadService {
  state(): SpoolLoadState;
  /** Every event with the state after it; returns the function that unsubscribes. */
  subscribe(listener: SpoolLoadListener): () => void;
  /**
   * Takes the tag that lies on the reader as placed just now: opens its window, or starts the time of its waiting
   * window anew. Refuses (409) without a tag on the reader. With `uid` the tag may have left the reader: the last
   * tag the reader read, within `windowMs`; refused (409) when another tag lies there or was read since.
   */
  rescan(uid?: string): SpoolLoadScanResult;
  /** Cancels the open window. Refuses (409) while its slot is being set up. */
  cancel(): { cancelled: boolean; state: SpoolLoadState };
  /** A slot chosen by hand for the waiting window; the external holder only goes this way. */
  chooseSlot(slot: SpoolLoadSlot): SpoolLoadState;
  /**
   * A slot of a window is being read – or the AMS still turns the original Bambu spool it has read in it – or set
   * up: the trays change for a moment and the AMS moves. The automatic pre-flight re-check and the queue runner wait
   * for it.
   */
  inFlux(): boolean;
  /** Resolves once no slot is being set up. */
  idle(): Promise<void>;
  /** Resolves once no slot is being set up and no scanned tag is being stored in the app. */
  settled(): Promise<void>;
  /** Starts listening to the NFC reader, the printer's reports and the slot assignment. */
  start(): void;
  /** Stops listening and drops an open window without a word; the result of a link under way is dropped too. */
  stop(): void;
  /**
   * `stop`, then waits a moment for a slot that is being set up, so that its assignment is still kept. It does not
   * wait for a link to the app: a tag not stored is learned at the next scan, as without the app.
   */
  close(): Promise<void>;
}

/** What the window needs of the NFC service: the tag on the reader, and the write request waiting for a tag. */
export type SpoolLoadNfcSource = {
  state(): Pick<NfcState, 'tag'> & { write?: Pick<NfcWrite, 'status' | 'expected_uid'> | null };
  subscribe(listener: (event: NfcEvent | null) => void): () => void;
};

/** How long the stop waits for a slot that is being set up (a write is confirmed within about a second). */
const CLOSE_WAIT_MS = 3000;

export type SpoolLoadServiceOptions = {
  nfc: SpoolLoadNfcSource;
  /** The slots of the printer's reports; subscribe after the slot assignment, which must see a report first. */
  source: SlotSource;
  slots: Pick<SlotService, 'list' | 'assign' | 'subscribe'> &
    Partial<Pick<SlotService, 'feedsPrint' | 'requireFitsPrint'>>;
  spools: Pick<SpoolService, 'find' | 'findByNfcUid' | 'findByTrayUuid' | 'link' | 'fresh'>;
  control: Pick<PrinterControlService, 'busy'>;
  log: Logger;
  timers?: Timers;
  /** The wall clock, for the times the window shows only. */
  now?: () => Date;
  /** A clock that never jumps, in milliseconds, for every wait and limit. Default `performance.now()`. */
  monotonicMs?: () => number;
  windowMs?: number;
  /** How long a window may hold its slot before the set-up is sent (`LOAD_HOLD_LIMIT_MS`). */
  holdLimitMs?: number;
  settleMs?: number;
  levelTimeoutMs?: number;
  busyPollMs?: number;
  /** How long the AMS must have been at rest before a filament change counts as over (`LOAD_CHANGE_REST_MS`). */
  changeRestMs?: number;
  /** How long a window waits for filament changes in all (`LOAD_CHANGE_WAIT_MAX_MS`). */
  changeWaitMaxMs?: number;
};

/**
 * The printer control as the queue runner sees it: busy also while a load window has its slot (the AMS reads it or
 * measures the Bambu spool in it, the bridge sets it up). So the runner takes no job and sends no start meanwhile –
 * a start would ask the AMS to feed while it still moves a spool – and looks again as it does for a slot write. The
 * rules of the start stay the control's and the queue's.
 */
export function controlHeldByLoadWindow(
  control: PrinterControlService,
  spoolLoad: Pick<SpoolLoadService, 'inFlux'>,
): PrinterControlService {
  return { ...control, busy: () => control.busy() || spoolLoad.inFlux() };
}

/** The state on a bridge without the load window (NFC off, no slot assignment, the replay of a recording). */
export function offSpoolLoadState(): SpoolLoadState {
  return { enabled: false, window_seconds: LOAD_WINDOW_MS / 1000, window: null };
}

const both = (text: Msg): LocalisedText => ({ en: text(API_MESSAGES.en), de: text(API_MESSAGES.de) });

/** A window as the service keeps it: what the API answers, and what only the service needs. */
type Window = {
  view: Omit<SpoolLoadWindow, 'expires_at' | 'expires_in_seconds'>;
  /** When a waiting window expires (monotonic ms); `null` otherwise. */
  deadlineMs: number | null;
  /**
   * Until when (monotonic ms) the window may hold its slot before the set-up is sent: the read, the AMS measuring a
   * Bambu spool and the wait for the control, together. `null` while it has no slot.
   */
  holdUntilMs: number | null;
  /** The expiry while waiting; while reading the hold limit, or the limit of the AMS measuring a Bambu spool. */
  timer: unknown;
  /**
   * While the AMS changes filament the window's own limits stand still: when that began (monotonic ms), `null` while
   * the AMS is at rest. Every limit of the window is counted on `clock(w)`, which stops there.
   */
  pausedAtMs: number | null;
  /** The last report of a filament change (monotonic ms). */
  lastChangeMs: number;
  /** How long the window has waited for filament changes so far (the pauses that are over). */
  changeMs: number;
  /** Ends the window when the changes it waits for take too long (`LOAD_CHANGE_WAIT_MAX_MS`); `null` at rest. */
  capTimer: unknown;
  /** AMS slots a fresh report of this window showed empty. */
  seenEmpty: Set<string>;
  watch: ReadWatch;
  /**
   * When the window's own tag, read as such, was taken off the reader (monotonic ms), while no card has shown
   * since; `null` otherwise.
   */
  ownTagLeftAtMs: number | null;
};

const OPEN = new Set<SpoolLoadWindow['status']>(['waiting', 'reading', 'writing']);

export function createSpoolLoadService(options: SpoolLoadServiceOptions): SpoolLoadService {
  const { nfc, source, slots, spools, control, log } = options;
  const timers = options.timers ?? nodeTimers;
  const now = options.now ?? (() => new Date());
  // Every wait is counted on a clock that never jumps; the wall clock only names times for people.
  const nowMs = options.monotonicMs ?? (() => performance.now());
  const windowMs = options.windowMs ?? LOAD_WINDOW_MS;
  const holdLimitMs = options.holdLimitMs ?? LOAD_HOLD_LIMIT_MS;
  const settleMs = options.settleMs ?? LOAD_SETTLE_MS;
  const levelTimeoutMs = options.levelTimeoutMs ?? LOAD_LEVEL_TIMEOUT_MS;
  const busyPollMs = options.busyPollMs ?? LOAD_BUSY_POLL_MS;
  const changeRestMs = options.changeRestMs ?? LOAD_CHANGE_REST_MS;
  const changeWaitMaxMs = options.changeWaitMaxMs ?? LOAD_CHANGE_WAIT_MAX_MS;

  const listeners = new Set<SpoolLoadListener>();
  /** The open window, or the last one. */
  let current: Window | null = null;
  let count = 0;
  /** The set-up of a slot under way. */
  let running: Promise<void> | null = null;
  let stopped = false;
  let unsubscribe: (() => void)[] = [];
  /** Ends the wait for a busy control early (the stop). */
  let wake: (() => void) | null = null;
  /** The last report could not be handled: the next failure is not logged again. */
  let failing = false;
  /** The links of scanned tags to their spools in the app, one after the other; never rejects. */
  let linking: Promise<void> = Promise.resolve();
  /**
   * The last tag the reader read (any `tag_placed`, a card not read too), with when (monotonic ms) and a count of
   * them: a tag that has left the reader is still known to be the last one there, while no other card showed.
   */
  let lastTag: { tag: NfcTag; atMs: number; seq: number } | null = null;

  const isOpen = (w: Window | null): w is Window => w !== null && OPEN.has(w.view.status);

  /** The window's own time (monotonic ms): it stands still while the AMS changes filament. */
  const clock = (w: Window): number => w.pausedAtMs ?? nowMs();

  function viewOf(w: Window): SpoolLoadWindow {
    const waiting = w.view.status === 'waiting' && w.deadlineMs !== null;
    return {
      ...structuredClone(w.view),
      expires_at: waiting
        ? isoNow(new Date(now().getTime() + Math.max(0, (w.deadlineMs as number) - clock(w))))
        : null,
      expires_in_seconds: waiting
        ? Math.max(0, Math.ceil(((w.deadlineMs as number) - clock(w)) / 1000))
        : null,
    };
  }

  function state(): SpoolLoadState {
    return {
      enabled: true,
      window_seconds: Math.round(windowMs / 1000),
      window: current ? viewOf(current) : null,
    };
  }

  /** `null`: no event, only the window's data changed (the spool's, from the app). */
  function publish(event: SpoolLoadEvent | null): void {
    if (listeners.size === 0) return;
    const after = state();
    for (const listener of [...listeners]) {
      try {
        listener(event, after);
      } catch (err) {
        log.error('A listener of the load window failed', { err });
      }
    }
  }

  function emit(kind: SpoolLoadEventKind, w: Window): void {
    publish({ kind, at: isoNow(now()), window_id: w.view.id, uid: w.view.uid, reason: null });
  }

  function clearTimer(w: Window): void {
    if (w.timer !== null) timers.clearTimeout(w.timer);
    w.timer = null;
  }

  function clearCap(w: Window): void {
    if (w.capTimer !== null) timers.clearTimeout(w.capTimer);
    w.capTimer = null;
  }

  /** The expiry runs until `deadlineMs` – not while the AMS changes filament: the time starts again at its end. */
  function startExpiryTimer(w: Window): void {
    if (w.pausedAtMs !== null || w.deadlineMs === null) return;
    w.timer = timers.setTimeout(
      () => {
        w.timer = null;
        if (current === w && w.view.status === 'waiting') finish(w, 'expired');
      },
      Math.max(0, w.deadlineMs - nowMs()),
    );
  }

  /** The window waits (again): its time starts now. */
  function armExpiry(w: Window): void {
    clearTimer(w);
    w.deadlineMs = clock(w) + windowMs;
    startExpiryTimer(w);
  }

  /** What is left of the time the window may hold its slot before the set-up is sent. */
  const holdLeftMs = (w: Window): number =>
    w.holdUntilMs === null ? holdLimitMs : Math.max(0, w.holdUntilMs - clock(w));

  /**
   * The window has a slot and waits for the AMS: the 120 s no longer count, the read has what is left of the hold
   * limit – also when the AMS reads the slot again after it had begun to measure the spool, or after a wait for
   * the control.
   */
  function armReadTimeout(w: Window): void {
    clearTimer(w);
    w.deadlineMs = null;
    if (w.pausedAtMs !== null) return;
    w.timer = timers.setTimeout(() => {
      w.timer = null;
      if (current !== w || w.view.status !== 'reading') return;
      const observation = source.current();
      fail(w, observation?.fresh ? 'read_timeout' : outOfSight(observation));
    }, holdLeftMs(w));
  }

  /**
   * The AMS has read an original Bambu spool and measures what is left on it: that has a limit of its own within the
   * hold limit, which needs no report. When it is up the slot is set up as last read.
   */
  function armLevelTimeout(w: Window): void {
    clearTimer(w);
    w.deadlineMs = null;
    if (w.pausedAtMs !== null) return;
    const since = w.watch.levelSinceMs;
    const levelLeftMs = since === null ? levelTimeoutMs : Math.max(0, levelTimeoutMs - (clock(w) - since));
    w.timer = timers.setTimeout(
      () => {
        w.timer = null;
        if (current === w && w.view.status === 'reading') beginSetUp(w);
      },
      Math.min(levelLeftMs, holdLeftMs(w)),
    );
  }

  /**
   * The AMS changes filament (a load, an unload or a purge for a print or from the screen): it moves, and a slot
   * written meanwhile is refused. The window's own time stands still – the 120 s of waiting, the hold limit, the
   * fill-level measurement – and nothing is written until the AMS has been at rest for `changeRestMs`; the changes
   * together may take `changeWaitMaxMs`, then the window ends.
   */
  function pause(w: Window): void {
    w.pausedAtMs = nowMs();
    clearTimer(w);
    clearCap(w);
    w.capTimer = timers.setTimeout(
      () => {
        w.capTimer = null;
        if (current !== w || w.pausedAtMs === null) return;
        // A window that is setting up its slot ends in its own wait (the write may be on its way).
        if (w.view.status === 'waiting') return finish(w, 'expired');
        if (w.view.status === 'reading') return failChangeTooLong(w);
      },
      Math.max(0, changeWaitMaxMs - w.changeMs),
    );
    log.info('A load window waits for a filament change', { id: w.view.id, status: w.view.status });
  }

  /** The AMS has been at rest long enough: the window's time goes on where it stood. */
  function resume(w: Window): void {
    const pausedAt = w.pausedAtMs;
    if (pausedAt === null) return;
    const waited = nowMs() - pausedAt;
    w.changeMs += waited;
    clearCap(w);
    // Every limit moves by what the change took, so each has what it had left.
    if (w.deadlineMs !== null) w.deadlineMs += waited;
    if (w.holdUntilMs !== null) w.holdUntilMs += waited;
    w.watch = {
      ...w.watch,
      readySinceMs: w.watch.readySinceMs === null ? null : w.watch.readySinceMs + waited,
      levelSinceMs: w.watch.levelSinceMs === null ? null : w.watch.levelSinceMs + waited,
    };
    w.pausedAtMs = null;
    log.info('A load window goes on after a filament change', {
      id: w.view.id,
      waited_ms: Math.round(waited),
    });
    if (w.view.status === 'waiting') startExpiryTimer(w);
    else if (w.view.status === 'reading') {
      if (w.watch.levelSinceMs !== null) armLevelTimeout(w);
      else armReadTimeout(w);
    }
  }

  /** What the latest fresh report says of a filament change: the window waits for it, or goes on after it. */
  function trackChange(w: Window, observation: SlotObservation): void {
    if (observation.filamentChanging === true) {
      w.lastChangeMs = nowMs();
      if (w.pausedAtMs === null) pause(w);
    } else if (w.pausedAtMs !== null && nowMs() - w.lastChangeMs >= changeRestMs) {
      resume(w);
    }
  }

  /** Whether the changes the window waits for have taken their `changeWaitMaxMs` (the pause under way included). */
  const changeTooLong = (w: Window): boolean =>
    w.changeMs + (w.pausedAtMs === null ? 0 : nowMs() - w.pausedAtMs) >= changeWaitMaxMs;

  function failChangeTooLong(w: Window): void {
    const observation = source.current();
    fail(w, observation?.fresh ? 'filament_change' : outOfSight(observation));
  }

  function finish(
    w: Window,
    status: 'assigned' | 'unknown_spool' | 'expired' | 'cancelled' | 'failed',
    patch: Partial<Window['view']> = {},
  ): void {
    clearTimer(w);
    clearCap(w);
    w.pausedAtMs = null;
    w.deadlineMs = null;
    Object.assign(w.view, patch, { status, finished_at: isoNow(now()) });
    log.info('Load window ended', {
      id: w.view.id,
      mode: w.view.mode,
      status,
      ams_id: w.view.slot?.ams_id ?? null,
      tray_id: w.view.slot?.tray_id ?? null,
      spool_id: w.view.spool?.id ?? null,
      failure: w.view.failure?.code ?? null,
      cancel_reason: w.view.cancel_reason,
      teach: w.view.teach?.status ?? null,
    });
    emit(status, w);
  }

  function fail(w: Window, code: Exclude<SpoolLoadFailureCode, 'write_failed'>): void {
    finish(w, 'failed', {
      failure: { code, error_code: null, message: both((m) => m.spoolLoad.failures[code]) },
    });
  }

  /** The slot assignment refused or failed: its own code and text are the reason. */
  function failWrite(w: Window, error: unknown): void {
    if (!(error instanceof AppError)) {
      log.error('Setting up the slot of a load window failed', { err: error });
      return fail(w, 'internal');
    }
    finish(w, 'failed', {
      failure: { code: 'write_failed', error_code: error.code, message: both(error.text) },
    });
  }

  function open(mode: 'load' | 'learn', uid: string, spool: SpoolLoadWindow['spool']): void {
    count += 1;
    const w: Window = {
      view: {
        id: count,
        mode,
        status: 'waiting',
        uid,
        spool,
        opened_at: isoNow(now()),
        slot: null,
        detection: null,
        candidates: [],
        source: null,
        k_profile: null,
        tray_uuid: null,
        tag_verified: null,
        teach: null,
        failure: null,
        cancel_reason: null,
        cancel_message: null,
        finished_at: null,
      },
      deadlineMs: null,
      holdUntilMs: null,
      timer: null,
      pausedAtMs: null,
      lastChangeMs: 0,
      changeMs: 0,
      capTimer: null,
      seenEmpty: new Set(),
      watch: NEW_READ_WATCH,
      ownTagLeftAtMs: null,
    };
    // What the latest fresh report shows empty is where this window starts from.
    const observation = source.current();
    if (observation?.fresh) w.seenEmpty = watchInsertion(w.seenEmpty, observation.slots).seenEmpty;
    current = w;
    armExpiry(w);
    // Scanned while the AMS changes filament: the time of the window does not run yet.
    if (observation?.fresh) trackChange(w, observation);
    log.info('Load window opened', { id: w.view.id, mode, spool_id: spool?.id ?? null });
    emit('opened', w);
  }

  /**
   * Why the slot values cannot be acted on: connected but the slots not reported again since (`awaiting_slots`, as
   * the slot source names it), else out of sight.
   */
  const outOfSight = (observation: SlotObservation | null): 'awaiting_slots' | 'printer_unreachable' =>
    observation?.staleReason === 'awaiting_slots' ? 'awaiting_slots' : 'printer_unreachable';

  /**
   * A card that could not be read at all shows right after the window's own tag left the reader: it is that tag,
   * which the reader lost and cannot connect to again (`LOAD_OWN_TAG_BACK_MS`).
   */
  const isOwnTagUnread = (w: Window, uid: string | null): boolean =>
    uid === null && w.ownTagLeftAtMs !== null && nowMs() - w.ownTagLeftAtMs < LOAD_OWN_TAG_BACK_MS;

  /**
   * Another card than the window's own tag showed while the window waited: the bridge no longer knows which spool
   * is pushed in next, so the window ends and nothing is written.
   */
  function endForOtherTag(w: Window): void {
    finish(w, 'cancelled', {
      cancel_reason: 'other_tag',
      cancel_message: both((m) => m.spoolLoad.otherTagShowed),
    });
  }

  function noWindow(uid: string | null, reason: SpoolLoadNoWindowReason): void {
    if (reason === 'already_on_reader') log.info('A tag that lay on the reader opened no load window');
    else if (reason === 'back_on_reader') log.info('A tag back on the reader opened no load window');
    else if (reason === 'tag_write') log.info('A tag held to the reader to be written opened no load window');
    else log.debug('A tag opened no load window', { reason });
    publish({ kind: 'no_window', at: isoNow(now()), window_id: null, uid, reason });
  }

  /** The count of the last tag the reader read: whether another card showed since. */
  const tagSeq = (): number | null => lastTag?.seq ?? null;

  /**
   * The app's answer to the fresh read a scan started (see the rules above): a tag that opened no window because the
   * copy did not know it opens its window now that the app does – only while no other card showed on the reader
   * and no other window came since (`after`: the window as the scan left it, `seq`: the last tag then); the tag may
   * have left the reader, as it does at once on a reader nothing rests on – and a waiting load window of the tag
   * takes its spool's current data.
   */
  function reconcile(
    tag: NfcTag,
    reason: SpoolLoadNoWindowReason | null,
    after: Window | null,
    seq: number | null,
  ): void {
    if (stopped || tag.uid === null) return;
    const spool = spools.findByNfcUid(tag.uid);
    if (!spool) return;
    const w = current;
    if (reason === 'unknown_tag') {
      if (w !== after || isOpen(w) || tagSeq() !== seq) return;
      log.info('A scanned tag the copy did not know belongs to a spool of the app', { spool_id: spool.id });
      scanned(tag);
      return;
    }
    if (!isOpen(w) || w.view.status !== 'waiting' || w.view.mode !== 'load' || w.view.uid !== tag.uid) return;
    if (JSON.stringify(w.view.spool) === JSON.stringify(spool)) return;
    w.view.spool = spool;
    publish(null);
  }

  /** A tag was placed on the reader and read. Answers why no window is open for it now; `null`: one is. */
  function scanned(tag: NfcTag): SpoolLoadNoWindowReason | null {
    const reason = classify(tag);
    // The copy answered at once; the app's answer may differ (see the rules above).
    if (reason === null || reason === 'unknown_tag') {
      const after = current;
      const seq = tagSeq();
      void spools
        .fresh()
        .then(() => reconcile(tag, reason, after, seq))
        .catch((err: unknown) => log.error('The load window could not take the app’s spools', { err }));
    }
    return reason;
  }

  function classify(tag: NfcTag): SpoolLoadNoWindowReason | null {
    const scan = classifyScan(tag, (uid) => spools.findByNfcUid(uid));
    const w = current;
    if (isOpen(w) && w.view.status !== 'waiting') {
      // What was pushed in is finished first. The same tag again is no news, and opens nothing either.
      if (scan.uid !== w.view.uid) noWindow(scan.uid, 'busy');
      return 'busy';
    }
    if (isOpen(w)) {
      if (scan.opens !== null && scan.uid === w.view.uid) {
        armExpiry(w);
        emit('extended', w);
        return null;
      }
      if (scan.opens === null && scan.reason === 'unreadable') {
        // Not read beyond its UID, the window's own tag changes nothing; nor does it not read at all right after it
        // left. Any other card that could not be read may be another spool's: the window ends, and nothing opens
        // for a card nobody can name.
        if (scan.uid !== w.view.uid && !isOwnTagUnread(w, scan.uid)) endForOtherTag(w);
        noWindow(scan.uid, 'unreadable');
        return 'unreadable';
      }
      // Another tag: whatever is pushed in next is no longer this window's spool.
      finish(w, 'cancelled', { cancel_reason: 'replaced' });
    }
    if (scan.opens === 'load') open('load', scan.uid, scan.spool);
    else if (scan.opens === 'learn') open('learn', scan.uid, null);
    else {
      noWindow(scan.uid, scan.reason);
      return scan.reason;
    }
    return null;
  }

  /**
   * A tag shows on the reader that nobody scanned: found when the reader came up, one the reader has held and shows
   * again, or one held to it for a write that waits for it (`tag_write`). It opens nothing. While a window waits,
   * any such tag but the window's own ends the window: the person may have picked that spool up again, and the
   * reader cannot tell.
   */
  function shown(tag: NfcTag, reason: 'already_on_reader' | 'back_on_reader' | 'tag_write'): void {
    const w = current;
    // A card that was not read has no UID: it is not known to be the window's own either, unless that one has just
    // left the reader.
    if (isOpen(w) && w.view.status === 'waiting' && tag.uid !== w.view.uid && !isOwnTagUnread(w, tag.uid)) {
      endForOtherTag(w);
    }
    noWindow(tag.uid, reason);
  }

  /**
   * A tag the reader has held shows again (`back_on_reader`): as `shown` – unless it was away from the reader for
   * `LOAD_RETAP_EMPTY_MS` or more, so that a person held it to the reader again (tap, close the sheet or the banner,
   * tap again). Then it counts as a scan while no window is open, or while its own window waits (whose time starts
   * anew). A waiting window of another tag ends as for any tag that shows, and nothing opens; a window whose slot
   * is being read or set up is never touched.
   */
  function cameBack(tag: NfcTag, emptyMs: number | null): void {
    const w = current;
    const retap = tag.uid !== null && emptyMs !== null && emptyMs >= LOAD_RETAP_EMPTY_MS;
    if (retap && (!isOpen(w) || (w.view.status === 'waiting' && w.view.uid === tag.uid))) {
      log.info('A tag was held to the reader again', { empty_ms: emptyMs });
      scanned(tag);
      return;
    }
    shown(tag, 'back_on_reader');
  }

  /** A write request waits for this very tag: it was held to the reader to be written (`POST /api/nfc/write`). */
  function writeWaitsFor(tag: NfcTag): boolean {
    const write = nfc.state().write;
    return tag.uid !== null && write?.status === 'waiting' && write.expected_uid === tag.uid;
  }

  /** The window has its slot: wait for the AMS to read it. `watch`: what is known of the read already. */
  function bind(
    w: Window,
    slot: SpoolLoadSlot,
    detection: 'automatic' | 'manual' | 'elsewhere',
    watch: ReadWatch = NEW_READ_WATCH,
  ): void {
    Object.assign(w.view, { slot, detection, candidates: [], status: 'reading' });
    w.watch = watch;
    // The hold begins with the first slot of the window; another slot in its place gets what is left.
    if (w.holdUntilMs === null) w.holdUntilMs = clock(w) + holdLimitMs;
    armReadTimeout(w);
    log.info('Load window has its slot', {
      id: w.view.id,
      ams_id: slot.ams_id,
      tray_id: slot.tray_id,
      detection,
    });
    emit('slot_detected', w);
  }

  /** The spool was pulled out again: the window waits anew. */
  function unbind(w: Window, observation: SlotObservation): void {
    Object.assign(w.view, { slot: null, detection: null, status: 'waiting' });
    w.watch = NEW_READ_WATCH;
    // Nothing is held any more: the next slot of this window begins a hold of its own.
    w.holdUntilMs = null;
    w.seenEmpty = watchInsertion(w.seenEmpty, observation.slots).seenEmpty;
    armExpiry(w);
    emit('slot_lost', w);
  }

  const addressOf = (slot: SpoolLoadSlot) => ({ amsId: slot.ams_id, trayId: slot.tray_id });

  /** One fresh report while the window waits for the AMS to read its slot. */
  function watchRead(w: Window, observation: SlotObservation): void {
    const slot = w.view.slot;
    if (!slot) return;
    const measuringBefore = w.watch.levelSinceMs !== null;
    const step = advanceRead(
      w.watch,
      findSlot(observation.slots, addressOf(slot)),
      clock(w),
      settleMs,
      levelTimeoutMs,
    );
    w.watch = step.watch;
    if (step.outcome === 'gone') return unbind(w, observation);
    // While the AMS changes filament nothing is set up: the window stays as it is until the change is over.
    // A slot the running print feeds from is not read and does not become ready: set up as it stands.
    const asItStands = takenAsItStands(w, slot, findSlot(observation.slots, addressOf(slot)));
    if (step.outcome === 'ready' || asItStands) return w.pausedAtMs === null ? beginSetUp(w) : undefined;
    // The AMS went on to measure an original Bambu spool it has read (or began to read again): the other limit.
    const measuring = step.watch.levelSinceMs !== null;
    if (measuring && !measuringBefore) armLevelTimeout(w);
    else if (!measuring && measuringBefore) armReadTimeout(w);
  }

  /** Whether the window's spool goes into a slot the running print feeds from: assigned without a read or a write. */
  function feedsPrint(w: Window, slot: SpoolLoadSlot): boolean {
    return w.view.mode === 'load' && w.view.spool !== null && slots.feedsPrint?.(slot) === true;
  }

  /**
   * Whether such a slot can be set up as the report shows it: it names its values again (a slot filled a moment ago
   * reports none for a few seconds, nor does one without a filament setting) and the AMS does not read it.
   */
  function takenAsItStands(w: Window, slot: SpoolLoadSlot, detail: SlotDetail | undefined): boolean {
    return (
      detail !== undefined &&
      detail.bambu !== null &&
      detail.state !== TRAY_READY_UNSET &&
      !isReading(detail) &&
      feedsPrint(w, slot)
    );
  }

  /** One fresh report while the window waits for an insertion. */
  function watchSlots(w: Window, observation: SlotObservation): void {
    const { seenEmpty, inserted } = watchInsertion(w.seenEmpty, observation.slots);
    w.seenEmpty = seenEmpty;
    if (w.view.candidates.length > 0) {
      // A person chooses: candidates pulled out again leave the list, further insertions join it.
      const still = w.view.candidates.filter(
        (candidate) => findSlot(observation.slots, addressOf(candidate))?.present !== false,
      );
      if (still.length === w.view.candidates.length && inserted.length === 0) return;
      w.view.candidates = [...still, ...inserted];
      emit(w.view.candidates.length > 0 ? 'ambiguous' : 'slot_lost', w);
      return;
    }
    const [first, ...others] = inserted;
    if (!first) return;
    if (others.length > 0) {
      w.view.candidates = inserted;
      armExpiry(w);
      log.info('Load window: several slots were filled at once', { id: w.view.id, slots: inserted.length });
      return emit('ambiguous', w);
    }
    bind(w, first, 'automatic');
    watchRead(w, observation);
  }

  function observe(observation: SlotObservation): void {
    if (!observation.fresh || stopped) return;
    const w = current;
    if (!isOpen(w)) return;
    try {
      trackChange(w, observation);
      if (w.view.status === 'waiting') watchSlots(w, observation);
      else if (w.view.status === 'reading') watchRead(w, observation);
      failing = false;
    } catch (err) {
      if (!failing) log.error('The load window could not take a printer report', { err });
      failing = true;
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = timers.setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        wake = null;
        timers.clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Stores the scanned tag on the spool in the app. Never throws: the spool is assigned either way. */
  async function teach(spoolId: number, uid: string, verified: boolean): Promise<SpoolLoadTeach> {
    try {
      await spools.link(spoolId, { nfc_uid: uid, replace: false });
      log.info('Learned the tag of an original Bambu spool', { spool_id: spoolId, verified });
      return { status: 'linked', verified, message: null };
    } catch (error) {
      if (error instanceof SpoolConflictError && error.reason === 'already_linked') {
        const name = error.spool?.name ?? spools.find(spoolId)?.name ?? `#${spoolId}`;
        log.info('The scanned tag was not stored: the spool has another tag in the app', {
          spool_id: spoolId,
        });
        return {
          status: 'already_linked',
          verified,
          message: both((m) => m.spoolLoad.teach.alreadyLinked(name)),
        };
      }
      if (!(error instanceof AppError)) log.error('Storing a scanned tag in the app failed', { err: error });
      const reason: Msg = error instanceof AppError ? error.text : (m) => m.errors.internal;
      log.warn('The scanned tag could not be stored in the app', {
        spool_id: spoolId,
        code: error instanceof AppError ? error.code : 'internal',
      });
      return { status: 'failed', verified, message: both((m) => m.spoolLoad.teach.failed(reason(m))) };
    }
  }

  /**
   * Stores the scanned tag of a window that has ended `assigned`, after the links before it. The result goes into
   * that window's `teach` and out as `taught`, unless another window took its place meanwhile: then it is only
   * logged. Holds nothing up: the window is over.
   */
  function learn(w: Window, spoolId: number, uid: string, verified: boolean): void {
    linking = linking
      .then(async () => {
        if (stopped) return;
        const result = await teach(spoolId, uid, verified);
        if (stopped) return;
        if (current !== w) {
          log.info('The link of a scanned tag ended after another scan took its window', {
            id: w.view.id,
            spool_id: spoolId,
            teach: result.status,
          });
          return;
        }
        w.view.teach = result;
        w.view.spool = spools.find(spoolId) ?? w.view.spool;
        emit('taught', w);
      })
      .catch((err: unknown) => log.error('Storing a scanned tag in the app failed', { err }));
  }

  /** Sets up the slot of the window, once the AMS has read it. */
  async function setUp(w: Window): Promise<void> {
    const slot = w.view.slot;
    if (!slot) return fail(w, 'internal');
    const address = addressOf(slot);
    // The wait for a busy control has what the read left of the hold limit.
    const fallbackUntil = clock(w) + holdLimitMs;
    const until = (): number => w.holdUntilMs ?? fallbackUntil;
    const stillWriting = (): boolean => current === w && w.view.status === 'writing' && !stopped;
    // The time for the AMS to measure an original Bambu spool is up: the slot counts as last read, whatever it does.
    const asLastRead = w.watch.levelSinceMs !== null;
    // The spool of the tag is the app's now (see the rules above): read fresh, then taken by the tag.
    const confirmed = await spools.fresh();
    if (!stillWriting()) return;
    if (w.view.mode === 'load') {
      const byTag = spools.findByNfcUid(w.view.uid);
      if (byTag) w.view.spool = byTag;
      else if (confirmed) {
        const uid = w.view.uid;
        log.info('The app has the scanned tag on no spool any more; nothing is written', { id: w.view.id });
        return failWrite(
          w,
          notFound((m) => m.spools.unknownNfcUid(uid)),
        );
      }
    }
    for (;;) {
      // Another command sequence (a re-read of another slot, a plate scan, a start) goes first – and a filament
      // change of the AMS, which refuses every slot write: the window's time stands still while it lasts.
      for (;;) {
        const seen = source.current();
        if (seen?.fresh) trackChange(w, seen);
        const changing = seen?.fresh === true && w.pausedAtMs !== null;
        if (!control.busy() && !changing) break;
        if (changing && changeTooLong(w)) return failChangeTooLong(w);
        if (!changing && clock(w) >= until()) return fail(w, 'control_busy');
        await sleep(busyPollMs);
        if (!stillWriting()) return;
      }
      const observation = source.current();
      if (!observation?.fresh) return fail(w, outOfSight(observation));
      const detail = findSlot(observation.slots, address);
      if (!detail) return fail(w, 'printer_unreachable');
      // The slot changed while the control was busy: pulled out, or being read again.
      if (detail.ams_id !== EXTERNAL_AMS_ID && detail.present === false) return unbind(w, observation);
      if (w.view.spool && takenAsItStands(w, slot, detail)) {
        // The running print feeds from this slot: nothing is read or written, the slot assignment takes the spool
        // as it is – or refuses it, when it does not fit what the slot is set to.
        try {
          const result = await slots.assign(slot, w.view.spool.id, { source: 'scan' });
          if (stopped) return;
          return finish(w, 'assigned', {
            source: result.slot.assignment?.source ?? 'scan',
            k_profile: result.k_profile,
            spool: result.slot.spool ?? w.view.spool,
          });
        } catch (error) {
          if (stopped) return;
          return failWrite(w, error);
        }
      }
      const listed = slots.list().slots.find((s) => s.ams_id === slot.ams_id && s.tray_id === slot.tray_id);
      const unverified = listed?.unverified ?? false;
      const lastRead = asLastRead && !isReading(detail) && detail.bambu === true;
      const measuring = measuringLevel(detail, unverified);
      if (!lastRead && (measuring || !readyAsItStands(detail))) {
        // Loaded in the extruder meanwhile (a start went first): it does not become ready, and is not written.
        if (!measuring && !isReading(detail) && detail.in_use && !feedsPrint(w, slot)) {
          return failWrite(
            w,
            conflict((m) => m.slots.slotInUse),
          );
        }
        w.view.status = 'reading';
        w.watch = measuring ? READ_WATCH_AFTER_READ : NEW_READ_WATCH;
        armReadTimeout(w);
        emit('slot_detected', w);
        return watchRead(w, observation);
      }

      const decision = decideLoad({
        mode: w.view.mode,
        uid: w.view.uid,
        spool: w.view.spool,
        slot: detail,
        unverified,
        spoolOfSlot:
          detail.bambu === true && detail.tray_uuid !== null ? spools.findByTrayUuid(detail.tray_uuid) : null,
      });

      if (decision.action === 'fail') return fail(w, decision.code);
      if (decision.action === 'unknown_spool') {
        return finish(w, 'unknown_spool', {
          tray_uuid: decision.trayUuid,
          tag_verified: decision.verified,
        });
      }
      try {
        if (decision.action === 'write') {
          const result = await slots.assign(slot, decision.spoolId, { source: 'scan' });
          if (stopped) return;
          return finish(w, 'assigned', {
            source: result.slot.assignment?.source ?? 'scan',
            k_profile: result.k_profile,
            spool: result.slot.spool ?? w.view.spool,
          });
        }
        // An original Bambu spool: nothing is written. The slot assignment may have recognised it already.
        if (listed?.assignment?.spool_id !== decision.spoolId) await slots.assign(slot, decision.spoolId);
        if (stopped) return;
        // The spool is assigned: the window is over and holds nothing up. A tag to learn is stored afterwards –
        // only the one the AMS itself read; any other may be another spool's.
        const taught: SpoolLoadTeach | null =
          decision.teach === 'link'
            ? { status: 'pending', verified: true, message: null }
            : decision.teach === 'not_verified'
              ? {
                  status: 'not_verified',
                  verified: false,
                  message: both((m) => m.spoolLoad.teach.notVerified),
                }
              : null;
        finish(w, 'assigned', {
          source: 'bambu',
          tray_uuid: decision.trayUuid,
          tag_verified: decision.verified,
          teach: taught,
          spool: spools.find(decision.spoolId) ?? w.view.spool,
        });
        if (decision.teach === 'link') learn(w, decision.spoolId, w.view.uid, true);
        return;
      } catch (error) {
        if (stopped) return;
        // Another command took the control in the same moment: wait for it like for any busy control.
        if (error instanceof AppError && error.status === 409) {
          // Or a filament change began in the same moment: the control refused the write for it.
          const seen = source.current();
          if (seen?.fresh) trackChange(w, seen);
          if ((control.busy() || w.pausedAtMs !== null) && clock(w) < until()) continue;
        }
        return failWrite(w, error);
      }
    }
  }

  function beginSetUp(w: Window): void {
    clearTimer(w);
    w.deadlineMs = null;
    w.view.status = 'writing';
    emit('writing', w);
    const work = setUp(w)
      .catch((err: unknown) => {
        log.error('Setting up the slot of a load window failed', { err });
        if (current === w && w.view.status === 'writing' && !stopped) fail(w, 'internal');
      })
      .finally(() => {
        if (running === work) running = null;
      });
    running = work;
  }

  /** The spool of the window was assigned a slot by another way. */
  function onSlotEvent(event: SlotEvent | null): void {
    const w = current;
    if (stopped || !isOpen(w) || event?.kind !== 'assigned') return;
    // While this window sets its slot up, the assignment is its own.
    if (w.view.status === 'writing' || w.view.spool === null || event.spool_id !== w.view.spool.id) return;
    const slot = { ams_id: event.ams_id, tray_id: event.tray_id };
    const is = (other: SpoolLoadSlot | null) =>
      other?.ams_id === slot.ams_id && other.tray_id === slot.tray_id;
    // A slot this window saw empty (and not yet filled, or filled among others) took the spool by an insertion.
    const inserted = w.seenEmpty.has(slotKey(slot.ams_id, slot.tray_id)) || w.view.candidates.some(is);
    if (event.source !== 'bambu') {
      // Assigned by hand (`PUT /api/slots/…`): written and confirmed, the AMS is at rest. The window is done.
      return finish(w, 'assigned', {
        slot,
        detection: is(w.view.slot) ? w.view.detection : inserted ? 'automatic' : 'elsewhere',
        candidates: [],
        source: event.source,
      });
    }
    // The slot assignment recognised the scanned original Bambu spool by its spool ID – while the AMS still turns
    // the spool to measure what is left on it. The window goes on, on that slot, until the AMS is done.
    if (is(w.view.slot)) return;
    bind(w, slot, inserted ? 'automatic' : 'elsewhere', READ_WATCH_AFTER_READ);
    const observation = source.current();
    if (observation?.fresh) watchRead(w, observation);
  }

  function stop(): void {
    stopped = true;
    for (const off of unsubscribe) off();
    unsubscribe = [];
    if (current) {
      clearTimer(current);
      clearCap(current);
    }
    wake?.();
    listeners.clear();
  }

  return {
    state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    rescan(uid) {
      const lying = nfc.state().tag;
      let tag = lying;
      if (uid !== undefined) {
        // The tag meant may have left the reader: the last one it read, while no other card showed since.
        const last = lastTag;
        if (!lying && last && nowMs() - last.atMs <= windowMs) tag = last.tag;
        if (tag?.uid !== uid) throw conflict((m) => m.spoolLoad.tagNotLast);
      }
      if (!tag) throw conflict((m) => m.spoolLoad.noTag);
      const reason = scanned(tag);
      return { opened: reason === null, reason, state: state() };
    },

    cancel() {
      const w = current;
      if (!isOpen(w)) return { cancelled: false, state: state() };
      if (w.view.status === 'writing') throw conflict((m) => m.spoolLoad.writingNow);
      finish(w, 'cancelled', { cancel_reason: 'user' });
      return { cancelled: true, state: state() };
    },

    chooseSlot(slot) {
      const address = addressOf(slot);
      validateSlotAddress(address);
      const w = current;
      if (!isOpen(w)) throw conflict((m) => m.spoolLoad.noWindow);
      if (w.view.status !== 'waiting') throw conflict((m) => m.spoolLoad.slotAlreadySet);
      const candidate = w.view.candidates.some((c) => c.ams_id === slot.ams_id && c.tray_id === slot.tray_id);
      // An unknown tag is learned only from what the AMS reads after an insertion, never from a choice.
      if (w.view.mode === 'learn' && !candidate) throw conflict((m) => m.spoolLoad.learnNeedsInsertion);
      const observation = source.current();
      if (!observation?.fresh) {
        throw observation?.staleReason === 'awaiting_slots'
          ? slotsAwaitedError()
          : unavailable((m) => m.slots.printerUnknown);
      }
      trackChange(w, observation);
      const detail = findSlot(observation.slots, address);
      if (!detail) throw notFound((m) => m.slots.unknownSlot(slot.ams_id, slot.tray_id));
      if (detail.ams_id !== EXTERNAL_AMS_ID && detail.present !== true) {
        throw conflict((m) => m.slots.slotEmpty);
      }
      const listed = slots.list().slots.find((s) => s.ams_id === slot.ams_id && s.tray_id === slot.tray_id);
      const manual = manualChoice(detail, candidate, listed?.unverified ?? false);
      // The slot the running print feeds from is set up as it stands: nothing is read or written there now. A spool
      // that does not fit what the slot is set to is refused at once, with the slot assignment's words.
      const feeding = (manual === 'in_use' || manual === 'not_ready') && feedsPrint(w, slot);
      if (feeding && w.view.spool) slots.requireFitsPrint?.(slot, w.view.spool.id);
      const choice = feeding ? 'set_up' : manual;
      // Neither ready nor on its way there (the slot loaded in the extruder): it would hold the queue for nothing.
      if (choice === 'in_use') throw conflict((m) => m.slots.slotInUse);
      if (choice === 'not_ready') throw conflict((m) => m.spoolLoad.slotNotReady);
      bind(w, slot, 'manual', choice === 'wait_for_level' ? READ_WATCH_AFTER_READ : NEW_READ_WATCH);
      // A slot that was filled a moment ago is read first; one that stands ready is set up at once.
      // While the AMS changes filament nothing is set up: the slot is watched like one just filled.
      if (choice === 'set_up' && w.pausedAtMs === null) beginSetUp(w);
      else watchRead(w, observation);
      return state();
    },

    inFlux: () => isOpen(current) && current.view.status !== 'waiting',

    async idle() {
      while (running) await running;
    },

    async settled() {
      let seen: Promise<void>;
      do {
        while (running) await running;
        seen = linking;
        await seen;
      } while (running || seen !== linking);
    },

    start() {
      if (unsubscribe.length > 0 || stopped) return;
      unsubscribe = [
        nfc.subscribe((event) => {
          if (stopped || !event) return;
          if (event.kind === 'tag_removed') {
            // Only the window's own tag, read as such, leaves a mark: any other card that leaves takes it away.
            if (current) current.ownTagLeftAtMs = event.uid === current.view.uid ? nowMs() : null;
            return;
          }
          if (event.kind !== 'tag_placed') return;
          lastTag = { tag: event.tag, atMs: nowMs(), seq: (lastTag?.seq ?? 0) + 1 };
          try {
            // Found on a reader that came up, or one the reader has held: not placed by a person, so no scan,
            // whatever lies there – but for a tag no spool has that a person held to it again.
            if (event.already_on_reader) shown(event.tag, 'already_on_reader');
            // Held to the reader to be written: the window opens once the write is through (`rescan` with the UID).
            else if (writeWaitsFor(event.tag)) shown(event.tag, 'tag_write');
            else if (event.back_on_reader) cameBack(event.tag, event.empty_ms);
            else scanned(event.tag);
          } catch (err) {
            log.error('The load window could not take a scan', { err });
          }
          // A card is on the reader now: whatever comes next does not come right after the window's own tag left.
          if (current) current.ownTagLeftAtMs = null;
        }),
        source.subscribe(observe),
        slots.subscribe(onSlotEvent),
      ];
    },

    stop,

    async close() {
      stop();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        (async () => {
          while (running) await running;
        })(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
