// A headless viewer for the measured windows: counts what arrives, the delay sender → relay → here, sequence gaps
// (bundles the relay dropped) and whether the first media after the init segment starts with a key frame.
// --kbit N reads from the socket at most N kbit/s, like a viewer on a slow network: the TCP window fills and the
// relay's side has to queue or drop.
//
//   node viewer-node.ts --relay ws://127.0.0.1:8787 [--join gop|key] [--acks] [--maxbuf B] [--kbit 600] [--seconds 600] [--label a]
//   The shared key comes from the environment (SPIKE_KEY).

import { parseArgs } from 'node:util';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import { decode, KIND_INIT } from './protocol.ts';

const { values } = parseArgs({
  options: {
    relay: { type: 'string', default: 'ws://127.0.0.1:8787' },
    join: { type: 'string', default: 'gop' },
    acks: { type: 'boolean', default: false },
    kbit: { type: 'string' },
    maxbuf: { type: 'string' },
    seconds: { type: 'string', default: '600' },
    label: { type: 'string', default: 'viewer' },
  },
});
const started = Date.now();
const log = (...args: unknown[]) =>
  console.log(new Date().toISOString().slice(11, 23), `[${values.label}]`, ...args);

const url = new URL('/viewer', values.relay);
url.searchParams.set('key', process.env.SPIKE_KEY ?? '');
url.searchParams.set('join', values.join);
url.searchParams.set('acks', values.acks ? '1' : '0');
if (values.maxbuf) url.searchParams.set('maxbuf', values.maxbuf);

const all = { messages: 0, bytes: 0, keys: 0, seqGaps: 0, missing: 0 };
let windowTransit: number[] = [];
let firstMessage = 0;
let firstMediaKey: boolean | undefined;
let lastSeq = 0;
let lastMessages = 0;
let lastBytes = 0;

const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 });

ws.on('upgrade', (res) => {
  if (!values.kbit) return;
  // Token bucket on the raw socket: pause reading when the budget is spent.
  const socket = res.socket as Socket;
  const bytesPerMs = (Number(values.kbit) * 1000) / 8 / 1000;
  let budget = 0;
  let at = Date.now();
  socket.on('data', (chunk: Buffer) => {
    const now = Date.now();
    budget = Math.min(budget + (now - at) * bytesPerMs, 64 * 1024);
    at = now;
    budget -= chunk.length;
    if (budget < 0) {
      socket.pause();
      setTimeout(() => socket.resume(), Math.ceil(-budget / bytesPerMs));
    }
  });
});

ws.on('open', () => log(`open after ${Date.now() - started} ms`));
ws.on('message', (data, isBinary) => {
  const now = Date.now();
  if (!isBinary) {
    log('text', String(data));
    return;
  }
  const { header } = decode(new Uint8Array(data as Buffer));
  if (!firstMessage) {
    firstMessage = now;
    log(`first binary after ${now - started} ms`);
  }
  all.messages += 1;
  all.bytes += (data as Buffer).byteLength;
  if (header.kind === KIND_INIT) {
    firstMediaKey = undefined;
    return;
  }
  if (firstMediaKey === undefined) {
    firstMediaKey = header.key;
    log(
      `first media bundle: key ${header.key}, ${now - started} ms after connect, age ${now - header.tFirst} ms`,
    );
  }
  if (lastSeq && header.seq !== lastSeq + 1) {
    all.seqGaps += 1;
    all.missing += header.seq - lastSeq - 1;
  }
  lastSeq = header.seq;
  windowTransit.push(now - header.tSend);
  if (header.key) {
    all.keys += 1;
    if (values.acks) ws.send(JSON.stringify({ type: 'ack', seq: header.seq }));
  }
});
ws.on('close', (code) => {
  log(`closed ${code}`);
  process.exit(0);
});
ws.on('error', (err) => log('error', err.message));

function pct(x: number[], f: number): number {
  return x[Math.min(x.length - 1, Math.floor(f * x.length))] ?? NaN;
}

setInterval(() => {
  const t = [...windowTransit].sort((a, b) => a - b);
  const n = all.messages - lastMessages;
  log(
    `${n} msgs/10 s, ${(((all.bytes - lastBytes) * 8) / 10 / 1000).toFixed(0)} kbit/s, sender→here p50 ${pct(t, 0.5)}` +
      ` p95 ${pct(t, 0.95)} max ${t.at(-1) ?? NaN} ms, keys ${all.keys}, seq gaps ${all.seqGaps} (${all.missing} bundles)`,
  );
  windowTransit = [];
  lastMessages = all.messages;
  lastBytes = all.bytes;
}, 10_000);

setTimeout(
  () => {
    log(`done: ${JSON.stringify(all)}`);
    ws.close(1000);
    setTimeout(() => process.exit(0), 500);
  },
  Number(values.seconds) * 1000,
);
