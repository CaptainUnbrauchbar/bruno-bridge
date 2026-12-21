// Slicing for users (docs/SLICING_CHANNEL.md of the main repository): the area `slicing` of the bridge's control
// channel, and the end of every slicing as the event `slicing_ended` (BRIDGE_APP_CHANNEL.md, section 4.6). No Hono.
//
// A person who may slice their own request asks through the app; the app's Durable Object sends `slicing.start`.
// Such a slicing waits in a short line here (in memory: after a restart the app starts again what never began,
// `slicing.sync`), and begins whenever no slicing runs – an admin's slicing in the slicing view never waits behind
// the line, only behind the one that runs. It is the admin's slicing with a spool or a material in place of a slot
// and the server's presets only (`SlicingService.begin`); its job waits on hold for an admin to release it.
//
// Every slicing that ends – through the app or the admin's – becomes a `slicing_ended` in the outbox (the app pushes
// it), after the preview of one through the app was uploaded. Its row notes when (`reported_at`), so that one a
// restart cut off between the end and the outbox is written at the next start.

import { randomUUID } from 'node:crypto';
import type { AppModels } from '../../adapters/app/client.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import { EVENTS_PATH } from '../../shared/channel.ts';
import { API_MESSAGES } from '../../shared/i18n/api/index.ts';
import { isActiveSlicing, type SlicingErrorCode } from '../../shared/slicing.ts';
import {
  SLICING_ENDED_EVENT,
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
import { errorText, warningText } from './serialize.ts';
import { refusalCodeOf, type SlicingService } from './service.ts';
import type { SlicingRecord, StoredError } from './store.ts';

/** How often the catalog is looked at for a change. */
export const CATALOG_EVERY_MS = 30_000;
/** At most so long of a detail goes into the event. */
const DETAIL_MAX = 2000;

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

const both = (text: (m: (typeof API_MESSAGES)['en']) => string): BothLanguages => ({
  en: text(API_MESSAGES.en),
  de: text(API_MESSAGES.de),
});

const cut = (text: string | null) => (text === null ? null : text.slice(0, DETAIL_MAX));

export function createAppSlicing(deps: AppSlicingDeps): AppSlicing {
  const { log, slicing, outbox, previews } = deps;
  const now = deps.now ?? (() => new Date());
  const line: Waiting[] = [];
  const finishing = new Set<string>();
  let lastCatalog: string | null = null;
  let catalogTimer: NodeJS.Timeout | null = null;
  let pumping = false;
  let closed = false;

  const channel: Channel | null = deps.channel
    ? deps.channel({
        onOpen() {
          lastCatalog = null;
          void sendCatalog();
        },
        onClose() {},
        onMessage: (message) => onMessage(message),
      })
    : null;

  function send(message: SlicingBridgeMessage): void {
    channel?.send(message);
  }

  async function sendCatalog(): Promise<void> {
    if (!channel?.connected()) return;
    try {
      const catalog: SlicingCatalogMessage = { type: 'slicing.catalog', ...(await slicing.catalog()) };
      const text = JSON.stringify(catalog);
      if (text === lastCatalog) return;
      if (channel.send(catalog)) lastCatalog = text;
    } catch (err) {
      log.warn('The slicing catalog for the app could not be read', { err });
    }
  }

  function sendLine(): void {
    line.forEach((entry, index) =>
      send({
        type: 'slicing.state',
        slicing_id: entry.message.slicing_id,
        status: 'waiting',
        position: index + 1,
        status_since: entry.since,
        fetched_bytes: null,
        total_bytes: null,
      }),
    );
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
        nozzle: null,
        plate_type: null,
        job_id: null,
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

  /** Uploads the preview of a slicing through the app (when it has one) and writes its end into the outbox. */
  async function finish(record: SlicingRecord): Promise<void> {
    if (finishing.has(record.id) || record.reportedAt !== null || isActiveSlicing(record.status)) return;
    finishing.add(record.id);
    try {
      let preview = false;
      if (record.origin === 'app' && record.appSlicingId && record.status === 'done' && record.previewPath) {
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
      const status = record.status as SlicingEndedData['status'];
      enqueue(
        {
          slicing_id: record.id,
          app_slicing_id: record.appSlicingId,
          origin: record.origin,
          request_id: record.requestId,
          file_id: record.fileId,
          filename: record.filename,
          status,
          error: error
            ? { code: error.code, message: both((m) => errorText(error, m)), detail: cut(error.detail) }
            : null,
          warnings: record.warnings.slice(0, 20).map((warning) => ({
            code: warning.code,
            message: both((m) => warningText(warning, m)),
            detail: cut(warning.detail),
          })),
          result: record.result ? { ...record.result, preview } : null,
          profile: params.profile.id ? params.profile : null,
          filament: params.filament
            ? {
                preset: params.filament.preset,
                material: params.filament.material,
                color_hex: params.filament.color_hex,
                spool_id: params.spoolId,
              }
            : null,
          nozzle: params.nozzle ?? null,
          plate_type: params.plateType,
          job_id: record.jobId,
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
    try {
      while (!closed && line.length > 0 && !slicing.busy()) {
        const next = line.shift()!;
        const m = next.message;
        try {
          await slicing.begin({
            requestId: m.request_id,
            fileId: m.file_id,
            profileId: m.profile_id,
            filament:
              m.filament.kind === 'spool'
                ? { kind: 'spool', spoolId: m.filament.spool_id }
                : { kind: 'material', material: m.filament.material, colorHex: m.filament.color_hex },
            ...(m.rotate ? { rotate: m.rotate } : {}),
            orient: m.orient,
            replacesJobId: m.replaces_job_id ?? null,
            origin: 'app',
            appSlicingId: m.slicing_id,
            requestedBy: m.user_id,
          });
        } catch (error) {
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
      sendLine();
    }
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
        if (line.length >= SLICING_LINE_MAX) return endWaiting(message, 'failed', 'queue_full');
        line.push({ message, since: isoNow(now()) });
        log.info('A slicing through the app waits', { app_slicing: id, request_id: message.request_id });
        sendLine();
        void pump();
        return;
      }
      case 'slicing.cancel': {
        const index = line.findIndex((entry) => entry.message.slicing_id === message.slicing_id);
        if (index >= 0) {
          const [entry] = line.splice(index, 1);
          endWaiting(entry!.message, 'cancelled');
          sendLine();
          return;
        }
        const record = slicing.findByAppId(message.slicing_id);
        if (record && isActiveSlicing(record.status) && record.status !== 'importing') {
          slicing.cancel(record.id).catch((err: unknown) => {
            log.warn('A slicing through the app could not be cancelled', { slicing: record.id, err });
          });
        }
        return;
      }
      case 'slicing.discard': {
        const index = line.findIndex((entry) => entry.message.slicing_id === message.slicing_id);
        if (index >= 0) {
          line.splice(index, 1);
          sendLine();
          return;
        }
        slicing.discardResult(message.slicing_id);
        return;
      }
      case 'slicing.sync': {
        for (const id of message.open) {
          if (line.some((entry) => entry.message.slicing_id === id)) continue;
          const record = slicing.findByAppId(id);
          if (record) sendRecord(record);
          else sendUnknown(id);
        }
        sendLine();
        return;
      }
    }
  }

  const unsubscribe = slicing.subscribe((record) => {
    if (record.origin === 'app') sendRecord(record);
    if (!isActiveSlicing(record.status)) {
      void finish(record);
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
      catalogTimer = setInterval(() => {
        void sendCatalog();
        void pump();
      }, CATALOG_EVERY_MS);
      catalogTimer.unref();
    },
    close() {
      closed = true;
      if (catalogTimer) clearInterval(catalogTimer);
      catalogTimer = null;
      unsubscribe();
    },
    line: () => line.map((entry) => entry.message.slicing_id),
  };
}
