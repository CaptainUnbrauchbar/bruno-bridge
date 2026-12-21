// Start and stop the publisher on the home server from the development machine, over SSH.
//
//   node control.ts deploy|start|stop|status|logs
//
// Reads SPIKE_SSH (the SSH target of the home server), SPIKE_WORKER (the Worker's address) and SPIKE_KEY from the
// environment or from .env next to this file (git ignores it). The publisher runs as a transient systemd unit
// (bruno-realtime-spike) from ~/realtime-spike as the SSH user; nothing outside that folder changes, and the unit is
// gone after stop. deploy copies publisher.ts with the package files, installs werift there and writes the
// publisher's .env (mode 600) with the Worker's address and the spike key – never the Realtime app's secret.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(here, '.env'))) process.loadEnvFile(join(here, '.env'));

const SSH = process.env['SPIKE_SSH'] ?? '';
const WORKER = process.env['SPIKE_WORKER'] ?? '';
const KEY = process.env['SPIKE_KEY'] ?? '';
const UNIT = 'bruno-realtime-spike';
const DIR = 'realtime-spike';

function need(...vars: [string, string][]): void {
  const missing = vars.filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) {
    console.error(`error: ${missing.join(', ')} missing (environment or .env)`);
    process.exit(2);
  }
}

function ssh(command: string, input?: string): number {
  const res = spawnSync('ssh', ['-o', 'BatchMode=yes', SSH, command], {
    stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'],
    ...(input === undefined ? {} : { input }),
  });
  return res.status ?? 1;
}

async function workerState(): Promise<void> {
  if (!WORKER || !KEY) return;
  const res = await fetch(WORKER + '/api/state', { headers: { 'X-Spike-Key': KEY } });
  console.log('worker:', res.status, await res.text());
}

const cmd = process.argv[2];
need(['SPIKE_SSH', SSH]);
switch (cmd) {
  case 'deploy': {
    need(['SPIKE_WORKER', WORKER], ['SPIKE_KEY', KEY]);
    if (ssh(`mkdir -p ~/${DIR}`) !== 0) process.exit(1);
    const files = ['publisher.ts', 'package.json', 'package-lock.json'].map((f) => join(here, f));
    const scp = spawnSync('scp', ['-q', '-o', 'BatchMode=yes', ...files, `${SSH}:${DIR}/`], {
      stdio: 'inherit',
    });
    if (scp.status !== 0) process.exit(1);
    const env = `SPIKE_WORKER=${WORKER}\nSPIKE_KEY=${KEY}\n`;
    if (ssh(`umask 077 && cat > ~/${DIR}/.env`, env) !== 0) process.exit(1);
    process.exit(
      ssh(`cd ~/${DIR} && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error`),
    );
    break;
  }
  case 'start':
    process.exit(
      ssh(
        `sudo systemd-run --unit=${UNIT} --uid="$(id -u)" --gid="$(id -g)" --working-directory="$HOME/${DIR}" ` +
          `-p EnvironmentFile="$HOME/${DIR}/.env" -p Restart=on-failure -p RestartSec=5 -p MemoryMax=400M ` +
          `-p Nice=5 /usr/bin/node publisher.ts`,
      ),
    );
    break;
  case 'stop':
    ssh(
      `sudo systemctl stop ${UNIT}; sudo systemctl reset-failed ${UNIT} 2>/dev/null; systemctl is-active ${UNIT} || true`,
    );
    await workerState();
    break;
  case 'status':
    ssh(`systemctl status --no-pager -n 5 ${UNIT} | cat`);
    await workerState();
    break;
  case 'logs':
    ssh(`sudo journalctl -u ${UNIT} -n ${process.argv[3] ?? '40'} --no-pager -o cat`);
    break;
  default:
    console.error('usage: node control.ts deploy|start|stop|status|logs [lines]');
    process.exit(2);
}
