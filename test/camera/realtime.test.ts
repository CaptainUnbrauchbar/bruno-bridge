// The camera for viewers outside the VPN, the bridge's side (camera contract 1): the printer status, the channel's
// WebSocket to the app with its reconnect, the publisher's child process with its restarts, and the service that
// joins them (the start and stop by the app, the stop 60 s after the channel was lost).

import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { silentLogger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { channelDelay, createChannel, type Channel } from '../../src/services/camera-realtime/channel.ts';
import {
  createPublisherControl,
  PUBLISHER_TIMING,
  type PublisherChild,
  type PublisherState,
} from '../../src/services/camera-realtime/publisher.ts';
import { createCameraService } from '../../src/services/camera-realtime/service.ts';
import { changedAtOnce, feedingColor, printerStatusOf } from '../../src/services/camera-realtime/status.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createCameraViewers, type CameraViewers } from '../../src/services/camera/viewers.ts';
import type { JobRecord } from '../../src/services/queue/store.ts';
import type { PublisherInbound, PublisherOutbound } from '../../src/publisher/protocol.ts';
import type { PrinterReading } from '../../src/shared/printer.ts';

const AT = Date.parse('2026-12-21T14:00:00Z');

function printing(overrides: Partial<PrinterReading> = {}): PrinterReading {
  const base = emptyReading(null);
  return {
    ...base,
    connection: {
      reachable: true,
      since: '2026-12-21T13:00:00Z',
      last_report_at: isoNow(new Date(AT - 5_000)),
    },
    state: 'printing',
    job: {
      name: 'bracket',
      plate: 1,
      progress_percent: 42,
      layer_current: 120,
      layer_total: 300,
      remaining_minutes: 95,
      started_at: null,
    },
    ...overrides,
  };
}

const job = { id: 41, requestId: 17 } as JobRecord;

describe('printerStatusOf', () => {
  it('reads the printer, the active job and the feeding colour', () => {
    const tray = { ...emptyReading(null).external_spool, in_use: true, color_hex: '#ff8800cc' };
    const reading = printing({ external_spool: tray as PrinterReading['external_spool'] });
    expect(printerStatusOf(reading, job, AT + 400)).toEqual({
      state: 'printing',
      percent: 42,
      layer: 120,
      total_layers: 300,
      remaining_minutes: 95,
      expected_end_at: '2026-12-21T15:35:00Z',
      job_id: 41,
      request_id: 17,
      filament_hex: '#FF8800',
      captured_at: '2026-12-21T14:00:00Z',
    });
    expect(feedingColor(printing())).toBeNull();
  });

  it('is offline without a fresh report, and has no figures while idle', () => {
    const stale = printing({
      connection: { reachable: true, since: null, last_report_at: isoNow(new Date(AT - 61_000)) },
    });
    expect(printerStatusOf(stale, null, AT)).toMatchObject({ state: 'offline', percent: null, job_id: null });
    expect(printerStatusOf(printing({ state: 'idle' }), null, AT)).toMatchObject({
      state: 'idle',
      percent: null,
    });
    expect(printerStatusOf(printing({ state: 'finished' }), null, AT)).toMatchObject({
      percent: 100,
      remaining_minutes: 0,
      expected_end_at: null,
    });
  });

  it('sends at once on a change of state, job, request or colour', () => {
    const a = printerStatusOf(printing(), job, AT);
    expect(changedAtOnce(null, a)).toBe(true);
    expect(changedAtOnce(a, { ...a, percent: 43, layer: 121 })).toBe(false);
    expect(changedAtOnce(a, { ...a, state: 'paused' })).toBe(true);
    expect(changedAtOnce(a, { ...a, request_id: null })).toBe(true);
  });
});

describe('the channel', () => {
  let server: Server;
  let wss: WebSocketServer;
  let url: string;
  let refuse: number | null;
  const sockets: ServerSocket[] = [];
  const headers: Record<string, string | string[] | undefined>[] = [];
  let channel: Channel | null = null;

  beforeEach(async () => {
    refuse = null;
    sockets.length = 0;
    headers.length = 0;
    server = createServer();
    wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      headers.push(req.headers);
      if (refuse !== null || req.url !== '/api/bridge/channel') {
        socket.end(`HTTP/1.1 ${refuse ?? 404} No\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => sockets.push(ws));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    channel?.stop();
    channel = null;
    for (const ws of sockets) ws.terminate();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };

  it('opens with the token, passes JSON objects both ways, and opens again after a close', async () => {
    const received: Record<string, unknown>[] = [];
    let opens = 0;
    let closes = 0;
    channel = createChannel({
      appUrl: url,
      token: 'pq_token',
      log: silentLogger,
      onMessage: (m) => received.push(m),
      onOpen: () => (opens += 1),
      onClose: () => (closes += 1),
      random: () => 0,
    });
    channel.start();
    await until(() => sockets.length === 1 && channel!.connected());
    expect(headers[0]!['authorization']).toBe('Bearer pq_token');
    const fromBridge: string[] = [];
    sockets[0]!.on('message', (d) => fromBridge.push(String(d)));
    expect(channel.send({ type: 'hello' })).toBe(true);
    sockets[0]!.send(JSON.stringify({ type: 'camera.start', feeds: ['720p'] }));
    sockets[0]!.send('not json');
    sockets[0]!.send(JSON.stringify([1, 2]));
    await until(() => received.length === 1 && fromBridge.length === 1);
    expect(received).toEqual([{ type: 'camera.start', feeds: ['720p'] }]);
    expect(JSON.parse(fromBridge[0]!)).toEqual({ type: 'hello' });

    sockets[0]!.close();
    await until(() => sockets.length === 2 && opens === 2);
    expect(closes).toBe(1);
  });

  it('waits long after a refused handshake', async () => {
    refuse = 403;
    channel = createChannel({
      appUrl: url,
      token: 'pq_token',
      log: silentLogger,
      onMessage: () => {},
      onOpen: () => {},
      onClose: () => {},
    });
    channel.start();
    await until(() => headers.length === 1);
    await new Promise((r) => setTimeout(r, 1500));
    expect(headers).toHaveLength(1);
    expect(channel.connected()).toBe(false);
  });

  it('grows its delay with jitter', () => {
    expect(channelDelay(1, () => 0.5)).toBe(1000);
    expect(channelDelay(2, () => 0.5)).toBe(2000);
    expect(channelDelay(20, () => 0.5)).toBe(60_000);
    expect(channelDelay(1, () => 0)).toBe(800);
    expect(channelDelay(1, () => 1)).toBe(1200);
  });
});

class FakeChild extends EventEmitter implements PublisherChild {
  sent: PublisherInbound[] = [];
  connected = true;
  killed: string[] = [];
  send(message: PublisherInbound): boolean {
    this.sent.push(message);
    if (message.type === 'stop') setTimeout(() => this.exit(0), 0);
    return true;
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed.push(signal);
    return true;
  }
  say(message: PublisherOutbound): void {
    this.emit('message', message);
  }
  exit(code: number): void {
    this.connected = false;
    this.emit('exit', code, null);
  }
}

const CONFIG = {
  appUrl: 'https://app.example',
  token: 'pq_token',
  rtspUrl: 'rtsp://127.0.0.1:8554',
  streams: { '1080p': 'printer', '720p': 'printer_720p' },
  ffmpeg: 'ffmpeg',
} as const;

describe('the publisher control', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const children: FakeChild[] = [];
    const states: PublisherState[] = [];
    const control = createPublisherControl({
      config: { ...CONFIG, streams: { ...CONFIG.streams } },
      log: silentLogger,
      onState: (s) => states.push(s),
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
    });
    return { control, children, states };
  }

  it('starts on the first feed, passes changes on, and stops with none', async () => {
    const { control, children, states } = setup();
    control.setFeeds(['1080p']);
    expect(children).toHaveLength(1);
    expect(children[0]!.sent.map((m) => m.type)).toEqual(['config', 'feeds']);
    children[0]!.say({ type: 'state', publishing: true, feeds: ['1080p'], error: null });
    expect(states.at(-1)).toEqual({ publishing: true, feeds: ['1080p'], error: null });
    control.setFeeds(['720p', '1080p']);
    expect(children[0]!.sent.at(-1)).toEqual({ type: 'feeds', feeds: ['1080p', '720p'] });
    control.setFeeds([]);
    expect(children[0]!.sent.at(-1)).toEqual({ type: 'stop' });
    expect(states.at(-1)).toEqual({ publishing: false, feeds: [], error: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(children).toHaveLength(1);
  });

  it('starts a new publisher after a pause when one ends, and waits long after a refusal', async () => {
    const { control, children, states } = setup();
    control.setFeeds(['1080p']);
    children[0]!.exit(1);
    expect(states.at(-1)?.error).toBe('crashed');
    await vi.advanceTimersByTimeAsync(PUBLISHER_TIMING.firstRetryMs - 1);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    children[1]!.exit(3);
    expect(states.at(-1)?.error).toBe('app_refused');
    await vi.advanceTimersByTimeAsync(PUBLISHER_TIMING.refusedRetryMs - 1);
    expect(children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(3);
    const closing = control.close();
    await vi.advanceTimersByTimeAsync(10);
    await closing;
  });
});

describe('the service', () => {
  beforeEach(() => vi.useFakeTimers({ now: AT }));
  afterEach(() => vi.useRealTimers());

  function setup(viewers: Pick<CameraViewers, 'fromApp' | 'appLost'> | null = null) {
    let handlers!: { onOpen(): void; onClose(): void; onMessage(m: Record<string, unknown>): void };
    let connected = false;
    const sent: Record<string, unknown>[] = [];
    const feeds: string[][] = [];
    let publisherState: PublisherState = { publishing: false, feeds: [], error: null };
    let onState!: (s: PublisherState) => void;
    let reading = printing();
    const service = createCameraService({
      log: silentLogger,
      reading: () => reading,
      activeJob: () => job,
      viewers,
      channel: (h) => {
        handlers = h;
        return {
          start: () => {},
          stop: () => {},
          send: (m) => {
            if (!connected) return false;
            sent.push(m as Record<string, unknown>);
            return true;
          },
          connected: () => connected,
        };
      },
      publisher: (cb) => {
        onState = cb;
        return {
          setFeeds: (f) => {
            feeds.push(f);
            publisherState = { ...publisherState, publishing: f.length > 0 };
          },
          state: () => publisherState,
          close: async () => {},
        };
      },
    });
    service.start();
    return {
      service,
      sent,
      feeds,
      open: () => {
        connected = true;
        handlers.onOpen();
      },
      close: () => {
        connected = false;
        handlers.onClose();
      },
      message: (m: Record<string, unknown>) => handlers.onMessage(m),
      publisherSays: (s: PublisherState) => onState(s),
      setReading: (r: PrinterReading) => {
        reading = r;
      },
    };
  }

  it('says hello, its publisher and the status on open, then the status every 30 s and on a change', async () => {
    const t = setup();
    t.open();
    expect(t.sent.map((m) => m.type)).toEqual(['hello', 'camera.state', 'printer.status']);
    expect(t.sent[0]).toMatchObject({ contract: 1, features: ['camera'] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent).toHaveLength(3);
    t.setReading(printing({ state: 'paused' }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.sent.at(-1)).toMatchObject({ type: 'printer.status', status: { state: 'paused' } });
    const count = t.sent.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.sent.length).toBe(count + 1);
    t.publisherSays({ publishing: true, feeds: ['1080p'], error: null });
    expect(t.sent.at(-1)).toEqual({ type: 'camera.state', publishing: true, feeds: ['1080p'], error: null });
    await t.service.close();
  });

  it('keeps who watches through the app, which never touches the publisher, until 60 s after losing the channel', async () => {
    const viewers = createCameraViewers({ log: silentLogger });
    const t = setup(viewers);
    t.open();
    t.message({ type: 'camera.start', feeds: ['720p'] });
    const guest = { id: 'user:7', name: 'Mara Beispiel', admin: false, since: '2026-12-21T13:59:00Z' };
    t.message({ type: 'camera.viewers', viewers: [guest] });
    expect(viewers.list()).toEqual([guest]);
    expect(t.feeds).toEqual([['720p']]);
    // Unreadable as a whole: the last list stays.
    t.message({ type: 'camera.viewers', viewers: 'none' });
    t.close();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(viewers.list()).toEqual([guest]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(viewers.list()).toEqual([]);

    // Without a list to keep (an entry that hands in none) the message does nothing.
    const without = setup();
    without.open();
    without.message({ type: 'camera.viewers', viewers: [guest] });
    expect(without.feeds).toEqual([]);
    await t.service.close();
    await without.service.close();
  });

  it('starts and stops the publisher as the app asks, ignores other types, and stops 60 s after losing the channel', async () => {
    const t = setup();
    t.open();
    t.message({ type: 'camera.start', feeds: ['720p'] });
    t.message({ type: 'slicing.request', id: 3 });
    t.message({ type: 'camera.start', feeds: ['4k'] });
    expect(t.feeds).toEqual([['720p']]);
    t.message({ type: 'camera.stop' });
    expect(t.feeds.at(-1)).toEqual([]);
    t.message({ type: 'camera.start', feeds: ['1080p'] });
    t.close();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(t.feeds.at(-1)).toEqual(['1080p']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.feeds.at(-1)).toEqual([]);
    await t.service.close();
  });
});
