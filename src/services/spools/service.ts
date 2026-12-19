// The bridge's access to the app's spools (to-do `bridge-app-access`): the read-only copy of the app's filament
// items, refreshed at the start, every `APP_SYNC_MINUTES` and on demand; lookups by tag UID and AMS spool ID and a
// search for the panel; creating a spool in the app and linking one to a tag. No Hono.
//
// The app owns the spools. The copy changes only by a refresh, which replaces it as a whole in one transaction, by
// the app's answer to a create or a link, which goes into the copy at once, or by what the app says is left after a
// usage booking (`setQuantity`). A refresh that fails keeps the copy and records why. A create, a link or a booking's
// answer that ends while a refresh runs is not lost to it: the refresh keeps the newer of the two.
//
// Later work builds on the same client: the outbox of usage bookings and events (AP-27, AP-34) and the slot
// assignment (AP-33), which reads spools of the copy through `find`/`findByTrayUuid`.
//
// **Fresh by tag (owner, 2026-12-19):** the app is the source of a spool's data, matched by its tag ID; the copy is
// only the fallback while the app cannot be reached. Every read that acts on spool data – a slot assignment, the load
// window's set-up, the release pre-flight, a lookup by tag – first asks for the app's current list (`fresh`): one
// attempt with a short time limit (`SPOOL_FRESH_WAIT_MS`), shared by every caller within `SPOOL_FRESH_MAX_AGE_MS`,
// written into the copy on success. Whoever cannot wait (a panel render, a live push) reads the copy at once and
// starts `fresh` in the background: a copy that changed tells the listeners, which push it. `status().stale` says
// that the copy speaks for the app no longer (its last refresh failed, none ever succeeded, or the access is off).

import type { Database } from '../../db/database.ts';
import {
  AppRequestError,
  PRECONDITION_FAILED,
  type AppInventory,
  type AppItem,
  type AppSpoolFields,
  type CallOptions,
} from '../../adapters/app/client.ts';
import {
  AppError,
  gatewayTimeout,
  notFound,
  unavailable,
  validationError,
  type ErrorDetail,
} from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { ApiMessages, Msg } from '../../shared/i18n/api/index.ts';
import type { Language } from '../../shared/i18n/core.ts';
import type { ErrorResponse } from '../../shared/schemas.ts';
import {
  isBambuMaker,
  isStickerUid,
  type AppFailure,
  type Spool,
  type SpoolCreate,
  type SpoolLink,
  type SpoolList,
} from '../../shared/spools.ts';
import { createSpoolCopyStore } from './copy.ts';
import { appItemCreateOf, copyRowOf, nfcUidOf, rowsOf, spoolOf, trayUuidOf } from './mapping.ts';

/** Why a create or a link is refused with 409; the API names it in `details[0].path` as `spools.<reason>`. */
export type SpoolConflictReason =
  'nfc_uid_taken' | 'tray_uuid_taken' | 'already_linked' | 'bambu_spool' | 'conflict';

/** A 409 that also names the spool concerned, as the routes' `SpoolConflict` answer. */
export class SpoolConflictError extends AppError {
  readonly reason: SpoolConflictReason;
  readonly spool: Spool | null;

  constructor(reason: SpoolConflictReason, text: Msg, spool: Spool | null) {
    super('conflict', 409, text, [{ path: `spools.${reason}`, message: text }]);
    this.reason = reason;
    this.spool = spool;
  }

  override toBody(m: ApiMessages): ErrorResponse & { spool: Spool | null } {
    return { ...super.toBody(m), spool: this.spool };
  }
}

/** Internal: a link lost the race against one that wrote the same values, so there is nothing left to do. */
class LinkDone extends AppError {
  readonly spool: Spool;

  constructor(spool: Spool) {
    super('conflict', 409, (m) => m.spools.conflict);
    this.spool = spool;
  }
}

/** The state of the app access, before its texts are put into a language. */
export type AppAccessState = {
  configured: boolean;
  source: 'app' | 'fake' | null;
  missingVariable: 'APP_URL' | 'APP_API_TOKEN' | null;
  reachable: boolean | null;
  refreshing: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  spoolCount: number;
  syncIntervalMinutes: number;
  lastError: { code: AppFailure; at: string } | null;
};

export type SpoolService = {
  state(): AppAccessState;
  /**
   * Refreshes the copy now; a refresh under way is joined. Throws an `AppError` when it fails. With `after`, a
   * refresh under way – whose list may be older than what the caller knows changed – is not enough: one more follows
   * it, shared by every caller that asks meanwhile.
   */
  refresh(options?: { after?: boolean }): Promise<void>;
  /**
   * Hears of every change of the copy: a refresh that succeeded, the app's answer to a create or a link, and what a
   * booking left (`setQuantity`). The listener reads the copy itself; it is told nothing else.
   */
  subscribe(listener: () => void): () => void;
  /**
   * What the app says is left on a spool after a usage booking (AP-34): the copy follows at once, without waiting for
   * the next refresh, and the listeners hear of it. A spool the copy does not have stays out of it (and nobody is
   * told). Answers from the copy also while the access is off.
   */
  setQuantity(id: number, quantityG: number): void;
  /**
   * Brings the copy up to the app's state before a read that acts on spool data: joins a refresh under way, takes
   * one that began within `SPOOL_FRESH_MAX_AGE_MS`, or asks the app once with a short time limit. Never throws and
   * never waits longer than `SPOOL_FRESH_WAIT_MS`: a slow app goes on in the background, and the copy that changes
   * then tells the listeners. Resolves `true` when the copy now holds the app's state, `false` when the read answers
   * from the copy (the app unreachable, slow, refusing, or the access off).
   */
  fresh(): Promise<boolean>;
  /** Whether the copy speaks for the app now (`SpoolCopyStatus`). */
  status(): SpoolCopyStatus;
  /** The first refresh and the periodic ones. Never throws. */
  start(): void;
  /** Stops the periodic refresh and ends requests under way. */
  close(): Promise<void>;
  byNfcUid(uid: string): Spool;
  byTrayUuid(uuid: string): Spool;
  /** The spool of the copy with this ID, or `null`. Answers from the copy also while the access is off. */
  find(id: number): Spool | null;
  /** The spool of the copy with this Bambu spool ID, or `null`. Answers from the copy also while the access is off. */
  findByTrayUuid(uuid: string): Spool | null;
  /** The spool of the copy with this tag UID, or `null`. Answers from the copy also while the access is off. */
  findByNfcUid(uid: string): Spool | null;
  search(query: string | undefined, limit: number): SpoolList;
  create(input: SpoolCreate, options?: { language?: Language }): Promise<Spool>;
  link(id: number, input: SpoolLink, options?: { language?: Language }): Promise<Spool>;
};

export type SpoolServiceOptions = {
  db: Database;
  /** `null`: app access is off. */
  app: AppInventory | null;
  source: 'app' | 'fake' | null;
  missingVariable?: 'APP_URL' | 'APP_API_TOKEN' | null;
  syncIntervalMinutes: number;
  log: Logger;
  now?: () => Date;
  /** A clock that never jumps, in milliseconds, for the waits of `fresh`. Default `performance.now()`. */
  monotonicMs?: () => number;
  /** Overrides of `SPOOL_FRESH_WAIT_MS`, `SPOOL_FRESH_MAX_AGE_MS` and `SPOOL_FRESH_BACKOFF_MS` (tests). */
  freshWaitMs?: number;
  freshMaxAgeMs?: number;
  freshBackoffMs?: number;
};

/** How long a fresh read (`fresh`) waits for the app before it answers from the copy. */
export const SPOOL_FRESH_WAIT_MS = 2500;
/** A refresh that began this recently serves every fresh read meanwhile: one render or one release asks once. */
export const SPOOL_FRESH_MAX_AGE_MS = 2000;
/** After the app could not be reached, fresh reads answer from the copy at once for this long. */
export const SPOOL_FRESH_BACKOFF_MS = 15_000;

/** Whether the spool data is the app's, as the API says it beside the spools it shows. */
export type SpoolCopyStatus = {
  /**
   * The data comes from the copy while the app cannot be reached: its last refresh failed, none ever succeeded, or
   * the access is off.
   */
  stale: boolean;
  /** When the copy last took the app's state; `null` never. */
  syncedAt: string | null;
};

/** Failures of a request that never reached the app. */
const UNREACHED: ReadonlySet<AppFailure> = new Set(['network', 'timeout', 'aborted']);

function failureOf(error: unknown): AppFailure {
  return error instanceof AppRequestError ? error.failure : 'invalid_response';
}

/** The error a route answers for a failed request to the app. */
export function appFailureError(error: unknown): AppError {
  const failure = failureOf(error);
  const text: Msg = (m) => m.spools.failures[failure];
  if (failure === 'timeout') return gatewayTimeout(text);
  if (failure === 'rejected' && error instanceof AppRequestError && error.appError) {
    const { message, details } = error.appError;
    const forwarded: ErrorDetail[] | undefined = details?.map((d) => ({
      path: `app.${d.path}`,
      message: () => d.message,
    }));
    return validationError((m) => m.spools.rejected(message), forwarded);
  }
  if (failure === 'conflict') return new SpoolConflictError('conflict', (m) => m.spools.conflict, null);
  return unavailable(text);
}

const words = (query: string) =>
  query
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter((word) => word !== '');

export function createSpoolService(options: SpoolServiceOptions): SpoolService {
  const { db, app, source, syncIntervalMinutes, log } = options;
  const now = options.now ?? (() => new Date());
  const nowMs = options.monotonicMs ?? (() => performance.now());
  const freshWaitMs = options.freshWaitMs ?? SPOOL_FRESH_WAIT_MS;
  const freshMaxAgeMs = options.freshMaxAgeMs ?? SPOOL_FRESH_MAX_AGE_MS;
  const freshBackoffMs = options.freshBackoffMs ?? SPOOL_FRESH_BACKOFF_MS;
  const store = createSpoolCopyStore(db);
  const stop = new AbortController();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  /** Items the app answered with while a refresh runs; the refresh keeps them if they are newer than its list. */
  let writesDuringRefresh: AppItem[] | null = null;
  /** Whether the last request of this process reached the app; `null` before the first. */
  let reachable: boolean | null = null;
  let failingSince: AppFailure | null = null;
  let refreshed = false;
  const listeners = new Set<() => void>();
  /** When the refresh under way began (monotonic ms); `null` while none runs. */
  let runningSinceMs: number | null = null;
  /** When the last refresh began (monotonic ms) and whether it succeeded; `null` before the first ended. */
  let lastAttempt: { atMs: number; ok: boolean | null } | null = null;
  /** When a refresh last found the app unreachable (monotonic ms); `null` once one reached it again. */
  let unreachedAtMs: number | null = null;

  /** Tells the listeners that the copy changed. A listener that fails is logged, never the caller's problem. */
  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (err) {
        log.error('A listener of the spool copy failed', { err });
      }
    }
  }

  function client(): AppInventory {
    if (!app) throw unavailable((m) => m.spools.off);
    return app;
  }

  const callOptions = (language?: Language): CallOptions => ({ signal: stop.signal, language });

  function status(): SpoolCopyStatus {
    const sync = store.sync();
    return {
      stale: app === null || sync.lastSuccessAt === null || sync.lastError !== null,
      syncedAt: sync.lastSuccessAt,
    };
  }

  /** What the listeners show of the copy: its rows without the time of the refresh, and whether it is stale. */
  function shown(): string {
    const rows = store.all().map((row) => ({ ...row, synced_at: null }));
    return JSON.stringify([status().stale, rows]);
  }

  function noteOutcome(error: unknown | null): void {
    reachable = error === null ? true : !UNREACHED.has(failureOf(error));
  }

  function mergeWrites(items: AppItem[], writes: readonly AppItem[]): AppItem[] {
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const write of writes) {
      const listed = byId.get(write.id);
      if (!listed || listed.updated_at <= write.updated_at) byId.set(write.id, write);
    }
    return [...byId.values()];
  }

  /**
   * `quick`: one attempt with the short time limit of a fresh read (`fresh`), not the client's retries. The listeners
   * hear of a refresh only when what they show changed: a spool's values, the spools there are, or whether the copy
   * is stale – a fresh read before every render must not push the same list again and again.
   */
  async function runRefresh(quick: boolean): Promise<void> {
    const appInventory = client();
    const attemptAt = isoNow(now());
    const before = shown();
    writesDuringRefresh = [];
    // A booking answered while the list is on its way is newer than the list: the copy keeps it.
    store.beginRefresh();
    try {
      const { items, skipped } = await appInventory.listFilaments(
        quick ? { ...callOptions(), timeoutMs: freshWaitMs, retries: 0 } : callOptions(),
      );
      noteOutcome(null);
      unreachedAtMs = null;
      const syncedAt = isoNow(now());
      const { rows, duplicates } = rowsOf(mergeWrites(items, writesDuringRefresh), syncedAt);
      store.replaceAll(rows, attemptAt, syncedAt);
      if (shown() !== before) notify();
      if (failingSince) log.info('The app is reachable again', { after: failingSince });
      failingSince = null;
      // The first refresh of the process is worth a line: it shows that the access works.
      if (refreshed) log.debug('Spool copy refreshed', { spools: rows.length });
      else log.info('Spool copy refreshed from the app', { spools: rows.length });
      refreshed = true;
      if (skipped > 0 || duplicates > 0) {
        log.warn('Some spools of the app could not be taken over completely', { skipped, duplicates });
      }
    } catch (error) {
      noteOutcome(error);
      const failure = failureOf(error);
      if (UNREACHED.has(failure)) unreachedAtMs = nowMs();
      store.recordFailure(attemptAt, failure);
      // The copy speaks for the app no longer: whoever shows it says so.
      if (shown() !== before) notify();
      // The first failure of a row is a warning; the same one again every few minutes is not news.
      if (failure !== failingSince && failure !== 'aborted') {
        log.warn('Refreshing the spool copy from the app failed; the copy stays as it is', {
          failure,
          status: error instanceof AppRequestError ? error.status : null,
        });
      }
      failingSince = failure;
      throw appFailureError(error);
    } finally {
      writesDuringRefresh = null;
    }
  }

  /** The refresh that follows the one under way (`refresh({ after: true })`); `null` when none is asked for. */
  let following: Promise<void> | null = null;

  function refresh({
    after = false,
    quick = false,
  }: { after?: boolean; quick?: boolean } = {}): Promise<void> {
    if (running && after) {
      following ??= running
        .catch(() => undefined)
        .then(() => {
          following = null;
          // Closed meanwhile: nothing more is asked of the app.
          if (stop.signal.aborted) return;
          return refresh();
        });
      return following;
    }
    if (!running) {
      const attempt: { atMs: number; ok: boolean | null } = { atMs: nowMs(), ok: null };
      lastAttempt = attempt;
      runningSinceMs = attempt.atMs;
      running = runRefresh(quick)
        .then(
          () => {
            attempt.ok = true;
          },
          (error: unknown) => {
            attempt.ok = false;
            throw error;
          },
        )
        .finally(() => {
          running = null;
          runningSinceMs = null;
        });
    }
    return running;
  }

  /** Resolves with whether `work` succeeded within `ms`; `false` once the time is up (the work goes on). */
  function within(work: Promise<void>, ms: number): Promise<boolean> {
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
      work.then(
        () => {
          clearTimeout(timer);
          resolve(true);
        },
        () => {
          clearTimeout(timer);
          resolve(false);
        },
      );
    });
  }

  function fresh(): Promise<boolean> {
    if (!app || stop.signal.aborted) return Promise.resolve(false);
    const at = nowMs();
    // A refresh under way: what is left of its time. One the app has kept waiting longer is not waited for.
    if (running && runningSinceMs !== null) return within(running, runningSinceMs + freshWaitMs - at);
    // One that began a moment ago serves every read of the same render or release.
    if (lastAttempt && at - lastAttempt.atMs < freshMaxAgeMs) return Promise.resolve(lastAttempt.ok === true);
    // The app could not be reached a moment ago: the copy answers at once; the periodic refresh and the next
    // fresh read after the pause try again.
    if (unreachedAtMs !== null && at - unreachedAtMs < freshBackoffMs) return Promise.resolve(false);
    return within(refresh({ quick: true }), freshWaitMs);
  }

  /** Puts the app's answer into the copy at once. */
  function remember(item: AppItem): Spool {
    const row = copyRowOf(item, isoNow(now()));
    if (!row) throw unavailable((m) => m.spools.failures.invalid_response);
    store.upsert(row);
    writesDuringRefresh?.push(item);
    notify();
    return spoolOf(row);
  }

  /** The spool of the copy that has this tag UID or AMS spool ID, other than `except`. */
  function holder(input: { nfc_uid?: string; bambu_tray_uuid?: string }, except: number | null) {
    const byUid = input.nfc_uid === undefined ? null : store.byNfcUid(input.nfc_uid);
    if (byUid && byUid.app_id !== except) return { reason: 'nfc_uid_taken' as const, row: byUid };
    const byTray = input.bambu_tray_uuid === undefined ? null : store.byTrayUuid(input.bambu_tray_uuid);
    if (byTray && byTray.app_id !== except) return { reason: 'tray_uuid_taken' as const, row: byTray };
    return null;
  }

  function takenError(reason: 'nfc_uid_taken' | 'tray_uuid_taken', spool: Spool | null): SpoolConflictError {
    if (reason === 'nfc_uid_taken') {
      return new SpoolConflictError(
        reason,
        spool ? (m) => m.spools.nfcUidTaken(spool.name, spool.id) : (m) => m.spools.nfcUidTakenElsewhere,
        spool,
      );
    }
    return new SpoolConflictError(
      reason,
      spool ? (m) => m.spools.trayUuidTaken(spool.name, spool.id) : (m) => m.spools.trayUuidTakenElsewhere,
      spool,
    );
  }

  /**
   * Refuses a tag UID or AMS spool ID that another spool has. The copy may be out of date, so a hit is checked
   * again after a refresh (if the app can be reached) before it refuses.
   */
  async function refuseTaken(input: SpoolLink | SpoolCreate, except: number | null): Promise<void> {
    if (!holder(input, except)) return;
    await refresh().catch(() => undefined);
    const hit = holder(input, except);
    if (hit) throw takenError(hit.reason, spoolOf(hit.row));
  }

  /**
   * After the app's 409: refresh, so that the copy names the spool that has the value. The app names the field in
   * `details` (`attributes.nfc_uid`, `attributes.bambu_tray_uuid`); without that, the one that was sent.
   */
  async function conflictFromApp(
    input: SpoolLink | SpoolCreate,
    except: number | null,
    error: AppRequestError,
  ): Promise<AppError> {
    const paths = error.appError?.details?.map((d) => d.path) ?? [];
    const reason =
      paths.includes('attributes.bambu_tray_uuid') && !paths.includes('attributes.nfc_uid')
        ? 'tray_uuid_taken'
        : paths.includes('attributes.nfc_uid') || input.nfc_uid !== undefined
          ? 'nfc_uid_taken'
          : 'tray_uuid_taken';
    await refresh().catch(() => undefined);
    const hit = holder(
      reason === 'nfc_uid_taken' ? { nfc_uid: input.nfc_uid } : { bambu_tray_uuid: input.bambu_tray_uuid },
      except,
    );
    return takenError(reason, hit ? spoolOf(hit.row) : null);
  }

  /**
   * After the app's 409 `precondition_failed`: another write changed the tag or the Bambu spool ID of the spool
   * between this link's read and its write. The copy takes the app's state; if the spool now has what the link
   * wanted (its tag and spool ID) it is done, otherwise the link is refused as `already_linked`: nothing was
   * written, and the person scans or confirms again against what the spool has now.
   */
  async function lostRace(id: number, input: SpoolLink, read: AppItem): Promise<AppError> {
    await refresh().catch(() => undefined);
    const row = store.byId(id);
    const spool = row ? spoolOf(row) : null;
    const wanted = (['nfc_uid', 'bambu_tray_uuid'] as const).filter((key) => input[key] !== undefined);
    if (spool && wanted.every((key) => spool[key] === input[key])) return new LinkDone(spool);
    log.info('A link lost against another write to the same spool', { id });
    const stale = copyRowOf(read, isoNow(now()));
    return new SpoolConflictError(
      'already_linked',
      (m) => m.spools.alreadyLinked(read.name),
      spool ?? (stale ? spoolOf(stale) : null),
    );
  }

  async function call<T>(
    work: () => Promise<T>,
    onConflict: (error: AppRequestError) => Promise<AppError>,
    onNotFound?: () => AppError | Promise<AppError>,
  ): Promise<T> {
    try {
      const result = await work();
      noteOutcome(null);
      return result;
    } catch (error) {
      noteOutcome(error);
      if (error instanceof AppRequestError && error.failure === 'conflict') throw await onConflict(error);
      if (error instanceof AppRequestError && error.failure === 'not_found' && onNotFound)
        throw await onNotFound();
      throw appFailureError(error);
    }
  }

  return {
    state() {
      const sync = store.sync();
      return {
        configured: app !== null,
        source: app ? source : null,
        missingVariable: options.missingVariable ?? null,
        reachable,
        refreshing: running !== null,
        lastAttemptAt: sync.lastAttemptAt,
        lastSuccessAt: sync.lastSuccessAt,
        spoolCount: store.count(),
        syncIntervalMinutes,
        lastError: sync.lastError && sync.lastErrorAt ? { code: sync.lastError, at: sync.lastErrorAt } : null,
      };
    },

    refresh: (refreshOptions) => refresh({ after: refreshOptions?.after ?? false }),

    fresh,

    status,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setQuantity(id, quantityG) {
      if (store.setQuantity(id, quantityG, isoNow(now()))) notify();
    },

    start() {
      if (!app || timer) return;
      // Failures are recorded and logged by the refresh itself.
      void refresh().catch(() => undefined);
      timer = setInterval(() => void refresh().catch(() => undefined), syncIntervalMinutes * 60_000);
      timer.unref();
    },

    async close() {
      if (timer) clearInterval(timer);
      timer = null;
      stop.abort();
      await running?.catch(() => undefined);
      await following?.catch(() => undefined);
    },

    byNfcUid(uid) {
      client();
      const normalized = nfcUidOf(uid) ?? uid;
      const row = store.byNfcUid(normalized);
      if (!row) throw notFound((m) => m.spools.unknownNfcUid(normalized));
      return spoolOf(row);
    },

    byTrayUuid(uuid) {
      client();
      const row = store.byTrayUuid(trayUuidOf(uuid) ?? uuid);
      if (!row) throw notFound((m) => m.spools.unknownTrayUuid);
      return spoolOf(row);
    },

    find(id) {
      const row = store.byId(id);
      return row ? spoolOf(row) : null;
    },

    findByTrayUuid(uuid) {
      const normalized = trayUuidOf(uuid);
      const row = normalized === null ? null : store.byTrayUuid(normalized);
      return row ? spoolOf(row) : null;
    },

    findByNfcUid(uid) {
      const normalized = nfcUidOf(uid);
      const row = normalized === null ? null : store.byNfcUid(normalized);
      return row ? spoolOf(row) : null;
    },

    search(query, limit) {
      client();
      const wanted = words(query ?? '');
      const hits = store
        .all()
        .filter((row) => {
          if (wanted.length === 0) return true;
          const haystack = [row.name, row.material, row.color_name, row.color_hex, row.maker]
            .filter((value) => value !== null)
            .join(' ')
            .toLocaleLowerCase();
          return wanted.every((word) => haystack.includes(word));
        })
        .slice(0, limit)
        .map(spoolOf);
      const copy = status();
      return { spools: hits, synced_at: copy.syncedAt, stale: copy.stale };
    },

    async create(input, { language } = {}) {
      const appInventory = client();
      if (
        input.nfc_uid !== undefined &&
        isStickerUid(input.nfc_uid) &&
        (isBambuMaker(input.maker) || input.bambu_tray_uuid !== undefined)
      ) {
        const name =
          input.name ?? [input.material, input.variant, input.color_name].filter(Boolean).join(' ');
        throw new SpoolConflictError('bambu_spool', (m) => m.spools.bambuNoTag(name), null);
      }
      await refuseTaken(input, null);
      const item = await call(
        () => appInventory.createItem(appItemCreateOf(input), callOptions(language)),
        (error) => conflictFromApp(input, null, error),
      );
      const spool = remember(item);
      log.info('Spool created in the app', {
        id: spool.id,
        nfc_tag: input.nfc_uid !== undefined,
        bambu_spool: input.bambu_tray_uuid !== undefined,
      });
      return spool;
    },

    async link(id, input, { language } = {}) {
      const appInventory = client();
      await refuseTaken(input, id);
      const missing = () => notFound((m) => m.spools.notFound(id));
      const item = await call(
        () => appInventory.getItem(id, callOptions(language)),
        (error) => conflictFromApp(input, id, error),
        missing,
      );
      if (item.item_type !== 'filament') throw missing();

      const current = {
        nfc_uid: nfcUidOf(item.attributes.nfc_uid),
        bambu_tray_uuid: trayUuidOf(item.attributes.bambu_tray_uuid),
      };
      // An original Bambu spool has its own RFID system: it never gets an NFC tag, only the UID of its own RFID tag
      // (4 bytes, as the load window learns it).
      const bambu =
        isBambuMaker(typeof item.attributes.hersteller === 'string' ? item.attributes.hersteller : null) ||
        current.bambu_tray_uuid !== null ||
        input.bambu_tray_uuid !== undefined;
      if (input.nfc_uid !== undefined && isStickerUid(input.nfc_uid) && bambu) {
        const row = copyRowOf(item, isoNow(now()));
        const name = item.name;
        throw new SpoolConflictError(
          'bambu_spool',
          (m) => m.spools.bambuNoTag(name),
          row ? spoolOf(row) : null,
        );
      }
      const replacing = (['nfc_uid', 'bambu_tray_uuid'] as const).some(
        (key) => input[key] !== undefined && current[key] !== null && current[key] !== input[key],
      );
      if (replacing && !input.replace) {
        const row = copyRowOf(item, isoNow(now()));
        const name = item.name;
        throw new SpoolConflictError(
          'already_linked',
          (m) => m.spools.alreadyLinked(name),
          row ? spoolOf(row) : null,
        );
      }

      const changes: { nfc_uid?: string; bambu_tray_uuid?: string; tray_info_idx?: string } = {};
      if (input.nfc_uid !== undefined && current.nfc_uid !== input.nfc_uid) changes.nfc_uid = input.nfc_uid;
      if (input.bambu_tray_uuid !== undefined && current.bambu_tray_uuid !== input.bambu_tray_uuid) {
        changes.bambu_tray_uuid = input.bambu_tray_uuid;
      }
      if (input.tray_info_idx !== undefined && item.attributes.tray_info_idx !== input.tray_info_idx) {
        changes.tray_info_idx = input.tray_info_idx;
      }
      // Already linked this way: nothing to send, but the copy takes the app's current state.
      if (Object.keys(changes).length === 0) return remember(item);

      // Only the keys that change, through the app's key-only route: a weighing, a booking or an edit that reaches
      // the app between the read above and this write keeps its values (a PATCH of the whole item would put back
      // the attributes read above). A 404 is a spool that went meanwhile, or an app older than v1.8.1 without the
      // route; a read of the spool tells which. No fall-back to the whole item.
      const missingOrOutdated = async (): Promise<AppError> => {
        try {
          await appInventory.getItem(id, callOptions(language));
        } catch (error) {
          return error instanceof AppRequestError && error.failure === 'not_found'
            ? missing()
            : appFailureError(error);
        }
        log.warn('The app has no key-only route for spool fields; a link needs app version 1.8.1 or newer', {
          id,
        });
        return unavailable((m) => m.spools.appOutdated);
      };
      // The write holds only while the spool still has the tag and spool ID this read found (`null` = none): two
      // links for one spool at once both pass the check above, and the app lets only the first write. An app that
      // does not know the precondition (older than its release) ignores it and writes unconditionally, as before.
      const ifCurrent: NonNullable<AppSpoolFields['if_current']> = {};
      if (changes.nfc_uid !== undefined) ifCurrent.nfc_uid = current.nfc_uid;
      if (changes.bambu_tray_uuid !== undefined) ifCurrent.bambu_tray_uuid = current.bambu_tray_uuid;
      const guarded: AppSpoolFields =
        Object.keys(ifCurrent).length > 0 ? { ...changes, if_current: ifCurrent } : changes;
      let updated: AppItem;
      try {
        updated = await call(
          () => appInventory.setSpoolFields(id, guarded, callOptions(language)),
          (error) =>
            error.appError?.code === PRECONDITION_FAILED
              ? lostRace(id, input, item)
              : conflictFromApp(input, id, error),
          missingOrOutdated,
        );
      } catch (error) {
        // A link that was faster wrote what this one wanted: done, nothing to refuse.
        if (error instanceof LinkDone) return error.spool;
        throw error;
      }
      const spool = remember(updated);
      log.info('Spool linked in the app', {
        id,
        nfc_tag: changes.nfc_uid !== undefined,
        bambu_spool: changes.bambu_tray_uuid !== undefined,
        replaced: replacing,
      });
      return spool;
    },
  };
}

/** The service when app access is off and no database is at hand (tests of other areas): refuses everything. */
export function offSpoolService(
  syncIntervalMinutes: number,
  missingVariable: 'APP_URL' | 'APP_API_TOKEN' | null = null,
): SpoolService {
  const off = () => unavailable((m) => m.spools.off);
  return {
    state: () => ({
      configured: false,
      source: null,
      missingVariable,
      reachable: null,
      refreshing: false,
      lastAttemptAt: null,
      lastSuccessAt: null,
      spoolCount: 0,
      syncIntervalMinutes,
      lastError: null,
    }),
    refresh: async () => {
      throw off();
    },
    fresh: async () => false,
    status: () => ({ stale: true, syncedAt: null }),
    subscribe: () => () => undefined,
    setQuantity: () => undefined,
    start: () => undefined,
    close: async () => undefined,
    byNfcUid: () => {
      throw off();
    },
    byTrayUuid: () => {
      throw off();
    },
    find: () => null,
    findByTrayUuid: () => null,
    findByNfcUid: () => null,
    search: () => {
      throw off();
    },
    create: async () => {
      throw off();
    },
    link: async () => {
      throw off();
    },
  };
}
