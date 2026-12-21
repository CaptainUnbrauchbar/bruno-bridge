// The spike's throw-away Worker: it holds the Realtime app's secret (Worker secrets RT_APP_ID, RT_APP_SECRET; never
// in the page, never on the home server), checks the spike key (Worker secret SPIKE_KEY) on every API call, serves
// the viewer page and proxies the few Realtime SFU calls the publisher and the viewers need. That mirrors the final
// design: the app holds the secret and decides who may watch.
//
// Routes: GET / the viewer page (it holds nothing secret; the key goes in the page's #fragment). Everything under
// /api/ needs the header X-Spike-Key:
//   POST /api/publish        {sdp, tracks: [{mid, trackName}]}   the publisher's offer -> the SFU's answer
//   POST /api/unpublish                                          forget the publisher (it closes its own session)
//   GET  /api/state                                              who publishes what, since when
//   POST /api/view           {trackName}                         a viewer's session: the SFU's offer
//   POST /api/view/answer    {sessionId, sdp}                    the viewer's answer
//   POST /api/view/close     {sessionId, mids}                   a viewer leaves
//   GET  /api/session?id=    the SFU's view of a session (debugging)
//
// The publisher's session id and track names live in a SQLite Durable Object, because the publisher's and the
// viewers' requests may land in different isolates.

import { DurableObject } from 'cloudflare:workers';
import viewerPage from './viewer.html';

interface Env {
  SPIKE_KEY: string;
  RT_APP_ID: string;
  RT_APP_SECRET: string;
  REGISTRY: DurableObjectNamespace<Registry>;
}

export interface Publication {
  sessionId: string;
  trackNames: string[];
  since: number;
}

/** One object for the whole spike: the current publication, if any. */
export class Registry extends DurableObject<Env> {
  async get(): Promise<Publication | null> {
    return (await this.ctx.storage.get<Publication>('pub')) ?? null;
  }
  async set(pub: Publication | null): Promise<void> {
    if (pub) await this.ctx.storage.put('pub', pub);
    else await this.ctx.storage.delete('pub');
  }
}

const API = 'https://rtc.live.cloudflare.com/v1/apps/';

interface SfuTrack {
  mid?: string;
  trackName?: string;
  sessionId?: string;
  errorCode?: string;
  errorDescription?: string;
}

interface SfuResponse {
  sessionId?: string;
  sessionDescription?: { type: 'offer' | 'answer'; sdp: string };
  requiresImmediateRenegotiation?: boolean;
  tracks?: SfuTrack[];
  errorCode?: string;
  errorDescription?: string;
}

async function sfu(env: Env, method: string, path: string, body?: unknown): Promise<SfuResponse> {
  const res = await fetch(API + env.RT_APP_ID + path, {
    method,
    headers: { Authorization: 'Bearer ' + env.RT_APP_SECRET, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as SfuResponse;
  if (!res.ok || data.errorCode) {
    throw new Error(
      `SFU ${path.replace(/\/sessions\/[^/]+/, '/sessions/…')}: ${res.status} ${data.errorCode ?? ''} ${data.errorDescription ?? ''}`.trim(),
    );
  }
  const failed = data.tracks?.find((t) => t.errorCode);
  if (failed)
    throw new Error(
      `SFU track ${failed.trackName ?? failed.mid ?? '?'}: ${failed.errorCode} ${failed.errorDescription ?? ''}`.trim(),
    );
  return data;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/** Constant-time comparison of the spike key. */
function keyOk(given: string | null, expected: string): boolean {
  if (!given || !expected) return false;
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName('camera'));
  const route = req.method + ' ' + url.pathname;
  const body = req.method === 'POST' ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};

  switch (route) {
    case 'POST /api/publish': {
      const sdp = body['sdp'];
      const tracks = body['tracks'];
      if (typeof sdp !== 'string' || !Array.isArray(tracks) || tracks.length === 0)
        return json({ error: 'sdp and tracks needed' }, 400);
      const list = tracks.map((t: { mid?: unknown; trackName?: unknown }) => ({
        location: 'local',
        mid: String(t.mid),
        trackName: String(t.trackName),
      }));
      const session = await sfu(env, 'POST', '/sessions/new');
      const answer = await sfu(env, 'POST', `/sessions/${session.sessionId}/tracks/new`, {
        sessionDescription: { type: 'offer', sdp },
        tracks: list,
      });
      await registry.set({
        sessionId: session.sessionId!,
        trackNames: list.map((t) => t.trackName),
        since: Date.now(),
      });
      return json({ sessionId: session.sessionId, sdp: answer.sessionDescription?.sdp });
    }
    case 'POST /api/unpublish': {
      await registry.set(null);
      return json({ ok: true });
    }
    case 'GET /api/state': {
      const pub = await registry.get();
      return json(
        pub ? { publishing: true, trackNames: pub.trackNames, since: pub.since } : { publishing: false },
      );
    }
    case 'POST /api/view': {
      const pub = await registry.get();
      const trackName = body['trackName'];
      if (!pub) return json({ error: 'nobody publishes' }, 409);
      if (typeof trackName !== 'string' || !pub.trackNames.includes(trackName))
        return json({ error: 'unknown track' }, 404);
      const session = await sfu(env, 'POST', '/sessions/new');
      const offer = await sfu(env, 'POST', `/sessions/${session.sessionId}/tracks/new`, {
        tracks: [{ location: 'remote', sessionId: pub.sessionId, trackName }],
      });
      return json({
        sessionId: session.sessionId,
        sdp: offer.sessionDescription?.sdp,
        type: offer.sessionDescription?.type,
        requiresImmediateRenegotiation: offer.requiresImmediateRenegotiation,
        tracks: offer.tracks,
      });
    }
    case 'POST /api/view/answer': {
      const sessionId = body['sessionId'];
      const sdp = body['sdp'];
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof sdp !== 'string')
        return json({ error: 'sessionId and sdp needed' }, 400);
      await sfu(env, 'PUT', `/sessions/${sessionId}/renegotiate`, {
        sessionDescription: { type: 'answer', sdp },
      });
      return json({ ok: true });
    }
    case 'POST /api/view/close': {
      const sessionId = body['sessionId'];
      const mids = body['mids'];
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || !Array.isArray(mids))
        return json({ error: 'sessionId and mids needed' }, 400);
      await sfu(env, 'PUT', `/sessions/${sessionId}/tracks/close`, {
        tracks: mids.map((mid) => ({ mid: String(mid) })),
        force: true,
      });
      return json({ ok: true });
    }
    case 'GET /api/session': {
      const id = url.searchParams.get('id') ?? '';
      if (!SESSION_ID.test(id)) return json({ error: 'id needed' }, 400);
      return json(await sfu(env, 'GET', `/sessions/${id}`));
    }
    default:
      return json({ error: 'not found' }, 404);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/') {
      return new Response(viewerPage, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
        },
      });
    }
    if (!url.pathname.startsWith('/api/')) return new Response('not found', { status: 404 });
    if (!keyOk(req.headers.get('X-Spike-Key'), env.SPIKE_KEY)) return json({ error: 'key' }, 403);
    try {
      return await handleApi(req, env, url);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
} satisfies ExportedHandler<Env>;
