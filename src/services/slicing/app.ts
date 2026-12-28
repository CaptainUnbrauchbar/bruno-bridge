// Slicing for users (docs/SLICING_CHANNEL.md of the main repository): the area `slicing` of the bridge's control
// channel, and the end of every slicing as the event `slicing_ended` (BRIDGE_APP_CHANNEL.md, section 4.6). No Hono.
//
// A person who may slice their own request asks through the app; the app's Durable Object sends `slicing.start`.
// Such a slicing waits in a short line here (in memory: after a restart the app starts again what never began,
// `slicing.sync`), and begins whenever no slicing runs – an admin's slicing in the slicing view never waits behind
// the line, only behind the one that runs: once it was refused for one of the line, the line holds back for it
// (`SlicingService.adminFirst`). It is the admin's slicing with a spool or a material in place of a slot
// and the server's presets only (`SlicingService.begin`); its job waits on hold for an admin to release it.
//
// Every slicing that ends – through the app or the admin's – becomes a `slicing_ended` in the outbox (the app pushes
// it), after the preview of one through the app was uploaded. Its row notes when (`reported_at`), so that one a
// restart cut off between the end and the outbox is written at the next start.
//
// A slicing between the line and its row is `beginning`: cancel, discard, sync and a repeated start all see it. A
// discard ends whatever there is of a slicing – waiting, running or its job on hold – and is then confirmed
// (`slicing.discarded`); one that comes while the result is imported stops the import, or – the job was there already –
// takes effect the moment the slicing ends.

import { randomUUID } from 'node:crypto';
import type { AppModels } from '../../adapters/app/client.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import { EVENTS_PATH } from '../../shared/channel.ts';
import { API_MESSAGES } from '../../shared/i18n/api/index.ts';
import { isActiveSlicing, type SlicingErrorCode } from '../../shared/slicing.ts';
import {
  SLICING_ENDED_EVENT,
  SLICING_ENDED_MAX,
  SLICING_ENDED_TTL_MS,
  SLICING_LINE_MAX,
  SlicingAppMessageSchema,
  type BothLanguages,
  type SlicingBridgeMessage,
  type SlicingCatalogMessage,
  type SlicingEndedData,
  type SlicingEndedErrorCode,
  type SlicingStartMessage,
} from '../../shared/slicing-channel.ts';
import type { Channel } from '../camera-realtime/channel.ts';
import type { ChannelArea } from '../camera-realtime/hub.ts';
import type { Outbox } from '../outbox/service.ts';
import { errorText, figuresOf, filamentsOf, warningText } from './serialize.ts';
import { refusalCodeOf, sourceOf, type SlicingService } from './service.ts';
import type { SlicingRecord, StoredError } from './store.ts';

/** How often the catalog is read anew for a change of the presets. */
export const CATALOG_EVERY_MS = 30_000;
/** How often the nozzle and the plate type are looked at (in memory), and the line for its next. */
export const TICK_MS = 1000;

export type AppSlicingDeps = {
  log: Logger;
  slicing: SlicingService;
  /** Made with the area's handlers (`ControlHub.area`); `null`: no channel, only the events of admin slicings. */
  channel: ((handlers: ChannelArea) => Channel) | null;
  outbox: Pick<Outbox, 'enqueue'>;
  previews: Pick<AppModels, 'putSlicingPreview'> | null;
  now?: () => Date;
};

export type AppSlicing = {
  start(): void;
  close(): void;
  /** For tests and the status: the ids waiting, the first first. */
  line(): string[];
};

type Waiting = { message: SlicingStartMessage; since: string };

const cut = <T extends string | null>(text: T, max: number) =>
  (text === null ? text : text.slice(0, max)) as T;

const both = (text: (m: (typeof API_MESSAGES)['en']) => string): BothLanguages => ({
  en: cut(text(API_MESSAGES.en), SLICING_ENDED_MAX.message),
  de: cut(text(API_MESSAGES.de), SLICING_ENDED_MAX.message),
});

export function createAppSlicing(deps: AppSlicingDeps): AppSlicing {
  const { log, slicing, outbox, previews } = deps;
  const now = deps.now ?? (() => new Date());
  const line: Waiting[] = [];
  const finishing = new Set<string>();
  /** Slicings under way whose result is no longer wanted: discarded the moment they end. */
  const discarding = new Set<string>();
  /** Taken from the line, without a row yet; `stop`: what was asked of it meanwhile. */
  let beginning: (Waiting & { stop: 'cancel' | 'discard' | null }) | null = null;
  let lastCatalog: string | null = null;
  let lastKey: string | null = null;
  /** Whether the last catalog said that a slicing can start. */
  let available = false;
  let catalogRun: Promise<void> | null = null;
  let catalogAgain = false;
  let timers: NodeJS.Timeout[] = [];
  let pumping = false;
  let closed = false;

  const channel: Channel | null = deps.channel
    ? deps.channel({
        onOpen() {
          lastCatalog = null;
          sendCatalog();
        },
        onClose() {},
        onMessage: (message) => onMessage(message),
      })
    : null;

  function send(message: SlicingBridgeMessage): void {
    channel?.send(message);
  }

  /** One at a time, so that an older reading never arrives after a newer one. */
  function sendCatalog(): void {
    if (catalogRun) {
      catalogAgain = true;
      return;
    }
    catalogRun = readCatalog().finally(() => {
      catalogRun = null;
      if (!catalogAgain || closed) return;
      catalogAgain = false;
      sendCatalog();
    });
  }

  async function readCatalog(): Promise<void> {
    if (!channel?.connected()) return;
    try {
      lastKey = slicing.catalogKey();
      const catalog: SlicingCatalogMessage = { type: 'slicing.catalog', ...(await slicing.catalog()) };
      available = catalog.available;
      const text = JSON.stringify(catalog);
      if (text === lastCatalog) return;
      if (channel.send(catalog)) lastCatalog = text;
    } catch (err) {
      log.warn('The slicing catalog for the app could not be read', { err });
    }
  }

  function sendWaiting(entry: Waiting, position: number): void {
    send({
      type: 'slicing.state',
      slicing_id: entry.message.slicing_id,
      status: 'waiting',
      position,
      status_since: entry.since,
      fetched_bytes: null,
      total_bytes: null,
    });
  }

  function sendLine(): void {
    if (beginning && !slicing.findByAppId(beginning.message.slicing_id)) sendWaiting(beginning, 1);
    line.forEach((entry, index) => sendWaiting(entry, index + 1));
  }

  function sendRecord(record: SlicingRecord): void {
    if (!record.appSlicingId) return;
    send({
      type: 'slicing.state',
      slicing_id: record.appSlicingId,
      status: record.status,
      position: null,
      status_since: record.statusSince,
      fetched_bytes: record.fetchedBytes,
      total_bytes: record.totalBytes,
    });
  }

  function sendUnknown(id: string): void {
    send({
      type: 'slicing.state',
      slicing_id: id,
      status: 'unknown',
      position: null,
      status_since: null,
      fetched_bytes: null,
      total_bytes: null,
    });
  }

  function enqueue(data: SlicingEndedData, occurredAt: string): void {
    const id = randomUUID();
    const expiresAt = new Date(Date.parse(occurredAt) + SLICING_ENDED_TTL_MS);
    const ttlMs = expiresAt.getTime() - now().getTime();
    if (ttlMs <= 0) return;
    const event = {
      id,
      type: SLICING_ENDED_EVENT,
      occurred_at: occurredAt,
      expires_at: isoNow(expiresAt),
      job: null,
      data,
    };
    outbox.enqueue({ kind: SLICING_ENDED_EVENT, path: EVENTS_PATH, payload: { events: [event] }, ttlMs, id });
  }

  /** A slicing through the app that ended before it began: refused, or cancelled while it waited. */
  function endWaiting(
    message: SlicingStartMessage,
    status: 'failed' | 'cancelled',
    code?: SlicingEndedErrorCode,
  ) {
    const stored: StoredError | null =
      status === 'failed'
        ? { code: (code ?? 'internal') as SlicingErrorCode, detail: null, exitCode: null }
        : null;
    const at = isoNow(now());
    send({
      type: 'slicing.state',
      slicing_id: message.slicing_id,
      status,
      position: null,
      status_since: at,
      fetched_bytes: null,
      total_bytes: null,
    });
    enqueue(
      {
        slicing_id: null,
        app_slicing_id: message.slicing_id,
        origin: 'app',
        request_id: message.request_id,
        file_id: message.file_id,
        filename: null,
        status,
        error: stored
          ? { code: stored.code, message: both((m) => errorText(stored, m)), detail: null }
          : null,
        warnings: [],
        result: null,
        profile: null,
        filament: null,
        plate: message.plate ?? null,
        filaments: [],
        filament_changes: null,
        nozzle: null,
        plate_type: null,
        job_id: null,
        replaced_job_ids: [],
      },
      at,
    );
    log.info('A slicing through the app ended before it began', {
      app_slicing: message.slicing_id,
      request_id: message.request_id,
      status,
      code: code ?? null,
    });
  }

  /**
   * Uploads the preview of a slicing through the app (when it has one) and writes its end into the outbox. One whose
   * result was discarded while it ran has `cancelled` for the app, however far it came.
   */
  async function finish(record: SlicingRecord, unwanted = false): Promise<void> {
    if (finishing.has(record.id) || record.reportedAt !== null || isActiveSlicing(record.status)) return;
    finishing.add(record.id);
    try {
      let preview = false;
      if (
        !unwanted &&
        record.origin === 'app' &&
        record.appSlicingId &&
        record.status === 'done' &&
        record.previewPath
      ) {
        try {
          const file = await slicing.preview(record.id);
          if (!previews) throw new Error('no app access');
          await previews.putSlicingPreview(record.appSlicingId, file);
          preview = true;
        } catch (err) {
          log.warn('The preview of a slicing could not be uploaded to the app', { slicing: record.id, err });
        }
      }
      const { params, error } = record;
      const dropped = unwanted && record.status === 'done';
      const status = dropped ? 'cancelled' : (record.status as SlicingEndedData['status']);
      enqueue(
        {
          slicing_id: record.id,
          app_slicing_id: record.appSlicingId,
          origin: record.origin,
          request_id: record.requestId,
          file_id: record.fileId,
          filename: cut(record.filename, SLICING_ENDED_MAX.filename),
          status,
          error: error
            ? {
                code: error.code,
                message: both((m) => errorText(error, m)),
                detail: cut(error.detail, SLICING_ENDED_MAX.detail),
              }
            : null,
          warnings: record.warnings.slice(0, SLICING_ENDED_MAX.warnings).map((warning) => ({
            code: warning.code,
            message: both((m) => warningText(warning, m)),
            detail: cut(warning.detail, SLICING_ENDED_MAX.warningDetail),
          })),
          result: record.result && !dropped ? { ...figuresOf(record.result), preview } : null,
          profile: params.profile.id ? params.profile : null,
          filament: params.filament
            ? {
                preset: cut(params.filament.preset, SLICING_ENDED_MAX.preset),
                material: cut(params.filament.material, SLICING_ENDED_MAX.material),
                color_hex: params.filament.color_hex,
                spool_id: params.spoolId,
              }
            : null,
          plate: record.plate,
          filaments: filamentsOf(record)
            .slice(0, SLICING_ENDED_MAX.filaments)
            .map((filament) => ({
              colours: filament.colours,
              material: cut(filament.material, SLICING_ENDED_MAX.material),
              color_hex: filament.color_hex,
              spool_id: filament.spool_id,
              grams: dropped ? null : filament.grams,
              purged_grams: dropped ? null : filament.purged_grams,
            })),
          filament_changes: dropped ? null : (record.result?.filament_changes ?? null),
          nozzle: params.nozzle ?? null,
          plate_type: params.plateType,
          job_id: dropped ? null : record.jobId,
          // Also of one that was dropped: those jobs are gone all the same.
          replaced_job_ids: params.replacedJobIds ?? [],
        },
        record.endedAt ?? isoNow(now()),
      );
      slicing.markReported(record.id);
    } catch (err) {
      log.error('The end of a slicing could not be written for the app', { slicing: record.id, err });
    } finally {
      finishing.delete(record.id);
    }
  }

  async function pump(): Promise<void> {
    if (pumping || closed) return;
    pumping = true;
    let moved = false;
    try {
      while (!closed && line.length > 0 && !slicing.busy() && !slicing.adminFirst()) {
        const next = line.shift()!;
        const m = next.message;
        const entry: NonNullable<typeof beginning> = { ...next, stop: null };
        beginning = entry;
        moved = true;
        try {
          await slicing.begin({
            requestId: m.request_id,
            fileId: m.file_id,
            profileId: m.profile_id,
            plate: m.plate ?? null,
            filaments: m.filaments
              ? m.filaments.map(({ colour, filament }) => ({ colour, source: sourceOf(filament) }))
              : [{ colour: null, source: sourceOf(m.filament!) }],
            ...(m.rotate ? { rotate: m.rotate } : {}),
            orient: m.orient,
            copies: m.copies ?? 1,
            others: m.others ?? [],
            replacesJobId: m.replaces_job_id ?? null,
            origin: 'app',
            appSlicingId: m.slicing_id,
            requestedBy: m.user_id,
            byAdmin: m.by_admin,
          });
          beginning = null;
          if (entry.stop === 'cancel') cancel(m.slicing_id);
          if (entry.stop === 'discard') discard(m.slicing_id);
        } catch (error) {
          beginning = null;
          if (entry.stop === 'cancel') {
            endWaiting(m, 'cancelled');
            continue;
          }
          if (entry.stop === 'discard') {
            discard(m.slicing_id);
            continue;
          }
          const code = refusalCodeOf(error);
          // Another slicing began meanwhile (the admin's): this one waits for it, first in the line.
          if (code === 'busy') {
            line.unshift(next);
            break;
          }
          if (code === null) log.error('A slicing through the app could not begin', { err: error });
          endWaiting(m, 'failed', code === null || code === 'other' ? 'internal' : code);
        }
      }
    } finally {
      pumping = false;
      if (moved) sendLine();
    }
  }

  const stopRun = (record: SlicingRecord) =>
    slicing.cancel(record.id).catch((err: unknown) => {
      log.warn('A slicing through the app could not be cancelled', { slicing: record.id, err });
    });

  /** Cancels a slicing that waits, begins or runs; one that imports becomes its job. */
  function cancel(id: string): void {
    const index = line.findIndex((entry) => entry.message.slicing_id === id);
    if (index >= 0) {
      const [entry] = line.splice(index, 1);
      endWaiting(entry!.message, 'cancelled');
      sendLine();
      return;
    }
    const record = slicing.findByAppId(id);
    if (record) {
      if (isActiveSlicing(record.status) && record.status !== 'importing') void stopRun(record);
      return;
    }
    if (beginning?.message.slicing_id === id) beginning.stop ??= 'cancel';
  }

  const confirmDiscard = (id: string) => send({ type: 'slicing.discarded', slicing_id: id });

  /** Ends whatever there is of a slicing nobody wants any more, and confirms it once that is so. */
  function discard(id: string): void {
    const index = line.findIndex((entry) => entry.message.slicing_id === id);
    if (index >= 0) {
      line.splice(index, 1);
      confirmDiscard(id);
      sendLine();
      return;
    }
    const record = slicing.findByAppId(id);
    if (!record) {
      if (beginning?.message.slicing_id === id) beginning.stop = 'discard';
      else confirmDiscard(id);
      return;
    }
    if (isActiveSlicing(record.status)) {
      // Its end (below) deletes the job, should it have one by then.
      discarding.add(id);
      if (record.status === 'importing') slicing.dropImport(record.id);
      else void stopRun(record);
      return;
    }
    slicing.discardResult(id);
    confirmDiscard(id);
  }

  function onMessage(raw: Record<string, unknown>): void {
    if (typeof raw.type !== 'string' || !raw.type.startsWith('slicing.')) return;
    const parsed = SlicingAppMessageSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn('A slicing message of the app did not fit', { type: raw.type });
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'slicing.start': {
        const id = message.slicing_id;
        if (line.some((entry) => entry.message.slicing_id === id)) return sendLine();
        const known = slicing.findByAppId(id);
        if (known) return sendRecord(known);
        if (beginning?.message.slicing_id === id) return sendLine();
        if (line.length >= SLICING_LINE_MAX) return endWaiting(message, 'failed', 'queue_full');
        line.push({ message, since: isoNow(now()) });
        log.info('A slicing through the app waits', { app_slicing: id, request_id: message.request_id });
        sendLine();
        void pump();
        return;
      }
      case 'slicing.cancel':
        return cancel(message.slicing_id);
      case 'slicing.discard':
        return discard(message.slicing_id);
      case 'slicing.sync': {
        for (const id of message.open) {
          if (line.some((entry) => entry.message.slicing_id === id)) continue;
          const record = slicing.findByAppId(id);
          if (record) sendRecord(record);
          else if (beginning?.message.slicing_id !== id) sendUnknown(id);
        }
        sendLine();
        return;
      }
    }
  }

  const unsubscribe = slicing.subscribe((record) => {
    if (record.origin === 'app') sendRecord(record);
    if (!isActiveSlicing(record.status)) {
      const id = record.appSlicingId;
      const unwanted = id !== null && discarding.delete(id);
      if (unwanted) slicing.discardResult(id);
      void finish(record, unwanted);
      if (unwanted) confirmDiscard(id);
      // The slicer is free: the next of the line, once the run has let go of it.
      setTimeout(() => void pump(), 0).unref();
    }
  });

  return {
    start() {
      // What a restart cut off between the end of a slicing and the outbox.
      void slicing.recover().then(() => {
        for (const record of slicing.unreported()) void finish(record);
      });
      timers = [
        setInterval(() => sendCatalog(), CATALOG_EVERY_MS),
        setInterval(() => {
          // The nozzle is known a moment after the start of the bridge, and a plate type is set in between: nobody
          // waits for the next full look. While nothing can be sliced, the presets are read as often too.
          if (channel?.connected() && (!available || slicing.catalogKey() !== lastKey)) sendCatalog();
          void pump();
        }, TICK_MS),
      ];
      for (const timer of timers) timer.unref();
    },
    close() {
      closed = true;
      for (const timer of timers) clearInterval(timer);
      timers = [];
      unsubscribe();
    },
    line: () => line.map((entry) => entry.message.slicing_id),
  };
}
