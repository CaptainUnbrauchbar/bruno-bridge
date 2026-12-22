// The kiosk display and a run-out (role kiosk, display-idle-lib.mjs): a run-out the printer waits for wakes the
// display as a kind of its own, also when an ordinary pause woke it less than 10 minutes before. The last part runs the
// real helper as a process against a live feed.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  createIdleController,
  createWakeEventDetector,
  dispatchLiveMessage,
  parseWakeSwitches,
  WAKE_EVENT_SWITCHES,
  type WakeEventKind,
} from '../deploy/ansible/roles/kiosk/files/display-idle-lib.mjs';
import { RunoutSchema, type Runout } from '../src/shared/runout.ts';

const ROLE = join(import.meta.dirname, '..', 'deploy', 'ansible', 'roles', 'kiosk');
const T0 = Date.parse('2026-12-22T18:00:00Z');
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The bridge's message, checked against its schema: the helper reads what `GET /api/runout` answers. */
const runout = (id: string, ranOutAt: number, more: Partial<Runout> = {}) => ({
  type: 'runout',
  runout: RunoutSchema.parse({
    id,
    job_id: 7,
    request_id: null,
    slot: { ams_id: 0, tray_id: 1 },
    ran_out_at: iso(ranOutAt),
    percent: 62,
    layer: 142,
    waiting: true,
    slot_present: false,
    resume_blocked: true,
    filament: null,
    spool: null,
    left_g: null,
    question: false,
    empty: null,
    next: null,
    choose_spool: false,
    others: [],
    ...more,
  } satisfies Runout),
});
const NO_RUNOUT = { type: 'runout', runout: null };
const snapshot = (state: string) => ({
  type: 'snapshot',
  snapshot: { connection: { reachable: true }, state },
});

describe('kiosk wake events: a run-out the printer waits for', () => {
  it('wakes once per run-out, not for what changes about it', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    const at = T0 + MINUTE;
    expect(detector.liveMessage(runout('41-0', at))).toEqual(['print_runout']);
    expect(detector.liveMessage(runout('41-0', at, { empty: true }))).toEqual([]);
    expect(detector.liveMessage(runout('41-0', at, { slot_present: true, resume_blocked: false }))).toEqual(
      [],
    );
    // Gone on, and a view that comes back for the same one.
    expect(detector.liveMessage(runout('41-0', at, { waiting: false }))).toEqual([]);
    expect(detector.liveMessage(NO_RUNOUT)).toEqual([]);
    expect(detector.liveMessage(runout('41-0', at))).toEqual([]);
    // The next one of the same print.
    expect(detector.liveMessage(runout('41-1', at + 20 * MINUTE))).toEqual(['print_runout']);
  });

  it('not while the printer goes on by itself from another slot: nobody is needed', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    expect(detector.liveMessage(runout('41-0', T0 + MINUTE, { waiting: false }))).toEqual([]);
    // Known first while it still printed, then it paused: that is when it needs somebody.
    expect(detector.liveMessage(runout('41-1', T0 + 2 * MINUTE, { waiting: false }))).toEqual([]);
    expect(detector.liveMessage(runout('41-1', T0 + 2 * MINUTE))).toEqual(['print_runout']);
  });

  it('not for one that is there already when the helper connects or connects again', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    detector.connected(T0);
    expect(detector.liveMessage(runout('41-0', T0 - MINUTE))).toEqual([]);
    expect(detector.liveMessage(runout('41-0', T0 - MINUTE, { empty: false }))).toEqual([]);

    // One it woke for already, and one that came while the feed was gone.
    expect(detector.liveMessage(runout('41-1', T0 + 5 * MINUTE))).toEqual(['print_runout']);
    detector.connected(T0 + 8 * MINUTE);
    expect(detector.liveMessage(runout('41-1', T0 + 5 * MINUTE))).toEqual([]);
    detector.connected(T0 + 30 * MINUTE);
    expect(detector.liveMessage(runout('41-2', T0 + 29 * MINUTE))).toEqual([]);
    // The bridge sends nothing on connecting while there is none, so the first message can be a new one.
    detector.connected(T0 + 60 * MINUTE);
    expect(detector.liveMessage(runout('41-3', T0 + 61 * MINUTE))).toEqual(['print_runout']);
  });

  it('counts one of the second in which the feed opened as new: `ran_out_at` has no milliseconds', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    detector.connected(T0 + 10_400);
    expect(detector.liveMessage(runout('41-0', T0 + 10_900))).toEqual(['print_runout']);
  });

  it('ignores a message it cannot read', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    for (const value of [undefined, 'x', [], {}, { id: 3, waiting: true }, { id: '41-0', waiting: true }])
      expect(detector.liveMessage({ type: 'runout', runout: value })).toEqual([]);
  });

  it('has a switch of its own in the role, on by default', () => {
    expect(parseWakeSwitches({}).enabled).toContain('print_runout');
    const { enabled } = parseWakeSwitches({ KIOSK_WAKE_ON_PRINT_RUNOUT: 'false' });
    expect(enabled).not.toContain('print_runout');
    expect(enabled).toContain('print_paused');
    const off = createWakeEventDetector({ enabled, startedMs: T0 });
    expect(off.liveMessage(runout('41-0', T0 + MINUTE))).toEqual([]);

    // Every kind: a variable of the role, on, handed to the service.
    const defaults = readFileSync(join(ROLE, 'defaults', 'main.yml'), 'utf8').split(/\r?\n/);
    const service = readFileSync(join(ROLE, 'templates', 'bruno-kiosk-idle.service.j2'), 'utf8').split(
      /\r?\n/,
    );
    for (const name of Object.values(WAKE_EVENT_SWITCHES)) {
      expect(defaults).toContain(`${name.toLowerCase()}: true`);
      expect(service).toContain(`Environment=${name}={{ ${name.toLowerCase()} | bool | lower }}`);
    }
  });
});

describe('kiosk display at a run-out soon after an ordinary pause', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Controller and detector joined as the daemon joins them. */
  function display(enabled?: WakeEventKind[]) {
    const controller = createIdleController({
      dimSeconds: 30,
      offSeconds: 60,
      standbyMaxSeconds: 3600,
      initialPrinterReachable: true,
      applyState: async () => {},
    });
    const detector = createWakeEventDetector({ enabled });
    const woken: string[] = [];
    const receive = async (message: unknown) => {
      dispatchLiveMessage(message, detector, {
        wake: (kind) => {
          if (controller.wake(kind)) woken.push(kind);
        },
        reachable: (reachable) => controller.setPrinterReachable(reachable),
      });
      await controller.flush();
    };
    const wait = async (seconds: number) => {
      for (let left = seconds; left > 0; left -= 10) {
        await vi.advanceTimersByTimeAsync(Math.min(10, left) * 1000);
        await controller.flush();
      }
    };
    return { controller, receive, wait, woken };
  }

  it('wakes at the run-out, while a second ordinary pause within 10 minutes still wakes nothing', async () => {
    const { controller, receive, wait, woken } = display();
    await controller.start();
    await receive(snapshot('printing'));
    await wait(90);
    await receive(snapshot('paused'));
    expect(controller.state).toBe('active');
    await receive(snapshot('printing'));
    await wait(90);
    expect(controller.state).toBe('standby');

    await receive(snapshot('paused'));
    expect(controller.state).toBe('standby');
    await receive(snapshot('printing'));
    await wait(60);

    await receive(snapshot('paused'));
    expect(controller.state).toBe('standby');
    await receive(runout('41-0', Date.now()));
    expect(controller.state).toBe('active');
    expect(woken).toEqual(['print_paused', 'print_runout']);
    await controller.stop();
  });

  it('has 10 minutes of its own: a second run-out inside them wakes nothing, one after them does', async () => {
    const { controller, receive, wait, woken } = display();
    await controller.start();
    await receive(snapshot('printing'));
    await receive(runout('41-0', Date.now()));
    await wait(300);
    await receive(runout('41-1', Date.now()));
    expect(controller.state).toBe('standby');
    await wait(310);
    await receive(runout('41-2', Date.now()));
    expect(controller.state).toBe('active');
    expect(woken).toEqual(['print_runout', 'print_runout']);
    await controller.stop();
  });
});

describe('the display helper as a process', () => {
  let helper: ChildProcess | null = null;
  let server: http.Server | null = null;
  let feed: WebSocketServer | null = null;

  afterEach(async () => {
    helper?.kill();
    for (const client of feed?.clients ?? []) client.terminate();
    feed?.close();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    helper = server = feed = null;
  });

  /** The real display-idle.mjs with a dim time of 1 s, no standby, and what `onConnect` sends first. */
  async function start(onConnect: (send: (message: unknown) => void, nth: number) => void) {
    let socket: WebSocket | null = null;
    let connections = 0;
    const send = (message: unknown) => socket?.send(JSON.stringify(message));
    server = http.createServer((req, res) => {
      if (req.url === '/api/printer/live/ticket') return void res.end(JSON.stringify({ ticket: 'x' }));
      if (req.url === '/api/queue') return void res.end(JSON.stringify({ jobs: [] }));
      if (req.url === '/kiosk/holds') return void res.writeHead(200).write(': open\n\n');
      res.writeHead(404).end();
    });
    feed = new WebSocketServer({ server });
    feed.on('connection', (client) => {
      socket = client;
      connections += 1;
      onConnect(send, connections);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const lines: string[] = [];
    helper = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(join(import.meta.dirname, 'fixtures', 'kiosk-display-stub.mjs')).href,
        join(ROLE, 'files', 'display-idle.mjs'),
      ],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          KIOSK_PROXY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          KIOSK_IDLE_DIM_SECONDS: '1',
          KIOSK_IDLE_OFF_SECONDS: '0',
          KIOSK_STATE_FILE: ' ',
        },
      },
    );
    helper.stdout!.setEncoding('utf8').on('data', (text: string) => {
      // What the display did and why, without the brightness and the start's lines.
      for (const line of text.split('\n')) {
        const said = /^kiosk-idle: (display (?:active|dimmed)|wake on .*)/.exec(line)?.[1];
        if (said) lines.push(said);
      }
    });
    const until = async (count: number) => {
      await vi.waitFor(() => expect(lines.length).toBeGreaterThanOrEqual(count), { timeout: 8_000 });
      return lines.slice();
    };
    return { send, lines, until, drop: () => socket?.terminate() };
  }

  it('wakes at a run-out right after a pause and a resume', async () => {
    const { send, until } = await start((first) => first(snapshot('printing')));
    expect(await until(2)).toEqual(['display active', 'display dimmed']);
    send(snapshot('paused'));
    await until(5);
    send(snapshot('printing'));
    send(snapshot('paused'));
    send(runout('41-0', Date.now()));
    expect(await until(8)).toEqual([
      'display active',
      'display dimmed',
      'wake on print_paused (display was dimmed)',
      'display active',
      'display dimmed',
      'wake on print_runout (display was dimmed)',
      'display active',
      'display dimmed',
    ]);
  }, 20_000);

  it('stays dimmed for a run-out that is there when it connects and when it connects again', async () => {
    const before = runout('41-0', Date.now() - MINUTE);
    const during = { message: before };
    const { send, lines, until, drop } = await start((first, nth) => {
      first(snapshot('paused'));
      first(nth === 1 ? before : during.message);
      first({ type: 'camera_viewers', viewers: [] });
    });
    expect(await until(2)).toEqual(['display active', 'display dimmed']);
    // Another one while the feed is gone; the helper connects again after 2 s.
    during.message = runout('41-1', Date.now());
    drop();
    await vi.waitFor(() => expect(feed!.clients.size).toBe(1), { timeout: 8_000, interval: 50 });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(lines).toHaveLength(2);
    // The one after that wakes it.
    send(runout('41-2', Date.now()));
    expect((await until(4)).slice(2)).toEqual([
      'wake on print_runout (display was dimmed)',
      'display active',
    ]);
  }, 20_000);
});
