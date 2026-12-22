// The kiosk display and the people who watch the printer's camera (role kiosk, display-idle-lib.mjs): somebody who
// starts watching wakes it, and while somebody who is no admin watches it only dims – no standby image, no `off`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIdleController,
  createWakeEventDetector,
  dispatchLiveMessage,
  guestWatching,
  parseWakeSwitches,
  type WakeEventKind,
} from '../deploy/ansible/roles/kiosk/files/display-idle-lib.mjs';

const T0 = Date.parse('2026-12-22T18:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

type Viewer = { id: string; name: string | null; admin: boolean; since: string };
const guest = (since: number, id = 'user:7'): Viewer => ({
  id,
  name: 'Mara Beispiel',
  admin: false,
  since: iso(since),
});
const admin = (since: number, id = 'user:1'): Viewer => ({
  id,
  name: 'Jonas Muster',
  admin: true,
  since: iso(since),
});
const list = (...viewers: Viewer[]) => ({ type: 'camera_viewers', viewers });
const snapshot = (reachable: boolean) => ({
  type: 'snapshot',
  snapshot: { connection: { reachable }, state: reachable ? 'printing' : 'unknown' },
});

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Controller and detector joined as the daemon joins them. */
function display(options: { reachable?: boolean; enabled?: WakeEventKind[]; startedMs?: number } = {}) {
  const applied: Array<{ target: string; prev: string | null }> = [];
  const told: string[] = [];
  const fail = { next: false };
  const controller = createIdleController({
    dimSeconds: 30,
    offSeconds: 60,
    standbyMaxSeconds: 3600,
    initialPrinterReachable: options.reachable ?? true,
    applyState: async (target: string, prev: string | null) => {
      if (fail.next) {
        fail.next = false;
        throw new Error('ddc timeout');
      }
      applied.push({ target, prev });
    },
    onStateChange: (state: string) => told.push(state),
  });
  const detector = createWakeEventDetector({ enabled: options.enabled, startedMs: options.startedMs });
  const receive = async (message: unknown) => {
    dispatchLiveMessage(message, detector, {
      wake: (kind) => controller.wake(kind),
      reachable: (reachable) => controller.setPrinterReachable(reachable),
      guest: (watching) => controller.setGuestWatching(watching),
    });
    await controller.flush();
  };
  const wait = async (seconds: number) => {
    // In steps, so that every hardware transition ends before the next timer counts.
    for (let left = seconds; left > 0; left -= 10) {
      await vi.advanceTimersByTimeAsync(Math.min(10, left) * 1000);
      await controller.flush();
    }
  };
  return { controller, detector, applied, told, fail, receive, wait };
}

describe('kiosk display while somebody who is no admin watches the camera', () => {
  it('dims as usual and stays dimmed: no standby image, no off, also past the standby limit', async () => {
    const { controller, applied, receive, wait } = display();
    await controller.start();
    await receive(list());
    await receive(list(guest(T0)));

    await wait(30);
    expect(controller.state).toBe('dimmed');
    await wait(3 * 3600);
    expect(controller.state).toBe('dimmed');
    expect(applied.map(({ target }) => target)).toEqual(['active', 'dimmed']);
    await controller.stop();
  });

  it('stays dimmed while the printer is unreachable as well, and when it comes and goes', async () => {
    const { controller, receive, wait } = display({ reachable: false });
    await controller.start();
    await receive(list());
    await receive(list(guest(T0)));
    await wait(600);
    expect(controller.state).toBe('dimmed');
    await receive(snapshot(true));
    await wait(600);
    await receive(snapshot(false));
    await wait(600);
    expect(controller.state).toBe('dimmed');
    await controller.stop();
  });

  it('runs the usual timers on from the moment the last one who is no admin has left', async () => {
    const { controller, receive, wait } = display();
    await controller.start();
    await receive(list());
    await receive(list(guest(T0), guest(T0, 'user:8'), admin(T0)));
    await wait(1000);
    await receive(list(guest(T0), admin(T0)));
    await wait(1000);
    expect(controller.state).toBe('dimmed');

    // Only the admin is left: 60 s from now, not at once.
    await receive(list(admin(T0)));
    await wait(50);
    expect(controller.state).toBe('dimmed');
    await wait(10);
    expect(controller.state).toBe('standby');
    await wait(3600);
    expect(controller.state).toBe('off');
    await controller.stop();
  });

  it('goes off, not to standby, after they left a printer that is unreachable', async () => {
    const { controller, receive, wait } = display({ reachable: false });
    await controller.start();
    await receive(list());
    await receive(list(guest(T0)));
    await wait(200);
    await receive(list());
    await wait(60);
    expect(controller.state).toBe('off');
    await controller.stop();
  });

  it('wakes when the filament runs out and the print pauses, then dims again and still does not go off', async () => {
    const printing = (state: string) => ({
      type: 'snapshot',
      snapshot: { connection: { reachable: true }, state },
    });
    const { controller, applied, receive, wait } = display();
    await controller.start();
    await receive(printing('printing'));
    await receive(list());
    await receive(list(guest(T0)));
    // Hours into the print, past the time at which the display would be off without the guest.
    await wait(2 * 3600);
    expect(controller.state).toBe('dimmed');

    await receive(printing('paused'));
    expect(controller.state).toBe('active');
    expect(applied.at(-1)).toEqual({ target: 'active', prev: 'dimmed' });
    // The usual time to read the question, from the pause on; then dimmed, for as long as the pause and the guest last.
    await wait(20);
    expect(controller.state).toBe('active');
    await wait(10);
    expect(controller.state).toBe('dimmed');
    await receive(printing('paused'));
    await wait(2 * 3600);
    expect(controller.state).toBe('dimmed');
    await controller.stop();
  });

  it('leaves everything as it is while only admins watch', async () => {
    const { controller, receive, wait } = display();
    await controller.start();
    await receive(list());
    await receive(list(admin(T0)));
    await wait(90);
    expect(controller.state).toBe('standby');
    await wait(3600);
    expect(controller.state).toBe('off');
    await controller.stop();
  });

  it('switches a dark display to dimmed when it learns of one without a wake, and tells the page once it is on', async () => {
    for (const reachable of [true, false]) {
      const { controller, applied, told, receive, wait } = display({ reachable, enabled: [] });
      await controller.start();
      await wait(90);
      const dark = reachable ? 'standby' : 'off';
      expect(controller.state).toBe(dark);
      controller.setGuestWatching(true);
      expect(told.at(-1)).toBe(dark);
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'dimmed', prev: dark });
      expect(told.at(-1)).toBe('dimmed');
      await receive(snapshot(reachable));
      await wait(600);
      expect(controller.state).toBe('dimmed');
      await controller.stop();
    }
  });

  it('tries again when the switch to dimmed failed, instead of staying dark', async () => {
    const { controller, applied, fail, wait } = display({ reachable: false });
    await controller.start();
    await wait(90);
    fail.next = true;
    controller.setGuestWatching(true);
    await controller.flush();
    expect(controller.appliedState).toBe('off');
    await wait(60);
    expect(applied.at(-1)).toEqual({ target: 'dimmed', prev: 'off' });
    await controller.stop();
  });

  it('counts a viewer whose admin flag is missing as no admin, and an unreadable list as nobody', () => {
    expect(guestWatching(list(admin(T0)).viewers)).toBe(false);
    expect(guestWatching([{ id: 'x' }])).toBe(true);
    expect(guestWatching([])).toBe(false);
    expect(guestWatching(undefined)).toBe(false);
  });
});

describe('kiosk display wakes when somebody starts watching', () => {
  it('from every state, also off after the standby limit, for an admin and for anybody else', async () => {
    for (const who of [guest, admin]) {
      vi.setSystemTime(T0);
      const { controller, applied, receive, wait } = display();
      await controller.start();
      await receive(list());

      await wait(30);
      expect(controller.state).toBe('dimmed');
      await receive(list(who(Date.now(), 'user:2')));
      expect(controller.state).toBe('active');
      await receive(list());

      await wait(90);
      expect(controller.state).toBe('standby');
      await receive(list(who(Date.now(), 'user:3')));
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'standby' });
      await receive(list());

      await wait(90 + 3600);
      expect(controller.state).toBe('off');
      expect(controller.standbyExpired).toBe(true);
      await receive(list(who(Date.now(), 'user:4')));
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      await controller.stop();
    }
  });

  it('at every new start, without the 10-minute window', async () => {
    const { controller, receive, wait } = display();
    await controller.start();
    await receive(list());
    for (let i = 0; i < 4; i += 1) {
      await wait(90);
      expect(controller.state).toBe('standby');
      await receive(list(admin(Date.now())));
      expect(controller.state).toBe('active');
      await receive(list());
    }
    await controller.stop();
  });

  it('not for the same viewing: a list sent again, another viewer who leaves, a gap that keeps the start', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    expect(detector.liveMessage(list())).toEqual([]);
    expect(detector.liveMessage(list(guest(T0 + 5_000)))).toEqual(['camera_viewer']);
    expect(detector.liveMessage(list(guest(T0 + 5_000)))).toEqual([]);
    expect(detector.liveMessage(list(guest(T0 + 5_000), admin(T0 + 9_000)))).toEqual(['camera_viewer']);
    expect(detector.liveMessage(list(guest(T0 + 5_000)))).toEqual([]);
    // A page reload or a restart of the bridge: gone for a while, back with the start it had (a client's own count
    // of the seconds is a little off).
    expect(detector.liveMessage(list())).toEqual([]);
    expect(detector.liveMessage(list(guest(T0 + 7_000)))).toEqual([]);
    // Gone for longer than the bridge keeps the start: a new one.
    expect(detector.liveMessage(list())).toEqual([]);
    expect(detector.liveMessage(list(guest(T0 + 90_000)))).toEqual(['camera_viewer']);
  });

  it('not for somebody who already watched when the helper started; the display then ends up dimmed', async () => {
    const first = display({ startedMs: T0 });
    await first.controller.start();
    expect(first.detector.liveMessage(list(guest(T0 - 600_000)))).toEqual([]);
    await first.receive(list(guest(T0 - 600_000)));
    await first.wait(900);
    expect(first.controller.state).toBe('dimmed');
    await first.controller.stop();

    // The bridge restarted with the helper: its first list is empty, the app's follows with the old start.
    vi.setSystemTime(T0);
    const second = createWakeEventDetector({ startedMs: T0 });
    expect(second.liveMessage(list())).toEqual([]);
    expect(second.liveMessage(list(guest(T0 - 600_000)))).toEqual([]);
  });

  it('one wake for several who start at once, and none for a list it cannot read', () => {
    const detector = createWakeEventDetector({ startedMs: T0 });
    detector.liveMessage(list());
    expect(detector.liveMessage(list(guest(T0 + 1000), admin(T0 + 1000)))).toEqual(['camera_viewer']);
    expect(detector.liveMessage({ type: 'camera_viewers' })).toEqual([]);
    expect(detector.liveMessage({ type: 'camera_viewers', viewers: [null, { id: 3 }, 'x'] })).toEqual([]);
  });

  it('has a switch of its own, on by default; off, the rule of staying dimmed still holds', async () => {
    expect(parseWakeSwitches({}).enabled).toContain('camera_viewer');
    const { enabled } = parseWakeSwitches({ KIOSK_WAKE_ON_CAMERA_VIEWER: 'false' });
    expect(enabled).not.toContain('camera_viewer');
    expect(enabled).toContain('print_paused');

    const { controller, receive, wait, applied } = display({ enabled });
    await controller.start();
    await receive(list());
    await wait(90);
    await receive(list(admin(Date.now())));
    expect(controller.state).toBe('standby');
    await receive(list(guest(Date.now())));
    expect(applied.at(-1)).toEqual({ target: 'dimmed', prev: 'standby' });
    await controller.stop();
  });

  it('never clears the standby limit: once they have left it goes off again, not back to the standby image', async () => {
    const { controller, receive, wait } = display();
    await controller.start();
    await receive(list());
    await wait(90 + 3600);
    expect(controller.state).toBe('off');
    await receive(list(guest(Date.now())));
    await wait(30);
    expect(controller.state).toBe('dimmed');
    await receive(list());
    await wait(60);
    expect(controller.state).toBe('off');
    await controller.stop();
  });
});
