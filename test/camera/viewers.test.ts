// Who watches the camera (src/services/camera/viewers.ts): the app's list and the direct viewers as one list of
// persons, with starts that survive a reconnect.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/lib/log.ts';
import { createCameraViewers, viewerName } from '../../src/services/camera/viewers.ts';
import { appViewers, AppMessageSchema } from '../../src/shared/camera-channel.ts';
import type { CameraViewer, CameraViewing } from '../../src/shared/camera-viewers.ts';
import { as, capturingLogger, testApp, testPrinter } from '../helpers.ts';

const AT = Date.parse('2026-12-22T14:00:00Z');
const seconds = (n: number) => vi.advanceTimersByTime(n * 1000);
const iso = (offset = 0) => new Date(AT + offset * 1000).toISOString().replace('.000Z', 'Z');

const guest = (since = iso()): CameraViewer => ({
  id: 'user:7',
  name: 'Mara Beispiel',
  admin: false,
  since,
});
const page = (id: string, person = { id: 'user:1', name: 'Jonas Muster' }): CameraViewing => ({
  viewer_id: `viewer-${id}`,
  person,
});

beforeEach(() => {
  vi.useFakeTimers({ now: AT });
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const viewers = createCameraViewers({ log: silentLogger });
  const heard: string[][] = [];
  viewers.subscribe((list) => heard.push(list.map(({ name }) => name ?? '-')));
  const names = () => viewers.list().map(({ name }) => name);
  return { viewers, heard, names };
}

describe("the app's viewers", () => {
  it('are the last list, told once per change', () => {
    const { viewers, heard } = setup();
    expect(viewers.list()).toEqual([]);
    viewers.fromApp([guest()]);
    viewers.fromApp([guest()]);
    expect(viewers.list()).toEqual([guest()]);
    viewers.fromApp([]);
    expect(heard).toEqual([['Mara Beispiel'], []]);
  });

  it('stay for 60 s when the channel is gone, unless a new list comes', () => {
    const { viewers, names } = setup();
    viewers.fromApp([guest()]);
    viewers.appLost();
    seconds(59);
    expect(names()).toEqual(['Mara Beispiel']);
    // Back, and the same list again: nothing was lost.
    viewers.fromApp([guest()]);
    seconds(120);
    expect(names()).toEqual(['Mara Beispiel']);
    viewers.appLost();
    seconds(60);
    expect(names()).toEqual([]);
  });

  it('are read entry by entry: a broken one does not cost the others, a missing admin flag is no admin', () => {
    const message = AppMessageSchema.parse({
      type: 'camera.viewers',
      viewers: [
        { id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() },
        { id: 5 },
        null,
        { id: 'user:2', name: 'Ohne Zeit', admin: false, since: 'gestern' },
        { id: 'user:3', since: iso(), extra: 1 },
      ],
    });
    expect(message.type === 'camera.viewers' && appViewers(message.viewers)).toEqual([
      { id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() },
      { id: 'user:3', name: null, admin: false, since: iso() },
    ]);
  });
});

describe('direct viewers', () => {
  it('watch from the first answer of the camera, and with WebRTC on while the page reports it', () => {
    const { viewers, names } = setup();
    const connection = viewers.connected('admin', page('a'));
    expect(viewers.list()).toEqual([{ id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() }]);
    // The video plays: the player closes its WebSocket and the page goes on reporting.
    connection.closed(true);
    for (let i = 0; i < 8; i += 1) {
      seconds(15);
      viewers.report('admin', page('a'));
    }
    expect(viewers.list()).toEqual([{ id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() }]);
    // The page is gone without a word.
    seconds(44);
    expect(names()).toEqual(['Jonas Muster']);
    seconds(1);
    expect(names()).toEqual([]);
  });

  it('are gone at once when the page says so, also with the WebSocket still open', () => {
    const { viewers, heard, names } = setup();
    const connection = viewers.connected('admin', page('a'));
    viewers.end('admin', 'viewer-a');
    expect(names()).toEqual([]);
    connection.closed(true);
    seconds(120);
    expect(heard).toEqual([['Jonas Muster'], []]);
    viewers.end('admin', 'viewer-unknown');
    // A report that was still under way, and another kind of token with the same id.
    viewers.report('admin', page('a'));
    expect(names()).toEqual([]);
    viewers.report('admin', page('b'));
    viewers.end('slicer', 'viewer-b');
    expect(names()).toEqual(['Jonas Muster']);
  });

  it('are gone with their WebSocket when it carried the video (MSE), and stay as long as it is open', () => {
    const { viewers, names } = setup();
    const connection = viewers.connected('admin', null);
    seconds(3600);
    expect(viewers.list()).toEqual([{ id: 'bridge:admin', name: null, admin: true, since: iso() }]);
    connection.closed(false);
    expect(names()).toEqual([]);
  });

  it("are named OrcaSlicer with the slicer's key, whatever it says, and never the panel", () => {
    const { viewers } = setup();
    viewers.connected('slicer', page('s'));
    viewers.connected('panel', page('p'));
    viewers.report('panel', page('q'));
    expect(viewers.list()).toEqual([
      { id: 'bridge:orcaslicer', name: 'OrcaSlicer', admin: true, since: iso() },
    ]);
  });

  it('come back after a restart of the bridge with their own start', () => {
    const { viewers } = setup();
    viewers.report('admin', { ...page('a'), watching_seconds: 600 });
    expect(viewers.list()[0]?.since).toBe(iso(-600));
  });

  it('are at most 32 pictures, and a name is shown without control characters and cut', () => {
    const { viewers } = setup();
    for (let i = 0; i < 40; i += 1) {
      viewers.report('admin', page(`${i}`, { id: `user:${i}`, name: `Nummer ${i}` }));
    }
    expect(viewers.list()).toHaveLength(32);
    expect(viewerName('  Mara \u0000\n\u202e Beispiel ')).toBe('Mara Beispiel');
    expect(viewerName('ä'.repeat(300))).toHaveLength(80);
    expect(viewerName(' \n ')).toBeNull();
  });
});

describe('one person', () => {
  it('is one entry through the app and directly, on every device, with the earliest start', () => {
    const { viewers } = setup();
    viewers.fromApp([{ id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() }]);
    seconds(100);
    viewers.connected('admin', page('a'));
    viewers.connected('admin', page('b'));
    expect(viewers.list()).toEqual([{ id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() }]);
    viewers.fromApp([]);
    viewers.end('admin', 'viewer-a');
    expect(viewers.list()).toEqual([{ id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() }]);
  });

  it('are remembered for 60 s after they left, by a timer that then ends', () => {
    const { viewers } = setup();
    viewers.fromApp([guest()]);
    viewers.fromApp([]);
    seconds(59);
    expect(vi.getTimerCount()).toBe(1);
    seconds(1);
    expect(vi.getTimerCount()).toBe(0);
    viewers.fromApp([guest(iso(60))]);
    expect(viewers.list()).toEqual([guest(iso(60))]);
  });

  it('keeps the start when back within 60 s, and starts anew after that', () => {
    const { viewers } = setup();
    viewers.connected('admin', page('a')).closed(false);
    expect(viewers.list()).toEqual([]);
    seconds(59);
    const again = viewers.connected('admin', page('b'));
    expect(viewers.list()[0]?.since).toBe(iso());
    again.closed(false);
    seconds(60);
    viewers.connected('admin', page('c'));
    expect(viewers.list()[0]?.since).toBe(iso(119));
  });
});

describe('the routes of the list', () => {
  const body = JSON.stringify({ viewer_id: 'viewer-a', person: { id: 'user:1', name: 'Jonas Muster' } });
  const json = { 'Content-Type': 'application/json' };

  it('note a report and its end, show the list to the admin and the panel only, and log no name', async () => {
    const { log, lines } = capturingLogger('debug');
    const viewers = createCameraViewers({ log });
    const app = testApp({}, log, testPrinter(), { viewers });
    const report = await app.request('/api/camera/viewing', {
      method: 'POST',
      headers: as('admin', json),
      body,
    });
    expect(report.status).toBe(204);
    for (const role of ['admin', 'panel'] as const) {
      const res = await app.request('/api/camera/viewers', { headers: as(role) });
      expect(await res.json()).toEqual({
        viewers: [{ id: 'user:1', name: 'Jonas Muster', admin: true, since: iso() }],
      });
    }
    expect((await app.request('/api/camera/viewers', { headers: as('slicer') })).status).toBe(403);
    const end = await app.request('/api/camera/viewing/end', {
      method: 'POST',
      headers: as('admin', json),
      body: JSON.stringify({ viewer_id: 'viewer-a' }),
    });
    expect(end.status).toBe(204);
    expect(viewers.list()).toEqual([]);
    expect(JSON.stringify(lines)).not.toContain('Jonas');
    viewers.close();
  });

  it('answer 503 without a camera, an empty list, and 400 for a report without an id', async () => {
    const app = testApp();
    const report = { method: 'POST', headers: as('admin', json) };
    expect((await app.request('/api/camera/viewing', { ...report, body })).status).toBe(503);
    expect(await (await app.request('/api/camera/viewers', { headers: as('panel') })).json()).toEqual({
      viewers: [],
    });
    expect((await app.request('/api/camera/viewing', { ...report, body: '{}' })).status).toBe(400);
  });
});
