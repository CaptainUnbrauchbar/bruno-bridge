// Slices made-up 3MF projects on the home server with this checkout's wrapper `slice`, beside the installed one, and
// says how long each takes and how much memory. Run by hand before a release that changes the wrapper or the clean copy:
//
//   node --no-warnings scripts/slicer-trial/run.mjs <ssh target> [--triangles 1500000] [--read <folder>]
//
// `--read`: the projects in that folder, such as ones made to hold the bridge up, are only read, all in one unit with
// the limits and the hardening of the bridge's own (this checkout's template), and once more in one too small for it.
//
// Everything goes into one new folder on the server, which is removed again, also after a failure. The installed
// wrapper, the bridge's service, its work folder and its data are not touched: OrcaSlicer, the base presets and the
// packages of the running release are only read. `server.py` looks before every step and stops when the printer prints
// or the bridge slices. Needs `sudo` without a password there.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { boxStl, turnStl } from '../../src/services/slicing/stl.ts';
import { EXAMPLE_PROJECTS } from '../../src/shared/example-projects.ts';
import { writeLargeProject } from './large.mjs';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { triangles: { type: 'string', default: '1500000' }, read: { type: 'string' } },
});
const [target] = positionals;
if (!target || target.startsWith('-')) {
  console.error('usage: node --no-warnings scripts/slicer-trial/run.mjs <ssh target> [--triangles <n>]');
  process.exit(1);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SSH = ['-o', 'BatchMode=yes', target];
const ssh = (command, options) => execFileSync('ssh', [...SSH, command], { encoding: 'utf8', ...options });

/** A corner of a box: three legs of different length, as an ASCII STL. */
function wedgeStl([x, y, z]) {
  const corners = [
    [0, 0, 0],
    [x, 0, 0],
    [0, y, 0],
    [0, 0, z],
  ];
  const facets = [
    [0, 2, 1],
    [0, 1, 3],
    [0, 3, 2],
    [1, 2, 3],
  ].map(
    (facet) =>
      `facet normal 0 0 0\nouter loop\n${facet.map((corner) => `vertex ${corners[corner].join(' ')}`).join('\n')}\nendloop\nendfacet`,
  );
  return `solid a wedge\n${facets.join('\n')}\nendsolid a wedge\n`;
}

const folder = mkdtempSync(join(tmpdir(), 'bruno-slicer-trial-'));
let there = null;
let code = 1;
try {
  mkdirSync(join(folder, 'projects'));
  for (const { name, bytes } of EXAMPLE_PROJECTS)
    if (['two-colours.3mf', 'painted.3mf', 'plates.3mf'].includes(name))
      writeFileSync(join(folder, 'projects', name), bytes());
  const large = join(folder, 'projects', 'large.3mf');
  const triangles = await writeLargeProject(large, Number(args.triangles));
  console.log(`large.3mf: ${triangles} triangles, ${(statSync(large).size / 1e6).toFixed(1)} MB`);

  // Several STLs on one plate, and a wedge with no two sides alike, whose copy the bridge has turned: `server.py` has
  // OrcaSlicer turn the other one and compares.
  const stls = join(folder, 'stls');
  mkdirSync(stls);
  writeFileSync(join(stls, 'bar.stl'), boxStl([40, 30, 10]));
  writeFileSync(join(stls, 'block.stl'), boxStl([60, 60, 20]));
  writeFileSync(join(stls, 'wedge.stl'), wedgeStl([70, 45, 25]));
  await turnStl(join(stls, 'wedge.stl'), join(stls, 'wedge-turned.stl'), { x: 90, y: -90, z: 30 });

  copyFileSync(
    join(root, 'deploy', 'ansible', 'roles', 'orcaslicer', 'files', 'slice'),
    join(folder, 'slice'),
  );
  copyFileSync(join(root, 'scripts', 'slicer-trial', 'server.py'), join(folder, 'server.py'));
  const bridge = join(folder, 'bridge');
  mkdirSync(join(folder, 'read'));
  if (args.read)
    for (const name of readdirSync(args.read).filter((entry) => entry.endsWith('.3mf')))
      copyFileSync(join(args.read, name), join(folder, 'read', name));
  copyFileSync(
    join(root, 'deploy', 'ansible', 'roles', 'bridge', 'templates', 'bridge.service.j2'),
    join(folder, 'bridge.service.j2'),
  );
  for (const part of [
    ['package.json'],
    ['src'],
    ['scripts', 'slicer-trial', 'clean.mjs'],
    ['scripts', 'slicer-trial', 'read.mjs'],
  ])
    cpSync(join(root, ...part), join(bridge, ...part), { recursive: true });
  const archive = execFileSync('tar', ['-cf', '-', '.'], { cwd: folder, maxBuffer: 512 * 1024 * 1024 });

  there = ssh('sudo -n mktemp -d /var/lib/bruno-slicer-trial-XXXXXXXX').trim();
  if (!/^\/var\/lib\/bruno-slicer-trial-\w{8}$/.test(there)) {
    const odd = there;
    there = null;
    throw new Error(`An odd folder on the server: ${odd}`);
  }
  ssh(`sudo -n tar -xf - --no-same-owner --no-same-permissions -C ${there}`, { input: archive });
  code =
    spawnSync('ssh', [...SSH, `sudo -n python3 -I -B ${there}/server.py`], { stdio: 'inherit' }).status ?? 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
  if (there) {
    ssh(`sudo -n systemctl stop 'bruno-slicer-*trial-*.service'; sudo -n rm -rf -- ${there}`);
    console.log(
      `left on the server: ${ssh('ls -d /var/lib/bruno-slicer-trial-* 2>/dev/null || true').trim() || 'nothing'}`,
    );
  }
}
process.exit(code);
