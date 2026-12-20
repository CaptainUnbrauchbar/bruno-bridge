import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  askWatcher,
  checkRemote,
  checkRemovals,
  claimInstance,
  collect,
  commitMessage,
  type Config,
  defaultHome,
  defaultSource,
  errorLine,
  instanceAddress,
  isEntryPoint,
  isPrivateKey,
  type Logger,
  parseArgs,
  plan,
  runWatch,
  sanitize,
  startWatcher,
  syncOnce,
  taskScript,
} from '../tools/profile-sync/profile-sync.mts';

// A machine preset like the bridge's: it carries the print host's address and API key.
const MACHINE = [
  '{',
  '\t"bbl_use_printhost": "1",',
  '\t"from": "User",',
  '\t"inherits": "Bambu Lab P2S 0.4 nozzle",',
  '\t"name": "Bambu Lab P2S Bridge",',
  '\t"print_host": "https://printer.example.invalid",',
  '\t"print_host_webui": "https://printer.example.invalid/device",',
  '\t"printer_extruder_id": [',
  '\t\t"1",',
  '\t\t"1"',
  '\t],',
  '\t"printhost_apikey": "secret-key-123",',
  '\t"version": "2.8.0.16"',
  '}',
].join('\n');
const PROCESS =
  '{\n\t"from": "User",\n\t"inherits": "0.20mm Standard @BBL P2S",\n\t"name": "My 0.20",\n\t"wall_loops": "3"\n}\n';
const INFO = 'sync_info = update\nuser_id = 1234567\nsetting_id = abc\nbase_id = GP004\nupdated_time = 1\n';

let tmp: string;
const logs: string[] = [];
const log: Logger = (level, message) => logs.push(`${level} ${message}`);

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/** The files on the server's branch, as the post-receive hook would check them out. */
function serverFiles(bare: string): string[] {
  const out = execFileSync('git', ['ls-tree', '-r', '--name-only', 'main'], {
    cwd: bare,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return out.split('\n').filter(Boolean).sort();
}

function serverFile(bare: string, rel: string): string {
  return execFileSync('git', ['show', `main:${rel}`], { cwd: bare, encoding: 'utf8' });
}

function setup(): { cfg: Config; source: string; bare: string } {
  const source = path.join(tmp, 'OrcaSlicer', 'user', 'default');
  for (const kind of ['machine', 'process', 'filament'])
    fs.mkdirSync(path.join(source, kind), { recursive: true });
  const bare = path.join(tmp, 'server', 'profiles.git');
  fs.mkdirSync(bare, { recursive: true });
  gitIn(bare, 'init', '--quiet', '--bare', '--initial-branch=main');
  return { cfg: { home: path.join(tmp, 'home'), source, remote: bare, git: 'git' }, source, bare };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-sync-'));
  logs.length = 0;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('presets', () => {
  it('takes the print host, any account id and the post-processing scripts out, and leaves a preset without them byte for byte', () => {
    expect(isPrivateKey('printhost_apikey')).toBe(true);
    expect(isPrivateKey('printhost_password')).toBe(true);
    expect(isPrivateKey('print_host')).toBe(true);
    expect(isPrivateKey('user_id')).toBe(true);
    expect(isPrivateKey('post_process')).toBe(true);
    expect(isPrivateKey('printer_notes')).toBe(false);
    expect(isPrivateKey('bbl_use_printhost')).toBe(false);
    expect(isPrivateKey('printer_model')).toBe(false);

    const machine = sanitize(MACHINE);
    expect(machine.dropped).toEqual(['print_host', 'print_host_webui', 'printhost_apikey']);
    expect(machine.content).not.toMatch(/secret-key|example\.invalid/);
    // OrcaSlicer's layout stays: tabs, arrays one item per line, no newline added at the end.
    expect(machine.content).toBe(
      '{\n\t"bbl_use_printhost": "1",\n\t"from": "User",\n\t"inherits": "Bambu Lab P2S 0.4 nozzle",\n' +
        '\t"name": "Bambu Lab P2S Bridge",\n\t"printer_extruder_id": [\n\t\t"1",\n\t\t"1"\n\t],\n' +
        '\t"version": "2.8.0.16"\n}',
    );
    expect(sanitize(MACHINE.replaceAll('\n', '\r\n') + '\r\n').content).toMatch(
      /^\{\r\n\t"bbl_use.*\r\n\}\r\n$/s,
    );
    expect(sanitize(PROCESS)).toEqual({ content: PROCESS, dropped: [] });
    const scripts = sanitize(
      '{\n\t"name": "P",\n\t"post_process": [\n\t\t"C:\\\\Users\\\\someone\\\\x.py"\n\t]\n}\n',
    );
    expect(scripts).toEqual({ content: '{\n\t"name": "P"\n}\n', dropped: ['post_process'] });
    expect(sanitize(`\uFEFF${PROCESS}`).content).toBe(`\uFEFF${PROCESS}`);
    expect(() => sanitize('{"name": "half wri')).toThrow();
    expect(() => sanitize('[1, 2]')).toThrow(/object/);
  });

  it('collects the .json presets of the three folders and their subfolders, nothing else', async () => {
    const { source } = setup();
    write(source, 'machine/Bambu Lab P2S Bridge.json', MACHINE);
    write(source, 'machine/Bambu Lab P2S Bridge.info', INFO);
    write(source, 'process/My 0.20.json', PROCESS);
    write(source, 'process/My 0.20.info', INFO);
    write(source, 'filament/base/My PLA base.json', '{"name": "My PLA base"}');
    write(source, 'filament/Broken.json', '{"name": ');
    write(source, 'filament/.hidden.json', '{}');
    write(source, 'filament/notes.txt', 'x');
    write(source, 'other/Elsewhere.json', '{}');
    write(path.dirname(source), 'Elsewhere.json', '{}');

    const collected = await collect(source);
    expect([...collected.files.keys()].sort()).toEqual([
      'filament/base/My PLA base.json',
      'machine/Bambu Lab P2S Bridge.json',
      'process/My 0.20.json',
    ]);
    expect([...collected.unreadable]).toEqual(['filament/Broken.json']);
    expect(collected.files.get('machine/Bambu Lab P2S Bridge.json')).not.toContain('secret-key');
  });

  it('refuses a folder without preset folders instead of emptying the server', async () => {
    await expect(collect(path.join(tmp, 'missing'))).rejects.toThrow(/no OrcaSlicer user folder/);
    fs.mkdirSync(path.join(tmp, 'empty'));
    await expect(collect(path.join(tmp, 'empty'))).rejects.toThrow(/no OrcaSlicer user folder/);
  });

  it('plans writes and removals, and keeps the copy of a preset that cannot be read right now', () => {
    const desired = {
      files: new Map([
        ['process/a.json', 'A2'],
        ['process/b.json', 'B'],
      ]),
      unreadable: new Set(['process/c.json']),
    };
    const current = new Map([
      ['process/a.json', 'A1'],
      ['process/b.json', 'B'],
      ['process/c.json', 'C'],
      ['filament/gone.json', 'G'],
    ]);
    const todo = plan(desired, current);
    expect(todo).toEqual({ write: ['process/a.json'], remove: ['filament/gone.json'] });
    expect(commitMessage(todo)).toBe(
      'profiles: 1 changed, 1 removed\n\nchanged process/a.json\nremoved filament/gone.json\n',
    );
  });

  it('refuses to remove all or most presets on the server unless allowed', () => {
    const removing = (n: number) => ({
      write: [],
      remove: Array.from({ length: n }, (_, i) => `process/${i}.json`),
    });
    expect(() => checkRemovals(removing(1), 5, 4, false)).not.toThrow();
    expect(() => checkRemovals(removing(1), 2, 1, false)).not.toThrow();
    expect(() => checkRemovals(removing(2), 3, 1, false)).not.toThrow(); // two deleted presets are no accident
    expect(() => checkRemovals(removing(1), 1, 1, false)).not.toThrow(); // a rename: one out, one in
    expect(() => checkRemovals(removing(3), 6, 6, false)).not.toThrow(); // three renames
    expect(() => checkRemovals(removing(3), 5, 2, false)).toThrow(/remove 3 of 5 presets.*--allow-removal/);
    expect(() => checkRemovals(removing(1), 1, 0, false)).toThrow(
      /remove 1 of 1 presets on the server \(0 left\)/,
    );
    expect(() => checkRemovals(removing(5), 5, 0, true)).not.toThrow();
  });
});

describe('config', () => {
  it('finds the tool folder and OrcaSlicer user folder per system', () => {
    expect(defaultHome({ LOCALAPPDATA: 'C:\\L' }, 'win32')).toBe('C:\\L\\bruno-profile-sync');
    expect(defaultSource({ APPDATA: 'C:\\R' }, 'win32')).toBe('C:\\R\\OrcaSlicer\\user\\default');
    expect(defaultHome({ XDG_DATA_HOME: '/d' }, 'linux')).toBe('/d/bruno-profile-sync');
    expect(defaultSource({ XDG_CONFIG_HOME: '/c' }, 'linux')).toBe('/c/OrcaSlicer/user/default');
  });

  it('refuses an empty remote and one with a password', () => {
    expect(checkRemote(' admin@server:/var/lib/bruno-slicer/profiles.git ')).toBe(
      'admin@server:/var/lib/bruno-slicer/profiles.git',
    );
    expect(checkRemote('ssh://admin@server/var/lib/bruno-slicer/profiles.git')).toMatch(/^ssh:/);
    expect(() => checkRemote('')).toThrow(/no remote/);
    expect(() => checkRemote('https://admin:pw@server/profiles.git')).toThrow(/password/);
  });

  it("picks ssh's or git's reason out of the output", () => {
    const unreachable =
      'ssh: Could not resolve hostname server.invalid: Name or service not known\r\n' +
      'fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n';
    expect(errorLine(unreachable)).toBe(
      'ssh: Could not resolve hostname server.invalid: Name or service not known',
    );
    expect(errorLine("fatal: '/x.git' does not appear to be a git repository\nfatal: Could not read")).toBe(
      "fatal: '/x.git' does not appear to be a git repository",
    );
    expect(errorLine('just one line\n')).toBe('just one line');
    expect(errorLine('')).toBe('failed');
  });

  it('parses the command line', () => {
    const parsed = parseArgs(['install', '--remote', 'a@b:/r.git', '--source=C:\\x y', '--no-task']);
    expect(parsed.command).toBe('install');
    expect([...parsed.flags]).toEqual([
      ['remote', 'a@b:/r.git'],
      ['source', 'C:\\x y'],
      ['no-task', true],
    ]);
    expect(() => parseArgs(['sync', 'stray'])).toThrow(/unexpected/);
  });

  it('registers a hidden logon task for the current user with quoted paths', () => {
    const script = taskScript(
      'C:\\Program Files\\nodejs\\node.exe',
      "C:\\Users\\o'k\\bruno-profile-sync\\profile-sync.mts",
    );
    expect(script).toContain('conhost.exe');
    expect(script).toContain(
      `-Argument '--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\o''k\\bruno-profile-sync\\profile-sync.mts" watch'`,
    );
    expect(script).toContain('New-ScheduledTaskTrigger -AtLogOn -User $user');
    expect(script).toContain('-LogonType Interactive -RunLevel Limited');
    expect(script).toContain("Register-ScheduledTask -TaskName 'bruno profile sync'");
  });
});

describe('sync to a bare repository', () => {
  it('mirrors changes and deletions, one way, without .info files, secrets or the user name', async () => {
    const { cfg, source, bare } = setup();
    write(source, 'machine/Bambu Lab P2S Bridge.json', MACHINE);
    write(source, 'machine/Bambu Lab P2S Bridge.info', INFO);
    write(source, 'process/My 0.20.json', PROCESS);

    const first = await syncOnce(cfg, log);
    expect(first).toEqual({
      changed: ['machine/Bambu Lab P2S Bridge.json', 'process/My 0.20.json'],
      removed: [],
      unreadable: [],
      waiting: 0,
    });
    expect(serverFiles(bare)).toEqual(['machine/Bambu Lab P2S Bridge.json', 'process/My 0.20.json']);
    expect(serverFile(bare, 'process/My 0.20.json')).toBe(PROCESS);

    // Nothing changed: no commit, no push.
    const again = await syncOnce(cfg, log);
    expect(again.changed).toEqual([]);
    expect(gitIn(bare, 'rev-list', '--count', 'main')).toBe('1');

    write(source, 'process/My 0.20.json', PROCESS.replace('"3"', '"4"'));
    write(source, 'filament/My PLA.json', '{"name": "My PLA"}\n');
    fs.rmSync(path.join(source, 'machine/Bambu Lab P2S Bridge.json'));
    const second = await syncOnce(cfg, log);
    expect(second.changed).toEqual(['filament/My PLA.json', 'process/My 0.20.json']);
    expect(second.removed).toEqual(['machine/Bambu Lab P2S Bridge.json']);
    expect(serverFiles(bare)).toEqual(['filament/My PLA.json', 'process/My 0.20.json']);
    expect(serverFile(bare, 'process/My 0.20.json')).toContain('"wall_loops": "4"');

    const history = gitIn(bare, 'log', '-p', '--format=%an <%ae>|%cn <%ce>', 'main');
    expect(history).not.toMatch(/secret-key|example\.invalid|user_id|sync_info/);
    const authors = new Set(gitIn(bare, 'log', '--format=%an <%ae>|%cn <%ce>', 'main').split('\n'));
    expect([...authors]).toEqual([
      'bruno profile sync <profile-sync@bruno.invalid>|bruno profile sync <profile-sync@bruno.invalid>',
    ]);
  });

  it('keeps the commits while the server is away and pushes them all later', async () => {
    const { cfg, source, bare } = setup();
    const away = { ...cfg, remote: path.join(tmp, 'server', 'not-there.git') };
    write(source, 'process/One.json', '{"name": "One"}');
    const failed = await syncOnce(away, log);
    expect(failed.pushError).toBeTruthy();
    expect(failed.waiting).toBe(1);

    write(source, 'process/Two.json', '{"name": "Two"}');
    fs.rmSync(path.join(source, 'process/One.json'));
    expect((await syncOnce(away, log)).waiting).toBe(2);

    const back = await syncOnce(cfg, log);
    expect(back.pushError).toBeUndefined();
    expect(back.waiting).toBe(0);
    expect(serverFiles(bare)).toEqual(['process/Two.json']);
    expect(gitIn(bare, 'rev-list', '--count', 'main')).toBe('2');
  });

  it('builds on the server history it lacks instead of force-pushing (a new mirror)', async () => {
    const { cfg, source, bare } = setup();
    write(source, 'process/One.json', '{"name": "One"}');
    await syncOnce(cfg, log);

    // The desktop's mirror is lost (a new PC, the folder deleted); the presets changed meanwhile.
    fs.rmSync(cfg.home, { recursive: true, force: true });
    write(source, 'process/Two.json', '{"name": "Two"}');
    const result = await syncOnce(cfg, log);
    expect(result.pushError).toBeUndefined();
    expect(serverFiles(bare)).toEqual(['process/One.json', 'process/Two.json']);
    // The server's first commit is still the root of its history.
    expect(gitIn(bare, 'rev-list', '--count', 'main')).toBe('2');
  });

  it('commits what an interrupted sync left in the mirror, and removes git locks a killed git left', async () => {
    const { cfg, source, bare } = setup();
    write(source, 'process/One.json', '{"name": "One"}');
    await syncOnce(cfg, log);

    // Killed between writing the mirror and committing: the mirror equals the desktop, HEAD does not.
    write(source, 'process/Two.json', '{"name": "Two"}');
    write(path.join(cfg.home, 'mirror'), 'process/Two.json', '{"name": "Two"}');
    // ... and a git killed in the middle left its lock behind.
    fs.writeFileSync(path.join(cfg.home, 'mirror', '.git', 'index.lock'), '');

    const result = await syncOnce(cfg, log);
    expect(result.changed).toEqual(['process/Two.json']);
    expect(result.pushError).toBeUndefined();
    expect(serverFiles(bare)).toEqual(['process/One.json', 'process/Two.json']);
  });

  it('refuses to empty the server when the preset folders are emptied, unless allowed', async () => {
    const { cfg, source, bare } = setup();
    for (const name of ['A', 'B', 'C']) write(source, `process/${name}.json`, `{"name": "${name}"}`);
    await syncOnce(cfg, log);
    for (const name of ['A', 'B', 'C']) fs.rmSync(path.join(source, `process/${name}.json`));

    await expect(syncOnce(cfg, log)).rejects.toThrow(/remove 3 of 3 presets/);
    expect(serverFiles(bare)).toEqual(['process/A.json', 'process/B.json', 'process/C.json']);
    const allowed = await syncOnce(cfg, log, { allowRemoval: true });
    expect(allowed.removed).toEqual(['process/A.json', 'process/B.json', 'process/C.json']);
    expect(serverHas(bare, 'process/A.json')).toBe(false);
  });

  it('follows a rename in case only, also on a case-insensitive disk', async () => {
    const { cfg, source, bare } = setup();
    write(source, 'process/Keep.json', '{"name": "Keep"}');
    write(source, 'process/my preset.json', '{"name": "my preset"}');
    await syncOnce(cfg, log);
    fs.renameSync(path.join(source, 'process/my preset.json'), path.join(source, 'process/My Preset.json'));
    const result = await syncOnce(cfg, log);
    expect(result.removed).toEqual(['process/my preset.json']);
    expect(result.changed).toEqual(['process/My Preset.json']);
    expect(serverFiles(bare)).toEqual(['process/Keep.json', 'process/My Preset.json']);
    expect((await syncOnce(cfg, log)).changed).toEqual([]);
  });

  it('logs a broken preset once, and again only after it changed', async () => {
    const { cfg, source } = setup();
    write(source, 'process/Good.json', '{"name": "Good"}');
    write(source, 'process/Broken one.json', '{"name": ');
    await syncOnce(cfg, log);
    await syncOnce(cfg, log);
    const warnings = () => logs.filter((line) => line.includes('Broken one.json'));
    expect(warnings()).toHaveLength(1);
    write(source, 'process/Broken one.json', '{"name": "still broken');
    await syncOnce(cfg, log);
    expect(warnings()).toHaveLength(2);
  });

  it('watches the folder: a saved preset reaches the server without a call', async () => {
    const { cfg, source, bare } = setup();
    write(source, 'process/Start.json', '{"name": "Start"}');
    const watcher = startWatcher(cfg, log, { debounceMs: 100, reconcileMs: 60_000, retryMs: [200] });
    try {
      await waitFor(() => serverHas(bare, 'process/Start.json'));
      write(source, 'process/Saved.json', '{"name": "Saved"}');
      await waitFor(() => serverHas(bare, 'process/Saved.json'));
      fs.rmSync(path.join(source, 'process/Start.json'));
      await waitFor(() => !serverHas(bare, 'process/Start.json'));
    } finally {
      await watcher.stop();
    }
    expect(logs.filter((line) => line.startsWith('error'))).toEqual([]);
  });

  it('retries a failed push and logs the failure once and the recovery', async () => {
    const { cfg, source, bare } = setup();
    const later = path.join(tmp, 'server', 'later.git');
    write(source, 'process/One.json', '{"name": "One"}');
    const watcher = startWatcher({ ...cfg, remote: later }, log, {
      debounceMs: 50,
      reconcileMs: 60_000,
      retryMs: [100],
    });
    try {
      await waitFor(() => logs.some((line) => line.startsWith('error')));
      await new Promise((resolve) => setTimeout(resolve, 350)); // a few more failed attempts
      fs.renameSync(bare, later); // the server is back
      await waitFor(() => serverHas(later, 'process/One.json'));
      await waitFor(() => logs.some((line) => line.includes('has everything again')));
    } finally {
      await watcher.stop();
    }
    expect(logs.filter((line) => line.startsWith('error'))).toHaveLength(1);
  });
});

function serverHas(bare: string, rel: string): boolean {
  try {
    return serverFiles(bare).includes(rel);
  } catch {
    return false; // no branch yet
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out; log: ${logs.join(' | ')}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('one watcher per tool folder', () => {
  it('names a pipe per folder on Windows and a socket in the folder elsewhere', () => {
    const a = instanceAddress('C:\\L\\bruno-profile-sync', 'win32');
    expect(a).toMatch(/^\\\\\.\\pipe\\bruno-profile-sync-[0-9a-f]{16}$/);
    expect(instanceAddress('c:\\l\\BRUNO-profile-sync', 'win32')).toBe(a);
    expect(instanceAddress('C:\\other', 'win32')).not.toBe(a);
    expect(instanceAddress('/d/bruno-profile-sync', 'linux')).toBe(
      path.join('/d/bruno-profile-sync', 'watch.sock'),
    );
  });

  it('lets a second watcher end, answers status, and stops on request', async () => {
    const { cfg, source } = setup();
    write(source, 'process/One.json', '{"name": "One"}');
    const first = await runWatch(cfg, log, { debounceMs: 50, reconcileMs: 60_000 });
    expect(first).not.toBeNull();
    try {
      expect(await runWatch(cfg, log)).toBeNull();
      expect(await askWatcher(cfg.home, 'ping')).toBe(String(process.pid));
      expect(await askWatcher(cfg.home, 'stop')).toBe('stopping');
      await first?.stopped;
      expect(await askWatcher(cfg.home, 'ping')).toBeNull();
      // Free again: a new watcher may start.
      const server = await claimInstance(cfg.home, () => {});
      expect(server).not.toBeNull();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    } finally {
      await first?.stop();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'takes over a socket file left by a watcher that died',
    async () => {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(instanceAddress(home), ''); // not a listening socket
      const server = await claimInstance(home, () => {});
      expect(server).not.toBeNull();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    },
  );

  it('runs main only as a program, also without import.meta.main (Node before 24.2)', () => {
    const self = path.join(tmp, 'profile-sync.mts');
    expect(isEntryPoint(true, undefined, self)).toBe(true);
    expect(isEntryPoint(false, self, self)).toBe(false);
    expect(isEntryPoint(undefined, self, self)).toBe(true);
    expect(isEntryPoint(undefined, path.join(tmp, 'vitest.mjs'), self)).toBe(false);
    expect(isEntryPoint(undefined, undefined, self)).toBe(false);
  });
});
