# Tests at the printer

What the bridge built without the hardware and what only the printer can confirm: the steps for the owner's
sessions at the printer, one section per work package. The phase-0 spikes have their own steps in
`spikes/README.md` (spike B); a finding that contradicts the scope goes back into scope section 4 of the main
repository, and a confirmed or corrected protocol fact into the header of the code that relies on it.

## For every session

- **The recorder** runs on the server from `spikes/` for the whole session, one label per step:
  `node printer/record.ts --label ap42-<step>`. Raw recordings stay on the server; the ones that should become
  fixtures go through `printer/scrub.ts` first (spike B, step 13).
- **The bridge** runs on the server as usual. The calls below go to it over loopback with the admin token in a
  shell variable `ADMIN` (from the bridge's env file; never into a file, a chat or the history):

  ```
  call() { curl -s -X POST "http://127.0.0.1:8787$1" -H "Authorization: Bearer $ADMIN" \
    -H 'Content-Type: application/json' ${2:+-d "$2"}; echo; }
  call /api/printer/fan '{"fan":"part","percent":50}'
  ```

  `GET /api/printer` (same header, no body) shows state, temperatures and the slots' `in_use` meanwhile.
- **Note the time** (UTC, from the recorder's status line) of every call and of everything you see at the printer,
  and keep the bridge's answer (JSON).
- **Stop** when the printer does something you did not expect: `POST /api/printer/stop` does not cover these
  commands; use the printer's screen.

## AP-42: extended control (built 2026-12-18, nothing tried yet)

The bridge's side: `src/services/printer/commands.ts` (payloads and their sources), `control-rules.ts` (when a
command is allowed), `extended-control.ts` (what confirms it), routes in `src/routes/printer-control.ts`
(`docs/ARCHITECTURE.md`, "Extended control"). The steps go from harmless to the ones that heat or feed; each says
why it needs what it needs. The bridge has no axis moves and no homing: step 6 records them from the printer's own
screen so that they can be built later.

**Before you start:** the printer idle (`IDLE`, `FINISH` or `FAILED`), **the build plate empty**, two spools in the
AMS whose material is set, and for step 7 one AMS slot loaded (from the screen, or step 7 loads one first).

**The stop for everything:** `POST /api/printer/stop` does not cover these commands. Use the printer's screen; for a
G-code line that does something unexpected, **the printer's power switch** is the stop – the bridge cannot take back
a line it sent (the line takes only commands of an allowlist that neither move nor heat, docs/ARCHITECTURE.md).

**Heat and a restart:** a target the bridge set is set back to 0 by the bridge after 30 minutes (`off_at` in the
answer). The limit survives a restart (`heat-holds.json` in the data folder), and a graceful stop switches the held
heaters off first. A target set at the screen is never the bridge's: switch it off yourself (step 4's off call, or
the screen).

### 1. Look only: what the idle printer reports

- **Send:** nothing; the recorder's `pushall` is enough.
- **At the printer:** note which air duct mode the screen shows and what its fan page shows.
- **The recording must show:** `cooling_fan_speed`, `big_fan1_speed`, `big_fan2_speed`, `heatbreak_fan_speed`,
  `fan_gear`, `aux_part_fan`, `device.airduct` (`modeCur`, `modeList`, `parts`), `home_flag`,
  `device.toolhead.pos_x/y/z`, `print_real_action`.
- **Assumed, unconfirmed:** `modeCur` 1 is heating and 0 cooling (ha-bambulab's names; every recording so far shows
  1, idle and printing alike, in December). The bridge's air duct route uses these names; the snapshot sends
  `unknown` with the code until this step names them. Write down the mode the screen shows next to `modeCur`.

### 2. The part cooling fan (harmless)

- **Send:** `/api/printer/fan` with `{"fan":"part","percent":50}` (the bridge sends `M106 P1 S128` as a
  `gcode_line`), then `{"fan":"part","percent":0}`. Only steps of 10 %, as on the screen; there is no other fan.
- **At the printer:** the part cooling fan on the toolhead runs at about half speed and stops. Does the screen's fan
  page show 50 %?
- **Expected answer:** 200 within 15 s once a report shows the fan's target (`device.airduct.parts` id 16,
  `tar_state`) at 50, `reported_percent` the speed measured then (it may still be on the way); otherwise 504.
- **The recording must show:** `airduct.parts` id 16 `tar_state` and `state` after our command (does `tar_state`
  take 50, or only 0 and 100 as in the prints so far?), `cooling_fan_speed` (step 8 at 50 % expected), id 32 and
  `big_fan1_speed`/`big_fan2_speed` (should not move), the bytes of `fan_gear`; the printer's answer to our
  `gcode_line`.
- **Assumed:** `M106 P1` over `gcode_line` works while idle; `tar_state` shows the request in steps of 10. If it
  shows only 0 and 100, the confirmation must go by `state` instead (follow-up).

### 3. Air duct mode (harmless: a flap may move)

- **Send:** `/api/printer/airduct` with the mode the printer is not in (from step 1), then back. The bridge sends
  `{"print":{"command":"set_airduct","modeId":0|1,"submode":-1,…}}`.
- **At the printer:** the screen shows the new mode – **write down its name next to the id**: the names cooling and
  heating are not confirmed. Listen for the flap.
- **Expected answer:** 200 within 10 s.
- **The recording must show:** `device.airduct.modeCur` changing; the printer's answer to `set_airduct` (`result`,
  any `reason`); what changes in `parts` and in the `off` lists of `modeList`.
- **Assumed:** mode ids 0 and 1 as ha-bambulab names them, `submode` -1 accepted, the change allowed while idle.

### 4. Temperatures (low targets, then off)

- **Needs:** the plate confirmed clear in the bridge (`POST /api/plate/confirm`): a target above 0 is refused
  otherwise. **Before that, no released job in the queue, or `QUEUE_AUTOSTART=false`:** confirming the plate clear
  starts a released job by itself.
- **Why low:** nothing here needs heat. 40 °C for the bed and 120 °C for the nozzle show the target without filament
  oozing from the nozzle.
- **Send:** `/api/printer/temperature` with `{"heater":"bed","target":40}` (`M140 S40`), watch it rise in
  `GET /api/printer`, then `{"heater":"bed","target":0}`; the same with `{"heater":"nozzle","target":120}`
  (`M104 S120`) and 0. **After each off call, `GET /api/printer` must show the target 0 before you go on.**
- **At the printer:** the screen shows the targets; the heaters heat and switch off.
- **Expected answer:** 200 with `reported_target` the target and `off_at` 30 minutes later (`null` for 0) within
  10 s. A 504 says that the command went out and which target the printer reports.
- **The recording must show:** `bed_target_temper` and `nozzle_target_temper` at the new value in the next report;
  the packed `device.bed.info.temp` and `device.extruder.info[0].temp` (target in the high 16 bits) agreeing; the
  printer's answer to our `gcode_line` – does it carry our `sequence_id`, a `result`, a `return_code`?
- **Assumed:** `M104`/`M140` over `gcode_line` set the targets while idle and the next report shows them. The
  recordings hold answers only to the printer's own lines.

### 5. One G-code line (harmless lines)

- **Needs:** the plate confirmed clear in the bridge, and **no released job in the queue or `QUEUE_AUTOSTART=false`**
  (confirming the plate clear starts a released job by itself). The line takes only the allowlist with bounded
  values (the part cooling fan `P1`, `M400`, motors on and off, the progress shown): no move, no homing, no heat, no
  factor, refused with 400 otherwise, and it goes out in its checked form (the comment dropped). The power switch is
  its stop all the same.
- **Send:** `/api/printer/gcode` with `{"line":"M400","confirm":true}` (waits for moves to end: nothing happens
  while idle). Then `{"line":"M106 P1 S128","confirm":true}` and `{"line":"M107 P1","confirm":true}`.
- **At the printer:** nothing for `M400`; the part cooling fan at about half speed, then off.
- **Expected answer:** 202 with `status` `sent`; `printer_reply` `success` (the printer answered our sequence id
  within 3 s) or `none`.
- **The recording must show:** the answer to our `gcode_line` (our `sequence_id`? `result`, `return_code`); for
  `M106 P1` the part fan's entry in `airduct.parts` and `cooling_fan_speed` moving. The other fan indices (`P2`,
  `P3`) stay off the list until a recording of the screen's own fan controls shows what they drive on the P2S
  (to-do `snapshot-fans-airduct-recording`).
- **Assumed:** the printer answers a `gcode_line` from the bridge under the bridge's `sequence_id`.

### 6. Homing and jogging from the printer's own screen (record only; the bridge sends nothing)

- **Why:** the bridge has no moves and no homing yet. The P2S announces both as commands of their own (`fun` bits 32
  and 38) that no recording shows; this step records what the screen sends and reports, so that they can be built
  (to-do `extended-control-moves-after-recording`).
- **Needs:** the plate empty – homing probes Z with the nozzle on the bed. Label `ap42-screen-moves`.
- **Do at the screen:** home all axes once; then jog X, Y and Z by one step each, the bed down first. Note the time of
  each.
- **The recording must show:** the commands the screen publishes (topic `request`: names, fields, sequence ids),
  `home_flag` before, during and after homing (its low bits per axis), `print_real_action` and `stg_cur` while
  homing, `device.toolhead.pos_x/y/z` during and after each jog (does a report show the motion over?), and what a
  jog right after switching on, before homing, does or reports.

### 7. Unload and load a slot (the nozzle heats to about 250 °C; minutes)

- **Why last:** the nozzle heats to the middle of the slot's range and the printer purges filament into its chute;
  spike B saw about 65 s to unload and 155 s to load from the screen.
- **Send:** `/api/printer/unload` (no body). The bridge sends `ams_change_filament` with `ams_id` the unit of the
  loaded slot, `slot_id` 255, `target` 255, `curr_temp` and `tar_temp` the middle of that slot's range. Wait until the
  slot's `in_use` is `false` in `GET /api/printer`. Then `/api/printer/load` with `{"ams_id":0,"tray_id":<slot>}`:
  `ams_id`, `slot_id`, `target` = unit × 4 + slot, `curr_temp` and `tar_temp` the middle of the slot's range. Not
  while the AMS reads a freshly inserted spool: the bridge refuses then.
- **At the printer:** the screen shows the same unload and load as from its own menu; the purge; **whether the screen
  waits for a confirmation at the end** (as it did for the external spool: `ams_control` `resume` and `done`) – the
  bridge cannot give one, so write down what it asks and whether the change ends without it.
- **Expected answer:** 202 `started` within 15 s, once a report shows the change towards the slot (`ams.tray_tar`) or
  away from it. Until the change is over, the bridge answers 409 to every other command that heats or feeds, and the
  queue starts nothing.
- **The recording must show:** the printer's answer to our `ams_change_filament` (`result`, `errno`, `reason`);
  `ams_status` 258 → 259 → 260 → 0 for the unload and 261 → 262 → 263 → 768 for the load; `ams.tray_tar`, `tray_now`,
  `device.extruder.info[0].snow`; the nozzle target during the change (255, then the change temperature, 0 at the end
  in `filament-change`).
- **Assumed:** the fields and values (OpenBambuAPI's `target`, `curr_temp`, `tar_temp`, ha-bambulab's `ams_id` and
  `slot_id`, the values of the screen's own echoes in `filament-change`); a load answered `fail` that goes on all the
  same, as the screen's did – the bridge ignores a plain `fail` and goes by the reports, only `ERROR STATE` refuses;
  `ams_status` stays at high byte 1 for the whole change and ends at 768 or 0; the printer does not need the
  `ams_select_slot` the screen sent before each change; an AMS load needs no confirmation at its end.

### What to bring back

| Step | Answer of the bridge | Seen at the printer | Recording label |
| --- | --- | --- | --- |
| 1 – look | – | | `ap42-look` |
| 2 – fan | | | `ap42-fan` |
| 3 – air duct | | | `ap42-airduct` |
| 4 – temperatures | | | `ap42-temperatures` |
| 5 – G-code line | | | `ap42-gcode` |
| 6 – homing and jogging at the screen | – | | `ap42-screen-moves` |
| 7 – unload, load | | | `ap42-filament` |

Every assumption that held is marked confirmed in the header of `src/services/printer/commands.ts`; one that failed
is corrected there and in scope section 4, and the tests change with it. Not part of the session: whether the touch
panel gets loading and unloading (an open decision of the owner).

## The release of the external holder resets it (built 2026-12-20, not tried yet)

To-do `external-holder-release-clears-printer`. The bridge's side: `buildExternalHolderResetCommand` in
`src/services/printer/commands.ts` (the values and their sources), `clearExternalHolder` in `control.ts`, the release
in `src/services/slots/service.ts` (`docs/ARCHITECTURE.md`, "AMS slots and spool assignment", Release). The question:
does the P2S take `ams_filament_setting` with empty values for the external holder, and show the holder empty?

**Before you start:** no print, nothing loaded from the external holder, and the holder showing a filament (as after
an assignment, or set from the printer's screen). The recorder runs (`--label external-reset`). The calls go through
the kiosk proxy, which adds the panel token (no token in the shell).

1. Check the printer and save the slots:
   `curl -s http://127.0.0.1:8788/api/printer > printer-before.json` – `state` is `idle` (or `finished`/`failed`);
   no filament change (`stage` is not `changing_filament`, and the printer's screen shows none); the feed is none
   (no tray in `ams[].trays[]` and not `external_spool` with `in_use` `true`). Note `external_spool` (`material`,
   `filament_id`, `color_hex`). The bridge checks the same itself (its `filament_changing` and feed come from the
   raw report) and refuses otherwise.
   `curl -s http://127.0.0.1:8788/api/slots > slots-before.json` – note which spool the external holder has
   (`assignment.spool_id`). Stop here if any of it differs: the bridge would refuse anyway.
2. `curl -s -X DELETE http://127.0.0.1:8788/api/slots/255/254`: the answer comes within about 10 s.
   - `printer_reset.status` `cleared`, `reported.tray_type` and `reported.tray_info_idx` `null`: the P2S took it.
   - `not_confirmed`: it ignored or refused the empty values; the bridge's log line `The printer did not show the
     external holder empty after its reset` names what it kept, and the recorder has its answer
     (`ams_filament_setting`, `result`, `reason`).
   - 409 or 503, or `not_sent`: a precondition did not hold (the answer's message says which); with 409 and 503 the
     assignment stays.
3. `curl -s http://127.0.0.1:8788/api/printer` again: `external_spool.material` and `.filament_id` `null`. Look at
   the printer's screen: the external holder shows no filament. Note what colour the report keeps (`tray_color` of
   `vir_slot` in the recording).
4. `curl -s http://127.0.0.1:8788/api/slots > slots-after.json`: every AMS slot as in `slots-before.json` (`reported`
   and `assignment`); only the external holder changed.
5. A second `DELETE` answers `already_empty` and sends nothing (no new `ams_filament_setting` in the recording).
6. If the spool is still on the holder, assign it again from the panel (or
   `curl -s -X PUT http://127.0.0.1:8788/api/slots/255/254 -H 'Content-Type: application/json' -d
   '{"spool_id":<id from step 1>}'`), so that the printer and the bridge know it again.

## The filament runs out during a print (built 2026-12-22, never seen at the printer)

To-dos `print-multi-spool-runout` and `ams-auto-refill-bookings`; what is built: `docs/ARCHITECTURE.md`, "The run-out
of a running print". No recording holds a run-out or a switch to another slot. One session answers both and the open
question which way leads on from another slot: **one print, four cut filaments**, about two and a half hours of
printing (an estimate), at the printer for about 40 minutes of it. The bridge sends nothing but the resume in step 7; every trial
is made at the printer's own screen, whose commands the recorder hears as well.

### Before the session

- **AMS auto refill is on** (the screen's AMS settings). Its bit is found out in test 1 of `docs/DETECTION_TESTS.md`,
  not here.
- **Slots**, set while the printer is idle and assigned at the panel: **A2** the spool the job prints with; **A4** a
  second spool with the same filament ID and the same colour; **A1** a spool with the same filament ID and another
  colour; A3 something else or empty.
- **A print nobody needs**, one colour, 40 g or more of that filament, sliced for the plate that is on. Four times a
  few grams are used up from the feed path after a cut, so a small part ends too early.
- **The recorder** on the server: `~/detection-kit/detection/start.sh runout --no-stills` (it only listens; Ctrl+C
  ends it, two hours at most: start it again as `runout2`). Without that kit:
  `node printer/record.ts --label runout`, as for every session.
- **A cut:** lid of the AMS open, cut the filament with side cutters between the spool and the feeder, wind the free
  end back onto the spool. The spool stays usable. Note the time (UTC) of every cut and everything the screen shows.
- Answer "War … leer?" with **Nein** for a cut spool: it is not empty, and "Ja" sets the real one to 0 g. Every time
  check that the question names **the spool that was cut**, with its code, and what the inventory has of it.

### A. With a slot that stands in (a switch is expected, no pause)

1. Release the job and let it print. After about five layers save what the printer says of its slots:
   `curl -s http://127.0.0.1:8788/api/printer > runout-start.json` (`stand_in_slots` should name A2 and A4).
2. **Cut at A2.** Wait until the print has used up the path (some minutes). Expected: the printer goes on from A4
   without a pause; about three reports later the panel says "A2 leer · weiter aus A4" and asks about the spool from
   A2; no push of a pause. Note three times: the cut, the moment the panel shows A2 empty, the switch.
   - **It pauses instead:** photograph the message, wait 30 s, go on with step 4, and take A2 for "the empty slot".

### B. Without one (a pause is expected)

3. After five more layers **cut at A4**. Expected: the printer pauses. Leave everything alone for 30 s, then
   photograph **the printer's message with its buttons**. Check: the panel woke up (`wake on print_paused` and
   `wake on print_runout` in the journal of `bruno-kiosk-idle`) and names the empty slot with the right spool, *Fortsetzen* is off, A1 is named as the other colour, the push names slot, spool and progress.
   `curl -s http://127.0.0.1:8788/api/runout > runout-pause.json`.

### C. The ways on from another slot (at the printer's screen only)

4. **The same settings:** in the screen's AMS menu give A1 the filament and the colour of the empty slot. Wait 20 s,
   save `/api/printer` again (`stand_in_slots`), then press the resume on the **screen**. Does it print on from A1?
5. **Only if it did not: the screen's own way.** If its message or its filament menu offers another slot or loading
   A1, do that, then resume at the screen. Follow the screen when it asks to pull filament out.
6. If 4 went on: the panel should say "weiter aus A1", now that A1 has the same filament and colour. If only 5 did, A1
   has another colour and the panel does not follow it: the rest is booked to no spool, for an admin to assign. Either
   way let it print five layers, then **cut at A1** for the next pause. If neither did, go on right away. Within 10 minutes of the last run-out the panel stays dimmed: each
   kind wakes it once in that time.

### D. A new spool

7. Scan the spool from A2 (the printer has not fed from it since step 2) at the reader and push it into the slot
   the printer waits for. Expected: the card turns green with its name, *Fortsetzen* becomes the filled button. Press
   it at the panel as soon as the AMS has pulled the filament in. **If the printer pauses again at once**, wait 30 s and
   press again, then try the screen; note which press worked and how long after pushing in.
8. **A new spool before the pause.** Print five more layers, then cut in the slot that feeds now, and watch the panel: as
   soon as it shows the slot empty – the print goes on from the tube –, scan another spool of the same filament and
   push it in **at once, before the printer pauses**. Expected: the question names the spool that was cut; if the
   printer pauses for the run-out afterwards it still names that one, never the new spool, and the card is ready to
   resume. Note the grams printed between "slot empty" and the pause (layers from the panel, the slicer's grams a
   layer). Does the printer pause at all, or does it feed the new filament right behind the old one?
9. Let it finish. In the app the request's page shows one row per part with its spool, layers and grams, and the
   run-outs with how long the print waited. Give A1 its own colour back (assign its spool at the panel), and check the
   weights in the inventory.

**The external holder**, in another print whenever one feeds from it (no sensor there): when the filament runs out, the
panel asks about its spool; after "Ja" it asks "Welche Spule steckt auf dem Halter?" and never keeps the old one; after
"Nein" nothing more is asked. It speaks of the holder, not of a slot to push into.

**Stop** the print at any time when the AMS grinds or filament hangs loose at the nozzle.

### What the recording must show, and what it decides

| Look for | It decides |
| --- | --- |
| Step 2: `tray_now`, `extruder.info[].snow`, `ams_status`, `tray_exist_bits`, `filam_bak` around the switch; `gcode_state` | Whether the bridge sees the switch when it happens (`otherFeed`, `replacedSlot`; three reports in a row) and books both slots. Then the AMS block may say beforehand that A4 stands in for A2, and the pre-flight may count it (to-dos `ams-stand-in-hint`, `preflight-count-stand-in`) |
| Step 3: `print_error` and `hms` at the pause, and whether the HMS entry names the slot | The codes `isRunoutError`/`isRunoutHms` go by (expected: `0700-8011`, `07xx-2s00-0002-0001`) |
| Steps 2, 3 and 8: from `tray_exist_bits` without the slot to the pause or the switch, in g | What the tube holds: `TUBE_GRAMS` (10 g, an estimate). It decides only what the slot does not tell, and is compared with the file's grams spread evenly over the layers |
| Step 8: the order of `tray_exist_bits`, `tray_reading_bits`, `print_error` and the feeding slot | Whether a spool pushed in early is pulled in behind the old filament, and whether the bookings hold: the old spool to the pause, the new one from there |
| Step 3: `tray_now` and `in_use` while it waits | Which slot the bridge takes for the empty one when the code names none |
| Step 4: `filam_bak` after the change of A1's settings, and what fed after the resume | **"Weiter aus A1" by the same settings:** the bridge could write them (`ams_filament_setting`, which it sends today when a spool is assigned) and resume (to-do `runout-continue-from-other-slot`) |
| Step 5: the echo of what the screen sent (`ams_change_filament` with `target`, `ams_control` with `param`, or another command) and the answer | The same button by the screen's own command. OpenBambuAPI documents both commands, not whether a paused print takes them |
| Step 7: what the slot reports after pushing in (`state`, `tray_exist_bits`, tag), whether `print_error` stays, and which resume worked | Whether the resume may be offered at once or only after the AMS has finished |

**If none of the ways in C goes on**, the card keeps naming the other spool without a button: take it out there and
push it into the empty slot.

| Step | Time (UTC) | Seen at the printer | Panel and app |
| --- | --- | --- | --- |
| 2 – cut A2 | | | |
| 3 – cut A4 | | | |
| 4 – same settings | | | |
| 5 – the screen's way | | | |
| 7 – new spool | | | |
| 8 – new spool before the pause | | | |
| 9 – end, weights | – | | |
