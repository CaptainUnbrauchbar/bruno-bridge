// Who watches the printer's camera right now, as persons: the app's list of the viewers through Cloudflare Realtime
// (`camera.viewers` on the control channel) joined with those who watch directly through the bridge. For the badge of
// the touch panel and the rules of the kiosk display (docs/ARCHITECTURE.md, "Who watches the camera").
//
// A direct viewer is a lease per live picture (`viewer_id`): it begins when go2rtc answers the viewer's WebSocket, so
// that a camera nobody reaches has no viewers, and lives while that WebSocket is open or the page reports its picture
// (every 15 s, 45 s at most without a report). With WebRTC the page closes its WebSocket once the video plays; the
// reports alone then say that somebody is still watching. A page that never reports (an older app) is gone 45 s
// after its WebSocket closed.
//
// One person is one entry, whatever the number of devices, tabs and ways. The start stays while they are away for
// less than 60 s. When the channel to the app is gone its list stays for 60 s, as the publisher does, then nobody
// watches that way.
//
// Memory only: nothing is stored, and no name is ever logged. No Hono.

import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import {
  type CameraViewer,
  type CameraViewing,
  VIEWER_NAME_MAX,
  VIEWING_TIMING,
} from '../../shared/camera-viewers.ts';
import type { Role } from '../../shared/roles.ts';

export const VIEWERS_DEFAULTS = {
  ...VIEWING_TIMING,
  /** The app's list outlives its channel by this time. */
  appKeepMs: 60_000,
  /** Live pictures at once; the relay takes 4, a page that reloads leaves its old one behind for a moment. */
  maxLeases: 32,
  /** Persons of the app's list; the app has at most 32. */
  maxAppViewers: 64,
};

/** The page in OrcaSlicer's Device tab: it carries the slicer's key and knows no person. */
export const SLICER_VIEWER = { id: 'bridge:orcaslicer', name: 'OrcaSlicer' } as const;
/** An admin token whose page gave no person. */
export const UNNAMED_ADMIN = { id: 'bridge:admin', name: null } as const;

/** One WebSocket of a direct viewer that shows the camera. */
export interface ViewerConnection {
  /** It is closed. `lingers`: the picture may go on without it (WebRTC). */
  closed(lingers: boolean): void;
}

export interface CameraViewers {
  /** Everybody who watches now, the longest first. */
  list(): CameraViewer[];
  /** Called with the new list at every change. */
  subscribe(listener: (viewers: CameraViewer[]) => void): () => void;
  /** The app's list, always the whole one. */
  fromApp(viewers: readonly CameraViewer[]): void;
  /** The channel to the app is gone: its last list counts for `appKeepMs` more, unless a new one comes. */
  appLost(): void;
  /** go2rtc answered a viewer's WebSocket. `viewing` is what the page said with its ticket, if it did. */
  connected(role: Role, viewing: CameraViewing | null): ViewerConnection;
  /** A page reports that it shows the live picture. */
  report(role: Role, viewing: CameraViewing): void;
  /** A page stopped its live picture; its `viewer_id` is over with that. */
  end(role: Role, viewerId: string): void;
  close(): void;
}

type Lease = {
  id: string;
  name: string | null;
  since: number;
  connections: number;
  /** Counts as watching until then without a connection. */
  until: number;
};

/** A name as shown: no control characters, no run of spaces, not longer than the limit; `null` when nothing is left. */
export function viewerName(raw: string | null | undefined): string | null {
  const name = (raw ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return name === '' ? null : [...name].slice(0, VIEWER_NAME_MAX).join('');
}

export function createCameraViewers(
  options: Partial<typeof VIEWERS_DEFAULTS> & { log: Logger; now?: () => number },
): CameraViewers {
  const { log, now = Date.now, ...limits } = options;
  const o = { ...VIEWERS_DEFAULTS, ...limits };
  let app: CameraViewer[] = [];
  /** When the app's list ends, once its channel is gone. */
  let appUntil: number | null = null;
  /** By the kind of token and the page's `viewer_id`. */
  const leases = new Map<string, Lease>();
  /** The last pictures that were ended: a report still under way then does not bring one back. */
  const ended = new Set<string>();
  /** The start of everybody who watches, and of those who left less than `returnMs` ago. */
  const starts = new Map<string, { since: number; goneAt: number | null }>();
  const listeners = new Set<(viewers: CameraViewer[]) => void>();
  let current: CameraViewer[] = [];
  let timer: NodeJS.Timeout | null = null;
  let unnamed = 0;

  /** Works out the list anew, tells the listeners of a change, and looks again when the next entry may end. */
  function refresh() {
    const at = now();
    if (appUntil !== null && appUntil <= at) {
      app = [];
      appUntil = null;
    }
    for (const [key, lease] of leases) {
      if (lease.connections === 0 && lease.until <= at) leases.delete(key);
    }

    const persons = new Map<string, { name: string | null; admin: boolean; since: number }>();
    const add = (id: string, name: string | null, admin: boolean, since: number) => {
      const person = persons.get(id);
      if (!person) {
        persons.set(id, { name, admin, since });
        return;
      }
      person.name ??= name;
      person.admin ||= admin;
      person.since = Math.min(person.since, since);
    };
    for (const viewer of app) add(viewer.id, viewer.name, viewer.admin, Date.parse(viewer.since));
    // Everybody with the admin's or the slicer's token is an admin.
    for (const lease of leases.values()) add(lease.id, lease.name, true, lease.since);

    for (const [id, start] of starts) {
      if (!persons.has(id)) start.goneAt ??= at;
      if (start.goneAt !== null && at - start.goneAt >= o.returnMs) starts.delete(id);
    }
    const next: CameraViewer[] = [];
    for (const [id, person] of persons) {
      const since = Math.min(person.since, starts.get(id)?.since ?? at);
      starts.set(id, { since, goneAt: null });
      next.push({ id, name: person.name, admin: person.admin, since: isoNow(new Date(since)) });
    }
    next.sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    schedule(at);

    if (JSON.stringify(next) === JSON.stringify(current)) return;
    if (next.length !== current.length) log.debug('Camera viewers', { count: next.length });
    current = next;
    for (const listener of [...listeners]) listener(current);
  }

  function schedule(at: number) {
    if (timer) clearTimeout(timer);
    timer = null;
    const ends = [...leases.values()].filter((lease) => lease.connections === 0).map((lease) => lease.until);
    if (appUntil !== null) ends.push(appUntil);
    // Nobody is remembered longer than it takes to come back.
    for (const { goneAt } of starts.values()) if (goneAt !== null) ends.push(goneAt + o.returnMs);
    if (ends.length === 0) return;
    timer = setTimeout(refresh, Math.max(0, Math.min(...ends) - at));
    timer.unref();
  }

  /** The lease of a live picture, made if there is none; `null` when there are too many. */
  function lease(key: string, role: Role, viewing: CameraViewing | null): Lease | null {
    const given = role === 'admin' && viewing?.person ? viewing.person : null;
    const person = role === 'slicer' ? SLICER_VIEWER : (given ?? UNNAMED_ADMIN);
    const known = leases.get(key);
    if (known) {
      if (given) {
        known.id = given.id;
        known.name = viewerName(given.name);
      }
      return known;
    }
    if (ended.has(key) || leases.size >= o.maxLeases) return null;
    const made: Lease = {
      id: person.id,
      name: viewerName(person.name),
      since: now() - (viewing?.watching_seconds ?? 0) * 1000,
      connections: 0,
      until: 0,
    };
    leases.set(key, made);
    return made;
  }

  return {
    list: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fromApp(viewers) {
      app = viewers.slice(0, o.maxAppViewers).map((viewer) => ({ ...viewer, name: viewerName(viewer.name) }));
      appUntil = null;
      refresh();
    },
    appLost() {
      if (app.length === 0 || appUntil !== null) return;
      appUntil = now() + o.appKeepMs;
      refresh();
    },
    connected(role, viewing) {
      // The panel is no viewer: it stands next to the printer.
      if (role === 'panel') return { closed: () => {} };
      unnamed += 1;
      const key = viewing ? `${role}:${viewing.viewer_id}` : `connection:${unnamed}`;
      const entry = lease(key, role, viewing);
      if (!entry) return { closed: () => {} };
      entry.connections += 1;
      refresh();
      return {
        closed(lingers) {
          // Ended by the page meanwhile: nothing left to count down.
          if (leases.get(key) !== entry) return;
          entry.connections -= 1;
          if (lingers) entry.until = Math.max(entry.until, now() + o.leaseMs);
          refresh();
        },
      };
    },
    report(role, viewing) {
      if (role === 'panel') return;
      const entry = lease(`${role}:${viewing.viewer_id}`, role, viewing);
      if (!entry) return;
      entry.until = now() + o.leaseMs;
      refresh();
    },
    end(role, viewerId) {
      const key = `${role}:${viewerId}`;
      ended.add(key);
      for (const oldest of ended) {
        if (ended.size <= o.maxLeases) break;
        ended.delete(oldest);
      }
      if (leases.delete(key)) refresh();
    },
    close() {
      if (timer) clearTimeout(timer);
      timer = null;
      listeners.clear();
    },
  };
}
