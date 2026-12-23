# The machine queue and the plate

As of 2026-12-18. How jobs move through the queue, when the plate counts as clear, and when the next job may
start. The rules come from the [project scope][scope], section 4 item 7; this page says how the bridge keeps them.

The rules are `src/services/queue/machine.ts`: pure functions without I/O, clock or database. Its tests
(`test/queue/machine.test.ts`) try every pair of status and event and every rule on this page. **A change here
is a change there, and the other way round.** `src/services/queue/service.ts` applies the rules to the jobs and
the plate in the database (section "How it is stored"), `src/services/queue/wiring.ts` feeds printer state into
it, and `src/routes/plate.ts` / `src/routes/jobs.ts` expose the REST API (section "API and wiring").

The pre-flight check (AP-23), the start and stop commands (AP-24, `src/services/printer/control.ts`), the
OrcaSlicer upload (AP-25) and the runner that ties release, upload and start together
(`src/services/queue/runner.ts`, section "The queue runner") are built.

## Three things that always hold

1. **The plate becomes `clear` only when a person says so.** No report of the printer and no event in the bridge
   sets it.
2. **Nothing starts unless the plate is `clear`.** One function decides about a start, and it is the only way to
   one.
3. **A job that has ended never starts again.** Printing it again is a new job that a person queued.

## Jobs

A job is one plate of a `.gcode.3mf` on the machine.

| Status | Meaning |
| --- | --- |
| `QUEUED` | Waits in the queue. On hold or released |
| `UPLOADING` | The bridge is starting it: the file is on its way to the printer |
| `STARTING` | The start command was sent; no report has shown the print yet |
| `PRINTING` | The printer prints or prepares it |
| `PAUSED` | The printer has paused it |
| `COMPLETED` | The printer finished it |
| `FAILED` | It ended without a finished print; a reason is kept |
| `CANCELLED` | A person cancelled it |

`UPLOADING`, `STARTING`, `PRINTING` and `PAUSED` are the *active* statuses: there is never more than one active
job. `COMPLETED`, `FAILED` and `CANCELLED` are *ended*: nothing leads out of them.

A queued job also has:

- **on hold or released.** A job on hold stays in the queue and is passed over. **Every new job is on hold** –
  also one that the slicer uploads asking for "print now", and one the bridge sliced itself for the app's slicing
  view (AP-60). Releasing it is a person's decision.
  - **A newly sliced job may replace the earlier result of the same model** (of a 3MF project: of the same plate) (`replaces_job_id` of
    `POST /api/slicings`, `queue.addReplacing`): the earlier job is deleted in the transaction that adds the new
    one, and only while it is `QUEUED`, on hold and of the same request; the new job, on hold like every new job,
    takes its place. The slicing service names only a job that an earlier slicing of the same model made (or that
    was queued again from one: a job keeps what it was sliced from, `jobs.sliced_file_id`, `jobs.sliced_plate` and `jobs.sliced_by`), never
    one that was uploaded, and for a slicing a person started through the app never one that came from an admin's. A job that was released, is on its way or printing, has ended, or belongs to another request
    is never deleted this way – the new job then simply joins the queue. The state machine's rules are unchanged:
    this only narrows what a delete is allowed for (`canDelete` refuses an active job and nothing else, which is
    why the client must not look and then delete by itself).
- **the result of its pre-flight check:** `pending`, `passed` or `blocked`. Only a job that passed can be
  released. A job whose pre-flight turns `blocked` or `pending` goes back on hold. This result is the phase
  `release` of the check: whether the job fits the printer, not whether the printer is free right now (AP-23).
- **the filament mapping of that pre-flight** (`printMapping`: which slot feeds which filament, as `project_file`
  sends it). A person releases the mapping they saw: a pre-flight that passes with another mapping (a spool was
  moved) puts a released job back on hold, and the start sends nothing unless the pre-flight right before it maps
  the filaments the same way (AP-24).
- **the spools a person chose for its filaments** (`jobs.filament_spools_json`, migration 0030), if any: the spool of
  the inventory, never its slot. See "Chosen spools" below.
- **the whole result of that pre-flight** (`preflightResult`, served as `preflight_result`): phase, status, when it
  ran, the blockers and warnings with their parameters and the mapping. The texts are built per request, in the
  language of `Accept-Language`. `null` until a pre-flight ran.
- **why the bridge put it back on hold** (`holdReason`, served as `hold_reason`), if it did: a start that failed
  before the send (table below), or a pre-flight that took a release back – `preflight_blocked` when its result
  did not pass, `mapping_changed` when it passed with another filament mapping (since 2026-12-18; the automatic
  re-check and `POST /api/jobs/{id}/preflight` alike). A job that was on hold already keeps its reason, or none:
  such a pre-flight took no release back. Only a release clears it (and the start of the job).

A job that failed also has:

- **the printer's own reason** (`printError` with `printErrorHms`, served as `print_error`; since 2026-12-19, to-do
  `job-print-error-code`, migration `0017_job_print_error.sql`): the last non-zero `print_error` of the job's print
  with the HMS codes active at that look, or `null`. The printer clears its code a few seconds after a failure, so
  the job keeps it. It is no input of any transition – the machine's rules are unchanged; the service keeps it
  (`src/services/queue/print-error.ts`) at every look that the table below reads as the print's own (printing,
  paused or failed – never a look that is no event, such as the old print's end shown while the job is `STARTING`,
  or another print). A look without a code keeps what the job has (the failure report may already have cleared it);
  a paused print that runs again without a code drops it, so that a later failure for another reason does not name a
  stale one; `COMPLETED`, `CANCELLED` and a job back in the queue hold none. Only a `FAILED` job serves it, and
  only when the printer reported a code during its print: a failure of the bridge's side (`start_timeout`,
  `bridge_restarted`) has none, `printer_lost_print` the last one seen.

**When the release pre-flight runs:** at the slicer upload (`POST /api/files/local`), when a slicing on the server
has queued its result (with the spools chosen for it), automatically by the bridge
(`src/services/queue/preflight-recheck.ts`) whenever a release input changes while the printer is in sight, on
`POST /api/jobs/{id}/preflight` (a person asks for it again explicitly), and on every `POST /api/jobs/{id}/release`.
`POST /api/jobs` and `POST /api/jobs/{id}/requeue` create the job `pending`, and the automatic re-check evaluates
pending queued jobs as soon as the printer is in sight. Each run is one transaction over the live snapshot and the
database, and its result is always kept – also when the release is then refused. So a job blocked at the upload
(for instance before the plate type or spool was set) turns `passed` by itself once the printer matches (staying on
hold until released), a released job that becomes blocked or whose filament mapping shifts goes back on hold by
itself, and a stale `passed` is never trusted: the release still decides on a fresh result.

**A release applies to what the person saw** (to-do `release-seen-mapping`, 2026-12-18): the re-check may rewrite the
result of a job on hold at any time – after a spool swap, or when a job that was ambiguous gets a mapping – while the
panel or the app still shows the old chips. So every job carries `preflight_fingerprint`, a short value for the
filament mapping, what each mapped slot held, the job's print options and the warnings of its `preflight_result`
(`src/services/preflight/fingerprint.ts`), and a release must name it (`{ "preflight_fingerprint": "…" }`). The bridge
releases only while the fresh result of the release's own pre-flight still stands for it: the same mapping (the
notion of `samePrintMapping`: `use_ams`, `ams_mapping` and `ams_mapping2` in order), the same spool in every mapped
slot – the material and colour the pre-flight read there (an opaque `#RRGGBB` and `#RRGGBBFF` are one colour) and,
for a spool with a Bambu tag, its `tray_uuid`, which the bridge reads from the slot details of the reports and never
shows (not in the snapshot, which the slicer's key reads, nor in a job answer); with
colours matched by family a light green swapped for a dark green keeps the mapping and brings no warning, yet it is
not what the person saw – the same print options (another person may have changed them on hold meanwhile) –
and no warning the person did not see – a warning that went away does not count, and a
warning counts by its code, filament, slot and colours, not by its grams; only the pre-flight's warnings count, not
one a start wrote onto the result after the release. The AMS reports the same values for one
spool, so a re-check or a re-read of the same spool's tag keeps the value; a spool without a tag counts by material
and colour. A job that had no result when the person saw it is refused with a text of its own ("not checked yet"); a
value made from a result stored before the bridge kept the slots (a job on hold at the deploy) with a neutral one
("the check's result changed"), as what was in the slots then is not known. The result keeps these per filament
(`preflight_result.filaments`: `target_material`, `target_color_hex` beside the `target`; the tag id only inside),
also for drawing "file colour → slot colour". Otherwise the release is refused with 409,
the job stays on hold with the new result, and the answer carries the job (`job`, with the new value) so that the
client shows it at once; releasing with the new value releases it. The value is a fingerprint of the content, not a
time: a re-check that changes nothing keeps it. The pre-flight, the comparison and the release are one synchronous
transaction, so no re-check comes between them. The value is required (to-do `release-seen-required`, once the panel
and the app sent it on every release): a release without it is refused with 400 `validation_error` (the detail
`preflight_fingerprint`) before any check, so nothing is ever released unseen. That also replaced the comparison of
the kept mapping with the fresh one that a release without the value had: a mapping that changes with the release's
own check differs from the one shown, so the value refuses it; only a mapping that moved and came back before the
release now goes through, as it is the one the person saw. For a job
that is released already nothing changes: a re-check that passes with another mapping puts it back on hold
(`mapping_changed`), by the same notion of another mapping; a new warning alone does not (whether it should is the
owner's open question `released-job-new-warning`). That holds for the low-filament warning from the spools'
remaining weight too (to-do `preflight-spool-remaining`, `docs/ARCHITECTURE.md`, pre-flight "Remaining weight"): a
booking that leaves too little on a released job's spool adds `low_filament` to its result, and the job stays
released and starts; on a job on hold, a warning that appears after the person looked refuses the release
(`new_warning`), while grams that drift with a booking or a weighing do not, since a warning counts by its slot,
not its grams.

**The run-out prompt** (to-do `release-runout-prompt`, owner 2026-12-19): a release whose job is expected to empty
the spool in one of its slots – counting the jobs before it – asks the person once more; they may still release, as
an empty spool is swapped during the print and is no critical error. The forecast (`src/services/queue/runout.ts`,
`forecastRunout`) runs inside the release's transaction, after the pre-flight passed and still stands for what was
seen, and per slot the job maps a filament to adds up:

- **the job's own grams** from the slot, all its filaments mapped there together – the same sum as its
  `low_filament` warning;
- **the grams ahead of it** on the same slot: the active job (uploading, starting, printing, paused) – its whole
  grams against the copy's weight, which a print's usage booking changes only when it ends, and only its unprinted
  part (grams × (1 − progress)) against a Bambu spool's own estimate, which falls while it prints; with the progress
  unknown its whole grams, and so too while it is uploaded or started (the printer still shows the progress of the
  print before, 100 % after a finish; only a printing or paused job has used filament) – and every released job ahead of it in the queue (`QUEUED`, not on hold, a smaller
  `queue_position`): the jobs confirmed to take filament before it (owner, 2026-12-19; a job on hold ahead does not
  count), by the slots of its last release
  pre-flight; a job never checked, or a filament not mapped, counts nothing. Jobs behind it and other slots never
  count;

against what is known to be left on the spool (the copy's `quantity_g`, else the Bambu estimate,
`docs/ARCHITECTURE.md`, pre-flight "Remaining weight"). What is needed plus the reserve (below) at least what is left → a forecast
`{ target, remaining_grams, needed_grams, ahead_grams, estimated }` (`RunoutForecast`); an unknown weight gives none.
**A reserve of 20 g** (`LOW_FILAMENT_BUFFER_GRAMS`; owner, 2026-12-19, decision 5 of to-do
`print-multi-spool-runout`) counts on top: a spool that the grams still fit but that keeps 20 g or less to spare (exactly 20 g too: the owner's
example, 200 g left and a print of 180 g)
brings a forecast too, marked `tight: true` – tight, not short. The 409 then says so in its own words (a spool "will
probably get tight", when every spool named is only tight), and so does the panel's prompt ("Eine Spule wird
wahrscheinlich knapp" / "A spool will likely get tight", the line ending "– knapp, höchstens 20 g Reserve" / "– tight,
20 g or less to spare"); with a spool that is expected to run out among them the words are those of the run-out.
The forecast is **never a blocker**: it changes no state of the machine, puts no job on hold, is not kept with the
job and is no part of `preflight_fingerprint` (so no re-check refuses a release because of it). `low_filament` stays
in the pre-flight result: it is the per-job case of the same sum and the same reserve (nothing ahead; `tight` there
too), so a job with it always brings a forecast for that slot too.

The release body carries `acknowledge_runout`: `false` from a client that shows the prompt – a job with a forecast is
refused with 409 `conflict` (one detail `queue.runout_unacknowledged`, the forecast as `runout`), nothing is
released, the job keeps the fresh pre-flight result it got and stays on hold; `true` once the person confirmed –
released as any other job. Without the field (a client before the prompt: the app until it ships its own prompt,
scripts) the release goes through as before. Every release with a forecast is logged (`Released a job expected to
empty a spool`: job id, slot, the grams, whether it was acknowledged; no names). A blocked pre-flight and a release
that no longer stands for what was seen are refused first; the prompt comes last, so what the person confirms is
what is released. The panel sends `false` with every release and shows the prompt as a confirm sheet in the job's
details ("Eine Spule geht wahrscheinlich aus" / "A spool will likely run out": per spool the slot, the material, what
is left and what the queue needs, that the spool can be swapped during the print; "Trotzdem freigeben" / "Release
anyway" on the left, away from where Release stood, and "Abbrechen" / "Cancel").

**Chosen spools** (to-do `slicing-spool-slot-at-release`, 2026-12-23): a job sliced on the bridge keeps the spool that
was chosen per filament – `{ filament_id, spool_id, name, code, tray_info_idx, target }`, the name and label code as they
were then, `target` the slot it was in, kept only to say that it moved. Every pre-flight (the release, the automatic
re-check, a person's, the start's own) looks the spool up where it is at that moment: `spoolPlaces()` of the slot
service, the assignments and the Bambu tags the slots show. Until 0.14.0 the slot itself was kept, and two spools that
changed places printed in swapped colours with a colour warning at most.

| The chosen spool is | What the pre-flight does |
|---|---|
| in the slot it was in | maps it there (`match_kind` `spool`, `spool_id` in the filament's entry) |
| in another slot | maps it there and says so in `notes` (`spool_moved`): no warning, no blocker |
| in no slot | blocks with `spool_not_loaded`, which names it; while the AMS reads a slot, `ams_reading` |
| in more than one place: two slots show it, or a slot shows its tag and it is assigned to the external holder, which has no sensor | blocks with `spool_in_two_slots`: never a guess; read the AMS slot again |
| assigned by a person to a slot the AMS has not read since it was empty (put in during a print) | maps it there: the person said so after the slot was empty, which ends every assignment before |
| known only by a Bambu tag the AMS has not read since the slot was empty | blocks with `spool_slot_unverified` (the tag may be the one of the spool before); read the slot again |
| in a slot set by hand for another filament | blocks with `spool_slot_taken`, which names that filament |

- **Another spool instead** is a person's choice only. `spool_not_loaded` offers the loaded ones (`substitutes`): the
  same material, the same filament ID where both are known, a colour judged `same`, in a slot no other filament of the
  job uses. `PATCH /api/jobs/{id}` with `filament_spools` takes one; from then on that one is followed.
- **A slot set by hand** for the filament comes first and stays. Another spool in it than the chosen one warns
  (`other_spool_in_slot`). Without the hand choice the job follows its spool again.
- **What a person saw:** the mapping and the chosen spool in each slot are part of `preflight_fingerprint`, so a release
  with a value from before a swap is refused. A released job whose spools changed places goes back on hold
  (`mapping_changed`; `preflight_blocked` when the re-check met one pulled out), and the start compares once more.
- **What is in the slot** is judged as for a slot set by hand: another material blocks, another colour warns.
- **Jobs without chosen spools** – uploads from OrcaSlicer, a filament chosen only by material, and every job from before
  the update – are mapped as before; an older sliced job keeps the slots it was given.
- **Queued again** (`requeue`), a job keeps its chosen spools and drops its hand-set slots. After a run-out it therefore
  names the empty spool and offers the loaded one (`runout-two-slots-same-filament` may build on that).
- **Limit:** a third-party spool has no tag. Two of them swapped while the printer is off, or while the bridge is down,
  look the same to the bridge afterwards, which still believes the assignments. The external holder has no sensor: a spool
  assigned to it that a person moves into an AMS slot during a print and does not assign there still counts as on the
  holder, unless the slot shows its own tag.

**Editing a job on hold** (to-do `bridge-job-edit-api`, 2026-12-18): a person may change four things on a job that
is `QUEUED` and on hold – a released job is put on hold first, an active or ended one cannot be changed (409, with a
text that says so). `PATCH /api/jobs/{id}` (admin and panel):

- **Slots chosen by hand** (`filament_overrides`: per filament of the file an AMS slot or the external spool): when
  the automatic mapping finds no slot or several (`filament_ambiguous`), or picks another than the person wants.
  The choice is kept with the job (`jobs.filament_overrides_json`) and passed as overrides to every pre-flight of
  the job – the release, the automatic re-check and the start's own (`startInputForJob`) – until the person sets
  it back to automatic (`null` or `[]`). The pre-flight still judges the chosen slot: another material blocks
  (`filament_material_mismatch`), an empty slot blocks (`filament_target_empty`), a slot being read blocks
  (`ams_reading`; a read of another slot does not hold a hand choice up), a colour of another family only warns
  (`color_mismatch`), a similar one (a darker green for a green) gives no warning, a slot without a colour gives
  `color_unknown`, and two filaments on one slot are allowed only by hand, as before: a hand choice is a person's
  decision and never ambiguous. A slot given to a filament the print does not use (not in the file, or 0 g), or
  two slots to one filament, is refused (400). When the spool in a chosen slot changes, the choice stays and the
  next pre-flight judges the new spool: another material blocks the job, and what the slot holds is part of `preflight_fingerprint`, so a
  release with the value seen before the swap is refused (`spool_changed`).
- **Spools** (`filament_spools`: per filament a spool of the inventory): merged per filament, the others keep theirs. A
  slot set by hand for a named filament goes, unless the same request sets one. A spool the inventory does not have, a
  filament the print does not use, or two spools for one filament is refused (400).
- **Print options** (`print_options`): bed levelling and flow calibration (`auto`, `on`, `off`; default `auto`)
  and timelapse (default off), sent with the start's `project_file`. Layer inspection on, vibration calibration
  off and the nozzle offset calibration stay fixed. A key left out keeps its value.

The release pre-flight runs right after the change, in the same transaction, and its result is kept: the answer
shows the new `preflight_result` and `preflight_fingerprint`. An edit never releases or starts a job. The start
compares its mapping with the released one as before; since its pre-flight maps with the same hand choice, a
hand-mapped job meets its released mapping unless the printer changed. `PUT /api/jobs/{id}/request` (admin only:
the link is the app's bookkeeping) sets `request_id`, a positive whole number, or removes it (`null`), by the same
rule of "on hold".

**Automatic re-check (`src/services/queue/preflight-recheck.ts`):** watches the queue and the printer state store
and re-checks every `QUEUED` job (debounced, 500 ms) once after the first fresh report after a start of the bridge,
whenever the printer comes back in sight (after a disconnect or a silent gap longer than `REPORT_STALE_MS`), and
whenever a fingerprint of the release inputs changes: plate type on the bed, AMS and external-spool trays
(`present`, `material`, `color_hex`, `filament_id`) with the spools' tag ids from the slot details (a tag read a
report after the contents brings a re-check, so the stored value has it before a release), the nozzle – its
diameter and its kind, standard or high flow –, printer model, and what the copy of the app's spools says is left on the spools in the slots (a booking, a weighing
or an assignment; the slot service tells the re-checker, as no printer report brings it), and which spool is in which slot. A Bambu spool's own fill
level is not an input (it changes with every few percent of a print): its estimate follows the next re-check. It
never runs while the
printer is out of sight (disconnected or no fresh report), so a printer that is switched off never takes back
existing releases. It also waits until the printer's model is known (the answer to `get_version`): without it every
job would be blocked and every released job put on hold. And it waits while the inputs are in flux (`inFlux`): an
AMS slot being read (`tray_reading_bits`, tray state 1, 5, 17 or 21), during which the AMS reports the slot without
its filament for about 20 s, a slot command of the control under way (`busy()`), or a load window after an NFC scan
that has its slot (`docs/ARCHITECTURE.md`, "Load window after a scan"); the first report after that
decides, so a tag re-read with unchanged values takes no release back. Existing rules apply unchanged: a blocked job or a
released job whose mapping changes goes back on hold, a released one with its `hold_reason` (`preflight_blocked`,
`mapping_changed`); passing never releases a job by itself.

### Transitions

Every transition there is. An event that is not in the row of a status is refused.

| From | Event | To |
| --- | --- | --- |
| `QUEUED` | the bridge begins the start (only after the decision below chose this job) | `UPLOADING` |
| `UPLOADING` | the start failed before the start command was sent: the upload, the pre-flight of phase `start`, a mapping other than the released one, another refusal | `QUEUED`, on hold, first in the queue, with `hold_reason` (`upload_failed`, `preflight_blocked`, `mapping_changed`, `start_refused`); the plate stays `clear` |
| `UPLOADING` | the file is on the printer and the start command was sent | `STARTING`; the plate becomes `occupied` |
| `UPLOADING` | a person cancels | `CANCELLED` |
| `UPLOADING` | the bridge was restarted | `FAILED` (`bridge_restarted`) |
| `STARTING` | the printer prints | `PRINTING` |
| `STARTING` | the printer is paused | `PAUSED` |
| `STARTING` | the printer finished this very print | `COMPLETED` |
| `STARTING` | the printer ended this very print as failed (once its code is known, below) | `FAILED` (`print_failed`), or `CANCELLED` after a cancel or for the stop's code |
| `STARTING` | no report showed the print within the time limit | `FAILED` (`start_timeout`), or `CANCELLED` after a cancel; the plate stays `occupied` |
| `PRINTING` | the printer is paused | `PAUSED` |
| `PAUSED` | the printer prints | `PRINTING` |
| `PRINTING`, `PAUSED` | the printer finished | `COMPLETED` |
| `PRINTING`, `PAUSED` | the printer ended the print as failed (once its code is known, below) | `FAILED` (`print_failed`), or `CANCELLED` after a cancel or for the stop's code |
| `PRINTING`, `PAUSED` | the printer is idle or shows another print | `FAILED` (`printer_lost_print`), or `CANCELLED` after a cancel |
| `STARTING`, `PRINTING`, `PAUSED` | a person cancels | Unchanged; the cancel is noted, and the job ends when the printer has stopped |
| `STARTING`, `PRINTING`, `PAUSED` | the bridge was restarted | Unchanged; the first report afterwards tells what became of it |

Nothing is tried again by itself: a start that failed before the send waits on hold for a person to release it
again (the release runs the pre-flight again), and a start that timed out and a print that failed end the job.

**A failure waits for its code** (since 2026-12-21, to-do `stop-at-printer-recorded-failed`,
`src/services/queue/failure-end.ts`). The printer reports a stop as `FAILED` too, within about 2 s, and names it by
`print_error` 50348044 (`0300-400C`) only about 19 s later (`docs/HARDWARE.md` of the main repository; 16 and 6 s
in the recordings `pause-resume-stop` and `plate-check`). A stop through the bridge is known by the noted cancel and
ends the job `CANCELLED` at once. For a stop at the printer's own screen the service holds the event "ended as
failed" back while the printer shows the job's print `FAILED` and decides at each look: the stop's code →
`CANCELLED`; another code that is new (not the one the job held before the failure – a pause's code stays a while at
`FAILED`) → `FAILED` (`print_failed`) with that code; no new code `FAIL_CODE_WAIT_MS` (30 s) after the first look at
`FAILED` → `FAILED` (`print_failed`). A look at anything else – the printer idle, another print, a print from the
screen – ends the wait as `FAILED` (`print_failed`) at once, and such a print is no job's; a look out of sight or at
an unrecognised state lets the wait go on. During the wait the job stays as it was (active: nothing starts, the plate
is `occupied`, a confirmation is refused, a cancel through the bridge ends it `CANCELLED` at the next look); the job
ends at the moment the failure was first seen, and its print record and job event follow from the same transition.
The wait lives in memory: after a restart of the bridge it begins again at the first look, with the code the printer
shows then. It counts on the looks, not on a timer: the printer reports about once a second, and one that goes quiet
is out of sight after 10 s.

### What a person may do

| Action | Allowed when |
| --- | --- |
| Release | The job is `QUEUED` and the pre-flight that the release runs first passes – with the value the person saw (`preflight_fingerprint`, required): the same mapping, the same spools, the same options and no new warning. With `acknowledge_runout: false` a job expected to empty a spool waits for the person's confirmation ("The run-out prompt" above); it never blocks |
| Run the pre-flight again | The job is `QUEUED` |
| Choose slots by hand, change the print options, link a print request | The job is `QUEUED` and on hold ("Editing a job on hold" above); a released job is put on hold first |
| Put on hold | The job is `QUEUED` |
| Move in the queue | The job is `QUEUED` |
| Cancel | The job is active |
| Delete | The job is `QUEUED` or has ended – not while it is active |
| Queue again | The job has ended and its file is still stored (`has_file`, next section). The result is a **new** job: on hold, with a fresh pre-flight; it keeps the link to the print request but not the slots chosen by hand or the print options (all automatic, the defaults: the AMS may hold other spools by now). The ended job stays as it is |

### The files of ended jobs

The bridge keeps every uploaded `.gcode.3mf` while a job needs it, and the files of the newest ended jobs so that
they can be queued again (to-do `server-job-file-retention`, `src/services/retention/service.ts`):

- The file of a job that is `QUEUED` or active is **never** removed – also when it is shared with an old ended job
  (a job queued again uses the file of the ended one) –, nor the file of the job whose print is on the plate
  (`plate.last_job_id`, until the plate is confirmed).
- Of the ended jobs (`COMPLETED`, `FAILED`, `CANCELLED`), the newest `ENDED_JOB_FILES_KEEP` (default **100**) keep
  their files, newest by the time they ended; the files of older ended jobs are removed. A shared file counts by its
  newest ended job. The time of the end and not the row id, because the id is the order of the uploads: a job
  uploaded weeks ago and printed today is a new one. A clock set back makes a job that ends then look old; the
  rule for the plate's job above covers the one that matters right then.
- The kept files of ended jobs take at most `ENDED_JOB_FILES_MAX_GIB` together (default **20 GiB**); above that the
  oldest go first, even among the newest 100. The files of queued and active jobs do not count.
- **The job stays:** its row, thumbnail and print record are not touched; only its file goes. The job then shows
  `has_file: false`, and queueing it again is refused with 409 `conflict` (to-do `requeue-missing-file`: the file
  must be uploaded again) – checked in `queue.requeue` itself, so for every caller, instead of a new job whose start
  would fail with `upload_failed`. A file that went missing behind the bridge's back reads the same way.

Why these numbers: the panel's history shows the latest 20 ended jobs and `GET /api/queue` the latest 50 by
default, so every job either shows can be queued again; a `.gcode.3mf` is usually a few MB and at most 256 MiB (the
upload limit), so 100 files take a few GiB, and the cap of 20 GiB only bites with many very large files – a small
part of the server's free disk.

**Which paths it touches:** this is the one piece of the bridge that deletes by itself, so it trusts no stored path.
It looks at and removes only a path that is exactly `files/<one file name>` (no `..`, no further separator) whose
file is a regular file – not a link or a junction – and whose real path lies in the real `files` folder. Any other
path of an ended job (`bridge.sqlite`, `thumbnails/…`, `files/../…`, a path through a link) is never touched and is
logged once by its job id. Live files are compared by their normalised path, so an alias such as
`files/../files/<name>` in an ended row still protects the file of a queued job. Such a job also reads
`has_file: false`.

**When:** at the start of the bridge and then every hour. Not while a job is `UPLOADING` or `STARTING`: that round
is skipped and the next one does the work. A round is synchronous (the jobs, the sizes on disk, the deletions), so
no request comes between its decision and a deletion; a file being uploaded has no job yet and is never looked at.
Each deletion runs in a write transaction of the database that asks once more whether a live job or the plate's job
uses the file: a second process on the same data folder (not the design, but possible by mistake) cannot queue the
job again between that check and the deletion – its requeue waits for the lock and then finds the file gone.
It logs each removed file with its jobs, name and size and a line with the counts and bytes, never a path or file
contents. A file it cannot delete is logged and tried again next round; a round that fails is logged, and the
queue goes on. A second round right after the first removes nothing.

**Files that no job references** (to-do `orphan-job-files`): the same round also removes what no job row names – the
bridge saves an upload (and extracts its thumbnail) before its job exists, so a crash in between leaves files that no
row will ever name. A `files/<uuid>.gcode.3mf` or `thumbnails/<uuid>.png` (the bridge's own names, nothing else) that
no job of any status names – by file or by thumbnail, also through an alias path – and that was last written **more than
a day ago** is removed; a younger one never is, because an upload under way has no row yet. Regular files only (never a
link), each deletion again under the database's write lock, a file that cannot be deleted logged and tried again next
round. It logs each removed file by its name (a UUID) and size, and a line with the counts, never a path.

**The lists** (`GET /api/queue`, `GET /api/jobs`) hold the active job, every queued job, the newest 50 ended jobs,
newest by their end (`?ended=0` … `1000` for another number; empty is the default), the job on the plate whatever
its rank, and `ended_total`, the count of all ended jobs.
The panel shows the latest 20 of them, the app all it gets. **Ended job rows are not deleted:** a row is a few KB,
the lists no longer grow with them, and the print records (`GET /api/history`) keep the long-term history anyway.
The decision whether a job may start reads only the jobs that have not ended, so what it costs does not grow with them.

## The plate

One state per printer: `clear`, `occupied` or `unknown`.

| When | The plate becomes |
| --- | --- |
| The bridge starts | `unknown` |
| The start command of a job is sent | `occupied` |
| The printer reports that it prints, prepares or is paused – whoever started the print | `occupied` |
| The plate is `clear` and the printer reports a state the code does not know | `unknown` |
| The plate is `clear` and the printer shows another print than the last one seen | `unknown` |
| The plate is `clear`, the printer was out of sight for more than 30 seconds, and it does not show the same print as before | `unknown` |
| A person confirms that the plate is empty | `clear` |

A print that ends leaves the plate `occupied`. Nothing else in this table leads to `clear`.

**The confirmation is refused** while the printer prints or is paused, while a job is active, and while the bridge
cannot see the printer (no connection, or no status report for 10 s) or does not understand its state. In each
case the statement could be overtaken by what happens next. A confirmation of a plate that is already `clear`
changes nothing.

**Which plate lies on the bed** – `textured_plate`, `cool_plate`, `eng_plate`, `hot_plate`,
`textured_cool_plate`, `supertack_plate` (fixed with AP-20, B16) – is a second fact about the plate and not part
of this state. A person sets it via `PUT /api/plate/type` (admin or panel token); since 2026-12-18 the bridge also
takes it from a fresh plate detection of the printer when that names a known plate (`device.plate.cur_id`, never
`00000`; fresh means a `cur_id` that changed since the report before, never the one reported after a start of the
bridge, which can be the plate of an earlier print, and never an unchanged one during stage 11 at a print start:
until the camera has answered, the printer still reports the plate of the previous print, and a report cannot tell
that from a confirmation of the same plate), and `POST /api/plate/detect` runs the printer's idle scan,
only while the plate is `clear` (`docs/ARCHITECTURE.md`). The pre-flight check compares the plate type of a file with it. Setting it
leaves the state above as it is: it never leads to `clear`, and a plate that was `clear` stays `clear` – a plate
that was just laid on the bed is empty (decided by the owner on 2026-12-14). It is stored in `plate.plate_type`
(`migrations/0002_queue_metadata.sql`) and survives restarts of the bridge.

**Out of sight.** While the bridge has no connection to the printer, somebody can start a print at its screen.
A printer that has sent no status report for 10 s (`REPORT_STALE_MS`; the P2S reports about once a second) is out
of sight in the same way, also while its connection seems to stand: a half-open connection, which MQTT's keepalive
finds only after about 90 s (`src/services/queue/wiring.ts`, since 2026-12-18). When the connection or the reports
come back and the printer is printing, the plate is `occupied`. When it is not printing, the bridge needs proof
that nothing was printed meanwhile: either the gap was too short for a print to begin and end (30 seconds,
`MAX_UNSEEN_MS`, counted from the last report), or the printer still names the same print as before. A print
counts as named only by a real `task_id`; a print without one (such as one started at the printer's screen,
`task_id` `"0"`) proves nothing, because its file name stays the same when the same file is printed again.

## What a report means for the active job

The printer names its current or last print (`printRef`), as far as it tells. A job remembers the name of the
print it started.

| Job | The printer reports | Means |
| --- | --- | --- |
| `UPLOADING` | anything | Nothing: it still shows what was before |
| `STARTING` | printing or paused | The print has begun – unless the printer names another print |
| `STARTING` | finished or failed | Nothing, unless it names this very print: before a print begins the printer still reports how the previous one ended |
| `STARTING` | idle | Nothing; the time limit of the start decides |
| `PRINTING`, `PAUSED` | printing, paused, finished, failed | The job follows |
| `PRINTING`, `PAUSED` | idle, or another print | The print is lost: the bridge did not see how it ended |
| any | a state the code does not know | Nothing |

When the printer does not name its prints, a report counts as being about the active job.

## May the next job start?

A job starts only if all of this holds; otherwise the queue waits and says why.

| Condition | Reason to wait otherwise |
| --- | --- |
| No job is active | `job_active` |
| The printer is in sight: connected, and a status report within the last 10 s (`REPORT_STALE_MS`) | `printer_offline` |
| The printer is idle or its last print has ended | `printer_busy` |
| The plate is `clear` | `plate_unknown`, `plate_occupied` |
| A job is queued | `queue_empty` |
| A queued job is released and its pre-flight passed | `nothing_released` |
| The printer's reports since a reconnect have carried what a start reads, or the runner has waited less than a minute for them | `reports_awaited` |

The first released job in the order of the queue is taken. The pre-flight check is run again right before the
start, in the phase `start` (AP-23): a blocker of scope `job` puts the job back on hold and the queue goes on to
the next one; a blocker of scope `moment` only (say, no USB stick) leaves it released and the queue waits.

So after a print: the plate stays `occupied`; a person takes the part off and confirms; the next released job
starts. A job that nobody released never starts, whatever the state of plate and printer.

## The queue runner

`src/services/queue/runner.ts` (AP-24) turns the decision "start job N" into a print, exactly once. It only puts
the rules of the queue and of the control in order; it has none of its own about the plate or the pre-flight.

- **When it looks:** after every change of the queue (a release, a move, a confirmed plate, a look at the printer –
  the service tells its subscribers) and once when the bridge starts. Calls are debounced (200 ms), and one run at
  a time: a call during a run makes one more run afterwards, never a second one at once.
- **A run:** the decision must name a job (`decide`, so the plate is `clear`), and the printer must be in sight –
  the queue has seen it connected and its last report is fresh by the control's rule (`reportIsFresh`, 10 s).
  Then `beginStart` takes the job (`UPLOADING`), the FTPS adapter puts its file on the stick as
  `bonzai-<id>-<stem>.gcode.3mf` (the file of the printing job and those of queued jobs are never deleted to make
  room; a free-space value is used only while it is fresh), and `control.startPrint` runs the pre-flight of phase
  `start` (with the job's slots chosen by hand, and its chosen spools looked up again), compares the mapping with the released one, chooses the K profiles
  of the used slots again where a slot shows another one than the bridge chose (at most 30 s, the control busy
  meanwhile), waits until no other command is in flight, runs the pre-flight once more whenever it had to wait for
  anything, and sends `project_file` with the job's print options and a fresh 9-digit `task_id`.
  `startSent(id, taskId, remoteName, warnings)` is the hook right before the send: the plate is `occupied` from then
  on, and a K profile that could not be selected again is kept as a warning `k_profile_not_selected` in the job's
  `preflight_result` (`docs/ARCHITECTURE.md`, "AMS slots and spool assignment"). Such a warning never stops the
  start.
- **A job for another nozzle never starts** (owner, 2026-12-20: it risks the hardware). A file is sliced for one
  nozzle: a diameter, and a kind – standard or high flow (`nozzle_diameter`, `nozzle_flow` of the job, read from
  the file at the intake; a high-flow file asks a standard nozzle of the same diameter for about twice the plastic
  it can melt). The pre-flight compares both with the nozzle the printer reports, as blockers of the job's scope:
  `nozzle_mismatch`, `nozzle_flow_mismatch`, and – **unknown is never a match** – `nozzle_unknown_in_file`,
  `nozzle_unknown_on_printer`, `nozzle_flow_unknown_in_file` (the file names no kind, differing kinds, or one the
  bridge does not print with) and `nozzle_flow_unknown_on_printer` (the printer reports no code for its nozzle, or
  one the bridge cannot read). So such a job is neither released (409 with `preflight.<code>`, at the panel and in
  the app alike) nor, released on the right nozzle and waiting for the plate, started after the nozzle was
  changed: the pre-flight of phase `start` runs in `control.startPrint`, in the same tick as the send, on the
  printer's report of that moment – and after a reconnect only on reports of the new connection that carried the
  nozzle, its diameter and its code (`START_PARTS`, below; the merged report would still show the nozzle of before
  the outage). The job goes back on hold (`preflight_blocked`) with the blockers as its pre-flight result, nothing
  is sent, the plate stays clear, and nothing is tried again by itself. There is no other way to a start: the
  runner is the only caller of `startPrint`, and `startPrint` the only sender of `project_file`
  (`test/queue/runner.test.ts`, "a nozzle that is not the one the file is sliced for"). The re-check above takes a
  release back as soon as a report shows the other nozzle, so a person usually sees the reason before the start
  would refuse.
- **A busy control is no failure:** while the control has a command sequence under way (a command waiting for its
  confirmation, a plate scan, a slot write: `control.busy()`), the runner takes no job and looks again every second.
  When the control turns busy during the upload, the job waits in `UPLOADING` with its file on the stick (nothing is
  uploaded twice) and starts once the control is free; `startPrint` is called in the same tick as that last look,
  so it never meets the busy refusal. A cancel during the wait ends the job and sends nothing. After 2 minutes of a
  busy control the job goes back on hold with `start_refused`. A load window after an NFC scan that has its slot –
  the AMS reads the slot a spool was pushed into and, with an original Bambu spool, turns it to measure what is
  left, or the bridge sets the slot up – counts as a busy control for the runner as well
  (`controlHeldByLoadWindow`, wired in `src/index.ts`), for 105 s at most, so that a job waiting for it does not
  run into the 2 minutes; the rules of the start are untouched.
- **Fresh reports after a reconnect are no failure either:** the control refuses a start until the status reports
  of the current connection have carried what it reads – the slots, the feed, `gcode_state`, `ams_status`, the
  nozzle (its diameter and the code of its kind), the USB stick (`START_PARTS`; the merged report would still show those of before the outage, so a
  filament could be mapped to a slot whose spool was swapped meanwhile; `docs/ARCHITECTURE.md`, "Fresh after a
  reconnect"). The runner treats it as a busy control: while `control.startAwaitsReports()` it takes no job (the
  job stays released, nothing is uploaded) and looks again every second; with the file on the stick it waits in
  `UPLOADING`, within the same 2 minutes, then puts the job back on hold with `start_refused` as for a busy control
  (logged with `cause: reports_awaited`). A start the control refuses for it after all (`ReportsAwaitedError`, a
  reconnect while it chose K profiles again; nothing was sent) is waited out the same way and tried again with
  the same `task_id`, never put on hold for it. Nothing is uploaded or sent twice. In practice the answer to
  `pushall` ends the wait within a second of the connect. **A wait that does not end is shown:** after a minute of
  it with a job that may start (`RUNNER_REPORTS_SHOWN_MS`) the runner tells the queue (`noteStartHeld`), whose
  decision then says `reports_awaited` in place of the start – in `GET /api/queue` and on the panel (EN/DE); the
  app shows it as a wait for a reason it does not know yet – and the log warns once; the job stays released and nothing starts. The first look that no longer
  waits for it takes it back (`beginStart` goes by the queue's own rules alone).
- **Before the send** anything else that fails puts the job back on hold with its reason (table above); a refused
  start pre-flight is kept as the job's `preflight_result`, so a person sees why. Nothing is tried again by itself.
- **When the hold cannot be written** (`startAborted` fails – a database error, typically right after `startSent`
  failed the same way, so nothing was sent): the job would stay `UPLOADING`, its file on the stick, the plate
  `clear`, and block the queue. The runner tries the hold again – 6 tries within the run, the waits doubling from
  0.5 s (about 15 s together) – and then, so that a cancel or the close is not held up, once a minute at its later
  looks until it goes through, the job ends otherwise (a cancel ends an `UPLOADING` job at once) or the bridge
  restarts (the job then ends `FAILED` `bridge_restarted` and the plate is `unknown`, as before). Only the hold is
  tried again, never the start; the first failure and the giving up of the fast tries are logged once each, not
  every try.
- **After the send** the reports decide: one that shows `preparing`/`printing` with the `task_id` makes the job
  `STARTING` → `PRINTING`; when none does within the time limit (20 s, counted from the send, after a restart of
  the bridge from the first fresh look at the printer) the job ends `FAILED` (`start_timeout`). A `FAIL` reply to
  the start is left to the time limit too: the plate stays `occupied`, a person must look.
- **Cancel and stop:** `POST /api/jobs/{id}/cancel` of a printing or paused job – or of a starting one once the
  printer shows its print – sends `stop` and waits for a report to confirm it; the job ends `CANCELLED`. A cancelled
  upload sends nothing. `POST /api/printer/stop` of a queue job ends it `CANCELLED` too. When the stop fails (503,
  504), the cancel stays noted and cancelling again sends the stop again. **After a reconnect:** until a report of
  the current connection has named `gcode_state` (`control.awaitsPrintState()`), the merged state may be that of
  before the outage, and a print may have begun meanwhile; a cancel of a starting, printing or paused job then sends
  the stop at once, whatever that state says – as `POST /api/printer/stop` does: to an idle printer a stop does
  nothing, while skipping it could leave a print running. Once this connection's `gcode_state` is known the rule is
  as above (a starting job waits for the printer to show its print). Nothing is sent for a job that cannot be
  printing: an upload (it ends at once; the start is recorded before it is sent) or an ended job. One stop under way
  is shared: a person's stop of the printer, or a cancel, while one is waiting for its report sends no second one.
  The job ends `CANCELLED` by the usual rule and the plate never becomes clear by it.
- **`QUEUE_AUTOSTART=false`:** the runner starts nothing (the queue still shows what it would start); a cancel
  still stops the printer. Default `true`.
- **Modes:** with `MOCK_HARDWARE=true` it runs against the simulation, the control mock and the FTPS mock, so the
  whole path can be tried without a printer; a print the mock started is named by its `task_id`, as the P2S names
  it. The replay of a recording is read-only: there is no runner.
- **Logs** carry the job id, the remote file name and error codes, never a host, access code or message text.

## How it is stored

Two tables (`migrations/0001_queue.sql`, extended by `migrations/0002_queue_metadata.sql` and
`migrations/0003_job_print_mapping.sql`, `migrations/0004_job_preflight_result.sql`, `0005_job_start.sql` and
`0014_job_edit.sql` – the slots chosen by hand and the print options, `0017_job_print_error.sql` – the printer's code of a
failed job, `0019_job_queue_indexes.sql` – two partial indexes, for the jobs that have not ended and for the ended
ones in list order): `jobs`, and `plate`
with its one row. The service changes them in transactions: a step that fails half-way leaves nothing behind.

- **A start of the bridge is the opening of the queue.** There is no way to the queue without it: the plate
  becomes `unknown` (keeping `plate_type`), and a job whose upload was cut off has failed. A job that was
  printing keeps its status and follows the first report again.
- **What the printer was last seen doing is not stored.** After a restart nothing is known of it – which is why
  the plate cannot be confirmed before the first report has arrived.
- **The schema repeats the rules that must hold whatever the code does:** at most one active job, a place in the
  queue for queued jobs only and each place once, a reason for every failed job, valid `plate_type` values, and
  one plate.
- **The outcome of a print** ("came out well" / "failed") can be given with the confirmation of the plate. It is
  kept with the job whose print was on the plate, and with the job's print record; a print that was started at the
  printer has no job (its print record has no outcome).
- **The print records** (AP-27, `docs/ARCHITECTURE.md`, "Print records") follow the jobs through the hook
  `onJobSaved`, inside the transaction of each change: a record begins when the start command is sent and ends with
  the job, for every way a job can end in the table of transitions above. The hook changes nothing in these rules:
  the service runs it in a savepoint of its own, and a hook that throws is undone and logged, and the change goes
  through. `print_records.failure_reason` repeats the CHECK list of `jobs.failure_reason`
  (`migrations/0008_print_records.sql`): a new failure reason of the queue needs a migration of both tables.
- **The job events for the app** (AP-27, `docs/ARCHITECTURE.md`, "Job events and progress") come through the same
  hook, after the print records, and through `onJobDeleted`, which `remove` calls right after the delete in its
  transaction, guarded the same way. Neither changes these rules.
- **Places in the queue** count from 1 without gaps. A job that starts or is deleted lets the others move up.
- **Files and thumbnails** live under `DATA_DIR/files/` and `DATA_DIR/thumbnails/` (`src/services/queue/files.ts`,
  `intake.ts`), addressed by relative paths that never leave the bridge. Deleting a job removes its file and
  thumbnail once no remaining job (such as a requeued copy) still references them; the files of old ended jobs go
  by the rule in "The files of ended jobs" above, their rows and thumbnails stay.

## API and wiring

- **Plate (`src/routes/plate.ts`):** `GET /api/plate`, `POST /api/plate/confirm` (optional `{ outcome }`),
  `PUT /api/plate/type` (`{ type: PlateType | null }`) – all `admin` and `panel`. `plate.state`, `since` and
  `type` also flow straight into `GET /api/printer` and `GET /api/printer/live`.
- **Queue and jobs (`src/routes/jobs.ts`):**
  - `admin` and `panel`: `GET /api/queue` (plate, decision, jobs), `GET /api/jobs`, `GET /api/jobs/{id}`,
    `GET /api/jobs/{id}/thumbnail` (PNG), `POST /api/jobs/{id}/cancel` (sends `stop` for a printing job, see "The
    queue runner"; 503/504 when the stop fails), `POST /api/jobs/{id}/preflight` (runs the
    release pre-flight again and keeps the result; 409 for a job that is not `QUEUED`; never releases), and the
    queue management: `POST /api/jobs/{id}/release` (body `{ preflight_fingerprint, power_off_after?, acknowledge_runout? }`, strict, at most
    1 KiB and read only for a token that may release; without `preflight_fingerprint` – also no body, or an empty or
    blank one whatever its Content-Type – 400 `validation_error` with the detail `preflight_fingerprint`;
    runs the release pre-flight first and keeps its result; 409 `conflict` with the blockers in `details` as
    `preflight.<code>` when it is blocked; 409 when it passes but no longer stands for the value given – another
    mapping, another spool in a mapped slot, a new warning, or a job not checked when it was shown: the job stays on
    hold, the answer carries it as `job`
    with the new result and value, and a release with that value releases it; with `acknowledge_runout: false`
    409 for a job expected to empty a spool, the forecast as `runout` and the detail `queue.runout_unacknowledged`
    ("The run-out prompt" above); 409 for a job that is not `QUEUED`), `PATCH /api/jobs/{id}` (`{ filament_overrides?, filament_spools?, print_options? }`, strict; for a job on hold
    only, 409 otherwise; runs the release pre-flight and keeps the result, never releases; see "Editing a job on
    hold"), `PUT /api/jobs/{id}/power-off-after` (`{ value: boolean }`, strict; until the job ends, also while it
    prints, 409 for an ended job; the off itself is the plug's, docs/ARCHITECTURE.md "Smart plug"),
    `POST /api/jobs/{id}/hold`,
    `POST /api/jobs/{id}/move` (`{ to: top | up | down | bottom }`), `POST /api/jobs/{id}/requeue`,
    `DELETE /api/jobs/{id}`. The touch panel runs the queue at the printer (owner, 2026-12-18: that is where the
    queue is used most), by the same rules as the app: a release from the panel is the same `queue.release` with
    the same pre-flight, never confirms the plate, and a released job starts only once the plate is `clear`.
  - Every job carries `preflight_result`: `null`, or `{ phase, status, checked_at, blockers, warnings,
    print_mapping, filaments, notes? }` (`filaments` with what each mapped slot held; absent in a result stored before), each blocker and warning with `code`, `scope`, its parameters and `message` in the language
    of the request; `preflight_fingerprint` (what a release would start, see above); `filament_overrides` (the
    slots chosen by hand, `[]` when all are automatic), `filament_spools` (the chosen spools, `[]` without) and `print_options` (`{ bed_leveling, flow_cali,
    timelapse }`); `power_off_after` (power off after the print, AP-44; migration 0016); and `hold_reason` (`null`, or why the bridge put a queued job back on hold: its start failed
    before the send, or a release pre-flight took its release back).
  - `admin` only: `POST /api/jobs` (`multipart/form-data`, read in memory up to a limit of 256 MiB for the file
    plus 64 KiB for the form – refused with 413 at the limit, also when sent chunked –, parsed with AP-20, always
    queued on hold) and `PUT /api/jobs/{id}/request` (`{ request_id: number | null }`, for a job on hold). The
    panel never uploads a file, and the slicer gets no queue access here.
- **OrcaSlicer upload (`src/routes/slicer.ts`, AP-25):** `GET /api/version` and `POST /api/files/local`
  (`slicer` and `admin`; never `panel`). Streams `.gcode.3mf` uploads straight to disk via `busboy` up to 256 MiB
  (413 on overflow, also chunked), parses with AP-20 using `plateindex`, queues on hold and runs initial
  `phase: 'release'` pre-flight (`passed`/`blocked`, with its filament mapping). When that pre-flight fails after
  the job was added (it cannot read the printer, a database error), the answer is still 201 with the job, its
  pre-flight `pending` (the automatic re-check runs it later) and a warning in the log, so the slicer does not send
  the file again as a duplicate. Never starts or releases a job even when `print=true`.
- **Printer wiring (`src/services/queue/wiring.ts`):** every MQTT or replay status event updates the printer
  state store and calls `queue.printerObserved(...)`. After every (re)connect the queue hears of the printer only
  once a status report of this connection has named `gcode_state` itself (in practice the answer to `pushall`):
  the store merges reports and keeps the last values across an outage, so a partial first report would pass the
  state and print of before the outage off as fresh. Until then the printer counts as not seen, so a brief
  reconnect does not reset a `clear` plate either. A printer that has sent no status report for `REPORT_STALE_MS`
  (10 s) is treated exactly like a lost connection: the queue hears `connected: false` (no start, no
  confirmation), and again of the printer only from a report that names `gcode_state` itself; the rules of
  `machine.ts` stay as they are, only their input follows the reports. An error of the queue there is logged, and
  the bridge keeps running. With `MOCK_PRINTER=simulation`, a 1 s watcher feeds the simulated reading into
  `queue.printerObserved(...)` and stops cleanly on shutdown.

## Decisions taken here

Read from the scope, and worth knowing because they shape how the queue feels. Each can be changed.

- **New jobs are on hold.** The scope says a slicer upload "never starts by itself". With a clear plate and an
  idle printer, a queue that takes every new job would start it at once; so a job needs a person's release, and
  that release needs a passed pre-flight.
- **Released jobs follow each other.** After the confirmation of the plate the next released job starts without
  another tap. The scope's "the second starts only after the plate is confirmed clear" reads that way.
- **`STARTING` is a status of its own,** next to the ones the scope lists: between the sent command and the first
  report that shows the print, the bridge knows neither that it prints nor that it does not.
- **The plate is `occupied` from the sent start command on,** not from the first report: a start that timed out
  may still have begun.
- **A confirmation needs a visible printer.** Somebody standing at the machine knows the plate; the bridge cannot
  know whether a print is running that it does not see.
- **A confirmation can come from afar** (the owner, 2026-12-15). The admin may confirm in the app wherever they
  are; the app's dialog shows the live camera image. Nothing in this file changes: the bridge refuses the
  confirmation while it cannot see the printer.
- **At the touch panel a hold of 1 s confirms** (the owner, 2026-12-18: 2 s at first, then 1 s, as the plate is
  confirmed many times a day). The panel stands at the printer, so the person who holds the button sees the plate; it
  has no second step, while the app keeps its confirmation sheet.
  A press on the dimmed display holds; a touch on the standby image or the black screen only wakes the display.
  The rules here do not change: it is the same `POST /api/plate/confirm`, refused in the same cases.

- **Unknown nozzles block** (2026-12-20, with the owner's rule that a file for another nozzle never starts). A
  file that does not say for which kind of nozzle it is sliced, and a printer whose nozzle is of a kind the bridge
  cannot read, are treated as a mismatch, not as "probably standard": the one wrong guess that matters – a
  high-flow file on a standard nozzle – is the one a guess would let through. It costs little: every slicer that
  knows the P2S writes the kind (OrcaSlicer and Bambu Studio, `nozzle_volume_type`), and the jobs from before the
  bridge kept it are read from their files once more at its first start (`backfillNozzleFlow`), as is a job
  requeued from such a job (`POST /api/jobs/{id}/requeue`, `fillNozzleFlowFromFile`).

## Settled at the hardware and still open

- **Settled (spike B, 2026-12-16/17):** `task_id` from `project_file` is echoed throughout the print and kept on
  `FINISH` and `FAILED`, so `printRef` is the `task_id`. When it is absent or `"0"` the print has no `printRef`
  (`null`): `subtask_name` is a file name and no proof that nothing was printed during an outage. Prints the
  bridge starts carry a real `task_id`; how the P2S reports a print started at its screen has not been seen at the
  printer yet.
  A cancelled/stopped print ends as `FAILED` in the report; `print_error` 50348044 follows about 19 s later. The
  queue waits for it before it ends the job ("A failure waits for its code" above).
- **Still open:** which states the printer reports besides `IDLE`, `PREPARE`, `RUNNING`, `PAUSE`, `FINISH`,
  `FAILED` – `SLICING` is treated as printing; anything else as unrecognised (a `clear` plate becomes `unknown`,
  the confirmation is refused, the active job waits). AP-01. How the P2S reports a print started at its screen
  (see above). The 30 seconds (`MAX_UNSEEN_MS`) a printer may be out of sight (an assumption about how short a
  print can be). The time limit of a start is 20 s (AP-24; the P2S showed `RUNNING` within seconds in spike B).
  How often an idle P2S reports over a whole night: the recordings show at most 2.3 s between two reports over
  about 1.5 h, and at the server on 2026-12-18 (one sample a second over a whole print and over 41 minutes of idle
  after it) the last report was at most 1.1 s old, never more than 2 s. Should it fall silent for more than 10 s
  while idle, the queue counts it as out of sight meanwhile, and a `clear` plate becomes `unknown` after more than
  30 s without proof.

## Not built yet

- A restart of the bridge during an upload ends the job `FAILED` (`bridge_restarted`) rather than putting it back
  on hold; a person queues it again.

[scope]: https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/PROJECT_SCOPE.md
