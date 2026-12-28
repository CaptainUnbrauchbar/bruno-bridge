// One world for the scenarios: both sides up, joined through the proxy, with helpers in the words of the feature, and
// the comparison of the two sides after each scenario.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXAMPLE_PROJECTS } from '../../src/shared/example-projects.ts';
import { startProxy } from './proxy.mjs';
import { createBridge, Person, sleep, startApp, stlBox, until } from './stack.mjs';

const OPEN = ['requested', 'waiting', 'fetching', 'slicing', 'importing'];
const plain = (rows) => rows.map((row) => ({ ...row }));

export async function createWorld({ appDir, bridgeDir, basePort = 5320 }) {
  const logDir = join(tmpdir(), 'bruno-slicing-e2e', `run-${Date.now()}`);
  mkdirSync(logDir, { recursive: true });
  const app = await startApp({ dir: appDir, port: basePort, logDir });
  const admin = await Person.signIn(app, 'Admin', '1234');
  const { token } = await admin.ok('POST', '/api/tokens', { name: 'Bridge', kind: 'bridge' });
  const proxy = await startProxy({ port: basePort + 1, target: app.url });
  const bridge = createBridge({
    dir: bridgeDir,
    port: basePort + 2,
    appUrl: proxy.url,
    appToken: token,
    dataDir: join(logDir, 'data'),
    logDir,
    env: { QUEUE_AUTOSTART: 'true' },
  });
  let people = 0;
  const w = { app, admin, proxy, bridge, logDir };

  w.catalog = () =>
    until(
      'the catalog is there',
      async () => {
        const res = await admin.call('GET', '/api/slicing/catalog');
        return res.status === 200 && res.body.connected !== false && res.body.available && res.body;
      },
      { ms: 120_000, every: 250 },
    );
  w.start = async (extra) => {
    await bridge.start(extra);
    await bridge.ok('PUT', '/api/plate/type', { type: 'textured_plate' });
    w.profile = (await w.catalog()).profiles[0].id;
  };
  await w.start();
  // The spool the friends slice for lies in the AMS, assigned as a person does it: a job waits for its chosen spool.
  await until(
    'PETG Black is in A2',
    async () => (await bridge.call('PUT', '/api/slots/0/1', { spool_id: 7 })).status === 200,
    { ms: 30_000, every: 500 },
  );

  /** A new person with `slicing.own`, a waiting request of theirs and a model whose slicing takes `delay` ms. */
  w.friend = async ({ delay = 0, size } = {}) => {
    const no = (people += 1);
    const user = await admin.ok('POST', '/api/admin/users', {
      name: `Friend ${no}`,
      pin: '4711',
      permissions: ['jobs.3d', 'slicing.own'],
    });
    const person = await Person.signIn(app, `Friend ${no}`, '4711');
    person.id = user.id;
    person.request = await w.request(person);
    person.file = await w.upload(person, person.request, { delay, size });
    return person;
  };
  w.request = async (person) =>
    (
      await person.ok('POST', '/api/jobs', {
        printer: '3d',
        title: `Clip of ${person.name}`,
        description: 'A clip.',
      })
    ).id;
  w.upload = async (person, request, { delay = 0, size, name = 'clip.stl', header } = {}) =>
    (
      await person.ok(
        'PUT',
        `/api/jobs/${request}/files?kind=model&name=${name}`,
        new Uint8Array(stlBox({ header: header ?? (delay ? `mock:delay=${delay}` : ''), size })),
      )
    ).id;
  /** One of the made-up 3MF projects in place of the person's STL, as their model from now on. */
  w.project = async (person, name) => {
    const { bytes } = EXAMPLE_PROJECTS.find((example) => example.name === name);
    const path = `/api/jobs/${person.request}/files?kind=model&name=${name}`;
    person.file = (await person.ok('PUT', path, new Uint8Array(bytes()))).id;
  };
  /** Asks for a slicing with the spool PETG Black, or with a filament per colour of a project; answers the call. */
  w.ask = (
    person,
    { request = person.request, file = person.file, filament, filaments, plate, copies, others, rotate } = {},
  ) =>
    person.call('POST', `/api/slicing/requests/${request}`, {
      file_id: file,
      profile_id: w.profile,
      ...(filaments ? { filaments } : { filament: filament ?? { kind: 'spool', spool_id: 7 } }),
      ...(plate === undefined ? {} : { plate }),
      ...(copies === undefined ? {} : { copies }),
      ...(others === undefined ? {} : { others }),
      ...(rotate === undefined ? {} : { rotate }),
    });
  w.slice = async (person, options) => {
    const res = await w.ask(person, options);
    if (res.status !== 202) throw new Error(`Start refused: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.id;
  };
  w.row = (id) => {
    const [row] = plain(app.rows('SELECT * FROM request_slicings WHERE id = ?', id));
    return row ?? null;
  };
  w.see = async (person, id) => (await person.call('GET', `/api/slicing/${id}`)).body;
  w.reach = (person, id, ...statuses) =>
    until(
      `${id} is ${statuses.join(' or ')} (last ${w.row(id)?.status} ${w.row(id)?.error_json ?? ''})`,
      async () => {
        const row = await w.see(person, id);
        return statuses.includes(row.status) && row;
      },
      { ms: 60_000 },
    );
  w.cancel = (person, id) => person.call('POST', `/api/slicing/${id}/cancel`);
  w.discard = (person, id) => person.call('POST', `/api/slicing/${id}/discard`);
  w.jobs = () =>
    plain(bridge.rows('SELECT id, request_id, status, on_hold, queue_position, file_path FROM jobs'));
  w.openJobs = (request) =>
    w
      .jobs()
      .filter((j) => j.request_id === request && !['COMPLETED', 'FAILED', 'CANCELLED'].includes(j.status));
  w.bridgeSlicings = () => plain(bridge.rows('SELECT * FROM slicings ORDER BY created_at'));
  w.bridgeRow = (appId) => w.bridgeSlicings().find((s) => s.app_slicing_id === appId) ?? null;
  w.cleanup = () => {
    try {
      return plain(app.rows('SELECT * FROM slicing_cleanup'));
    } catch {
      return []; // an app from before migration 0017
    }
  };
  /** Released as the panel does it: with the fingerprint of the pre-flight the person saw. */
  w.release = async (jobId) => {
    const job = await bridge.ok('GET', `/api/jobs/${jobId}`);
    return bridge.call('POST', `/api/jobs/${jobId}/release`, {
      preflight_fingerprint: job.preflight_fingerprint,
    });
  };
  w.previews = () => app.r2Keys().filter((key) => key.startsWith('slicings/'));

  /** Waits until nothing moves on either side. */
  w.settle = async ({ cleanup = true, ms = 90_000 } = {}) => {
    const quiet = () => {
      const open = app.rows(`SELECT id FROM request_slicings WHERE status IN (${OPEN.map((s) => `'${s}'`)})`);
      const running = bridge.rows(
        "SELECT id FROM slicings WHERE ended_at IS NULL OR (origin='app' AND reported_at IS NULL)",
      );
      const out = bridge.rows("SELECT seq FROM outbox WHERE state NOT IN ('delivered', 'expired')");
      return (
        open.length === 0 &&
        running.length === 0 &&
        out.length === 0 &&
        (!cleanup || w.cleanup().length === 0)
      );
    };
    let calm = 0;
    try {
      await until('both sides are quiet', () => (calm = quiet() ? calm + 1 : 0) >= 6, { ms, every: 100 });
    } catch {
      return false;
    }
    return true;
  };

  /** What does not fit between the app's rows, the bridge's jobs and the previews in R2; empty when all agrees. */
  w.compare = ({ cleanupLeft = false } = {}) => {
    const found = [];
    const rows = plain(app.rows('SELECT * FROM request_slicings'));
    const jobs = new Map(w.jobs().map((job) => [job.id, job]));
    const slicings = w.bridgeSlicings();
    const previews = new Set(w.previews());
    const current = new Map();
    for (const row of rows) {
      const key = `slicings/${row.id}.blp.gz`;
      const there = slicings.find((s) => s.app_slicing_id === row.id);
      const counts = row.status === 'done' && row.superseded === 0;
      if (OPEN.includes(row.status)) found.push(`app row ${row.id} still ${row.status}`);
      if (counts) {
        if (row.job_id === null || !jobs.has(row.job_id))
          found.push(`result ${row.id}: its job ${row.job_id} is not at the bridge`);
        if (row.preview_key && !previews.has(key)) found.push(`result ${row.id}: no preview in R2`);
        if (there && there.job_id !== row.job_id)
          found.push(`result ${row.id}: job ${row.job_id}, at the bridge ${there.job_id}`);
        const file = `${row.request_id}/${row.file_id}/${row.plate ?? 'only'}`;
        if (current.has(file)) found.push(`two current results for request/file/plate ${file}`);
        current.set(file, row);
      } else if (previews.has(key))
        found.push(`row ${row.id} (${row.status}, superseded ${row.superseded}): preview left in R2`);
    }
    for (const key of previews)
      if (!rows.some((row) => `slicings/${row.id}.blp.gz` === key))
        found.push(`preview without a row: ${key}`);
    const open = new Map();
    for (const job of jobs.values()) {
      const from = slicings.find((s) => (s.job_id ?? s.imported_job_id) === job.id);
      if (!from) continue;
      const ended = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.status);
      if (ended) continue;
      const file = `${from.request_id}/${from.file_id}/${from.plate ?? 'only'}`;
      if (from.origin === 'app') {
        if (job.status === 'QUEUED' && job.on_hold) {
          const row = rows.find((r) => r.id === from.app_slicing_id);
          if (!row) found.push(`job ${job.id} on hold: its slicing is not in the app`);
          else if (row.status !== 'done' || row.superseded)
            found.push(`job ${job.id} on hold: in the app ${row.status}, superseded ${row.superseded}`);
          else if (row.job_id !== job.id)
            found.push(`job ${job.id} on hold: the app names job ${row.job_id}`);
        }
        if (open.has(file))
          found.push(`two open jobs for request/file/plate ${file}: ${open.get(file)}, ${job.id}`);
      }
      open.set(file, job.id);
    }
    const queued = [...jobs.values()]
      .filter((j) => j.status === 'QUEUED')
      .map((j) => j.queue_position)
      .sort((a, b) => a - b);
    if (queued.some((position, i) => position !== i + 1)) found.push(`queue positions ${queued}`);
    // Files of jobs that are gone.
    const paths = new Set([...jobs.values()].map((j) => j.file_path.replaceAll('\\', '/')));
    const folder = [...paths][0]?.split('/').slice(0, -1).join('/');
    if (folder && existsSync(join(bridge.dataDir, folder)))
      for (const file of readdirSync(join(bridge.dataDir, folder)))
        if (file.endsWith('.3mf') && !paths.has(`${folder}/${file}`))
          found.push(`job file without a job: ${folder}/${file}`);
    if (!cleanupLeft)
      for (const row of w.cleanup()) found.push(`slicing_cleanup left: ${JSON.stringify(row)}`);
    for (const row of bridge.rows(
      "SELECT id, state, last_status, app_error_message FROM outbox WHERE state NOT IN ('delivered')",
    ))
      found.push(`outbox: ${JSON.stringify(row)}`);
    return found;
  };

  w.stop = async () => {
    if (bridge.child) await bridge.stop();
    bridge.closeReader();
    await proxy.stop();
    await app.stop();
  };
  return w;
}
export { sleep, until };
