"""The server's half of run.mjs: slices projects/*.3mf below this file's folder with the wrapper `slice` beside it, the
smallest of them and an STL also several times on one plate, and stls/ together and turned.

Runs as root (the wrapper does). Reads the installed OrcaSlicer, the base presets and the packages of the running
release; writes only below its own folder, with a lock of its own.
"""
import importlib.machinery
import importlib.util
import json
import os
import pwd
import re
import shutil
import struct
import subprocess
import sys
import time
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
API = "http://127.0.0.1:8788/api"
COLOURS = ("#FFFFFF", "#1A1A1A", "#FF0000", "#0000FF")
MACHINE = "P2S 0.4 nozzle (server).json"
PROCESS = "0.20mm Standard @BBL P2S (server).json"


def ask(path):
    with urllib.request.urlopen(f"{API}/{path}", timeout=10) as answer:
        return json.load(answer)


def busy():
    """Why nothing may be sliced now, or None. An unreachable printer counts as busy unless its plug is off."""
    jobs = ask("jobs")
    jobs = jobs["jobs"] if isinstance(jobs, dict) else jobs
    if any(job["status"] in ("UPLOADING", "STARTING", "PRINTING", "PAUSED") for job in jobs):
        return "a job is on its way or prints"
    printer = ask("printer")
    if printer["connection"]["reachable"]:
        if printer["state"] not in ("idle", "finished", "failed"):
            return f"the printer is {printer['state']}"
    elif ask("plug").get("state") != "off":
        return "the printer cannot be reached, and its plug is not off"
    units = subprocess.run(["systemctl", "list-units", "bruno-slicer*", "--no-legend", "--plain"],
                           capture_output=True, text=True, check=True).stdout.strip()
    return f"a slicing runs: {units}" if units else None


def load_wrapper():
    loader = importlib.machinery.SourceFileLoader("slice_trial", HERE + "/slice")
    wrapper = importlib.util.module_from_spec(importlib.util.spec_from_loader("slice_trial", loader))
    loader.exec_module(wrapper)
    wrapper.WORK_DIR = HERE + "/work"
    wrapper.LOCK_FILE = HERE + "/lock"
    return wrapper


def peak(text):
    found = re.findall(r"Memory peak: ([^\s(]+)", text)
    return found[-1] if found else "?"


def clean(source, model, user, plate=0, copies=1):
    """The bridge's clean copy, in a unit of its own for its memory; returns (what it says, seconds, peak)."""
    started = time.monotonic()
    done = subprocess.run(
        ["systemd-run", "--wait", "--collect", "--pipe", "--quiet", "--unit=bruno-slicer-clean-trial-copy",
         f"--uid={user.pw_uid}", "-p", "PrivateNetwork=yes", "-p", "ProtectSystem=strict",
         "-p", f"ReadWritePaths={os.path.dirname(model)}", "-p", "MemoryMax=1G", "-p", "MemorySwapMax=0", "-p", "Nice=10",
         "-p", "CPUWeight=20", "--", "/usr/bin/bash", "-c",
         '/usr/bin/node --no-warnings "$@" && cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.peak"',
         "bash", HERE + "/bridge/scripts/slicer-trial/clean.mjs", source, model, str(plate), str(copies)],
        capture_output=True, text=True, timeout=300)
    seconds = time.monotonic() - started
    if done.returncode != 0:
        raise RuntimeError(f"the clean copy failed: {done.stderr[-500:]}")
    said, memory = done.stdout.strip().splitlines()[-2:]
    return json.loads(said), seconds, f"{int(memory) / 2**20:.0f}M"


def unit_like_the_bridge(folder, memory):
    """The limits and the hardening of the bridge's unit, as systemd-run takes them, writing only to `folder`."""
    with open(HERE + "/bridge.service.j2", encoding="utf-8") as file:
        lines = file.read().split("[Service]")[1].split("[Install]")[0].splitlines()
    kept = [line for line in lines
            if re.match(r"(UMask|TasksMax|OOMPolicy|NoNewPrivileges|CapabilityBoundingSet|AmbientCapabilities|Protect\w+"
                        r"|Private\w+|Restrict(?!art)\w+|LockPersonality|RemoveIPC|SystemCall\w+)=", line)]
    kept += [f"ReadWritePaths={folder}", f"MemoryMax={memory}"]
    return [part for line in kept for part in ("-p", line)]


def read(user, names):
    """Reads projects in one unit like the bridge's, then the large one in a unit whose memory runs out."""
    folder = HERE + "/work/read"
    os.mkdir(folder)
    os.chown(folder, user.pw_uid, user.pw_gid)
    good = True
    for title, memory, more, chosen in (("as the bridge", "768M", [], names),
                                        ("too little memory", "68M", ["-p", "MemorySwapMax=0"], ["../projects/large.3mf"])):
        done = subprocess.run(
            ["systemd-run", "--wait", "--collect", "--pipe", "--quiet", "--unit=bruno-slicer-read-trial-copy",
             f"--uid={user.pw_uid}", *unit_like_the_bridge(folder, memory), *more, "--", "/usr/bin/bash", "-c",
             '/usr/bin/node --no-warnings "$@"; code=$?; '
             'cd "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)" && echo "unit: peak $(($(cat memory.peak) >> 20)) MB, '
             '$(grep "^oom_kill " memory.events)"; exit $code',
             "bash", HERE + "/bridge/scripts/slicer-trial/read.mjs", folder,
             *[f"{HERE}/read/{name}" for name in chosen]],
            capture_output=True, text=True, timeout=900)
        print(f"--- {title} ({memory}): exit {done.returncode}\n{done.stdout}{done.stderr[-1500:]}", flush=True)
        good = good and done.returncode == 0
    return good


def trial(wrapper, user, group, name):
    job_id = "trial-" + re.sub(r"[^a-z0-9]", "-", name[:-4])
    work = f"{wrapper.WORK_DIR}/{job_id}"
    for folder in (work, work + "/in"):
        os.mkdir(folder)
        os.chown(folder, user.pw_uid, group)
        os.chmod(folder, 0o750)
    said, seconds, memory = clean(f"{HERE}/projects/{name}", work + "/in/model.3mf", user)
    print(f"{name}: clean copy {seconds:.1f} s, peak {memory}", flush=True)

    count = said["filaments"]
    presets = [f"trial-{number}.json" for number in range(1, count + 1)]
    for number, preset in enumerate(presets, 1):
        with open(f"{work}/in/{preset}", "w", encoding="utf-8") as file:
            json.dump({"type": "filament", "from": "User", "name": f"Trial {number}", "version": "2.5.4.0",
                       "inherits": "Bambu PLA Basic @BBL P2S"}, file)
    arrange = said["arrange"]
    for attempt in range(2):
        with open(work + "/in/job.json", "w", encoding="utf-8") as file:
            json.dump({"model": "model.3mf", "machine": MACHINE, "process": PROCESS, "filaments": presets,
                       "filament_colours": COLOURS[:count], "arrange": arrange}, file)
        started = time.monotonic()
        code = wrapper.run_job(job_id, {})
        seconds = time.monotonic() - started
        with open(work + "/out/run.log", encoding="utf-8", errors="replace") as file:
            log = file.read()
        print(f"{name}: sliced with {count} filaments (arrange {arrange}): exit {code}, {seconds:.1f} s, "
              f"peak {peak(log)}", flush=True)
        # What the bridge does when the prime tower is in the way (-101) or there is no room for it (-21).
        if code in (256 - 101, 256 - 21) and attempt == 0:
            arrange = not arrange
            continue
        break
    if code != 0:
        print(log[-1500:])
        return False
    with zipfile.ZipFile(work + "/out/model.gcode.3mf") as result:
        summary = json.loads(result.read("Metadata/plate_1.statistics.json"))["summary"]
        gcode = result.read("Metadata/plate_1.gcode").decode("utf-8", "replace")
        size = sum(entry.file_size for entry in result.infolist()) / 1e6
    multiplier = re.findall(r"^; flush_multiplier = (.*)$", gcode, re.MULTILINE)
    print(f"{name}: {summary['weight']:.1f} g, {summary['time'] / 60:.0f} min, {summary['filament_changes']} changes, "
          f"flush multiplier {multiplier}, {size:.0f} MB unpacked", flush=True)
    return True


def write_box(path, x, y, z):
    """A binary STL of a box."""
    corners = [(a * x, b * y, c * z) for a in (0, 1) for b in (0, 1) for c in (0, 1)]
    faces = ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3))
    triangles = [t for a, b, c, d in faces for t in ((a, b, c), (a, c, d))]
    with open(path, "wb") as file:
        file.write(bytes(80) + struct.pack("<I", len(triangles)))
        for triangle in triangles:
            file.write(struct.pack("<12fH", 0, 0, 0, *(v for corner in triangle for v in corners[corner]), 0))


def several(wrapper, user, group, name, copies, fits, plate=0):
    """Slices an STL (`name` None) or a project `copies` times; `fits`: whether all of them have to be there."""
    job_id = f"trial-copies-{copies}-{'project' if name else 'stl'}"
    work = f"{wrapper.WORK_DIR}/{job_id}"
    for folder in (work, work + "/in"):
        os.mkdir(folder)
        os.chown(folder, user.pw_uid, group)
        os.chmod(folder, 0o750)
    said = {"filaments": 1, "printed": 1}
    if name:
        said = clean(f"{HERE}/projects/{name}", work + "/in/model.3mf", user, plate, copies)[0]
    else:
        write_box(work + "/in/model.stl", 40, 30, 10)
    count = said["filaments"]
    presets = [f"trial-{number}.json" for number in range(1, count + 1)]
    for number, preset in enumerate(presets, 1):
        with open(f"{work}/in/{preset}", "w", encoding="utf-8") as file:
            json.dump({"type": "filament", "from": "User", "name": f"Trial {number}", "version": "2.5.4.0",
                       "inherits": "Bambu PLA Basic @BBL P2S"}, file)
    with open(work + "/in/job.json", "w", encoding="utf-8") as file:
        json.dump({"model": "model.3mf" if name else "model.stl", "machine": MACHINE, "process": PROCESS,
                   "arrange": True, "copies": copies,
                   **({"filaments": presets, "filament_colours": COLOURS[:count]} if name
                      else {"filament": presets[0]})}, file)
    started = time.monotonic()
    code = wrapper.run_job(job_id, {})
    seconds = time.monotonic() - started
    if code != 0:
        with open(work + "/out/run.log", encoding="utf-8", errors="replace") as file:
            print(file.read()[-1500:])
        return False
    with zipfile.ZipFile(work + "/out/model.gcode.3mf") as result:
        info = result.read("Metadata/slice_info.config").decode("utf-8", "replace")
    objects = len(re.findall(r"<object ", info))
    plates = len(re.findall(r"<plate>", info))
    asked = copies * said["printed"]
    good = plates == 1 and (objects == asked if fits else 0 < objects < asked)
    print(f"{name or 'an STL'} {copies} times: {seconds:.1f} s, {objects} of {asked} objects on {plates} plate(s)"
          f"{'' if good else ' – NOT AS EXPECTED'}", flush=True)
    return good


def slice_stls(wrapper, user, group, job_id, models, **more):
    """Slices STLs of stls/ on one plate; returns the exit code, the objects' names, the plates, the figures and the time."""
    work = f"{wrapper.WORK_DIR}/{job_id}"
    for folder in (work, work + "/in"):
        os.mkdir(folder)
        os.chown(folder, user.pw_uid, group)
        os.chmod(folder, 0o750)
    for index, name in enumerate(models):
        shutil.copyfile(f"{HERE}/stls/{name}", f"{work}/in/model{f'-{index + 1}' if index else ''}.stl")
    with open(f"{work}/in/filament.json", "w", encoding="utf-8") as file:
        json.dump({"type": "filament", "from": "User", "name": "Trial", "version": "2.5.4.0",
                   "inherits": "Bambu PLA Basic @BBL P2S"}, file)
    with open(work + "/in/job.json", "w", encoding="utf-8") as file:
        json.dump({"model": "model.stl", "machine": MACHINE, "process": PROCESS, "filament": "filament.json", **more},
                  file)
    started = time.monotonic()
    code = wrapper.run_job(job_id, {})
    seconds = time.monotonic() - started
    if code != 0:
        with open(work + "/out/run.log", encoding="utf-8", errors="replace") as file:
            print(file.read()[-1500:])
        return code, [], 0, {}, seconds
    with zipfile.ZipFile(work + "/out/model.gcode.3mf") as result:
        info = result.read("Metadata/slice_info.config").decode("utf-8", "replace")
        figures = json.loads(result.read("Metadata/plate_1.statistics.json"))["summary"]
    return code, re.findall(r'<object [^>]*name="([^"]*)"', info), len(re.findall(r"<plate>", info)), figures, seconds


def together(wrapper, user, group, job_id, models, counts, fits=True, **more):
    """Several STLs, each as often as `counts` says; the names the bridge counts them by have to be as it takes them."""
    code, names, plates, _, seconds = slice_stls(wrapper, user, group, job_id, models, copies=counts[0],
                                                 others=counts[1:], **more)
    found = [sum(1 for name in names if re.sub(r"_\d+$", "", name) == f"model{f'-{index + 1}' if index else ''}.stl")
             for index in range(len(models))]
    good = code == 0 and plates == 1 and sum(found) == len(names)
    good = good and (found == counts if fits else 0 < sum(found) < sum(counts))
    print(f"{' + '.join(models)} {counts} {more or ''}: exit {code}, {seconds:.1f} s, {found} on {plates} plate(s)"
          f"{'' if good else f' – NOT AS EXPECTED: {names[:12]}'}", flush=True)
    return good


def turned(wrapper, user, group):
    """The wedge turned by OrcaSlicer and by the bridge: the same print."""
    prints = [slice_stls(wrapper, user, group, f"trial-turned-{index}", [name], **more)[3]
              for index, (name, more) in enumerate((("wedge.stl", {"rotate": {"x": 90, "y": -90, "z": 30}}),
                                                    ("wedge-turned.stl", {}), ("wedge.stl", {})))]
    figures = [(one.get("layer_count"), round(one.get("weight", 0), 2)) for one in prints]
    good = figures[0] == figures[1] != figures[2]
    print(f"turned by OrcaSlicer {figures[0]}, by the bridge {figures[1]}, not turned {figures[2]} (layers, g)"
          f"{'' if good else ' – NOT AS EXPECTED'}", flush=True)
    return good


def main():
    wrapper = load_wrapper()
    user = pwd.getpwuid(int(os.environ["SUDO_UID"]))
    group = wrapper.grp.getgrnam(wrapper.SLICER_GROUP).gr_gid
    os.chmod(HERE, 0o755)
    os.mkdir(wrapper.WORK_DIR, 0o755)
    os.symlink("/opt/bruno-bridge/current/node_modules", HERE + "/bridge/node_modules")
    good = True
    names = sorted(os.listdir(HERE + "/read"), key=lambda n: os.path.getsize(f"{HERE}/read/{n}"))
    if names:
        why = busy()
        if why:
            print(f"stopped before reading: {why}")
            return 2
        good = read(user, names)
    # Only a plate of it, below.
    several_plates = "plates.3mf"
    names = [name for name in os.listdir(HERE + "/projects") if name != several_plates]
    for name in sorted(names, key=lambda n: os.path.getsize(f"{HERE}/projects/{n}")):
        why = busy()
        if why:
            print(f"stopped before {name}: {why}")
            return 2
        good = trial(wrapper, user, group, name) and good
    # Plate 2 has one object in two places and another one.
    for name, copies, fits, plate in ((None, 4, True, 0), (None, 100, False, 0), ("two-colours.3mf", 3, True, 0),
                                      (several_plates, 2, True, 2), (several_plates, 5, True, 2),
                                      (several_plates, 60, False, 2)):
        why = busy()
        if why:
            print(f"stopped before the copies: {why}")
            return 2
        good = several(wrapper, user, group, name, copies, fits, plate) and good
    why = busy()
    if why:
        print(f"stopped before the several models: {why}")
        return 2
    bar, block, wedge = "bar.stl", "block.stl", "wedge.stl"
    for number, (models, counts, fits, more) in enumerate((
            ([bar, block], [2, 2], True, {}), ([bar, block], [1, 1], True, {}), ([bar, block, wedge], [1, 5, 3], True, {}),
            ([wedge, bar], [2, 1], True, {"orient": True}), ([bar, block], [20, 30], False, {}),
            ([block, bar], [50, 50], False, {}))):
        good = together(wrapper, user, group, f"trial-together-{number}", models, counts, fits, **more) and good
    good = turned(wrapper, user, group) and good
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
