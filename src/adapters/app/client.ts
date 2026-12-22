// The bridge's client of the app's API (to-do `bridge-app-access`). The bridge always starts the connection: HTTPS
// with an admin API token of the app as `Authorization: Bearer`. It reads and writes the app's inventory (filament
// items), delivers the entries of the outbox (AP-27: events and usage bookings, `deliver`) and fetches the model files
// of a print request for slicing (AP-60, `AppModels`: a list, and a file streamed to the disk under a size limit), on
// the same `request` with its timeouts and retries.
//
// The bridge never sends a PATCH of a whole item: the app would replace its `attributes` with what the bridge read
// before, and undo a weighing or a booking that came in between. A link changes only the spool fields, through the
// app's key-only route (`setSpoolFields`, app v1.8.1 and newer).
//
// Every attempt has a time limit. Network errors, timeouts and 5xx answers are tried again a few times with a
// growing pause – a request that changes nothing or the same thing twice (GET, the PATCH of spool fields) after
// any of them, a POST only when the connection was never made, since the app may have created the item before the
// answer was lost. **A request with an idempotency key** (`Idempotency-Key`, the outbox's deliveries) is the
// exception: the app ignores a repeat of its key, so it is tried again after any of them, like a GET. A 4xx answer is
// never tried again. The token, the URL and the app's headers are never logged and never part of an error message.

import { createWriteStream, rmSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';
import { z } from 'zod';
import {
  ProgressAnswerSchema,
  progressPath,
  type ProgressAnswer,
  type ProgressBody,
} from '../../shared/channel.ts';
import type { AppFailure } from '../../shared/spools.ts';
import type { Language } from '../../shared/i18n/core.ts';
import { isoNow } from '../../lib/time.ts';
import { VERSION } from '../../version.ts';

/** A value of the app's `attributes`. */
export type AttributeValue = string | number | boolean;

/** An inventory item of the app, as far as the bridge reads it; other fields are kept but not looked at. */
export const AppItemSchema = z.looseObject({
  id: z.number().int().positive(),
  item_type: z.string(),
  name: z.string(),
  quantity: z.number(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  updated_at: z.string(),
  /**
   * Filament: the OrcaSlicer filament preset of the item's category (derived, read-only in the app). Absent from an
   * app without it (v1.9.0 and older); a value that is no string counts as none rather than dropping the item.
   */
  slicer_preset: z.string().nullable().optional().catch(null),
  /** The inventory code people read (`F004`); a value that is no string counts as none, as above. */
  code: z.string().nullable().optional().catch(null),
});
export type AppItem = z.infer<typeof AppItemSchema>;

/** The body of `POST /api/admin/inventory/items` as the bridge sends it (the app's `ItemCreate`). */
export type AppItemCreate = {
  item_type: 'filament';
  category: string;
  name?: string;
  quantity?: number;
  attributes: Record<string, AttributeValue>;
};

/**
 * The body of `PATCH /api/admin/inventory/items/{id}/spool-fields` (app v1.8.1 and newer): only the keys sent
 * change, in one statement of the app, and no other attribute; `null` removes a key. An `nfc_uid` or
 * `bambu_tray_uuid` another item has is a 409 naming it (`details` path `attributes.<key>`), a part a 400, an
 * unknown item a 404 – as is the route itself on an older app.
 *
 * `if_current` is an optional precondition (app v1.18.0 and later): the values the bridge read of these fields, `null`
 * = the item has none. The app writes only if every field named still has its value; otherwise it answers 409 with
 * the code `precondition_failed` and the stored values in `error.current`, and writes nothing. An app that does
 * not know it ignores the field, so the write is then unconditional as before.
 */
export type AppSpoolFields = {
  nfc_uid?: string | null;
  bambu_tray_uuid?: string | null;
  tray_info_idx?: string | null;
  if_current?: {
    nfc_uid?: string | null;
    bambu_tray_uuid?: string | null;
    tray_info_idx?: string | null;
  };
};

/** The code of the app's 409 for a precondition that no longer holds (`AppSpoolFields.if_current`). */
export const PRECONDITION_FAILED = 'precondition_failed';

/** The app's error body. */
const AppErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});
export type AppErrorBody = z.infer<typeof AppErrorBodySchema>['error'];

/** A request to the app that failed. `message` is English and names neither the URL nor the token. */
export class AppRequestError extends Error {
  readonly failure: AppFailure;
  /** HTTP status of the app's answer; `null` without one. */
  readonly status: number | null;
  /** The app's own error, if it sent one in its format. */
  readonly appError: AppErrorBody | null;
  /** The connection was never made, so the app cannot have seen the request. */
  readonly notSent: boolean;

  constructor(
    failure: AppFailure,
    status: number | null = null,
    appError: AppErrorBody | null = null,
    notSent = false,
  ) {
    super(`Request to the app failed: ${failure}${status === null ? '' : ` (HTTP ${status})`}`);
    this.name = 'AppRequestError';
    this.failure = failure;
    this.status = status;
    this.appError = appError;
    this.notSent = notSent;
  }
}

export type CallOptions = {
  /** Sent as `Accept-Language`, so that the app's error messages come in the language of the person. */
  language?: Language;
  /** Ends the request (and its retries) early, with the failure `aborted`. */
  signal?: AbortSignal;
  /** The time limit of one attempt for this call, instead of the client's (`timeoutMs`). */
  timeoutMs?: number;
  /** Further attempts for this call, instead of the client's (`retries`); 0: one attempt only. */
  retries?: number;
};

export type FilamentList = {
  items: AppItem[];
  /** Items of the list that are not in the form the bridge reads; left out. */
  skipped: number;
};

/** What the bridge needs of the app's inventory. Implemented over HTTP and, for mock hardware, in memory. */
export interface AppInventory {
  listFilaments(options?: CallOptions): Promise<FilamentList>;
  getItem(id: number, options?: CallOptions): Promise<AppItem>;
  createItem(body: AppItemCreate, options?: CallOptions): Promise<AppItem>;
  /** Sets or removes only the spool fields sent (`PATCH …/items/{id}/spool-fields`); answers the whole item. */
  setSpoolFields(id: number, fields: AppSpoolFields, options?: CallOptions): Promise<AppItem>;
}

/** The header that carries an outbox entry's id; the app takes a request with a key it has seen as done. */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
/**
 * The header that carries the bridge's clock on every call to the channel (`/api/bridge/*`), set anew for each
 * attempt and never stored with an outbox entry: the app corrects the `occurred_at` of an event by the difference to
 * its own clock before it compares it with a person's last change (contract 1, section 2).
 */
export const BRIDGE_TIME_HEADER = 'X-Bridge-Time';
/** The paths of the channel; every call to them carries `X-Bridge-Time`. */
const CHANNEL_PREFIX = '/api/bridge/';

/**
 * The contract of the bridge → app channel this bridge speaks (`docs/BRIDGE_APP_CHANNEL.md` of the main repository).
 * The outbox delivers only to an app whose `hello` lists it.
 */
export const APP_CHANNEL_CONTRACT = 1;
export const APP_HELLO_PATH = '/api/bridge/hello';

/** The app's answer to `GET /api/bridge/hello`, as far as the bridge reads it; other fields are kept. */
export const AppHelloSchema = z.looseObject({
  contract: z.number().int(),
  contracts: z.array(z.number().int()),
  app_version: z.string().optional(),
  now: z.string().optional(),
  token: z.string().optional(),
  /** Read by `resolveChannelLimits`, which takes each limit on its own: a bad one must not fail the whole hello. */
  limits: z.unknown().optional(),
  event_types: z.array(z.string()).optional(),
});
export type AppHello = z.infer<typeof AppHelloSchema>;

/** One entry of the outbox on its way to the app. */
export type AppDeliveryRequest = {
  method: 'POST' | 'PUT';
  /** A path of the app's API, such as `/api/bridge/events`. */
  path: string;
  body: unknown;
  /** The entry's id, a UUID: the app ignores a request whose key it has seen. */
  idempotencyKey: string;
};

/**
 * Delivers outbox entries to the app (AP-27). Resolves when the app took the entry (any 2xx); rejects with an
 * `AppRequestError` otherwise. Implemented over HTTP and, for mock hardware and tests, in memory.
 */
export interface AppDelivery {
  /**
   * Asks the app which contracts of the channel it speaks (`GET /api/bridge/hello`). Rejects with an
   * `AppRequestError` – `not_found` for an app from before the contract, `invalid_response` for a body that is not
   * the contract's shape.
   */
  hello(options?: CallOptions): Promise<AppHello>;
  /**
   * Delivers an outbox entry. Resolves with the app's answer, `null` for a 2xx whose body cannot be read: the app
   * took the entry either way.
   */
  deliver(request: AppDeliveryRequest, options?: CallOptions): Promise<unknown>;
  /**
   * Puts the latest progress snapshot of a request (`PUT /api/bridge/requests/{request_id}/progress`). Never through
   * the outbox and never sent again once the app may have seen it (only a connection that was never made is tried
   * again): a snapshot that failed is dropped, the next one goes at its time. Rejects with an `AppRequestError` –
   * `not_found` when the app has no such request, or it is no 3D request.
   */
  putProgress(requestId: number, body: ProgressBody, options?: CallOptions): Promise<ProgressAnswer>;
}

/**
 * A file of a print request as the app lists it for the bridge (`GET /api/bridge/requests/{request_id}/files`);
 * other fields are kept but not looked at.
 */
export const AppRequestFileSchema = z.looseObject({
  id: z.number().int().positive(),
  /** The name the person gave the file, with its extension; the bridge decides by it what the file is. */
  filename: z.string().min(1),
  /** Its size in bytes. */
  size: z.number().int().min(0),
});
export type AppRequestFile = z.infer<typeof AppRequestFileSchema>;

export const requestFilesPath = (requestId: number) => `/api/bridge/requests/${requestId}/files`;
export const requestFilePath = (requestId: number, fileId: number) =>
  `${requestFilesPath(requestId)}/${fileId}`;

/** A file is larger than the caller takes: said by its `Content-Length`, or found while it arrived. */
export class AppDownloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`The file of the app is larger than ${maxBytes} bytes`);
    this.name = 'AppDownloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export type DownloadOptions = {
  /** More than this is refused with an `AppDownloadTooLargeError`, and nothing is left on the disk. */
  maxBytes: number;
  /** Ends the download early, with the failure `aborted`. */
  signal?: AbortSignal;
  /** The time limit of one attempt, the whole file included. Default 120 s. */
  timeoutMs?: number;
  /** Told as the file arrives: the bytes so far and, when the app said it, the size of the file. */
  onProgress?: (bytes: number, total: number | null) => void;
};

/**
 * The model files of the app's print requests, for slicing (AP-60): the app owns them, the bridge fetches a copy.
 * Implemented over HTTP and, for mock hardware and tests, in memory.
 */
export interface AppModels {
  /**
   * The model files of a request. Rejects with an `AppRequestError` – `not_found` when the app has no such request,
   * or is from before these endpoints.
   */
  listRequestFiles(requestId: number, options?: CallOptions): Promise<AppRequestFile[]>;
  /**
   * Writes a file of a request to `destination`, replacing what is there. Rejects with an `AppRequestError`, or an
   * `AppDownloadTooLargeError` for a file over `maxBytes`; either way nothing is left at `destination`.
   */
  downloadRequestFile(
    requestId: number,
    fileId: number,
    destination: string,
    options: DownloadOptions,
  ): Promise<{ bytes: number }>;
  /**
   * Uploads the layer preview of a slicing a person started through the app (`PUT /api/bridge/slicings/{id}/preview`,
   * section 13 of the contract): the BLP file, gzipped. Rejects with an `AppRequestError` – `not_found` when the app
   * has no such slicing.
   */
  putSlicingPreview(appSlicingId: string, gzipped: Buffer, options?: CallOptions): Promise<void>;
}

export const slicingPreviewPath = (appSlicingId: string) =>
  `/api/bridge/slicings/${encodeURIComponent(appSlicingId)}/preview`;

export type AppClientOptions = {
  /** Origin of the app. */
  url: string;
  /** An admin API token of the app. Secret. */
  token: string;
  /** Time limit of one attempt, including reading the answer. Default 10 s. */
  timeoutMs?: number;
  /** Further attempts after a failure that may pass on a retry. Default 2. */
  retries?: number;
  /** Pause before the first retry; doubled for each further one. Default 500 ms. */
  backoffMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The bridge's clock, for `X-Bridge-Time`. */
  now?: () => Date;
};

/** At most this much of an answer is read; the list of a workshop's spools is a few hundred kilobytes. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** At most this much of the app's answer to a refused download is read: its error body is a few hundred bytes. */
const MAX_ERROR_BYTES = 64 * 1024;
/** The time limit of one attempt to fetch a model file: 50 MB at a slow home line. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
const INVENTORY = '/api/admin/inventory';
/** Items per page of the list (the app takes 1 to 500). */
const PAGE_SIZE = 100;
/** A stop for an app that keeps answering full pages: 100 000 spools are more than any workshop has. */
const MAX_PAGES = 1000;

/** Error codes of a connection that was never made: a POST is safe to send again after them. */
const NOT_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function errorCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function failureOfStatus(status: number): AppFailure {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status >= 500) return 'server_error';
  return 'rejected';
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppRequestError('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppRequestError('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type RequestSpec = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: string;
  body?: unknown;
  /** A body that is no JSON, sent as it is (`application/octet-stream`); `body` is then left out. */
  raw?: Uint8Array;
  /** Whether sending the request twice does no harm (GET, the PATCH of spool fields). */
  idempotent: boolean;
  /**
   * Sent as `Idempotency-Key`. The app ignores a repeat of the key, so the request is tried again like an
   * idempotent one (after a time-out and a 5xx too) – also a POST.
   */
  idempotencyKey?: string;
};

export type AppClient = AppInventory &
  AppDelivery &
  AppModels & {
    /** One request with time limit, retries and error mapping; answers the parsed JSON body. For later callers. */
    request(spec: RequestSpec, options?: CallOptions): Promise<unknown>;
  };

export function createAppClient(options: AppClientOptions): AppClient {
  const {
    url,
    token,
    timeoutMs = 10_000,
    retries = 2,
    backoffMs = 500,
    fetch: fetchImpl = fetch,
    sleep = defaultSleep,
    now = () => new Date(),
  } = options;
  const origin = new URL(url).origin;

  async function attempt(spec: RequestSpec, callOptions: CallOptions): Promise<unknown> {
    const timeout = AbortSignal.timeout(callOptions.timeoutMs ?? timeoutMs);
    const signal = callOptions.signal ? AbortSignal.any([timeout, callOptions.signal]) : timeout;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': `bruno-bridge/${VERSION}`,
    };
    if (callOptions.language) headers['Accept-Language'] = callOptions.language;
    if (spec.body !== undefined) headers['Content-Type'] = 'application/json';
    if (spec.raw !== undefined) headers['Content-Type'] = 'application/octet-stream';
    if (spec.idempotencyKey !== undefined) headers[IDEMPOTENCY_KEY_HEADER] = spec.idempotencyKey;
    if (spec.path.startsWith(CHANNEL_PREFIX)) headers[BRIDGE_TIME_HEADER] = isoNow(now());

    let text: string;
    let status: number;
    try {
      const res = await fetchImpl(`${origin}${spec.path}`, {
        method: spec.method,
        headers,
        body: spec.raw ?? (spec.body === undefined ? undefined : JSON.stringify(spec.body)),
        signal,
        redirect: 'error',
      });
      status = res.status;
      const length = Number(res.headers.get('content-length') ?? '0');
      if (length > MAX_ANSWER_BYTES) {
        await res.body?.cancel();
        throw new AppRequestError('invalid_response', status);
      }
      text = await res.text();
    } catch (error) {
      if (error instanceof AppRequestError) throw error;
      if (callOptions.signal?.aborted) throw new AppRequestError('aborted');
      if (timeout.aborted) throw new AppRequestError('timeout');
      const code = errorCode(error);
      throw new AppRequestError('network', null, null, code !== undefined && NOT_CONNECTED_CODES.has(code));
    }
    if (text.length > MAX_ANSWER_BYTES) throw new AppRequestError('invalid_response', status);

    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    }
    if (status >= 200 && status < 300) {
      if (body === undefined) throw new AppRequestError('invalid_response', status);
      return body;
    }
    const parsed = AppErrorBodySchema.safeParse(body);
    throw new AppRequestError(failureOfStatus(status), status, parsed.success ? parsed.data.error : null);
  }

  function mayRetry(error: unknown, spec: RequestSpec): boolean {
    if (!(error instanceof AppRequestError)) return false;
    // A key the app has seen makes the repeat harmless: this is the one loosening of the POST rule, and only here.
    if (spec.idempotent || spec.idempotencyKey !== undefined) {
      return error.failure === 'network' || error.failure === 'timeout' || error.failure === 'server_error';
    }
    return error.failure === 'network' && error.notSent;
  }

  async function request(spec: RequestSpec, callOptions: CallOptions = {}): Promise<unknown> {
    for (let attemptNo = 0; ; attemptNo += 1) {
      try {
        return await attempt(spec, callOptions);
      } catch (error) {
        if (attemptNo >= (callOptions.retries ?? retries) || !mayRetry(error, spec)) throw error;
        await sleep(backoffMs * 2 ** attemptNo, callOptions.signal);
      }
    }
  }

  function item(body: unknown): AppItem {
    const parsed = AppItemSchema.safeParse(body);
    if (!parsed.success) throw new AppRequestError('invalid_response');
    return parsed.data;
  }

  /** One attempt to write a file of the app to the disk, held to `maxBytes` while it arrives. */
  async function downloadOnce(path: string, destination: string, o: DownloadOptions): Promise<number> {
    const timeout = AbortSignal.timeout(o.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
    const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
    const failed = (error: unknown): Error => {
      if (error instanceof AppRequestError || error instanceof AppDownloadTooLargeError) return error;
      if (o.signal?.aborted) return new AppRequestError('aborted');
      if (timeout.aborted) return new AppRequestError('timeout');
      const code = errorCode(error);
      return new AppRequestError('network', null, null, code !== undefined && NOT_CONNECTED_CODES.has(code));
    };

    let res: Response;
    try {
      res = await fetchImpl(`${origin}${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: '*/*',
          'User-Agent': `bruno-bridge/${VERSION}`,
          [BRIDGE_TIME_HEADER]: isoNow(now()),
        },
        signal,
        redirect: 'error',
      });
    } catch (error) {
      throw failed(error);
    }
    if (res.status < 200 || res.status >= 300) {
      // The app's error body is small; anything else is not read.
      let body: unknown;
      try {
        const length = Number(res.headers.get('content-length') ?? '0');
        body = length <= MAX_ERROR_BYTES ? JSON.parse(await res.text()) : undefined;
      } catch {
        body = undefined;
      }
      if (!res.bodyUsed) await res.body?.cancel().catch(() => undefined);
      const parsed = AppErrorBodySchema.safeParse(body);
      throw new AppRequestError(
        failureOfStatus(res.status),
        res.status,
        parsed.success ? parsed.data.error : null,
      );
    }
    const announced = res.headers.get('content-length');
    const total = announced !== null && /^\d+$/.test(announced) ? Number(announced) : null;
    if (!res.body || (total !== null && total > o.maxBytes)) {
      await res.body?.cancel().catch(() => undefined);
      if (res.body) throw new AppDownloadTooLargeError(o.maxBytes);
      throw new AppRequestError('invalid_response', res.status);
    }

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > o.maxBytes) return callback(new AppDownloadTooLargeError(o.maxBytes));
        o.onProgress?.(bytes, total);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(res.body as unknown as NodeWebStream<Uint8Array>),
        limiter,
        createWriteStream(destination, { mode: 0o640 }),
        { signal },
      );
    } catch (error) {
      rmSync(destination, { force: true });
      throw failed(error);
    }
    return bytes;
  }

  return {
    request,

    async listRequestFiles(requestId, callOptions) {
      const body = await request(
        { method: 'GET', path: requestFilesPath(requestId), idempotent: true },
        callOptions,
      );
      const list = z.object({ files: z.array(z.unknown()) }).safeParse(body);
      if (!list.success) throw new AppRequestError('invalid_response', 200);
      // A file the bridge cannot read is none it could fetch: left out, like an item of the inventory.
      return list.data.files.flatMap((entry) => {
        const parsed = AppRequestFileSchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      });
    },

    async downloadRequestFile(requestId, fileId, destination, downloadOptions) {
      const spec: RequestSpec = { method: 'GET', path: requestFilePath(requestId, fileId), idempotent: true };
      for (let attemptNo = 0; ; attemptNo += 1) {
        try {
          return { bytes: await downloadOnce(spec.path, destination, downloadOptions) };
        } catch (error) {
          if (attemptNo >= retries || !mayRetry(error, spec)) throw error;
          await sleep(backoffMs * 2 ** attemptNo, downloadOptions.signal);
        }
      }
    },

    async putSlicingPreview(appSlicingId, gzipped, callOptions) {
      // A repeat replaces the same file: as harmless as a GET.
      await request(
        { method: 'PUT', path: slicingPreviewPath(appSlicingId), raw: gzipped, idempotent: true },
        { timeoutMs: 60_000, ...callOptions },
      );
    },

    async hello(callOptions) {
      const body = await request({ method: 'GET', path: APP_HELLO_PATH, idempotent: true }, callOptions);
      const parsed = AppHelloSchema.safeParse(body);
      if (!parsed.success) throw new AppRequestError('invalid_response', 200);
      return parsed.data;
    },

    async deliver({ method, path, body, idempotencyKey }, callOptions) {
      try {
        return await request({ method, path, body, idempotent: false, idempotencyKey }, callOptions);
      } catch (error) {
        // A 2xx whose body cannot be read: the app took the entry; there is no answer to read.
        if (
          error instanceof AppRequestError &&
          error.status !== null &&
          error.status >= 200 &&
          error.status < 300
        )
          return null;
        throw error;
      }
    },

    async putProgress(requestId, body, callOptions) {
      try {
        const answer = await request(
          { method: 'PUT', path: progressPath(requestId), body, idempotent: false },
          callOptions,
        );
        const parsed = ProgressAnswerSchema.safeParse(answer);
        return parsed.success ? parsed.data : { stored: true };
      } catch (error) {
        // A 2xx whose body cannot be read: the app took the snapshot.
        if (
          error instanceof AppRequestError &&
          error.status !== null &&
          error.status >= 200 &&
          error.status < 300
        )
          return { stored: true };
        throw error;
      }
    },

    async listFilaments(callOptions) {
      const items: AppItem[] = [];
      const seen = new Set<number>();
      let skipped = 0;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const body = await request(
          {
            method: 'GET',
            path: `${INVENTORY}/items?type=filament&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
            idempotent: true,
          },
          callOptions,
        );
        const list = z.object({ items: z.array(z.unknown()) }).safeParse(body);
        if (!list.success) throw new AppRequestError('invalid_response');
        let fresh = 0;
        for (const entry of list.data.items) {
          const id = (entry as { id?: unknown } | null)?.id;
          if (typeof id === 'number' && seen.has(id)) continue;
          if (typeof id === 'number') seen.add(id);
          fresh += 1;
          const parsed = AppItemSchema.safeParse(entry);
          if (parsed.success && parsed.data.item_type === 'filament') items.push(parsed.data);
          else skipped += 1;
        }
        // A short page is the last. An app without paging ignores `limit` and `offset` and answers everything at
        // once: more than a page, or the same items again.
        if (list.data.items.length !== PAGE_SIZE || fresh === 0) break;
      }
      return { items, skipped };
    },

    async getItem(id, callOptions) {
      return item(
        await request({ method: 'GET', path: `${INVENTORY}/items/${id}`, idempotent: true }, callOptions),
      );
    },

    async createItem(body, callOptions) {
      return item(
        await request({ method: 'POST', path: `${INVENTORY}/items`, body, idempotent: false }, callOptions),
      );
    },

    async setSpoolFields(id, fields, callOptions) {
      return item(
        await request(
          { method: 'PATCH', path: `${INVENTORY}/items/${id}/spool-fields`, body: fields, idempotent: true },
          callOptions,
        ),
      );
    },
  };
}
