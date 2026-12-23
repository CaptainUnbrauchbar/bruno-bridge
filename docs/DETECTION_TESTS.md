# Detection tests at the printer

Does the P2S's own failure detection work for prints the bridge starts in LAN-only mode with developer mode? This
file is for the owner's session at the printer (to-do `spaghetti-and-print-error-detection`). It says what the
recordings already prove, how to provoke each detection safely, what the recording must show, and what each result
decides. Findings go to `docs/HARDWARE.md` of the main repository afterwards.

**Decided by the owner on 2026-12-22:** the printer's built-in detection comes first; other software at most later.
**The bridge only reports: it never pauses or stops a print by itself.** The printer may pause by itself, by its own
setting, and whether it does is what test 2 asks. Stills of prints may be kept on the server for 30 days.

## What is known before the session (from the 25 recordings, firmware 01.03.00.00)

**Proven:**

- In all 5512 reports with the camera fields (LAN-only mode; overlapping recordings count some twice), the printer
  reports its camera checks switched on: `xcam.spaghetti_detector`, `printing_monitor`, `print_halt` (pause when it
  detects something), `first_layer_inspector` and `buildplate_marker_detector` are `true`, `halt_print_sensitivity`
  is `"medium"`, `allow_skip_parts` is `false`. No value changed when a print was started over MQTT.
- Every recorded print was started over LAN MQTT with `project_file`, the command the bridge sends (from spike B's
  `send.ts`); none was started from the screen, so there is no comparison with a screen start yet.
- The start command switches no camera check off. The bridge's `project_file` sends `layer_inspect: true` and
  `timelapse: false`, and nothing else about the camera checks. The printer's answer echoes the command with `cfg: "0"`
  (meaning unknown). The camera checks are switched by `xcam_control_set` (OpenBambuAPI: `module_name`
  `spaghetti_detector`, `printing_monitor`, `first_layer_inspector`, `buildplate_marker_detector`, `pileup_detector`,
  `airprint_detector` or `clump_detector`, with `control` and `print_halt`) or on the screen, and the bridge never
  sends that command.
- The printer's camera vision works in LAN-only mode and answers MQTT: the plate-detection spike read the plate
  marker with the P2S's own `M972` macro sent as `gcode_line`, and the marker check paused prints with `print_error`
  0500-8051 (wrong plate) and 0500-8062 (marker not read), skipped with the MQTT command `ignore`
  (`spikes/README.md`, step 10).
- **The camera's checks run for prints started over MQTT** (seen on 2026-12-22 in the recordings of 2026-12-16 and
  17). The printer's own camera sends its G-code on the same topic (`gcode_line` with `source` 3072). In every start
  that was recorded: `M972 S26`, `M972 S42` and `M972 S19` (the plate marker) before the levelling, and in every
  print that reached its first layer **`M981 S14`** right before stage 0. OpenBambuAPI documents
  [`M981`](https://github.com/Doridian/OpenBambuAPI/blob/main/gcode.md#m981) as the switch of the spaghetti detector
  (`S1` on, `S0` off, from the X1); what `S14` stands for on the P2S is not documented. OrcaSlicer's P2S G-code holds
  no `M981`: the printer adds it.
- **Spaghetti was detected and the print paused by the printer itself (2026-12-23, a real failure):** a print the bridge
  had started, layer 27 of 152. `hms` got 0C00-0300-0003-0008, about a second later the state was `PAUSE`, and
  `print_error` 0300-8003 followed within 3 s. The HMS entry was still there at the end of the print, which the owner
  stopped. When the spaghetti began was not recorded, so how fast the detection is stays open.
- No detached print or other camera alarm happened in any recording, so none of their codes was ever seen.

**Before that day** this was only likely: the detection is a setting of the same camera, it
reports itself as on, and it runs on the printer: the P2S has a 2 TOPS neural processor (its published
specifications), and forum reports for other Bambu printers say the detection keeps working in LAN-only mode. How
well it works is another question: [P2S owners in Bambu's
forum](https://forum.bambulab.com/t/ai-detection-is-a-mess/214801) report half an hour of missed spaghetti as well as
false alarms.
Bambu's own LAN-mode page refuses automated reads, and nothing official confirms it for the P2S. That the plate
warnings came during prints started over MQTT is likely too (the spike used its MQTT scripts) but not written down.

**Unknown:** how fast and how reliable it is, and which of the other codes below the P2S sends. Also unknown: what the bit fields mean. `xcam.cfg` (8089015, the same in every report) is probably the
switches of all modules, including the three the report does not name (pile-up, air printing, clumping); `cfg` and
`fun` change at a print's start and end, never with a camera setting in the recordings.

**The codes to watch for** (from the HMS catalogue, `src/services/hms/`; which ones the P2S uses is part of the test):

| Code | Where | Meaning (shortened) |
| --- | --- | --- |
| 0C00-0300-0003-0008, 0C00-0300-0003-001B | `hms` | possible spaghetti: check and decide (a warning) |
| 0300-8003, 0C00-8042, 0C00-C004 | `print_error` | spaghetti detected by the AI print monitoring (with `print_halt`: paused) |
| 0500-8099 | `print_error` | AI detected a possible print shift or collapse (a part come loose) |
| 0C00-803F, 0C00-8043 | `print_error` | AI detected nozzle clumping |
| 0C00-8040, 0300-802F, 0300-0900-0002-0007 | `print_error` / `hms` | air printing detected |
| 0C00-0300-0003-0006, 0C00-8005, 0C00-C006 | `hms` / `print_error` | purged filament piling up in the waste chute |
| 0C00-0100-0002-0008, 0C00-0400-0002-0026 | `hms` | no image from the live view camera: spaghetti detection not available |

The bridge already passes `hms` and `print_error` with their text on to the app and the panel. The panel shows a
pause for spaghetti as "Spaghetti detected" and one with any other code with the text of that code (before v0.14.1 the
code alone), with *Resume* and *Stop*; only the two plate codes offer *Ignore*. A
pause of the printer is pushed to the admins with its code's text; the two warnings of possible spaghetti in `hms`
are pushed as well since bruno-bridge PR 187 (after v0.11.1).

## Before the session

- The bridge runs as usual (the queue starts the test prints). LAN Only Liveview is on (the camera must work), and
  go2rtc's stream shows the bed. Note the screen's settings under the AI monitoring menu (each switch and the
  sensitivity) and take a photo of them.
- **One command per test** records everything on the server (`spikes/detection/`):

  ```
  ~/detection-kit/detection/start.sh test1        # test2, test4, or any other label; Ctrl+C ends it
  ```

  It writes one folder per run below `~/detection-tests/`, outside every repository: the printer's reports
  (`*.ndjson`), a camera still every 2 s named by its time (`stills/`, UTC like the recording), `session.json`.
  `--no-stills` records the reports alone. It **only listens**: nothing is published to the printer (`record.ts
  --listen-only`), and the camera is read from go2rtc's loopback re-stream like by any other viewer. The printer's
  address and access code are read from the bridge's settings on the server, never copied. A run nobody stops ends after
  two hours. Measured with the idle printer (2026-12-22, 75 s): 5 % of one core and 190 MB for the recorder and its
  `ffmpeg`, 4 % of one core for go2rtc, 0.2 W more for the processor; about 270 kB a still, 0.5 GB an hour.
- To put the kit on the server: copy `lib`, `printer`, `detection`, `package.json` and `package-lock.json` of `spikes/`
  to `~/detection-kit/` and run `npm ci --omit=dev` there. The checkout the deploy uses stays as it is.
- **What it answers** is printed by `node detection/evaluate.ts <run folder> [--test 1|2|4]` (from the kit's folder):
  what happened when, the switches and their bits, the detection and who paused, the stop's code. Its output names no
  serial number and no address; the folder itself does, so it stays on the server, and `printer/scrub.ts` comes before
  anything of it goes near a repository.
- **The part:** `node detection/make-test-part.ts` writes the STL of an open box of 20 × 20 × 40 mm with walls of
  0.84 mm, so an ordinary 0.20 mm profile prints it hollow with two lines and no special setting (sliced with OrcaSlicer
  2.5.4: 200 layers, 26 minutes, 3 g). No brim, no supports, for the Textured PEI plate. **PLA, in a light colour:** the
  start G-code switches the air-printing check on for PLA and PETG only, and dark strands are hard to see on the plate.
- **Tests 2 and 4 fit into one print:** at about layer 15 pause at the printer's screen, wait 30 s and resume there
  (test 4), at layer 25 go on with test 2, and make the stop at its end at the screen as well. In a hurry (filament at
  the nozzle) whichever *Stop* is nearer. With the start of a print (about 8 minutes until the first layer) both take
  about 20 minutes.
- Stay next to the printer for the whole test, with the panel's *Stop* at hand.

## Test 1 – the report mirrors the screen (three minutes, harmless)

1. Idle printer, recorder running. On the screen switch *Spaghetti detection* off, wait 10 s, switch it on again.
   Then the same, one at a time with 10 s between, for every other switch of the AI monitoring menu (pause on a
   defect, nozzle clumping, air printing, waste chute pile-up, whatever the screen shows) and the sensitivity. Write
   down the order and the time of each switch.
   Last, in the AMS settings, **AMS auto refill** off, wait 10 s, on again (for the to-do `ams-auto-refill-bookings`).
2. **The recording must show** `xcam.spaghetti_detector` (and `print_halt`) going `false` and back to `true`, and
   which bits of `xcam.cfg`, `print.cfg` or `fun` change with each switch. For the auto refill the guess is bit 10 of
   `home_flag` and bit 18 of `print.cfg` (both 1 in all recordings); `device.extruder.info[].filam_bak`, the bit masks
   of slots that stand in for each other (`[3]` in the recording `slot-insert`: slots 0 and 1), may empty with it.
3. **Decides:** if the fields follow the screen, the bridge can read every setting (the unnamed ones from
   `xcam.cfg`), show it and warn when one is off. If nothing changes, the report's `true` values prove nothing about
   the setting, and test 2 decides alone.

## Test 2 – spaghetti, a print started by the bridge (about 15 minutes)

1. Recorder running. Release the box in the app or at the panel and let the bridge start it. Let it print about
   5 mm (a few minutes after the first layer).
2. **Pause** it from the panel at about layer 25. When the toolhead has moved away and the state is paused, open the
   door and lift the part off the plate by hand (leave the purge line); the open door shows as `hms`
   0300-9600-0003-0001, which is expected. Close the door and **resume** from the panel. The printer now prints into
   the air above an empty plate: spaghetti forms.
3. Watch the camera image and the screen, and leave the printer alone: it may pause by itself. The bridge does nothing
   but report. **Stop the print by hand** (panel *Stop*, or the screen) as soon as one of these happens:
   - filament starts to curl up onto the nozzle or the toolhead – at once: **never let it build a blob around the
     nozzle**;
   - the printer paused by itself: wait 20 s, so that its codes are in the recording, then stop, do not resume;
   - 5 minutes have passed since the resume without a pause. (The part lays only about 1.5 m of strand a minute, so
     after 3 minutes there may be too little to see.)
4. Note the time of the resume, when the spaghetti could be seen, and when the printer reacted (warning on the screen,
   pause), with the screen's text and code. Take a photo of the screen's message.
5. **The recording must show** from the resume on: `hms` and `print_error` (which code, how long after the resume),
   `gcode_state` (`PAUSE`?), `stg_cur`, `mc_print_stage`, and the `xcam` fields unchanged. If the printer paused: send
   *Stop* from the panel (not *Resume*) and note that the bridge confirmed it.
6. **Decides:**
   - **Detected and paused:** the built-in detection works for the bridge's prints in LAN-only mode, and the printer
     stops the damage by itself. The bridge tells the admins (the pause's push with the code's text); nothing to install.
   - **Only a warning in `hms`, no pause:** the detection works, the printer's own pause does not come this way. The
     bridge reports the warning (a push since PR 187) and a person decides; it does not pause by itself.
   - **Another code than those in the table:** the bridge must know it as a detection, a change in `notices.ts`.
   - **Nothing within 5 minutes:** run test 3 before deciding.

## Test 3 – only if test 2 detected nothing: a print started at the screen (about 15 minutes)

Repeat test 2 with the same file, started from the printer's screen (its file list on the USB stick), not by the
bridge. Have no job waiting in the queue, so that the bridge starts nothing after it; the plate is clear before the
start, as always.

- **Detected here, not in test 2:** something in the bridge's start switches it off; compare the two recordings' start
  commands and reports. A fix in the bridge's `project_file`.
- **Not detected here either:** the P2S does not detect spaghetti in LAN-only mode (or not this kind). Then the
  self-hosted alternative below applies.

## Test 4 – a pause and a stop at the screen (two minutes, harmless)

For the notices (`src/services/channel/notices.ts`). A pause or stop through the bridge, the app or the slicer is a
person's because the printer confirms the command over MQTT; one made at the printer's own screen confirms nothing.
Today such a pause goes to the admins' phones 20 s later as `print_paused` with cause `unknown`, and a stop at the
screen is told apart from a failure only by `0300-400C`, which replaced the code of before 6 and 16 s after `FAILED`
in the recordings.

During any print, with the recording running: pause at the screen, wait 30 s, resume; then stop at the screen.

- **The report names the screen's pause in some field** (a `print_error`, an HMS entry, a stage of `stg_cur`, a
  field that only a screen pause sets): the notices can tell it as a person's and send nothing – a follow-up to-do.
- **Nothing tells it:** it stays a `print_paused` of unknown cause, and the owner switches that kind off in the app if
  it bothers him.
- **The stop:** note how long after `FAILED` the code `0300-400C` comes. More than 30 s would make a stop at the screen
  a `print_failed` notice and a `FAILED` job; then the bridge's wait (`FAIL_CODE_WAIT_MS`,
  `src/services/queue/failure-end.ts`, shared by the queue, the print records and the notices) goes up.

## Not tested, on purpose

- **Foreign objects on the bed:** the levelling touches the bed with the nozzle, so an object the check misses could
  be hit. Not provoked.
- **Air printing, nozzle clumping, waste chute pile-up:** cannot be provoked without risking the hotend or the
  extruder. Their codes are in the table above. When one happens in normal use, the bridge logs and shows it, and
  that report is the evidence.
- **First layer inspection:** the P2S's published specifications name no Micro Lidar, so what `first_layer_inspector`
  does on it is unknown. Its codes are listed; it is not provoked.

## If the built-in detection does not work

**The owner's decision of 2026-12-22: other software comes at most later**, once real prints show that the built-in
detection misses failures; the stills the bridge keeps of prints are what to compare on. What follows is the research
for that case, not a plan. PrintGuard has to be looked at again first: its author's [own small
test](https://github.com/oliverbravery/PrintGuard) (2026) has its models catch 10 of 20 failed prints and Obico's
3 of 20, with at most 1 false alarm in 70 good ones.

The recommendation (research of 2026-12-18; every number is an estimate from published figures, not measured here):
**Obico's detection service `ml_api` alone, as a separate container on the server**, asked by the bridge. It is
never code in this repository.

- **What is installed:** Docker Engine or Podman from Debian (Apache-2.0), and the `ml_api` image built unmodified
  from a pinned tag of `TheSpaghettiDetective/obico-server` (AGPL-3.0). The image downloads Obico's model weights,
  whose licence is not stated; treat them as AGPL as well. It listens on the loopback only (port 3333), with a
  token in `ML_API_TOKEN`. Obico's full server (web app, database, OctoPrint agent) is not needed. Also `ffmpeg`,
  because go2rtc needs it for a still picture of the H.264 stream.
- **What the bridge calls:** while a print runs, every 10 s,
  `GET /p/?img=<go2rtc's /api/frame.jpeg address>` with `Authorization: Bearer <token>`. The answer is the boxes
  the model found, each with a confidence (its threshold for a box is 0.08).
- **Load on the N150:** the model is YOLOv2 at 416 × 416, about 35 billion operations a picture. On the four cores
  that is about 0.5–1.5 s a picture. One picture every 10 s comes to 5–15 % of the processor while printing, about
  0.3–0.8 W more, about 1 GB of memory and no heat problem for the fanless box. Through the integrated graphics
  (OpenVINO, Obico's `docker-compose.intel.yml`) a picture should take about 0.1–0.2 s.
- **Reporting only:** the bridge decides when it is an alarm, with its own smoothing (several pictures in a row above a
  level, written by us, not copied), and tells the admins. It neither pauses nor stops the print; they do, from the app
  or the panel.
- **False alarms:** Obico names bad light and unusual shapes. The bridge would keep the chamber light on while
  printing and not judge the first minutes (purge line, skirt); the levels are tuned with the owner over a few prints.
- **Work:** about 2–3 days: an Ansible role, a detection service in the bridge (config, the loop, the smoothing, tests
  on stored pictures, the push), then one tuning session.

Not chosen:

- **PrintGuard** is lighter: a ShuffleNetV2 model, 5–30 ms a picture on one thread of an Apple M1 Max (published),
  and it runs on a Raspberry Pi 4. But its code is GPL-2.0 and its weights are AGPL-3.0 or commercial. It is young
  (2025; the figures above are its author's own), and it wants to command the printer itself, which must stay the
  bridge's job (it can also score single pictures over its REST interface).
- **A permissively licensed model inside the bridge:** none was found; training one is a project of its own.

## After the session

Say which runs there are; the folders stay on the server, and the photos go to the agent. The findings go to `docs/HARDWARE.md` of the main
repository (section "Printer"), and the to-do `spaghetti-and-print-error-detection` is closed with what the bridge
does next.
