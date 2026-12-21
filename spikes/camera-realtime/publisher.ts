// The home server's side of the spike: publishes go2rtc's camera streams to Cloudflare Realtime over WebRTC, once,
// with werift (MIT, WebRTC in TypeScript). For each stream an ffmpeg process pulls go2rtc's RTSP like any viewer and
// sends the camera's H.264 as it is (-c copy) as RTP to a UDP port on loopback; the packets go into a werift
// sendonly track unchanged except for the SSRC, payload type and sequence numbers werift sets. The offer goes to
// the spike's Worker, which holds the Realtime app's secret and returns the SFU's answer.
//
//   SPIKE_WORKER=https://… SPIKE_KEY=… node publisher.ts [--rtsp rtsp://127.0.0.1:8554] [--streams p1080=printer,p720=printer_720p]
//
// Exits with code 1 when the connection fails, so that systemd (Restart=on-failure) starts a fresh publication. On
// SIGTERM it tells the Worker and closes everything. No secret of the Realtime app ever reaches this machine.

import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { parseArgs } from 'node:util';
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, useSdesMid } from 'werift';

const { values: args } = parseArgs({
  options: {
    rtsp: { type: 'string', default: 'rtsp://127.0.0.1:8554' },
    streams: { type: 'string', default: 'p1080=printer,p720=printer_720p' },
    'stats-every': { type: 'string', default: '60' },
    ffmpeg: { type: 'string', default: 'ffmpeg' },
  },
});

const WORKER = process.env['SPIKE_WORKER'] ?? '';
const KEY = process.env['SPIKE_KEY'] ?? '';
if (!WORKER || !KEY) {
  console.error('error: SPIKE_WORKER and SPIKE_KEY are needed');
  process.exit(2);
}

const streams = args.streams.split(',').map((pair) => {
  const [trackName, src] = pair.split('=');
  if (!trackName || !src) throw new Error('--streams: name=go2rtc_stream,…');
  return { trackName, src };
});

function log(msg: string): void {
  console.log(new Date().toISOString() + ' ' + msg);
}

async function worker(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(WORKER + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Spike-Key': KEY, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`worker ${path}: ${res.status} ${String(data['error'] ?? '')}`);
  return data;
}

// The camera sends H.264 High profile, level 4.1 (1080p); go2rtc's 720p is High, level 3.1. One codec entry with
// the higher level covers both m-lines (a level is a ceiling). Only NACK and PLI: no transport-cc or REMB, so that
// werift's congestion control does not pace or drop a stream it cannot make smaller anyway.
const h264 = new RTCRtpCodecParameters({
  mimeType: 'video/H264',
  clockRate: 90000,
  payloadType: 96,
  rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'ccm', parameter: 'fir' }],
  parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640029',
});

const pc = new RTCPeerConnection({
  bundlePolicy: 'max-bundle',
  // No STUN: the SFU is ICE-lite with public addresses and this side checks towards it, so the SFU learns the
  // home connection's public address from the checks themselves. Host candidates gather at once (werift would add a public STUN server by default).
  iceServers: [],
  iceUseDefaultStunServer: false,
  codecs: { video: [h264], audio: [] },
  headerExtensions: { video: [useSdesMid()], audio: [] },
});

interface Feed {
  trackName: string;
  src: string;
  track: MediaStreamTrack;
  socket: Socket;
  port: number;
  ffmpeg: ChildProcess | undefined;
  packets: number;
  bytes: number;
  keyRequests: number;
  restarts: number;
  lastPacket: number;
  started: number;
}

const feeds: Feed[] = [];
let stopping = false;

async function bindSocket(): Promise<{ socket: Socket; port: number }> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  socket.setRecvBufferSize(4 * 1024 * 1024);
  return { socket, port: socket.address().port };
}

function startFfmpeg(feed: Feed): void {
  // -c copy: no transcoding, the camera's (or go2rtc's 720p encoder's) H.264 as it is. dump_extra puts SPS/PPS
  // before every key frame, so a viewer that joins can start at the next one. pkt_size keeps the RTP packets small
  // enough for SRTP and the tunnel overheads.
  const ff = spawn(
    args.ffmpeg,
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
      `${args.rtsp}/${feed.src}?video`,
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
  feed.started = Date.now();
  feed.lastPacket = 0;
  ff.stderr?.on(
    'data',
    (d: Buffer) => stopping || log(`${feed.trackName} ffmpeg: ${d.toString().trim().slice(0, 300)}`),
  );
  ff.on('exit', (code, signal) => {
    if (stopping) return;
    feed.restarts++;
    log(`${feed.trackName}: ffmpeg ended (${code ?? signal}), restarting in 2 s`);
    setTimeout(() => {
      if (stopping) return;
      // A new ffmpeg starts its own sequence numbers and timestamps; the sender continues its own.
      feed.track.notifySourceChanged({ sequenceNumber: 0, timestamp: 0 }, { timestampStep: 3000 });
      startFfmpeg(feed);
    }, 2000);
  });
}

async function main(): Promise<void> {
  for (const { trackName, src } of streams) {
    const { socket, port } = await bindSocket();
    const track = new MediaStreamTrack({ kind: 'video' });
    const feed: Feed = {
      trackName,
      src,
      track,
      socket,
      port,
      ffmpeg: undefined,
      packets: 0,
      bytes: 0,
      keyRequests: 0,
      restarts: 0,
      lastPacket: 0,
      started: 0,
    };
    socket.on('message', (buf) => {
      feed.packets++;
      feed.bytes += buf.length;
      if (!feed.lastPacket)
        log(`${feed.trackName}: first RTP packet ${Date.now() - feed.started} ms after ffmpeg started`);
      feed.lastPacket = Date.now();
      track.writeRtp(buf);
    });
    const transceiver = pc.addTransceiver(track, { direction: 'sendonly' });
    transceiver.sender.onKeyFrameRequest.subscribe(() => {
      // Passthrough: the camera's key frame interval decides; counted only.
      feed.keyRequests++;
    });
    feeds.push(feed);
  }

  pc.addEventListener('connectionstatechange', () => {
    log('connection ' + pc.connectionState);
    if ((pc.connectionState === 'failed' || pc.connectionState === 'closed') && !stopping) {
      void shutdown(1);
    }
  });

  // go2rtc and the camera take about 1.8 s to the first packet (go2rtc's 720p encoder about 3.9 s): start them
  // together with the signalling. What arrives before DTLS is up is dropped; a viewer needs the next key frame anyway.
  for (const feed of feeds) startFfmpeg(feed);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const g0 = Date.now();
  await gatheringDone(3000);
  log(`ICE gathering ${Date.now() - g0} ms`);
  const tracks = pc.getTransceivers().map((t, i) => ({ mid: t.mid, trackName: feeds[i]!.trackName }));
  const t0 = Date.now();
  const res = await worker('/api/publish', { sdp: pc.localDescription!.sdp, tracks });
  await pc.setRemoteDescription({ type: 'answer', sdp: String(res['sdp']) });
  log(`published ${tracks.map((t) => `${t.trackName} (mid ${t.mid})`).join(', ')} in ${Date.now() - t0} ms`);

  const every = Number(args['stats-every']) * 1000;
  setInterval(() => void report(), every).unref();
}

function gatheringDone(timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

const prevBytes = new Map<string, number>();
async function report(): Promise<void> {
  const parts = feeds.map((f) => {
    const prev = prevBytes.get(f.trackName) ?? 0;
    prevBytes.set(f.trackName, f.bytes);
    const kbit = Math.round(((f.bytes - prev) * 8) / Number(args['stats-every']) / 1000);
    const idle = f.lastPacket ? Math.round((Date.now() - f.lastPacket) / 1000) : -1;
    return `${f.trackName}: ${kbit} kbit/s, ${f.packets} packets, key requests ${f.keyRequests}, ffmpeg restarts ${f.restarts}, last packet ${idle} s ago`;
  });
  let rtt = '';
  try {
    const stats = await pc.getStats();
    stats.forEach(
      (s: { type?: string; state?: string; nominated?: boolean; currentRoundTripTime?: number }) => {
        if (s.type === 'candidate-pair' && s.nominated && s.currentRoundTripTime !== undefined)
          rtt = ` RTT ${Math.round(s.currentRoundTripTime * 1000)} ms;`;
      },
    );
  } catch {
    // stats are optional
  }
  log(`${pc.connectionState};${rtt} ${parts.join('; ')}`);
}

async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`stopping (${code})`);
  for (const f of feeds) {
    f.ffmpeg?.kill('SIGTERM');
    f.socket.close();
  }
  await worker('/api/unpublish', {}).catch((err: unknown) => log('unpublish: ' + String(err)));
  await pc.close().catch(() => {});
  process.exit(code);
}

process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
main().catch((err: unknown) => {
  log('error: ' + (err instanceof Error ? err.message : String(err)));
  void shutdown(1);
});
