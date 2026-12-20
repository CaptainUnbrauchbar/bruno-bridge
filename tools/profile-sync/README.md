# bruno profile sync – OrcaSlicer's presets to the server

Keeps your own OrcaSlicer presets (printer, process, filament) on the bruno server, so the server can slice with
them (on-server slicing, AP-60). Whenever OrcaSlicer saves, changes or deletes one of your presets, the change is
on the server a few seconds later. One way only: the desktop is the source; the server never edits a preset.

OrcaSlicer's own system presets ("standard") are not synced: the server has its own OrcaSlicer 2.5.4 with them, and
its own base variants (`/var/lib/bruno-slicer/base/`). Keep OrcaSlicer on the desktop at the server's version.

## How it works

- A small Node program, `profile-sync.mts` (MIT, only Node's standard library and `git`), runs in the background
  from logon on, started by a Windows scheduled task. It watches OrcaSlicer's user folder
  (`%APPDATA%\OrcaSlicer\user\default`, subfolders `machine`, `process`, `filament`).
- After a change (3 s quiet time, so OrcaSlicer has finished writing) it copies every `*.json` preset into a local
  git repository (the mirror, `%LOCALAPPDATA%\bruno-profile-sync\mirror`), commits and pushes it over SSH to the
  server's repository `/var/lib/bruno-slicer/profiles.git`. The server's hook puts the presets into
  `/var/lib/bruno-slicer/profiles/`, where the slicer reads them.
- A deleted preset is deleted on the server too. Every five minutes it compares the whole folder anyway, so a
  missed change is caught.
- **The server away** (the PC offline, the server off): the change is committed in the mirror and the push is
  retried after 30 s, 1, 2, then every 5 minutes. Nothing is lost; the server gets every change once it is back.
- **What never leaves the PC:** the `.info` files beside the presets (OrcaSlicer's account and sync data); in
  printer presets the print host's address, user, password and API key (`print_host*`, `printhost_*`); and
  `post_process` (paths of your local post-processing scripts: they name your user folder, and the server must never
  run them). The slicer needs none of them. Your free-text notes (`printer_notes`, `filament_notes`, `notes`) do
  go: you write them yourself, and OrcaSlicer's compatibility rules may test them. The commits carry the neutral author "bruno profile sync", not your name. Nothing secret is
  in the tool's config either: the SSH key you already use for the server does the login.
- **Which presets:** all of your own, not only the P2S ones. Deciding on the PC whether a process or filament preset
  fits the P2S would mean resolving OrcaSlicer's inheritance and compatibility rules against the system presets,
  which only OrcaSlicer knows; a wrong guess would silently keep a preset off the server. The server has the system
  presets, so the bridge filters by compatibility when it lists the profiles for the app.
- A preset that cannot be read at the moment (half written, broken) is skipped and its last copy stays on the
  server; it is logged once, and again only after the file changed.
- **No accidental emptying:** a missing OrcaSlicer folder stops the sync. A sync that would leave the server without
  any preset, or remove three or more and leave fewer than half, is refused and logged (renames pass). If you
  really deleted that many presets, run `sync --allow-removal` once (below).
- A sync that was interrupted (shutdown, the task stopped) is completed by the next one, and git lock files a
  killed git left behind are cleared, so nothing gets stuck.
- One watcher at a time: it holds a named pipe, which Windows releases when the process ends in any way, so a
  reboot never leaves a stale "already running" behind.
- Quiet: it writes one line per change, a failure once (not every retry) and the recovery to
  `%LOCALAPPDATA%\bruno-profile-sync\sync.log` (at most about 0.5 MB with the previous file `sync.log.1`).

## Install (once)

You need: Node 24 or newer (it runs the `.mts` file directly) and Git for Windows (both are on the development PC), a checkout of `bruno-bridge`, the
server's profile repository set up by the Ansible playbook (`/var/lib/bruno-slicer/profiles.git`), and SSH to the
server as its admin user with your key, without a password prompt.

1. Check that git reaches the repository the way the tool does (git's own SSH and your key), from a terminal
   (PowerShell or Git Bash). It must finish without asking anything; for a new repository it prints nothing:

   ```
   git -c core.sshCommand="ssh -o BatchMode=yes" ls-remote <admin>@<server>:/var/lib/bruno-slicer/profiles.git
   ```

   If you set your own `core.sshCommand` in git's global config, the tool uses it as it is: then check with plain
   `git ls-remote …`, and make sure that command never asks for anything either.

2. Install, from the checkout's folder:

   ```
   node tools/profile-sync/profile-sync.mts install --remote <admin>@<server>:/var/lib/bruno-slicer/profiles.git
   ```

   This copies the program to `%LOCALAPPDATA%\bruno-profile-sync\`, writes `config.json` there (the remote, nothing
   else), syncs once (the first sync: all your presets go to the server) and registers and starts the scheduled task
   **bruno profile sync** (at your logon, as you, no admin rights, no stored password, no window). The checkout is
   not used afterwards, so switching branches does not touch the running sync. To update the tool, run the same
   command again from a newer checkout: it stops the running watcher first and starts the new copy.

   The task remembers the path of the `node.exe` you installed with. Should Node move (another installer, a version
   manager), run `install` again.

   Options: `--source <folder>` for another OrcaSlicer user folder (e.g. when OrcaSlicer is logged in to an account,
   `user\<id>` instead of `user\default`); `--no-task` installs without the scheduled task.

Should Windows refuse to register the task ("access denied"), run the same command once from a PowerShell opened
with *Run as administrator*; the task still runs as you.

## Does it work?

```
node "$env:LOCALAPPDATA\bruno-profile-sync\profile-sync.mts" status
```

shows the last commit, whether the server has everything (`server   up to date` or `n commit(s) waiting`),
whether the watcher runs, the task's state (`Running`) and the last lines of the log.

To try it: save a process preset in OrcaSlicer (e.g. change a value of *0.20mm Standard @BBL P2S* and *Save as* "Sync
test"). Within a few seconds the log has `profiles: 1 changed; changed process/Sync test.json` and `status` says
`up to date`. On the server: `ls /var/lib/bruno-slicer/profiles/process/`. Delete the preset in OrcaSlicer: it is gone
on the server too.

`sync` runs one sync at once and says what happened (exit code 1 while the server is not reached):

```
node "$env:LOCALAPPDATA\bruno-profile-sync\profile-sync.mts" sync
```

With `--allow-removal` it also carries out a refused removal of many presets.

| In the log or `status` | Meaning |
| --- | --- |
| `ssh: Could not resolve hostname …` / `Connection timed out` | the server or the tailnet is away; it retries by itself |
| `Permission denied (publickey)` | the SSH key is not accepted (or needs a passphrase the background cannot type): check step 1 |
| `… does not appear to be a git repository` | the server's profile repository is not set up (yet) |
| `no OrcaSlicer user folder at …` | the source folder is wrong; reinstall with `--source` |
| `skipped, not readable as JSON …` | a preset was being written (the next sync takes it) or is broken (fix or delete it in OrcaSlicer) |
| `refused: this sync would remove n of m presets …` | many presets disappeared at once; if you meant it: `sync --allow-removal` |

## Remove

```
node "$env:LOCALAPPDATA\bruno-profile-sync\profile-sync.mts" uninstall
```

stops the watcher (through its pipe, never by a process number), removes the scheduled task and the folder `%LOCALAPPDATA%\bruno-profile-sync` (with
`--keep-data` the folder stays). Your presets in OrcaSlicer are never touched, and the presets on the server stay
as they were; to empty them, delete the files in the server's profile repository (Ansible) – a later install
continues on top of the server's history.

## Development

The tests are `test/profile-sync.test.ts` in the bridge's `npm run check` (Windows and Linux; they need `git`, not
OrcaSlicer, SSH or the network: the server is a local bare repository). Commands: `install`, `sync`, `watch`,
`status`, `uninstall`, `help`. The program is not part of the bridge's server code and reads its own environment
variables, all optional: `BRUNO_PROFILE_SYNC_HOME` (the tool's folder), `BRUNO_PROFILE_SYNC_REMOTE` and
`BRUNO_PROFILE_SYNC_SOURCE` (override `config.json`).

The server side (the Ansible role `orcaslicer`, `deploy/ansible/README.md`): a bare repository the admin user can
push to, branch `main`. Its pre-receive hook refuses only an unsafe push (a link, a submodule, a file over 1 MiB, a
preset that is no JSON object, another branch); its post-receive hook mirrors the usable presets into
`/var/lib/bruno-slicer/profiles/` with deletions and names what it leaves out (a name with `;`, more than three
folders deep) as `bruno-slicer: left out: …` in the push's output, which this program logs. The rules:
`docs/ARCHITECTURE.md`, "Slicing on the server". The
pushes are normal fast-forward pushes, never forced: should the server have commits the mirror lacks (a new PC, a
deleted mirror), the program commits the desktop's state on top of the server's history. Presets may sit in
subfolders (OrcaSlicer keeps filament presets made with *Create filament* in `filament/base/`).
