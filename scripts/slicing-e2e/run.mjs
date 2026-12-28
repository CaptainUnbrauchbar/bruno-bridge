// Slicing for users with both sides as they really run: the app's dev server (Vite, workerd, a local D1 and R2) and this
// bridge's entry with mock hardware, joined on 127.0.0.1. Run by hand before a release that changes the channel; not
// part of `npm run check`.
//
//   node --no-warnings scripts/slicing-e2e/run.mjs --app <checkout of the app> [--bridge <checkout>] [--only 1,3c]
//     [--basic] [--old-bridge] [--port 5320]
//
// Both checkouts need `npm ci`. The app's `.wrangler/state` is REPLACED: give it a worktree of its own. Every scenario
// has its own person and request, driven through the app's HTTP API; after each one the bridge's jobs, the app's rows
// and the previews in R2 are compared (`compare` in world.mjs). All of them take about 6 minutes, 8b alone two. Logs
// and data are in the system's folder for temporary files, below `bruno-slicing-e2e`.
//
// `--old-bridge`: a `--bridge` of v0.12.0 or older, which never confirms a discard; what it cannot do is skipped, and
// some of 3 and 5 fail there, because that is what the later versions repaired.
//
//   world.mjs   both sides with helpers, the comparison       proxy.mjs         holds back calls, cuts the channel
//   stack.mjs   starts app and bridge, reads their databases  bridge-entry.mjs  the entry, stopped cleanly on Windows
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { createWorld, sleep, until } from './world.mjs';

const { values: args } = parseArgs({
  options: {
    app: { type: 'string' },
    bridge: { type: 'string', default: resolve(dirname(fileURLToPath(import.meta.url)), '..', '..') },
    only: { type: 'string' },
    basic: { type: 'boolean', default: false },
    port: { type: 'string', default: '5320' },
    /** The bridge never confirms a discard (v0.12.0 and older): what waits in `slicing_cleanup` is no difference. */
    'old-bridge': { type: 'boolean', default: false },
  },
});

if (!args.app) {
  console.error('error: --app <checkout of the app> is missing');
  process.exit(1);
}
const w = await createWorld({ appDir: args.app, bridgeDir: args.bridge, basePort: Number(args.port) });
const { bridge, proxy, admin, app } = w;
const results = [];
const known = new Set();
let problems = [];
const check = (what, ok, seen) => {
  if (!ok) problems.push(`${what}${seen === undefined ? '' : ` – saw ${JSON.stringify(seen)}`}`);
};
/** The admin slices the same model in the bridge's own slicing view, in place of the job it showed there. */
const adminSlices = (person, replaces, plate) =>
  bridge.call('POST', '/api/slicings', {
    request_id: person.request,
    file_id: person.file,
    profile_id: w.profile,
    target: { kind: 'ams', unit: 0, slot: 1 },
    ...(replaces === undefined ? {} : { replaces_job_id: replaces }),
    ...(plate === undefined ? {} : { plate }),
  });
const scenarios = [];
const met = (gate) =>
  Promise.race([
    gate.reached,
    sleep(10_000).then(() => {
      throw new Error('the held call never came');
    }),
  ]);
const scenario = (id, title, run, options = {}) => scenarios.push({ id, title, run, ...options });
const without = (person) => admin.ok('PATCH', `/api/admin/users/${person.id}`, { permissions: ['jobs.3d'] });
const SPOOLS = (method, path) => method === 'GET' && path.startsWith('/api/admin/inventory/items');

scenario(
  '1',
  'a spool slicing to done, its preview opened',
  async () => {
    const a = await w.friend({ delay: 500 });
    const id = await w.slice(a);
    const row = await w.reach(a, id, 'done', 'failed');
    check('done with a job', row.status === 'done' && row.job_id !== null, row);
    check(
      'the spool’s material',
      row.filament.material === 'PETG' && row.filament.spool_id === 7,
      row.filament,
    );
    const preview = await a.call('GET', `/api/slicing/${id}/preview`);
    check(
      'the preview opens',
      preview.status === 200 && gunzipSync(preview.body).subarray(0, 3).toString() === 'BLP',
      preview.status,
    );
    const b = await w.friend();
    check('another person gets 404', (await b.call('GET', `/api/slicing/${id}`)).status === 404);
    check('and no preview', (await b.call('GET', `/api/slicing/${id}/preview`)).status === 404);
  },
  { basic: true },
);

scenario(
  '2a',
  'cancel while waiting',
  async () => {
    const [a, b] = [await w.friend({ delay: 3000 }), await w.friend()];
    const first = await w.slice(a);
    await w.reach(a, first, 'slicing');
    const id = await w.slice(b);
    await w.reach(b, id, 'waiting');
    check('202', (await w.cancel(b, id)).status === 202);
    await w.reach(b, id, 'cancelled');
    check('the first goes on', (await w.reach(a, first, 'done', 'failed')).status === 'done');
    check('no job', w.openJobs(b.request).length === 0, w.openJobs(b.request));
  },
  { basic: true },
);

scenario('2b', 'cancel while beginning (the spools are read)', async () => {
  const a = await w.friend({ delay: 500 });
  const gate = proxy.gate(SPOOLS);
  const id = await w.slice(a);
  await met(gate);
  await w.reach(a, id, 'waiting');
  check('the bridge has no row yet', w.bridgeRow(id) === null, w.bridgeRow(id)?.status);
  check('waiting in the app', (await w.see(a, id)).status === 'waiting', w.row(id).status);
  check('202', (await w.cancel(a, id)).status === 202);
  gate.open();
  await w.reach(a, id, 'cancelled');
  await sleep(1500);
  check('no job', w.openJobs(a.request).length === 0, w.openJobs(a.request));
});

scenario('2c', 'cancel while the model is fetched', async () => {
  const a = await w.friend({ delay: 500 });
  const gate = proxy.gate((m, p) => m === 'GET' && p.includes('/files'));
  const id = await w.slice(a);
  await met(gate);
  await w.reach(a, id, 'fetching');
  check('202', (await w.cancel(a, id)).status === 202);
  await w.reach(a, id, 'cancelled');
  gate.open();
  check('no job', w.openJobs(a.request).length === 0);
});

scenario(
  '2d',
  'cancel while slicing',
  async () => {
    const a = await w.friend({ delay: 5000 });
    const id = await w.slice(a);
    await w.reach(a, id, 'slicing');
    check('202', (await w.cancel(a, id)).status === 202);
    await w.reach(a, id, 'cancelled');
    check('no job', w.openJobs(a.request).length === 0);
    check('a new one may start at once', (await w.ask(a)).status === 202);
    await w.reach(a, (await a.ok('GET', `/api/slicing/requests/${a.request}`)).slicings[0].id, 'slicing');
    const open = (await a.ok('GET', `/api/slicing/requests/${a.request}`)).slicings.find(
      (s) => s.status === 'slicing',
    );
    await w.cancel(a, open.id);
  },
  { basic: true },
);

scenario(
  '3a',
  'discard while slicing; the limit holds until the bridge ended it',
  async () => {
    const a = await w.friend({ delay: 5000 });
    const id = await w.slice(a);
    await w.reach(a, id, 'slicing');
    const res = await w.discard(a, id);
    check('200 discarded', res.status === 200 && res.body.status === 'discarded', res);
    const [again] = [await w.ask(a)];
    await until('a new one may start', async () => (await w.ask(a)).status === 202 || w.row(id) === null, {
      ms: 20_000,
      every: 200,
    });
    problems.push(...(again.status === 409 || again.status === 202 ? [] : [`second start: ${again.status}`]));
    w.note = `second start at once: ${again.status}`;
    const next = (await a.ok('GET', `/api/slicing/requests/${a.request}`)).slicings.find(
      (s) => !['discarded', 'cancelled'].includes(s.status),
    );
    await w.reach(a, next.id, 'done', 'failed');
    check('one job', w.openJobs(a.request).length === 1, w.openJobs(a.request));
  },
  { basic: true },
);

scenario('3b', 'discard while beginning', async () => {
  const a = await w.friend({ delay: 500 });
  const gate = proxy.gate(SPOOLS);
  const id = await w.slice(a);
  await met(gate);
  check('200', (await w.discard(a, id)).status === 200);
  check('the bridge has no row yet', w.bridgeRow(id) === null, w.bridgeRow(id)?.status);
  await sleep(200);
  gate.open();
  await sleep(1500);
  check('no job', w.openJobs(a.request).length === 0, w.openJobs(a.request));
});

scenario('3c', 'discard while waiting', async () => {
  const [a, b] = [await w.friend({ delay: 2000 }), await w.friend()];
  const first = await w.slice(a);
  await w.reach(a, first, 'slicing');
  const id = await w.slice(b);
  await w.reach(b, id, 'waiting');
  check('200', (await w.discard(b, id)).status === 200);
  await w.reach(a, first, 'done');
  check('no job of the discarded', w.openJobs(b.request).length === 0);
});

scenario(
  '3d',
  'discard after done',
  async () => {
    const a = await w.friend();
    const id = await w.slice(a);
    await w.reach(a, id, 'done');
    check('one job', w.openJobs(a.request).length === 1);
    check('200', (await w.discard(a, id)).status === 200);
    await until('the job goes', () => w.openJobs(a.request).length === 0, { ms: 40_000 });
    await until('the preview goes', () => !w.previews().some((k) => k.includes(id)), { ms: 40_000 });
  },
  { basic: true },
);

scenario(
  '3e',
  'discard after done while the bridge is stopped, then start it',
  async () => {
    const a = await w.friend();
    const id = await w.slice(a);
    await w.reach(a, id, 'done');
    await w.settle({ ms: 30_000 });
    await bridge.stop();
    check('200', (await w.discard(a, id)).status === 200);
    await sleep(500);
    check('the job is still there', w.openJobs(a.request).length === 1);
    await w.start();
    await until('the job goes', () => w.openJobs(a.request).length === 0, { ms: 40_000 });
  },
  { basic: true },
);

scenario('3f', 'discard while slicing with the channel cut, then back (no restart)', async () => {
  const a = await w.friend({ delay: 2500 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  proxy.cut(true);
  await sleep(300);
  const res = await w.discard(a, id);
  check('200', res.status === 200, res);
  await sleep(3500);
  proxy.channel = true;
  await until('the job goes', () => w.bridgeRow(id)?.reported_at && w.openJobs(a.request).length === 0, {
    ms: 40_000,
  });
});

scenario('3g', 'discard while the bridge uploads the preview', async () => {
  const a = await w.friend();
  const gate = proxy.gate((m, p) => m === 'PUT' && p.includes('/slicings/'));
  const id = await w.slice(a);
  await met(gate);
  await until('the job is there', () => w.openJobs(a.request).length === 1, { ms: 40_000 });
  check('200', (await w.discard(a, id)).status === 200);
  await until('the job goes', () => w.openJobs(a.request).length === 0, { ms: 40_000 });
  gate.open();
});

scenario(
  '4a',
  'the request deleted while slicing',
  async () => {
    const a = await w.friend({ delay: 3000 });
    const id = await w.slice(a);
    await w.reach(a, id, 'slicing');
    const res = await a.call('DELETE', `/api/jobs/${a.request}`);
    check('204', res.status === 204, res);
    check('the row is gone', w.row(id) === null);
    await sleep(4000);
    check('no job', w.openJobs(a.request).length === 0, w.openJobs(a.request));
  },
  { basic: true },
);

scenario('4b', 'the request deleted after done while the bridge is stopped', async () => {
  const a = await w.friend();
  const id = await w.slice(a);
  await w.reach(a, id, 'done');
  await w.settle({ ms: 30_000 });
  await bridge.stop();
  check('204', (await a.call('DELETE', `/api/jobs/${a.request}`)).status === 204);
  await w.start();
  await until('the job goes', () => w.openJobs(a.request).length === 0, { ms: 40_000 });
});

scenario('4c', 'the file deleted while slicing', async () => {
  const a = await w.friend({ delay: 3000 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  const res = await a.call('DELETE', `/api/jobs/${a.request}/files/${a.file}`);
  check('deleted', res.status < 300, res);
  await until('the bridge ended it', () => w.bridgeRow(id)?.ended_at, { ms: 40_000 });
  check('no job', w.openJobs(a.request).length === 0);
});

scenario('4d', 'the request deleted while the bridge uploads the preview', async () => {
  const a = await w.friend();
  const gate = proxy.gate((m, p) => m === 'PUT' && p.includes('/slicings/'));
  await w.slice(a);
  await met(gate);
  await until('the job is there', () => w.openJobs(a.request).length === 1, { ms: 40_000 });
  check('204', (await a.call('DELETE', `/api/jobs/${a.request}`)).status === 204);
  await until('the job goes', () => w.openJobs(a.request).length === 0, { ms: 40_000 });
  gate.open();
});

scenario(
  '5a',
  'sliced again with the first job on hold: replaced, in its place',
  async () => {
    const [a, b] = [await w.friend(), await w.friend()];
    const first = await w.slice(a);
    const one = await w.reach(a, first, 'done');
    const other = await w.slice(b);
    await w.reach(b, other, 'done');
    const place = w.jobs().find((j) => j.id === one.job_id).queue_position;
    const second = await w.slice(a);
    const two = await w.reach(a, second, 'done');
    const open = w.openJobs(a.request);
    check(
      'one job, the new one',
      open.length === 1 && open[0].id === two.job_id && two.job_id !== one.job_id,
      open,
    );
    check('in the place of the old one', open[0].queue_position === place, [open[0].queue_position, place]);
    check('the first is superseded', w.row(first).superseded === 1);
  },
  { basic: true },
);

scenario(
  '5b',
  'sliced again with the first job released (waiting for the plate)',
  async () => {
    const a = await w.friend();
    const first = await w.slice(a);
    const one = await w.reach(a, first, 'done');
    const res = await w.release(one.job_id);
    check('released', res.status === 200 && res.body.on_hold === false, res.body);
    await sleep(500);
    const before = w.jobs().find((j) => j.id === one.job_id);
    const again = await w.ask(a);
    if (again.status === 202) {
      const row = await w.reach(a, again.body.id, 'done', 'failed');
      check('refused already_released', row.error?.code === 'already_released', row);
      w.note = `202, then failed ${row.error?.code}`;
    } else w.note = `refused by the app: ${again.status}`;
    const after = w.jobs().find((j) => j.id === one.job_id);
    check('the released job is untouched', JSON.stringify(after) === JSON.stringify(before), [before, after]);
    check('one job', w.openJobs(a.request).length === 1);
    const gone = await w.discard(a, first);
    await sleep(1000);
    check(
      'a discard leaves the released job',
      w.jobs().some((j) => j.id === one.job_id && j.on_hold === 0),
      gone.status,
    );
    await bridge.ok('POST', `/api/jobs/${one.job_id}/hold`);
    await bridge.ok('DELETE', `/api/jobs/${one.job_id}`);
  },
  { ignore: /its job \d+ is not at the bridge/ },
);

scenario('5c', 'the first job released while the second slicing runs', async () => {
  const a = await w.friend({ delay: 2500 });
  const first = await w.slice(a);
  const one = await w.reach(a, first, 'done');
  const second = await w.slice(a);
  await w.reach(a, second, 'slicing');
  check('released', (await w.release(one.job_id)).status === 200);
  const before = w.jobs().find((j) => j.id === one.job_id);
  const two = await w.reach(a, second, 'done', 'failed');
  check('failed already_released', two.error?.code === 'already_released', two);
  check(
    'the released job is untouched',
    JSON.stringify(w.jobs().find((j) => j.id === one.job_id)) === JSON.stringify(before),
  );
  check('one job', w.openJobs(a.request).length === 1, w.openJobs(a.request));
  check('the first is still the result', w.row(first).superseded === 0 && w.row(first).status === 'done');
  await bridge.ok('POST', `/api/jobs/${one.job_id}/hold`);
  await w.discard(a, first);
  await until('on hold again the discard deletes it', () => w.openJobs(a.request).length === 0, {
    ms: 40_000,
  });
});

scenario('5d', 'the first job prints: a start and a discard leave it alone', async () => {
  const a = await w.friend();
  const first = await w.slice(a);
  const one = await w.reach(a, first, 'done');
  await w.settle({ ms: 30_000 });
  check('released', (await w.release(one.job_id)).status === 200);
  const plate = await bridge.call('POST', '/api/plate/confirm', {});
  check('plate confirmed', plate.status === 200, plate.body);
  await until(
    'it prints',
    () => ['STARTING', 'PRINTING'].includes(w.jobs().find((j) => j.id === one.job_id).status),
    { ms: 20_000 },
  );
  await sleep(1500);
  const again = await w.ask(a);
  w.note = `start while printing: ${again.status}`;
  if (again.status === 202)
    check('refused', (await w.reach(a, again.body.id, 'done', 'failed')).error?.code === 'already_released');
  const gone = await admin.call('POST', `/api/slicing/${first}/discard`);
  await sleep(1500);
  const job = w.jobs().find((j) => j.id === one.job_id);
  check('it still prints after a discard', ['STARTING', 'PRINTING'].includes(job?.status), [
    gone.status,
    job,
  ]);
  await bridge.call('POST', `/api/jobs/${one.job_id}/cancel`);
  await until('it ended', () => w.openJobs(a.request).length === 0, { ms: 20_000 });
});

scenario('5e', 'the second slicing discarded when its job had replaced the first', async () => {
  const a = await w.friend();
  const first = await w.slice(a);
  const one = await w.reach(a, first, 'done');
  const gate = proxy.gate((m, p) => m === 'PUT' && p.includes('/slicings/'));
  const second = await w.slice(a);
  await met(gate);
  check('200', (await w.discard(a, second)).status === 200);
  gate.open();
  await w.settle({ ms: 30_000 });
  const row = await w.see(a, first);
  w.note = `first in the app: ${row.status}, current ${row.current}, job ${row.job_id}; jobs at the bridge: ${w.openJobs(a.request).length}`;
  check(
    'the app does not name a job that is gone',
    !(row.current && !w.jobs().some((j) => j.id === one.job_id)),
  );
});

scenario('5f', 'an admin’s own job of the same file on hold, then the friend slices', async () => {
  const a = await w.friend();
  const res = await adminSlices(a);
  check('the admin slices', res.status === 202 || res.status === 201 || res.status === 200, res);
  const his = await until('the admin’s job', () => w.openJobs(a.request)[0], { ms: 40_000 });
  await until('ended', () => bridge.rows('SELECT id FROM slicings WHERE ended_at IS NULL').length === 0);
  const row = await w.reach(a, await w.slice(a), 'done', 'failed');
  const open = w.openJobs(a.request);
  w.note = `${row.status} ${row.error?.code ?? ''}, ${open.some((j) => j.id === his.id) ? 'the admin’s job stays' : `the admin’s job ${his.id} was deleted for ${open.map((j) => j.id)}`}`;
  check('one job', open.length === 1, open);
  check('refused, the admin’s job stays', row.error?.code === 'sliced_by_admin' && open[0]?.id === his.id, [
    row.status,
    row.error,
  ]);
});

scenario('5h', 'the friend’s slicing waits while the admin slices the same file', async () => {
  const a = await w.friend({ delay: 2500 });
  const res = await adminSlices(a);
  check('the admin slices', res.status < 300, res);
  const id = await w.slice(a);
  await w.reach(a, id, 'waiting');
  const his = await until('the admin’s job', () => w.openJobs(a.request)[0], { ms: 40_000 });
  const row = await w.reach(a, id, 'done', 'failed');
  const open = w.openJobs(a.request);
  w.note = `${row.status} ${row.error?.code ?? ''}, ${open.some((j) => j.id === his.id) ? `the admin’s job stays, open: ${open.map((j) => j.id)}` : `the admin’s job ${his.id} was deleted for ${open.map((j) => j.id)}`}`;
  check(
    'refused, the admin’s job stays alone',
    row.error?.code === 'sliced_by_admin' && open.length === 1 && open[0].id === his.id,
    [row.status, row.error, open],
  );
});

scenario('5i', 'the admin slices what the friend sliced: replaced, and the app knows', async () => {
  const a = await w.friend();
  const first = await w.slice(a);
  const one = await w.reach(a, first, 'done');
  const res = await adminSlices(a, one.job_id);
  check('the admin slices', res.status < 300, res);
  await until('the friend’s job is replaced', () => !w.jobs().some((j) => j.id === one.job_id), {
    ms: 40_000,
  });
  await w.settle({ ms: 30_000 });
  check('one job', w.openJobs(a.request).length === 1, w.openJobs(a.request));
  check('the friend’s result is gone', w.row(first).superseded === 1, w.row(first).superseded);
});

scenario('5j', 'sliced again when the ended job was queued again: replaced', async () => {
  const a = await w.friend();
  const first = await w.slice(a);
  const one = await w.reach(a, first, 'done');
  await w.settle({ ms: 30_000 });
  check('released', (await w.release(one.job_id)).status === 200);
  await bridge.ok('POST', '/api/plate/confirm', {});
  await until(
    'it prints',
    () => ['STARTING', 'PRINTING'].includes(w.jobs().find((j) => j.id === one.job_id).status),
    { ms: 20_000 },
  );
  await bridge.ok('POST', `/api/jobs/${one.job_id}/cancel`);
  await until('it ended', () => w.openJobs(a.request).length === 0, { ms: 20_000 });
  const again = await bridge.ok('POST', `/api/jobs/${one.job_id}/requeue`);
  check(
    'queued again on hold',
    w
      .openJobs(a.request)
      .map((j) => j.id)
      .join() === String(again.id),
    w.openJobs(a.request),
  );
  // The app hears of the end first: until then the request prints for it, and it refuses to slice.
  await w.settle({ ms: 30_000 });
  const two = await w.reach(a, await w.slice(a), 'done', 'failed');
  const open = w.openJobs(a.request);
  check('one job, the new one', open.length === 1 && open[0].id === two.job_id, [
    two.status,
    two.error,
    open,
  ]);
});

scenario('5g', 'an owner without slicing.own and an admin’s slicing of their request', async () => {
  const a = await w.friend();
  await without(a);
  const id = await w.slice(admin, { request: a.request, file: a.file });
  await w.reach(admin, id, 'done');
  const res = await w.discard(a, id);
  w.note = `discard by the owner: ${res.status}`;
  await sleep(800);
  check('refused', res.status === 403, res);
  const cancel = await w.cancel(a, id);
  check('cancel refused', cancel.status === 403, cancel.status);
  check('the owner still opens it', (await w.see(a, id)).status === 'done');
  check('the admin’s job stays', w.openJobs(a.request).length === 1);
  check('the admin discards', (await w.discard(admin, id)).status === 200);
  await until('the job goes', () => w.openJobs(a.request).length === 0, { ms: 40_000 });
});

scenario('6a', 'the bridge restarted (SIGTERM) while slicing', async () => {
  const a = await w.friend({ delay: 5000 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  await bridge.stop();
  await w.start();
  const row = await w.reach(a, id, 'failed', 'done');
  w.note = `ends ${row.status} ${row.error?.code}`;
  check('interrupted', row.error?.code === 'interrupted', row.error);
  check('no job', w.openJobs(a.request).length === 0);
  check('may start again', (await w.ask(a)).status === 202);
});

scenario('6b', 'a power cut while slicing', async () => {
  const a = await w.friend({ delay: 5000 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  await bridge.kill();
  await w.start();
  const row = await w.reach(a, id, 'failed', 'done');
  w.note = `ends ${row.status} ${row.error?.code}`;
  check('no job', w.openJobs(a.request).length === 0);
});

scenario('6c', 'a power cut while waiting: the line is lost, the app starts it again', async () => {
  const [a, b] = [await w.friend({ delay: 5000 }), await w.friend()];
  const first = await w.slice(a);
  await w.reach(a, first, 'slicing');
  const id = await w.slice(b);
  await w.reach(b, id, 'waiting');
  await bridge.kill();
  await w.start();
  check('the waiting one gets done', (await w.reach(b, id, 'done', 'failed')).status === 'done', w.row(id));
  await w.reach(a, first, 'failed');
  check('one job', w.openJobs(b.request).length === 1);
});

scenario(
  '6d',
  'a power cut between the job and the end of its slicing',
  async () => {
    const a = await w.friend({ size: [240, 240, 250] });
    const id = await w.slice(a);
    let hit = null;
    const end = Date.now() + 15_000;
    while (!hit && Date.now() < end) {
      const row = w.bridgeRow(id);
      if (row?.status === 'importing' && row.imported_job_id !== null) hit = row;
      else if (row?.ended_at) break;
      else await new Promise((done) => setImmediate(done));
    }
    await bridge.kill();
    w.note = hit ? 'cut in the gap' : 'gap missed';
    check('hit the gap', hit !== null);
    const left = w.openJobs(a.request);
    await w.start();
    const row = await w.reach(a, id, 'done', 'failed');
    check('done with its job', row.status === 'done' && row.job_id === left[0]?.id, row);
    check('one job', w.openJobs(a.request).length === 1, w.openJobs(a.request));
  },
  { onlyNewBridge: true },
);

scenario('6e', 'restart after a discard the bridge had not finished', async () => {
  const a = await w.friend({ delay: 5000 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  await bridge.kill();
  check('200', (await w.discard(a, id)).status === 200);
  check('the limit holds while nobody knows', (await w.ask(a)).status !== 202);
  await w.start();
  await w.settle({ ms: 30_000 });
  check('no job', w.openJobs(a.request).length === 0);
  check('may start again', (await w.ask(a)).status === 202);
});

scenario('7a', 'the permission taken away while slicing', async () => {
  const a = await w.friend({ delay: 4000 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  await without(a);
  check('cancelled in the app', w.row(id).status === 'cancelled', w.row(id).status);
  await until('the bridge ended it', () => w.bridgeRow(id)?.ended_at, { ms: 40_000 });
  check('cancelled at the bridge', w.bridgeRow(id).status === 'cancelled', w.bridgeRow(id).status);
  check('no job', w.openJobs(a.request).length === 0);
  check('no new one', (await w.ask(a)).status === 403);
});

scenario(
  '7b',
  'the permission taken away while waiting and the bridge is cut off, then a restart',
  async () => {
    const [a, b] = [await w.friend({ delay: 3000 }), await w.friend()];
    const first = await w.slice(a);
    await w.reach(a, first, 'slicing');
    const id = await w.slice(b);
    await w.reach(b, id, 'waiting');
    await bridge.kill();
    await without(b);
    await w.start();
    await sleep(1500);
    check('cancelled', w.row(id).status === 'cancelled', w.row(id).status);
    check('never begun', w.bridgeRow(id) === null);
  },
);

scenario('7c', 'the account deleted while slicing', async () => {
  const a = await w.friend({ delay: 3000 });
  const id = await w.slice(a);
  await w.reach(a, id, 'slicing');
  const res = await admin.call('DELETE', `/api/admin/users/${a.id}`);
  check('204', res.status === 204, res);
  await until('the bridge ended it', () => w.bridgeRow(id)?.ended_at, { ms: 40_000 });
  check('no job', w.openJobs(a.request).length === 0);
});

const beganAt = (request) =>
  bridge.rows('SELECT rowid AS n, created_at FROM slicings WHERE request_id = ?', request)[0];

scenario(
  '8a',
  'an admin refused while one of the line runs goes next',
  async () => {
    const [a, b, c] = [await w.friend({ delay: 4000 }), await w.friend(), await w.friend()];
    const first = await w.slice(a);
    await w.reach(a, first, 'slicing');
    const second = await w.slice(b);
    await w.reach(b, second, 'waiting');
    check('409', (await adminSlices(c)).status === 409);
    await w.reach(a, first, 'done');
    await sleep(4000);
    check('the line holds back', (await w.see(b, second)).status === 'waiting', w.row(second).status);
    const res = await adminSlices(c);
    check('the admin starts', res.status < 300, res);
    await w.reach(b, second, 'done');
    check(
      'in this order',
      beganAt(a.request).n < beganAt(c.request).n && beganAt(c.request).n < beganAt(b.request).n,
    );
  },
  { onlyNewBridge: true },
);

scenario(
  '8b',
  'the admin never comes back: the line goes on after two minutes',
  async () => {
    const [a, b, c] = [await w.friend({ delay: 3000 }), await w.friend(), await w.friend()];
    const first = await w.slice(a);
    await w.reach(a, first, 'slicing');
    const second = await w.slice(b);
    await w.reach(b, second, 'waiting');
    check('409', (await adminSlices(c)).status === 409);
    await w.reach(a, first, 'done');
    const from = Date.now();
    await until('the second begins', () => w.bridgeRow(second), { ms: 180_000, every: 500 });
    w.note = `held back ${Math.round((Date.now() - from) / 1000)} s`;
    await w.reach(b, second, 'done');
  },
  { onlyNewBridge: true },
);

const BLACK = { kind: 'spool', spool_id: 7 };
const RED = { kind: 'material', material: 'PETG', color_hex: '#FF0000' };

scenario('9a', 'a project in two colours: a filament for each, the preview and the job', async () => {
  const a = await w.friend();
  await w.project(a, 'two-colours.3mf');
  const filaments = [
    { colour: 1, filament: BLACK },
    { colour: 2, filament: RED },
  ];
  const id = await w.slice(a, { filaments });
  const row = await w.reach(a, id, 'done', 'failed');
  check('done with a job', row.status === 'done' && row.job_id !== null, row);
  const used = row.filaments ?? row.result?.filaments ?? [];
  check('both filaments by their colours', used.map((f) => f.colours?.join()).join('|') === '1|2', used);
  check('the spool and the material', used[0]?.spool_id === 7 && used[1]?.color_hex === '#FF0000', used);
  check(
    'grams, some of them purged',
    used.every((f) => f.grams > 0 && f.purged_grams > 0),
    used,
  );
  const preview = await a.call('GET', `/api/slicing/${id}/preview`);
  const head = preview.status === 200 ? gunzipSync(preview.body).subarray(0, 3).toString() : preview.status;
  check('the preview opens', head === 'BLP', head);
  const job = await bridge.ok('GET', `/api/jobs/${row.job_id}`);
  check('two filaments in the job', job.filaments?.length === 2, job.filaments);
});

scenario('9b', 'two plates of a project beside each other; one sliced again, one discarded', async () => {
  const a = await w.friend();
  await w.project(a, 'plates.3mf');
  const missing = await w.ask(a);
  if (missing.status === 202) {
    const row = await w.reach(a, missing.body.id, 'done', 'failed');
    check('no plate named: plate_missing', row.error?.code === 'plate_missing', row);
  } else w.note = `no plate named: ${missing.status}`;
  const one = await w.reach(a, await w.slice(a, { plate: 1 }), 'done', 'failed');
  const firstTwo = await w.slice(a, { plate: 2 });
  const two = await w.reach(a, firstTwo, 'done', 'failed');
  const ids = () =>
    w
      .openJobs(a.request)
      .map((j) => j.id)
      .sort((x, y) => x - y)
      .join();
  check('a job for each plate', ids() === `${one.job_id},${two.job_id}`, [ids(), one.error, two.error]);
  const again = await w.reach(a, await w.slice(a, { plate: 2 }), 'done', 'failed');
  check('only plate 2 is replaced', ids() === `${one.job_id},${again.job_id}`, [ids(), again.error]);
  check('its first result is superseded', w.row(firstTwo).superseded === 1);
  check('the one of plate 1 is not', w.row(one.id).superseded === 0);
  check('200', (await w.discard(a, one.id)).status === 200);
  await until('the job of plate 1 goes', () => ids() === String(again.job_id), { ms: 40_000 });
});

scenario('9c', 'an admin’s job of plate 1: the friend gets plate 2, and plate 1 is refused', async () => {
  const a = await w.friend();
  await w.project(a, 'plates.3mf');
  const res = await adminSlices(a, undefined, 1);
  check('the admin slices', res.status < 300, res);
  const his = await until('the admin’s job', () => w.openJobs(a.request)[0], { ms: 40_000 });
  await until('ended', () => bridge.rows('SELECT id FROM slicings WHERE ended_at IS NULL').length === 0);
  const two = await w.reach(a, await w.slice(a, { plate: 2 }), 'done', 'failed');
  check('plate 2 is done', two.status === 'done', two.error);
  const asked = await w.ask(a, { plate: 1 });
  const row = asked.status === 202 ? await w.reach(a, asked.body.id, 'done', 'failed') : null;
  w.note = row ? `202, then ${row.status} ${row.error?.code}` : `refused by the app: ${asked.status}`;
  check('plate 1 is refused', asked.status === 409 || row?.error?.code === 'sliced_by_admin', [asked, row]);
  const open = w.openJobs(a.request).map((j) => j.id);
  check('both jobs stay', open.length === 2 && open.includes(his.id) && open.includes(two.job_id), open);
});

scenario(
  '10a',
  'several copies in one job; too many leave it alone and say how many fit',
  async () => {
    const a = await w.friend({ size: [40, 30, 10] });
    const { body: catalog } = await a.call('GET', '/api/slicing/catalog');
    check('the app offers copies', catalog.max_copies === 100, catalog.max_copies);
    const four = await w.reach(a, await w.slice(a, { copies: 4 }), 'done', 'failed');
    check('four are done', four.status === 'done' && four.copies === 4, [
      four.status,
      four.copies,
      four.error,
    ]);
    const jobs = () => w.openJobs(a.request).map((j) => j.id);
    check('one job', jobs().join() === String(four.job_id), jobs());
    const many = await w.reach(a, await w.slice(a, { copies: 100 }), 'done', 'failed');
    check('a hundred do not fit', many.error?.code === 'copies_do_not_fit', many);
    check('how many do', /^\d+ of 100$/.test(many.error?.detail ?? ''), many.error);
    w.note = many.error?.message ?? '';
    check('the job of the four stays', jobs().join() === String(four.job_id), jobs());
    check('101 are refused', (await w.ask(a, { copies: 101 })).status === 400);
  },
  { onlyNewBridge: true },
);

scenario(
  '10b',
  'a plate with several objects twice in one job',
  async () => {
    const a = await w.friend();
    await w.project(a, 'plates.3mf');
    const two = await w.reach(a, await w.slice(a, { plate: 2, copies: 2 }), 'done', 'failed');
    check('done', two.status === 'done' && two.copies === 2, [two.status, two.copies, two.error]);
    check('one job', w.openJobs(a.request).length === 1, w.openJobs(a.request));
    check('no warning about the layout', two.warnings.length === 0, two.warnings);
  },
  { onlyNewBridge: true },
);

scenario(
  '10c',
  'several STLs of a request in one job, each as often as asked',
  async () => {
    const a = await w.friend({ size: [40, 30, 10] });
    const { body: catalog } = await a.call('GET', '/api/slicing/catalog');
    check('the app offers several models', catalog.max_models === 16, catalog.max_models);
    const tower = await w.upload(a, a.request, { name: 'tower.stl', size: [20, 20, 60] });
    const others = [{ file_id: tower, copies: 3 }];
    const five = await w.reach(
      a,
      await w.slice(a, { copies: 2, others, rotate: { x: 90, y: 0, z: 0 } }),
      'done',
      'failed',
    );
    check('done', five.status === 'done' && five.copies === 2, [five.status, five.error]);
    check(
      'the app names the other one',
      JSON.stringify(five.others) === JSON.stringify([{ file_id: tower, filename: 'tower.stl', copies: 3 }]),
      five.others,
    );
    const jobs = () => w.openJobs(a.request).map((j) => j.id);
    check('one job', jobs().join() === String(five.job_id), jobs());
    const [{ objects_json: objects }] = bridge.rows(
      'SELECT objects_json FROM jobs WHERE id = ?',
      five.job_id,
    );
    check('of five pieces', JSON.parse(objects).length === 5, objects);
    const many = await w.reach(
      a,
      await w.slice(a, { copies: 50, others: [{ file_id: tower, copies: 50 }] }),
      'done',
      'failed',
    );
    check('a hundred do not fit', many.error?.code === 'copies_do_not_fit', many);
    check('how many do', /^\d+ of 100 pieces$/.test(many.error?.detail ?? ''), many.error);
    w.note = many.error?.message ?? '';
    check('the job of the five stays', jobs().join() === String(five.job_id), jobs());
    const refused = async (options) => (await w.ask(a, options)).status;
    check('itself is refused', (await refused({ others: [{ file_id: a.file, copies: 1 }] })) === 400);
    check('101 pieces are refused', (await refused({ copies: 98, others })) === 400);
    const b = await w.friend();
    check(
      "another request's is refused",
      (await refused({ others: [{ file_id: b.file, copies: 1 }] })) === 400,
    );
    await w.project(a, 'plates.3mf');
    check('beside a project is refused', (await refused({ plate: 1, others })) === 400);
  },
  { onlyNewBridge: true },
);

const wanted = args.only?.split(',');
const list = scenarios.filter((s) =>
  wanted ? wanted.includes(s.id) : (!args.basic || s.basic) && !(s.onlyNewBridge && args['old-bridge']),
);
for (const s of list) {
  problems = [];
  w.note = '';
  const started = Date.now();
  try {
    if (!bridge.child) await w.start();
    await w.catalog(); // the channel is up
    await Promise.race([
      s.run(),
      sleep(240_000).then(() => {
        throw new Error('longer than 240 s');
      }),
    ]);
  } catch (error) {
    problems.push(`stopped: ${error.stack.split('\n').slice(0, 5).join(' | ')}`);
  }
  proxy.openAll();
  proxy.delay = () => 0;
  proxy.channel = true;
  proxy.offline = false;
  if (!bridge.child) await w.start().catch((error) => problems.push(`start: ${error.message}`));
  for (const end of bridge.exits.splice(0))
    if (!end.asked) problems.push(`the bridge ended by itself: ${JSON.stringify(end)}`);
  const quiet = await w.settle({ cleanup: !args['old-bridge'] });
  if (!quiet) problems.push('the two sides did not come to rest within 90 s');
  // What one scenario left behind is not the next one's.
  const differ = w
    .compare({ cleanupLeft: args['old-bridge'] })
    .filter((line) => !s.ignore?.test(line) && !known.has(line));
  for (const line of differ) known.add(line);
  const ok = problems.length === 0 && differ.length === 0;
  results.push({
    id: s.id,
    title: s.title,
    ok,
    note: w.note,
    problems,
    differ,
    seconds: (Date.now() - started) / 1000,
  });
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${s.id.padEnd(3)} ${s.title}${w.note ? ` [${w.note}]` : ''} (${((Date.now() - started) / 1000).toFixed(1)} s)`,
  );
  for (const line of [...problems, ...differ.map((d) => `differs: ${d}`)]) console.log(`       ${line}`);
}
writeFileSync(join(w.logDir, 'results.json'), JSON.stringify(results, null, 2));
console.log(`${results.filter((r) => r.ok).length} of ${results.length} agree; logs and data: ${w.logDir}`);
await w.stop();
process.exit(results.every((r) => r.ok) ? 0 : 1);
