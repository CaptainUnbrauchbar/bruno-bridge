// SPDX-License-Identifier: MIT
/**
 * bruno profile sync: keeps the user presets of the desktop OrcaSlicer in the server's profile repository.
 *
 * One-way, desktop to server. A watcher on OrcaSlicer's user folder (`user/default/{machine,process,filament}`)
 * copies every `*.json` preset into a local git mirror, commits the change and pushes it over SSH to the bare
 * repository on the server, whose post-receive hook checks it out for the slicer. Deleting a preset deletes it on
 * the server; the `.info` files beside the presets (OrcaSlicer's account and sync data) never leave the desktop, and
 * the print host's address, user and key are taken out of machine presets. A push that fails stays committed in the
 * mirror and is retried, so nothing is lost while the server is away.
 *
 * Commands: install, sync, watch, status, uninstall (see README.md beside this file). Only Node's standard library
 * and the `git` command; runs directly with Node 24 or newer (type stripping), on Windows and Linux.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '0.1.0';
/** OrcaSlicer's preset folders under `user/<id>/`; only these are mirrored. */
export const KINDS = ['machine', 'process', 'filament'] as const;
/** The branch on the server that the post-receive hook checks out. */
export const BRANCH = 'main';
export const TASK_NAME = 'bruno profile sync';
/** Points at the last commit the server accepted; HEAD ahead of it means a push is due. */
const PUSHED_REF = 'refs/sync/pushed';
const LOG_MAX_BYTES = 256 * 1024;
const COMMIT_NAME = 'bruno profile sync';
const COMMIT_EMAIL = 'profile-sync@bruno.invalid';

// ---------------------------------------------------------------------------------------------------------------
// Presets: what goes to the server

/**
 * Keys that never leave the desktop: the address, the user or a secret of a print host (the bridge's preset carries
 * its URL and API key), an account id, and `post_process` (paths of local scripts: they name the desktop user, and
 * the server must never run them). Slicing on the server needs none of them. The free-text notes
 * (`printer_notes`, `filament_notes`, `notes`) stay: the owner writes them, and OrcaSlicer's compatibility
 * conditions may test them (`printer_notes=~/…/`).
 */
export function isPrivateKey(key: string): boolean {
  return (
    key === 'print_host' ||
    key === 'print_host_webui' ||
    key.startsWith('printhost_') ||
    key === 'user_id' ||
    key === 'post_process'
  );
}

export type Sanitized = { content: string; dropped: string[] };

/**
 * The preset as it goes to the server: unchanged when it has no private key, else re-written without them in
 * OrcaSlicer's own layout (tabs, the same line ends). Throws on a file that is not a JSON object.
 */
export function sanitize(text: string): Sanitized {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('not a JSON object');
  const dropped = Object.keys(value).filter(isPrivateKey);
  if (dropped.length === 0) return { content: text, dropped };
  const kept = Object.fromEntries(Object.entries(value).filter(([key]) => !isPrivateKey(key)));
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let content = JSON.stringify(kept, null, '\t');
  if (eol === '\r\n') content = content.replaceAll('\n', '\r\n');
  if (/\n$/.test(text)) content += eol;
  return { content, dropped };
}

export type Collected = {
  /** Relative path with forward slashes (`process/My 0.20mm.json`) to the content for the server. */
  files: Map<string, string>;
  /** Presets that could not be read or parsed right now (half written, locked): their mirror copy stays. */
  unreadable: Set<string>;
};

async function walk(root: string, rel: string, out: string[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) await walk(root, child, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) out.push(child);
  }
}

/** Every `*.json` under the preset folders of `root` (subfolders too, e.g. `filament/base`), sorted. */
export async function listPresets(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const kind of KINDS) await walk(root, kind, out);
  return out.sort();
}

/**
 * Reads OrcaSlicer's user folder. Refuses a folder that is missing or has none of the preset folders, so a wrong
 * path never empties the server (empty preset folders are caught by `checkRemovals`).
 */
export async function collect(source: string): Promise<Collected> {
  const present = await Promise.all(KINDS.map((kind) => isDirectory(path.join(source, kind))));
  if (!present.some(Boolean)) {
    throw new Error(`no OrcaSlicer user folder at ${source} (none of ${KINDS.join(', ')} found)`);
  }
  const files = new Map<string, string>();
  const unreadable = new Set<string>();
  for (const rel of await listPresets(source)) {
    try {
      files.set(rel, sanitize(await fsp.readFile(path.join(source, rel), 'utf8')).content);
    } catch {
      unreadable.add(rel);
    }
  }
  return { files, unreadable };
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fsp.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

export type Plan = { write: string[]; remove: string[] };

/** What the mirror needs so that it equals the desktop; an unreadable preset is neither written nor removed. */
export function plan(desired: Collected, current: Map<string, string>): Plan {
  const write = [...desired.files]
    .filter(([rel, content]) => current.get(rel) !== content)
    .map(([rel]) => rel);
  const remove = [...current.keys()].filter((rel) => !desired.files.has(rel) && !desired.unreadable.has(rel));
  return { write: write.sort(), remove: remove.sort() };
}

async function readMirror(mirror: string): Promise<Map<string, string>> {
  const current = new Map<string, string>();
  for (const rel of await listPresets(mirror))
    current.set(rel, await fsp.readFile(path.join(mirror, rel), 'utf8'));
  return current;
}

/**
 * Refuses a sync that would leave the server without any preset, or remove at least three and leave fewer than
 * half of them: emptied preset folders (a reset or a broken OrcaSlicer) must not empty the server. A rename (one
 * removed, one added) passes. `current` is the number of presets in the mirror, `remaining` the number after the
 * sync; `allow` lets everything pass.
 */
export function checkRemovals(todo: Plan, current: number, remaining: number, allow: boolean): void {
  if (allow || todo.remove.length === 0) return;
  const all = remaining === 0;
  const most = todo.remove.length >= 3 && remaining < current / 2;
  if (all || most) {
    throw new Error(
      `refused: this sync would remove ${todo.remove.length} of ${current} presets on the server` +
        ` (${remaining} left); if that is intended, run: sync --allow-removal`,
    );
  }
}

/** Removals first, so that a rename in case only (`my.json` to `My.json` on NTFS) ends with the new name. */
async function applyPlan(mirror: string, desired: Collected, todo: Plan): Promise<void> {
  for (const rel of todo.remove) await fsp.rm(path.join(mirror, rel), { force: true });
  for (const rel of todo.write) {
    const target = path.join(mirror, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, desired.files.get(rel) ?? '');
  }
}

export function commitMessage(todo: Plan): string {
  const parts = [];
  if (todo.write.length > 0) parts.push(`${todo.write.length} changed`);
  if (todo.remove.length > 0) parts.push(`${todo.remove.length} removed`);
  const lines = [...todo.write.map((rel) => `changed ${rel}`), ...todo.remove.map((rel) => `removed ${rel}`)];
  const shown = lines.slice(0, 50);
  if (lines.length > shown.length) shown.push(`… and ${lines.length - shown.length} more`);
  return `profiles: ${parts.join(', ')}\n\n${shown.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Configuration

export type Config = {
  /** The tool's own folder: config.json, the mirror, the log, the lock folder (and on Linux the watcher socket). */
  home: string;
  /** OrcaSlicer's user folder with machine/, process/ and filament/. */
  source: string;
  /** The server's bare repository, e.g. `admin@server:/var/lib/bruno-slicer/profiles.git`. */
  remote: string;
  /** The git command. */
  git: string;
};

type Env = Record<string, string | undefined>;

export function defaultHome(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return path.win32.join(
      env.LOCALAPPDATA ?? path.win32.join(os.homedir(), 'AppData', 'Local'),
      'bruno-profile-sync',
    );
  }
  return path.posix.join(
    env.XDG_DATA_HOME ?? path.posix.join(os.homedir(), '.local', 'share'),
    'bruno-profile-sync',
  );
}

export function defaultSource(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const appData = env.APPDATA ?? path.win32.join(os.homedir(), 'AppData', 'Roaming');
    return path.win32.join(appData, 'OrcaSlicer', 'user', 'default');
  }
  if (platform === 'darwin') {
    return path.posix.join(os.homedir(), 'Library', 'Application Support', 'OrcaSlicer', 'user', 'default');
  }
  const config = env.XDG_CONFIG_HOME ?? path.posix.join(os.homedir(), '.config');
  return path.posix.join(config, 'OrcaSlicer', 'user', 'default');
}

/** Refuses a remote that carries a password, so no secret ends up in the config file or the log. */
export function checkRemote(remote: string): string {
  const value = remote.trim();
  if (value === '')
    throw new Error('no remote: pass --remote <user>@<server>:/var/lib/bruno-slicer/profiles.git');
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(value)) {
    throw new Error('the remote must not contain a password; use an SSH key');
  }
  return value;
}

type FileConfig = Partial<Pick<Config, 'source' | 'remote' | 'git'>>;

export async function loadConfig(env: Env = process.env): Promise<Config> {
  const home = env.BRUNO_PROFILE_SYNC_HOME ?? defaultHome(env);
  let file: FileConfig = {};
  try {
    file = JSON.parse(await fsp.readFile(path.join(home, 'config.json'), 'utf8')) as FileConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`config.json: ${String(error)}`);
  }
  return {
    home,
    source: env.BRUNO_PROFILE_SYNC_SOURCE ?? file.source ?? defaultSource(env),
    remote: env.BRUNO_PROFILE_SYNC_REMOTE ?? file.remote ?? '',
    git: file.git ?? 'git',
  };
}

const mirrorDir = (cfg: Config) => path.join(cfg.home, 'mirror');
const logFile = (cfg: Config) => path.join(cfg.home, 'sync.log');

// ---------------------------------------------------------------------------------------------------------------
// Log

export type Logger = (level: 'info' | 'warn' | 'error', message: string) => void;

/** One line per event in `sync.log` (kept below 256 KB, the older half in `sync.log.1`); optional echo. */
export function createLogger(file: string | null, echo = false): Logger {
  return (level, message) => {
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${message}\n`;
    if (echo) (level === 'info' ? process.stdout : process.stderr).write(`${message}\n`);
    if (file === null) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line);
    } catch {
      // The log is a convenience; a full disk or a locked file must not stop the sync.
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------
// git

type GitResult = { code: number; stdout: string; stderr: string };

const BATCH_SSH = 'ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15';
let sshConfigured: Promise<boolean> | null = null;

/** Whether the user's git config names its own `core.sshCommand` (then it is used as it is). */
function hasOwnSshCommand(cfg: Config): Promise<boolean> {
  sshConfigured ??= new Promise((resolve) => {
    execFile(
      cfg.git,
      ['config', '--global', '--get', 'core.sshCommand'],
      { windowsHide: true },
      (error, out) => resolve(error === null && String(out).trim() !== ''),
    );
  });
  return sshConfigured;
}

async function runGit(cfg: Config, args: string[], timeoutMs = 120_000): Promise<GitResult> {
  const env: Env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANGUAGE: 'C' };
  // Never wait for a password or a host key question: without a usable key the push fails and is retried. A
  // `core.sshCommand` of the user's own, or GIT_SSH(_COMMAND), is respected (it must not ask anything either).
  if (env.GIT_SSH_COMMAND === undefined && env.GIT_SSH === undefined && !(await hasOwnSshCommand(cfg))) {
    env.GIT_SSH_COMMAND = BATCH_SSH;
  }
  return new Promise((resolve) => {
    execFile(
      cfg.git,
      args,
      { cwd: mirrorDir(cfg), env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error?.message ?? '') });
      },
    );
  });
}

async function git(cfg: Config, args: string[]): Promise<string> {
  const result = await runGit(cfg, args);
  if (result.code !== 0) throw new Error(`git ${args[0]}: ${errorLine(result.stderr)}`);
  return result.stdout.trim();
}

/**
 * The line of git's or ssh's output that says why: ssh's own reason first (`ssh: Could not resolve hostname …`,
 * `Permission denied (publickey)`), then git's `fatal:`/`error:`, else the last line.
 */
export function errorLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const pick =
    lines.find((line) =>
      /^ssh:|permission denied|connection (refused|timed out|closed)|host key/i.test(line),
    ) ??
    lines.find((line) => /^(fatal|error):/.test(line)) ??
    lines.at(-1);
  return pick ?? 'failed';
}

async function revParse(cfg: Config, ref: string): Promise<string | null> {
  const result = await runGit(cfg, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return result.code === 0 ? result.stdout.trim() : null;
}

async function ensureMirror(cfg: Config): Promise<void> {
  const mirror = mirrorDir(cfg);
  if (fs.existsSync(path.join(mirror, '.git'))) return;
  await fsp.mkdir(mirror, { recursive: true });
  await git(cfg, ['init', '--quiet', `--initial-branch=${BRANCH}`]);
  // A neutral author (never the desktop user's name), the files byte for byte, no signing prompt, and names in
  // their exact case (the server's file system tells `my.json` from `My.json`).
  for (const [key, value] of [
    ['user.name', COMMIT_NAME],
    ['user.email', COMMIT_EMAIL],
    ['core.autocrlf', 'false'],
    ['core.quotepath', 'false'],
    ['core.ignorecase', 'false'],
    ['commit.gpgsign', 'false'],
  ] as const) {
    await git(cfg, ['config', key, value]);
  }
}

/**
 * Inside the tool's own lock no git of ours runs, so git's lock files there are left over from a killed git
 * (a shutdown, the task stopped) and would make every later sync fail.
 */
async function removeStaleGitLocks(cfg: Config): Promise<void> {
  for (const name of ['index.lock', 'HEAD.lock', `refs/heads/${BRANCH}.lock`, `${PUSHED_REF}.lock`]) {
    await fsp.rm(path.join(mirrorDir(cfg), '.git', name), { force: true });
  }
}

/**
 * Stages whatever differs from HEAD – the planned changes and anything an earlier, interrupted sync left
 * uncommitted – and commits it. Returns the paths changed and removed by the commit (none: nothing to commit).
 */
async function commitAll(cfg: Config, removed: string[]): Promise<Plan> {
  // Removed paths leave the index by name: on a case-insensitive disk `my.json` still "exists" as `My.json`.
  for (const rel of removed) await git(cfg, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', rel]);
  await git(cfg, ['add', '--all', '.']);
  const staged = await runGit(cfg, ['diff', '--cached', '--no-renames', '--name-status', '-z']);
  if (staged.code !== 0) throw new Error(`git diff: ${errorLine(staged.stderr)}`);
  const fields = staged.stdout.split('\0').filter(Boolean);
  const done: Plan = { write: [], remove: [] };
  for (let i = 0; i + 1 < fields.length; i += 2) {
    (fields[i] === 'D' ? done.remove : done.write).push(fields[i + 1] ?? '');
  }
  if (done.write.length + done.remove.length === 0) return done;
  done.write.sort();
  done.remove.sort();
  await git(cfg, ['commit', '--quiet', '-m', commitMessage(done)]);
  return done;
}

type PushResult = { ok: true } | { ok: false; error: string };

/**
 * Pushes HEAD to the server's branch. Should the server hold commits the mirror lacks (a new mirror, or another
 * desktop), the desktop's state is committed on top of the server's history and pushed again: the desktop is the
 * only source, and nothing is ever force-pushed.
 */
async function push(cfg: Config): Promise<PushResult> {
  const refspec = `HEAD:refs/heads/${BRANCH}`;
  let result = await runGit(cfg, ['push', '--porcelain', cfg.remote, refspec]);
  if (result.code !== 0 && /\[rejected\]|non-fast-forward|fetch first/.test(result.stdout + result.stderr)) {
    const fetched = await runGit(cfg, ['fetch', '--quiet', cfg.remote, `refs/heads/${BRANCH}`]);
    if (fetched.code !== 0) return { ok: false, error: `fetch: ${errorLine(fetched.stderr)}` };
    await git(cfg, ['reset', '--quiet', '--soft', 'FETCH_HEAD']);
    const differs = (await runGit(cfg, ['diff', '--cached', '--quiet'])).code !== 0;
    if (differs) await git(cfg, ['commit', '--quiet', '-m', "profiles: the desktop's state\n"]);
    result = await runGit(cfg, ['push', '--porcelain', cfg.remote, refspec]);
  }
  if (result.code !== 0) return { ok: false, error: errorLine(result.stderr || result.stdout) };
  await git(cfg, ['update-ref', PUSHED_REF, 'HEAD']);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// One sync

export type SyncResult = {
  changed: string[];
  removed: string[];
  unreadable: string[];
  /** Commits the server has not got yet (0 after a successful push). */
  waiting: number;
  /** Why the push failed; the commits stay in the mirror for the next try. */
  pushError?: string;
};

/** Takes the lock folder; a lock older than ten minutes is left over from a crash and is taken over. */
async function withLock<T>(cfg: Config, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(cfg.home, 'sync.lock');
  await fsp.mkdir(cfg.home, { recursive: true });
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      await fsp.mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const age = Date.now() - (await fsp.stat(lock).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
      if (age > 600_000) await fsp.rm(lock, { recursive: true, force: true });
      else if (Date.now() > deadline) throw new Error('another sync is still running');
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  try {
    return await fn();
  } finally {
    await fsp.rm(lock, { recursive: true, force: true });
  }
}

async function countWaiting(cfg: Config): Promise<number> {
  const head = await revParse(cfg, 'HEAD');
  if (head === null) return 0;
  const pushed = await revParse(cfg, PUSHED_REF);
  const range = pushed === null ? ['HEAD'] : [`${PUSHED_REF}..HEAD`];
  return Number(await git(cfg, ['rev-list', '--count', ...range]));
}

/** Unreadable presets already logged, with the size and time of the file then: logged again only after a change. */
const reportedUnreadable = new Map<string, string>();

async function logUnreadable(cfg: Config, unreadable: string[], log: Logger): Promise<void> {
  const fresh: string[] = [];
  for (const rel of unreadable) {
    const stat = await fsp.stat(path.join(cfg.source, rel)).catch(() => null);
    const signature = stat === null ? 'gone' : `${stat.size}:${stat.mtimeMs}`;
    if (reportedUnreadable.get(rel) !== signature) fresh.push(rel);
    reportedUnreadable.set(rel, signature);
  }
  for (const rel of reportedUnreadable.keys()) if (!unreadable.includes(rel)) reportedUnreadable.delete(rel);
  if (fresh.length > 0)
    log('warn', `skipped, not readable as JSON (the copy on the server stays): ${fresh.join(', ')}`);
}

export type SyncOptions = {
  /** Lets a sync remove all or most presets on the server (see `checkRemovals`). */
  allowRemoval?: boolean;
};

/** Brings the mirror to the desktop's state, commits a change and pushes whatever the server has not got. */
export async function syncOnce(cfg: Config, log: Logger, options: SyncOptions = {}): Promise<SyncResult> {
  checkRemote(cfg.remote);
  return withLock(cfg, async () => {
    await ensureMirror(cfg);
    await removeStaleGitLocks(cfg);
    const desired = await collect(cfg.source);
    const current = await readMirror(mirrorDir(cfg));
    const todo = plan(desired, current);
    const unreadable = [...desired.unreadable].sort();
    await logUnreadable(cfg, unreadable, log);
    const remaining = desired.files.size + [...desired.unreadable].filter((rel) => current.has(rel)).length;
    checkRemovals(todo, current.size, remaining, options.allowRemoval === true);
    await applyPlan(mirrorDir(cfg), desired, todo);
    const done = await commitAll(cfg, todo.remove);
    if (done.write.length + done.remove.length > 0) {
      log('info', commitMessage(done).trimEnd().split('\n').filter(Boolean).join('; '));
    }
    const result: SyncResult = { changed: done.write, removed: done.remove, unreadable, waiting: 0 };
    if ((await countWaiting(cfg)) > 0) {
      const pushed = await push(cfg);
      if (!pushed.ok) result.pushError = pushed.error;
    }
    result.waiting = await countWaiting(cfg);
    return result;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Watch

export type WatchOptions = {
  /** Quiet time after the last change before a sync (OrcaSlicer writes the .json and the .info one by one). */
  debounceMs?: number;
  /** A full comparison this often, also without a change event (missed events, a folder created later). */
  reconcileMs?: number;
  /** Waits between failed pushes; the last one repeats. */
  retryMs?: number[];
};

export type Watcher = { stop: () => Promise<void>; idle: () => Promise<void> };

/**
 * Syncs at the start, after every change in the user folder (debounced), every `reconcileMs`, and retries a failed
 * push with a growing wait. Logs a failure once per streak and the recovery, so the log stays small.
 */
export function startWatcher(cfg: Config, log: Logger, options: WatchOptions = {}): Watcher {
  const debounceMs = options.debounceMs ?? 3_000;
  const reconcileMs = options.reconcileMs ?? 300_000;
  const retryMs = options.retryMs ?? [30_000, 60_000, 120_000, 300_000];
  let timer: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  let failures = 0;
  let lastError = '';

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(run, ms);
  };

  const watch = () => {
    if (watcher !== null || stopped) return;
    try {
      watcher = fs.watch(cfg.source, { recursive: true }, () => schedule(debounceMs));
      watcher.on('error', () => {
        watcher?.close();
        watcher = null; // e.g. the folder was removed; the next run watches again
      });
    } catch {
      watcher = null; // the folder does not exist yet; the reconcile timer keeps looking
    }
  };

  const run = () => {
    timer = null;
    if (running !== null) {
      again = true;
      return;
    }
    running = (async () => {
      let next = reconcileMs;
      try {
        watch();
        const result = await syncOnce(cfg, log);
        if (result.pushError === undefined) {
          if (failures > 0)
            log('info', `the server has everything again (after ${failures} failed attempt(s))`);
          failures = 0;
          lastError = '';
        } else {
          next = fail(result.pushError, result.waiting);
        }
      } catch (error) {
        next = fail(error instanceof Error ? error.message : String(error), null);
      } finally {
        running = null;
      }
      if (again) {
        again = false;
        next = Math.min(next, debounceMs);
      }
      schedule(next);
    })();
  };

  const fail = (error: string, waiting: number | null): number => {
    failures += 1;
    if (error !== lastError) {
      const pending = waiting === null ? '' : ` (${waiting} commit(s) waiting)`;
      log('error', `${error}${pending}; retrying`);
      lastError = error;
    }
    return retryMs[Math.min(failures - 1, retryMs.length - 1)] ?? reconcileMs;
  };

  schedule(0);
  return {
    idle: async () => {
      while (running !== null || timer !== null)
        await (running ?? new Promise((resolve) => setTimeout(resolve, 20)));
    },
    stop: async () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      watcher?.close();
      watcher = null;
      await running;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// One watcher per tool folder

/**
 * Where the running watcher listens: a named pipe on Windows, a Unix socket in the tool's folder elsewhere. The
 * system takes the pipe away when the process dies (also when Task Scheduler or a shutdown kills it), so there is
 * no pid file that could point at an unrelated process after a reboot.
 */
export function instanceAddress(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path.join(home, 'watch.sock');
  const id = createHash('sha256').update(path.win32.resolve(home).toLowerCase()).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\bruno-profile-sync-${id}`;
}

/** Sends one line to the running watcher and returns its answer, or null when none runs. */
export function askWatcher(
  home: string,
  message: 'ping' | 'stop',
  timeoutMs = 3_000,
): Promise<string | null> {
  return new Promise((resolve) => {
    let answer = '';
    const socket = net.connect(instanceAddress(home));
    const done = (value: string | null) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.on('connect', () => socket.write(`${message}\n`));
    socket.on('data', (chunk) => (answer += String(chunk)));
    socket.on('end', () => done(answer.trim()));
    socket.on('error', () => done(null));
  });
}

/**
 * Claims the tool folder for this process: returns the listening server, or null while another watcher holds it.
 * It answers `ping` with its pid and `stop` by calling `onStop`.
 */
export async function claimInstance(home: string, onStop: () => void): Promise<net.Server | null> {
  await fsp.mkdir(home, { recursive: true });
  const address = instanceAddress(home);
  const listen = () =>
    new Promise<net.Server | 'busy'>((resolve, reject) => {
      const server = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('data', (chunk) => {
          const text = String(chunk);
          if (text.includes('stop')) {
            socket.end('stopping\n');
            onStop();
          } else {
            socket.end(`${process.pid}\n`);
          }
        });
      });
      server.once('error', (error: NodeJS.ErrnoException) =>
        error.code === 'EADDRINUSE' ? resolve('busy') : reject(error),
      );
      server.listen(address, () => resolve(server));
    });
  const first = await listen();
  if (first !== 'busy') return first;
  if (process.platform === 'win32' || (await askWatcher(home, 'ping')) !== null) return null;
  await fsp.rm(address, { force: true }); // a socket file left by a watcher that died
  const second = await listen();
  return second === 'busy' ? null : second;
}

async function waitForNoWatcher(home: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while ((await askWatcher(home, 'ping', 1_000)) !== null) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return true;
}

/** Runs the watcher while this process holds the tool folder; null when another watcher already runs. */
export async function runWatch(
  cfg: Config,
  log: Logger,
  options: WatchOptions = {},
): Promise<{ stopped: Promise<void>; stop: () => Promise<void> } | null> {
  let stop: () => Promise<void> = async () => {};
  const server = await claimInstance(cfg.home, () => void stop());
  if (server === null) return null;
  log('info', `watcher ${VERSION} started for ${cfg.source}`);
  const watcher = startWatcher(cfg, log, options);
  let ended: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (ended = resolve));
  let stopping: Promise<void> | null = null;
  stop = () =>
    (stopping ??= (async () => {
      await watcher.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      log('info', 'watcher stopped');
      ended();
    })());
  return { stopped, stop };
}

async function watchForever(cfg: Config): Promise<number> {
  const log = createLogger(logFile(cfg));
  const running = await runWatch(cfg, log);
  if (running === null) {
    log('info', 'a watcher is already running; this one ends');
    return 0;
  }
  process.on('SIGINT', () => void running.stop());
  process.on('SIGTERM', () => void running.stop());
  await running.stopped;
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Windows scheduled task

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The PowerShell that registers the logon task for the current user (no elevation, no stored password) and starts
 * it. conhost's headless mode keeps the console window away.
 */
export function taskScript(nodePath: string, scriptPath: string): string {
  const argument = `--headless "${nodePath}" "${scriptPath}" watch`;
  return [
    '$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\conhost.exe') -Argument ${psQuote(argument)}`,
    '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
    '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable ' +
      '-ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew',
    `Register-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -Description ${psQuote('Keeps the OrcaSlicer user presets in the bruno server profile repository.')} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psQuote(TASK_NAME)}`,
  ].join('\n');
}

export function untaskScript(): string {
  return [
    `$task = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -ErrorAction SilentlyContinue`,
    'if ($task) { Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue; Unregister-ScheduledTask -InputObject $task -Confirm:$false }',
  ].join('\n');
}

/** Runs a script in Windows PowerShell: exit code 1 with the error's message on stderr, else 0; no progress. */
function powershell(script: string): Promise<GitResult> {
  const wrapped = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    'try {',
    script,
    'exit 0',
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
  ].join('\n');
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : 1, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

async function taskState(): Promise<string> {
  if (process.platform !== 'win32') return 'not used on this system';
  const result = await powershell(
    `$t = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -ErrorAction SilentlyContinue; if ($t) { $t.State } else { 'not registered' }`,
  );
  return result.stdout.trim() || 'unknown';
}

// ---------------------------------------------------------------------------------------------------------------
// Commands

export function parseArgs(argv: string[]): { command: string; flags: Map<string, string | true> } {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (inline !== undefined) flags.set(name, inline);
    else if (rest[i + 1] !== undefined && !rest[i + 1]?.startsWith('--'))
      flags.set(name, rest[(i += 1)] ?? '');
    else flags.set(name, true);
  }
  return { command, flags };
}

function report(result: SyncResult): string {
  const changes = result.changed.length + result.removed.length;
  const what =
    changes === 0 ? 'no change' : `${result.changed.length} changed, ${result.removed.length} removed`;
  if (result.pushError !== undefined) {
    return `${what}; the server was not reached (${result.pushError}); ${result.waiting} commit(s) wait for the next try`;
  }
  return `${what}; the server is up to date`;
}

/** Stops a running watcher (and on Windows the logon task first, so it does not start one again right away). */
async function stopRunning(cfg: Config): Promise<void> {
  if (process.platform === 'win32') {
    await powershell(
      `$t = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -ErrorAction SilentlyContinue; if ($t) { Stop-ScheduledTask -InputObject $t }`,
    );
  }
  if ((await askWatcher(cfg.home, 'stop')) !== null && !(await waitForNoWatcher(cfg.home))) {
    throw new Error('the running watcher did not stop; end it in the Task Manager (node.exe) and try again');
  }
}

async function install(flags: Map<string, string | true>): Promise<number> {
  const env = { ...process.env };
  const base = await loadConfig(env);
  const remote = checkRemote(
    typeof flags.get('remote') === 'string' ? String(flags.get('remote')) : base.remote,
  );
  const sourceFlag = flags.get('source');
  const cfg: Config = { ...base, remote, source: typeof sourceFlag === 'string' ? sourceFlag : base.source };
  await fsp.mkdir(cfg.home, { recursive: true });
  await stopRunning(cfg); // a reinstall replaces the running watcher with the new copy
  const self = fileURLToPath(import.meta.url);
  const installed = path.join(cfg.home, 'profile-sync.mts');
  if (path.resolve(self) !== path.resolve(installed)) await fsp.copyFile(self, installed);
  const file: FileConfig = { remote };
  if (typeof sourceFlag === 'string') file.source = sourceFlag;
  await fsp.writeFile(path.join(cfg.home, 'config.json'), `${JSON.stringify(file, null, 2)}\n`);
  const log = createLogger(logFile(cfg), true);
  log('info', `installed ${VERSION} in ${cfg.home}; presets from ${cfg.source}`);
  const result = await syncOnce(cfg, log, { allowRemoval: flags.has('allow-removal') });
  log(result.pushError === undefined ? 'info' : 'warn', `first sync: ${report(result)}`);
  if (process.platform !== 'win32' || flags.has('no-task')) {
    console.log(`Start the watcher yourself: node "${installed}" watch`);
    return 0;
  }
  const registered = await powershell(taskScript(process.execPath, installed));
  if (registered.code !== 0) {
    log('error', `could not register the scheduled task: ${errorLine(registered.stderr)}`);
    return 1;
  }
  log('info', `scheduled task "${TASK_NAME}" registered and started; it runs at every logon`);
  return 0;
}

async function uninstall(flags: Map<string, string | true>): Promise<number> {
  const cfg = await loadConfig();
  await stopRunning(cfg);
  if (process.platform === 'win32') {
    const removed = await powershell(untaskScript());
    if (removed.code !== 0)
      console.error(`could not remove the scheduled task: ${errorLine(removed.stderr)}`);
  }
  if (flags.has('keep-data')) {
    console.log(`stopped the watcher and removed the scheduled task (if there was one); kept ${cfg.home}`);
  } else {
    await fsp.rm(cfg.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    console.log(
      `stopped the watcher, removed the scheduled task (if there was one) and ${cfg.home}; the presets on the server stay`,
    );
  }
  return 0;
}

async function status(): Promise<number> {
  const cfg = await loadConfig();
  const lines = [`bruno profile sync ${VERSION}`, `folder   ${cfg.home}`];
  lines.push(`source   ${cfg.source}${(await isDirectory(cfg.source)) ? '' : ' (missing)'}`);
  lines.push(`remote   ${cfg.remote || '(none: run install)'}`);
  if (fs.existsSync(path.join(mirrorDir(cfg), '.git'))) {
    const last = await runGit(cfg, ['log', '-1', '--format=%h %cI %s']);
    lines.push(
      `last     ${last.code === 0 && last.stdout.trim() ? last.stdout.trim() : 'nothing committed yet'}`,
    );
    const waiting = await countWaiting(cfg).catch(() => -1);
    lines.push(`server   ${waiting === 0 ? 'up to date' : `${waiting} commit(s) waiting`}`);
  }
  const pid = await askWatcher(cfg.home, 'ping');
  lines.push(`watcher  ${pid === null ? 'not running' : `running (pid ${pid})`}`);
  lines.push(`task     ${await taskState()}`);
  lines.push(`log      ${logFile(cfg)}`);
  try {
    const tail = (await fsp.readFile(logFile(cfg), 'utf8')).trimEnd().split('\n').slice(-5);
    lines.push('', ...tail);
  } catch {
    // no log yet
  }
  console.log(lines.join('\n'));
  return 0;
}

const HELP = `bruno profile sync ${VERSION}: OrcaSlicer user presets to the bruno server, one way.

  install --remote <user>@<server>:/var/lib/bruno-slicer/profiles.git [--source <folder>] [--no-task]
            copy the tool to its folder, write config.json, sync once, register and start the logon task
            (a running watcher is stopped first)
  sync [--allow-removal]
            sync once now (exit code 1 while the server is not reached); --allow-removal lets it remove all or
            most presets on the server, which is refused otherwise
  watch     keep syncing (what the logon task runs)
  status    what was synced last, what is waiting, the watcher, the task and the log
  uninstall [--keep-data]
            stop the watcher, remove the task and the tool's folder (the presets on the server stay)

Environment (optional): BRUNO_PROFILE_SYNC_HOME, BRUNO_PROFILE_SYNC_REMOTE, BRUNO_PROFILE_SYNC_SOURCE.`;

export async function main(argv: string[]): Promise<number> {
  const { command, flags } = parseArgs(argv);
  switch (command) {
    case 'install':
      return install(flags);
    case 'sync': {
      const cfg = await loadConfig();
      const log = createLogger(logFile(cfg));
      const result = await syncOnce(cfg, log, { allowRemoval: flags.has('allow-removal') });
      console.log(report(result));
      return result.pushError === undefined ? 0 : 1;
    }
    case 'watch':
      return watchForever(await loadConfig());
    case 'status':
      return status();
    case 'uninstall':
      return uninstall(flags);
    case 'help':
    case '--help':
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

/** Run as a program (not imported). `import.meta.main` needs Node 24.2; the path comparison covers older ones. */
export function isEntryPoint(
  metaMain: boolean | undefined,
  argv1: string | undefined,
  self: string,
): boolean {
  if (metaMain !== undefined) return metaMain;
  if (argv1 === undefined) return false;
  const norm = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(argv1) === norm(self);
}

if (isEntryPoint(import.meta.main, process.argv[1], fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
