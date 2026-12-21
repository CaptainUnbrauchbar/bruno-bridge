// The camera publisher (camera contract 1, section 3): a child process of the bridge, so that a crash of the WebRTC
// stack cannot take the bridge down. It publishes go2rtc's two streams to Cloudflare Realtime over one WebRTC
// connection made with werift (MIT): always both tracks, `1080p` (go2rtc's `printer`) and `720p` (`printer_720p`),
// but packets only on the feeds the bridge asks for. For each fed track one ffmpeg pulls go2rtc's RTSP on loopback
// like any viewer and passes the H.264 on unchanged (`-c copy`) as RTP to a UDP port on loopback, whose packets go
// into the werift track. A track that is not fed carries nothing, so go2rtc's 720p encoder runs only while a viewer
// in the phone layout watches. It only reads go2rtc; the printer is never touched.
//
// Signalling goes through the app (`PUT`/`DELETE /api/bridge/camera/publication` with the bridge's app token): the
// app holds the Realtime secret, this process never sees it. Everything else goes over the IPC channel with the
// bridge (src/services/camera-realtime/publisher.ts):
//   bridge → here: `config` (first: the app's address and token, go2rtc's RTSP address and stream names), `feeds`
//                  (the qualities to feed), `stop`
//   here → bridge: `state` ({ publishing, feeds flowing, error }), `log` (a line for the bridge's log)
// Exit codes: 0 stopped, 1 failed (the bridge starts a new one after a pause), 3 the app refused (no Realtime set up).
// It reads no environment and never logs the token, the URL or a session description.

import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, useSdesMid } from 'werift';
import {
  CAMERA_PUBLICATION_PATH,
  PublicationAnswerSchema,
  type PublisherError,
} from '../shared/camera-channel.ts';
import type { CameraQuality } from '../shared/camera.ts';
import type { PublisherConfig, PublisherInbound, PublisherOutbound } from './protocol.ts';

/** Tracks in the order of their m-lines. */
const TRACKS: CameraQuality[] = ['1080p', '720p'];
/** A feed counts as flowing while its last packet is younger than this. */
const FLOWING_MS = 3_000;
/** A wanted feed without packets this long: go2rtc (or the camera) is not reachable. */
const UNREACHABLE_MS = 15_000;
const CALL_TIMEOUT_MS = 10_000;
export const EXIT_FAILED = 1;
export const EXIT_REFUSED = 3;

function post(message: PublisherOutbound): void {
  process.send?.(message);
}

function log(level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void {
  post({ type: 'log', level, msg, ...(fields ? { fields } : {}) });
}

class RefusedError extends Error {}

async function appCall(cfg: PublisherConfig, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(new URL(path, cfg.appUrl), {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status === 503 || res.status === 401 || res.status === 403 || res.status === 404)
    throw new RefusedError(String(res.status));
  if (!res.ok) throw new Error(`the app answered ${res.status}`);
  return res.status === 204 ? null : res.json();
}

// The camera sends H.264 High profile, level 4.1 (1080p); go2rtc's 720p is High, level 3.1. One codec entry with
// the higher level covers both m-lines (a level is a ceiling). Only NACK, PLI and FIR as feedback: no transport-cc
// or REMB, so werift's congestion control never paces a stream it cannot make smaller.
function h264(): RTCRtpCodecParameters {
  return new RTCRtpCodecParameters({
    mimeType: 'video/H264',
    clockRate: 90000,
    payloadType: 96,
    rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'ccm', parameter: 'fir' }],
    parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640029',
  });
}

interface Feed {
  quality: CameraQuality;
  stream: string;
  track: MediaStreamTrack;
  socket: Socket;
  port: number;
  wanted: boolean;
  ffmpeg: ChildProcess | null;
  restartTimer: NodeJS.Timeout | null;
  wantedSince: number;
  lastPacket: number;
  packets: number;
  keyRequests: number;
  /** Failed ffmpeg runs in a row (no packet). */
  failures: number;
}

let stopping = false;
let config: PublisherConfig | null = null;
let pc: RTCPeerConnection | null = null;
let publicationId: string | null = null;
let publishing = false;
const feeds: Feed[] = [];
let lastState = '';
let wantedFeeds: CameraQuality[] = [];

function sendState(force = false): void {
  const now = Date.now();
  const flowing = feeds.filter((f) => f.wanted && now - f.lastPacket < FLOWING_MS).map((f) => f.quality);
  const unreachable = feeds.some(
    (f) => f.wanted && now - Math.max(f.lastPacket, f.wantedSince) > UNREACHABLE_MS,
  );
  const error: PublisherError | null = publishing && unreachable ? 'go2rtc_unreachable' : null;
  const key = JSON.stringify([publishing, flowing, error]);
  if (!force && key === lastState) return;
  lastState = key;
  post({ type: 'state', publishing, feeds: flowing, error });
}

function startFfmpeg(feed: Feed): void {
  if (!config || stopping || !feed.wanted || feed.ffmpeg) return;
  // -c copy: no transcoding. dump_extra puts SPS/PPS before every key frame, so a viewer can start at the next one.
  // pkt_size keeps the RTP packets small enough for SRTP and the tunnels on the way.
  const ff = spawn(
    config.ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-fflags',
      'nobuffer',
      '-flags',
      'low_delay',
      '-rtsp_transport',
      'tcp',
      '-timeout',
      '5000000',
      '-i',
      `${config.rtspUrl}/${feed.stream}?video`,
      '-map',
      '0:v:0',
      '-c:v',
      'copy',
      '-bsf:v',
      'dump_extra',
      '-f',
      'rtp',
      '-payload_type',
      '96',
      `rtp://127.0.0.1:${feed.port}?pkt_size=1200`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  feed.ffmpeg = ff;
  const startedAt = Date.now();
  let reported = false;
  ff.stderr?.on('data', (d: Buffer) => {
    // Only the first error of a row of failed starts: the camera away (a printer switched off) is no log flood.
    if (stopping || reported || feed.failures > 0) return;
    reported = true;
    // ffmpeg's first error line, without the RTSP address (loopback, but kept out of the log anyway).
    log('warn', 'Camera publisher: ffmpeg reported an error', {
      feed: feed.quality,
      text: d
        .toString()
        .replace(/rtsp:\/\/\S+/g, '<rtsp>')
        .trim()
        .slice(0, 200),
    });
  });
  ff.on('exit', () => {
    feed.ffmpeg = null;
    if (stopping || !feed.wanted) return;
    // A run that delivered packets ends a row of failures; otherwise the pause grows from 2 s to 30 s.
    if (feed.lastPacket > startedAt) feed.failures = 0;
    feed.failures += 1;
    const delay = Math.min(2_000 * 2 ** (feed.failures - 1), 30_000);
    if (feed.failures === 2)
      log('info', 'Camera publisher: ffmpeg keeps failing; trying less often', { feed: feed.quality });
    feed.restartTimer = setTimeout(() => {
      feed.restartTimer = null;
      // A new ffmpeg starts its own sequence numbers and timestamps; the track continues its own.
      feed.track.notifySourceChanged({ sequenceNumber: 0, timestamp: 0 }, { timestampStep: 3000 });
      startFfmpeg(feed);
    }, delay);
  });
}

function stopFfmpeg(feed: Feed): void {
  if (feed.restartTimer) clearTimeout(feed.restartTimer);
  feed.restartTimer = null;
  feed.ffmpeg?.kill('SIGTERM');
  feed.ffmpeg = null;
}

function applyFeeds(wanted: CameraQuality[]): void {
  wantedFeeds = wanted;
  for (const feed of feeds) {
    const want = wanted.includes(feed.quality);
    if (want && !feed.wanted) {
      feed.wanted = true;
      feed.wantedSince = Date.now();
      feed.failures = 0;
      startFfmpeg(feed);
      log('info', 'Camera publisher: feed started', { feed: feed.quality });
    } else if (!want && feed.wanted) {
      feed.wanted = false;
      stopFfmpeg(feed);
      log('info', 'Camera publisher: feed stopped', { feed: feed.quality });
    }
  }
  sendState();
}

async function bindSocket(): Promise<{ socket: Socket; port: number }> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  socket.setRecvBufferSize(4 * 1024 * 1024);
  return { socket, port: socket.address().port };
}

function gatheringDone(peer: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    peer.iceGatheringStateChange.subscribe((state) => {
      if (state === 'complete') {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

async function publish(cfg: PublisherConfig): Promise<void> {
  const peer = new RTCPeerConnection({
    bundlePolicy: 'max-bundle',
    // No STUN: the SFU is ICE-lite with public addresses and this side checks towards it, so it learns the home
    // connection's public address from the checks; host candidates gather at once.
    iceServers: [],
    iceUseDefaultStunServer: false,
    codecs: { video: [h264()], audio: [] },
    headerExtensions: { video: [useSdesMid()], audio: [] },
  });
  pc = peer;
  for (const quality of TRACKS) {
    const { socket, port } = await bindSocket();
    const track = new MediaStreamTrack({ kind: 'video' });
    const feed: Feed = {
      quality,
      stream: cfg.streams[quality],
      track,
      socket,
      port,
      wanted: false,
      ffmpeg: null,
      restartTimer: null,
      wantedSince: 0,
      lastPacket: 0,
      packets: 0,
      keyRequests: 0,
      failures: 0,
    };
    socket.on('message', (buf) => {
      feed.packets += 1;
      feed.lastPacket = Date.now();
      track.writeRtp(buf);
    });
    const transceiver = peer.addTransceiver(track, { direction: 'sendonly' });
    // Passthrough: the camera's key frame interval decides; only counted.
    transceiver.sender.onKeyFrameRequest.subscribe(() => {
      feed.keyRequests += 1;
    });
    feeds.push(feed);
  }
  peer.connectionStateChange.subscribe((state) => {
    if (stopping) return;
    if (state === 'connected') {
      publishing = true;
      log('info', 'Camera publisher: connected to Realtime');
      sendState(true);
    }
    if (state === 'failed' || state === 'closed') {
      log('warn', 'Camera publisher: the connection to Realtime ended', { state });
      publishing = false;
      sendState(true);
      void shutdown(EXIT_FAILED, 'sfu_failed');
    }
  });
  // go2rtc takes about 2 s to the first packet (its 720p encoder about 4 s): the feeds start with the signalling.
  applyFeeds(wantedFeeds);

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await gatheringDone(peer, 3_000);
  const tracks = peer.getTransceivers().map((t, i) => ({ mid: t.mid ?? String(i), name: TRACKS[i]! }));
  const started = Date.now();
  const answer = PublicationAnswerSchema.parse(
    await appCall(cfg, 'PUT', CAMERA_PUBLICATION_PATH, { sdp: peer.localDescription!.sdp, tracks }),
  );
  publicationId = answer.publication_id;
  await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
  log('info', 'Camera publisher: published', { ms: Date.now() - started });
}

let statsTimer: NodeJS.Timeout | null = null;

async function shutdown(code: number, error: PublisherError | null = null): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (statsTimer) clearInterval(statsTimer);
  for (const feed of feeds) {
    stopFfmpeg(feed);
    feed.socket.close();
  }
  publishing = false;
  post({ type: 'state', publishing: false, feeds: [], error });
  if (config && publicationId) {
    await appCall(
      config,
      'DELETE',
      `${CAMERA_PUBLICATION_PATH}?publication_id=${encodeURIComponent(publicationId)}`,
    ).catch(() => {});
  }
  await pc?.close().catch(() => {});
  // Let the last IPC messages go out.
  setTimeout(() => process.exit(code), 50);
}

async function main(cfg: PublisherConfig): Promise<void> {
  try {
    await publish(cfg);
  } catch (err) {
    if (err instanceof RefusedError) {
      log('warn', 'Camera publisher: the app refused the publication', { status: err.message });
      return shutdown(EXIT_REFUSED, 'app_refused');
    }
    log('warn', 'Camera publisher: publishing failed', {
      error: err instanceof Error ? err.message : 'error',
    });
    return shutdown(EXIT_FAILED, 'sfu_failed');
  }
  // The state of the feeds (flowing or not) and, once a minute, a line with the figures.
  let minute = 0;
  statsTimer = setInterval(() => {
    sendState();
    if (++minute % 60 === 0) {
      log('info', 'Camera publisher: figures', {
        feeds: feeds.map((f) => ({
          feed: f.quality,
          wanted: f.wanted,
          packets: f.packets,
          key_requests: f.keyRequests,
        })),
      });
    }
  }, 1_000);
}

process.on('message', (raw: PublisherInbound) => {
  if (raw.type === 'config' && !config) {
    config = raw.config;
    void main(config);
  } else if (raw.type === 'feeds') {
    if (pc) applyFeeds(raw.feeds);
    else wantedFeeds = raw.feeds;
  } else if (raw.type === 'stop') {
    void shutdown(0);
  }
});
// The bridge is gone: so is this.
process.on('disconnect', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
process.on('uncaughtException', (err) => {
  log('error', 'Camera publisher: crashed', { error: err.message });
  void shutdown(EXIT_FAILED, 'crashed');
});
