// Reads projects as the bridge does, in its process for a stranger's file, and says for each how it ended, how long it
// took and how long this process stood still meanwhile. Run by `server.py` in a unit like the bridge's.
//   node read.mjs <folder to write in> <project.3mf> …
import { readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { copyInProcess } from '../../src/services/slicing/project/process.ts';

const [, , folder, ...projects] = process.argv;
/** Nice and OOM score of the reading process, seen from here; the highest memory it took. */
const seen = { nice: null, oom: null, rssMb: 0 };
const look = setInterval(() => {
  try {
    const child = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')
      .trim()
      .split(' ')[0];
    if (!child) return;
    seen.nice = readFileSync(`/proc/${child}/stat`, 'utf8').split(') ')[1].split(' ')[16];
    seen.oom = readFileSync(`/proc/${child}/oom_score_adj`, 'utf8').trim();
    const rss = /VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${child}/status`, 'utf8'));
    seen.rssMb = Math.max(seen.rssMb, Math.round(Number(rss?.[1] ?? 0) / 1024));
  } catch {
    // It has just ended.
  }
}, 20);

for (const from of projects) {
  Object.assign(seen, { nice: null, oom: null, rssMb: 0 });
  const to = join(folder, 'model.3mf');
  rmSync(to, { force: true });
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const started = performance.now();
  let end;
  try {
    const copy = await copyInProcess({
      from,
      to,
      plate: null,
      filaments: [null],
      orient: false,
      turn: { x: 0, y: 0, z: 0 },
    });
    end = `ok, ${copy.printed} objects, ${(statSync(to).size / 1e6).toFixed(1)} MB`;
  } catch (error) {
    end = `${error.code ?? 'ERROR'}: ${error.detail ?? error.message}`;
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  delay.disable();
  console.log(
    `${basename(from)}: ${seconds} s, stood still at most ${Math.round(delay.max / 1e6)} ms, ` +
      `reader ${seen.rssMb} MB nice ${seen.nice} oom_score_adj ${seen.oom}; ${end}`,
  );
}
clearInterval(look);
