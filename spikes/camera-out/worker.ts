// The app's side of the spike: a Worker with one Durable Object (SQLite storage class, so it runs on the Workers
// Free plan) that takes the sender's bundled fMP4 and passes it on to the viewers. It uses the WebSocket
// Hibernation API (ctx.acceptWebSocket), so an idle connection costs no duration. Throw-away: no sessions, no
// permissions; one shared key (the Worker secret SPIKE_KEY) on every connection.
//
// Routes: GET / the viewer page (it holds nothing secret; the key goes in the page's #fragment),
// /sender and /viewer WebSocket upgrades, /stats the Durable Object's counters as JSON. All but / need ?key=.
// Viewer options: ?join=gop (default: the init segment and the current group of pictures at once) or ?join=key
// (wait for the next key frame); ?acks=1 (the viewer acknowledges every key bundle and the relay drops it to the
// next key frame while it is more than one key bundle behind); ?maxbuf=<bytes> (the relay drops the viewer to the
// next key frame while the socket's bufferedAmount is above that).

import { DurableObject } from 'cloudflare:workers';
import viewerPage from './viewer.html';
import { decode, KIND_INIT } from './protocol.ts';

interface Env {
  SPIKE_KEY: string;
  RELAY: DurableObjectNamespace<CameraRelay>;
}

interface Attachment {
  role: 'sender' | 'viewer';
  id: number;
  join: 'gop' | 'key';
  acks: boolean;
  maxbuf: number;
}

interface ViewerState {
  id: number;
  join: 'gop' | 'key';
  acks: boolean;
  maxbuf: number;
  maxBuffered: number;
  joined: number;
  hasInit: boolean;
  waitKey: boolean;
  keysSent: number;
  keysAcked: number;
  sends: number;
  bytes: number;
  dropped: number;
  drops: number;
  firstSend: number;
}

/** Most bundles kept for late joiners: a group of pictures is 4 of them at 1 s key frames; more is a stream fault. */
const GOP_LIMIT = 40;

export class CameraRelay extends DurableObject<Env> {
  private readonly constructedAt = Date.now();
  private codecs: string | undefined;
  private init: ArrayBuffer | undefined;
  private gop: ArrayBuffer[] = [];
  private gopBytes = 0;
  private running = false;
  private readonly viewers = new Map<WebSocket, ViewerState>();
  private nextId = 1;
  private readonly counters = {
    senderMessages: 0,
    senderBytes: 0,
    viewerMessages: 0,
    starts: 0,
    stops: 0,
    maxGopBytes: 0,
    maxGopBundles: 0,
    lateJoins: 0,
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A text "ping" is answered without waking the object (and without duration).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // After hibernation the viewers come back from their attachments; the video state does not (it was stopped).
    for (const ws of ctx.getWebSockets('viewer')) this.track(ws, ws.deserializeAttachment() as Attachment);
    for (const ws of ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a) this.nextId = Math.max(this.nextId, a.id + 1);
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/stats') return Response.json(this.stats());
    if (request.headers.get('Upgrade') !== 'websocket')
      return new Response('expected a WebSocket', { status: 426 });

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const role = url.pathname === '/sender' ? 'sender' : 'viewer';
    const attachment: Attachment = {
      role,
      id: this.nextId++,
      join: url.searchParams.get('join') === 'key' ? 'key' : 'gop',
      acks: url.searchParams.get('acks') === '1',
      maxbuf: Number(url.searchParams.get('maxbuf') ?? 0) || 0,
    };
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment(attachment);

    if (role === 'sender') {
      for (const old of this.ctx.getWebSockets('sender')) if (old !== server) old.close(1000, 'replaced');
      this.running = false;
      this.resetVideo();
      if (this.viewers.size > 0) this.start(server);
    } else {
      const v = this.track(server, attachment);
      this.join(server, v);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const a = ws.deserializeAttachment() as Attachment;
    if (a.role === 'viewer') {
      this.counters.viewerMessages += 1;
      const v = this.viewers.get(ws);
      if (v && typeof message === 'string') {
        const msg = JSON.parse(message) as { type: string };
        if (msg.type === 'ack') v.keysAcked += 1;
      }
      return;
    }

    this.counters.senderMessages += 1;
    if (typeof message === 'string') {
      const msg = JSON.parse(message) as { type: string; codecs?: string };
      if (msg.type === 'init') this.codecs = msg.codecs;
      return;
    }
    this.counters.senderBytes += message.byteLength;
    const { header } = decode(new Uint8Array(message));
    if (header.kind === KIND_INIT) {
      this.init = message;
      this.gop = [];
      this.gopBytes = 0;
      for (const [vws, v] of this.viewers) this.sendInit(vws, v);
      return;
    }

    if (header.key) {
      this.gop = [];
      this.gopBytes = 0;
    }
    if (this.gop.length < GOP_LIMIT) {
      this.gop.push(message);
      this.gopBytes += message.byteLength;
      this.counters.maxGopBytes = Math.max(this.counters.maxGopBytes, this.gopBytes);
      this.counters.maxGopBundles = Math.max(this.counters.maxGopBundles, this.gop.length);
    }

    for (const [vws, v] of this.viewers) {
      if (!v.hasInit) continue;
      const buffered = bufferedAmount(vws);
      v.maxBuffered = Math.max(v.maxBuffered, buffered);
      const slow = (v.acks && v.keysSent - v.keysAcked > 1) || (v.maxbuf > 0 && buffered > v.maxbuf);
      if (slow) {
        // Slow viewer: more than one key bundle sent but not acknowledged, or too many bytes queued. Skip until
        // it caught up, then go on at the next key frame.
        if (!v.waitKey) v.drops += 1;
        v.waitKey = true;
        v.dropped += 1;
        continue;
      }
      if (v.waitKey && !header.key) {
        v.dropped += 1;
        continue;
      }
      v.waitKey = false;
      this.sendTo(vws, v, message, header.key);
    }
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    this.drop(ws);
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {
      // already closed
    }
  }

  override webSocketError(ws: WebSocket): void {
    this.drop(ws);
  }

  private drop(ws: WebSocket): void {
    const a = ws.deserializeAttachment() as Attachment | null;
    if (a?.role === 'sender') {
      this.running = false;
      this.resetVideo();
      for (const vws of this.viewers.keys()) this.trySend(vws, JSON.stringify({ type: 'offline' }));
      return;
    }
    if (!this.viewers.delete(ws)) return;
    if (this.viewers.size === 0) this.stop();
  }

  private track(ws: WebSocket, a: Attachment): ViewerState {
    const v: ViewerState = {
      id: a.id,
      join: a.join,
      acks: a.acks,
      maxbuf: a.maxbuf,
      maxBuffered: 0,
      joined: Date.now(),
      hasInit: false,
      waitKey: true,
      keysSent: 0,
      keysAcked: 0,
      sends: 0,
      bytes: 0,
      dropped: 0,
      drops: 0,
      firstSend: 0,
    };
    this.viewers.set(ws, v);
    return v;
  }

  private join(ws: WebSocket, v: ViewerState): void {
    const sender = this.ctx.getWebSockets('sender')[0];
    if (!sender) {
      this.trySend(ws, JSON.stringify({ type: 'offline' }));
      return;
    }
    if (!this.running) {
      this.start(sender);
      return;
    }
    if (!this.init) return; // the init segment is on its way; sendInit follows
    this.counters.lateJoins += 1;
    this.sendInit(ws, v);
    if (v.join === 'gop' && this.gop.length > 0) {
      v.waitKey = false;
      for (const [i, bundle] of this.gop.entries()) this.sendTo(ws, v, bundle, i === 0);
    }
  }

  private sendInit(ws: WebSocket, v: ViewerState): void {
    if (!this.init) return;
    this.trySend(ws, JSON.stringify({ type: 'init', codecs: this.codecs }));
    this.trySend(ws, this.init);
    v.hasInit = true;
    v.waitKey = true;
  }

  private sendTo(ws: WebSocket, v: ViewerState, message: ArrayBuffer, key: boolean): void {
    if (!this.trySend(ws, message)) return;
    if (!v.firstSend) v.firstSend = Date.now();
    v.sends += 1;
    v.bytes += message.byteLength;
    if (key) v.keysSent += 1;
  }

  private trySend(ws: WebSocket, message: string | ArrayBuffer): boolean {
    try {
      ws.send(message);
      return true;
    } catch {
      return false;
    }
  }

  private start(sender: WebSocket): void {
    this.running = true;
    this.counters.starts += 1;
    this.trySend(sender, JSON.stringify({ type: 'start' }));
  }

  private stop(): void {
    if (!this.running) return;
    this.running = false;
    this.counters.stops += 1;
    this.resetVideo();
    const sender = this.ctx.getWebSockets('sender')[0];
    if (sender) this.trySend(sender, JSON.stringify({ type: 'stop' }));
  }

  private resetVideo(): void {
    this.init = undefined;
    this.codecs = undefined;
    this.gop = [];
    this.gopBytes = 0;
  }

  private stats() {
    const sockets = this.ctx.getWebSockets();
    return {
      constructedAt: new Date(this.constructedAt).toISOString(),
      running: this.running,
      sender: this.ctx.getWebSockets('sender').length,
      sockets: sockets.length,
      // Whether the runtime tells the queued bytes of a server-side WebSocket (it decides the slow-viewer policy).
      bufferedAmountType: typeof (sockets[0] as unknown as { bufferedAmount?: unknown } | undefined)
        ?.bufferedAmount,
      gopBundles: this.gop.length,
      gopBytes: this.gopBytes,
      ...this.counters,
      viewers: [...this.viewers].map(([ws, v]) => ({
        id: v.id,
        join: v.join,
        acks: v.acks,
        maxbuf: v.maxbuf,
        bufferedAmount: bufferedAmount(ws),
        maxBuffered: v.maxBuffered,
        sends: v.sends,
        bytes: v.bytes,
        dropped: v.dropped,
        drops: v.drops,
        keysSent: v.keysSent,
        keysAcked: v.keysAcked,
        firstSendMs: v.firstSend ? v.firstSend - v.joined : null,
      })),
    };
  }
}

/** The bytes a server-side WebSocket has queued, where the runtime tells them (0 otherwise). */
function bufferedAmount(ws: WebSocket): number {
  const n = (ws as unknown as { bufferedAmount?: unknown }).bufferedAmount;
  return typeof n === 'number' ? n : 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/') {
      return new Response(viewerPage, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (!['/sender', '/viewer', '/stats'].includes(url.pathname))
      return new Response('not found', { status: 404 });
    if (!env.SPIKE_KEY || url.searchParams.get('key') !== env.SPIKE_KEY) {
      return new Response('forbidden', { status: 403 });
    }
    return env.RELAY.get(env.RELAY.idFromName('camera')).fetch(request);
  },
} satisfies ExportedHandler<Env>;
