// The bridge's control channel to the app (camera contract 1, section 2): the bridge opens it to the app's Durable
// Object with its app token in `Authorization`, keeps it with a ping every 30 s, and opens it again after a close
// with a growing delay (1 s doubling to 60 s, ±20 % jitter; 1 s again after a connection held for 60 s; 15 minutes
// after a `401`/`403` in the handshake, 10 minutes after a `404`). Messages are JSON objects with a `type`; the
// caller gets every parsed object and decides what it knows. No Hono. The token and the URL are never logged.

import WebSocket from 'ws';
import type { Logger } from '../../lib/log.ts';
import { VERSION } from '../../version.ts';
import { CHANNEL_PATH, CHANNEL_MESSAGE_MAX_BYTES } from '../../shared/camera-channel.ts';

export const CHANNEL_TIMING = {
  pingMs: 30_000,
  firstDelayMs: 1_000,
  maxDelayMs: 60_000,
  /** A connection held this long resets the delay. */
  stableMs: 60_000,
  refusedDelayMs: 15 * 60_000,
  missingDelayMs: 10 * 60_000,
  handshakeTimeoutMs: 10_000,
} as const;

/** The parts of a `ws` WebSocket the channel uses (tests inject a fake). */
export interface ChannelSocket {
  readonly readyState: number;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): this;
  on(event: 'close', listener: (code: number) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'pong', listener: () => void): this;
  on(event: 'unexpected-response', listener: (req: unknown, res: { statusCode?: number }) => void): this;
  send(data: string): void;
  ping(): void;
  terminate(): void;
  close(code?: number): void;
}

export type ChannelDeps = {
  appUrl: string;
  token: string;
  log: Logger;
  /** Every JSON object the app sends. */
  onMessage(message: Record<string, unknown>): void;
  onOpen(): void;
  onClose(): void;
  connect?: (url: string, headers: Record<string, string>) => ChannelSocket;
  random?: () => number;
  now?: () => number;
};

export type Channel = {
  start(): void;
  stop(): void;
  /** Sends when connected; `false` when not. */
  send(message: object): boolean;
  connected(): boolean;
};

const OPEN = 1;

function defaultConnect(url: string, headers: Record<string, string>): ChannelSocket {
  return new WebSocket(url, {
    headers,
    maxPayload: CHANNEL_MESSAGE_MAX_BYTES,
    handshakeTimeout: CHANNEL_TIMING.handshakeTimeoutMs,
    followRedirects: false,
    perMessageDeflate: false,
  }) as unknown as ChannelSocket;
}

/** The delay before attempt `failures` (from 1) of a row. */
export function channelDelay(failures: number, random: () => number = Math.random): number {
  const base = Math.min(
    CHANNEL_TIMING.firstDelayMs * 2 ** Math.min(Math.max(failures - 1, 0), 10),
    CHANNEL_TIMING.maxDelayMs,
  );
  return Math.round(base * (0.8 + 0.4 * random()));
}

export function createChannel(deps: ChannelDeps): Channel {
  const connect = deps.connect ?? defaultConnect;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;
  const url = new URL(CHANNEL_PATH, deps.appUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

  let socket: ChannelSocket | null = null;
  let stopped = true;
  let failures = 0;
  let timer: NodeJS.Timeout | null = null;
  let pingTimer: NodeJS.Timeout | null = null;
  /** The failure of the current row, logged once. */
  let failingWith: string | null = null;

  function schedule(ms: number): void {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(open, ms);
    timer.unref();
  }

  function open(): void {
    timer = null;
    if (stopped) return;
    const ws = connect(url.toString(), {
      Authorization: `Bearer ${deps.token}`,
      'User-Agent': `bruno-bridge/${VERSION}`,
    });
    socket = ws;
    let openedAt: number | null = null;
    let refusedWith: number | null = null;
    let awaitingPong = false;

    ws.on('unexpected-response', (_req, res) => {
      refusedWith = res.statusCode ?? 0;
      ws.terminate();
    });
    ws.on('open', () => {
      openedAt = now();
      if (failingWith) deps.log.info('The camera channel to the app is open again', { after: failingWith });
      failingWith = null;
      pingTimer = setInterval(() => {
        if (awaitingPong) {
          // No pong to the last ping: the connection is dead.
          ws.terminate();
          return;
        }
        awaitingPong = true;
        ws.ping();
      }, CHANNEL_TIMING.pingMs);
      pingTimer.unref();
      deps.onOpen();
    });
    ws.on('pong', () => {
      awaitingPong = false;
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        deps.onMessage(parsed as Record<string, unknown>);
    });
    ws.on('error', (error) => {
      // `close` follows; the code is enough for the log.
      const code = (error as NodeJS.ErrnoException).code ?? error.name;
      if (failingWith !== code) deps.log.warn('The camera channel to the app failed', { code });
      failingWith = code;
    });
    ws.on('close', (code) => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (socket === ws) socket = null;
      if (openedAt !== null) deps.onClose();
      if (stopped) return;
      if (openedAt !== null && now() - openedAt >= CHANNEL_TIMING.stableMs) failures = 0;
      failures += 1;
      let delay = channelDelay(failures, random);
      if (refusedWith === 401 || refusedWith === 403) {
        delay = CHANNEL_TIMING.refusedDelayMs;
        if (failingWith !== 'refused')
          deps.log.warn('The app refused the camera channel', { status: refusedWith });
        failingWith = 'refused';
      } else if (refusedWith === 404) {
        delay = CHANNEL_TIMING.missingDelayMs;
        if (failingWith !== 'missing')
          deps.log.info('The app has no camera channel; asking again in 10 minutes');
        failingWith = 'missing';
      } else if (openedAt !== null) {
        deps.log.info('The camera channel to the app closed', { code });
      }
      schedule(delay);
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      failures = 0;
      open();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const ws = socket;
      socket = null;
      if (ws) {
        try {
          ws.close(1001);
        } catch {
          ws.terminate();
        }
      }
    },
    send(message) {
      if (!socket || socket.readyState !== OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    connected: () => socket !== null && socket.readyState === OPEN,
  };
}
