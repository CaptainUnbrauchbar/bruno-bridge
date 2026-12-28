"""Tests of the slicing wrapper (files/slice), the profile repository's hook (files/profiles-hook) and the base
presets (files/presets).

    python -I -m unittest discover -s deploy/ansible/roles/orcaslicer/tests -v

The checks of job.json and the command lines run anywhere (also on Windows); the file handling and the hook's git
round trip need Linux (descriptor-relative calls, the hooks' shebang) and are skipped elsewhere. Run them on the
server, or in WSL, before a change to either script is deployed.
"""

import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

FILES = Path(__file__).resolve().parent.parent / "files"
LINUX = sys.platform.startswith("linux")


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


slice_ = load("bruno_slice", FILES / "slice")
hook = load("bruno_profiles_hook", FILES / "profiles-hook")


def job_bytes(**changes):
    job = {"model": "model.stl", "machine": "m.json", "process": "p.json", "filament": "filament.json"}
    job.update(changes)
    return json.dumps(job).encode()


def project_bytes(**changes):
    job = {"model": "model.3mf", "machine": "m.json", "process": "p.json", "filaments": ["filament-1.json", "b.json"],
           "filament_colours": ["#FFFFFF", "#1a2B3c"], "arrange": False}
    job.update(changes)
    return json.dumps(job).encode()


class ParseJob(unittest.TestCase):
    def test_byte_order_mark(self):
        self.assertEqual(slice_.parse_job(b"\xef\xbb\xbf" + job_bytes())["model"], "model.stl")

    def test_minimal_job_gets_the_defaults(self):
        job = slice_.parse_job(job_bytes())
        self.assertEqual(job["rotate"], {"x": 0, "y": 0, "z": 0})
        self.assertIs(job["orient"], False)
        self.assertIs(job["thumbnails"], True)
        self.assertEqual(job["bed_type"], "Textured PEI Plate")
        self.assertIsNone(job["filament_colour"])

    def test_full_job(self):
        job = slice_.parse_job(job_bytes(rotate={"x": 90, "y": -45.5, "z": 0}, orient=True, thumbnails=False,
                                         bed_type="Cool Plate", filament_colour="#1A2b3C"))
        self.assertEqual(job["rotate"], {"x": 90, "y": -45.5, "z": 0})
        self.assertEqual(job["filament_colour"], "#1A2b3C")

    def test_preset_in_a_subfolder(self):
        self.assertEqual(slice_.parse_job(job_bytes(filament="base/My PLA.json"))["filament"], "base/My PLA.json")

    def test_refusals(self):
        cases = {
            "not json": b"{",
            "not an object": b"[]",
            "unknown key": job_bytes(extra=1),
            "missing key": json.dumps({"model": "model.stl"}).encode(),
            "duplicate key": b'{"model":"model.stl","model":"model.3mf","machine":"m.json","process":"p.json",'
                             b'"filament":"f.json"}',
            "other model": job_bytes(model="../model.stl"),
            "another 3mf": job_bytes(model="project.3mf"),
            "no filament": json.dumps({"model": "model.stl", "machine": "m.json", "process": "p.json"}).encode(),
            "both filaments": job_bytes(filaments=["a.json"], filament_colours=["#FFFFFF"]),
            "filaments no list": project_bytes(filaments="a.json"),
            "filaments empty": project_bytes(filaments=[], filament_colours=[]),
            "too many filaments": project_bytes(filaments=[f"{i}.json" for i in range(17)],
                                                filament_colours=["#FFFFFF"] * 17),
            "semicolon in a list": project_bytes(filaments=["a;b.json", "c.json"]),
            "filament twice": project_bytes(filaments=["a.json", "a.json"]),
            "not a name in a list": project_bytes(filaments=["a.json", 1]),
            "colours missing": project_bytes(filament_colours=None),
            "a colour short": project_bytes(filament_colours=["#FFFFFF"]),
            "a colour wrong": project_bytes(filament_colours=["#FFFFFF", "red;x"]),
            "colours of one filament": job_bytes(filament_colours=["#FFFFFF"]),
            "colour and list": project_bytes(filament_colour="#FFFFFF"),
            "arrange not bool": job_bytes(arrange=0),
            "no copy": job_bytes(copies=0),
            "too many copies": job_bytes(copies=101),
            "copies bool": job_bytes(copies=True),
            "copies no whole number": job_bytes(copies=2.5),
            "copies as text": job_bytes(copies="2"),
            "copies without arranging": project_bytes(copies=2),
            "others no list": job_bytes(others=2),
            "others with none of one": job_bytes(others=[1, 0]),
            "others bool": job_bytes(others=[True]),
            "others no whole number": job_bytes(others=[1.5]),
            "others by name": job_bytes(others=["../model.stl"]),
            "too many others": job_bytes(others=[1] * 16),
            "too many of all": job_bytes(copies=60, others=[41]),
            "others of a project": project_bytes(arrange=True, others=[1]),
            "others turned": job_bytes(others=[1], rotate={"z": 90}),
            "others without arranging": job_bytes(others=[1], arrange=False),
            "parent folder": job_bytes(machine="../m.json"),
            "hidden folder": job_bytes(filament=".base/f.json"),
            "too deep": job_bytes(filament="a/b/c/d/f.json"),
            "absolute": job_bytes(filament="/f.json"),
            "semicolon": job_bytes(process="a;b.json"),
            "hidden preset": job_bytes(process=".p.json"),
            "no .json": job_bytes(filament="filament"),
            "control character": job_bytes(filament="a\nb.json"),
            "rotate too far": job_bytes(rotate={"x": 400}),
            "rotate not a number": job_bytes(rotate={"x": "90"}),
            "rotate bool": job_bytes(rotate={"x": True}),
            "rotate other axis": job_bytes(rotate={"w": 1}),
            "NaN": b'{"model":"model.stl","machine":"m.json","process":"p.json","filament":"f.json",'
                   b'"rotate":{"x":NaN}}',
            "orient not bool": job_bytes(orient=1),
            "bed type": job_bytes(bed_type="Glass"),
            "colour": job_bytes(filament_colour="red"),
            "colour short": job_bytes(filament_colour="#FFF"),
            "too large": b" " * (slice_.JOB_MAX_BYTES + 1),
        }
        for label, raw in cases.items():
            with self.subTest(label), self.assertRaises(slice_.Refused):
                slice_.parse_job(raw)


class CheckPreset(unittest.TestCase):
    def test_needs_name_and_version(self):
        slice_.check_preset(b'{"name": "a", "version": "2.5.4.0", "type": "process", "from": "User"}', "process",
                            "a.json")
        slice_.check_preset(b'\xef\xbb\xbf{"name": "a", "version": "1", "from": "User"}', "process", "a.json")
        for raw in (b'{"version": "2.5.4.0", "from": "User"}', b'{"name": "a", "from": "User"}', b"[]", b"{",
                    b'{"name": "a", "version": "1"}',
                    b'{"name": "a", "version": "1", "from": "User", "type": "machine"}'):
            with self.subTest(raw), self.assertRaises(slice_.Refused):
                slice_.check_preset(raw, "process", "a.json")


class BasePresets(unittest.TestCase):
    """The presets the role installs into base/: OrcaSlicer 2.5.4's own for the P2S, per nozzle (resources/profiles/
    BBL/machine and process at tag v2.5.4; for the 0.4 mm nozzle the owner's choice of them)."""

    NOZZLES = ("0.2", "0.4", "0.6", "0.8")
    PROCESS = {
        "0.2": ("0.08mm High Quality", "0.10mm Standard", "0.12mm Balanced Quality"),
        "0.4": ("0.16mm High Quality", "0.16mm Standard", "0.20mm High Quality", "0.20mm Standard",
                "0.24mm Standard"),
        "0.6": ("0.18mm Balanced Quality", "0.24mm Balanced Quality", "0.30mm Standard"),
        "0.8": ("0.24mm Balanced Quality", "0.32mm Balanced Quality", "0.40mm Standard"),
    }

    @staticmethod
    def presets(kind):
        return {path.name: path.read_bytes() for path in sorted((FILES / "presets" / kind).iterdir())}

    def test_every_file_is_a_preset_the_wrapper_takes(self):
        names = []
        for kind in ("machine", "process"):
            for file, raw in self.presets(kind).items():
                with self.subTest(file):
                    self.assertTrue(slice_.is_preset_path(file))
                    slice_.check_preset(raw, kind, file)
                    preset = json.loads(raw)
                    # OrcaSlicer knows a preset by its name, the wrapper by its file: one and the same.
                    self.assertEqual(preset["name"] + ".json", file)
                    self.assertEqual(preset["from"], "User")
                    self.assertEqual(preset["type"], kind)
                    self.assertEqual(preset["version"], "2.5.4.0")
                    # A user preset with the name of a system preset would stand in its place.
                    self.assertTrue(preset["name"].endswith(" (server)"))
                    self.assertNotEqual(preset["name"], preset["inherits"])
                    self.assertNotIn("post_process", preset)
                    names.append(preset["name"])
        self.assertEqual(len(names), len(set(names)))
        self.assertFalse((FILES / "presets" / "filament").exists())

    def test_a_printer_preset_per_nozzle_and_flow_type(self):
        expected = {}
        for nozzle in self.NOZZLES:
            system = f"Bambu Lab P2S {nozzle} nozzle"
            expected[f"P2S {nozzle} nozzle (server).json"] = (system, ["Standard"])
            expected[f"P2S {nozzle} nozzle HF (server).json"] = (system, ["High Flow"])
        found = {file: (preset["inherits"], preset["default_nozzle_volume_type"])
                 for file, preset in ((file, json.loads(raw)) for file, raw in self.presets("machine").items())}
        self.assertEqual(found, expected)

    def test_the_process_presets_of_each_nozzle_without_and_with_tree_supports(self):
        expected = {}
        for nozzle, names in self.PROCESS.items():
            for name in names:
                # OrcaSlicer names the preset of the 0.4 mm nozzle without the nozzle.
                system = f"{name} @BBL P2S" + ("" if nozzle == "0.4" else f" {nozzle} nozzle")
                expected[f"{system} (server).json"] = {"inherits": system, "enable_support": "0"}
                tree = {"inherits": system, "enable_support": "1", "support_type": "tree(auto)"}
                if nozzle == "0.8":
                    # OrcaSlicer 2.5.4 refuses its default tip of 0.8 mm with this nozzle's support line of 0.82 mm.
                    tree["tree_support_tip_diameter"] = "0.82"
                expected[f"{system} - tree supports (server).json"] = tree
        found = {}
        for file, raw in self.presets("process").items():
            preset = json.loads(raw)
            found[file] = {key: value for key, value in preset.items()
                           if key not in ("type", "from", "name", "version")}
        self.assertEqual(found, expected)
        self.assertEqual(len(found), 28)


class SanitizePreset(unittest.TestCase):
    def test_post_process_is_emptied(self):
        raw = b'{"name": "p", "version": "1", "post_process": ["C:\\\\tools\\\\script.py --x"]}'
        self.assertEqual(json.loads(slice_.sanitize_preset(raw))["post_process"], [])
        self.assertEqual(json.loads(slice_.sanitize_preset(raw))["name"], "p")

    def test_others_unchanged_or_left_out(self):
        raw = b'{"name": "p", "version": "1"}'
        self.assertIs(slice_.sanitize_preset(raw), raw)
        self.assertIsNone(slice_.sanitize_preset(b"["))
        self.assertEqual(slice_.sanitize_preset(b'\xef\xbb\xbf{"name": "p"}'), b'{"name": "p"}')
        self.assertEqual(json.loads(slice_.sanitize_preset(b'\xef\xbb\xbf{"post_process": ["x"]}'))["post_process"], [])
        self.assertIsNone(slice_.sanitize_preset(b"[]"))


class CommandLines(unittest.TestCase):
    presets = {"machine": ["/d/m.json"], "process": ["/d/p.json"], "filament": ["/d/f.json"]}

    def test_orca_argv(self):
        job = slice_.parse_job(job_bytes(rotate={"x": 90, "y": 0, "z": 12.5}, filament_colour="#FF0000"))
        argv = slice_.orca_argv(job, "/o/AppRun", "/w/datadir", "/w/out", ["/w/datadir/input/model.stl"], self.presets)
        self.assertEqual(argv[:4], ["/usr/bin/xvfb-run", "-a", "-s", "-screen 0 1280x800x24"])
        self.assertEqual(argv[-1], "/w/datadir/input/model.stl")
        joined = " ".join(argv)
        self.assertIn("--load-settings /d/m.json;/d/p.json --load-filaments /d/f.json --orient 0", joined)
        self.assertIn("--rotate-x 90 --rotate-y 0 --rotate 12.5", joined)
        self.assertIn("--ensure-on-bed", argv)
        self.assertIn("--filament-colour #FF0000", joined)
        self.assertIn("--curr-bed-type", argv)
        self.assertEqual(argv[argv.index("--curr-bed-type") + 1], "Textured PEI Plate")
        self.assertEqual(argv[argv.index("--export-3mf") + 1], "model.gcode.3mf")

    def test_a_project_in_several_filaments(self):
        job = slice_.parse_job(project_bytes())
        self.assertEqual(slice_.selected_presets(job, "filament"), ["filament-1.json", "b.json"])
        presets = dict(self.presets, filament=["/d/1.json", "/d/b.json"])
        argv = slice_.orca_argv(job, "/o/AppRun", "/d", "/o", ["/d/input/model.3mf"], presets)
        self.assertEqual(argv[argv.index("--load-filaments") + 1], "/d/1.json;/d/b.json")
        self.assertEqual(argv[argv.index("--filament-colour") + 1], "#FFFFFF;#1a2B3c")
        self.assertEqual(argv[argv.index("--arrange") + 1], "0")
        self.assertEqual(argv[argv.index("--slice") + 1], "1")
        self.assertIn("--allow-newer-file", argv)

    def test_only_several_filaments_get_the_flush_multiplier(self):
        def argv(data):
            return slice_.orca_argv(slice_.parse_job(data), "/o/AppRun", "/d", "/o", ["/m"], self.presets)

        several = argv(project_bytes())
        self.assertEqual(several[several.index("--flush-multiplier") + 1], "1")
        self.assertNotIn("--flush-multiplier", argv(project_bytes(filaments=["a.json"], filament_colours=["#FFFFFF"])))
        self.assertNotIn("--flush-multiplier", argv(job_bytes()))

    def test_an_stl_is_sliced_as_before(self):
        argv = slice_.orca_argv(slice_.parse_job(job_bytes()), "/o/AppRun", "/d", "/o", ["/m"], self.presets)
        self.assertEqual(argv[argv.index("--arrange") + 1], "1")
        self.assertEqual(argv[argv.index("--slice") + 1], "0")
        self.assertNotIn("--allow-newer-file", argv)

    def test_copies(self):
        def argv(data):
            return slice_.orca_argv(slice_.parse_job(data), "/o/AppRun", "/d", "/o", ["/m"], self.presets)

        stl = argv(job_bytes(copies=6))
        self.assertEqual(stl[stl.index("--clone-objects") + 1], "6")
        self.assertEqual(stl[stl.index("--slice") + 1], "1")
        self.assertNotIn("--repetitions", stl)
        project = argv(project_bytes(arrange=True, copies=100))
        self.assertEqual(project[project.index("--repetitions") + 1], "100")
        self.assertEqual(project[project.index("--slice") + 1], "1")
        self.assertNotIn("--clone-objects", project)
        for one in (argv(job_bytes(copies=1)), argv(project_bytes(copies=1))):
            self.assertNotIn("--clone-objects", one)
            self.assertNotIn("--repetitions", one)
        self.assertEqual(argv(job_bytes(copies=1)), argv(job_bytes()))

    def test_several_models(self):
        job = slice_.parse_job(job_bytes(copies=2, others=[1, 3]))
        self.assertEqual(slice_.model_files(job), ["model.stl", "model-2.stl", "model-3.stl"])
        models = [f"/d/input/{name}" for name in slice_.model_files(job)]
        argv = slice_.orca_argv(job, "/o/AppRun", "/d", "/o", models, self.presets)
        self.assertEqual(argv[argv.index("--clone-objects") + 1], "2,1,3")
        self.assertEqual(argv[argv.index("--slice") + 1], "1")
        self.assertEqual(argv[-3:], models)
        # One of each: still a number for every file, and one plate for all.
        single = slice_.parse_job(job_bytes(others=[1]))
        argv = slice_.orca_argv(single, "/o/AppRun", "/d", "/o", models[:2], self.presets)
        self.assertEqual(argv[argv.index("--clone-objects") + 1], "1,1")
        self.assertEqual(argv[argv.index("--slice") + 1], "1")
        self.assertEqual(slice_.model_files(slice_.parse_job(project_bytes())), ["model.3mf"])

    def test_without_pictures_and_colour(self):
        job = slice_.parse_job(job_bytes(thumbnails=False, orient=True))
        argv = slice_.orca_argv(job, "/o/AppRun", "/d", "/o", ["/m"], self.presets)
        self.assertEqual(argv[0], "/o/AppRun")
        self.assertNotIn("--filament-colour", argv)
        self.assertEqual(argv[argv.index("--orient") + 1], "1")

    def test_systemd_run_argv(self):
        limits = slice_.limits_from_env({})
        argv = slice_.systemd_run_argv("abcdefgh", "/w/abcdefgh", "/w/abcdefgh/out", "/w/abcdefgh/datadir",
                                       ["/o/AppRun"], limits)
        props = [argv[i + 1] for i, a in enumerate(argv) if a == "-p"]
        for wanted in ("PrivateNetwork=yes", "ProtectSystem=strict", "ProtectHome=yes", "NoNewPrivileges=yes",
                       "ReadWritePaths=/w/abcdefgh", "MemoryMax=3G", "MemorySwapMax=0", "RuntimeMaxSec=900", "Nice=10",
                       "CPUWeight=20", "WorkingDirectory=/w/abcdefgh/out"):
            self.assertIn(wanted, props)
        self.assertEqual([p for p in props if p.startswith("ReadWritePaths")], ["ReadWritePaths=/w/abcdefgh"])
        self.assertIn("--uid=orca", argv)
        self.assertEqual(argv[argv.index("--") + 1:][-1], "/o/AppRun")

    def test_memory_limit_allows_no_swap(self):
        # MemoryMax alone only moves OrcaSlicer into swap; MemorySwapMax=0 makes the limit end the run.
        for env in ({}, {"SLICER_MEMORY_MAX": "48M"}, {"SLICER_MEMORY_SWAP_MAX": "16G", "MemorySwapMax": "infinity"}):
            with self.subTest(env):
                argv = slice_.systemd_run_argv("abcdefgh", "/w/abcdefgh", "/w/abcdefgh/out", "/w/abcdefgh/datadir",
                                               ["/o/AppRun"], slice_.limits_from_env(env))
                props = [argv[i + 1] for i, a in enumerate(argv) if a == "-p"]
                self.assertEqual([p for p in props if p.startswith("MemorySwapMax")], ["MemorySwapMax=0"])
                self.assertEqual([p for p in props if p.startswith("MemoryMax")],
                                 [f"MemoryMax={env.get('SLICER_MEMORY_MAX', '3G')}"])
                # Each property is one argument after its own -p: none can carry a second one.
                self.assertTrue(all(argv[i - 1] == "-p" for i, a in enumerate(argv) if a.startswith("Memory")))

    def test_limits_refuse_injection(self):
        self.assertEqual(slice_.limits_from_env({"SLICER_MEMORY_MAX": "2G"})["memory_max"], "2G")
        for env in ({"SLICER_MEMORY_MAX": "3G -p User=root"}, {"SLICER_RUNTIME_MAX_SEC": "0"},
                    {"SLICER_NICE": "-5"}):
            with self.subTest(env), self.assertRaises(ValueError):
                slice_.limits_from_env(env)

    def test_summary_result(self):
        text = "Running as unit: x.service\nFinished with result: timeout\nMain processes terminated with: ..."
        self.assertEqual(slice_.summary_result(text), "timeout")
        self.assertIsNone(slice_.summary_result(""))
        # What systemd-run prints when the memory limit ended the run; the bridge reads the same line from run.log.
        killed = ("Running as unit: bruno-slicer-orca-x.service\nFinished with result: oom-kill\n"
                  "Main processes terminated with: code=killed, status=9/KILL\nMemory peak: 48.0M")
        self.assertEqual(slice_.summary_result(killed), "oom-kill")

    def test_id_pattern(self):
        for good in ("abcdefgh", "0123-4567-89ab", "a" * 64):
            self.assertTrue(slice_.ID_PATTERN.fullmatch(good))
        for bad in ("short", "a" * 65, "ABCDEFGH", "abcd/efgh", "abcd.efgh", "../abcdef"):
            self.assertFalse(slice_.ID_PATTERN.fullmatch(bad))


@unittest.skipUnless(LINUX, "descriptor-relative file calls need Linux")
class Files(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        for kind in ("machine", "process", "filament"):
            (self.root / "base" / kind).mkdir(parents=True)
            (self.root / "profiles" / kind).mkdir(parents=True)
        bundles = self.root / "orca" / "resources" / "profiles"
        bundles.mkdir(parents=True)
        for bundle in slice_.SYSTEM_BUNDLES:
            (bundles / bundle).write_bytes(b"bundle")
        self.work = self.root / "work" / "abcdefgh"
        (self.work / "in").mkdir(parents=True)
        self.patch = {"BASE_DIR": str(self.root / "base"), "PROFILES_DIR": str(self.root / "profiles"),
                      "ORCA_DIR": str(self.root / "orca"), "WORK_DIR": str(self.root / "work")}
        self.saved = {k: getattr(slice_, k) for k in self.patch}
        for k, v in self.patch.items():
            setattr(slice_, k, v)
        self.addCleanup(lambda: [setattr(slice_, k, v) for k, v in self.saved.items()])

    @staticmethod
    def preset(name, kind):
        return json.dumps({"type": kind, "from": "User", "name": name, "version": "2.5.4.0"}).encode()

    def run_compose(self, job):
        run = slice_.Job("abcdefgh")
        run.work_fd = slice_.open_dir(str(self.work))
        in_fd = slice_.open_dir("in", run.work_fd)
        try:
            slice_.compose(job, run, in_fd, os.getuid(), os.getgid())
        finally:
            os.close(in_fd)
            os.close(run.work_fd)

    def test_compose_a_project_with_its_filaments(self):
        (self.root / "base/machine/m.json").write_bytes(self.preset("m", "machine"))
        (self.root / "base/process/p.json").write_bytes(self.preset("p", "process"))
        (self.root / "profiles/filament/b.json").write_bytes(self.preset("desktop", "filament"))
        (self.work / "in/filament-1.json").write_bytes(self.preset("spool 1", "filament"))
        (self.work / "in/model.3mf").write_bytes(b"PK")
        (self.work / "project.3mf").write_bytes(b"not to be read")
        self.run_compose(slice_.parse_job(project_bytes()))
        user = self.work / "datadir/user/default/filament"
        self.assertEqual(json.loads((user / "filament-1.json").read_text())["name"], "spool 1")
        self.assertEqual(json.loads((user / "b.json").read_text())["name"], "desktop")
        self.assertEqual(os.listdir(self.work / "datadir/input"), ["model.3mf"])
        (self.work / "in/filament-1.json").unlink()
        shutil.rmtree(self.work / "datadir")
        with self.assertRaises(slice_.Refused):
            self.run_compose(slice_.parse_job(project_bytes()))

    def test_compose_and_lookup_order(self):
        (self.root / "base/machine/m.json").write_bytes(self.preset("base machine", "machine"))
        (self.root / "profiles/machine/m.json").write_bytes(self.preset("desktop machine", "machine"))
        (self.root / "profiles/machine/other.json").write_bytes(self.preset("other", "machine"))
        (self.root / "profiles/process/p.json").write_bytes(
            json.dumps({"name": "desktop process", "version": "1", "from": "User", "post_process": ["/x.sh"]}).encode())
        (self.root / "base/process/.hidden.json").write_bytes(b"x")
        (self.work / "in/filament.json").write_bytes(self.preset("spool", "filament"))
        (self.root / "profiles/filament/base").mkdir()
        (self.root / "profiles/filament/base/made.json").write_bytes(self.preset("made", "filament"))
        os.symlink(self.root / "base", self.root / "profiles/filament/linked")
        (self.work / "in/model.stl").write_bytes(b"solid x\nendsolid x\n")
        job = slice_.parse_job(job_bytes())
        self.run_compose(job)
        user = self.work / "datadir/user/default"
        self.assertEqual(json.loads((user / "machine/m.json").read_text())["name"], "base machine")
        self.assertTrue((user / "machine/other.json").exists())
        self.assertEqual(json.loads((user / "process/p.json").read_text())["name"], "desktop process")
        self.assertEqual(json.loads((user / "process/p.json").read_text())["post_process"], [])
        self.assertEqual(json.loads((self.root / "profiles/process/p.json").read_text())["post_process"], ["/x.sh"])
        self.assertFalse((user / "process/.hidden.json").exists())
        self.assertEqual(json.loads((user / "filament/filament.json").read_text())["name"], "spool")
        self.assertEqual(json.loads((user / "filament/base/made.json").read_text())["name"], "made")
        self.assertFalse((user / "filament/linked").exists())
        self.assertEqual((self.work / "datadir/input/model.stl").read_bytes(), b"solid x\nendsolid x\n")
        self.assertEqual(sorted(os.listdir(self.work / "datadir/system")), sorted(slice_.SYSTEM_BUNDLES))

    def test_compose_several_models(self):
        (self.root / "base/machine/m.json").write_bytes(self.preset("m", "machine"))
        (self.root / "base/process/p.json").write_bytes(self.preset("p", "process"))
        (self.work / "in/filament.json").write_bytes(self.preset("spool", "filament"))
        for name in ("model.stl", "model-2.stl", "model-3.stl", "model-4.stl"):
            (self.work / "in" / name).write_bytes(name.encode())
        job = slice_.parse_job(job_bytes(others=[1, 3]))
        self.run_compose(job)
        copied = self.work / "datadir/input"
        # The fourth is not in the job.
        self.assertEqual(sorted(os.listdir(copied)), ["model-2.stl", "model-3.stl", "model.stl"])
        for path in copied.iterdir():
            self.assertEqual(path.read_bytes(), path.name.encode())
        shutil.rmtree(self.work / "datadir")
        (self.work / "in/model-3.stl").unlink()
        with self.assertRaises(slice_.Refused):
            self.run_compose(job)
        os.symlink(self.work / "in/model-4.stl", self.work / "in/model-3.stl")
        shutil.rmtree(self.work / "datadir", ignore_errors=True)
        with self.assertRaises(slice_.Refused):
            self.run_compose(job)

    def test_links_in_the_work_folder_are_refused(self):
        secret = self.root / "secret.json"
        secret.write_bytes(self.preset("secret", "filament"))
        (self.root / "base/machine/m.json").write_bytes(self.preset("m", "machine"))
        (self.root / "base/process/p.json").write_bytes(self.preset("p", "process"))
        os.symlink(secret, self.work / "in/filament.json")
        (self.work / "in/model.stl").write_bytes(b"x")
        with self.assertRaises(slice_.Refused):
            self.run_compose(slice_.parse_job(job_bytes()))

    def test_preset_from_a_subfolder_of_profiles(self):
        (self.root / "base/machine/m.json").write_bytes(self.preset("m", "machine"))
        (self.root / "base/process/p.json").write_bytes(self.preset("p", "process"))
        (self.root / "profiles/filament/base").mkdir()
        (self.root / "profiles/filament/base/made.json").write_bytes(self.preset("made", "filament"))
        (self.work / "in/model.stl").write_bytes(b"x")
        self.run_compose(slice_.parse_job(job_bytes(filament="base/made.json")))
        self.assertTrue((self.work / "datadir/user/default/filament/base/made.json").exists())

    def test_hard_links_are_refused(self):
        (self.root / "base/machine/m.json").write_bytes(self.preset("m", "machine"))
        (self.root / "base/process/p.json").write_bytes(self.preset("p", "process"))
        (self.root / "other.json").write_bytes(self.preset("f", "filament"))
        os.link(self.root / "other.json", self.work / "in/filament.json")
        (self.work / "in/model.stl").write_bytes(b"x")
        with self.assertRaisesRegex(slice_.Refused, "more than one name"):
            self.run_compose(slice_.parse_job(job_bytes()))

    def test_model_is_copied_and_limited(self):
        (self.root / "base/machine/m.json").write_bytes(self.preset("m", "machine"))
        (self.root / "base/process/p.json").write_bytes(self.preset("p", "process"))
        (self.work / "in/filament.json").write_bytes(self.preset("f", "filament"))
        (self.work / "in/model.stl").write_bytes(b"s" * 5000)
        self.run_compose(slice_.parse_job(job_bytes()))
        self.assertEqual((self.work / "datadir/input/model.stl").read_bytes(), b"s" * 5000)
        shutil.rmtree(self.work / "datadir")
        saved = slice_.MODEL_MAX_BYTES
        slice_.MODEL_MAX_BYTES = 4000
        self.addCleanup(setattr, slice_, "MODEL_MAX_BYTES", saved)
        with self.assertRaisesRegex(slice_.Refused, "too large"):
            self.run_compose(slice_.parse_job(job_bytes()))

    def test_missing_preset_is_refused(self):
        (self.work / "in/model.stl").write_bytes(b"x")
        with self.assertRaisesRegex(slice_.Refused, "in none of"):
            self.run_compose(slice_.parse_job(job_bytes()))

    def test_chown_tree_and_remove_entry_follow_no_link(self):
        out = self.work / "out"
        (out / "sub").mkdir(parents=True)
        (out / "sub/file").write_bytes(b"x")
        target = self.root / "outside"
        target.mkdir()
        os.symlink(target, out / "link")
        fd = slice_.open_dir(str(out))
        try:
            slice_.chown_tree(fd, os.getuid(), os.getgid())
        finally:
            os.close(fd)
        work_fd = slice_.open_dir(str(self.work))
        try:
            slice_.remove_entry(work_fd, "out")
        finally:
            os.close(work_fd)
        self.assertFalse(out.exists())
        self.assertTrue(target.exists())


class HookRules(unittest.TestCase):
    def test_usable_paths(self):
        for path in ("process/0.20mm Standard - x.json", "filament/base/My PLA.json", "machine/a/b/c/m.json"):
            self.assertIsNone(hook.unusable(path), path)
        for path in ("process/a.info", "other/a.json", "a.json", "README.md", "process/.sub/a.json",
                     "process/a/b/c/d/e.json", "process/.a.json", "process/a;b.json",
                     "process/" + "x" * 200 + ".json"):
            self.assertIsNotNone(hook.unusable(path), path)

    def test_content(self):
        self.assertIsNone(hook.check_content(b'{"name": "a"}'))
        self.assertIsNone(hook.check_content(b'\xef\xbb\xbf{"name": "a"}'))
        for raw in (b"[]", b"{", b"\xff"):
            self.assertIsNotNone(hook.check_content(raw))


@unittest.skipUnless(LINUX and shutil.which("git"), "the hooks run under Linux with git")
class HookRoundTrip(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.bare = self.root / "profiles.git"
        self.export = self.root / "profiles"
        self.clone = self.root / "clone"
        self.env = {**os.environ, "BRUNO_SLICER_PROFILES_DIR": str(self.export), "GIT_AUTHOR_NAME": "t",
                    "GIT_AUTHOR_EMAIL": "t@example.invalid", "GIT_COMMITTER_NAME": "t",
                    "GIT_COMMITTER_EMAIL": "t@example.invalid"}
        self.git("init", "-q", "--bare", "-b", "main", str(self.bare))
        for name in ("pre-receive", "post-receive"):
            shutil.copy(FILES / "profiles-hook", self.bare / "hooks" / name)
            os.chmod(self.bare / "hooks" / name, 0o755)
        self.git("init", "-q", "-b", "main", str(self.clone))

    def git(self, *args, check=True):
        return subprocess.run(["git", *args], env=self.env, capture_output=True, text=True, check=check)

    def commit_and_push(self, files, branch="main"):
        for path, content in files.items():
            target = self.clone / path
            if content is None:
                target.unlink()
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        self.git("-C", str(self.clone), "add", "-A")
        self.git("-C", str(self.clone), "commit", "-q", "--allow-empty", "-m", "x")
        return self.git("-C", str(self.clone), "push", "-q", "--force", str(self.bare), f"HEAD:{branch}",
                        check=False)

    def test_export_and_refusals(self):
        done = self.commit_and_push({"process/a.json": b'{"name": "a"}', "machine/m.json": b'{"name": "m"}',
                                     "README.md": b"x", "process/bom.json": b'\xef\xbb\xbf{"name": "b"}'})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual((self.export / "process/a.json").read_bytes(), b'{"name": "a"}')
        self.assertTrue((self.export / "process/bom.json").exists())
        self.assertFalse((self.export / "README.md").exists())

        # Unusable names are pushed, left out of the export and named in the output.
        done = self.commit_and_push({"process/x.info": b"x", "process/a;b.json": b'{"name": "c"}'})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("left out: process/x.info", done.stderr + done.stdout)
        self.assertIn("left out: process/a;b.json", done.stderr + done.stdout)
        self.assertFalse((self.export / "process/x.info").exists())
        self.assertFalse((self.export / "process/a;b.json").exists())

        # Unsafe: a preset that is no JSON object, also in an earlier commit of the same push.
        (self.clone / "process/bad.json").write_bytes(b"[1]")
        self.git("-C", str(self.clone), "add", "-A")
        self.git("-C", str(self.clone), "commit", "-q", "-m", "bad")
        refused = self.commit_and_push({"process/bad.json": None})
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("process/bad.json: not a JSON object", refused.stderr)
        self.git("-C", str(self.clone), "reset", "-q", "--hard", "HEAD~2")

        # Unsafe: a link, a file larger than 1 MiB.
        os.symlink("a.json", self.clone / "process/link.json")
        refused = self.commit_and_push({})
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("process/link.json: a link", refused.stderr)
        self.git("-C", str(self.clone), "reset", "-q", "--hard", "HEAD~1")
        refused = self.commit_and_push({"process/big.txt": b"x" * (hook.MAX_BYTES + 1)})
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("process/big.txt: larger than 1 MiB", refused.stderr)
        # Deleted again before the push: the history carries it, the tip does not – accepted.
        done = self.commit_and_push({"process/big.txt": None})
        self.assertEqual(done.returncode, 0, done.stderr)

        done = self.commit_and_push({"process/a.json": None, "filament/base/f.json": b'{"name": "f"}'})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse((self.export / "process/a.json").exists())
        self.assertTrue((self.export / "filament/base/f.json").exists())

        done = self.commit_and_push({"filament/base/f.json": None})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse((self.export / "filament/base").exists())
        self.assertTrue((self.export / "filament").is_dir())

        other = self.commit_and_push({}, branch="other")
        self.assertNotEqual(other.returncode, 0)
        self.assertIn("only refs/heads/main", other.stderr)

if __name__ == "__main__":
    unittest.main()
