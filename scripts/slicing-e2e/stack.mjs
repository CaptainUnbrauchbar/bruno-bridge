// Both sides of "slicing for users" on this machine, really: the app's dev server (Vite + workerd with a local D1, R2
// and Durable Object) and the bridge's real entry with mock hardware, joined over 127.0.0.1. No remote resource.
//
// The app is driven through its HTTP API only; its D1 and R2 (.wrangler/state) and the bridge's database are read,
// never written, to compare the two sides.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Asks until `look` answers something truthy; its last answer otherwise, with an error. */
export async function until(what, look, { ms = 60_000, every = 120 } = {}) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    last = await look();
    if (last) return last;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(every);
  }
}

/** A binary STL of a box, with free text in its header: `mock:delay=<ms>` tells the mock slicer how long it takes. */
export function stlBox({ header = '', size = [20, 20, 10] } = {}) {
  const [x, y, z] = size;
  const p = (a, b, c) => [a ? x : 0, b ? y : 0, c ? z : 0];
  const quads = [
    [p(0, 0, 0), p(0, 1, 0), p(1, 1, 0), p(1, 0, 0)],
    [p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1)],
    [p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1)],
    [p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1)],
    [p(1, 1, 0), p(0, 1, 0), p(0, 1, 1), p(1, 1, 1)],
    [p(0, 1, 0), p(0, 0, 0), p(0, 0, 1), p(0, 1, 1)],
  ];
  const triangles = quads.flatMap(([a, b, c, d]) => [
    [a, b, c],
    [a, c, d],
  ]);
  const data = Buffer.alloc(84 + triangles.length * 50);
  data.write(header.slice(0, 79), 0, 'latin1');
  data.writeUInt32LE(triangles.length, 80);
  triangles.forEach((triangle, i) => {
    triangle.flat().forEach((value, j) => data.writeFloatLE(value, 84 + i * 50 + 12 + j * 4));
  });
  return data;
}

/** Reads a database another process writes (WAL): one connection per file, kept until `close`. */
export function createReader() {
  const open = new Map();
  return {
    all(path, sql, ...params) {
      for (let tries = 0; ; tries += 1) {
        try {
          let db = open.get(path);
          if (!db) open.set(path, (db = new DatabaseSync(path, { readOnly: true, timeout: 2000 })));
          return db.prepare(sql).all(...params);
        } catch (error) {
          if (tries >= 5 || !/locked|busy|I\/O/i.test(error.message)) throw error;
          open.get(path)?.close();
          open.delete(path);
        }
      }
    },
    close() {
      for (const db of open.values()) db.close();
      open.clear();
    },
  };
}

function node(args, options) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

/** The dev server of an app checkout, with a fresh local database and the sample data. */
export async function startApp({ dir, port, logDir }) {
  dir = resolve(dir);
  const wrangler = join(dir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const env = { ...process.env, CI: 'true', WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' };
  const state = join(dir, '.wrangler', 'state', 'v3');
  const d1 = (...args) => node([wrangler, 'd1', ...args], { cwd: dir, env });
  // Wrangler takes long for a fresh database: it is kept per checkout and set of migrations, and copied from then on.
  const seed = createHash('sha256')
    .update(dir)
    .update(readFileSync(join(dir, 'db', 'seed.sql')));
  for (const name of readdirSync(join(dir, 'migrations')).sort())
    seed.update(name).update(readFileSync(join(dir, 'migrations', name)));
  const template = join(tmpdir(), 'bruno-slicing-e2e', `app-${seed.digest('hex').slice(0, 12)}`);
  const target = join(dir, '.wrangler', 'state');
  rmSync(target, { recursive: true, force: true });
  if (!existsSync(template)) {
    d1('migrations', 'apply', 'printqueue', '--local');
    d1('execute', 'printqueue', '--local', '--file=db/seed.sql');
    cpSync(target, template, { recursive: true });
  } else cpSync(template, target, { recursive: true });
  const log = openSync(join(logDir, `app-${port}.log`), 'a');
  const vite = join(dir, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(
    process.execPath,
    [vite, '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: dir,
      env,
      stdio: ['ignore', log, log],
    },
  );
  const url = `http://127.0.0.1:${port}`;
  await until(
    'the app answers',
    () =>
      fetch(`${url}/api/openapi.json`).then(
        (r) => r.status < 500,
        () => false,
      ),
    {
      ms: 60_000,
      every: 300,
    },
  );
  const file = (kind) => {
    const folder = join(state, kind);
    const name = readdirSync(folder).find((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite');
    return join(folder, name);
  };
  const reader = createReader();
  const read = reader.all;
  return {
    url,
    dir,
    child,
    d1File: () => file('d1/miniflare-D1DatabaseObject'),
    /** Rows of the app's local D1. */
    rows: (sql, ...params) => read(file('d1/miniflare-D1DatabaseObject'), sql, ...params),
    /** The keys in the app's local R2, all buckets. */
    r2Keys: () => {
      const folder = join(state, 'r2', 'miniflare-R2BucketObject');
      if (!existsSync(folder)) return [];
      return readdirSync(folder)
        .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
        .flatMap((f) => read(join(folder, f), 'SELECT key FROM _mf_objects').map((row) => row.key));
    },
    async stop() {
      reader.close();
      const ended = new Promise((done) => child.once('exit', done));
      child.kill();
      await ended;
      await sleep(1500); // workerd, its child, lets go of the files a moment later
    },
  };
}

/** The API of the app as one person's browser uses it. */
export class Person {
  constructor(app, name, cookie, id) {
    Object.assign(this, { app, name, cookie, id });
  }

  static async signIn(app, name, pin) {
    const res = await fetch(`${app.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.url },
      body: JSON.stringify({ name, pin }),
    });
    if (res.status !== 200) throw new Error(`Sign-in of ${name}: ${res.status} ${await res.text()}`);
    const cookie = /pq_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')[0];
    return new Person(app, name, cookie);
  }

  /** `{ status, body }` of a call. */
  async call(method, path, body, headers = {}) {
    const raw = body instanceof Uint8Array;
    const res = await fetch(`${this.app.url}${path}`, {
      method,
      headers: {
        Cookie: this.cookie,
        Origin: this.app.url,
        ...(body === undefined
          ? {}
          : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    const answer = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: answer };
  }

  async ok(method, path, body) {
    const res = await this.call(method, path, body);
    if (res.status >= 300)
      throw new Error(`${this.name} ${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  }
}

/** The bridge's real entry with mock hardware, its data below `dataDir`; it can be stopped, killed and started again. */
export function createBridge({ dir, port, appUrl, appToken, dataDir, logDir, env = {} }) {
  dir = resolve(dir);
  mkdirSync(dataDir, { recursive: true });
  const secret = () => randomBytes(32).toString('base64url');
  const tokens = { ADMIN_TOKEN: secret(), PANEL_TOKEN: secret(), SLICER_TOKEN: secret() };
  const url = `http://127.0.0.1:${port}`;
  const logFile = join(logDir, `bridge-${port}.log`);
  let child = null;
  const reader = createReader();
  const bridge = {
    url,
    dir,
    dataDir,
    logFile,
    /** Every end of the process, with its exit code; `asked`: this test ended it. */
    exits: [],
    get child() {
      return child;
    },
    log: () => readFileSync(logFile, 'utf8'),
    async start({ ready = true, extra = {} } = {}) {
      const log = openSync(logFile, 'a');
      child = spawn(process.execPath, [join(HERE, 'bridge-entry.mjs')], {
        cwd: bridge.dir,
        env: {
          ...process.env,
          ...tokens,
          BRIDGE_DIR: bridge.dir,
          MOCK_HARDWARE: 'true',
          NFC_ENABLED: 'false',
          HOST: '127.0.0.1',
          PORT: String(port),
          DATA_DIR: dataDir,
          APP_URL: appUrl,
          APP_API_TOKEN: appToken,
          LOG_LEVEL: 'info',
          ...env,
          ...extra,
        },
        stdio: ['ignore', log, log, 'ipc'],
      });
      const one = child;
      one.once('exit', (code, signal) => {
        bridge.exits.push({ at: new Date().toISOString(), code, signal, asked: one.asked ?? false });
        if (child === one) child = null;
      });
      if (ready)
        await until(
          'the bridge answers',
          () =>
            fetch(`${url}/api/health`).then(
              () => true,
              () => false,
            ),
          {
            ms: 60_000,
            every: 100,
          },
        );
    },
    /** As systemd stops it: SIGTERM, the shutdown steps, the end. */
    async stop() {
      const one = child;
      if (!one) return;
      one.asked = true;
      const ended = new Promise((done) => one.once('exit', done));
      one.send('stop');
      await Promise.race([ended, sleep(20_000).then(() => one.kill())]);
      child = null;
    },
    /** As a power cut ends it. */
    async kill() {
      const one = child;
      if (!one) return;
      one.asked = true;
      const ended = new Promise((done) => one.once('exit', done));
      one.kill();
      await ended;
      child = null;
    },
    async call(method, path, body) {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${tokens.ADMIN_TOKEN}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const type = res.headers.get('content-type') ?? '';
      return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
    },
    async ok(method, path, body) {
      const res = await bridge.call(method, path, body);
      if (res.status >= 300)
        throw new Error(`bridge ${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body;
    },
    dbFile: () =>
      join(
        dataDir,
        readdirSync(dataDir).find((f) => /\.(sqlite|db)$/.test(f)),
      ),
    rows: (sql, ...params) => reader.all(bridge.dbFile(), sql, ...params),
    closeReader: () => reader.close(),
  };
  return bridge;
}
