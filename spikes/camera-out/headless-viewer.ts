// Runs the viewer page in a headless Chrome (or Edge) and reads its timing through the DevTools protocol, so the
// MSE player's numbers do not depend on a visible window. Takes screenshots that show the burned-in clock of the
// test pattern next to the page's clock: their difference is the delay from ffmpeg's frame to the screen.
//
//   node headless-viewer.ts --base http://127.0.0.1:8787 --query "join=gop&edge=go2rtc" --seconds 60 \
//     --browser "C:/Program Files/Google/Chrome/Application/chrome.exe" --out <folder outside the repository>
//   The shared key comes from the environment (SPIKE_KEY) and goes into the page's #fragment.

import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:8787' },
    query: { type: 'string', default: 'join=gop&edge=go2rtc' },
    seconds: { type: 'string', default: '60' },
    warmup: { type: 'string', default: '15' },
    browser: { type: 'string', default: 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
    port: { type: 'string', default: '9333' },
    out: { type: 'string', default: tmpdir() },
    label: { type: 'string', default: 'headless' },
  },
});
const log = (...args: unknown[]) =>
  console.log(new Date().toISOString().slice(11, 23), `[${values.label}]`, ...args);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), 'camera-out-chrome-'));
const page = `${values.base}/?${values.query}#key=${encodeURIComponent(process.env.SPIKE_KEY ?? '')}`;
const browser = spawn(
  values.browser,
  [
    '--headless=new',
    `--remote-debugging-port=${values.port}`,
    `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--window-size=1400,600',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
for (let i = 0; i < 50 && !targets.some((t) => t.type === 'page'); i++) {
  await sleep(200);
  targets = await fetch(`http://127.0.0.1:${values.port}/json/list`)
    .then((r) => r.json() as Promise<typeof targets>)
    .catch(() => []);
}
const target = targets.find((t) => t.type === 'page');
if (!target) throw new Error('no page target');

const cdp = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => cdp.addEventListener('open', r, { once: true }));
let nextId = 1;
const waiting = new Map<number, (v: unknown) => void>();
cdp.addEventListener('message', (e) => {
  const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown };
  if (msg.id && waiting.has(msg.id)) waiting.get(msg.id)!(msg.result);
});
const call = (method: string, params: object = {}) =>
  new Promise<any>((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    cdp.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression: string) =>
  (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;

const t0 = Date.now();
await call('Page.navigate', { url: page });
await sleep(Number(values.warmup) * 1000);
log('after warm-up', JSON.stringify(await evaluate('spikeSummary()')));
await evaluate('spikeReset()');
const shots = 3;
for (let i = 1; i <= shots; i++) {
  await sleep(((Number(values.seconds) - Number(values.warmup)) * 1000) / shots);
  const shot = await call('Page.captureScreenshot', { format: 'png' });
  const file = join(values.out, `${values.label}-${i}.png`);
  writeFileSync(file, Buffer.from(shot.data as string, 'base64'));
  log(`screenshot ${file}`);
}
log('steady state', JSON.stringify(await evaluate('spikeSummary()')));
log(`done after ${Date.now() - t0} ms`);
cdp.close();
browser.kill();
process.exit(0);
