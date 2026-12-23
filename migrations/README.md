# Migrations

The schema of the bridge's SQLite database, as numbered SQL files: `0001_short_name.sql`, `0002_…`. The bridge
applies the ones a database has not seen yet at every start, in order, each in one transaction
(`src/db/migrate.ts`).

- A schema change is always a **new** file with the next number. The numbers count up from 0001 without gaps.
- A migration that has been released is **never changed**. The runner keeps a checksum of every applied file and
  refuses to start when one differs.
- Tables are `STRICT`. Timestamps are ISO 8601 in UTC as text (`2026-12-14T19:03:00Z`), columns in snake_case.
- A rule that must hold whatever the code does is also a constraint in the schema.
- A migration that deletes data is cleared with the maintainer before it is released.

| File | Content |
| --- | --- |
| `0001_queue.sql` | The machine queue: `jobs` and `plate` (rules in `docs/QUEUE.md`) |
| `0002_queue_metadata.sql` | Build plate type on the bed (`plate.plate_type`, B16) and parsed `.gcode.3mf` metadata on `jobs` |
| `0003_job_print_mapping.sql` | The filament mapping of a job's release pre-flight (`jobs.print_mapping_json`), compared at the start (AP-24) |
| `0004_job_preflight_result.sql` | The whole result of a job's last release pre-flight (`jobs.preflight_result_json`), served as `preflight_result` |
| `0005_job_start.sql` | What the queue runner keeps of a start: why a job went back on hold (`jobs.hold_reason`) and its file name on the USB stick (`jobs.remote_name`) |
| `0006_spool_copy.sql` | The bridge's read-only copy of the app's filament spools (`spool_copy`, unique by tag UID and AMS spool ID) and the state of its refreshes (`spool_sync`) |
| `0007_slot_assignment.sql` | The spools in the slots (`slot_assignment`, AP-33): one row per slot, a spool in one slot at most, how it came about and the K profile selected last |
| `0008_print_records.sql` | The print records (`print_records`, AP-27): one row per print, of a queue job or from the printer's screen – times, result, when the queue gave up on a start that may still have begun, outcome, progress, the file's grams per filament with the slot and spool at the start, room for the energy (AP-44); at most one open |
| `0009_outbox.sql` | The outbox to the app (`outbox`, AP-27): entries with a UUID as idempotency key, target, payload, state (`pending`, `delivered`, `parked`, `expired`), attempts, next try, time to live, last error |
| `0010_outbox_app_error.sql` | The app's own error code and message of an outbox entry's last failed try (`outbox.app_error_code`, `app_error_message`), shown before a parked entry is sent again |
| `0011_spool_copy_slicer_preset.sql` | The OrcaSlicer filament preset name of each spool in the copy (`spool_copy.slicer_preset`, from the app's item), passed on per AMS slot in the snapshot |
| `0012_notice_memory.sql` | What the notice detectors remember across a restart (`notice_memory`, AP-40): the print last seen and how far it was reported, the HMS errors reported |
| `0013_print_record_usage.sql` | What a print took per filament and spool (`print_records.usage_json`, AP-34): the bookings with the share they were scaled with, whether they were sent, the app's answers |
| `0014_job_edit.sql` | What a person sets on a job before its release: the slots chosen by hand (`jobs.filament_overrides_json`) and the print options of `project_file` (`bed_leveling`, `flow_cali`, `timelapse`) |
| `0015_print_record_energy.sql` | The energy of a print from the smart plug (AP-44): how it was taken (`print_records.energy_method`, `counter` or `power`) and the summed power as a cross-check (`energy_power_wh`); what is measured while a print runs (`print_energy`), so that a restart loses nothing |
| `0017_job_print_error.sql` | The printer's own reason a print failed: the last non-zero `print_error` of the job's print (`jobs.print_error`) and the HMS codes active then (`jobs.print_error_hms_json`), served on a `FAILED` job |
| `0018_slot_cali_nozzle.sql` | The nozzle diameter a slot's K profile was chosen for (`slot_assignment.cali_nozzle`, NULL unknown), so that a nozzle change is noticed at the start |
| `0019_job_queue_indexes.sql` | Two partial indexes on `jobs`: `jobs_open` (the jobs that have not ended, by queue position) and `jobs_ended_latest` (the ended ones, the latest first), so that the queue's decision and the lists do not scan or sort the ended rows |
| `0020_print_record_segments.sql` | The segments of a print (`print_records.segments_json`): per slot the print feeds from, which spool was in it over which span of the progress, closed when another spool is assigned or at a run-out; the usage bookings split a filament's grams by them |
| `0021_slot_unverified.sql` | The AMS slots seen empty that the AMS has not read since (`slot_unverified`): kept through a restart, so that the stale tag fields of such a slot are not taken for a read – they would end an assignment made without a write during a print and assign the spool before by its old spool ID. With the tag the slot showed before (`tray_uuid`, `tag_uid`, `tag_known`): another tag once it is ready means the AMS read it (at the printer's boot, before the bridge's first report) |
| `0022_slicings.sql` | The slicings (`slicings`, AP-60): one row per model sliced for the app's slicing view – the request and file in the app, the state (`fetching`, `slicing`, `importing`, `done`, `failed`, `cancelled`), what was asked for and what the bridge made of it, the error or the figures of the result, the job it became and where its preview lies; at most one under way |
| `0023_printer_nozzle.sql` | The nozzle the printer reported last (`printer_nozzle`, one row): its diameter, whether it is a standard or a high-flow one, and the printer's code – so that a model is sliced with the presets of the nozzle in the printer also while the printer is off. Never read for a start |
| `0024_job_nozzle_flow.sql` | The kind of nozzle a job's file is sliced for (`jobs.nozzle_flow`: `standard`, `high_flow`, NULL when the file names none), beside the nozzle diameter: the pre-flight blocks a job whose kind is not the printer's, at the release and right before the start. Rows from before are NULL and are filled in from the job files at the next start of the bridge |
| `0025_slicing_origin.sql` | Slicing for users: whose slicing a row of `slicings` is (`origin`: `admin`, `app`), the app's id of it (`app_slicing_id`, unique) and of the person (`requested_by`), and when its end went into the outbox (`reported_at`) |
| `0026_slicing_imported_job.sql` | A slicing and its job: `slicings.imported_job_id`, written in the transaction that adds the job, so that a power cut leaves no job without its slicing; on `jobs` the model file it was sliced from and whose slicing that was (`sliced_file_id`, `sliced_by`), kept when it is queued again and filled in for the jobs from before as far as the slicings kept say it |
| `0027_spool_copy_code.sql` | The spool's inventory code in the copy of the app's spools (`spool_copy.code`), for the question about a spool that ran out; NULL until the next copy |
| `0028_slicing_plate.sql` | The plate of a 3MF project a slicing is of (`slicings.plate`) and a job was sliced from (`jobs.sliced_plate`), both NULL for an STL and for the rows from before: one open job per request, file and plate |
| `0029_job_picture.sql` | Whose picture a job's thumbnail is (`jobs.picture`): `drawn` by the bridge from the G-code, `failed` when none can be drawn (the file's own stays), NULL not tried yet – also every row from before, whose open jobs get theirs after the next start |
| `0030_job_spools.sql` | The spools a person chose for a job's filaments (`jobs.filament_spools_json`): the spool of the inventory per filament, looked up in the slots by every pre-flight, with the slot it was in when it was chosen; NULL for an uploaded file and for the jobs from before, which keep the slots they were given |
