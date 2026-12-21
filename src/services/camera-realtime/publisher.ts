// Runs the camera publisher (src/publisher/main.ts) as a child process while feeds are wanted (camera contract 1,
// section 3): started on the first wanted feed, told every change of the feeds, stopped when none is wanted. A child
// that ends while feeds are still wanted is started again after 5 s, doubling to 60 s; after the app refused the
// publication (no Realtime set up) after 10 minutes. Its state goes to `onState`, its log lines into the bridge's log.
// No Hono.

import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Logger } from '../../lib/log.ts';
import type { PublisherError } from '../../shared/camera-channel.ts';
import type { CameraQuality } from '../../shared/camera.ts';
import type { PublisherConfig, PublisherInbound, PublisherOutbound } from '../../publisher/protocol.ts';

export const PUBLISHER_TIMING = {
  firstRetryMs: 5_000,
  maxRetryMs: 60_000,
  refusedRetryMs: 10 * 60_000,
  /** A child that ran this long resets the pause. */
  stableMs: 60_000,
  /** A child that does not end this long after `stop` is killed. */
  stopGraceMs: 5_000,
} as const;

/** Exit code of a publisher the app refused. */
const EXIT_REFUSED = 3;

export type PublisherState = { publishing: boolean; feeds: CameraQuality[]; error: PublisherError | null };

/** The parts of a child process the control uses (tests inject a fake). */
export interface PublisherChild {
  send(message: PublisherInbound): boolean;
  on(event: 'message', listener: (message: PublisherOutbound) => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
  readonly connected: boolean;
}

export type PublisherControlDeps = {
  config: PublisherConfig;
  log: Logger;
  onState(state: PublisherState): void;
  spawn?: () => PublisherChild;
  now?: () => number;
};

export type PublisherControl = {
  /** The feeds to publish; empty stops the publisher. */
  setFeeds(feeds: CameraQuality[]): void;
  state(): PublisherState;
  close(): Promise<void>;
};

/** The publisher's entry: the `.ts` source in development, the compiled `.js` from `dist/`. */
export function publisherEntry(): string {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`../../publisher/main${ext}`, import.meta.url));
}

function defaultSpawn(): PublisherChild {
  // Its own process with an IPC channel (it logs over it; stderr goes to the journal for a crash). It inherits the
  // bridge's environment for PATH (ffmpeg) but reads none of it: its settings come in the `config` message.
  return fork(publisherEntry(), [], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    serialization: 'json',
  }) as ChildProcess as unknown as PublisherChild;
}

const IDLE: PublisherState = { publishing: false, feeds: [], error: null };

export function createPublisherControl(deps: PublisherControlDeps): PublisherControl {
  const spawn = deps.spawn ?? defaultSpawn;
  const now = deps.now ?? Date.now;
  const { log } = deps;

  let wanted: CameraQuality[] = [];
  let child: PublisherChild | null = null;
  let childStarted = 0;
  let current: PublisherState = IDLE;
  let failures = 0;
  let retryTimer: NodeJS.Timeout | null = null;
  let closed = false;
  let exited: Promise<void> = Promise.resolve();

  function setState(next: PublisherState): void {
    const same =
      next.publishing === current.publishing &&
      next.error === current.error &&
      next.feeds.join() === current.feeds.join();
    current = next;
    if (!same) deps.onState(next);
  }

  function start(): void {
    if (closed || child || retryTimer || wanted.length === 0) return;
    const proc = spawn();
    child = proc;
    childStarted = now();
    let resolveExit: () => void = () => {};
    exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    proc.on('message', (message) => {
      if (child !== proc) return;
      if (message.type === 'state') {
        setState({ publishing: message.publishing, feeds: message.feeds, error: message.error });
      } else if (message.type === 'log') {
        log[message.level](message.msg, message.fields);
      }
    });
    proc.on('exit', (code) => {
      resolveExit();
      if (child !== proc) return;
      child = null;
      const refused = code === EXIT_REFUSED;
      setState({
        publishing: false,
        feeds: [],
        error: code === 0 ? null : refused ? 'app_refused' : (current.error ?? 'crashed'),
      });
      if (closed || wanted.length === 0) return;
      if (now() - childStarted >= PUBLISHER_TIMING.stableMs) failures = 0;
      failures += 1;
      const delay = refused
        ? PUBLISHER_TIMING.refusedRetryMs
        : Math.min(PUBLISHER_TIMING.firstRetryMs * 2 ** (failures - 1), PUBLISHER_TIMING.maxRetryMs);
      log.info('The camera publisher ended; starting a new one later', { code, delay_ms: delay });
      retryTimer = setTimeout(() => {
        retryTimer = null;
        start();
      }, delay);
      retryTimer.unref();
    });
    proc.send({ type: 'config', config: deps.config });
    proc.send({ type: 'feeds', feeds: wanted });
    log.info('The camera publisher starts', { feeds: wanted });
  }

  function stop(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    failures = 0;
    const proc = child;
    if (!proc) return;
    // From here on it is the old one: a new publisher may start while it ends (it removes only its own publication).
    child = null;
    setState(IDLE);
    if (proc.connected) proc.send({ type: 'stop' });
    else proc.kill('SIGTERM');
    const kill = setTimeout(() => proc.kill('SIGKILL'), PUBLISHER_TIMING.stopGraceMs);
    kill.unref();
    void exited.then(() => clearTimeout(kill));
    log.info('The camera publisher stops');
  }

  return {
    setFeeds(feeds) {
      const next = [...new Set(feeds)].sort();
      if (next.join() === wanted.join()) return;
      wanted = next;
      if (wanted.length === 0) return stop();
      if (child?.connected) child.send({ type: 'feeds', feeds: wanted });
      else start();
    },
    state: () => current,
    async close() {
      closed = true;
      wanted = [];
      stop();
      await exited;
    },
  };
}
