// The bridge's side of the spike: one WebSocket out to the Durable Object. On {"type":"start"} it opens go2rtc's
// MSE stream the way the bridge's camera relay does (src/adapters/camera/go2rtc.ts), bundles the fMP4 fragments
// (one per frame) into messages of about 250 ms and sends them; on {"type":"stop"} it closes go2rtc and sends
// nothing until the next start. A key frame always starts a new bundle, so a viewer can begin at any key bundle.
//
//   node sender.ts --relay ws://127.0.0.1:8787 --go2rtc ws://127.0.0.1:11984 --src test [--frames 8] [--seconds N] [--text-ping]
//   The shared key comes from the environment (SPIKE_KEY), never from the command line.

import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { encode, isInitSegment, isKeyFragment, KIND_INIT, KIND_MEDIA, stampSend } from './protocol.ts';

const { values } = parseArgs({
  options: {
    relay: { type: 'string', default: 'ws://127.0.0.1:8787' },
    go2rtc: { type: 'string', default: 'ws://127.0.0.1:11984' },
    src: { type: 'string', default: 'test' },
    frames: { type: 'string', default: '8' },
    seconds: { type: 'string' },
    'text-ping': { type: 'boolean', default: false },
    codecs: { type: 'string', default: 'avc1.640029,avc1.64002A,avc1.640033' },
  },
});
const key = process.env.SPIKE_KEY ?? '';
const framesPerBundle = Number(values.frames);
const log = (...args: unknown[]) => console.log(new Date().toISOString().slice(11, 23), ...args);

const relayUrl = new URL('/sender', values.relay);
relayUrl.searchParams.set('key', key);

let relay: WebSocket | undefined;
let upstream: WebSocket | undefined;
let seq = 0;
let bundle: Uint8Array[] = [];
let bundleKey = false;
let bundleFirst = 0;
let startAsked = 0;
let firstMedia = 0;
const stats = { messages: 0, bytes: 0, maxBuffered: 0, holdSum: 0, holdMax: 0, starts: 0, stops: 0 };

function send(message: Uint8Array): void {
  if (relay?.readyState !== WebSocket.OPEN) return;
  stampSend(message, Date.now());
  relay.send(message);
  stats.messages += 1;
  stats.bytes += message.byteLength;
  stats.maxBuffered = Math.max(stats.maxBuffered, relay.bufferedAmount);
}

function flush(): void {
  if (bundle.length === 0) return;
  const size = bundle.reduce((sum, part) => sum + part.byteLength, 0);
  const payload = new Uint8Array(size);
  let offset = 0;
  for (const part of bundle) {
    payload.set(part, offset);
    offset += part.byteLength;
  }
  seq += 1;
  const hold = Date.now() - bundleFirst;
  stats.holdSum += hold;
  stats.holdMax = Math.max(stats.holdMax, hold);
  send(
    encode(
      { kind: KIND_MEDIA, key: bundleKey, frames: bundle.length, seq, tFirst: bundleFirst, tSend: 0 },
      payload,
    ),
  );
  bundle = [];
  bundleKey = false;
}

function onFragment(bytes: Uint8Array): void {
  const now = Date.now();
  if (isInitSegment(bytes)) {
    bundle = [];
    send(encode({ kind: KIND_INIT, key: false, frames: 0, seq: 0, tFirst: now, tSend: 0 }, bytes));
    return;
  }
  if (!firstMedia) {
    firstMedia = now;
    log(`first fragment ${now - startAsked} ms after start`);
  }
  const key = isKeyFragment(bytes);
  if (key) flush();
  if (bundle.length === 0) {
    bundleFirst = now;
    bundleKey = key;
  }
  bundle.push(bytes);
  if (bundle.length >= framesPerBundle) flush();
}

function startVideo(): void {
  if (upstream) return;
  stats.starts += 1;
  startAsked = Date.now();
  firstMedia = 0;
  const url = new URL('/api/ws', values.go2rtc);
  url.searchParams.set('src', values.src);
  const ws = new WebSocket(url, {
    perMessageDeflate: false,
    followRedirects: false,
    maxPayload: 4 * 1024 * 1024,
  });
  upstream = ws;
  ws.on('open', () => ws.send(JSON.stringify({ type: 'mse', value: values.codecs })));
  ws.on('message', (data, isBinary) => {
    if (upstream !== ws) return;
    const bytes = new Uint8Array(data as Buffer);
    if (!isBinary) {
      const msg = JSON.parse(Buffer.from(bytes).toString('utf8')) as { type: string; value: string };
      if (msg.type === 'mse' && relay?.readyState === WebSocket.OPEN) {
        relay.send(JSON.stringify({ type: 'init', codecs: msg.value }));
      }
      return;
    }
    onFragment(bytes);
  });
  ws.on('error', (err: NodeJS.ErrnoException) => log('go2rtc error', err.code ?? 'error'));
  ws.on('close', () => {
    if (upstream === ws) upstream = undefined;
  });
  log('start: go2rtc opened');
}

function stopVideo(): void {
  if (!upstream) return;
  stats.stops += 1;
  upstream.close(1000);
  upstream = undefined;
  bundle = [];
  log('stop: go2rtc closed');
}

function connect(): void {
  const ws = new WebSocket(relayUrl, { perMessageDeflate: false });
  relay = ws;
  ws.on('open', () => log('connected to the relay'));
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(String(data)) as { type: string };
    if (msg.type === 'start') startVideo();
    else if (msg.type === 'stop') stopVideo();
  });
  ws.on('error', (err: NodeJS.ErrnoException) => log('relay error', err.code ?? err.message));
  ws.on('close', (code) => {
    log('relay closed', code);
    stopVideo();
    if (!stopping) setTimeout(connect, 2000);
  });
}

let stopping = false;
connect();

// An idle sender keeps its connection with protocol pings: Cloudflare answers them without waking the Durable
// Object and does not bill them. `--text-ping` sends the text "ping" instead, which the Durable Object answers by
// its auto-response (also without waking it), to compare the counts.
const textPing = values['text-ping'];
setInterval(() => {
  if (relay?.readyState !== WebSocket.OPEN) return;
  if (textPing) relay.send('ping');
  else relay.ping();
}, 30_000);

let last = { ...stats };
setInterval(() => {
  const n = stats.messages - last.messages;
  const kbit = ((stats.bytes - last.bytes) * 8) / 10 / 1000;
  const hold = n ? (stats.holdSum - last.holdSum) / n : 0;
  log(
    `sent ${n} msgs in 10 s (${(n / 10).toFixed(2)}/s), ${kbit.toFixed(0)} kbit/s, mean hold ${hold.toFixed(0)} ms,` +
      ` max hold ${stats.holdMax} ms, max buffered ${stats.maxBuffered} B, video ${upstream ? 'on' : 'off'}`,
  );
  stats.holdMax = 0;
  stats.maxBuffered = 0;
  last = { ...stats };
}, 10_000);

if (values.seconds) {
  setTimeout(
    () => {
      stopping = true;
      log(
        `done: ${stats.messages} messages, ${stats.bytes} bytes, ${stats.starts} starts, ${stats.stops} stops`,
      );
      stopVideo();
      relay?.close(1000);
      setTimeout(() => process.exit(0), 500);
    },
    Number(values.seconds) * 1000,
  );
}
