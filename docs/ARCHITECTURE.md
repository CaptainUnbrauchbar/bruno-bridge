# Architecture and conventions

The detailed reference of the bridge, moved here from `CLAUDE.md` (2026-12-14) so that agents load it only
when they need it. Read the section of the area you change; keep it current in the same pull request.

## Architecture

- Node.js ≥ 24, TypeScript strict, Hono, Vitest. Same layering as the apps once features arrive:
  `routes/` (HTTP, validation with zod) → `services/` (logic) → hardware adapters and SQLite. Services must not
  import from Hono.
- Source runs directly in Node during development (type stripping): relative imports carry the `.ts` extension and
  only erasable TypeScript syntax is allowed (no enums, no parameter properties). `npm run build` rewrites the
  extensions and emits JavaScript to `dist/`.
- `src/app.ts` builds the Hono app without starting a server, so tests call it with `app.request()`.
  `src/index.ts` starts the server; it listens on loopback by default.
- Configuration: `src/config.ts` is the only module that reads the environment. `loadConfig(env)` checks it with
  zod and returns a plain `Config`, or throws a `ConfigError` that names every variable that is missing or
  malformed; `src/index.ts` loads `.env` first, prints the error and exits. A new variable goes into
  `src/config.ts`, `.env.example` and `test/config.test.ts` together. `Config` holds secrets: never log it whole.
- Routes: one file per area in `src/routes/`, each a function that takes what it needs and returns a router from
  `createRouter()` (`src/lib/openapi.ts`); `src/app.ts` mounts them. Every route is declared with `createRoute`
  from `@hono/zod-openapi`, with a tag and a summary, so that `GET /api/openapi.json` – the contract with the
  app – is complete. Invalid input becomes a `validation_error` with the fields concerned. JSON is snake_case.
- Access: every request under `/api/` needs a token, in `Authorization: Bearer <token>` or, as OctoPrint-style
  clients such as OrcaSlicer send it, in `X-API-Key: <token>`. A request with both headers must carry the same token
  in both; two different ones get 401 (`conflictingTokens`) – refusing is safer than letting one header win, as no
  reader of the request can then take another kind of token from it than the bridge did. Both are compared in
  constant time, and the OpenAPI document names both schemes (`bearer`, `api_key`) as alternatives. There are three
  kinds of token (`src/shared/roles.ts`: `admin`, `panel`, `slicer`), all from `.env`. `authenticate`
  (`src/lib/auth.ts`) answers 401 without a valid one. **Every route spreads `...allow('admin', …)` into its `createRoute`**: that refuses the
  other kinds with 403 and writes `x-roles` into the OpenAPI document. `test/access.test.ts` walks the document:
  a route without `x-roles`, or one that lets a kind in that it does not name, fails the test; so does a route
  that is missing from the document. Give a new route the fewest kinds it needs – the panel never gets file
  upload, G-code or settings (it runs the queue, the plate and the slots at the printer; a test lists what it must
  never get); the slicer may upload, read the printer and watch the camera, and nothing else (a test
  lists its routes; see "Device page" for why it reads and watches). A WebSocket handshake from a browser cannot
  carry a header token; it carries a ticket instead (`?ticket=…`, `src/lib/tickets.ts`, B5): fetched over REST with a token, 256 random bits, valid
  for 30 s, once, for the path it was issued for, and of the kind of the token that fetched it, so `allow(...)`
  decides on the WebSocket as on any route. `authenticate` takes a ticket only in a handshake (`Upgrade:
  websocket`) and only without a header token (neither `Authorization` nor `X-API-Key`); tickets live in memory, at
  most 64 waiting. A ticket also keeps the language of the request that fetched it (`Accept-Language`), because a
  browser's handshake carries the browser's languages, not the page's: the live feed sends its texts in it.
- Origins: `src/lib/origin.ts` answers CORS preflights and refuses any request with an `Origin` header that is
  neither in `APP_ORIGINS` nor the bridge's own loopback address (the touch panel). Requests without the header
  (scripts, the slicer's upload, a page's same-origin GET) pass and need a token like all others. The bridge's own
  public address, `https://<server>.<tailnet>.ts.net`, from which OrcaSlicer loads the device page, is not trusted
  from the `Host` header – a page under another name could send any `Host` (DNS rebinding) – but must stand in
  `APP_ORIGINS` beside the app's origin: the page's POST for a ticket and its WebSocket handshakes carry `Origin`. A WebSocket is not covered by CORS, so its handshake
  has to check `Origin` itself: it does, because the handshake runs through the Hono app like any request – the
  same guard refuses another origin with 403 before the ticket is looked at.
- Database: SQLite through the built-in `node:sqlite`. `src/db/database.ts` is the only file that knows the driver;
  everything else uses its `Database` interface (`run`, `get`, `all`, `exec`, `transaction`). SQL stands in the
  services, always with bound parameters. The schema is numbered SQL files in `migrations/` (rules in its README):
  a change is a new file, a released migration is never edited – `src/db/migrate.ts` keeps checksums and refuses
  to start on a changed file or on a database from a newer version. The file is `bridge.sqlite` in `DATA_DIR`;
  tests use `openDatabase(':memory:')`. Timestamps: ISO 8601 UTC to the second, from `isoNow()`.
- Logging: `createLogger` (`src/lib/log.ts`) writes one JSON object per line to stdout; on the server the
  systemd journal stores and rotates them. Use the logger handed in (`AppDeps`), never `console`. Never log the
  configuration, a token, the access code, a header or a query string; field names that look like a secret are
  replaced as a second line of defence. `src/lib/requestLog.ts` writes one line per request.
- Start and stop: `src/index.ts` builds configuration, logger, database and server, in that order, and
  `createShutdown` (`src/lib/shutdown.ts`) stops them in reverse on SIGINT and SIGTERM, with a time limit. A new
  long-lived resource gets a step there (the live connections and the camera connections have one before the HTTP server, which an open
  WebSocket would keep from closing, and so have the NFC reader, whose waiting write request holds its request open,
  and the app access, whose request to the app may hold a create or a link open, and the outbox, whose delivery under
  way is cut off and goes again after the restart; the load window after it, which waits up to 3 s for a slot
  that is being set up, so that its assignment is kept before the database closes (not for a tag being stored
  in the app: that one is learned at the next scan); the printer connection one after it, and the print records'
  subscription to the queue before the database). An uncaught fault is logged and
  ends the process; systemd starts a fresh one. So does an error of the database that nobody caught: an I/O error, or
  another process holding its write lock for longer than the busy timeout of 5 s (seen within seconds, because the
  printer's reports are written; one that a request or a check meets first is logged and answered 500). The log's last
  line is always `The bridge ended` with the exit code; a log without it means a process killed from outside or crashed.
- Queue and plate: `src/services/queue/machine.ts` is the safety-critical core, as pure functions without I/O,
  clock or database: the transitions of a job as one table, the rules of the plate, and `decide`, which says
  whether the next job may start. `docs/QUEUE.md` explains them with the same tables – **change code, tests and
  that page together.** Three things must hold whatever is added: the plate becomes `clear` only through
  `confirmPlate`; `decide` is the only way to a start and starts nothing unless the plate is `clear`; a job that
  has ended never starts again. Never build a path around these two functions, not for a slicer upload, not for
  a test, not for convenience. Names that come from the printer are looked up in a `Map`, never in an object.
  `service.ts` next to it applies these rules to the database (`store.ts` has the SQL; tables `jobs` and `plate`
  from migration `0001_queue.sql`, extended with `plate.plate_type` (B16) and parsed `.gcode.3mf` metadata columns
  in `0002_queue_metadata.sql`, the release mapping in `0003_job_print_mapping.sql` and the whole release
  pre-flight result in `0004_job_preflight_result.sql`, read tolerantly like the stored lists) – one transaction per
  change. `checkPreflight`, `recheckQueued` and a release run the release pre-flight inside that transaction, over
  the live snapshot (`docs/QUEUE.md`, "When the release pre-flight runs"); a release names the job's
  `preflight_fingerprint` (required, 400 without it), compares it with that fresh result in the same transaction and is refused with 409
  (`ReleaseChangedError`, the job in the answer as `job`) when the mapping differs, a mapped slot holds another
  spool, a warning is new or the job had no result when it was shown (`docs/QUEUE.md`,
  "A release applies to what the person saw"); last, a release with `acknowledge_runout: false` whose job is
  expected to empty a spool (`runout.ts`, `forecastRunout` through `releaseRunoutForecast` in `intake.ts`: its grams
  and those of the active job and the released jobs ahead of it on the same slot against what is left) is refused with
  409 (`RunoutUnacknowledgedError`, the forecast as `runout`), nothing released and no state changed (`docs/QUEUE.md`,
  "The run-out prompt"); `preflight-recheck.ts` (stopped on
  shutdown) watches the queue and printer state store and debounces (`RECHECK_DEBOUNCE_MS`, 500 ms) an automatic
  re-check of all `QUEUED` jobs on the first fresh report after start, when the printer returns to sight (reconnect
  or silent gap > `REPORT_STALE_MS`), or when `preflightInputFingerprint` changes (plate type, AMS and
  external-spool trays, nozzle, printer model, the spools' tag ids, and what the copy says is left on the spools in
  the slots, and which spool is in which slot – a booking, a weighing or an assignment tells the re-checker through `spoolChanges`, the slot service's
  `subscribe`, since no printer report brings it), plus any newly queued `pending` jobs while the printer is in sight –
  never running while the printer is out of sight or its model is not known yet (no `get_version` answer), so a
  switched-off printer or a missing model never revokes releases. The texts of `preflight_result` are built per
  request in `serialize.ts`. Creating the service *is* a start of the bridge: the
  plate becomes `unknown` (keeping `plate_type`) and a cut-off upload has failed. Setting `plate_type`
  (`setPlateType`) never changes `plate.state` or `since`. A refusal towards a person is an `AppError` (409) with
  a text from the catalog; an event of the bridge that does not fit is a programming error and throws. The schema
  repeats the rules that must never break (one active job, one plate, valid `plate_type` values); keep it that way
  in later migrations. `POST /api/jobs` reads the multipart body in memory, cut off at the file limit (256 MiB by
  default) plus 64 KiB for the form, also when it comes chunked (413 `payload_too_large`). The limit
  (`src/lib/body-limit.ts`, in place of Hono's `bodyLimit`) reads the rest of a body over it and throws it away
  before it answers: a browser reads the answer only after sending the whole body, and `@hono/node-server` closes
  the connection half a second after an answer, so a client still sending met a reset instead of the 413 (Chrome
  sent the upload again). Bounded: at most 1 GiB beyond the limit and 60 s; past that, or when `Content-Length`
  announces more, the 413 goes at once with `Connection: close` (to-do `upload-413-drain-body`);
  `POST /api/files/local` (the slicer upload, streamed with busboy in `src/lib/multipart.ts`) does the same
  with the same bounds (`UPLOAD_DRAIN_BYTES`, `UPLOAD_DRAIN_MS`, to-do `slicer-413-drain-body`): after a 413 for the
  body or the file, its partial file removed, the rest of the body is read and dropped before the answer, and past a
  bound the answer carries `Connection: close`;
  `files.ts` and `intake.ts` write the file to `DATA_DIR/files/` (held to the file limit), parse it with AP-20,
  extract plate thumbnails to `DATA_DIR/thumbnails/` and clean up unreferenced files when jobs are deleted;
  internal paths never leave the bridge. `src/services/retention/service.ts` removes the files of old ended jobs at
  the start and every hour (stopped on shutdown; skipped while a job is uploading or starting; only a plain
  `files/<name>` regular file inside the real `files` folder, each deletion re-checked under the database's write
  lock): never a file of a queued or active job or of the job on the plate; of the ended ones the newest `ENDED_JOB_FILES_KEEP` (default 100) keep theirs, together at
  most `ENDED_JOB_FILES_MAX_GIB` (default 20), the oldest going first; rows and thumbnails stay, and a job tells
  whether its file is still there (`has_file`, checked on disk per request); `queue.requeue` refuses a job whose
  file is gone (409, `QueueDeps.fileAvailable`), and `GET /api/queue` and `GET /api/jobs` hold only the newest 50
  ended jobs (`?ended=`, `ended_total`; the SQL limit is in `listJobs`) – the rules in `docs/QUEUE.md`, "The files
  of ended jobs". The same hourly round sweeps files that no job references (to-do `orphan-job-files`, a crash
  between saving an upload and queueing it): a `files/<uuid>.gcode.3mf` or `thumbnails/<uuid>.png` that no job row
  names and that was last written more than a day ago is removed (never a younger one – an upload under way has no row
  yet –, never another name, a link or a folder; re-checked under the write lock); logged with the file name, its size
  and a line with the counts. `wiring.ts` connects MQTT/replay `PrinterStateStore` events (using a real
  `task_id` as `printRef`, none without one; after every connect only once a report of that connection names
  `gcode_state` itself, since the store keeps the values of before an outage; an error of the queue is logged,
  not fatal; a printer without a status report for `REPORT_STALE_MS`, 10 s, is out of sight for the queue as after
  a lost connection – it hears `connected: false`, and again of the printer only from a full report – so a
  half-open connection neither starts a job nor lets the plate be confirmed, and its gap counts for the plate as
  an outage; this watch is stopped on shutdown) and, in simulation mode, a 1 s watcher (stopped on shutdown) to
  `queue.printerObserved`. `wiring.ts`
  also syncs `plate.type` automatically from fresh P2S build-plate camera detections (`detected_plate_type` mapped
  from `device.plate.cur_id`: `P0101` → `textured_plate`, `P0501` → `eng_plate`) only when `cur_id` differs from
  the one of the fresh report before (kept across reconnects; the first one after a bridge start is the baseline).
  So the `cur_id` reported after a bridge start never sets the plate type, not even an unset one (it can be the
  plate of an earlier print), and after a reconnect only a `cur_id` that changed during the outage does. Stage 11
  at a print start (`stg_cur === 11`, identifying the build plate) adds nothing of its own (to-do
  `plate-type-stage11-stale-cur-id`, 2026-12-18): in idle the P2S never updates `device.plate`, so until its camera
  has answered it reports the plate of the previous print, and the recordings show stage 11 only with an unchanged
  `cur_id`; an unchanged `cur_id` there is not taken, a changed one is taken once. The price: a detection that
  confirms the same plate as before does not correct a manual selection. An unreadable marker (`"00000"`, e.g.
  Cool Plate SuperTack) never overwrites a manual plate selection, and `plate.state` never changes.
  REST routes live in `src/routes/plate.ts` (`GET /api/plate`, `POST /api/plate/confirm`, `PUT /api/plate/type`,
  `POST /api/plate/detect` – admin, panel) and `src/routes/jobs.ts` (`GET /api/queue`, `GET /api/jobs`, `GET /api/jobs/{id}`,
  `GET /api/jobs/{id}/thumbnail`, `POST /api/jobs/{id}/cancel`, `POST /api/jobs/{id}/preflight`, `release` (runs
  the pre-flight first), `hold`, `move`, `requeue`, `DELETE` – admin, panel: the touch panel runs the queue at the
  printer, by the same rules; `POST /api/jobs` – admin only). `plate.type` flows into `GET /api/printer` and
  `GET /api/printer/live`.
- Errors: services throw an `AppError` (`src/lib/errors.ts`, no Hono import) with a code and a function on the
  message catalog; `app.onError` in `src/app.ts` answers `{ "error": { "code", "message", "details"? } }`. An
  unexpected error is logged and leaves as `internal` without its cause. The schema is in
  `src/shared/schemas.ts`, the single source for validation, types and the OpenAPI document.
- Languages: English and German, as in the app and without a library. `src/shared/i18n/api/en.ts` is the source
  catalog, `de.ts` has the same shape through `satisfies` (a missing key is a type error; German in the informal
  "du"). Texts for people never stand in the code. A request is answered in the language of `Accept-Language`,
  otherwise in `DEFAULT_LANGUAGE` (`src/lib/language.ts`); the live WebSocket in the language of its ticket's request,
  with a header token in that of the handshake (the texts of the printer's codes, below).
- Hardware access (printer, NFC reader, smart plug) goes behind interfaces with a mock implementation, switched by
  `MOCK_HARDWARE=true`. Each has its own (below); the plug's is reached through an MQTT broker, never directly.
- Printer state: `GET /api/printer` (admin, panel, slicer) answers the **printer snapshot**, whose zod schema in
  `src/shared/printer.ts` is the contract with the app: connection (reachable since / unreachable since), state,
  current job, temperatures, AMS units with their trays, the external spool, the plate, firmware, USB stick and
  door. It is an abstraction over the MQTT reports, not a copy: our names and units, and `null` for every value the
  bridge does not know – never a guess. `schema_version` (`PRINTER_SNAPSHOT_VERSION`) is raised with every change an
  existing reader could misread; a new field does not raise it and is added as optional (step 1.7 added
  `filament_id` per filament position, `firmware.modules` and `usb_stick_space`; `nominal_weight_g` per filament
  position came with to-do `preflight-spool-remaining`: a Bambu spool's `tray_weight`, the filament on a full spool
  as its tag says, `null` for any other spool and for `"0"`). **`slicer_preset`** per AMS tray
  and on `external_spool`, next to `filament_id` (AP-37, for the OrcaSlicer plug-in, which selects that preset): the
  copy's `slicer_preset` of the spool the slot assignment holds for that position (`slicerPresets` of
  `src/services/slots/service.ts`, added by `snapshot.ts`). `null` for an empty position, one without an
  assignment, a spool whose type names no preset, a spool whose material is not the one the position reports
  (compared as the pre-flight does, `normalizeMaterial`; unknown on either side counts as different – this guards
  above all the external holder, whose assignment no report ends), and whenever the slot values are not fresh (the
  slot service's `freshness()`: an old name could belong to a spool that left meanwhile) – so a released
  assignment or an emptied slot never keeps a name; always
  `null` in the replay. An AMS slot must be reported occupied; the external holder has no sensor (`present` only
  while it feeds), so only a holder known empty has no name. Only the name leaves the spool copy; the slicer key,
  which reads the snapshot, sees nothing else of it.
- The state model (step 1.7), pure functions in `src/services/printer/`, tested against the recordings in
  `test/fixtures/printer/`: `report.ts` tells a status report (`print.command` `push_status`) from the answer to a
  command – answers carry fields with the names of a report and are never merged – and merges partial reports
  (objects key by key, arrays whole, so a pulled tray loses its spool); `model.ts` decodes the merged report into
  typed values and its header names the report field behind each one (Bambu spool by a non-zero `tag_uid` or
  `tray_uuid`; feed position by `device.extruder.info[0].snow`, because with the external spool loaded the P2S
  reports `tray_now` "0" – but no AMS feed while the AMS reads a slot of that unit (a bit of `tray_reading_bits`,
  or the named tray at 1, 5, 17 or 21, outside a print): then snow and `tray_now` point to the slot for moments
  without a feed (HARDWARE.md, recording `slot-insert`), and the feed is `none`; state 27 alone does not count, as
  a loaded slot sits at 27 with its hall bit, so the fill-level estimation after a Bambu read still reads as a feed
  for about 20 s (the model keeps no history); door by bit 0x00800000 of `stat`, confirmed at the printer on 2026-12-17; build plate
  marker by `device.plate.cur_id`, confirmed on 2026-12-17/18). Additive snapshot fields `print_error` (positive
  Bambu error/warning code, e.g. `83918929` = `0500-8051` mismatch, `83918946` = `0500-8062` unread marker),
  `detected_plate_id` and `detected_plate_type` surface on `PrinterSnapshot` without raising `schema_version`, and
  so do (AP-43, "HMS texts" below) `hms` – the active entries of `print.hms`, each
  `{ code: "0300-9600-0003-0001", severity, message }` (`attr` and `code` in hex as the printer's screen shows them,
  severity `fatal`/`serious`/`common`/`info` from the upper half of `code`, `[]` when there are none) – and
  `print_error_message`, the text of `print_error`. The same holds for what the printer is doing and its fans
  (AP-11, decoded only from what the recordings show; the `model.ts` header names the recording behind each value):
  `stage` – `{ code, name, phase, phase_label, label }` from `stg_cur`, finer than `state` (`phase` is the coarse phase, see "Printer stages" below): the 14 numbers the P2S sent in the
  recordings named as ha-bambulab names them (`none` for -1 between prints, `printing`, `homing_toolhead`,
  `identifying_build_plate_type`, `changing_filament`, `cleaning_nozzle_tip`, `auto_bed_leveling`, `heating_hotend`,
  `print_calibration_lines`, `purifying_chamber_air` …, `PRINTER_STAGES`), any other number `unknown` with its
  code, never dropped; `label` in the reader's language from the API catalogs (`printer.stages`, "Unknown stage
  (n)"); `fans` – `{ part_cooling_percent, chamber_percent, heatbreak_percent }` in percent, from the parts of
  `device.airduct` (ids 16 and 32) or the older 0–15 steps (`cooling_fan_speed`, `big_fan2_speed`,
  `heatbreak_fan_speed`, the last rounded up to steps of 10 % because its measured step wobbles between 14 and 15);
  the P2S reports no auxiliary fan; `airduct_mode` – `{ code, name, label }` from `device.airduct.modeCur`, for
  now always `name: unknown` with the code ("Unknown mode (1)"): the P2S sent 1 in every recorded report, idle and
  printing alike, so the recordings cannot confirm ha-bambulab's names (0 cooling, 1 heating). The names are ready
  in `model.ts` and are switched on once someone has read the mode on the printer's screen while the snapshot shows
  1 (to-do `snapshot-fans-airduct-recording`). `camera_checks` – `{ spaghetti_detector, print_halt,
  halt_print_sensitivity, printing_monitor, first_layer_inspector, buildplate_marker_detector }`, the switches of the
  printer's own **camera checks** as `print.xcam` names them (`decodeCameraChecks`, AP-48), each `null` when the report
  leaves it out and the whole `null` for a printer that reports none; all on and `medium` in every recording. Read
  only: the bridge never sends `xcam_control_set`, the switches are changed at the printer's screen; the app warns when
  the spaghetti detector or its pause is off. `xcam.cfg` is not decoded until docs/DETECTION_TESTS.md, test 1, says what
  its bits mean. `update` – `{ running, module }`, the **firmware update** of the printer
  or an AMS from `print.upgrade_state` (`decodeUpdate` in `model.ts`; added for the plug's safety, below): `running` is
  true while `dis_state` is 2 or `status` is set and none of `IDLE`, `*_SUCCESS` or a name with `FAIL` in it –
  `DOWNLOADING`, `FLASHING`, `UPGRADE_REQUEST`, anything unseen: unsure counts as running –, false when it says so, `null`
  while the report has no `status` or `dis_state`; `module` is its `module` (`ota`, `ams/0`) while one runs. **Evidence:**
  every one of the 5512 status reports of the recordings carries the same resting object (`status` `IDLE`, `dis_state`
  0, `new_version_state` 2, `module` empty, `progress` "0"); no update was recorded, so the running values come from
  ha-bambulab (MIT; read for the meanings only), whose samples show that `UPGRADE_SUCCESS` with `progress` "100" and
  `dis_state` 1 or 3 stay in the report long after an update – so only a finished or failed word, never a non-zero
  `dis_state`, counts as resting. The object merges key by key like the rest of the report: a partial report keeps
  the last value, also across an outage, and only the printer's own word ends it. The first update seen at the
  printer should be recorded and added to `test/fixtures/printer`. And `firmware.check` – the **firmware guard**
  (`src/services/printer/firmware.ts`): `TESTED_FIRMWARE` names the printer firmware the bridge was tested with
  (01.03.00.00, with the AMS 2 Pro and filament buffer versions beside it and the date), and the check says
  `tested`, `older`, `newer` or `unknown` (no `get_version` answer yet), comparing the printer's own (`ota`) version
  segment by segment. `watchFirmware` logs one warning per connection when it differs, wired to the store of the
  printer and of the replay in `src/index.ts`; it checks only after the connection's own `get_version` answer,
  because the state keeps the previous connection's versions until then. It informs and refuses nothing: a refusal
  would lock the owner out after an automatic update. It sits in the snapshot rather than `GET /api/health` because
  the app and the panel read the snapshot and its firmware already. **After a new firmware is tested** (the owner's
  checks at the printer pass on it): raise the versions and the date in `TESTED_FIRMWARE`, with scope section 4 item
  1 and `docs/HARDWARE.md` of the main repository, then release and deploy the bridge – the running bridge compares
  with the constant of its own build, so it warns until the release is on the server;
  unconfirmed values (probable chamber temperature) stay in `unverified` and never reach the snapshot. `state.ts` is the reducer over time: events `connected`, `disconnected` and `message`, each
  with its own time; it keeps reachable since / unreachable since, the time of the last report, the start of a
  print the bridge saw begin (`null` for one already running at the first report) and the firmware from the answer
  to `get_version`. While the printer is unreachable the last values stay and the state is `unknown`. Because the
  merge keeps every value across an outage, the reducer also notes which pieces of the report the slot details are
  decoded from a status report of the current connection has carried (`slot_parts`, emptied at every connect and
  disconnect; see "AMS slots and spool assignment", fresh slot values).
  `createPrinterStateStore` wraps the reducer as a `PrinterStateSource`, fed by an adapter.
- **Printer stages** (`stage` of the snapshot, AP-11): `name` is the stable machine key of the printer's `stg_cur`
  number (`code`, kept for every value; ha-bambulab's names, MIT), `phase` the coarse phase for a summary line or a
  colour, `label` and `phase_label` their words in the language of the request (`printer.stages` and
  `printer.phases` of the API catalogs, en and de; an unseen number is `unknown` with the label "Unknown stage
  (n)"). All three are additive; `state`, `job` and the rest are unchanged, so the air purification at the end
  still reads `state: printing` at 64 % – `phase: finishing` is what tells it apart. The phase is
  `stagePhase(stage, state)` in `model.ts`: an `idle`, `finished` or `failed` state is `idle`, `unknown` is
  `unknown`, `paused` is `paused` whatever the stage (the printer keeps the stage it paused in); otherwise the
  stage decides: no stage (-1) while a print runs is `preparing` (it lasts about a second at a start or a stop), a
  number never seen `unknown`. Every number below was seen in the recordings (`test/fixtures/printer`, times UTC; the
  first sighting of each, the rest of the situation in the `model.ts` header); `test/printer/stage-phase.test.ts`
  checks the table against them and that no other number occurs.

  | `stg_cur` | `name` | Phase | Seen (recording, time) |
  | --- | --- | --- | --- |
  | -1 | `none` | `idle` | every report outside a print (`session`); about 1 s of `RUNNING` at a stop (`pause-resume-stop` 23:22:31) |
  | 13 | `homing_toolhead` | `preparing` | first stage of a start, bed heating (`print-ams` 22:29:12); again after the levelling (22:36:41) |
  | 2 | `heatbed_preheating` | `preparing` | 1 s at the start of a print, bed target just set (`pause-resume-stop` 23:13:14) |
  | 11 | `identifying_build_plate_type` | `preparing` | plate marker check (`print-ams` 22:30:11); a mismatch pauses here (HARDWARE.md) |
  | 4 | `changing_filament` | `changing_filament` | loading the slot at a start, `ams_status` 261–263 (`print-ams` 22:30:17, about 2 min) |
  | 8 | `calibrating_extrusion` | `preparing` | only in a print whose plan has it (`print-ams` 22:32:14, 10 s) |
  | 14 | `cleaning_nozzle_tip` | `preparing` | the nozzle cooling from 180 to 140 °C for about 200 s (`print-ams` 22:32:24) |
  | 3 | `sweeping_xy_mech_mode` | `preparing` | `print-ams` 22:35:46, 8 s |
  | 54 | `waiting_for_heatbed_temperature` | `preparing` | `print-ams` 22:35:53, 6 s |
  | 1 | `auto_bed_leveling` | `preparing` | about 40 s, only in a print whose plan has it (`print-ams` 22:35:59) |
  | 7 | `heating_hotend` | `preparing` | the nozzle heating to 255 °C (`print-ams` 22:37:11) |
  | 51 | `print_calibration_lines` | `preparing` | at 255 °C, right before the first layer (`print-ams` 22:37:34) |
  | 0 | `printing` | `printing` | the layers, also while paused (`print-ams` 22:37:51; paused `pause-resume-stop` 23:21:27) |
  | 66 | `purifying_chamber_air` | `finishing` | after the last layer, heaters off, chamber fan 100 %, `RUNNING` at 64 % for about 3 min until `FINISH` (`print-external` 00:26:03–00:29:07) |

  Not in the recordings, so `unknown` (and `phase: unknown` while a print runs): any other number, e.g. a filament
  change in the middle of a multi-colour print (stage 4 was seen only at a start), the cooling after a print, a
  paused plate check beyond stage 11. Add the number to `STAGES`, `STAGE_PHASES`, `PRINTER_STAGES` and both catalogs
  when a recording shows it.
- **AMS drying and humidity** (AP-46 step 1, read only; `decodeDrying` in `model.ts`): every AMS unit of the snapshot
  carries, additively, `humidity_level` (1 to 5, the unit's own level from `humidity`, 5 the driest; `null` outside 1
  to 5) next to `humidity_percent`, and `drying`: `{ active, filament, temperature_c, duration_hours,
  remaining_minutes, reason_codes }`, `null` for a unit that reports none of `dry_time`, `dry_setting` and
  `dry_sf_reason`. `active` is `dry_time > 0` (the countdown, in minutes); the setting (`dry_filament`,
  `dry_temperature`, `dry_duration` in hours) is the run, `null` where the unit says -1 or an empty string, and meant
  only while `active`. An AMS unit's report replaces whole at a merge (arrays), so the fields are always those of one
  report. **Evidence** (the recording of 2026-12-19, UTC; `test/fixtures/ams-drying` holds 17 of its reports, the
  24 recordings of spike B are idle): a PETG run of 12 h at 65 degrees seen from 00:44:45 (685 min left, so it started
  about 00:10) to 01:11:11 (659 left): `dry_time` counts down one per minute, the setting stays, `dry_sf_reason` is
  [6] in all 1403 reports, `info` `10402023` in 1402 of them, the unit's temperature climbs 59.2 to 63.2; `info` `10002003` with
  `dry_time` 0, the setting -1 / "" / -1 and `dry_sf_reason` [] in every idle report (13284). The last report of the
  run (01:11:11) only changed `info` to `10401023` (the bit 0x2000 gone), and then the recording has a gap to 01:24:11,
  where the unit is idle at 42 degrees: **the end of the run itself was not recorded** (a stop by hand, or the unit
  ended it; a start was not recorded either). Idle after the run: `dry_time` 0 and the setting back at -1, never kept.
  `info` has bits 0x400000 and 0x20 set exactly while `dry_time` is above 0 (a test checks it) – likely a drying flag,
  but `active` stays on the countdown. A first report after a gap has `info` `20002003` for a moment (also 01:24:11 and
  09:02:01), unrelated to drying. `reason_codes`: [6] while drying; [2] and [3] flicker for a second or two in an idle
  unit (after the run 01:30:30 to 01:31:15 and after prints), not decoded: carry them, show none. `humidity_level` is
  not a function of `humidity_percent`: 1 or 2 at 18 to 19 percent and 55 to 63 degrees, 3 at 40, 4 at 30 to 38, 5
  at 25 and below at 20 percent (it follows the temperature, probably an absolute humidity), so it is shown as the
  unit shows it and never taken for a limit. The simulation reports an idle unit (level 4); with mock hardware a fake
  run starts with `POST /api/ams/mock/{ams_id}/drying/start` (admin; `filament`, `temperature_c`, `duration_hours`)
  and ends with `…/stop` or when its time is up: the unit shows the setting, the minutes counting down, level 2 and the
  temperature 6 degrees below the setting. The routes send nothing to a printer; drying commands wait for a recording of
  a start and a stop (to-do `ams-drying-ap46`, step 2). Tests: `test/printer/ams-drying.test.ts`.
- Printer sources: `src/services/printer/snapshot.ts` puts the snapshot together from a `PrinterStateSource`
  (`src/services/printer/source.ts`) and the plate of the queue – the plate never comes from the source. The source
  names itself in `source`, so the app can mark a simulation or a replay. With `MOCK_HARDWARE=true` `MOCK_PRINTER`
  chooses between two: `simulation` (the default), the **simulation**
  (`src/adapters/printer/simulation.ts`), a clock-driven made-up printer that walks idle → preparing → printing →
  paused → finished (every second cycle failed) → unreachable in eight minutes, as a pure function of the time.
  With real hardware the **MQTT adapter** (`src/adapters/printer/mqtt.ts`, step 1.8) feeds the state store:
  MQTT.js over TLS on port 8883 without certificate check and, with an IP address as `PRINTER_HOST`, without SNI;
  user `bblp`, the access code as password; it subscribes to `device/<serial>/report` and sends nothing but
  `pushall` and `get_version` after every connect – reading only. MQTT.js's own reconnect is off: after a lost or
  failed connection the adapter waits 1 s, 2 s, 4 s … up to 60 s, and starts at 1 s again once a connection brought a
  report; the MQTT keepalive (30 s) finds a connection that died silently. `connected` (the broker accepted the
  login) and `disconnected` events give reachable since / unreachable since. It logs connects, losses, the first
  failure of a row (warn) and a refused login (error, once per row), with the error code only – never the host, the
  serial number, the access code or an error message, which names the address. Its tests run against an aedes broker
  behind TLS on 127.0.0.1 (`test/printer/fake-printer.ts`). With `MOCK_PRINTER=replay` the **replay**
  (`src/adapters/printer/replay.ts`, step 1.9) plays the recording named by `MOCK_PRINTER_RECORDING` (NDJSON as
  `spikes/printer/record.ts` writes it, gzipped or not; read by `recording.ts`, a file that cannot be read stops the
  start) into the same state store as the MQTT adapter, so it shows what the bridge shows at the printer: the reports
  at their recorded gaps divided by `MOCK_PRINTER_SPEED` (default 1; one gap at most 30 s), the events stamped with
  the time of playback; at the end it is "disconnected" for 5 s and starts again. The snapshot's `source` is
  `replay`.
- Live printer API (step 1.10): the snapshot over REST (`GET /api/printer`), its changes over a WebSocket
  (`GET /api/printer/live`, admin, panel and slicer). B4: `upgradeWebSocket` of `@hono/node-server` with `ws` as the
  WebSocket server (`src/lib/websocket.ts`, `noServer`, no compression, at most 4 KiB per message from a client –
  the feed expects none – larger closes with 1009). The handshake goes through the Hono app like any request:
  request log (path only, never the query with the ticket), origin guard, token or ticket, `allow(...)`, and only
  then the route upgrades; a plain GET gets 426 `upgrade_required`, a full feed 503 `unavailable`. A refused
  handshake has no body; a browser sees close code 1006. A browser fetches a ticket first:
  `POST /api/printer/live/ticket` (admin, panel, slicer) answers `{ ticket, expires_at, expires_in_seconds }`, and the
  client opens `wss://…/api/printer/live?ticket=…`, with a new ticket for every connection. Messages
  (`src/shared/live.ts`, documented in the OpenAPI document under the 101 answer of the route) are JSON texts with a
  `type`; a reader ignores a type it does not know: `{"type":"snapshot","snapshot":{…}}`, the whole snapshot of
  `GET /api/printer` with its own `schema_version`, first right after the connection opens and then whenever it
  changed (`generated_at` alone is no change); `{"type":"heartbeat","sent_at":"…"}` after 30 s without another
  message; for the admin and the panel (not the slicer) `{"type":"camera_viewers","viewers":[…]}` ("Who watches the
  camera") and `{"type":"nfc","event":…,"state":{…}}` with the NFC state
  right after the first snapshot and at every NFC event, unthrottled (see "NFC reader"); for the admin and the
  panel also `{"type":"slots","event":…,"slots":[…]}` with the spools in the slots right after that and at every
  change of an assignment or of the spool copy (see "AMS slots and spool assignment"), `{"type":"spool_load","event":…,"state":{…}}`
  with the load window after an NFC scan right after that and at every event of it (see "Load window after a
  scan"); for the token kinds that may read the queue (admin
  and panel, `QUEUE_ROLES` of `src/routes/jobs.ts`; never the slicer's key, whose device-page ticket keeps the role
  `slicer`) `{"type":"queue","revision":"…","changed_at":"…","summary":{…}}` right after that and then whenever what
  `GET /api/queue` answers changed, at most one a second (to-do `live-queue-message`). The admin and the
  panel also get `{"type":"runout","runout":{…}}`, the answer of `GET /api/runout`: after the snapshot of a new
  connection when the running print has a run-out, then at every change, at most one a second, and with `null` when it
  is over (see "The run-out of a running print"). It is a **change marker, not
  the list**: each client asks `GET /api/queue` with its own `ended` and language, and a list with 50 ended jobs is
  large, while a marker cannot go stale – the client fetches when `revision` differs from the one it has (opaque,
  compared for equality, new after every start of the bridge). `summary` holds the plate's state, the active job's id,
  the counts of queued and ended jobs and the highest job id (a new upload shows without a fetch).
  `src/services/queue/revision.ts` counts the revision: a change of the queue (every mutation, also one refused and
  rolled back, every look at the printer, a re-check that checked something) marks it stale, and the next read takes
  a fingerprint of the plate row, the decision and the jobs that have not ended, and counts a new revision only when
  that differs – so a rolled-back change sends nothing and a committed one is never missed, without work in the
  queue's transaction. The queue notifies at every status report and ended jobs are never deleted, so the ended ones
  go into the fingerprint only by aggregates: their count, highest id, latest `updated_at` (every write of a job sets
  it) with how many share it, and how many carry each outcome (the only field that changes on an ended job). A read
  stays below a millisecond with thousands of ended jobs (the test: 3,000 under 5 ms); the queue's decision reads
  only the jobs that have not ended as well (`listOpenJobs`, `queue.openJobs()`, which the runner uses for the file
  names it protects on the stick; to-do `queue-decision-reads-all-rows`): migration `0019_job_queue_indexes.sql`
  adds a partial index for the open jobs and one for the ended ones in the order of the lists, so neither the decision
  nor `?ended=` scans or sorts the ended rows (the test `test/queue/open-jobs.test.ts` holds the same decision with
  and without 1,000 ended jobs, and the rows a decision fetches). A
  removed file of an ended job (`has_file`) is no change of a row: the retention calls `touch()` after a run that
  removed one. The feed reads the revision at most once per second for all clients and only while a client of the
  queue is connected; the client's poll stays as the fallback while the feed is down. The feed
  (`src/services/printer/live.ts`, no Hono) reads the snapshot every 250 ms while a client is
  connected – the same path for MQTT, replay, simulation and the plate of the queue – and sends a client the new
  one when it differs from its last and that one is at least 1 s old: a first change goes out within 250 ms, a burst
  is coalesced into one message a second, the last state always arrives. Each client has a language (its ticket's,
  else its handshake's `Accept-Language`, else `DEFAULT_LANGUAGE`): a check reads the snapshot once per language that
  a due client has and serialises it once for all of them; the texts follow the codes alone, so a change shows in
  every language at once. It pings every 30 s and cuts off a client
  that did not answer the previous ping or has over 1 MiB waiting to be sent; at most 16 connections (close 1013
  for one that slips past the check of the handshake). A connection whose first messages cannot be read (the
  snapshot or the slots throw) is closed with 1011 and taken out of the count at once, not left to the heartbeat.
  At the stop it closes every connection with 1001, waits up to 1 s for the answers and cuts off the rest. For the
  admin alone the feed also sends `{"type":"slicing","slicing":{…}}` at every change of a slicing on the server, and
  right after the plug's status when a connection opens while one is under way (see "Slicing service").
- The printer's reason on a failed job (to-do `job-print-error-code`, migration `0017_job_print_error.sql`): a job's
  `print_error` answer – `{ code, hex, message, hms: [{ code, message }] }` or `null`, additive to `failure_reason`,
  on every job answer (`GET /api/queue`, `/api/jobs`, `/api/jobs/{id}` and the actions) – is the last non-zero
  `print_error` of the job's print with the HMS codes active then, kept by the queue service (rules in
  `docs/QUEUE.md`, "Jobs"; `wiring.ts` hands the looks' `print_error` and HMS codes to `printerObserved`), because
  the printer clears both seconds after a failure. Only a `FAILED` job serves it. The texts (`message`) come from
  the HMS catalogue below in the language of the request (`Accept-Language`, else `DEFAULT_LANGUAGE`), `null` without
  a text; the codes are stored, never the texts, so a catalogue fetched later still explains an old failure.
- HMS texts (AP-43): the printer reports codes only – HMS entries and `print_error`. `src/services/hms/catalogue.ts`
  says what they mean in English and German, and the snapshot service adds the text in the reader's language
  (`hms[].message`, `print_error_message`). The texts are Bambu Lab's HMS lists, and Bambu Lab claims copyright in
  its content and data without a licence; ha-bambulab (MIT), the template of `../docs/OPEN_SOURCE.md`, keeps a copy
  of them, but its licence covers its code, not Bambu Lab's texts. So **no text of Bambu Lab is in the repository**
  (the tests use made-up ones): `npm run hms:fetch` (`scripts/fetch-hms-catalogue.mjs`, pure part
  `src/services/hms/build.ts`) fetches ha-bambulab's `hms_en.json.gz` and `hms_de.json.gz` from GitHub at a pinned
  commit (`HA_BAMBULAB` in `build.ts`, the last commit that changed them, 2026-11-26), picks per code the text
  listed for the P2S, else the one most models share, and writes `<DATA_DIR>/hms-catalogue.json` (format 1:
  `source` with name, URL, commit, date and a notice whose texts these are; `hms` code → `[en, de]`, 16 hex digits;
  `print_error` the same with 8; `null` where a language has none; the codes in a fixed order – sorted, except
  that JavaScript lists all-digit codes below 2^32 such as `18008003` first – so a commit gives the same file byte
  for byte). The Ansible role runs it at every deploy (`bridge_hms_texts`; three tries, and a run that leaves the
  data folder without the file ends with an ignored failure the recap counts – three deploys of 2026-12-18/19 went by
  without texts, unseen); `GET /api/health` says whether the running bridge read them (`hms_texts`: `loaded`, the
  source's `ref`, the counts; added after 0.6.1); not Bambu Lab's own endpoint,
  because the scope rules out Bambu Lab's cloud APIs. Measured 2026-12-18: 6267 HMS and 1663 `print_error` codes
  (every model's, the packed lists do not say which a P2S has), 2.1 MB on disk, about 4.7 MB of heap, read in about
  40 ms; for about a quarter of the HMS codes Bambu Lab's current P2S list words it otherwise (older wording, or the
  shared text of other models). The bridge reads the file once at start, needs no network for it and never throws: a
  missing file is logged as info with the hint, a broken one as a warning; the snapshot then carries the codes alone.
  Lookup: the file's text in the language asked for, then our own text, then the file's English text, else `null`.
  Our own texts (`hms.printErrors` in the API catalogs) cover the codes confirmed on the P2S: `0300-400C` (stopped),
  `0500-8051` (plate mismatch), `0500-8062` (plate marker unread). A code without text keeps `message` `null`, and
  every reader shows the code then – never nothing. To refresh the texts, bump `HA_BAMBULAB.ref` and `date` (or
  `--ref`) and deploy.
- One host, one process setup: printer connection, queue, database, API and the local hardware all run on the
  home server.
- The bridge also serves a small touch-panel page for the display on the server, shown by Chromium in `cage`
  (kiosk) over loopback: bilingual, without text input (`cage` has no on-screen keyboard), with a token of its own
  that cannot upload files, send G-code or change settings.
- Kiosk path (role `kiosk`, `deploy/ansible/README.md`): `cage` runs Chromium full screen on tty1 → Chromium loads
  `/panel?lang=en` (`kiosk_language`) from a loopback proxy (`127.0.0.1:8788`, `proxy.mjs`, its own unit) → the proxy adds the panel
  token to requests to `/api/*`, forwards WebSocket upgrades without a key (the page gets a ticket first), rewrites
  `Origin` and `Host` to the bridge's loopback address and talks to the bridge on `127.0.0.1:8787`. **The page never
  holds the token**: it stays in a root-only file that systemd hands to the proxy as a credential, and the bridge's
  own rules (`allow(...)`, no upload, G-code or settings for the panel) still apply behind it. A page load (a GET
  outside `/api/` that Chromium marks as a document, or that accepts HTML) that the bridge cannot answer – down,
  still starting, or a 502/503/504 – gets the proxy's own small page instead of an error: dark, in German and
  English, "the bridge is starting", 503 with `Retry-After` and a meta refresh every 3 s, no script, no external
  asset, no token. Chromium never retries a failed navigation and its plain error page has no script, so without it
  a kiosk that loaded `/panel` while the bridge was down (a reload at the wrong moment, or a boot: the kiosk waits
  for the proxy, not for the bridge) stayed dead until restarted; now it comes back by itself. Calls of the page's
  script keep the plain 502 (`test/kiosk-proxy.test.ts`). The waiting page retries every 3 s, so the proxy's log of
  failed bridge requests is rate-limited (`proxy-down-log.mjs`, `test/kiosk-proxy-down-log.test.ts`): a line at the
  first failure, then at most one summary per minute (how many requests failed since), and one line when the bridge
  answers again (how long it was away). The lines hold counts, seconds and a Node error code only – no token, header,
  path or query string.
- Deployment (steps 1.11 and 1.12; details and commands in `deploy/ansible/README.md`): the server is provisioned
  with the Ansible playbook in `deploy/ansible/`, run on the server itself – Windows cannot be an Ansible control
  node – from a checkout brought over as a git bundle, because the server has no GitHub credentials. The bridge and
  go2rtc run as plain systemd services, without containers (`../docs/DECISIONS.md`). Node.js 24 comes from
  NodeSource's package source (B10). The playbook exports the requested commit from the checkout into
  `/opt/bruno-bridge/releases/<commit>/`, builds it there as an account of its own (`npm ci`, build,
  `npm prune --omit=dev`) and links it as `current` (B11). The service runs as `bruno` on `127.0.0.1:8787`,
  hardened (read-only except `DATA_DIR` = `/var/lib/bruno-bridge`), and restarts after any exit. Its
  configuration is `/etc/bruno-bridge/bridge.env`, read by systemd: created once with random tokens, the printer's
  values entered by hand on the server, never in a repository. Logs go to the journal, whose size the `base` role
  limits. Tailscale Serve publishes the bridge at `https://<server>.<tailnet>.ts.net/` in the tailnet; the bridge
  knows nothing of it (`../docs/DECISIONS.md`, E3). A timer copies `bridge.sqlite` every night with SQLite's
  online backup into `/var/backups/bruno-bridge` and keeps 14 copies – on the server only, no copy elsewhere yet.
- **Slicing on the server** (AP-60, the server side; role `orcaslicer`, details and checks in
  `deploy/ansible/README.md`): OrcaSlicer's command line slices a model on the server, in a sandbox, with pictures.
  The interface between the bridge and the server:
  - **OrcaSlicer** 2.5.4 – the same version as on the owner's desktop, keep them equal – unpacked from the AppImage
    into `/opt/orcaslicer/2.5.4/squashfs-root` (no FUSE), linked as `/opt/orcaslicer/current`, pinned by version and
    SHA-256 and downloaded at deploy time (AGPL-3.0: unmodified, a separate process, never committed;
    `../docs/OPEN_SOURCE.md`). The install is readable for all, so the bridge reads
    `resources/printers/bambu_filament_ids.json`. The role adds `resources/profiles/BBL/machine_full/Bambu Lab
    P2S.json` with the model id `N7`, which the command line misses since the profiles are packed into `.opc` files
    (spike D). **A new version:** change `orcaslicer_version` and `orcaslicer_sha256` (the digest GitHub lists for
    the AppImage asset) in `roles/orcaslicer/defaults/main.yml` when the desktop moves, check that the system
    presets below still exist under the same names and whether the P2S got new ones (`resources/profiles/BBL/process/`
    and `machine/` at the release tag: a server preset that inherits a name OrcaSlicer no longer has fails with -5),
    run `--tags orcaslicer`, slice each base preset once, then remove the old version folder by hand.
  - **Accounts:** OrcaSlicer runs as `orca` (system, no login); the group `bruno-slicer` holds `bruno` and `orca`.
  - **`/var/lib/bruno-slicer/base/{machine,process,filament}/`**: the base presets, versioned in
    `roles/orcaslicer/files/presets/` (root:`bruno-slicer`, 0640; the role removes one it no longer has). **Only
    OrcaSlicer's own presets for the P2S, per nozzle** (owner, 2026-12-20; to-do `slicing-nozzle-profiles`): each
    is a small user preset that inherits one of OrcaSlicer 2.5.4's system presets and is named after it with
    ` (server)` at the end – a user preset must never carry the name of a system preset.
    - **Eight printer presets,** one per nozzle of the P2S and flow type: `P2S <d> nozzle (server)` and
      `P2S <d> nozzle HF (server)` for 0.2, 0.4, 0.6 and 0.8 mm, each inheriting `Bambu Lab P2S <d> nozzle`. The
      flow type is `default_nozzle_volume_type` (`["Standard"]`, `["High Flow"]`): OrcaSlicer's command line takes
      it for a slicing without a project, picks the `Direct Drive High Flow` values of the process and the filament
      with it and writes it into the sliced file (`nozzle_volume_type` `1`, the filament's `volume_type`
      `High Flow`). Tried with 2.5.4 (2026-12-20): Bambu PLA Basic then prints up to 40 instead of 21 mm³/s and an
      outer wall of `0.20mm Standard` at 500 instead of 200 mm/s – a file for the one nozzle is no file for the
      other. The option `--nozzle-volume-type "High Flow"` does the same; the preset was chosen because the unit's
      command line and `job.json` stay as they are.
    - **28 process presets,** OrcaSlicer's for each nozzle, each without and with tree supports (`enable_support`
      `1`, `support_type` `tree(auto)`; the others set `enable_support` `0`): `<system preset> (server)` and
      `<system preset> - tree supports (server)`.

      | Nozzle | System presets (each `… @BBL P2S` for 0.4 mm, `… @BBL P2S <d> nozzle` for the others) |
      | --- | --- |
      | 0.2 mm | `0.08mm High Quality`, `0.10mm Standard`, `0.12mm Balanced Quality` |
      | 0.4 mm | `0.16mm High Quality`, `0.16mm Standard`, `0.20mm High Quality`, `0.20mm Standard`, `0.24mm Standard` |
      | 0.6 mm | `0.18mm Balanced Quality`, `0.24mm Balanced Quality`, `0.30mm Standard` |
      | 0.8 mm | `0.24mm Balanced Quality`, `0.32mm Balanced Quality`, `0.40mm Standard` |

      For 0.2, 0.6 and 0.8 mm these are all OrcaSlicer 2.5.4 has for the P2S; for 0.4 mm it has `0.08mm` and
      `0.12mm High Quality` as well, which the owner left out, and no 0.24 mm High Quality. So
      `0.30mm Standard @BBL P2S 0.6 nozzle - tree supports (server).json` inherits
      `0.30mm Standard @BBL P2S 0.6 nozzle`. **One setting beside the supports:** the three tree presets of the
      0.8 mm nozzle set `tree_support_tip_diameter` `0.82`. OrcaSlicer refuses its own defaults there (-51, "Organic
      support tree tip diameter must not be smaller than support material extrusion width": the tip is 0.8 mm, the
      support line of that nozzle 0.82 mm), on the desktop as well; 0.82 is the smallest tip it takes.
    - Every one of the 56 pairs of a printer and a process preset sliced a test model with OrcaSlicer 2.5.4
      (2026-12-20, on the development machine in a data folder of its own; the server's run is in the README's
      checks): the right nozzle diameter and flow type in the file, supports only with the tree presets.
  - **`/var/lib/bruno-slicer/profiles.git`**: the bare repository the desktop pushes its OrcaSlicer user folder to
    over SSH, as the server's admin, who owns it (to-do `slicer-profiles-sync`). Its `pre-receive` hook refuses only
    what is unsafe, so that one odd preset never stops the sync: another branch than `main`, deleting `main`, and in
    any new commit of the push a link, a submodule, a path with an empty, `.` or `..` part or a preset file that is
    no JSON object (a byte order mark is fine), and at the tip a file larger than 1 MiB (its size read before its
    content), naming the paths. Its `post-receive` hook mirrors the presets of `main` into **`/var/lib/bruno-slicer/profiles/`** (the
    admin's, group `bruno-slicer`, files 0640): `{machine,process,filament}/[<folder>/…]<name>.json`, at most three
    folders deep, no part with a leading `.`, a control character or `;` (it separates presets on OrcaSlicer's
    command line), file names up to 200 characters. Anything else stays in the repository and is left out of the
    export with a line `bruno-slicer: left out: <path> (<reason>)` in the push's output (a top-level `.gitignore`,
    `.gitattributes` or `README.md` silently). Changed files through a temporary file and a rename, deleted ones
    removed, empty folders too. Nothing else writes there.
  - **`/var/lib/bruno-slicer/work/<id>/`** (`<id>` matches `^[a-z0-9-]{8,64}$`): one folder per slicing; the work
    folder is `bruno`'s, group `bruno-slicer`, setgid. The bridge writes `in/` (`model.stl`, or
    `model.3mf`, the clean copy of a project that the bridge writes itself, at most 256 MiB; `job.json`; optionally
    `filament.json`, for a project `filament-1.json`, …) and deletes the folder when it is done; the slicing writes `out/` and
    hands it to the folder's owner at the end: `model.gcode.3mf`, `plate_1.gcode`, `plate_1.statistics.json`,
    `result.json` (OrcaSlicer's), `run.log` (OrcaSlicer's output, systemd-run's summary with the time and the memory
    peak, and the wrapper's own lines, marked `[slice]`) and `exit_code`.
  - **`job.json`**: `{"model": "model.stl", "machine": "<preset>", "process": "<preset>", "filament": "<preset>",
    "rotate": {"x": 0, "y": 0, "z": 0}, "orient": false, "bed_type": "Textured PEI Plate", "thumbnails": true,
    "filament_colour": "#RRGGBB"}`; the first four are required, the others have these defaults (no colour: the 3MF
    says the filament preset's own). **For several filaments** `filaments` (1 to 16 presets, each once; a place is the
    filament number of the project) with `filament_colours` (`#RRGGBB` for each) stand in place of `filament` and
    `filament_colour`; `"arrange": false` leaves the objects where the project has them. **`copies`** (1 to 100, only
    together with `arrange`) is how often the model, or the project's whole plate, lies on the bed. **`others`** (at most
    15 counts of 1 to 100) puts further STLs on the same plate: `[1, 3]` is `in/model-2.stl` once and `in/model-3.stl`
    three times, at most 100 pieces with `copies`; only beside an STL, with `arrange` and without a `rotate`, which
    OrcaSlicer would do to every model. A wrapper that is
    older than a key refuses it: roll the role out before the bridge. The bridge writes the new keys only when they are
    needed, so an ordinary STL's `job.json` is as it was. A `<preset>` is a path below the type folder, `[<folder>/…]<name>.json`: a plain
    name is looked up in `in/`, then `base/<type>/`, then `profiles/<type>/`; one with a folder (such as
    `base/My PLA.json`, a filament made with "Create filament") in `base/` and `profiles/` only. The preset must be a
    JSON object with `name`, `version` (without it OrcaSlicer skips the preset silently) and `from` (`"User"` for a
    user preset; without it OrcaSlicer ends with -5, "from unsupported", tried on the server), and of its type if it
    says one; a byte order mark is fine. `bed_type` is one of `Cool Plate`, `Engineering Plate`, `High Temp Plate`, `Textured PEI Plate`,
    `Textured Cool Plate`, `Supertack Plate`; the angles are degrees from -360 to 360. An unknown key is refused.
  - **The start:** `systemctl start --wait bruno-slicer@<id>.service`, as `bruno`, without sudo: the bridge's unit
    keeps `NoNewPrivileges`, an empty capability set and `SystemCallFilter=~@privileged`, so sudo cannot work there.
    systemctl asks systemd over D-Bus (a Unix socket; the bridge's unit allows `AF_UNIX`), and the polkit rule
    `/etc/polkit-1/rules.d/49-bruno-slicer.rules` lets `bruno` start and stop `bruno-slicer@<id>.service` with such
    an id, nothing else – never a transient unit of that name (`systemd-run --unit=bruno-slicer@<id>.service` asks
    polkit the same action, unit and verb, and would run any command as root). The rule fails closed: it allows
    only the exact messages of a start and a stop of an existing unit (systemd 257/259, untranslated, with the
    placeholder `$(unit)`), so a transient unit or a reworded message is refused (tried on the server); systemd
    refuses the name anyway while the template exists. After a systemd upgrade the README's check applies. A later
    replacement without polkit could be socket activation (`bruno-slicer.socket`, `Accept=yes`, `SocketUser=bruno`,
    mode 0600; not built).
    The bridge's unit has `ReadWritePaths=-/var/lib/bruno-slicer/work` for the work folder.
    **A cancel** is `systemctl stop bruno-slicer@<id>.service`; the waiting `start` returns at once ("canceled"),
    the `stop` once the slicing has ended, and `out/exit_code` is there after the `stop` returns. systemctl reports
    only success or failure, so the bridge reads **`out/exit_code`**: OrcaSlicer's own exit code (0: sliced; it
    writes `result.json` with its return code and error text), 124 the time limit, 125 a refused job (an invalid
    id, work folder, `job.json`, preset or model; the reason is in `run.log`), 126 another slicing runs (one at a
    time), 143 stopped, 1 the wrapper failed. Every way out writes `out/exit_code`, also a stop before OrcaSlicer
    started; only without a work folder there is none, and the unit's journal has the reason.
  - **The wrapper** `/usr/local/lib/bruno-slicer/slice <id>` (Python, root's; `roles/orcaslicer/files/slice`, tests
    in `roles/orcaslicer/tests/`) is the unit's only command. It composes the data folder `work/<id>/datadir`: the
    system bundles (`BBL.opc`, `OrcaFilamentLibrary.opc`, `Custom.opc`) in `system/`, and in `user/default/<type>/`
    the profiles (subfolders kept), then the base presets, then the job's presets (a later one wins over an
    earlier one of the same path; files that are no JSON object are left out). **`post_process` is emptied in every
    copy** (the desktop's presets may name local scripts; 2.5.4 runs none when it slices to a 3MF, but the path
    would land in the 3MF; the originals stay as they are). It copies the model to `datadir/input/` in the kernel (descriptor to descriptor, never into its memory; the
    unit's own `MemoryMax` is 256M), refusing a file with a second name (a hard link) as anything else odd, then runs
    OrcaSlicer as `orca` through `systemd-run --wait --collect --pipe` with `PrivateNetwork`, `ProtectSystem=strict`,
    `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `NoNewPrivileges`, no capabilities, `ReadWritePaths` for
    `work/<id>` only, the bridge's folders made inaccessible, `MemoryMax` 3G with `MemorySwapMax` 0 (without it the
    limit only pushes OrcaSlicer into the server's swap – with 48M it ran nine times as long instead of ending; with
    it systemd ends the run as `oom-kill`, which the bridge reads as `too_complex`), `CPUWeight` 20, `IOWeight` 20, `Nice`
    10, `RuntimeMaxSec` 900, inside `xvfb-run` when `thumbnails` is true (Mesa's software OpenGL), with the flags of
    spike D (`model.3mf`: `--slice 1 --allow-newer-file`, `--arrange 0` when told so, and the filament presets and
    colours joined with `;`): `--orient 0|1 --arrange 1 --ensure-on-bed --rotate-x X --rotate-y Y --rotate Z [--filament-colour C]
    --curr-bed-type <bed> --slice 0 --export-statistics --export-3mf model.gcode.3mf`. Several copies of an STL are
    `--clone-objects N`, of a project `--repetitions N`, both with `--slice 1`: each option is refused for the other kind
    of model (tried with 2.5.4 on the server). Several STLs are the files one after the other with a number for each,
    `--clone-objects 2,1,3`. It reads nothing outside
    `base/`, `profiles/`, the OrcaSlicer install and `work/<id>/`, and opens what lies in `work/<id>` (the bridge's)
    through directory descriptors without following links. At the end it removes `datadir/`.
  - **Measured on the server** (2026-12-20, N150, with pictures): a small model with overhangs 1.3 s without and
    1.5–1.7 s with tree supports for each of the twelve presets of then (0.3 GB), 72–530 KB; a sphere of 640,000 triangles
    with tree supports 15 s, 0.9 GB, 9.8 MB.
  - The spike's OrcaSlicer in `/opt/orca-spike` and `/var/lib/orca-spike` is no longer used; remove it by hand
    when it is not needed any more.
- Camera (step 1.12, decided 2026-12-17): go2rtc holds the printer's one RTSPS connection (`rtspx://`, port 322) and
  passes H.264 through without transcoding. Its API and web page have no authentication, so they listen on loopback
  only and are **never published** – not through Tailscale Serve, not in the home network. **The app reaches the
  camera through the bridge.** Rejected: Tailscale Serve on a path straight to go2rtc (anyone in the tailnet could
  add streams or restart go2rtc), and go2rtc's own basic authentication (a second secret in the app, no token
  kinds). The playbook sets go2rtc up this way (`deploy/ansible/README.md`, role `go2rtc`). Beside the passed-through
  1080p stream go2rtc holds a second one for the phone layout of the app (owner, 2026-12-18, to-do
  `camera-phone-stream-720p`): `printer_720p`, 1280 × 720 H.264 at the camera's 30 frames a second and about
  1.1 Mbit/s, which go2rtc re-encodes itself with an `ffmpeg` it starts with the first viewer and stops after the
  last. ffmpeg reads the 1080p stream from go2rtc's loopback RTSP re-stream (the printer keeps its one connection)
  and decodes, scales and encodes on the graphics through VAAPI (`h264_vaapi`, low-power entrypoint); the command
  is written out so that it cannot fall back to software – no software encoder is named, and frames decoded in
  software are refused by `scale_vaapi` – so a server without working graphics gives an error, never a picture
  made on the processor (the measurements: `../docs/HARDWARE.md`, Server, "Video encoding").
- Camera relay (to-do `camera-relay-route`): `GET /api/camera/live` (admin, panel, slicer) is a WebSocket that speaks
  go2rtc's own protocol, so go2rtc's player `video-rtc.js` points at it; each viewer gets a WebSocket of its own to
  go2rtc's `/api/ws?src=<stream>` (`src/adapters/camera/go2rtc.ts`), and `src/services/camera/relay.ts`
  (no Hono, no `ws`) joins the two. The viewer chooses the picture by a fixed name, `?quality=1080p` (the default,
  so every client from before the choice is unchanged: the panel and the device page) or `?quality=720p`; the
  route checks it against `CameraQualitySchema` (`src/shared/camera.ts`; anything else is a 400 in the handshake)
  and the adapter maps it to `GO2RTC_STREAM` or `GO2RTC_STREAM_720P` (own keys only). The viewer never names the
  stream or a path: the bridge sets `src` itself and drops the rest of the viewer's query. When the 720p stream
  cannot be encoded go2rtc answers with its `error` and closes, which the viewer sees as `error` and 1014. Both
  qualities count against the same cap of viewers. Over the WebSocket go the WebRTC signalling and, as the fallback, MSE video; with WebRTC
  the video itself flows directly between the browser and go2rtc's port 8555 (TCP and UDP, all interfaces; go2rtc
  offers its addresses in the home network and in the tailnet, no public STUN server), and go2rtc's player closes
  the WebSocket once the video plays – the WebRTC session goes on without it. Where that port cannot be reached,
  MSE carries the video (about 1.8 Mbit/s) through the bridge and Tailscale Serve. Messages (go2rtc 1.10,
  `www/video-rtc.js`, `internal/api/ws`): JSON texts `{type, value}` and binary fMP4 from go2rtc. From the viewer
  only `webrtc/offer`, `webrtc/candidate` and `mse`, each with a string value, re-serialised as `{type, value}`;
  any other type gets go2rtc's own error shape `{"type":"error","value":"<type>: not available through the
  bridge"}` from the bridge and never reaches go2rtc – `webrtc` (the JSON offer, whose `ice_servers` go2rtc would
  contact), `mp4`, `hls` (needs go2rtc's HTTP paths) and `mjpeg` (transcodes). Binary from the viewer closes with
  1003, a text that is not such an object with 1007. From go2rtc only `webrtc/answer`, `webrtc/candidate`, `mse`,
  `error` and binary messages; other types are dropped. Access as for the live API: origin guard, token or a
  ticket from `POST /api/camera/live/ticket` (bound to the camera path; a live ticket does not open it, nor the
  other way round), `allow('admin', 'panel', 'slicer')` – the touch panel shows the camera, and so does the
  device page in OrcaSlicer, which carries the slicer's key. Limits: 4 viewers at once (each is a consumer of
  go2rtc; 503 in the handshake, 1013 for one that slips past), 64 KiB per message from a viewer (the WebSocket
  server's `maxPayload`, 1009; a browser's offer is a few kilobytes – the live feed keeps its own 4 KiB), 4 MiB per
  message from go2rtc, a viewer with more than 2 MiB waiting to be sent (some 9 s of video) is cut off, at most 32
  messages wait while go2rtc's WebSocket opens (1008 beyond), the handshake with go2rtc may take 5 s, a ping every
  30 s cuts off a viewer that did not answer the previous one. Either side closing closes the other: go2rtc
  unreachable or gone closes the viewer with 1014 and the reason "The camera is not reachable" or "The camera
  connection closed" (logged with the error code only, never go2rtc's address); a viewer gone closes go2rtc's
  WebSocket, which ends its consumer. At the stop (a step before the HTTP server) every viewer gets 1001 and
  go2rtc's side is closed at once. `GET /api/camera` (admin, panel, slicer) answers `{ "available": bool }`: whether a
  camera is set up – a route of its own rather than a snapshot field, because the camera is no printer state and
  its access may differ (the slicer); the snapshot stays as it is. `GO2RTC_URL` (default `http://127.0.0.1:1984`
  with real hardware; with `MOCK_HARDWARE=true` no camera unless it is set; `off`: no camera – an empty value means
  the default, as for every variable), `GO2RTC_STREAM` (default `printer`; a plain name, because go2rtc would
  take a URL in `src` as a new source) and `GO2RTC_STREAM_720P` (default `printer_720p`, the name the playbook
  gives the re-encoded stream; a plain name as well). The address for the app is the bridge's own (B6) plus the route:
  `wss://<server>.<tailnet>.ts.net/api/camera/live`.
- Camera in the app (for its task): fetch `GET /api/camera`; if `available`, fetch a ticket with
  `POST /api/camera/live/ticket` and open `wss://<bridge>/api/camera/live?ticket=…`. The simplest player is
  go2rtc's own `www/video-rtc.js` (MIT, one file, from the pinned version 1.10.0), with `mode = 'webrtc,mse'`
  (`hls`, `mp4` and `mjpeg` do not pass the bridge), `pcConfig.iceServers = []` (its default asks public STUN
  servers, which the camera decision rules out and the tailnet does not need) and `src` set to that URL. Its reconnect reuses the URL, and a ticket opens one connection only, so subclass
  `VideoRTC` and fetch a new ticket in `onconnect()` before calling the original (`onconnect` is synchronous: set
  `wsURL` and call it once the ticket is there). A minimal client of its own instead: an `RTCPeerConnection` with
  a recvonly video transceiver, send `{"type":"webrtc/offer","value":sdp}` and each candidate, apply
  `webrtc/answer` and `webrtc/candidate`; for MSE send `{"type":"mse","value":"avc1.640029"}`, create a
  `SourceBuffer` with the MIME type of the `mse` answer and append every binary message. Close codes: 1014 the
  camera is away (retry after a growing delay), 1013 too many viewers.
- Camera for viewers outside the VPN (to-do `camera-for-friends`; camera contract 1, `docs/CAMERA_CHANNEL.md` of
  the main repository): people outside the VPN watch through Cloudflare Realtime (the SFU); the app decides who and
  holds the Realtime secret, the bridge only publishes. Three parts in `src/services/camera-realtime/` (no Hono):
  - **The control channel** (`channel.ts`): a WebSocket the bridge opens to the app's Durable Object at
    `GET /api/bridge/channel` with `APP_API_TOKEN` in `Authorization` (`ws`, no redirects, 16 KiB per message), a
    ping every 30 s (no pong by the next one: closed), opened again after 1 s doubling to 60 s with ±20 % jitter (1 s
    again after a connection held 60 s; 15 minutes after a `401`/`403`, 10 minutes after a `404`). The channel is
    general (`<area>.<name>` messages, unknown types ignored); its first area is the camera, its second slicing for
    users ("Slicing service" below). Shapes in `src/shared/camera-channel.ts`. **One channel for every area**
    (`hub.ts`, `createControlHub`): the hub says `hello` once with every area's feature (`"camera"`, `"slicing"`),
    then hands each open, close and message to every area; an area sends on the hub's socket. It is open when one
    of its areas is on (`CAMERA_REALTIME` with a camera, `SLICING_FOR_USERS` with the slicer; both need the app access).
  - **The service** (`service.ts`): after the app's socket opens (and the hub's `hello`), the publisher's
    `camera.state` and `printer.status` (`status.ts`: the printer's state, `offline` without a report for 60 s, the
    figures of the print it shows, the queue's active job and its request, the colour of the spool it feeds from as
    `#RRGGBB`); the status again every 30 s and within 2 s of a change of state, job, request or colour.
    `camera.start { feeds }` and `camera.stop` from the app set the publisher's feeds. The channel gone for 60 s:
    the publisher stops by itself.
  - **The publisher** (`publisher.ts` runs `src/publisher/main.ts` as a child process with an IPC channel, so that a
    crash of the WebRTC stack cannot take the bridge down; its settings, the token among them, come in the first IPC
    message, never in its environment or arguments; it logs through the bridge). One werift (MIT) `RTCPeerConnection`
    with two sendonly H.264 tracks, `1080p` (`GO2RTC_STREAM`) and `720p` (`GO2RTC_STREAM_720P`), always both, but
    only the asked feeds carry packets: one ffmpeg per fed track pulls go2rtc's RTSP re-stream on loopback (port
    8554 of `GO2RTC_URL`'s host) and passes the H.264 on unchanged (`-c copy`, `dump_extra`) as RTP to a loopback UDP
    port read by werift. No STUN (the SFU is ICE-lite), only NACK, PLI and FIR (no congestion control on a stream it
    cannot shrink). Signalling through the app: `PUT /api/bridge/camera/publication` with the offer, the SFU's answer
    back; `DELETE …?publication_id=` at the end. It reports `camera.state` (publishing, the feeds with a packet in the
    last 3 s, `go2rtc_unreachable` after 15 s of a wanted feed without packets) and exits 1 on a failed connection
    (started again after 5 s doubling to 60 s) or 3 when the app refused (no Realtime set up: again after 10
    minutes). Measured (2026-12-21): about 9 % of one core and 110 MB with the 1080p feed, plus about 50 MB per
    ffmpeg; nothing while nobody watches.
  - **Configuration:** `CAMERA_REALTIME` (`true`/`false`, default `true`): on when `APP_URL`, `APP_API_TOKEN` and a
    camera are set up. The playbook writes it (`bridge_camera_realtime`).
- Who watches the camera (to-do `kiosk-viewer-badge`, owner 2026-12-22): one list of people for the badge on the touch
  panel and for the kiosk display ("Auto-dim, standby lockscreen and screen-off"), in `src/services/camera/viewers.ts`
  (`createCameraViewers`; shapes in `src/shared/camera-viewers.ts`). In memory only: no history, nothing in the
  database, and the log says at most how many watch (debug), never who. It joins two sources, one entry per person
  whatever their devices, tabs and ways:
  - **Through the app** (Cloudflare Realtime): `camera.viewers` on the control channel, always the whole list
    (`docs/CAMERA_CHANNEL.md` section 2.3 of the main repository). An app that never sends it changes nothing. A
    channel that is gone keeps its last list for 60 s, as the publisher does, then it is empty.
  - **Directly from the bridge:** a viewer is a lease under the `viewer_id` its page makes for each picture. The page
    says who watches in the optional body of `POST /api/camera/live/ticket` (`CameraViewing`: `viewer_id`, `person`
    as the app knows it – `user:<id>` and the name –, `watching_seconds`), the ticket carries it to the WebSocket, and
    the lease begins with go2rtc's first answer (`onAnswer` of the relay), not with the ticket. With MSE it lasts as
    long as the WebSocket. With WebRTC the player closes the WebSocket once the video plays, so the page reports
    `POST /api/camera/viewing` every 15 s while it plays (45 s without a report: gone) and
    `POST /api/camera/viewing/end` when it stops (`keepalive`, so also while the page closes; a late report never
    revives an ended viewer). Both answer 204, for the admin and the slicer token, and are logged at debug only. A page
    from before this, or none: "Admin" without a name, until 45 s after its WebSocket closed.
  - **Who is what:** everybody with the admin token is an admin; the slicer token's page is always `OrcaSlicer`, an
    admin, whatever the page says; the panel token is never a viewer, nor are the plate check, the publisher and the
    720p encoder, which never come through the relay. Names are cut at 80 characters.
  - **Since when:** somebody back within 60 s goes on with the start they had (a reconnect, a reload, another quality);
    `watching_seconds` and the app's own `since` keep it across a restart of the bridge. So a new start is an `id`
    that was not there or whose `since` is later.
  - **Who may read it:** `GET /api/camera/viewers` and the live message
    `{"type":"camera_viewers","viewers":[{ "id", "name", "admin", "since" }]}` (on connecting, also when empty, and at
    every change), the admin and the panel only: never the slicer token, never another viewer.

  Tested in `test/camera/viewers.test.ts` and, through the real `src/index.ts` with a fake app, a fake go2rtc, the
  kiosk proxy and `display-idle.mjs`, in `test/camera/viewers-entry.test.ts`.
- **Pictures of the jobs** (to-do `job-picture-cut-outs`; `src/services/pictures/`): OrcaSlicer draws the picture in a
  `.gcode.3mf` without the cut-outs, so a correct print looked wrong on the panel and in the app. The bridge draws its own from
  the plate's G-code, for every job that has not ended, uploaded or sliced here: a file does not say whether it had any.
  - **What it shows** (`picture.ts`, `draw.ts`; look approved by the owner on 2026-12-22): the object alone – no supports,
    skirt, brim or prime tower – in the colours of its filaments, from OrcaSlicer's view (parallel, over the front left
    corner, 45° from above, a margin of 5 %) with its light, 512 × 512 with a transparent background. Every path is a bar as wide as its
    line and as high as its layer in a depth buffer, five times finer than the picture; the light is evened out over
    about a pixel within a surface, and every fine row is looked at in another place, or layers and rows would beat into rings.
    Dark filaments are lifted (black to 36 % brightness) to be seen on a dark card, in their order: black stays darker than
    grey. The G-code is read twice, for the space and for the paths (`src/services/gcode/reader.ts`, shared with the
    layer preview), so nothing grows with the print. Paths outside -50 to 310 mm, lines and layers over 5 mm thick are
    left out, or one stray path would leave the object a dot; a picture in which nothing is to be seen is none.
  - **How** (`service.ts`): in a process of its own (`src/lib/limited-process.ts`, the one of the 3MF projects: 128 MB of
    heap, three minutes, nice 10), one at a time, after the job is in the queue; at the start of the bridge for the jobs
    without one. While a job is `UPLOADING` or `STARTING` none is drawn, and one under way is ended and drawn later. `jobs.picture`
    (migration 0029): NULL not tried, `drawn`, `failed` (the file gives none; not tried again). Until then and on a failure
    the thumbnail is the file's. A fault of the disk leaves it NULL for the next start. A job queued again shares it.
    A replaced picture that cannot be deleted is swept by the retention once it is a day old.
  - **For the clients:** `thumbnail_version` of a job changes with the picture; `GET /api/jobs/{id}/thumbnail` has it
    as ETag and is asked every time (`no-cache`). The panel puts it into the picture's address.
  - **The printer's screen** shows the picture inside the file. With `PRINTER_PICTURE=true` (**default `false`, until a print
    has proven it**) the runner sends a copy (`printer-copy.ts`) in which `Metadata/plate_N.png` and `plate_N_small.png` are
    the bridge's, in their old sizes; every other entry keeps its bytes, header and order, the G-code and its MD5 among
    them. Only archives of OrcaSlicer's shape are taken, the copy is read again and compared before it is sent, and
    anything unexpected sends the file as it is; a job cancelled meanwhile is not sent. The stored file is never changed; the copy lies in
    `DATA_DIR/printer-copies/` for the time of the upload.
- **Stills of prints** (AP-48; the owner's decision of 2026-12-22): while a print runs the bridge saves pictures of the
  camera, so that the printer's failure detection, or another one, can be judged on real prints, good and failed ones.
  `src/services/stills/service.ts` (no Hono, no route), the picture from go2rtc's `/api/frame.jpeg` of the 1080p stream
  (`src/adapters/camera/still.ts`; go2rtc opens the camera for it when nobody watches).
  - **On this server only:** `DATA_DIR/stills/`, folder 0700 and files 0600 of the bridge's account. No route serves
    them, nothing sends them to the app or elsewhere, and the backup role copies the database alone.
  - **What:** `<start>_print-<record>_<job-<job> | screen>/<time>.jpg` (UTC) every `PRINT_STILLS_SECONDS` (30) while the
    state is `printing`, one picture when the print pauses (not more: someone may stand at the open printer) and one
    when it has ended. `events.ndjson` beside them has a line for every change of the state, `print_error` and the HMS
    codes with the layer, and at the end the record's `result` and `failure_reason`. **Which prints failed** is in the
    print records, by the number in the folder's name: `result`, `failure_reason` and, for a print that finished badly,
    the `outcome` `bad` a person gives with the plate confirmation (`GET /api/history`); records outlive the pictures.
  - **How long:** 30 days from the print's beginning (`STILLS.maxAgeMs`, fixed), above `PRINT_STILLS_MAX_GIB` (10) the
    oldest prints first, never the running one; the clean-up runs at the start and hourly, also with
    `PRINT_STILLS=false`, and removes only folders of that form.
  - **It touches neither a print nor the queue:** it hooks into nothing, but looks every 2 s at the newest print record
    and the printer's state in memory; one picture at a time, given up after 10 s; every failure ends in one log line
    until it changes. Below 5 GiB of free disk it writes nothing, because the database lies on the same disk.
  - **Cost,** measured on the server on 2026-12-22 with the printer at rest and nobody watching: 0.8 s and 0.14 s of
    processor time per picture in go2rtc, 125 to 155 KB each. Every 30 s that is about 0.5 % of one core and 20 MB per
    hour of printing, so 10 GiB hold about 500 hours. A stream held open for the whole print, read by an `ffmpeg` of
    our own, took 4 % of a core in go2rtc alone. Not measured during a print.
  - The replay of a recording has no print records and so no stills.
- Device page (`orca-device-tab-page`, done 2026-12-18): `GET /device` serves a read-only page with the camera
  and the print status for OrcaSlicer's Device tab. In OrcaSlicer 2.5.4 a Bambu printer preset with a third-party
  print host turns the Device tab into a web view (WebView2 on Windows) of the host's "Device UI" URL
  (`print_host_webui`); the owner enters `https://<server>.<tailnet>.ts.net/device` there. Tried on 2026-12-17: the
  page load itself carries no key, the page's own requests (fetch, XHR) carry the preset's API key as `X-API-Key`,
  a WebSocket handshake does not. So the page is served outside `/api` without a token, and its requests go to the
  API like the app's: `GET /api/printer`, `POST /api/printer/live/ticket` and the live WebSocket, `GET /api/camera`,
  `POST /api/camera/live/ticket` and the camera WebSocket. The preset's API key is the key of the upload, the slicer
  token, so the slicer kind may read the printer and watch the camera – OrcaSlicer holds one key per printer
  preset and sends exactly that one, so a read-only kind of its own could not be set up there; nothing that
  controls anything is open to it. A side effect: the filament-sync plug-in (`spikes/orca-plugin`) can use the
  slicer token instead of the panel token. The page's origin, the bridge's own tailnet address, must be in
  `APP_ORIGINS` (see "Origins"); without it the page shows one line naming the variable.
  Files: `public/device/` – `index.html`, `device.js` (DOM, feed, camera), `logic.js` (pure: texts, language,
  formatting, the messages of the live API, the reconnect delay; tested in `test/device-logic.test.ts`, types in
  `logic.d.ts`), `device.css`, and `vendor/video-rtc.js`, go2rtc's player from tag v1.10.0 (the version the
  go2rtc role pins), unchanged, and the two typefaces (`vendor/*.woff2`, OFL), with their licences and sources in
  `vendor/NOTICE`. No build step: plain ES modules.
  `src/routes/device.ts` serves them from a fixed list (`/device`, `/device/`, `/device/assets/<name>`), so no other
  file and no path a request names can be reached; it reads them on every request (a few kilobytes, once per
  view), from `public/` beside `src/` and `dist/`, which a release, exported from the whole commit, has. Headers: a
  CSP of `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self' blob:;
  img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` (`connect-src 'self'` covers the
  same origin's `wss:` in CSP 3, as in Chromium; `font-src 'self'` for the bundled typefaces; `blob:` for the player's MSE; WebRTC needs no source; no inline
  script or style – the script sets custom properties through the CSSOM), `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, a `Permissions-Policy` without camera, microphone and location, and
  `Cache-Control: no-store` for the page, `no-cache` for its files. The page has no control, no text input, and
  never reads a key from the URL or asks for one.
  Behaviour: the live feed fetches a ticket and opens `/api/printer/live`; it ignores message types it does not
  know, takes 60 s without a message as a dead connection, and reconnects after 1 s, 2 s, 4 s … 30 s with a new
  ticket, polling `GET /api/printer` every 5 s until the WebSocket delivers again; a snapshot whose
  `schema_version` is not the page's (1) shows a note instead of values. The camera: `GET /api/camera`; with a
  camera, a subclass of go2rtc's `VideoRTC` with `mode = 'webrtc,mse'`, `media = 'video'` and no ICE servers,
  whose `onconnect()` fetches a ticket, opens through the original and clears the URL at once, so that no
  reconnect – the player's own after a close (at most one per 15 s), after a failed WebRTC connection or after the
  tab was hidden – reuses a spent ticket. The page owns the player's life (`device.js`, decisions in `logic.js`:
  `cameraAction`, `cameraStalled`, `cameraRetryDelay`, `cameraIdleWord`, tested with fake time): one player
  element, created at the first start and kept, one socket at a time. When `GET /api/camera` says no camera, the
  ticket gets a 503, the bridge does not answer, or the printer feed reports the printer unreachable
  (`connection.reachable` false), no player runs and the page looks again every 15 s, then 22.5 s, then 30 s
  (±2 s of jitter; the wait grows with every look or start that ended without a frame), and at once when the feed
  sees the printer reachable again. A started player has 20 s for its first frame; once it plays, a stall
  watchdog (once a second, new frames counted through `getVideoPlaybackQuality()`) gives it 10 s without a new
  frame. A stall, a printer the feed reports gone or a failed ticket tears the player down: its socket and peer
  connection are closed, the video is emptied (`removeAttribute('src')` and `load()`, which frees the decoder and
  drops the last frame) and its own timers are cleared; the state says `camera off` (printer off or no camera),
  `camera unreachable` (printer there, no picture) or `offline` (bridge not answering) instead of `[live]`, and the
  look-again loop takes over. A hidden tab (the player lets go by itself) and a video the person paused are no
  stalls. The camera stays at the default 1080p. States: `live`, `connecting`, `camera off` (none set up), `camera
  unreachable` (1014), `too many viewers` (1013), `offline`, on an opaque dark chip at the top left of the frame in
  both themes, so that it reads over a bright picture: `[live]` in light red `#FF7B72` (7.3:1 on the chip), the
  brackets and the other states in the chip's light tones (owner, 2026-12-18, `device-camera-live-badge-red`; the
  app's camera follows the same rule). Texts in English and German (`navigator.language`,
  which WebView2 takes from the system; `?lang=en|de` overrides), in the design of the main repository's
  `docs/DESIGN.md` (variant A, the OrcaSlicer look): Orca's greys and teal, the page's ground Orca's window colour
  (`#FFFFFF` / `#2D2D31`) with outlined boxes only, so that it blends into the tab; Inter for text and labels (sentence
  case), JetBrains Mono for figures, codes and the bracket states. Theme: `pickTheme` in `logic.js` (tested) takes
  `?theme=light|dark` of the URL first (it may stand beside `lang`; the owner sets it in the printer's Device UI
  to match OrcaSlicer's theme, as the web view neither follows it nor, from a remote page, gets Orca's own
  `data-orca-theme`), then a `data-orca-theme` attribute on `<html>` should Orca ever set one (watched, so also
  when it comes later), otherwise `prefers-color-scheme`, which WebView2 takes from Windows. `device.js` writes the
  result to `data-theme` on `<html>` – an attribute, so the CSP needs no inline script or style – and
  `device.css` keys its tokens on it, with the media query as the fallback for a page whose script did not run.
  Fonts: OrcaSlicer runs on Windows, where Inter is not installed, so the bridge serves the Latin subsets of Inter
  (`@fontsource-variable/inter` 5.3.2, 48 kB) and JetBrains Mono (`@fontsource-variable/jetbrains-mono` 5.3.1,
  40 kB), both variable woff2 under the SIL OFL 1.1, from `public/device/vendor/` with their licence texts and
  `NOTICE` (not dependencies of the bridge; taken unchanged from the packages), through the same fixed list and
  `font-src 'self'`. German umlauts and ß are in the subset; no font CDN. A 401 (no key: opened in a plain
  browser) stops the page with one line saying that it belongs in OrcaSlicer's Device tab with the slicer key in
  the printer preset; a 403 says to add the page's origin to `APP_ORIGINS`. Confirmed live inside OrcaSlicer's Device
  tab on the server (2026-12-18; follow-up `device-camera-live-badge-red`).
  **After a deploy the page reloads itself once** (to-do `device-page-reload-after-update`; OrcaSlicer keeps it open for
  days): it carries its build in `<meta name="device-build">` (`src/routes/page-build.ts`, a hash over its files as for the
  panel). When the live feed comes back after it was gone, it waits 10 s, reads `/device` again and reloads if that names
  another build, at most once per build (`sessionStorage`; without it, never). It waits, for three minutes at most, while
  the camera starts or has played for less than 30 s. A bridge that does not say its build (one from before this, after a
  rollback) is asked again after 30 s, 1 min, 2 min … up to an hour. OrcaSlicer's key survives: its script adds it
  again at every load. The camera starts again by itself. A page from before this has no such code: OrcaSlicer has to be
  restarted once. The `GET /api/printer` every 5 s with the slicer key are the filament plug-in's (`poll_seconds`), by design.
- OrcaSlicer plug-in (AP-37, `orca-plugin/`, not part of the build or of `npm run check`): one Python file that
  OrcaSlicer 2.5.4 loads on the owner's desktop. Its printer agent `bruno-bridge`, chosen in the bridge's printer
  preset, turns `GET /api/printer` into printer-shaped status messages, so OrcaSlicer's own AMS sync sets the
  filament slots and colours; its script part then moves each slot to the preset the snapshot names
  (`slicer_preset` per tray and for the external spool, see the printer snapshot above; only a preset for the slot's
  material) or to the user's preset with the slot's
  `filament_id`. It reads with the preset's print host and API key (the slicer token, in `X-API-Key`), follows no
  redirect (the key goes to the print host only, so the bridge must answer `/api/printer` at that address itself)
  and stops with a notice on a `schema_version` other than 1, so a change that raises it needs a new plug-in too. Install
  guide, the fields it reads and the `slicer_preset` contract: `orca-plugin/README.md`; tests:
  `python -m unittest` in that folder.
- Profile sync (AP-60, `tools/profile-sync/`, not part of the build; tests in `npm run check`): a Node program on the
  owner's desktop, started at logon by a scheduled task, that watches OrcaSlicer's user folder and pushes every
  user preset (`{machine,process,filament}/**/*.json`, without the `.info` files and without the print host's
  `print_host*`/`printhost_*` keys and `post_process`) through a local git mirror over SSH to `/var/lib/bruno-slicer/profiles.git`,
  branch `main`, one way and never forced; the repository's hook checks it out to the `SLICER_PROFILES_DIR` the
  slicer reads. A failed push stays committed and is retried; a sync that would empty the server is refused. All user presets go, the bridge filters by
  compatibility. Own environment (`BRUNO_PROFILE_SYNC_*`), not the bridge's `src/config.ts`. Setup and removal:
  `tools/profile-sync/README.md`.
- Touch panel (AP-45, `touch-panel-layout` done 2026-12-18, B12): `GET /panel` serves the kiosk page for the 8-inch display
  next to the printer (Waveshare 8DP-CAPLCD, landscape `1280 × 800` at `kiosk_scale: 1.5` → `853 × 533` CSS px;
  the scale is Chromium's page zoom, the output of cage stays at 1 so that text is sharp).
  Same serving model as `/device`: outside `/api` and without a token, static files from `public/panel/` (`index.html`,
  `panel.js`, pure `logic.js` + `logic.d.ts` tested in `test/panel-logic.test.ts`, `panel.css`, `icon.svg`) served by
  `src/routes/panel.ts` from a fixed allowlist (`/panel`, `/panel/`, `/panel/assets/<name>`), reusing both vendored
  typefaces (`Inter` and `JetBrains Mono`, OFL 1.1) from `public/device/vendor/` (no font CDN, works offline). Strict
  CSP without `media-src` (no live camera on the panel by default), `img-src 'self'` for job thumbnails
  (`/api/jobs/{id}/thumbnail`), no inline scripts or styles (only `--p`, `--c` and `--hold` set through the CSSOM),
  and touch only: `cage` has no on-screen keyboard, so the one text input will be the spool form with a keyboard
  inside the page (decided 2026-12-18, to-do `panel-spool-dialogs`, not built yet); today the page has no
  `<input>`/`<textarea>`/`<select>`. Styled in the dark OrcaSlicer look of
  `../docs/DESIGN.md` variant A (matching `bruno-workshop` v1.5+/v1.6: `#242428` / `#2D2D31` greys, `#00675B` /
  `#4DB6AC` teal accent, `4/6/8/12 px` radii, Inter for UI and JetBrains Mono for figures, codes and `[state]` tags);
  bilingual English and German (`?lang=de|en`, browser fallback; every API request sends `Accept-Language`).
  **The filament ran out** (owner's variant B, 2026-12-22; `runoutView`, `runoutSlotHint` in `logic.js`, fed by
  `GET /api/runout` and the live `runout` message; "The run-out of a running print"): the print card says
  `[filament leer]` and since when, which slot is empty and what was in it, and asks "War PLA Schwarz (F004) leer?"
  ("Bei Nein bleiben 44 g im Inventar.") with two buttons – always about the spool that ran out, by its name and its
  inventory code (from the spool copy), never about the one that feeds since; below it the next step, a spool of the same filament in another slot, or "Welche Spule steckt in A2?" when
  one was pushed in unscanned. **Fortsetzen** is off while the bridge would refuse it and the filled button once a
  spool is in. The slot's row says what it takes, or "weiter aus A4" after a switch by the printer.
  Because the printer's own screen stands right beside the display, the layout focuses on what only the bridge knows:
  the left column is dedicated to **AMS management** (full-width slot cards with spool rings, preset/material/RFID
  metadata, remaining fill bars, multi-AMS/AMS-HT tabs, tap-for-details sheet, and external spool); the right column
  is dedicated to the **print queue and plate clearance** (compact active-print bar with pause/resume, warning
  banner + "Ignore issue" action on ignorable build-plate warnings `0500-8051` / `0500-8062` via
  `POST /api/printer/ignore`, and 1.5 s hold-to-cancel when printing, prominent plate clearance gate that names
  the job the confirmation starts – the first released one – or says that none is released yet, shows a warm bed
  (≥ 45 °C) as an alert line (its place kept while the gate shows, invisible on a cool bed, so the buttons and the
  queue never move when the bed crosses 45 °C), and confirms on a **hold of 1 s** (to-do `panel-plate-hold-confirm`,
  owner 2026-12-18: the panel stands at the printer, so there is no confirmation sheet; the app keeps its sheet, as
  it may confirm from afar; 2 s at first, 1 s since the owner's wish of the same day, while the plug's switches hold
  for 2 s, `PLUG_HOLD_MS`, and switching off while the printer prints for 10 s as the emergency stop,
  `EMERGENCY_OFF_HOLD_MS`, owner 2026-12-19): **Plate is clear** and, after a print of the queue, **Print failed**, each with the hint
  `hold for 1 s` (`holdHintText`); a teal fill grows over the button (`--hold` through the CSSOM, on animation
  frames only while held), runs back when the finger lets go early or leaves the button, and the one
  `POST /api/plate/confirm` goes out when the hold completes (`holdProgress`, `PLATE_HOLD_MS`). **Plate is clear**
  records the outcome `good` after a completed print and none after a failed or cancelled one, **Print failed**
  records `bad` (`plateConfirmOutcome`). A press on the dimmed display holds (and wakes it: the display dims 30 s
  after the last touch, so the hold after taking the part off usually starts there); a touch on the standby image or
  the black screen only wakes it and starts no hold, also while the finger stays down as the page appears, and a hold
  stops when the gate closes – the printer out of sight, a job active – or a confirmation is under way
  (`plateHoldBlock`); live updates change the buttons' texts in place, so a hold survives them. Then the
  scrollable list of all queued jobs with thumbnails,
  released/on-hold badges, filament→slot chips, blockers, per-job pre-flight re-check and tap-for-details).
  **The panel runs the queue** (to-do `panel-queue-control`, owner 2026-12-18; the panel token may release, hold,
  move, queue again and delete, and change a job on hold – slots chosen by hand, print options:
  `PATCH /api/jobs/{id}`, on the panel's screen only to take another spool, below –, never upload or link a print request): a queued job on hold whose pre-flight passed without warnings carries
  one main button on its card – **Start** when the release would start it right away (no active job, printer in
  sight and idle or ended, plate `clear`, no released job ahead: `startOutlook` over `GET /api/queue`'s decision
  and plate and the live snapshot; never while the printer reports no USB stick), otherwise **Release**, with the
  line why it waits (`startWaits`: plate occupied or unknown, printer busy or offline, no USB stick, a job active,
  another job first); with warnings the button opens
  the details, where the release sits under them (`cardAction`). Both are `POST /api/jobs/{id}/release`: the bridge
  runs the release pre-flight again, a release never confirms the plate, and the queue runner starts the job only
  once the plate is `clear`. The job details (a column of actions beside the facts) offer Start/Release or **Hold**
  for a released job, **Move up**/**Move down** (`POST …/move`, disabled at the ends: `moveOptions`), the re-check,
  and **Delete** behind a confirm step (filled danger button on the left, away from Delete in the rail; Cancel takes
  Delete's place). Every release sends `acknowledge_runout: false`: a job expected to empty a spool comes back as a
  409 with the forecast (`runoutRefusal`), and the details show the **run-out prompt** in the same confirm style –
  per spool the slot, the material, what is left and what the queue needs (`runoutLines`, a Bambu estimate marked;
  a spool that only has the reserve of 20 g or less to spare says "tight", and the title too when every spool is: `runoutTitle`),
  that the spool can be swapped during the print, **Release anyway** (or **Start anyway**) on the left, away from
  Release, and **Cancel**; the confirm sends the same release with `acknowledge_runout: true` (`jobRetry`). **The
  plate check after a release** (to-do `release-plate-clearance-prompt`, owner 2026-12-20): once a release (after its
  run-out prompt, if the bridge asked one) leaves the job released while the plate is what its start waits for – it
  is the job the confirmation starts and only the plate (`occupied` or `unknown`) stands between it and its start,
  `waitsForPlate` over the job as the release answered it, `plateCheckOpens` –, its details turn into the plate check
  at once (no closing and opening): the plate's state, the gate's guide and warm bed, the teal line "“x” is released
  and starts once the plate is clear.", **Later** and the gate's holds, 1 s each, with the same `POST
  /api/plate/confirm` and outcomes: **Plate is clear** and, after a print of the queue, **Print failed**
  (`plateCheckHolds`, `plateConfirmOutcome`). A hold is tied to the check it began on: it stops when the check closes,
  shows another job, or its job is no longer the one a confirmation starts (`plateCheckHoldBlock`, on top of the gate's
  `plateHoldBlock`). The details close once the bridge confirmed; a refusal keeps them open, its message in the
  banner. Not while another sheet is open; it closes by itself once the plate is no longer what the job waits for
  (`plateCheckDone`, not before the queue after the release was read). When the answer met a stale wait in the queue from before the release (`printer_busy` right after a print ended), the check is judged once more on the queue read after it (`plateCheckOpensAfterRefresh`: only when it did not open, no details were opened meanwhile, no other sheet). It only asks: the plate becomes `clear` by a
  hold alone. A job released with **Later**, or from the app, stays marked
  while it waits: its card turns teal with the line "Waits for the plate: hold “Plate is clear” above", and the gate's
  green border turns teal (a plate in doubt or after a failed print keeps its amber or red). A refused
  release (`releaseRefusal`) shows the blockers (the job keeps the fresh result; the note
  goes once a re-check gives another result: `preflightKey`) or, for a changed filament mapping, the bridge's
  message above the new mapping with the button still there for a second release; any other failure the bridge's
  message with **Try again**, also when the bridge has not answered within 15 s (`JOB_ACTION_TIMEOUT_MS`); a job
  that started or is gone meanwhile closes its details with the message in the banner. Close, the backdrop and
  Escape stay usable while an action runs and give it up (the request is aborted); an answer changes only the
  details of its own job (`jobAnswerTarget`), with another job's details open it goes to the banner. **Taps after a
  layout change are swallowed** for 0.4 s (`TAP_ABSORB_MS`, the wake shield's mechanism: it stays over the page,
  transparent): whenever the visible top of the queue column, the open sheets, the job details' view, the link
  sheet's view (its step and the parts it shows) or the Queue/History view change (`layoutKey`, looked at after every
  render), so the second tap of a double tap never reaches what moved under the finger – a card's Start behind a
  closed sheet, the delete confirm, the full-width Cancel of the write that "Write again" turns into, a card that moved
  up when a completed plate hold closed the gate (there the lift of the holding finger swallows taps as well). A
  pointer the shield took, or one that was down while the layout changed, stays swallowed until it has clicked, also
  after the window: Chromium hit-tests a touch's click at the lift, where the shield may be gone (`createTapGuard`,
  by pointer id in the capture phase; `pointerup` passes, as only the ends of holds listen to it). **Touches without
  pointer events** (found 2027-01-02): once Chromium misses the lift of a finger and the page is scrolled, it withholds
  the pointer events of every later touch until the page is loaded again, while `touchstart` and `click` still come –
  taps work, no hold does. The page then sends the pointer events itself (`createTouchStandIns`, `followStandIn`), so
  the holds, the shield and the tap guard work on. The queue is read
  again when an input of the bridge's automatic re-check changes – plate type, nozzle, AMS trays (`recheckKey`; once
  more 1.5 s later, after the re-check), or a spool assigned to another slot (`spoolPlacesKey`, 1.5 s later) –, so a card shows the result and mapping its Start releases. Why the
  bridge put a job back on hold (`hold_reason`) is a line on the card and a sentence in the details
  (`holdReasonText`; a reason added later reads generically). **Chosen spools in the details**
  (to-do `slicing-spool-slot-at-release`): the checks name the spool with its slot (“PLA Black (F004) → A3”), a grey “i”
  line says that it moved, and under a missing one stands a button per loaded spool of the same filament and colour
  (`spoolTakes`, `PATCH /api/jobs/{id}`); the job stays on hold. While a job waits for a chosen spool only
  (`waitsForSpoolOnly`), the chips show each filament's own slot and what passed stays above the blocker; with any other
  blocker the details list the blockers alone. A segmented control **Queue | History** in the
  card's head switches to the ended jobs (`selectHistoryJobs`: `COMPLETED`, `FAILED`, `CANCELLED` from the same
  overview, the latest 20 first, each with thumbnail, name, `[state]`, end time and the failure reason; a
  `FAILED` job with the printer's `print_error` shows its code beside the state word, `[fehlgeschlagen] 0300-8014`,
  and the printer's text as the red line instead of the reason, the details a red box with the code, the text and
  the HMS entries active then, the code alone without a text; `printErrorView`); their
  details offer **Queue again** (`POST …/requeue`: a new job on hold with a fresh pre-flight; the panel then shows
  the queue with the new job marked and in view) and Delete. A job whose file is no longer stored (`has_file`
  `false`, `canRequeue`) keeps the button greyed out, and the hint in the same place says to upload the file again
  (nothing moves when the value arrives); a 409 that comes anyway shows the bridge's text. A release (the card's
  Start and Release, the details' release and its "Try again") sends the job's `preflight_fingerprint` as the body
  (`releaseBody`), taken from the job object the card or the details were drawn from, so the bridge releases only
  what was shown; a bridge without the field gets no body. A 409 that carries `job` (the fresh pre-flight maps or
  warns otherwise) puts that job into the view at once (`withJob`), keeps or opens its details with the bridge's
  message and the release offered again (`releaseRefusal` reads it); a 409 with `preflight.<code>` details stays the
  blocked case. The notice counts in the layout key, so a second tap right after the refusal does not release what
  nobody has looked at. Where the stored result names what a mapped slot held (`target_color_hex`,
  `target_material`), the mapping chip draws file colour → slot colour (`jobFilamentChips`). The active print's
  state word is the printer's phase (`stage.phase`, `phaseView`; owner's variant C of 2026-12-19): `[bereitet vor]`,
  `[druckt]`, `[wechselt filament]`, `[fast fertig]` (the air purification after the last layer), `[pausiert]`; an
  unknown or missing phase falls back on the state. A line above the bar names the phase with the stage in the
  page's language (`Fast fertig · Kammerluft reinigen`, `Vorbereitung · Düse aufheizen`; the plain `printing` stage
  adds nothing) and the progress at its right, `Schichten fertig` while finishing. While it prepares or finishes the
  figures mean nothing – the printer still says 64 % while it purifies the chamber air – so the facts drop the
  percentage and the time left, and the bar stands full and still with a hatching (activity, not progress); the
  facts beside the state word give way so the row stays one line. Nor are there figures while the job is still sent
  or started (`[lädt hoch]`, `[startet]`) and the printer runs no print yet: its job is then the print before (it
  stays while the state is `finished` or `failed`), so its 100 % and `noch 0 min` stay out and the bar is empty
  (`phaseView` with the queue's active job). A drying AMS unit (`drying.active`, `dryingView`)
  gives its card the mark border of a running card and `[trocknet]` beside the title; the head says the run –
  `18 % rF · PETG 65 °C · noch 11 h 25 min` – instead of the unit's temperature; the reason codes and the humidity
  level are never shown. Another firmware than the bridge was tested with (`firmware.check.status` `older` or `newer`) is a quiet
  muted word beside the printer's name in the top bar (`firmwareWord`); fans and the air duct are not shown. Live updates rebuild the lists in place (each view
  keeps its scroll position) and never close an open sheet; the details close only when their job has started or
  is gone. The
  top bar names the printer without its state – the queue column shows it (owner, 2026-12-19) – and keeps beside
  the name only an open door or a missing USB stick, another firmware and the feed's word (`[sim]`, `[polling]`).
  While somebody watches the camera a badge stands left of the buttons (`#btn-viewers`, an eye and the number, in the
  plug button's form and height; gone when nobody does, and the other buttons never move for it): a touch unfolds the
  names under it with "seit 14:03" (`viewersView` in `logic.js`; a long name is cut with an ellipsis, a long list
  scrolls, a viewer without a name is "Admin"). A touch anywhere else only folds it up, never acting on what lies there,
  and it folds up by itself when nobody watches any more. It is no part of the tap guard's layout, so somebody who starts
  or stops watching never swallows a tap or breaks a hold.
  At its right it keeps the build plate type picker always visible (`PUT /api/plate/type` plus idle camera scan via
  `POST /api/plate/detect` when `plate.state === 'clear'`, never confirming the plate clear), then the chamber
  light toggle (`POST /api/printer/light`), then, at the very right, the plug button (below). Live state over `/api/printer/live` (ticket + 60 s silence watchdog + 5 s REST
  fallback) plus `GET /api/queue` on start, on state/plate/job transitions, after every panel action and every 10 s.
  **Auto-dim, standby lockscreen and screen-off:** `bruno-kiosk-idle.service`
  (`deploy/ansible/roles/kiosk/files/display-idle.mjs`, pure logic tested in `test/kiosk-idle.test.ts`) watches
  the touchscreen's `/dev/input/event*` devices (matched by name, never `by-id`) and printer reachability over the
  kiosk proxy's live WebSocket. It dims via `ddcutil` (`i2c` udev rule, unprivileged) to ~30 % (`24` of `80`) after
  30 s idle; after another 60 s, while the printer is reachable it enters `standby` (~10 % brightness `10`, showing
  the lockscreen image served by `proxy.mjs` at `/kiosk/standby` from `/etc/bruno-kiosk/standby.jpg`, installed
  from the role's `files/standby.jpg`),
  and while the printer is off/unreachable it turns the screen off (`wlr-randr` by default: brightness 0, disables
  the Wayland HDMI output so the Waveshare scaler does not wake back up on active HDMI sync, and sends VCP
  `0xD6 = 4`). After `kiosk_idle_standby_max_seconds` (3600 s, `0` = no limit; env
  `KIOSK_IDLE_STANDBY_MAX_SECONDS`) in `standby` it turns the screen off the same way even while the printer is
  reachable (backlight, image retention); only a touch or a wake event wakes it from there, printer reachability
  changes keep it off. **While somebody watches the camera who is no admin** (`setGuestWatching`, from the live
  `camera_viewers` list) the display dims as usual and stays `dimmed`: no standby image, never off, also past the standby
  limit and with the printer unreachable; a display in `standby` or `off` comes up to `dimmed`. After the last of them
  left, the usual timers run on from `dimmed`. A live feed that is gone (a bridge restart) keeps the rule for 60 s. Only
  admins watching changes nothing. It keeps the output scale: every 15 s and on every wake it reads `wlr-randr` and re-applies
  `kiosk_output_scale` to an enabled output that lost it (cage recreates the output after an HDMI hotplug); a disabled
  output is never touched. It keeps an `off` display off (to-do `kiosk-backlight-not-dark`, found 2026-12-19): a
  restart of `bruno-kiosk` (a deploy) or an HDMI hotplug brings cage's output back enabled and lights the display
  while the daemon still counts it as off; so while settled `off` (`offRecheckDue`: desired and applied `off`,
  nothing in flight) it reads `wlr-randr` every 15 s as well and, when the output is enabled again
  (`findReenabledOutput`), runs the off sequence once more through the controller's single flight
  (`reassertOff`: a touch or a wake during it is applied right after). It logs that once per occurrence and at most
  every 10 minutes while it keeps coming back (`createOccurrenceLog`), with the reason from cage's Wayland socket
  (`comebackReason`: a new socket is a cage restart). The Waveshare darkens on the lost HDMI signal and ignores VCP
  `0xD6 = 4` (it reads back `On`); the off sequence's DDC failures are logged once at warn. Power-state updates are pushed to `/panel` via SSE (`/kiosk/events`) from tmpfs so Chromium hides
  the panel DOM, stops CSS animations and pauses queue polling while sleeping; any touch wakes straight back to
  active brightness (a finger still down as the page appears clicks nothing). When that stream breaks, the panel
  runs its own idle timer until the stream is back (`streamLossView`): after `active` or `dimmed` it treats the
  display as awake; after `off` or `standby` the display may still be dark (only the helper switches it on), so
  the page stays behind the standby shield and the first touch only reveals it, never acting on what lies under the
  finger. A touch on the standby image counts as awake at once, so a helper that stopped in `standby` or `off`
  never keeps the plate gate from confirming. The tap guard forgets, at each press, the lifted pointers whose click
  can no longer come.
  **A tag held to the NFC reader is activity like a touch** (owner finding of 2026-12-19: a tap did not reset the dim
  timer): `tag_placed` with `already_on_reader` `false` and `back_on_reader` `false`, or the reader empty for 1.5 s
  before it (`personTap` in the panel, the same rule in the helper's detector; the reader hangs at an angle, so a tag
  is tapped, taken away and tapped again). The helper wakes the display at every such tap and restarts its timers
  (`PERSON_EVENT_KINDS`: no 10-minute window, the standby limit stays), so a sleeping display shows the link sheet or
  the load banner without a touch first; without the helper the page drops its own shield (not after the helper's
  stream broke while the display may be dark). **No dimming while the link sheet is open or the load banner shows an
  open window** (`displayHeld`, at most 5 minutes after the last touch or tag): the page posts `POST /kiosk/hold`
  `{ "seconds": 30 }` to the kiosk proxy every 10 s, the proxy passes it on to the helper over `GET /kiosk/holds`
  (SSE, nothing kept), and the helper keeps the display active that long and wakes it if it was not (`hold`);
  without the helper the page restarts its own timer. An ended window's banner holds nothing.
  **Reload after a deploy** (to-do `panel-reload-after-deploy`): the bridge names the build of the panel it serves –
  the first 16 hex digits of a SHA-256 over `index.html` and every file of the route's allowlist, read once per process
  (`panelBuild` in `src/routes/panel.ts`), so it changes exactly when a release changes what the page loads, not at a
  restart and not with a release that leaves the panel alone; nothing of the environment goes into it. The route
  writes it into the page's `<meta name="panel-build">`, and `GET /api/health` names it as `panel_build` (additive,
  readable with the panel token). The page asks at every (re)connect of its live feed and every 30 s while it polls,
  and again every 30 s after a check that failed. A different build is noted and the page works on; it reloads once
  when nobody can be about to touch the display (`reloadDecision`): at the kiosk only while the helper reports
  `standby` or `off`, or behind the standby shield after its stream was lost – never while `active` or `dimmed`,
  because the fresh page's view and scroll have reset and its shield lasts only about half a second, so a finger
  reaching then would act on another view (owner's decision, 2026-12-18); in a browser without the helper when no
  sheet is open and the last touch (its start or its end) was 30 s ago. Always: the bridge answered and its snapshot
  is back, no action, confirmation or hold is under way, no finger is on the display, no text is being entered;
  looked at again every 5 s. It reloads only into a page that carries the new build (it reads `/panel` first) and
  records the attempt in `sessionStorage`; a reload that still brings the old page (a cache or proxy) is not tried
  again for that build, and without `sessionStorage` it is not tried at all – the console says which, once. The
  reloaded page starts hidden and takes the state it was reloaded in (`standby`, `off` or the shield) before its
  first frame, until the helper names the state again; without its script it shows after 3 s. **Spools in the slots** (AP-33 step 1, see "AMS slots and spool assignment"): every slot row
  and the external row show the assigned spool of the copy (name, maker · material · `manual` or `Bambu RFID`, the
  grams left with a fill bar from `quantity_g` / `nominal_weight_g`; without an assignment what the AMS reports) and
  `[state]` hints for an unknown Bambu spool (`[new spool]`), an unverified slot (`unverified`, when the bridge sends
  it) and a loaded slot without an assignment. The list comes from `GET /api/slots` at the start, on a fallback to
  polling and every 10 s while polling, otherwise from the live `slots` messages (`parseLiveMessage`); a `released`
  event the panel did not ask for leaves a line in the open slot's details (`releaseReasonText`, unknown reasons
  read as released). The slot details add the assignment (source and time), the grams, the K profile last selected
  (its name when this panel assigned it, otherwise `printer default` or the profile index; the list has no names)
  and what the AMS reports, and offer **Assign spool**, **Link spool** for an unknown Bambu spool and **Remove
  assignment** behind a confirm step (filled danger button; `DELETE`). For an AMS slot (not the external holder) a
  row of two secondary buttons above adds **Check feed** (`POST …/check`, `[checking]` with a hint, then the
  outcome) and **Re-read tag** (`POST …/reread`, `[reading]` with the elapsed seconds counting up beside "usually
  20 to 40 s", then the outcome: a Bambu spool with its material and fill level, or a third-party spool that keeps
  its settings – `rereadOutcome`); they mirror `requireFeederSlot` in `slotFeederActions` (disabled while printing,
  for an empty, loaded or still-read slot, without the printer, and the re-read while any filament is loaded –
  `printActive`, `extruderLoaded` of the snapshot), and the details show one reason line (`slotReasonText`: the
  main action's first, then the re-read's, then the feed check's). The alert of an unverified slot suggests
  **Re-read tag**. The AMS card's head has a refresh button (icon only, as the chamber light; owner's variant A of
  2026-12-19, to-do `spool-copy-stale-weight`): a tap calls `POST /api/app-access/refresh` (the bridge reads the
  spool copy from the app, and a copy that changed sends the `slots` list again on the live feed), takes the
  answer as the app-access state and then reads `GET /api/slots` itself, for a feed that is not live. Meanwhile the
  button is dimmed and the head says `[lädt]` / `[loading]` with the cursor, at least 0.6 s (`amsHeadWord`); a
  failure is the passing notice with the bridge's text, and the AMS view stays as it was. It is disabled without
  the panel token and while `GET /api/app-access` says the access is off (`amsRefreshEnabled`). A slot list that is
  not the printer's now (`fresh` `false` in `GET /api/slots` and the live
  `slots` message, `slotFreshness`; a bridge without the field counts as fresh) keeps its rows, dimmed, with
  `[stand 19:42]` (`stale_since`) or, for `awaiting_slots`, `[wartet auf das ams]` in the card's head
  (`slotsStaleWord`; `amsHeadWord`), and Assign, Check feed and Re-read are disabled with the reason – waiting for the AMS's state
  from the printer, never "printer unreachable" (linking and removing an assignment stay). A 503 with
  `details[0].path` `slots.awaiting_slots` (`isAwaitingSlots`) is a passing note in the details, not an error, and the
  list is read again. The slot details' coming and going parts (alerts, note, reason, actions) count in the layout
  key, so a reason line that appears under a finger is covered by the tap guard. The actions mirror the bridge's rules in
  `slotActions` (disabled with a reason: printer unreachable, app access off per `GET /api/app-access`, refreshed
  every 60 s and when the details open, slot assignment unavailable, slot feeding, empty, still being read, not
  reported; a known Bambu spool offers nothing, releasing is always allowed); the bridge still decides and its
  localised message is shown in the details with **Try again**. The **picker** has no text input: up to 200 spools
  (`GET /api/spools?limit=200`), filter chips per material and a touch-scrolled list of 60 px rows (colour ring,
  name, maker · material · colour, grams and fill bar, `[in A2]` for a spool that would move, `[in this slot]`), the
  slot's reported material first, then its family, then by name (`spoolCandidates`, `materialChips`); a spool
  without material, filament ID or colour is listed last, disabled, naming what to set in the app. A Bambu slot
  offers only the spool with its `tray_uuid`; linking (`POST /api/spools/{id}/link` with `bambu_tray_uuid`) offers
  only spools without a Bambu spool ID, and the bridge then assigns it by itself. The write shows `[writing]` until
  the answer, then the outcome with the K profile (`kProfileOutcome`: name, `printer default` with the reason, or a
  warning that it could not be selected). The list is rebuilt only on opening, loading and a chip, so a live update
  keeps its scroll position. Tried with `MOCK_HARDWARE=true` through the kiosk proxy in headless Chrome at 853 × 533.
  **The link sheet for an unknown tag** (to-do `panel-spool-dialogs`, the owner's variant A of 2026-12-19): spools
  are created only in the app's inventory, so the panel creates nothing and has no text input; it links a tag a
  person held to the reader that no spool has to a spool of the app without one. The load window's `no_window` event with
  `unknown_tag` (live `spool_load` message, `unknownTagUid`) opens a centred sheet: `[unknown tag]` with the chip,
  the UID and what the tag holds (`tagFacts`, from the live `nfc` messages or `GET /api/nfc`), the picker's chips
  and rows over the spools without a tag UID, no original Bambu spool (maker "Bambu Lab" in any spelling, or a
  Bambu spool ID: it has its own RFID tags) and with more than 0 g left, newest first (`tagLinkCandidates`,
  `isBambuSpool`). It lists the copy at once and again after `POST /api/app-access/refresh`, so a spool just
  created in the app shows; empty: "No spool without a tag", the hint to create it in the app inventory and hold
  the tag to the reader again, and "Reload the list". **Link** sends `POST /api/spools/{id}/link` with `nfc_uid`
  (never `replace`: the panel never removes or replaces a link; a refusal is shown with **← List**), then always
  writes the spool's OpenSpool record onto the tag (`openSpoolRecord`: material, colour, maker as printable ASCII,
  the nozzle range or the family default of `src/services/slots/setting.ts`; `POST /api/nfc/write` with
  `expected_uid`, 60 s, read back, never locked) – also over data of an earlier spool. The reader at the printer
  hangs at an angle, so no tag rests on it: the sheet asks "Hold the tag to the reader briefly" (with the UID, the
  60 s and **Cancel**, which cancels the write with `DELETE /api/nfc/write` and closes the sheet; the link stands),
  then "Keep holding the tag …" while the NFC state says `writing`. The bridge opens no load window for that tap
  (`no_window`, `tag_write`). Only once the write is through – written and read back – does the sheet close and
  open the load window (`POST /api/spool-load` with `uid`: the tag has left the reader); the **load banner** shows
  it as for any scanned spool (below). A failed or timed-out write stays in the sheet and leaves the link
  standing (the bridge finds the spool by its UID alone): the sheet names the bridge's reason and offers **Write
  again** (asks for the tag once more) and **Done** (goes on without the record: the load window and its banner);
  a tag the bridge cannot write (`writable: false`: locked, read-only, not formatted) is only linked – the list
  says so before the pick – and goes straight to the load window. A spool that has the tag already after the
  refresh (linked in the app meanwhile) closes the sheet and goes to the load window too. A window that opens for
  another tag closes the list; another action under way (a slot write, the plate, the plug, a job action) keeps
  its sheet.
- **Load banner** (to-do `panel-spool-dialogs`, the owner's variant A of 2026-12-19): one banner for every spool
  that is loaded – a known tag held to the reader, or a tag just linked and written in the link sheet – at the
  bottom of the page, in the shell's flow: the workspace shrinks and the AMS rows give up their spare height
  (`has-load-banner`), so every slot and every print control stays visible and nothing is covered. It follows its
  own window by ID and opening time (`loadWindowKey`: the bridge counts the IDs from its start, so window 1 after a
  restart is not the one closed before; `loadBannerWindow`: an open window always, an ended one only while it is the
  one shown, never one closed by hand); a new window replaces it. A state that shows a window open again after its
  end came is an answer that was under way (the slot choice's, a read) and is left aside (`staleLoadState`), so the
  banner never steps back from "assigned" to "writing". While the panel polls (no live feed) it reads
  `GET /api/spool-load` with every snapshot, so a scan still shows its banner; a tag no spool has opens the link sheet
  only through the live feed's event. Contents (`loadBannerView`): the LED with the status and the UID;
  the spool (name, material · colour · maker, the grams with the fill bar; "Bambu spool" for a `learn` window
  without one); while `waiting` "Push the spool into a slot." with a draining bar and "N s left" (the window's
  own `expires_in_seconds`, read every second with `GET /api/spool-load` while the window is open, since the
  feed sends the state only at events; seconds that stand still for 2.5 s – a filament change – say "on hold",
  `loadCountdownHeld`), with `candidates` the hint to choose, **Choose slot** (a compact row of the slots,
  `loadSlotChoices`: the candidates, or every slot with the external holder last, an empty or feeding AMS slot
  disabled; `PUT /api/spool-load/slot`) and **Cancel** (`DELETE /api/spool-load`); `reading` and `writing` as one
  line each ("A4 · The AMS reads the spool.", "… Writing the slot and the K profile.", for a Bambu spool
  "Assigning the Bambu spool"); `assigned` with the slot and the K profile (`kProfileOutcome`) or "Bambu spool",
  "Closes in 4 s." and **Close** (`LOAD_BANNER_CLOSE_MS`; a learned tag's `teach` note keeps it open, and while
  its tag is still being stored, `teach` `pending`, it waits for that outcome without the hint);
  `unknown_spool`, `expired` ("No spool pushed in. Hold the tag to the reader again to load it."), `cancelled`
  (the bridge's `cancel_message` for `other_tag`, "Another tag was scanned." for `replaced`) and `failed` (the
  bridge's localised `failure.message`), each with **Close**. Neither a write failure nor "Write again" ever
  shows in the banner: those stay in the link sheet. Nothing in it expects the tag to stay at the reader. The smart plug (AP-44) has its own
  routes and live message (below, "Smart plug"); the top bar's last button, at the very right, is the plug's (the owner's
  variant A of 2026-12-19): a grey button with a plug icon, the power it draws and a chevron (`plugReading`;
  `switching off` while a switch-off runs; `plug offline` muted, with a hairline, without the chevron and no tap;
  its `aria-label` names the plug, "Printer plug: 150 W", for the icon), and a tap opens the plug sheet. The sheet offers
  "Switch the printer off" whenever the plug is on – a hold of 2 s, of 10 s while the printer prints (`switch.off_hold`
  `emergency`, sent with `"emergency": true`) – and lists `switch.off_warnings` under it as hints, never as a lock
  (owner, 2026-12-19). The plate types keep their English original names in both languages (`PLATE_NAMES`, and
  `plateTypeLabel` in the pre-flight messages), as the printer and the slicer name them; the German texts write
  decimals with a comma. With a plug set up, a job that has not ended shows the toggle row "Power off
  after the print" (`powerOffAfterView`, owner 2026-12-19): in the job details under Release (sent with the release
  as `power_off_after`) and in the running job's view; a tap sets it on the job at once
  (`PUT /api/jobs/{id}/power-off-after`), also while the job prints, and the tap guard counts the row and its state.
- Kiosk display wakes on events (AP-45, to-do `kiosk-wake-on-events`): besides a touch, `bruno-kiosk-idle.service`
  wakes the display to active from every state when a print turns `finished`, `failed` or `paused` (live
  snapshots), the filament runs out and the printer waits (`runout` message, once per `id`, with 10 minutes of its own
  beside the pause; not one from before the connection, by `ran_out_at`), a tag is placed on the NFC reader (`nfc` message `tag_placed`), somebody starts watching the camera (admin
  or not; an `id` in `camera_viewers` that is new, or back with a `since` more than 30 s later) or a new job arrives (the
  highest id in `GET /api/queue`, asked through the kiosk proxy every 15 s while the printer is reachable) – transitions only, so a
  state that stays, the first snapshot after a start and a reconnect that brings back the same state wake nothing;
  rules, switches and defaults in `deploy/ansible/README.md` (role `kiosk`), the pure logic in `display-idle-lib.mjs`.
  A display that wakes by itself must never turn a resting hand or a blind touch into an action: the helper tells
  `/panel` (state file, `/kiosk/events`) of a step down at once and of a wake out of `standby` or `off` only once it
  has switched the display on, so the page stays black or behind its standby shield while the display may still be
  dark (out of `off` 1.5 s longer, for the HDMI sync), and a touch there only wakes it; a finger already down when
  the page appears is swallowed (`createTapGuard`), and the page swallows taps for 1.5 s after it came out of
  standby or off without a touch on its own shield (0.32 s after such a touch). One event wake per kind in 10
  minutes (a tag and a new viewer are exempt: `PERSON_EVENT_KINDS`), only a tag a person placed (not `already_on_reader` or `back_on_reader`), and an event never clears the
  standby limit. No quiet hours at night (an open question for the owner).
- `.gcode.3mf` parser (AP-20, B7, plate types of B16): `src/services/threemf/` (`parser.ts` for ZIP I/O, pure
  `metadata.ts` for XML/JSON parsing, no Hono), with schemas in `src/shared/threemf.ts` and the canonical plate
  types in `src/shared/plate.ts` (`cool_plate`, `eng_plate`, `hot_plate`, `textured_plate`, `textured_cool_plate`,
  `supertack_plate` – also the enum of `Plate.type` in the printer snapshot and OpenAPI). `yauzl` 3.x (MIT, B7)
  reads only the ZIP central directory and the small metadata entries (`Metadata/slice_info.config`, optional
  `Metadata/model_settings.config`, `Metadata/project_settings.config`, `Metadata/plate_N.json` and
  `Metadata/plate_N.gcode.md5`); large entries (`Metadata/plate_N.gcode`, `3D/3dmodel.model`) are never read or
  decompressed into memory. XML is parsed with `fast-xml-parser` (MIT) after well-formedness validation and a
  refusal of `<!DOCTYPE` / `<!ENTITY` declarations; caps guard against archive abuse (`MAX_ARCHIVE_ENTRIES` 2000,
  `MAX_METADATA_BYTES` 4 MiB, `MAX_MD5_BYTES` 1 KiB, `MAX_THUMBNAIL_BYTES` 4 MiB). Only plates with both a
  non-empty `Metadata/plate_N.gcode` and a matching `<plate>` in `slice_info.config` are returned – an OrcaSlicer
  upload of one plate from a multi-plate project carries thumbnails of all plates (spike A), so thumbnails never
  count as sliced plates. Precedence per plate: `plate_type` from `plate_N.json` → `model_settings.config` →
  `project_settings.config` (normalised from OrcaSlicer's display names to canonical `PlateType`, `auto`/`unknown`
  as `null`, unknown non-empty names kept trimmed so pre-flight never drops a future plate type); `nozzle_diameter`
  from `slice_info.config` → `plate_N.json` → `project_settings.config`; objects from `slice_info.config`
  (`identify_id` for `skip_objects`) enriched with `bbox` from `plate_N.json`. `extractThreeMfThumbnail` streams
  only the single thumbnail PNG (`thumbnail_file` from `model_settings.config` → `Metadata/plate_N.png` →
  `Metadata/plate_N_small.png`), checks the PNG signature and returns `null` when absent (CLI without Xvfb).
  Non-ZIP, unsliced, missing-metadata, corrupt or oversized files throw `AppError` (`validation_error`, 400) with
  texts in both catalogs (`en`, `de`).
- FTPS upload to the USB stick (AP-21): `src/adapters/printer/ftps.ts` (`basic-ftp` 6.2, MIT) behind the
  `PrinterFileUploader` interface, called by the queue runner (`src/services/queue/runner.ts`), with an in-memory
  mock (`src/adapters/printer/ftps-mock.ts`) for tests and for `MOCK_HARDWARE=true` (faults
  `no_stick`, `stick_full`, `connection_lost`, `size_mismatch`). Connects over implicit TLS on port 990
  (`secure: 'implicit'`), user `bblp`, password = access code, self-signed certificate (`rejectUnauthorized:
  false`), without SNI (no `servername` in `secureOptions`). Spike B saw TLS 1.2 on the control and TLS 1.3 on
  the data channel, working without session reuse; `basic-ftp` offers the control session on the data channel
  anyway. Writes only plain names in the stick root (`validateRemoteRootName` refuses paths, `..`, leading or
  trailing spaces and trailing dots, which FAT32 would strip; `remoteFileNameForJob` builds
  `bonzai-<job id>-<stem>.gcode.3mf`), since anything outside the root gets `553`.
  - **The file being printed is safe.** `upload`, `remove` and `cleanupOldFiles` take
    `printer: { state, activeFile }`: the state of the latest snapshot and the stored remote name of the job the
    printer runs or ran last (never a name from MQTT). While the printer is busy (any state but `idle`,
    `finished`, `failed`, `unknown` included) nothing is deleted to make room (`stickFull` instead) and
    `activeFile` is not overwritten (`conflict`); no call ever deletes `activeFile`. `remove` takes only bridge
    files (`bonzai-<job id>-….gcode.3mf`); user files and directories are never touched.
  - **Free space:** this firmware answers `500` to `AVBL`, so the caller passes the report's `usb_stick`,
    `usb_stick_space.free_bytes` and when that report arrived (`reported_at`). A value older than 30 s or not
    after the uploader's last write or deletion counts as unknown: no room is made, the upload is tried, and a full
    stick answers `552` (`stickFull`). Below `file size + 16 MiB` the adapter plans the deletions first (oldest job
    id first) and deletes only when they make enough room; otherwise `stickFull` with nothing deleted.
  - **Upload:** streams from disk (`createReadStream`) with progress, checks the byte count with `SIZE` (deleting
    the file on a mismatch), deletes a partial file after any failed transfer (on a fresh connection when the
    control connection died; best effort), and then keeps the 5 newest bridge files besides the protected ones
    (the new upload, `activeFile`, `protectedNames`). Age is the job id in the name: `basic-ftp` reads no time
    from vsFTPd's `LIST`. The calls of one uploader run one after another.
  - Errors map to localised texts (`en`, `de`): `unavailable` (503) for the printer's refusals and lost
    connections, `conflict` (409) for the file in use, `validation_error` (400) for names; logs record only
    FTP/error codes and never the host, IP address or access code. Tests run against an in-process implicit-FTPS
    server on `127.0.0.1` (`test/printer/fake-ftps.ts`: self-signed certificate, no SNI, TLS 1.2 on both channels
    with shared ticket keys so that the offered session shows, a partial file left after a dropped transfer).
- Pre-flight check and AMS mapping (AP-23): pure, deterministic functions in `src/services/preflight/`
  (`check.ts`, `mapping.ts`, `models.ts`, no I/O, no clock, no Hono), with schemas in `src/shared/preflight.ts`
  and localised blocker/warning texts in `en.ts` and `de.ts`. `PrinterReading` / `PrinterSnapshot` gained the
  additive optional field `nozzle_diameter` (`p.nozzle_diameter`, fallback `p.device.nozzle.info[0].diameter`;
  `schema_version` stays 1) so pre-flight reads both the printer model (`firmware.modules` `ota.product`) and the
  installed nozzle directly from the live snapshot (`preflightPrinterFromSnapshot`). **The kind of nozzle** (to-do
  `slicing-nozzle-profiles`, 2026-12-20): the printer names its nozzle by a code of four characters as well –
  `device.nozzle.info[0].type`, and `nozzle_type` beside the diameter (the diameter and the type are read from
  one place, never one from each: the nozzle's own entry where it names both, else the pair at the top, else the
  diameter without a type); `HS01` in every recording, the 0.4 mm
  hardened steel nozzle the P2S comes with. Its second character is the flow type (`S` standard, `H` high flow),
  its last two the material (`00` stainless steel, `01` hardened steel, `05` tungsten carbide), as ha-bambulab
  (MIT, `Info._nozzle_type_name`) and OrcaSlicer's device code read it. The reading carries the code as it comes
  (`nozzle_type`) and the flow type read from it (`nozzle_flow`: `standard` for `S`, `A` and `X`, `high_flow` for
  `H` and `E`, as both of them map the letters); a code the bridge does not know – `U`, the TPU high-flow nozzle,
  and `B`, E3D's, which OrcaSlicer slices with settings of their own, any other letter, no code of four
  characters – is `null`, never taken for standard. No recording has a high-flow nozzle yet: `HH01` is what both
  sources expect of the owner's 0.8 mm one. **A sliced file names its nozzle's kind too** (`threemf/metadata.ts`;
  OrcaSlicer 2.5.4, from files of its command line): per plate in `slice_info.config` as a number
  (`<metadata key="nozzle_volume_type" value="0"/>`, one per nozzle: 0 standard, 1 high flow, 2 hybrid, 3 TPU high
  flow, 5 E3D high flow, 6 extra high flow; words there – `Standard`, `High Flow`, by a comma per nozzle – are
  read as well, as another version may write them) and in words on every filament and nozzle
  (`volume_type="High Flow"`),
  and as `nozzle_volume_type` (`["High Flow"]`) in the project settings. The parser takes the plate's statements,
  all of them, and gives a kind only when every one names the same of the two the bridge prints with; the
  project's setting stands in only for a plate that says nothing at all (`nozzle_flow` of a plate: `standard`,
  `high_flow`, or `null` – nothing said, statements that differ, or another kind). The job keeps it
  (`jobs.nozzle_flow`, migration 0024; the job answers carry `nozzle_flow`), and the pre-flight compares it with
  the printer's as it compares the diameter: `nozzle_flow_mismatch`, `nozzle_flow_unknown_in_file`,
  `nozzle_flow_unknown_on_printer`, all of the job's scope, so they decide the release and the start alike, and the
  kind is part of the fingerprint a release applies to and the re-check watches. Unknown on either side blocks –
  never a fallback, never "standard unless said" (`docs/QUEUE.md`, "A job for another nozzle never starts" and
  "Unknown nozzles block"). The jobs from before the column are read from their files once more at the start of the
  bridge, before the printer is opened (`backfillNozzleFlow` in `queue/intake.ts`: the open jobs that name no kind;
  a job whose file is gone or says none stays blocked). Every check must pass or the
  result is `blocked` with typed blockers: printer reachable and ready (`idle`, `finished`, `failed`), plate
  confirmed `clear`, USB stick present (addition 2), printer model match (`N7` ↔ `Bambu Lab P2S` etc.), nozzle
  diameter and kind match, plate type of the file vs. the plate set on the bed (addition 20, B16 – fails while unset), and
  every used filament mapped to a loaded tray or the external spool.
- **Scope and phase:** every blocker and warning carries a `scope`, fixed per code (`PREFLIGHT_BLOCKER_SCOPES`,
  `PREFLIGHT_WARNING_SCOPES` in `src/shared/preflight.ts`): `job` – does the job fit the printer (model, nozzle,
  plate type, filament mapping and its warnings); `moment` – can it start right now (printer reachable and ready,
  plate `clear`, USB stick, `external_spool_unverified`). `runPreflight(input, { phase })` answers one of two
  questions and names it in `result.phase`: `release` evaluates the job scope only and is what a job's stored
  pre-flight (`passed`/`blocked`) holds, so a compatible job can be released while another one prints; `start`
  (the default) evaluates everything, right before the start.
- **AMS filament mapping rule (AP-23):**
  1. **Match by material type and colour, never by filament ID (`tray_info_idx` / `filament_id`).** OrcaSlicer
     2.5.4 writes its own minted `OF…` filament IDs into `slice_info.config` while the AMS reports Bambu `GF…`
     IDs, so comparing IDs would fail on valid spools. Materials are compared case-insensitively as exact types
     (`PLA` ≠ `PLA-CF`, `PLA` ≠ `PETG`). The colour is chosen in the slicer for the look only and changes nothing
     about the print, so it is compared as a person names it (`src/services/preflight/color.ts`, to-do
     `preflight-colour-hue-matching`, reworked after the review of bridge PR 77). `compareColors` gives one of four
     judgements: `same` (one colour to a person: the slicer's `#000000` and the AMS's `#161616`, Bambu's red and
     Polymaker's; only `same` lets the mapping pick a slot by itself among several), `similar` (related, but told
     apart: a light and a dark green, cream and white, sunflower yellow and orange, black and dark grey; no warning,
     never picked among several), `different` (a strong deviation: blue against white, red against pink, grey against
     olive; warned about) or `unknown` (no colour on one side). It works in OKLab with the toe lightness of Okhsl
     (close to CIE L* near black) and names each colour – a neutral (chroma below 0.035) by its lightness as black,
     grey, light grey or white, a colour by its hue, split where people use another word (a pale or dusty red is
     pink, a dark or dull orange is brown, a pale dull yellow is cream, a dark lime is green). An equal RGB or a
     distance below 0.05 is `same`; one name is `same` up to 0.15 when neither chroma is more than 2.5 times the
     other (all blacks are one group), `similar` beyond; two neutrals are `similar` up to 0.38 of lightness;
     neighbouring names (cream–white, orange–yellow, lime–green, teal–blue, …) are `similar` up to 0.22; a muted
     colour against a neutral with a cast of its hue is `similar`; everything else is `different`. **Clear**:
     `00000000` is Bambu's colour code for clear filament (every alpha up to `0x20` counts as clear); two clear
     colours are `same`, clear against white or light grey `similar`, against anything else `different`. The alpha
     counts only when both colours give one, because OrcaSlicer drops it when it syncs a slot's colour (it writes
     `#000000` for a clear slot); a translucent colour is judged by its RGB. A slot without a colour has none
     (`null`): an empty tray reports no colour field at all. The table of pairs in `test/preflight/color.test.ts`
     (real colours of Bambu Lab, Prusament, Polymaker, eSun, Elegoo and Sunlu, cited there) is the specification.
  2. **Used filaments only:** a filament with `used_grams === 0` (and `used_meters === 0` or `null`) is padded as
     unused (`-1` / `{ ams_id: 255, slot_id: 255 }`) in `ams_mapping`/`ams_mapping2`; a filament without usage
     numbers is conservatively treated as used.
  3. **Automatic candidate pool:** loaded AMS trays (`present === true` with a material) plus, for single-filament
     prints only, the external spool **only when proven loaded (`present === true`)** – never from stale
     `vir_slot` settings while unloaded. A tray chosen by a manual override is taken out of the pool.
     **A slot being read** (`reading: true` on the snapshot's tray: its bit of `tray_reading_bits` or a read
     state, as the automatic re-check waits for) could hold any material in any colour: while one is read, a
     filament that needs an automatic choice – by colour (also the clear slot that only `#000000` matches), as "the
     only slot of the material", or with no slot of the material yet – waits, and so does a manual choice of that
     very slot (`ams_reading`, scope `job`, "the AMS is still reading a spool; try again in a moment"). A filament
     settled without any choice – one equal RGB, or chosen by hand on another slot – is not held up by a read
     elsewhere, so a job mapped entirely by exact matches starts during a read (the runner does not wait for a read
     the AMS starts itself after an insert, and one insert would otherwise put every released job on hold, also
     those that do not use the slot). A release meeting a read that holds a filament up is refused with that
     reason; a released job whose start pre-flight meets one goes back on hold with `preflight_blocked` and is
     released again after it (the automatic re-check does not run during a read, so only the start can meet one).
  4. **Resolution & ambiguity:**
     - Zero matching-material candidates → blocked (`filament_no_matching_material`).
     - Exactly one equal RGB colour match → mapped automatically (`auto_exact`, no warning). A clear slot equal only
       by its RGB (OrcaSlicer's `#000000` for `00000000` – read from its source, `src/slic3r/GUI/Plater.cpp` on its
       main branch on 2026-12-18, not yet seen in a sliced file, to-do `threemf-real-fixtures`) wins only while no
       other slot of the material is `same` (otherwise it could as well be a black: **ambiguous**), and with a
       `color_mismatch` warning (`#000000` against `#00000000`) until a sliced file proves the premise: black on
       clear is a strong deviation should it be wrong.
     - Multiple equal RGB colour matches → **ambiguous** (`filament_ambiguous`, listing all candidates): not
       started, waits in the queue until a person chooses a slot by hand.
     - No equal colour, and exactly one slot of the pool whose colour is `same` or `similar` while every other
       loaded slot of the material (also one an override took) is `different` → that slot is mapped automatically,
       without a warning (`auto_color` when it is `same`, `auto_similar` when it is `similar`): "matching a green on
       a green is fine" (owner). The review measured it on real colours: it picks 79 % of the pairs within one colour
       family (greens 68 %, blues 93 %), 3 % go to a `similar` neighbour (black → dark grey, mandarin → yellow; the
       material is right and the colour near), and the costly cases stay ambiguous, because a pale tint is
       `different`. A slot without a colour (`unknown`) is not `different`, so beside it nothing is picked this way.
     - No equal colour, several slots of the pool whose colour is `same` or `similar`, among them `same` ones → the
       nearest `same` slot is mapped automatically (`auto_color`, no warning) when it is clearly nearer than every
       other slot of the material whose colour is `same` or `similar`: that one is at least twice as far and at least 0.02 (one just
       noticeable difference) farther (`CLEARLY_NEARER_RATIO`, `CLEARLY_NEARER_GAP`). Otherwise → **ambiguous**,
       listing the `same` and `similar` slots, except where the spools' remaining weight settles it (to-do
       `preflight-slot-choice-by-weight`, "Remaining weight" below). A `similar` slot is never picked among several (they are listed as the choice),
       and a slot without a colour is never `same`, so it never wins over one that fits.
     - Exactly one loaded slot with the material, not taken by an override, in a `different` colour or none →
       mapped automatically (`auto_material`), with a non-blocking `color_mismatch` warning when its colour is
       `different` (`color_unknown` when it reports none).
     - No slot of the pool in the `same` colour and several loaded slots with the material (counting those taken
       by overrides) → **ambiguous** (`filament_ambiguous`): the nearest is never guessed, since none fits, and a
       slot left over after an override is a guess, not a match.
     - An auto-mapped filament sharing a physical tray with any other filament → **ambiguous**
       (`filament_ambiguous`); only deliberate manual overrides may map two filaments to the same AMS tray.
  5. **Manual overrides:** a person can override any used filament's target to an AMS tray or (for single-filament
     prints only) the external spool. Wrong material (`filament_material_mismatch`), empty target
     (`filament_target_empty`), a target being read (`ams_reading`) and external spool on multi-filament prints
     (`external_spool_multi_filament`)
     always block; a strongly different colour (`color_mismatch`, only for the judgement `different`, never for
     `same` or `similar`; colours that are not opaque are shown with their alpha, `#00000000` for clear), a matched
     slot without a colour (`color_unknown`),
     unverified external spool presence (`external_spool_unverified`), insufficient remaining grams
     (`low_filament`, see "Remaining weight" below), an override
     for a filament the plate does not use (`override_filament_not_used`, ignored) and a spool loaded from the
     external holder while the print maps to the AMS (`external_spool_loaded`, unverified how the P2S starts then)
     and a mapped slot whose assigned spool has a clearly different colour than the slot reports
     (`spool_color_mismatch`, below) warn without blocking. A queue job keeps its overrides (`jobs.filament_overrides_json`, set with
     `PATCH /api/jobs/{id}` while it is on hold, to-do `bridge-job-edit-api`; `docs/QUEUE.md`, "Editing a job on
     hold"), and every pre-flight of the job passes them: the release (`evaluateJobReleasePreflight`, also for the
     automatic re-check) and the start (`startInputForJob`), so the start's mapping meets the released one.
     **Chosen spools (to-do `slicing-spool-slot-at-release`):** a filament with a spool a person chose
     (`chosen_spools`, `jobs.filament_spools_json`) is mapped to the slot that spool is in now, after an override and
     before any automatic matching, and the slot is taken out of the pool. The places come from the slot service
     (`spoolPlaces()`: the assignments the watcher is not about to end, plus the slots whose Bambu tag is a spool's of the
     copy; `read: false` for such a tag in an `unverified` slot nobody assigned, and only when the spool is in
     no certain AMS slot; the external holder has no sensor and is none), through `PrinterService.spoolPlaces()` for the release and the
     re-check and the control's `spoolPlaces` for the start. A control or service without them knows no place, so a
     chosen spool blocks: the safe side. The rules in a table: `docs/QUEUE.md`, "Chosen spools".
     **Remaining weight (to-do `preflight-spool-remaining`):** per mapped slot the grams of all filaments mapped
     there together are compared with what is left on its spool; no more left than the grams plus a **reserve of
     20 g** – exactly the reserve to spare counts (the owner's example: 200 g left, a print of 180 g) (`LOW_FILAMENT_BUFFER_GRAMS`; owner, 2026-12-19: the slicer's grams and the app's weight are both
     estimates) → `low_filament` (`required_grams`, `remaining_grams`, `estimated`), a warning and never a blocker,
     in every phase (release, re-check, start). `tight: true` marks the spool that has enough for the job by the
     numbers and only the reserve is short, with its own text ("that will be tight (20 g or less to spare)" /
     "Das wird knapp (höchstens 20 g Reserve)"); without it the spool is short of the job itself, with the text as
     before. The warning's key for a release (`warningKey`) names no grams, so tight and short are the same warning.
     What is left comes from two sources, in this order:
     - **The copy of the app's spools** (`PreflightInput.spools`, `estimated: false`): the slot service's
       `spoolRemaining()` gives per slot the `quantity_g` of the assigned spool's copy, by the rules of
       `slicerPresets` (an AMS slot reported occupied, the external holder unless known empty, the slot reporting
       the spool's material, fresh slot values, never in the replay). `quantity_g` 0 or less is left out: the app
       gives a spool entered without any weight 0 g, and an empty spool is not loaded, so on a loaded spool it
       means unknown. The copy wins over the AMS's estimate: it is the app's inventory, kept by the usage
       bookings and weighings. Source: `PrinterService.spools()` (`spoolRemaining` in `src/index.ts`), read by
       `releasePreflightCheck` – the release, a person's re-check, the slicer upload and the automatic re-check –
       and by the queue runner for the start (`startInputForJob(…, spools)`); never in the snapshot.
     - **A Bambu spool's own estimate** (`estimated: true`), only for an AMS slot without a weight in the copy:
       `remain_percent` × `nominal_weight_g`, the AMS's fill level times the filament on a full spool as the
       spool's tag says (`tray_weight`, 1000 in every recording). The percent is the printer's own estimate for a
       spool it tracks, which is sound for a warning that never blocks; the weight is the tag's, never an assumed
       1 kg (Bambu sells smaller spools too). Without either – a third-party spool, `remain` -1 while the AMS
       still estimates, a tag without a weight – nothing is known and nothing is warned: an unknown weight never
       warns and never blocks.
     **The spool's colour against the slot's** (`spool_color_mismatch`; to-do `print-multi-spool-runout`): a spool
     assigned without a write during a print (decision 3, "AMS slots") leaves the slot set to the spool before it, and
     the printer, the mapping and the pre-flight go by what the slot reports – a black spool in a slot that still says
     white is chosen for white. So per mapped slot the colour of the assigned spool (`SpoolRemainingInfo.color_hex`,
     the copy's, from `spoolRemaining()` by the same rules as its weight) is compared with the colour the slot
     reports; a clearly different one (the judgement `different`, as for `color_mismatch`) warns, never blocks, in
     every phase: `expected` the spool's colour, `actual` the slot's ("The spool assigned to slot A1 is #1A1A1A, but
     the slot reports #FFFFFF, and the printer goes by the slot. … assign it again while no print runs." / "Die
     zugewiesene Spule (Slot A1) ist #1A1A1A, das Fach meldet aber #FFFFFF, …"). Assigning the spool again while no
     print runs writes the slot and ends it. Its key for a release names only the code, the slot and the two colours,
     so it is new once – one refusal of a release that did not see it – and never again while the spool and the slot
     stay as they are; the spool's colour is part of the inputs of the automatic re-check
     (`preflightInputFingerprint`). The bridge does not write the slot by itself after the print: that is the owner's
     question (to-do `print-multi-spool-runout`).
     **Choice by weight (to-do `preflight-slot-choice-by-weight`):** the same weights settle a tie of colour, and
     only that. When the nearest `same` slot is not clearly nearer (above) and every slot that is not clearly farther
     than it – the nearest and its equally near rivals – is `same`, the slot whose spool has enough for this
     filament's grams (`used_grams` at most what is left) wins if every other of them is known to be short
     (`auto_color`, the entry carries `decided_by_weight: true`, no warning). Exactly one enough and no unknown among
     the others, otherwise nothing changes: both or neither enough, a weight unknown (neither copy nor estimate), a
     filament without grams, or a `similar` slot as near all leave the choice ambiguous for a person. So weight never
     beats the material or the colour rules and never overrides a clear colour winner (which keeps its `low_filament`
     warning if its spool is short); it counts this filament's grams alone, not what other filaments put on the slot
     (that stays the warning's job). The weights move with bookings and weighings, and the automatic re-check runs
     again then: a mapping chosen by weight that turns another one sends the released job back on hold by item 7.
     The warning names its slot, not its grams, in the release value (item 8: `warningKey` leaves the grams out),
     so a booking or a weighing that changes the grams of a warning does not make a released or shown job differ
     from what was seen; only a warning that appears (or one of another slot) does.
     **Run-out forecast (to-do `release-runout-prompt`):** the same weights, and the same per-slot sums
     (`gramsByTarget`), carry the queue-wide case at a release: the job's grams plus those of the jobs before it on
     the slot (the active job whole against the copy, which books a print only at its end, its unprinted part against
     the Bambu estimate once it prints – whole while it is uploaded or started, as the progress shown then is the
     print's before; the released jobs ahead, not those on hold) against what is left. It is no part of the
     pre-flight result or its value and never blocks: it only lets a client ask the person before the release
     (`docs/QUEUE.md`, "The run-out prompt"). `low_filament` is its per-job case. It keeps the same reserve of 20 g:
     a forecast is given when the grams plus the reserve are what is left or more, with `tight: true` when the
     grams alone still fit (the 409 then says "get tight", the panel's prompt too).
  6. **Output payload:** AMS prints yield `use_ams: true`, `ams_mapping` (`unit * 4 + slot`, or `unit` for AMS HT
     `>= 128`, `-1` for unused indices) and `ams_mapping2` (`{ ams_id, slot_id }`, `{ 255, 255 }` for unused);
     external-spool prints yield `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{ ams_id: 255, slot_id: 0 }]`.
  7. **Rule for the start (AP-24):** `print_mapping` is returned also when the result is `blocked` (for
     display); the start sends it only from a result of phase `start` that `passed`. It compares that
     `print_mapping` with the one of the phase `release` the person released (`jobs.print_mapping_json`, kept by
     `queue.setPreflight`; a released job whose release pre-flight passes with another mapping goes back on hold
     with `hold_reason` `mapping_changed`, one whose release pre-flight is blocked with `preflight_blocked`),
     and blocks when they differ (a spool changed after the release).
  8. **What a release applies to (to-do `release-seen-mapping`):** every job answer carries
     `preflight_fingerprint` (`src/services/preflight/fingerprint.ts`): a digest of the stored result's
     `print_mapping` (`printMappingKey`, the notion of `samePrintMapping`), a digest of what each mapped slot held
     (`slotsKey`: per mapped filament its slot, `target_material`, `target_color_hex` as reported – an opaque
     `#RRGGBB` taken as `#RRGGBBFF`, a real alpha kept – and `target_tray_uuid`, which `mapFilaments` adds to every
     mapped entry and the stored result keeps in `filaments`), a digest of the job's print options marked `o`
     (`optionsKey`: bed levelling, flow calibration, timelapse; the stored result does not hold them,
     `jobFingerprintSource` adds them) and one digest per distinct pre-flight warning (code, filament, slot,
     `expected`, `actual`; not the grams; a warning a start writes onto the result does not count), joined by `.`.
     The tag id comes from the slot details of the reports (`SlotDetail.tray_uuid`, through the slot
     source: `PrinterService.spoolIds()` → `spoolIdsOfSlots` → `PreflightPrinterInfo.spool_ids`; the start's
     pre-flight reads them the same way) and is an input of the automatic re-check; it is in neither the snapshot
     (readable by the slicer's key) nor a job answer (`CheckedFilamentEntrySchema` inside, `FilamentMappingEntry`
     in the API), only in the slots routes for admin and panel, and in no log line. `compareSeen` answers whether a
     fresh result still stands for a value a person was shown: the same mapping, the same spools, the same options
     and no warning outside the value (`current`), else `mapping_changed`, `spool_changed`, `options_changed`,
     `result_changed` (the same mapping, the value made before the bridge kept the slots or the options – answered
     with a neutral text) or `new_warning`; an unreadable value is not current.
- Print start and basic control (AP-24): pure MQTT payload builders in `src/services/printer/commands.ts`
  (`project_file`, `pause`, `resume`, `ignore`, `stop`, `print_speed`, `ledctrl`, plus the fixed idle build-plate
  scan macro `DETECT_PLATE_GCODE` = `G28 A` → `G1 Z50 F1800` → `M400 P400` → `M972 S19 P1 T50000`, compact JSON
  without whitespace per scope section 4 item 2; never importing from `spikes/`). `project_file` sends `param: "Metadata/plate_N.gcode"`,
  `url: "ftp:///<name>"`, `md5` from `Metadata/plate_N.gcode.md5`, `bed_type` = the plate type on the bed, and
  `use_ams`, `ams_mapping`, `ams_mapping2` exactly as the pre-flight built them (the builder never maps by
  itself). Bed levelling and flow calibration (`auto` by default) and timelapse (off by default) are the job's
  print options (`jobs.bed_leveling`, `flow_cali`, `timelapse`, migration `0014_job_edit.sql`); layer inspection
  on, vibration calibration off and `nozzle_offset_cali` 2 are fixed. `task_id` is a decimal number of 1 to 9 digits (`newTaskId()`, random; spike B used 9 digits): the
  printer echoes it in every report of the print, and it is the queue's `printRef`.
  `createMqttPrinterConnection` exposes `PrinterCommandTransport.publish(...)` alongside its read loop, and
  `createPrinterStateStore` exposes `subscribe(...)` delivering both status reports and parsed command replies
  (`parseCommandReply`, still never merged into `state.report`). The state model and snapshot gain optional
  `speed_level` (`spd_lvl` 1–4) and `chamber_light` (`lights_report` `chamber_light`) without raising
  `schema_version`, plus internal `ams_status` / `filament_changing` (`(ams_status >> 8) === 1`). The snapshot carries
  `filament_changing` too (optional, additive): the P2S reports no stage for a change outside a print (`stg_cur` stays
  -1 while `ams_status` walks 258–263, recording `filament-change`), so a client reads this field, as the bridge's own
  guards do; the simulation sets it while a change it runs is under way.
  `createPrinterControlService` (`src/services/printer/control.ts`, no Hono):
  - **Reachable for commands** means connected *and* a status report since that connection, at most 10 s old
    (`REPORT_STALE_MS`; the P2S reports about once a second). A half-open connection, which MQTT's keepalive
    finds only after about 90 s, takes no commands (`unavailable`, 503); after the same 10 s the queue counts the
    printer as out of sight too (`wiring.ts`, `docs/QUEUE.md`). The slot commands (`writeSlot`, `checkSlotFeed`,
    `rereadSlot`) need more: slot values of this connection (see "AMS slots and spool assignment", fresh slot
    values).
  - **Fresh after a reconnect** (to-do `commands-stale-status-after-reconnect`): the merged report keeps the values
    of before an outage, so every command that decides on the printer's state needs what it reads from a status
    report of the current connection; the tracker notes per connection which report parts were carried whole
    (`REPORT_PARTS` in `model.ts`: the slot parts and the USB stick `sdcard` and the plate marker `device.plate`;
    `reportPartsMissing`, `reportPartSeen` in `state.ts`). **`startPrint`** needs `START_PARTS` – the slot parts
    (trays, presence bits, feed, external holder, `gcode_state`, `ams_status`, the nozzle) and the stick: until a
    report of this connection carried each of them that the merged report holds, it is refused with
    `ReportsAwaitedError` (503, `details[0].path` `printer.awaiting_reports`) before anything is sent, also when it
    re-gates after choosing K profiles again. `startAwaitsReports()` tells the queue runner, which waits on it as on
    a busy control (`docs/QUEUE.md`). Not needed: the printer model (from `get_version`, kept), the plate state and
    type (the queue's). **`detectPlate`** needs `gcode_state`, `ams_status` and the plate marker
    (`DETECT_PLATE_PARTS`): it waits for a `cur_id` other than the one it saw first, and a marker of before the
    outage would let any new one pass for its result. **Pause, resume, ignore and the speed** need `gcode_state`
    carried by this connection, else 503 `printStateAwaited` (English and German, `details[0].path`
    `printer.awaiting_print_state`). **The stop** does not wait for it: without a print state of this connection it
    is sent anyway (logged; the queue runner's cancel of a job that may be printing does the same, `docs/QUEUE.md`) – a stop to a printer that turns out idle does nothing, while a refusal by a state of
    before the outage (idle) could leave a print running that began meanwhile; with the state of this connection
    the rule is as before (409 when nothing prints). It still needs the connection and a fresh report like every
    command. **The light** reads no state. The extended control has its own rule of the same kind ("Extended
    control"). In practice the answer to `pushall` at every connect carries all of it: the first status report of
    each of the 26 recordings carries every one of these parts (`test/printer/slot-parts.test.ts`).
  - **Invariant #8:** every command subscribes before publishing, fails fast on a `result: "FAIL"` reply to its own
    command and `sequence_id` (`ERROR STATE` → 409, anything else → 503) or on a disconnect (503), and resolves
    only when a later status report shows the new state: `paused`; `printing`/`preparing` after a resume;
    `failed`, `idle` or `finished` after a stop; the new `speed_level`; the new `chamber_light`. Otherwise
    `timeout` (504). A `SUCCESS` reply alone confirms nothing.
  - **`startPrint(input, beforeSend)`** has no HTTP route. It runs the pre-flight of phase `start` itself against
    the live state and the queue's plate (one set of rules for the ready states, the plate, the USB stick, model,
    nozzle, plate type and filaments: `src/services/preflight/`), sends only from a `passed` result, only that
    result's `print_mapping`, and only when it equals `input.releasedMapping` (the job's `printMapping`). It
    also refuses during a filament change purge (spike B: the printer answers `ERROR STATE` then) and while
    another command waits for its confirmation (two starts at once). Once that gate passed it checks the K
    profiles of the used slots and chooses again where a slot shows another one (AP-33 step 3, see "AMS slots and
    spool assignment"); then it waits until no other command is in flight (a light command, or a fan or heater-off
    command of the extended control, sent meanwhile; refused as busy after the command limit), and after any such
    wait it runs the gate once more, from a fresh look.
    `beforeSend(notes)` runs once all checks passed, right before the publish: the queue's `startSent(id, taskId,
    remoteName, notes.warnings)` goes there, so the plate is occupied from the sent command on and the job keeps the
    start's warnings; if it throws, nothing is sent. The start counts as confirmed only by a report of
    `preparing`/`printing` that names its `task_id` (20 s). After a 503 or 504 the command may have reached the
    printer: the queue keeps the plate occupied and the job follows the reports (`docs/QUEUE.md`). Its only
    caller is the queue runner (`src/services/queue/runner.ts`: release → FTPS upload → start; `docs/QUEUE.md`,
    "The queue runner"), which also sends the stop after a cancel. The read-only `busy()` tells whether a command
    sequence is under way – also a feed check or a re-read of a slot, see "AMS slots and spool assignment" (the
    refusal `commandInProgress` of `startPrint`, `detectPlate`, `writeSlot`, `checkSlotFeed` and `rereadSlot`): the
    runner takes no job while it is true and, with the file on the stick, waits for it (up to 2 minutes) instead
    of putting the job on hold; the same for `startAwaitsReports()` (reports since a reconnect that have not yet
    carried what a start reads, "Fresh after a reconnect" above). When the hold of a failed start cannot be written (`startAborted`, a database
    error), the runner tries it again with backoff and then once a minute, so the job does not stay `UPLOADING`
    and block the queue (`docs/QUEUE.md`, "The queue runner"). `QUEUE_AUTOSTART=false` keeps it from starting
    anything.

  HTTP routes in `src/routes/printer.ts`: `POST /api/printer/pause`, `resume`, `ignore`, `stop`, `light`
  (`allow('admin', 'panel')`) and `POST /api/printer/speed` (`allow('admin')`); `POST /api/plate/detect` in
  `src/routes/plate.ts` (`allow('admin', 'panel')`, strictly gated on `plate.state === 'clear'`, printer idle, and
  no active queue job because homing moves the bed; turns on `chamber_light`, sends only the fixed scan macro –
  never arbitrary G-code – and persists `plate.type` when recognised without changing `plate.state`). The slicer
  gets none; the only route that takes G-code of the client's is the admin's one line of the extended control
  below. With `MOCK_HARDWARE=true`, simulation uses `createSimulatedPrinterControl`
  (`src/adapters/printer/control-mock.ts`) with the same rules and the same start gate (`prepareStart`), and the
  queue watches the simulation through it; replay uses `createReadOnlyPrinterControl` (503). Tested against the
  in-process aedes MQTT broker (`test/printer/commands.test.ts`, `test/printer/control.test.ts`).
- Extended control (AP-42; built without the printer, its steps there in `docs/PRINTER_TESTS.md`): temperatures,
  the part cooling fan, the air duct mode, one G-code line, loading and unloading an AMS slot. **No axis moves and no
  homing** (review of PR 86): the P2S announces both as commands of their own (`fun` bits 32 and 38) that no
  recording shows; they come back once a recording does, with the conditions of to-do
  `extended-control-moves-after-recording` (all axes homed, a Z floor, busy until a report shows the motion over,
  refused while homing).
  - **Payloads** in `src/services/printer/commands.ts`, each with its source in the file's header (licence rule:
    OpenBambuAPI, GFDL, for the fields; ha-bambulab, MIT, for `set_airduct` with its mode ids, the `M106` index of
    the part cooling fan, `M104`/`M140` and the fields `ams_id`/`slot_id`, as commands and fields only, listed in
    `THIRD_PARTY_NOTICES.md`; the screen's own `ams_change_filament` echoes in the recording `filament-change`).
    Temperatures and the fan are `gcode_line`s (`M104`/`M140` up to 300/110 °C, 0 = off; `M106 P1` in the screen's
    steps of 10 %, as 0–255); the free line is printable ASCII, at most 120 characters, sent as it is with the line
    end added, and holds only a command of the allowlist (below). Load and unload are `ams_change_filament` at the middle of the slot's nozzle range, as the printer's
    screen chose it. No other fan: the P2S reports no auxiliary fan, and which index drives its chamber fan no
    recording shows. The air duct's names (0 cooling, 1 heating) are ha-bambulab's and unconfirmed on the P2S – the
    recordings show only 1, and the snapshot sends `unknown` with the code; the route keeps them, and the rule that
    the printer must list the mode.
  - **Rules** in `src/services/printer/control-rules.ts` (pure, one table in its header): nothing that heats or
    feeds, no air duct mode and no G-code line while the printer prints, prepares or is paused, during a filament
    change, while another command waits, or while a job of the queue is being started or printed (`queueActive`,
    wired to `queue.activeJob() !== null` in `src/index.ts`; without it every such command refuses); a target above
    0 and the G-code line also need the plate `clear`. **Switching a heater off (0) always passes outside a print**
    – during a filament change, another command or a queue job that is not printing yet as well: it makes the
    printer safe. Loading only
    into an empty extruder from a ready slot with nozzle temperatures, unloading only an AMS slot (the external
    spool is pulled out by hand), both refused while the AMS reads a tag or moves a spool that is not loaded (tray
    `state` 1, 5, 17, 21, a read bit, or 27 – a loaded slot shows 27 all along). A fan is allowed whenever the state
    is known.
  - **Only this connection's values:** the merged report keeps the values of before an outage, so every command
    waits until a status report since the connect has carried what its rule reads – `gcode_state` for all,
    `ams_status` for those that heat (above 0) or feed, `device.airduct` for the fan (its target and speed are
    there) and the air duct (503 `extended.stateNotReported` before) – and loading and unloading also the slot values (503 as for the slot commands: "AMS slots and spool
    assignment"). The control service counts this from the store's updates, so it is built before the connection
    starts (`src/index.ts`).
  - **Heat with a time limit** (`HEAT_HOLD_MS`, 30 minutes): a target above 0 the bridge sent is set back to 0 by
    the bridge after the limit. It lets go only when the target is no longer its business: a print that runs, the
    nozzle during a filament change (the printer sets it itself and 0 at the end), a target already 0, or another
    target than the one the printer confirmed (someone else set it). Anything else that keeps it from switching off
    – no fresh report, a queue job that is not printing yet (uploading, starting: it may still fail), the bed during
    a filament change, a failed command – makes it try again every minute; a hold is never dropped for it. A target
    no report confirmed (504, a lost connection) is held as well, and any target above 0 is switched off at the end.
    The route's answer says when (`off_at`), and so does the snapshot for every client after a reload or on another
    device: `heat_off_at` `{ nozzle, bed }`, each the time of the hold or `null` while the bridge holds none, and `null` too
    for a hold the end would let go – a print took the heater, a filament change the nozzle, the target is 0 or
    another one – so a heater that is off or taken over never shows a time (additive, from the control's `heatOffAt()`; the time stays past due while the switch-off waits and tries again; the
    simulation drops a hold once its time passed; the replay holds none). **The holds survive a restart** (every deploy is one): each is kept in
    `<DATA_DIR>/heat-holds.json` (`src/services/printer/heat-holds.ts`, written to a temporary file and renamed;
    not the database – a few bytes of the control's state) and armed again at the start, never for longer than the
    limit from now (a clock that jumped, a file written by hand); one whose time passed
    while the bridge was down is switched off as soon as this connection's reports show the printer. **A graceful
    stop switches the held heaters off** (shutdown step `held heaters`, before the printer connection closes; 5 s
    for the report); one it cannot end stays in the file. The bridge never switches off a target it did not set.
  - **Confirmation** in `src/services/printer/extended-control.ts`, part of the control service: a temperature by
    its reported target – the one sent, or another the printer set instead (`reported_target`) – within 10 s; a
    504 says that the command went out and which target the printer reports. The fan by its target in
    `device.airduct.parts` id 16 at exactly the request (without it the measured speed, without the entry the step
    of 0–15 the request maps to; 15 s), answered with the speed measured then. The air duct by `modeCur` (10 s). A
    load or unload counts as started when a report shows the filament change running towards that slot
    (`ams.tray_tar`) or away from it (`tray_tar` 255, `tray_now` the slot) – 15 s; a plain `fail` answer is ignored,
    as the screen's own load was answered `fail` and went on; `ERROR STATE` refuses – and `busy()` stays true until
    a report shows it over (at most 5 minutes), so the queue runner starts nothing meanwhile. The G-code line has no
    report that confirms it: its answer is `202` with `status: "sent"` and whether the printer answered the command
    (`printer_reply`, 3 s); the service itself refuses it without `confirm: true`, and its log names only its
    length. Every command logs what it set (heater and target, fan and percent, mode, slot).
  - **The G-code allowlist** (`GCODE_ALLOWLIST` in `src/services/printer/commands.ts`, reviews of PR 86): refused by
    default; allowed only what an admin needs that no route of its own gives and that can neither move nor heat nor
    set a factor the next print would inherit. Each parameter at most once, a whole number in its range (no sign,
    point or exponent) or an axis letter without a value; case ignored. The line goes out in its checked form –
    capitals, one blank between the words, no leading zeros, the comment after `;` dropped – so the printer gets
    exactly what was checked:
    - `M106 P1 S0–255` – the part cooling fan at any of the 256 speeds (the fan route has steps of 10 %). Only
      index 1 (ha-bambulab's for the part fan): which fans `P2`/`P3` drive on the P2S no recording shows yet.
    - `M107 P1` – the part cooling fan off.
    - `M400` – waits until moves have ended; does nothing itself (a harmless probe of the line).
    - `M17 X Y Z E` – motors on: they hold where they are.
    - `M18`/`M84 X Y Z E` – motors off, e.g. to move the head or the bed by hand; afterwards the printer homes
      before its next print. No `S` (an idle delay would stay set).
    - `M73 P0–100 R0–9999` – the progress (percent) and remaining minutes the screen shows.

    Refused with 400 naming the rule: every G-code (`G0`–`G3` moves, `G4`, `G28` homing, `G29` probing:
    `extended.gcodeMove`), every heater code (`M104`, `M109`, `M140`, `M190`, `M141`, `M191`, `M303`: use
    `POST /api/printer/temperature`, which has the plate rule and the time limit: `extended.gcodeHeater`), and
    anything not listed (`extended.gcodeNotAllowed`, naming the list) – the speed and flow factors (`M220`, `M221`:
    the speed route exists, the flow factor belongs to the slicer, and the printer may keep either for the next
    print), settings (`M500`–`M504`), files (`M23`, `M24`), firmware (`M997`), Bambu's macros (`M1002`,
    `M620`–`M623`), tool changes (`T`) and line numbers (`N`) among them; a parameter the command does not take,
    out of its range, or a second command on the line, `extended.gcodeParams`; a line that is only a comment,
    `extended.gcodeOnlyComment` (nothing to send). The strict rules (plate clear, nothing else under way) stay
    around the line all the same.
  - **Routes** in `src/routes/printer-control.ts`, all `allow('admin')`, bodies up to 1 KiB (413 beyond):
    `POST /api/printer/temperature`, `fan`, `airduct` (200), `gcode` (202 `sent`; needs `confirm: true`), `load`,
    `unload` (202 `started`). The panel gets none of them for now (loading and unloading on the panel is open). The
    control mock answers with the same rules and the recordings' behaviour
    (`src/adapters/printer/control-mock-extended.ts`): every answer takes the printer's time (about a second, the
    first report of a change about 2 s), every sixth confirmed command comes too late (the real 504), heaters
    approach their targets and fall back to 0 after the limit, the fan's speed follows its target, the air duct
    starts at mode 1, a load or unload walks through the recorded `ams_status` values and nozzle targets (255 °C,
    the change temperature, 0 at the end); replay refuses them all (503). Tests:
    `test/printer/extended-commands.test.ts`, `control-rules.test.ts`, `extended-control.test.ts` (with replays of
    `filament-change`, `pause-resume-stop`, `print-ams`), `extended-control-mock.test.ts`, `control-api.test.ts`.
- OrcaSlicer upload endpoint (AP-25, OctoPrint subset): `src/routes/slicer.ts` (`GET /api/version`,
  `POST /api/files/local`) behind `allow('slicer', 'admin')` (accepting `X-API-Key` or `Authorization: Bearer`;
  the touch panel token is refused with 403), with schemas in `src/shared/slicer.ts`. `GET /api/version` answers
  `{ api: "0.1", server: "1.10.2", text: "OctoPrint 1.10.2" }` for OrcaSlicer's print-host test button.
  `POST /api/files/local` streams the `file` part of `multipart/form-data` straight to disk via `busboy` (MIT,
  `src/lib/multipart.ts`, `JobFileStore.saveNodeUpload`) without buffering the whole archive in memory – declaring
  the request body as a plain OpenAPI schema object rather than a Zod schema so `@hono/zod-openapi` does not
  attach a buffering form validator before the stream handler. Both the file size (`maxUploadBytes`, default
  256 MiB) and the total multipart body (`maxUploadBytes + 64 KiB`, also for chunked transfers without
  `Content-Length`) are hard-capped with `413 payload_too_large`; every failure deletes partial or saved files.
  `queueSlicerUpload` (`src/services/queue/intake.ts`) parses the file (AP-20) using `plateindex` when given
  (never assuming plate 1), extracts the plate thumbnail, queues the job **on hold** (`QUEUED`, `on_hold: true`),
  and runs `phase: 'release'` pre-flight (AP-23) against the live printer snapshot to store `passed` or `blocked`;
  when that pre-flight throws after the job was added, the answer is 201 with the job (pre-flight `pending`, left
  to the automatic re-check) rather than a 500 that would make the slicer upload a duplicate.
  Invariant #5: even when OrcaSlicer sends `print=true` ("Upload and Print") and pre-flight passes and the plate
  is `clear`, the upload never releases or starts the job (`effectiveSelect: false`, `effectivePrint: false`).
- NFC reader (AP-30, AP-31, B8): the ACR1552U-M1 over PC/SC (`pcscd`, role `nfc`), NTAG215/216 stickers with
  OpenSpool data (scope section 4 item 8). Layers: `src/adapters/nfc/hardware.ts` is the boundary – an adapter
  reports PC/SC `available`/`unavailable`, readers attached and detached, cards inserted (with `transmit` for raw
  APDUs) and removed, and knows nothing of NDEF; `pcsc.ts` is the real one, `mock.ts` the mock with tags in memory
  (`emulated-tag.ts`); `src/services/nfc/` has the pure NDEF/OpenSpool code (`ndef.ts`, taken over from the spike
  and tested against its vector), the reader choice (`reader-choice.ts`), the card commands (`tag.ts`) and the
  service (`service.ts`, no Hono); schemas in `src/shared/nfc.ts`.
  - **Library:** `nfc-pcsc` 0.8 (MIT; its native part `@pokusew/pcsclite` ISC, with `bindings`, `file-uri-to-path`
    and `nan`, MIT) as an **optional dependency**, loaded with `createRequire` only when the adapter starts: the
    bridge builds and its tests run without it (Windows without build tools); without it NFC is `unavailable` and
    logged once. Automatic processing is off: nfc-pcsc only connects and reports the card; the bridge sends every
    command itself, one at a time (nfc-pcsc would send longer reads and writes in parallel). On the server the
    `bridge` role installs `build-essential`, `python3`, `libpcsclite-dev` and stops the play if the library does
    not load after `npm ci` (`deploy/ansible/README.md`).
  - **Reader choice:** watched are the readers whose name contains `NFC_READER_MATCH` (default `PICC`, any case)
    and not the word `SAM`; the adapter closes every other reader at once, so nfc-pcsc never connects to the SAM
    slot. Never by index or the number at the end of the name: after replugging on the server the slots swapped
    their numbers (spike C). Exactly one watched reader is used (`connected`); none `absent`, several `ambiguous`.
    The serial number the driver puts in parentheses into the name is dropped before the name is logged or
    answered (`displayReaderName`).
  - **Reconnect:** a reader unplugged and plugged in again comes back through the same PC/SC context. An `error`
    of the context (pcscd stopped or restarted) ends its monitoring for good (pcsclite's native loop exits): the
    adapter reports the readers gone and PC/SC `unavailable`, closes the context once the native callback has
    returned, and opens a new one after 1 s, 2 s, 4 s … up to 60 s, back to 1 s once a reader appears; it warns at
    the first failure of a row only. pcsclite's constructor retries `SCardEstablishContext` in a busy loop while
    PC/SC answers "no service", which would block the process, so the adapter opens a context only while pcscd's
    socket `/run/pcscd/pcscd.comm` exists (with `pcscd.socket` it always does and starts pcscd on demand). A
    fault of the service on a reader event is logged, never thrown into a native callback; reader `error`s always
    have a listener. The service starts without a reader and without PC/SC.
  - **Failed connect:** nfc-pcsc connects to a card as soon as it is placed; when that fails it swallows the error
    and reports no card. A card just placed can refuse the first connect ("Card is unpowered", 0x80100067, seen
    with a Bambu spool's tags on 2026-12-18), so the adapter wraps nfc-pcsc's connect: one more try after 500 ms if
    the same card still lies there, and if that fails too the card is reported anyway as one that answers no
    command – `tag_placed` with `unreadable`. Taking it off and placing it again starts afresh.
  - **Reading a tag** (`inspectTag`), once per placing, before `tag_placed`: the UID with `FF CA` (answered by the
    reader); the chip from the ATR (PC/SC storage card, card name `00 03` = MIFARE Ultralight family, which NTAG
    reports as; `00 01`/`00 02`/`00 26` MIFARE Classic 1K/4K/Mini; another ATR `iso14443_4` or `unknown`). A UID
    that cannot be read makes any tag `unreadable`, the chip still from the ATR. Anything
    but the Ultralight family is `foreign`: nothing but the UID is read, no authentication, no key, no block read,
    no write – the MIFARE Classic of an original Bambu spool among them. An NTAG: pages 0–3 (`FF B0`, 16 bytes per
    read), the capability container (size → `ntag213`/`ntag215`/`ntag216`, else `ntag_or_ultralight`; none →
    `empty`, `not_formatted`), the dynamic lock bytes, then the data area as far as the first NDEF TLV needs. Kinds:
    `openspool` (an `application/json` record with `protocol` `openspool`; each field checked on its own and
    `null` where malformed – texts without control characters and length-capped, temperatures 0–500, the colour
    `RRGGBB` with an alpha channel dropped), `empty`, `ntag_other_content` (other records, other JSON, damaged
    TLVs), `foreign`, `unreadable` (a command failed). `writable` and `refusal`: `locked` (static or dynamic lock
    bits), `read_only` (CC access byte), `not_formatted`, `unsupported` (a data area that is not the one of an
    NTAG213/215/216), `too_small` (smaller than the smallest record there can be; whether a given record fits is
    checked when writing), `foreign`, `unreadable`.
  - **Writing** (`writeOpenSpool`): the record as one NDEF message with one MIME record `application/json`, keys
    in OpenSpool's order and values as strings (`protocol` `openspool`, `version` `1.0`). Right before writing it
    checks again: Ultralight family, CC present, version 1.x and read-write, the data area of an NTAG213/215/216
    (`unsupported` otherwise: only with a known size does reading its dynamic lock page show that the chip is that
    large, so a CC that claims more than the chip has cannot send writes onto lock or configuration pages), no lock
    bit, the content fits that data area (`too_small`). Lock and memory control TLVs in front of the NDEF TLV are
    kept. One page (`FF D6`, 4 bytes) per command, one after the other, only pages 4 to the end of the declared data
    area – planned by `pageWrites` and checked again in `writePage`; never pages 0–3, a lock byte or a configuration
    page. Then the written bytes are read back and compared byte by byte and parsed (`verify_failed` otherwise).
    **Tags are never locked**: no code path writes lock bits or makes the CC read-only.
  - **Write request** (one at a time): writes onto the tag on the reader, or onto the next one placed within
    `timeout_seconds` (default 30, at most 120; the reader may be unplugged and plugged in meanwhile); with
    `expected_uid` another tag fails with `uid_mismatch`. A tag that is not writable fails with its refusal, without
    a write; an `unreadable` one leaves the request waiting, so that the tag can be placed again. Cancellable while
    it waits; while it writes (well under a second) a cancel is refused (409), as a half-written tag helps nobody.
    At the stop a waiting request ends with `stopping`. After a write the tag is read again for the state. Every
    command to one card runs in one queue, so reading and writing never overlap; a card taken off mid-way ends the
    write with `tag_removed`, and a command of an old card can never reach the next one (the adapter checks the
    card's generation).
  - **API** (`src/routes/nfc.ts`, `allow('admin', 'panel')`, not the slicer): `GET /api/nfc` answers `NfcState` –
    `reader` (`status` `off`/`unavailable`/`absent`/`ambiguous`/`connected`, `name`, `since`), `tag` (`uid`,
    `kind`, `chip`, `atr`, `data_area_bytes`, `writable`, `refusal`, `openspool`, `placed_at`) or `null`, `write`
    (the current or last request: `id`, `status` `waiting`/`writing`/`succeeded`/`failed`/`cancelled`/`timed_out`,
    `openspool`, `expected_uid`, `uid`, `failure`, `started_at`, `expires_at`, `finished_at`) or `null`, and
    `mock`. `POST /api/nfc/write` with `{ openspool: { type, color_hex, brand, min_temp, max_temp },
    expected_uid?, timeout_seconds? }` answers once the tag is written and read back: `{ uid, openspool,
    written_at }`; errors carry the reason in `details[0].path` as `nfc.<reason>` (the convention of the pre-flight's
    409): 409 `conflict` for `nfc.foreign`, `nfc.locked`, `nfc.read_only`, `nfc.not_formatted`, `nfc.unsupported`,
    `nfc.too_small`, `nfc.uid_mismatch`, `nfc.cancelled`; 503 `unavailable` for `nfc.unreadable`, `nfc.tag_removed`,
    `nfc.verify_failed`, `nfc.io_error`, `nfc.stopping`; 504 `timeout` for `nfc.timed_out`; without a reader 503
    and with another request under way 409, both without details; 400 for a record that is not valid (the schema's
    messages are translated: `validation` in the catalogs). `DELETE /api/nfc/write` answers `{ cancelled }`. With
    NFC off `GET` says `off` and a write gets 503. No new error codes: the app's parser stays as it is.
  - **Events** on the live WebSocket (`GET /api/printer/live`), for the admin and the panel only:
    `{"type":"nfc","event":…,"state":{…}}` – `state` as `GET /api/nfc` answers it after the event; `event` `null`
    right after the connection opens (after the first snapshot) and for a change without a named event (a reader
    status between the not-connected ones, a write that starts writing), otherwise one of `reader_connected`,
    `reader_disconnected` (the status became or stopped being `connected`), `tag_placed` (with `tag`,
    `already_on_reader`, `back_on_reader` and `empty_ms`, once per placing, after it was read; a tag taken off before that is
    announced neither way), `tag_removed` (with `uid`), `write_started` and `write_finished` (with `write`), each
    with `at`. Readers that do not know `nfc` ignore it: the app's `printerLive.ts`, `/device` and `/panel` take only
    `snapshot` and `heartbeat`. The load window (AP-33, step 2, see "Load window after a scan") listens for
    `tag_placed`; the app's "write the tag of this spool" calls `POST /api/nfc/write` with the spool's values and, for a
    spool that already has a tag, its UID as `expected_uid`.
  - **Placed, or found** (`already_on_reader` of `tag_placed`): a reader that comes up – at a start of the bridge,
    plugged in again, after a restart of PC/SC – reports the card lying on it exactly like one just placed, and
    PC/SC gives no other sign (a contactless reader may report itself empty for a moment before it finds the
    card). So the service goes by the time: a card reported within 5 s of its reader coming up
    (`NFC_ATTACH_SETTLE_MS`; PC/SC reports such a card within moments, half a second later after a refused first
    connect) lay there already, and so did a card that was on a reader before that reader became the one in use
    (two readers matched, one was unplugged). `already_on_reader` is `true` for those and `false` for every other
    placing. A tag really placed within those 5 s is taken for one that lay there – the safe side: whoever takes a
    placement for a person's doing (the load window) does nothing by itself then.
  - **Placed, or back** (`back_on_reader` of `tag_placed`): a reader can also lose a card that lies on it for a
    moment and find it again, without anybody touching it, and a tag that lies under another shows again when the
    upper one is taken away. Reproduced through the adapter with a fake nfc-pcsc, not yet seen at the reader:
    `card.off` and `card` 200 ms apart; a `card` without a `card.off`, which the adapter passes on as a removal and
    an insertion at the same instant (`placed` in `pcsc.ts`); a card that refused both connects (`unreadable`) and
    answers a later one; and **a parked tag P under a scanned tag X** – the reader reads X when it is held on top,
    and finds P again when X is taken away, which must not count as a scan of P (X pushed in would get P's values).
    The rule looks at **everything the reader has held since it was last empty** – no card at all – for 10 s
    (`NFC_RETURN_SETTLE_MS`), or since it came up:
    - A tag the reader has **not held** in that time is placed by a person: a scan, also on top of a tag that lies
      there.
    - A tag it **has held** is back on it (`back_on_reader`): found again after a moment, lifted only briefly, or
      the tag underneath shown again after the scanned one left – however long that one stayed, since the reader
      was never empty. So with three tags each new one is placed once, and none of them again.
    - A tag counts as placed again only once **the reader was empty for the 10 s** before it: lift it, wait, hold
      it there – that also scans the parked tag itself.
    - **A card whose UID was not read** (a tag that answers no command, a card gone before it was read) that lay
      first on the empty reader: if a person placed it, that scan goes on for 120 s (`NFC_SCAN_FRESH_MS`, the time
      a load window waits: taken from `LOAD_WINDOW_MS`, so the two cannot drift apart) and the next card counts as
      placed – "take it off and place it again" works at once for a tag that was not read (seen with the tags of
      Bambu spools, see "Failed connect"), and the time of the person's placing is kept through such tries, so the
      120 s do not start anew. The tag read as that
      scan is taken for that card, which is known from then on like any tag the reader has held: its mark must not
      outlive it, or a tag held to the reader 5 s after a long-resting one left would count as back only because
      that one's first read had failed. After those 120 s, or if the card was found when the reader came up,
      nobody knows which tag lies there: **nothing counts as placed** – the next tag read may be that card –
      until the reader was empty for the 10 s. That holds on after a tag was read there (it counted as back, and
      may have been another one held on top) and after that card left: a reader that loses a card it could not
      read and reads it a moment later would otherwise report a tag nobody placed as placed. A card not read on
      top of tags the reader has shown is back: the next tag the reader has not held is a scan.
    `already_on_reader` wins where both would hold; a person placed the tag when both are `false`. **A person who
    lifts a tag and puts it back within the 10 s is not told from the reader losing it:** the tag counts as never
    taken off – the safe side, and the reason the time is not shorter; taking it off for longer, or the panel,
    scans it again. So does a person who scans X, then Y, then X again without 10 s of an empty reader in
    between: the second X is back – the reader cannot tell a spool picked up again from the parked case (A placed,
    B placed, B leaves, A shows), and no rule gets both right. So **a tag that is back is no scan, but it is
    news:** another tag than the one scanned last lies on the reader. The NFC service only names it; the load
    window ends a window that waits for another tag (see there, "Other tags while a window waits"), so that the
    failure is "nothing happens" and never a wrong slot. **One absence for every tag:** a tag that lay there for
    an hour needs no longer one than a tag placed a moment ago – no reader has been seen to lose a card for longer
    than moments, whatever
    takes a reader away for longer (unplugged, PC/SC restarted) brings it back as a reader coming up, which the
    rule above covers whatever its length, and two absences for one gesture would make "lift it and put it back"
    behave differently by something a person cannot see. **Limits:** (1) PC/SC shows one card per reader, so a
    **second parked tag** that lies there unseen and shows for the first time looks exactly like a tag a person
    holds on top: it counts as placed, once; from then on the reader has held both. One tag resting on the reader
    is covered, two are not – nothing should rest on it. (2) A tag at the edge of the field that drops out for
    more than 10 s at a time, or a parked tag the reader takes more than 10 s to find again after the upper one
    left, would count as placed (not seen; to be watched at the printer, where the reader stands; whether the
    real reader switches to an upper tag at all is not known either).
  - **How long the reader was empty** before a tag (`empty_ms` of `tag_placed`, milliseconds; `null` when it was
    not – one card followed another without a moment empty – or had just come up): the rule above does not look at
    it. A listener may tell a reader's own gap of moments from a tag a person took away and held to the reader
    again within the 10 s: the load window does ("A tag held to the reader again"). At the
    printer the reader hangs at an angle, so nothing rests on it: every tag is held to it for a moment.
  - **The clock of both rules** is a monotonic one (`monotonicMs`, `performance.now()`), never the wall clock:
    after a power cut NTP sets the clock, and a jump forward between a reader's attach and its card would turn a
    tag that lay there into one placed, a jump backward every scan into a tag that lay there until the clock had
    caught up. The times in the state and the events stay the wall clock's.
  - **Mock** (`MOCK_HARDWARE=true`): two readers named like the real slots (the SAM one ignored), plugged in at the
    start, no tag. Admin-only routes, registered only with the mock: `POST /api/nfc/mock/tag` (`chip` `ntag213`/
    `ntag215`/`ntag216`/`mifare_classic_1k`, `uid`, `content` `blank`/`unformatted`/`other`/`damaged`, `openspool`,
    `locked`, `read_only`), `DELETE /api/nfc/mock/tag`, `PUT /api/nfc/mock/reader` `{ connected }`; each answers
    the state once the bridge has read the tag. The emulated tags answer the same commands as on the ACR1552U and
    record them, so the tests see which pages were read or written.
  - **Configuration:** `NFC_ENABLED` (default `true`), `NFC_READER_MATCH` (default `PICC`). Logs: reader status,
    tags placed and removed (kind and chip, no UID), write requests and their end; never the serial number.
  - Tried against the fake nfc-pcsc and the mock, and on 2026-12-18 on the server with the real reader, built and
    run by the playbook: tags of Bambu spools `foreign` (MIFARE Classic) with their UID, OpenSpool and blank
    NTAG215 read, an OpenSpool record written and read back (about 0.3 s, the tag stays writable), replugging and
    `systemctl restart pcscd` while it runs recovered.
- App access (to-do `bridge-app-access`): the bridge's own client of the app, for the spools. **Spools belong to the
  app** (inventory items of type filament); the bridge keeps a read-only copy, `SpoolCopy` of the main repository's
  data model, so that scanning, loading and printing work without the internet, and it creates and links spools in
  the app for the panel's "new spool" and "link a spool" dialogs. The bridge always starts the connection: HTTPS
  with an admin API token of the app as `Authorization: Bearer` (`../docs/ARCHITECTURE.md`, data ownership).
  - **Configuration:** `APP_URL` (the app's origin, `https://`; `http://` only for `localhost`, `127.0.0.1` or
    `[::1]`, for development against `npm run dev` of the app) and `APP_API_TOKEN` (an admin's token, `pq_` and 43
    characters, created in the app under More > For scripts and AI agents; a malformed one stops the start like any
    malformed variable). With either one empty the access is **off** and the bridge runs as before; with exactly one
    set it warns once at the start (`missing`). `APP_SYNC_MINUTES` (1–1440, default 10): the refresh period.
    `APP_SEND_BOOKINGS` (`true`/`false`, default `false`): whether the usage of a print goes to the app as bookings
    ("Usage bookings" below; the Ansible role's variable for it would be `bridge_app_send_bookings`). With
    `MOCK_HARDWARE=true` and no `APP_URL`/`APP_API_TOKEN` a **fake app in memory** (`src/adapters/app/fake.ts`, three
    spools: an original Bambu spool, one with a tag, one without) stands in, so the whole path runs in development
    and tests without the internet; with both set, mock hardware talks to the real app (for example the app on this
    machine). The token is never logged, never part of an error, never answered; the URL is not logged either.
  - **Client** (`src/adapters/app/client.ts`, no Hono): `fetch` with a time limit per attempt (10 s, including the
    body; at most 8 MiB read), redirects refused. Network errors, time-outs and 5xx answers are tried again twice
    after 0.5 s and 1 s – a GET or the PATCH of spool fields (the same keys twice give the same item) after any of
    them, a **POST only when the connection was never made** (`ECONNREFUSED`, `ENOTFOUND`, …), because
    the app may have created the item before its answer was lost – unless it carries an idempotency key (the
    outbox's deliveries, see "Outbox"). A 4xx answer is never tried again. Failures
    (`AppFailure` in `src/shared/spools.ts`): `network`, `timeout`, `server_error`, `unauthorized` (401: the app
    does not take the token), `forbidden` (403: the token's person is no admin), `not_found`, `conflict` (409),
    `rejected` (another 4xx), `invalid_response`, `aborted` (the bridge stops). The app's error body
    (`{ error: { code, message, details } }`) is kept with the failure; `Accept-Language` carries the language of
    the person, so a refusal of the app's validation reaches them in their language. **The outbox** of usage
    bookings and events (AP-27, AP-34; see "Outbox") delivers through this client's `deliver`, with the same limits
    and retries; its idempotency keys (B14) make a POST safe to repeat.
  - **The copy** (`spool_copy`, migration `0006_spool_copy.sql`; SQL in `src/services/spools/copy.ts`, mapping in
    `mapping.ts`): per filament item the app's ID, name, material, colour name and `#RRGGBB`, maker, diameter,
    nozzle and bed temperature range (from the app's range texts "230–250"), filament left (`quantity`), nominal
    weight (for the fill level), `nfc_uid`, `bambu_tray_uuid`, `tray_info_idx` (the app's attributes of AP-32:
    uppercase hex of 4/7/10 bytes; 32 hex digits, never all zeros – the AMS reports zeros for a spool without a Bambu
    tag; 2 to 16 letters and digits), `filament_id` (the filament ID to use: the app's read-only `filament_id`,
    which falls back to the default of the material, or `tray_info_idx` from an app without it), `slicer_preset`
    (migration 0011: the app's read-only name of the OrcaSlicer filament preset of the item's category, trimmed;
    `null` when the category names none or the app does not send it – v1.9.0 and older; a value that is no string,
    or breaks the app's own rule – longer than 120 characters or with a control character such as a line break –
    counts as none rather than dropping the item (a cut name would name another preset); it changes with the category, not the item, so the item's
    `updated_at` stays and the next refresh takes it), the item's `updated_at` and the bridge's `synced_at`. A
    value the bridge cannot read is `null`, never guessed. `GET /api/spools` and the slots' `spool` carry
    `slicer_preset` too.
    Tag UIDs and AMS spool IDs are unique in the copy, as in the app;
    should the app hold one twice (data from before AP-32), the most recently changed item keeps it and a warning is
    logged. The copy changes only (1) by a **refresh**, which reads `GET /api/admin/inventory/items?type=filament`
    page by page (`limit=100&offset=…` until a short page; an app from before AP-32 ignores the two and answers
    everything at once – more than a page, or the same items again, ends the reading) and replaces all rows in one
    transaction – at the start, every `APP_SYNC_MINUTES`, after every slot assignment (see "AMS slots and spool
    assignment"), and on demand (`POST /api/app-access/refresh`: the app after it changed a spool, see "The spool
    shown follows the app"); a refresh under way is joined, never started twice, unless the caller knows of a
    change its list may predate (`refresh({ after: true })`: one more follows it, shared by every such caller) – (2)
    by the app's answer to a create or a link, written at once (a row that still holds the same tag UID loses it) –
    and (3) by what the app says is left on a spool after a usage booking (`SpoolService.setQuantity`, called by the
    bookings' `answered`). A create or link that ends while a refresh runs is kept if
    it is newer than the refresh's list, and so is what a booking's answer left in a spool while a refresh runs
    (`beginRefresh` marks the start; `setQuantity` notes the spool, and `replaceAll` keeps its row from the list's
    older value until the next refresh). **A failed refresh keeps the copy** and records its time and failure code in
    `spool_sync` (never a text of the app, a URL or a token); the first failure of a row is a warning in the log, a
    success afterwards an info line.
  - **Fresh by tag** (owner, 2026-12-19, to-dos `spool-data-fresh-by-tag`, `spool-copy-stale-weight`): the app is
    the source of a spool's data, matched by its tag ID (the NFC tag UID, an original Bambu spool's spool ID); the
    copy is the fallback while the app cannot be reached, and the OpenSpool record on a tag is never the source.
    `SpoolService.fresh()` reads the app's list (a household's spools are one page) with **one attempt and a 2.5 s
    time limit** (`SPOOL_FRESH_WAIT_MS`; per-call `timeoutMs`/`retries` of the client) and writes it into the copy
    as a refresh does; a refresh that began within 2 s (`SPOOL_FRESH_MAX_AGE_MS`) serves every read meanwhile (one
    render, one release ask once), a refresh under way is joined for what is left of its 2.5 s, and after the app
    could not be reached (network, time-out) reads answer from the copy at once for 15 s
    (`SPOOL_FRESH_BACKOFF_MS`). It never throws and never waits longer: a slow answer still lands in the copy and
    tells the listeners. The app's lookup route (`GET …/items/lookup`) is not used: a bridge token may not call it,
    and the list also answers a tag moved to another spool or removed. **Who reads fresh:** a slot assignment
    (`assign`, also from the load window) before it writes the slot; the load window's set-up, which then takes the
    spool the tag belongs to now (none: `write_failed` `not_found`, nothing written); a scan, in the background (a
    tag linked in the app since the last refresh opens its window once the app answers, if it still lies on the
    reader; a waiting window takes the spool's current data); `POST /api/jobs/{id}/release` and `…/preflight`
    before the pre-flight (weights and run-out forecast – a weighing since the person saw the job refuses the release
    as not current); `GET /api/spools`, `…/by-nfc-uid/…`, `…/by-tray-uuid/…`. **Who does not wait:**
    `GET /api/slots`, a live client that shows the slots connecting, and every assignment start `fresh` in the
    background and answer from the copy at once; the copy that changes sends the `slots` list again. The listeners
    of the copy hear of a refresh only when what they show changed (a spool's values, the spools there are, or
    `stale`), so a fresh read before every render pushes nothing new. **Stale:** `SpoolService.status()` –
    `stale` when the last refresh failed, none ever succeeded or the access is off, with `synced_at` – is
    `spools_stale`/`spools_synced_at` of every slot list (`GET /api/slots`, live `slots`) and `stale` of
    `GET /api/spools`; the panel's AMS head says "inventory offline · as of …" / "inventar offline · stand …" while
    a slot shows a spool (`amsHeadWord`, `slotSpoolsStale`). Still open: the queue runner's start reads the weights
    the release read (and every change since), without a fresh read of its own.
  - **Create** (`create`, the panel's "new spool"): the fields are checked with zod (`SpoolCreateSchema`: material
    required; name, variant, maker, colour name and hex, diameter, nozzle and bed temperature from/to, nominal,
    empty and gross weight, quantity; a tag UID and/or an AMS spool ID required; `tray_info_idx`) and mapped onto
    the app's German attribute keys (`material`, `zusatz`, `hersteller`, `farbe_name`, `farbe_hex`,
    `durchmesser_mm`, `temp_duese`, `temp_bett`, `nenngewicht_g`, `leergewicht_g`, `bruttogewicht_g`, `nfc_uid`,
    `bambu_tray_uuid`, `tray_info_idx`) in category `Filament`. Without a name the app builds it; without a quantity
    the empty and gross weight give it, otherwise the nominal weight (a new spool is full). A tag UID that another
    spool of the copy has is refused (after one refresh, in case the copy is out of date); the app's own 409, whose
    `details` name the field (`attributes.nfc_uid`, `attributes.bambu_tray_uuid`), is answered the same way after a
    refresh, naming the spool that has it if the copy now knows it. The app's lookup route
    (`GET …/items/lookup`) is not used: the copy is the lookup, also without the internet. Writing the tag
    stays a request of its own (`POST /api/nfc/write`), so the panel asks for the tag again after the create.
  - **Link** (`link`, the panel's "link an existing spool"; to-do `bridge-link-via-spool-fields`): reads the item
    from the app (a part or an unknown ID is 404; a spool that already has another tag UID or AMS spool ID is refused
    unless `replace` is `true`; one linked this way already is answered without a write), then sends **only the keys
    that change** – `nfc_uid`, `bambu_tray_uuid`, `tray_info_idx` – to the app's key-only route
    `PATCH /api/admin/inventory/items/{id}/spool-fields` (app v1.8.1 and newer; `setSpoolFields` of the client),
    which changes them in one statement and no other attribute. So a weighing, a booking or an edit that reaches the
    app between the bridge's read and its write keeps its values; a PATCH of the whole item would put back the
    weight read before, and the read itself wakes the outbox, which may send a waiting booking in exactly that gap.
    **The bridge sends no PATCH of a whole item** at all (the client has none), so the app's token for the bridge
    needs no right to one. The route's 409 is answered as a create's. Its 404 is a spool removed meanwhile or an
    **app older than v1.8.1** without the route; a second read of the spool tells which: 404 `not_found` for the
    first, 503 `unavailable` with "the app is too old to link spools: it needs version 1.8.1 or newer"
    (`spools.appOutdated`, a warning in the log) for the second. There is no fall-back to the whole item: nothing is
    changed.
    **Two links for one spool at the same moment (to-do `spool-link-race-conditional-write`):** both would pass the
    `already_linked` check on what they read, so each write carries **`if_current`**, the value it read of every
    identity key it changes (`nfc_uid`, `bambu_tray_uuid`; `null` = the spool had none). The app writes only while
    the spool still has them; of two links only the first writes. The other gets the app's 409 with the code
    `precondition_failed` (told apart from the 409 of a taken tag by `appError.code`), takes the app's state into the
    copy and is answered as **`already_linked`** (`spool` = what the spool has now; nothing was written, no partial
    state). One exception: if the spool now has exactly the tag and spool ID that link wanted (the same scan twice,
    or a retry whose first attempt got through) it is answered like a success. An app that does not know
    `if_current` (before the release that added it) ignores the field and writes unconditionally, as before – the
    link keeps working, only the race stays open there.
  - **API** (`src/routes/spools.ts`, `allow('admin', 'panel')`, not the slicer; schemas in `src/shared/spools.ts`):
    `GET /api/app-access` – `{ configured, source: app|fake|null, missing_variable, reachable, refreshing,
    last_attempt_at, last_success_at, spool_count, sync_interval_minutes, last_error: { code, message, at } | null }`
    (the message in the language of the request); `POST /api/app-access/refresh` – the same after a refresh (with
    `after`: one more follows a refresh under way), or the failure; `GET /api/spools?q=&limit=` – `{ spools, synced_at }`, every word of `q` in name, material, colour,
    colour code or maker, by name (default 50, at most 200); `GET /api/spools/by-nfc-uid/{uid}` and
    `GET /api/spools/by-tray-uuid/{uuid}` – a `Spool` or 404; `POST /api/spools` – 201 with the `Spool`;
    `POST /api/spools/{id}/link` with `{ nfc_uid?, bambu_tray_uuid?, tray_info_idx?, replace? }` – 200 with the
    `Spool`. Errors: with the access off 503 naming the two variables; the app unreachable, refusing the token or
    failing 503 (`unavailable`), a link to an app older than v1.8.1 503 (`spools.appOutdated`), a time-out 504; the app's validation 400 with its fields as `app.<field>` in
    `details`; 409 as `SpoolConflict`: the usual error plus `spool`, with the reason in `details[0].path` –
    `spools.nfc_uid_taken`, `spools.tray_uuid_taken` (`spool` the one that has it, `null` if unknown),
    `spools.already_linked` (`spool` the spool itself), `spools.bambu_spool` (an original Bambu spool – maker
    "Bambu Lab" in any spelling (`isBambuMaker`) or a Bambu spool ID – gets no NFC tag; only a 4-byte UID, its own
    RFID tag's, is taken as `nfc_uid`, as the load window learns it), `spools.conflict`. Texts in `en` and `de` (`spools` in the
    catalogs).
  - **Later:** the slot assignment (AP-33) reads spools of the copy with `find`/`findByTrayUuid` of the service
    (see "AMS slots and spool assignment"); the outbox
    (see "Outbox") uses the same client, and every request of the copy that succeeds lets its waiting entries go. Tried with the fake app and against a fake of the
    app's HTTP API (`test/app/fake-app-server.ts`), and on 2026-12-18 against the app itself (v1.7.1, AP-32): the
    token set on the server with `set-app-access.sh`, the first sync read the spools.
- AMS slots and spool assignment (AP-33, step 1; built 2026-12-18, **not yet tried at the printer**): which spool of
  the app sits in which AMS slot or the external holder, writing a slot for its spool and selecting the slot's K
  profile. `src/services/slots/` (no Hono): `service.ts` (the rules and the watcher), `store.ts` (the SQL),
  `rules.ts` (the watcher's rules, pure), `setting.ts` (spool → slot values, pure), `source.ts` (where the slots
  come from); `src/routes/slots.ts`, schemas in `src/shared/slots.ts`; on the printer side `commands.ts`,
  `kprofile.ts`, `writeSlot`, `checkSlotFeed` and `rereadSlot` in `control.ts` and the slot details in `model.ts`.
  - **Address:** `ams_id` + `tray_id` – an AMS slot (`ams_id` 0–3 with `tray_id` 0–3; an AMS HT 128–135 with
    `tray_id` 0, Bambu Studio's numbering, no AMS HT here) or the external holder (`ams_id` 255, `tray_id` 254).
    Never one AMS assumed: the slots are what the report names.
  - **Slot details** (`PrinterStatus.slots`; internal, never in the snapshot): per AMS tray and for the external
    holder (`vir_slot` id 255, else `vt_tray`) the raw tray `state` (10 empty, 1/17 inserted, 5/21 reading, 27 read
    or rotating, 11 ready; spike B), the presence as in the snapshot, `tray_type`, `tray_info_idx`, `tray_color`
    (`RRGGBBAA` as reported), the nozzle temperatures (strings in `vir_slot`), `tray_uuid` and `tag_uid` (`null`
    when absent or all zeros), `cali_idx`, `remain`, Bambu spool or not, in use (no feed while the AMS reads the
    slot, see the state model), `reading` (its bit of `tray_reading_bits`) and `hall_out` (its bit of
    `tray_hall_out_bits`: filament at the slot's outlet, the whole time it is loaded and for a moment during a feed
    check; both by unit × 4 + slot, `null` for an AMS HT and the external holder). Tested against the recordings.
  - **Fresh slot values** (to-do `slots-stale-after-reconnect`): the store merges reports and keeps the last
    values across an outage, and the protocol allows partial reports. So after a (re)connect the slot list is the
    one of before until the new connection's reports say otherwise – a first report that is partial (a
    temperature, say) would pass it off as the printer's now: a slot that was empty before the outage as empty,
    and the next full report as an insertion. **Proof that a slot's values are new:** a status report of the
    current connection has itself carried every piece of the report the slot details are decoded from
    (`SLOT_PARTS` in `model.ts`) – the AMS units with their trays (`ams.ams`), the bit fields beside them
    (`tray_exist_bits` for the presence, `tray_reading_bits`, `tray_hall_out_bits`), the feed
    (`device.extruder.info` with `snow`, and `ams.tray_now`), `gcode_state` (which decides whether a slot named
    as the feed is only being read) and the external holder (`vir_slot`, or `vt_tray`) – **and what else the
    guards of the slot commands read:** `ams_status` (a filament change under way; no slot value, but the only
    thing that keeps a write, a feed check or a re-read away from an AMS that loads or unloads while the printer
    is idle, started at its screen) and the nozzle (`nozzle_diameter`, `device.nozzle.info`: the K profile of a
    written slot is chosen for it, and with the nozzle of before an outage the wrong one would be selected
    without a word; and `nozzle_type`, the nozzle's code beside the diameter, whose flow type a start compares
    the file with; the two at the top count as fresh while the nozzle's own entry of this connection names both,
    since nothing reads them then). Each piece is one value of
    the merge: an array or a plain value, which a report replaces whole – so a report that carries the AMS units
    leaves no unit and no tray of before behind, and **a unit it does not name is gone from the slot list, not
    kept** – or, for `vt_tray`, an object, which counts only when the report leaves out none of the keys the
    merged one has. The trays alone are not enough: with the presence bits of before a new tray reads as absent,
    with the feed of before the slot that feeds reads as free. A piece the merged report does not hold at all is
    not asked for (a printer without an AMS, the very first report). The answer to a command is no status report
    and proves nothing. The reducer keeps what was carried per connection (`slot_parts`, emptied at every connect
    and disconnect); `slotPartsMissing(state)` names the pieces still of before. **Until it is empty nobody acts on
    slot values:** the slot source of the store (`slotSourceFromStore`) reports the list as not fresh – as it does
    without a connection – and calls no listener, so the watcher neither releases nor assigns, `PUT` answers 503
    and whoever else listens to the source hears nothing; and the control refuses `writeSlot`, `checkSlotFeed`,
    `rereadSlot` and the extended control's `loadFilament` and `unloadFilament` with 503 (the log names the missing
    pieces). `GET /api/slots` and the snapshot go on showing the last values, as during an outage – marked as such,
    see "Visible" below. In practice the wait ends with the answer to
    `pushall`, which the bridge asks for at every connect: **every one of the 5590 status reports in the 26
    recordings carries all pieces, the first one after each recorded connect included** (the test says so), so on
    firmware 01.03 nothing changes. The queue has the same rule for `gcode_state` (`namesGcodeState` in
    `src/services/queue/wiring.ts`). The start, the plate scan and the print controls have the same kind of rule
    for what they read ("Fresh after a reconnect" in the printer control above); the extended control waits for
    this connection's state ("Extended control").
  - **When the slot values do not come** (to-do `slots-not-fresh-visible`; `src/services/printer/slot-resync.ts`,
    wired for the real printer in `src/index.ts`): a piece the merged report holds and the printer never sends
    again – a firmware that drops a field while the bridge runs, an answer to `pushall` that got lost – would
    leave the slots not fresh for as long as the connection lasts, and nobody would know why. So, **while status
    reports arrive**: 10 s after the connection was made (`SLOT_RESYNC.graceMs`) with a piece still missing, the
    log gets **one warning that names the missing pieces – once per connection, not per report** – and the bridge
    asks the printer for a full report again (`pushall`, as the connection does after every connect; scope
    section 4 item 2). **Asked again only with a growing pause and a bound:** a second time no sooner than 60 s
    after the first, a third no sooner than 5 minutes after the second, then no more (`pausesMs`). The count
    starts anew only once the slot values were current – not at a reconnect, which brings its own `pushall` – so
    a connection that comes and goes cannot make the bridge flood the printer: three extra requests at most per
    time the slots stay not fresh, never sooner than 10 s after a connect. When the reports carry everything
    again the log says so once. No timers: each step is taken when a status report arrives, and time is counted
    on a monotonic clock. A printer that sends no status report at all is another matter (`printer_silent`
    below, and the 10 s rule of every command). **What asking cannot cure:** a piece the printer has stopped
    sending for good – then the warning stays, and a restart of the bridge, which forgets the merged report, is
    the cure (after a firmware update of the printer, restart the bridge). On none of the 26 recordings does any
    of this fire (the test replays them all).
  - **Visible** (`fresh`, `stale_since`, `stale_reason`; additive, old clients read `slots` as before):
    `GET /api/slots` and the live `slots` message say whether the reported values are the printer's right now.
    `fresh` `false`: they are the last ones known, to be shown as such and not as fact, and a `PUT`, a feed check
    and a re-read answer 503 until it is `true`; the assignments are the bridge's own and stay valid.
    `stale_since` is the time of the last report that showed the slots as the printer's (`slots_as_of` of the
    reducer: the list is as of then; `null` when there has been none since the bridge started). `stale_reason`:
    `no_report` (nothing heard of the printer since the bridge started), `printer_unreachable`, `printer_silent`
    (connected, but no status report since the connect or for more than 10 s), `awaiting_slots` (connected and
    reporting, but the reports since the connect have not carried the slot values – the state this to-do is
    about). The simulation's source does not say why: its slots are stale only while it plays an unreachable
    printer. **Live:** freshness changes without any event of the slot assignment – a printer that goes quiet –
    so every check of the live feed (250 ms) compares it with what each client was last told and sends the list
    again with `event` `null` when it differs; a message of an assignment says it too. The same compare covers
    `spools_stale` and `spools_synced_at` (declared in the live message), so a copy that stops or starts being the
    app's sends the list alone. A change of what the printer reports of an AMS slot still sends no `slots` message
    (the snapshot shows the AMS); one of the external holder's material or filament ID does (Release, below).
  - **The spool shown follows the app** (to-do `spool-copy-stale-weight`; since 2026-12-19 read fresh by tag, see
    "Fresh by tag" under the app access): a slot's `spool` is the copy's, and the
    copy used to change only by the periodic refresh, so a spool weighed in the app and then put into a slot showed
    its old weight for up to `APP_SYNC_MINUTES` (seen on the server on 2026-12-19). Now every assignment (`put` of
    the slot service: by hand, after a scan, an original Bambu spool by its spool ID) refreshes the copy in the
    background, with `after` – a refresh under way may have read its list before the weighing – and every change of
    the copy (a refresh that succeeded, a create, a link, a booking's answer; `SpoolService.subscribe`) sends the
    list again with `event` `null` while a slot holds a spool. The assignment never waits for the app: without the
    internet it stands, and the copy stays as it was. **The app says when a spool changed:** after a weighing, an
    adjustment, an edit, a delete, a booking it assigns afterwards or an import of filament, the admin's browser
    calls `POST /api/app-access/refresh` of the bridge it has set up (the same admin token as for the printer view;
    a second change within a moment is one call), so the copy and the slots list follow within a second. Nothing
    new opens towards the bridge: it is the browser that already reads the printer, and the app's Worker never
    calls the bridge. It is a hint, not a promise – a change made where no bridge is set up (another device, a
    script with an API token, a phone away from home) reaches the copy with the next periodic refresh, as before,
    and so does every change for a bridge or an app from before this (the route is from v0.3; before it joined a
    refresh under way instead of following it). The app's printer tab also takes a slot's grams from its own
    inventory, not from the copy (app v1.16.0). The panel's AMS card has the same refresh as a button in its head
    (see the touch panel, AP-45, above).
  - **The refusal while the slots are awaited** (`slotsAwaitedError` in `control.ts`): `PUT /api/slots/…`,
    `…/check` and `…/reread` answer 503 `unavailable`, as for a printer out of reach, but with a text of their own
    in English and German ("The printer is connected, but since the connection was made it has not yet reported
    what is in the AMS and on the external holder …") and `details[0].path` `slots.awaiting_slots` – the way the
    bridge names a reason below its ten error codes (`nfc.<reason>`, `preflight.<code>`), so that no client meets
    an error code it does not know. A printer that is unreachable or silent keeps `slots.printerUnknown`,
    without `details`.
  - **For the panel and the app** (not built here): with `fresh` `false`, keep the slot view but mark it – greyed
    values and a line "as of 19:42" from `stale_since` – and disable "assign", "check feed" and "read again". The
    line by `stale_reason`: `awaiting_slots` → "Waiting for the AMS's state from the printer" (the printer page
    beside it is live, so never "printer unreachable"; it resolves by itself within seconds, the bridge asks
    again); `printer_unreachable` → "Printer not reachable"; `printer_silent` → "No report from the printer";
    `no_report` → "Not yet heard from the printer". A 503 with `details[0].path` `slots.awaiting_slots` shows its
    message as a passing hint, not as an error.
  - **Writing a slot** (`writeSlot`): only to a printer that may take commands (reachable, a fresh report) and
    whose slot values are of this connection (above).
    Refused (409) while another command waits for its confirmation (and a start or a plate scan is refused while a
    slot is written), during a filament change, for the slot that feeds the extruder, for an AMS slot that is not
    present or not ready (`state` 11 with its tag fields reported – until then it may still turn out to be a Bambu
    spool –, or `state` 9 with its read done, below), and **always for an original Bambu spool** (own text); 404 for a slot the report does not name; the
    external holder has no sensor and no state, so neither check applies to it. Sends `ams_filament_setting` – for
    an AMS slot with exactly the seven fields of spike B (`ams_id`, `tray_id`, `tray_info_idx`, `tray_color`,
    `nozzle_temp_min`, `nozzle_temp_max`, `tray_type`; value types as recorded), for the external holder (the
    bridge's 255/254) as `ams_id` 255, `tray_id` 0, `slot_id` 0, the way Bambu Studio wrote it in the recording
    `print-external` (the printer's echo at 00:07:02, success, `vir_slot` changed) – and counts it as done only
    when a later report shows material, filament ID, colour (by RGB, any case) and both temperatures in the slot
    (10 s, then 504). A `FAIL` answer or a lost connection fails fast, as for every command.
  - **Ready without a filament set (`state` 9, `isTrayReady`):** a slot the AMS has read, that has no Bambu tag and
    for which the printer keeps no filament setting (its screen shows "?"), reports `{ id, state: 9 }` and nothing
    else, with its bits of `tray_exist_bits` and `tray_read_done_bits` set, until somebody sets its filament
    (`../docs/HARDWARE.md`, 2026-12-30). The model takes it as `bambu: false` once its read-done bit is set and its
    read bit is not; everything that asks for a ready slot – the write, the feed check, the re-read, the load window,
    the panel – takes 9 like 11 then. Only the comparison of tags after a slot was seen empty (`shownTag`) does not:
    what a slot filled during a print shows without a read was never recorded with 9.
  - **Feed check and re-read** (to-do `ams-slot-check-and-reread`; built 2026-12-18, **not yet tried through the
    bridge** – the two commands are confirmed on the P2S with an AMS 2 Pro from the screen and over MQTT,
    `../docs/HARDWARE.md`): `checkSlotFeed` sends `ams_select_slot`, `rereadSlot` sends `ams_get_rfid`, both
    `{ sequence_id, command, ams_id, slot_id }` and only for an AMS slot (400 for the external holder, which has no
    feeder and no reader; an AMS HT passes the address check, untried). Both need a printer that may take
    commands, and refuse (409, `requireFeederSlot`, shared with the mock) while another command waits, during a
    print (preparing, printing, paused) or a filament change, and for a slot that is empty, loaded (`in_use`) or
    not ready (`state` 11, no read bit); 404 for a slot the report does not name. The re-read also refuses unless
    the extruder is empty (feed `none`; a loaded AMS slot, the loaded external spool or an unknown feed refuse):
    the AMS reads no tag then. Both count as busy while they run, so a start, a plate scan and a slot write wait
    or refuse. A `FAIL` answer or a lost connection fails fast. **Feed check:** confirmed by a later report that
    shows the slot's hall bit or `state` 27, done when it is back at 11 without the hall bit, within 10 s
    (`DEFAULT_SLOT_CHECK_TIMEOUT_MS`; about 3.6 s at the printer), otherwise 504. The loaded slot is refused: it
    sits at 27 with its hall bit already, so a check of it could not be confirmed. **Re-read:** started when a
    later report shows the slot being read (1, 5, 17, 21 or its read bit; 10 s,
    `DEFAULT_SLOT_READ_START_TIMEOUT_MS`), done when the slot is back at 11 without the read bit and with its tag
    fields reported (60 s, `DEFAULT_SLOT_READ_TIMEOUT_MS`; about 21 s for a third-party spool, 37 s for a Bambu
    spool, whose fill level is estimated again at 27 before 11); a Bambu spool is done only once it reports its fill
    level (`remain` ≥ 0) as well – it is ready with its tag fields about 18 s before (`slot-insert`) – and if that
    never comes, the answer is the slot as last read when the 60 s are up; 409 when the spool is pulled out meanwhile. The
    answer carries the slot as read. Tested with synthetic reports and against the re-read the printer's screen
    started in `slot-insert` (`ams_get_rfid` at 23:43:18: 1 at 23:43:19, ready at 23:43:39). That recording also
    holds four `ams_select_slot` from the screen (23:38–23:43) with no hall bit or `state` change in the reports –
    unlike the test of 2026-12-18; the hardware test will tell whether the confirmation holds.
  - **K profile** (decided by the owner on 2026-12-18; no K-profile field in the app): `extrusion_cali_get`
    (`filament_id: ""`, the nozzle as `"0.4"`) and its answer, which `parseCommandReply` hands out whole
    (`CommandReply.body`; `parseKProfiles` reads `filaments`: `cali_idx`, `filament_id`, `name`, `k_value`,
    `nozzle_diameter`, `extruder_id`), within 5 s. Finding no profile the printer answers `result: "fail"`,
    `reason: "Not find"` with `filaments: []` (recordings `session`, `filament-setting`, `print-external`): an
    empty list, not a failure – the command's own answer is looked at before the general `FAIL` rule.
    `chooseKProfile`: exactly one profile with the spool's filament ID
    (any case) and the nozzle's diameter gives its `cali_idx`; none or several give `-1`, the printer default. Only
    when that differs from the slot's reported `cali_idx`, `extrusion_cali_sel` (`tray_id` global – unit × 4 +
    slot, 254 for the external holder –, `ams_id`, `slot_id` – 0 for the external holder –, `cali_idx`,
    `filament_id`, the nozzle as a string), confirmed by a report that shows the slot's new `cali_idx` (10 s). The
    result names it: `k_profile.status` `set`, `unchanged` (selected already), `default` (`-1`) or `failed`, with
    `cali_idx`, `name` and `reason` (`matched`, `none`, `ambiguous`). **A K step that fails** – no nozzle known, no
    or a `FAIL` answer, no confirming report – **does not undo the filament values**; it is logged and the result
    says `failed`. **Not sent by the bridge yet:** `extrusion_cali_sel` is built as Bambu Studio sends it; for the
    external holder (`tray_id` 254, `slot_id` 0, `cali_idx` -1) the recording `print-external` shows Bambu Studio
    sending it with success (00:07:02), as it shows the external form of `ams_filament_setting`. The hardware test
    has to confirm `extrusion_cali_sel` for an AMS slot and with a profile other than -1, and that the report then
    shows the slot's new `cali_idx`.
  - **The K profile again before a print** (AP-33 step 3, to-do `kprofile-reselect-before-print`; built 2026-12-18,
    **not yet tried at the printer**; scope section 4 item 5: the printer can lose a slot's profile, e.g. after a
    restart). In `startPrint`, after its pre-flight passed and before `project_file`: for every slot the print's
    mapping uses (`slotsOfMapping`: the AMS slots of `ams_mapping2`, or the external holder) that holds a spool the
    bridge wrote (`assignedProfiles` of the slot service: every row but `bambu`, with its `cali_idx` and the spool's
    filament ID the bridge writes for the spool now), `planKProfileReselection` (`kprofile.ts`, pure) decides: the
    slot shows the profile the bridge chose last **and the bridge chose it for the nozzle the printer has now** →
    nothing (the common case); another one, no choice kept, or a choice made for another nozzle or for none known →
    **choose again**, never send the old choice: the printer's list for the nozzle it has now
    (`extrusion_cali_get`, once for all slots), the one rule `kProfileTarget` (also the K step's after a write):
    exactly one profile with the filament ID and the nozzle → that one, also over another the slot shows; none or
    several → the printer default, unless the slot shows a profile that fits – one of several a person selected at
    the printer stays (never back to "no profile" while one fits). `extrusion_cali_sel` only when the choice differs
    from what the slot shows, and the slot assignment keeps the choice with the nozzle diameter (`keepKProfile`, its
    `cali_idx` and `cali_nozzle`), so the next start sends nothing – also when the choice is the printer default. Never touched: a slot that may hold an
    original Bambu spool by `writeSlot`'s condition (`bambu` true, or an AMS slot whose tag fields are not reported:
    `bambuSpoolStatus`). Nothing sent and a warning: no such slot in the report, a slot being read, no `cali_idx`,
    the spool unknown, or **a slot that no longer shows the filament ID the bridge writes for its spool** (set to
    another filament at the printer, or the spool changed in the app since; the assignment keeps no copy of what was
    written, so the spool's filament ID now stands for it). Each selection is confirmed by a report showing the
    slot's `cali_idx` (10 s), all of it within 30 s
    (`DEFAULT_K_PROFILE_RESELECT_BUDGET_MS`; a slot not reached in time gets a warning), and the control is busy
    meanwhile. **The nozzle is kept with the choice** (`fix/kprofile-nozzle`, to-do `kprofile-nozzle-with-choice`)
    because the printer keeps a slot's `cali_idx` through a nozzle change: the same index with another nozzle would
    otherwise look unchanged, and a profile chosen for the old nozzle would stay. The profiles are matched by filament
    ID and nozzle diameter only (`profileFits`), so the diameter is the whole nozzle key (the nozzle type is not part
    of the match). The diameters are compared as the list does (`sameDiameter`, 0.001 mm). **A choice kept without its
    nozzle** (`cali_nozzle` NULL: every row from before migration 0018, or a choice made while the printer reported
    no nozzle) **is chosen again**, not trusted: that costs one read of the printer's list at the next start, sends
    nothing when the slot already shows the right profile, and keeps the nozzle, so it happens once per slot; the
    other way (trusting it) would leave a profile of the wrong nozzle in place, which prints with a wrong pressure
    advance. The choice again is the same rule as always, so it never touches a slot that may hold an original Bambu
    spool. A printer that reports **no nozzle** at the start leaves nothing to compare or choose by: the choice
    stands, as before. Only slot values of this connection count (`slotPartsMissing`): right after a reconnect, before a
    report carried the AMS again, the merged report may show the profiles of before a restart of the printer, so
    every such slot gets a warning and nothing is sent. **A selection that fails does not stop the start:** it is
    logged, and the job keeps a warning `k_profile_not_selected` (scope `moment`, `target` the slot) after the
    warnings of its pre-flight result (`preflight_result.warnings`, in place of those of an earlier start; a job
    without a kept result gets one of phase `start` carrying only them); the panel's job details and the app's job
    card show it as they show the pre-flight's warnings ("The K profile of slot A1 could not be checked or selected
    again before the start: the printer may print this filament with its default K value."). The printer then prints
    with whatever profile it has. A printer gone away meanwhile ends the start as before (503 at the second gate).
    When every profile is as chosen – the common case – nothing is sent but `project_file`, and the hook runs in the
    same tick as before (a replay of the recorded start `print-ams` says so). The recordings show `cali_idx` in
    every status report for every filled tray and the external holder (`vir_slot`), always -1 (no slot had a profile
    of its own); an empty tray reports none. Whether the printer really loses a selected profile, and when, whether a
    selection on an idle printer comes back in the slot's `cali_idx`, whether an index survives adding or deleting
    profiles, and whether a slot keeps its index after a nozzle change (then the bridge would see no difference and
    send nothing), only the printer can show. The control mock keeps the profiles it selected, so it selects
    nothing again; its K step after a write uses the same rule.
  - **Spool → slot values** (`setting.ts`): the material trimmed and in upper case as `tray_type`, the copy's
    `filament_id` as `tray_info_idx`, the colour `#RRGGBB` as `RRGGBBFF`; a spool without one of them is refused
    (409, naming the spool and what to set in the app). The nozzle temperatures are the spool's when it has both,
    otherwise by the material family (the letters it starts with, so `PLA-CF` is PLA): PLA 190–230, PETG 220–260,
    ABS and ASA 240–270, TPU 200–250, PA and PC 260–290, any other 190–250 °C.
  - **Assignments** (`slot_assignment`, migration `0007_slot_assignment.sql`): one row per slot, a spool in one slot
    at most, `source` `manual`, `bambu` or `scan` (written by the bridge like a `manual` one, but after an NFC scan:
    the load window calls `assign` with it), the Bambu spool ID of a `bambu` row,
    `assigned_at`, `cali_idx`, the K profile selected last (`null` for a Bambu spool or after a failed K step), and
    `cali_nozzle` (migration `0018_slot_cali_nozzle.sql`), the nozzle diameter in mm the choice was made for (`null`
    when unknown: rows from before 0018, a Bambu spool, a failed K step; set by `assign` from the write's result and by
    `keepKProfile`; internal, not in the API). It is the one key to see that a nozzle change made a choice stale.
    No foreign key to the copy, which a refresh replaces whole; an assignment whose spool left the copy is listed
    with `spool: null`. It survives a restart.
    - **Assign** (`PUT`): needs fresh slot values (503), a slot the report names (404), the app access (503) and the
      spool in the copy (404). A slot with an original Bambu spool is never written: it takes only the spool whose
      `bambu_tray_uuid` is the slot's `tray_uuid` (otherwise 409), with `k_profile: null`, and not while the slot
      is `unverified` (409 `bambuUnverified`: the spool ID may be the spool before; re-read the tag). A spool with a Bambu
      spool ID goes by hand only onto the external holder (409 `bambuSpoolElsewhere` for any other AMS slot: the
      AMS recognises it itself, and the watcher would take it back to the slot that shows its ID). Any other slot is
      written first and assigned only when the write was confirmed; a spool assigned elsewhere moves (the other
      slot is released with `moved`), and another spool the slot held is released with `replaced`.
    - **During a print** (owner, 2026-12-19, decision 3 of to-do `print-multi-spool-runout`; **not tried at the
      printer**): a slot the running print feeds from is **never written** – the slot that is loaded while the
      printer works on a print (`in_use` with the state `preparing`, `printing` or `paused`,
      `SlotObservation.printActive`), and every slot the print's record maps a filament to
      (`PrintHistory.printsFrom`, loaded right now or not). A spool whose **material and filament ID** are the ones
      the slot reports (`tray_type`, `tray_info_idx`; trimmed, any case; the colour does not count) is assigned
      all the same, without a word to the printer and with `k_profile: null`: the spool swapped in after a run-out.
      Its assignment opens the next segment of the print ("Print records"). Any other spool is refused with 409 and
      what the slot is set to (`printFeedsMismatch`: "A print is running from this slot, so the bridge writes
      nothing to it now. During the print it takes only a spool with the material and filament ID the slot is set
      to (PLA, GFL99); this spool has PETG, GFG99. …" / "Aus diesem Fach läuft gerade ein Druck, …"), and one for a
      slot that reports neither with `printFeedsUnknown`. Before this the loaded slot was refused outright
      (`slotInUse`), which it still is without a print. A slot whose original Bambu spool the AMS **has read** goes
      by its spool ID as ever (that writes nothing either). In a slot that still shows the Bambu spool before it
      (`unverified`) an original Bambu spool is kept with its own spool ID (`source: 'bambu'`), any other as
      `manual` or `scan`; **the tag fields of an unverified slot end no assignment** (they are the spool's before:
      only the slot reported empty does), and once the AMS reads the slot the usual rules apply – a third-party
      row gives way to the Bambu spool read there. The slot keeps what it was set to: its colour and K profile are
      not touched during the print, and the next start selects the K profile again; a colour clearly unlike the
      spool's brings the pre-flight warning `spool_color_mismatch` until the spool is assigned again without a print. `feedsPrint` and
      `requireFitsPrint` answer the same for the load window. The `unverified` mark is **kept in the database**
      (migration `0021_slot_unverified.sql`): a restart in the middle of such a print, or after it before the AMS
      has read the slot, keeps the assignment – the old tag fields neither end it nor give the slot back to the spool
      before by its old spool ID (which then took the rest of the print and the next one); a slot the AMS read at
      the printer's boot, before the bridge's first report, shows another tag and is verified (**Unverified** below).
    - **Release** (`DELETE`): forgets the assignment. For an AMS slot nothing is sent to the printer (the AMS
      reports its spool by itself). **The external holder** (to-do `external-holder-release-clears-printer`, owner
      2026-12-19) has no sensor, so the printer kept the filament setting the assignment wrote, and the panel and the
      app showed it as an unassigned spool: its release first resets the holder at the printer
      (`clearExternalHolder`) – with or without an assignment – and only then forgets. The reset sends
      `ams_filament_setting` addressed as the assignment writes the holder (`ams_id` 255, `tray_id` 0, `slot_id` 0)
      with `tray_info_idx` "", `tray_type` "", `tray_color` `FFFFFF00`, `nozzle_temp_min` 0 and `nozzle_temp_max` 0
      (`EXTERNAL_RESET_SETTING`), once, and counts it as done when a later report shows the holder with neither a
      material nor a filament ID (10 s). Nothing is sent to a holder that reports empty already (`already_empty`).
      **Refused** (409, the assignment stays, `requireClearableExternalHolder`, shared with the mock) – deny by
      default: only in a known idle state (idle, finished, failed). So never during a print (preparing, printing,
      paused; `externalPrinting`: remove the assignment or clear the holder after the print), whichever slot it
      feeds from – a print started from the screen or a slicer may use the holder later – never in a state the
      bridge does not know
      (`unknown`: an unnamed `gcode_state` such as INIT, or none; `externalStateUnknown`), never while the printer
      feeds from the holder (loaded; `externalLoaded`: unload first), never during a filament change or while another
      command waits. In the seconds after a reconnect, before the printer has reported the slots, it is refused with
      503 `awaiting_slots` and **the assignment stays** (try again; panel and app show the hint). **A printer that
      ignores or refuses it** (the report still shows a material or a filament ID after 10 s, a `FAIL` answer, a lost
      connection, a failed publish) is logged with what the holder still shows and answered `not_confirmed`; the
      bridge never sends it again by itself. A printer that is unreachable or silent (no report within 10 s), or
      whose report does not name the holder, gets nothing (`not_sent`). **In both cases the assignment is forgotten
      all the same**; `printer_reset` in the answer says how it ended, and the panel and the app say so.
      **Clear holder** (to-do `external-holder-reset-without-assignment`): the panel's slot details and the app's slot
      sheet offer the same `DELETE` whenever the external holder reports a material or a filament ID. With an
      assignment it is labelled as on an AMS slot ("Remove" / "Entfernen" in the app, "Remove assignment" on the
      panel), and its confirmation says the holder is reset at the printer too; "Clear holder" / "Halter leeren" only
      when there is no assignment (a calm secondary button and its own confirm text, "only the printer's setting").
      The bridge's refusals show as it words them. **After a move:** when the holder's
      spool is assigned to an AMS slot (the holder's assignment ends with `moved` – through the API, a scan or the
      watcher), the slot service resets the holder in the background by the same rules; the assignment is done first
      and never fails because of it (the reset starts only after it is stored), and a refusal (a print, an unknown
      state, a command waiting), a printer out of sight or `not_confirmed` is only logged. Not when the watcher takes
      an original Bambu spool back to the AMS slot that shows it within 10 s (`HOLDER_WRITE_SETTLE_MS`) of the bridge
      writing the holder for it: the next assignment writes the holder anyway, so one write and one reset are saved.
      **The list follows the holder:** a change of what the printer reports of a slot sends no `slots` message by
      itself, but "Clear holder" is offered by the holder's reported values – so the watcher sends the list (event
      `null`) whenever the holder's material or filament ID changes: a reset, a write, a setting at the printer's
      screen. The panel and the app take the same rule for "empty" as the bridge: neither a material nor a filament
      ID. **Sources of the values:** the
      reset Bambu Studio sends for a position (its AMS material settings' "Reset", and its own reset of a holder
      with an unknown preset: empty `tray_info_idx`, `setting_id` and `tray_type`, colour `FFFFFF00` or `FFFFFFFF`,
      temperatures 0 – read as protocol facts only, AGPL, no code taken), and the empty external tray OpenBambuAPI
      documents in `mqtt.md` (`tray_type` "", `tray_info_idx` "", `tray_color` `00000000`, temperatures "0").
      The bridge leaves out `setting_id`, as for every slot write (spike B), and the colour has no meaning without a
      material: the model shows no material and no colour for the holder then. **Not tried at the P2S yet.**
      **Live test:** `docs/PRINTER_TESTS.md`, last section (through the kiosk proxy on the server, after a print:
      `DELETE /api/slots/255/254`, then `printer_reset.status` `cleared` and `GET /api/printer` with the holder's
      material and filament ID `null`).
    - **Read-only** for the replay (`MOCK_PRINTER=replay`, the service's `readOnly`): the slots of a recording are
      no printer's now, so the watcher does not start and `PUT` and `DELETE` answer 503.
    - **Watcher** (fresh slot values only: every status report of a reachable printer once its connection's
      reports have carried the slot values; the simulation is polled every second): an AMS slot reported empty
      (`present === false`) is released (`removed`), never on an unknown
      presence and never the external holder, which has no sensor; once the AMS has read the slot (`state` 11;
      while it reads, the tag fields may be zeros for a moment) a slot of a Bambu spool that shows another
      spool ID or no Bambu spool any more is released (`tray_changed`), and a slot of any other spool that now shows an
      original Bambu spool is released (`bambu_spool`); an original Bambu spool in a slot without an assignment
      whose spool ID a spool of the copy has is assigned to it (`source: 'bambu'`), unless that spool's own slot
      still shows it or the slot is unverified. **Unverified:** during a print or with another slot loaded the AMS
      reads no tag (spike B), and a slot filled again then comes back with the values of the spool before, without a
      read state (`print-external` 00:15:04–00:15:14: 10 → 3 → 27 → 11). So a slot seen empty counts as unverified
      – per slot, kept in the database (`slot_unverified`, migration 0021, read back at the start; none in the replay)
      – until a report shows a read state (1, 5, 17, 21) or its read bit; **the way out is a
      re-read** (`POST …/reread`): the watcher sees its read states like those of a push, so the slot is verified,
      a known Bambu spool is assigned by its spool ID and any other slot keeps its assignment (the release rules
      wait for state 11, so tag fields that are zeros for a moment during the read release nothing); a confirmed
      re-read also verifies the slot when the watcher missed a report (the simulation is polled), and the watcher
      looks at the latest report once more before the answer. A slot never seen empty by the bridge counts as read;
      one seen empty before a restart stays unverified through it. The mark keeps the tag the slot showed before it
      was seen empty (`tray_uuid`, `tag_uid`, as the latest report at state 11 showed them; none when the bridge
      had not seen it), and **a slot that shows another tag once it is ready (state 11) was read** and is verified
      (`retagged`): the AMS reads every slot at the printer's boot, which may come before the bridge's first report
      – the smart plug switches the printer off after a print (AP-44), and a spool swapped in meanwhile would
      otherwise have kept the spool assigned without a write. A slot that showed a Bambu tag and now, ready, reports
      the tag fields as zeros (`bambu: false`) holds a third-party spool the AMS has read: verified too, so an original
      Bambu spool assigned without a write is released (`tray_changed`); zeros before state 11 or while the AMS reads,
      and tag fields not reported, clear nothing. The stale values of a slot filled again are always the
      tag it showed before, so they clear nothing. Without a known tag before (the slot was empty when the bridge
      first saw it) only a read verifies the slot: nothing is assigned by a tag that may be the spool's before. The
      external holder, which has no reader, never counts as unverified. A mark the database cannot take stays in
      memory, logged once. An
      unverified slot is neither assigned by itself nor offered as an unknown Bambu spool, and the API marks it.
      Every assignment and release is logged with the address, the spool's ID and the source or reason. Writing a
      slot while a print runs is allowed for any slot but the one feeding: the data does not change what
      the print feeds, and the AMS reads no spool during a print anyway.
  - **API** (`allow('admin', 'panel')`, not the slicer): `GET /api/slots` – `{ slots, fresh, stale_since,
    stale_reason }` (the last three: "Visible" above), every reported slot (by
    `ams_id`, `tray_id`) and the external holder last, each with `external`, `present`, `state`, `in_use`,
    `reported` (what the printer reports: `tray_type`, `tray_info_idx`, `color_hex`, temperatures, `cali_idx`,
    `bambu`, `tray_uuid`), `assignment`, `spool` (from the copy), `unverified` (the AMS has not read the spool since
    it was pushed in: the values may be the spool's before) and `unknown_bambu_spool` (a Bambu spool no spool of the
    copy knows, in a slot that is not unverified: the panel offers to create or link it); a slot the report does not
    name is listed while it has an assignment; `reported.remain_percent` is a Bambu spool's fill level as the AMS
    estimates it (`null` for any other spool and while it estimates). `PUT /api/slots/{ams_id}/{tray_id}` with
    `{ spool_id }` – `{ slot, k_profile }`.
    `DELETE /api/slots/{ams_id}/{tray_id}` – the slot afterwards with `printer_reset` (`{ status, at }` for the
    external holder: `cleared`, `already_empty`, `not_confirmed` or `not_sent`; `null` for an AMS slot). `POST /api/slots/{ams_id}/{tray_id}/check` –
    `{ moved_at, finished_at, slot }`; `POST /api/slots/{ams_id}/{tray_id}/reread` – `{ started_at, finished_at,
    slot }` (under `/api/slots`, not `/api/printer`: they act on one slot, answer with its `Slot` view and its
    assignment, and need the same token kinds as the slot routes). The live WebSocket sends `slots` messages to the
    admin and the panel (`{ type, event, slots }`: the list right after the first snapshot, then at every change
    with the event `assigned` or `released` and its reason: `released`, `removed`, `bambu_spool`, `tray_changed`,
    `moved`, `replaced`). Texts in `en` and `de` (`slots`, and `control` for the
    builders' checks).
  - **Mock hardware:** the control mock derives the slot details from the simulation (slot 0 holds the fake app's
    PLA Basic White by its spool ID, slot 2 a Bambu spool the fake app does not know), keeps what it writes and
    chooses the K profile from a fixed list (`GFG00` "Bambu PETG Basic" `cali_idx` 0, as recorded; `GFG99` "Generic
    PETG" `cali_idx` 1), so the whole path runs with `MOCK_HARDWARE=true`. Its feed check (2 s) and re-read (5 s,
    `MOCK_SLOT_TIMELINE`) take a while: the slot shows 27 with its hall bit or 5 with its read bit, the polled
    watcher sees the read, and meanwhile the mock is busy and refuses the other waiting commands as the real one
    does. It has no filament change, so of the real refusals it lacks only that one. The replay is read-only: no
    watcher, and a change of an assignment, a write, a feed check or a re-read answers 503. Spools go out of the
    simulated AMS and into it through two admin-only routes, registered only with the simulation (see "Load window
    after a scan", mock hardware).
- Load window after a scan (AP-33, step 2; built 2026-12-18, **tried with mock hardware only, not yet at the printer
  and the reader**): a spool scanned at the NFC reader goes into the slot it is pushed into. `src/services/spool-load/`
  (no Hono): `rules.ts` – what a scan opens, which slot took the spool, when the AMS has read it and what happens
  with a read slot, as pure functions without I/O or clock, tested also against the recording `slot-insert` – and
  `service.ts` (the window, its timers, its wiring); `src/routes/spool-load.ts`, schemas in
  `src/shared/spool-load.ts`. One window at a time, in memory. `src/index.ts` creates it only with the NFC reader
  and a slot assignment that may change (not the replay), and starts it after the slot assignment, which has to see
  every report first (released slots, `unverified`, a Bambu spool recognised).
  - **What a scan opens** (`tag_placed` of the NFC service; `classifyScan`): a tag whose UID a spool of the copy has
    (`findByNfcUid`, also without the app) opens a window of mode `load` for that spool, whatever the chip. An
    unknown MIFARE Classic 1K with a 4-byte UID – the tag of an original Bambu spool (scope section 4 item 8) – opens
    one of mode `learn`: the panel asks to push the spool into the AMS. An unknown NTAG opens none (`no_window`,
    `unknown_tag`: the panel's link sheet links a spool of the app without a tag), nor does another chip (`unsupported`) or a
    tag that could not be read (`unreadable`). **Only a tag a person placed is a scan:** one that lay on the reader
    when the reader came up – a start of the bridge, the reader plugged in again, PC/SC restarted
    (`already_on_reader` of `tag_placed`, see NFC, "Placed, or found") – opens nothing (`no_window`,
    `already_on_reader`), whichever tag it is, and neither does one the reader lost for a moment and found again,
    that was lifted for less than 10 s, or that lay under a scanned tag and shows again when that one is taken
    away (`back_on_reader`, see NFC, "Placed, or back"; `no_window`, `back_on_reader`). A spool parked on the
    reader must never give its values to whatever is pushed in next after a restart, a loose USB plug, a flicker
    of the reader or the scan of another spool on top of it. `POST /api/spool-load` is the deliberate way to open
    the window of such a tag. What such a tag does to a window that waits: "Other tags while a window waits".
  - **A tag held to the reader again** (owner, 2026-12-19: tap, close the link sheet or the banner, tap again – at
    a reader nothing can rest on that is the normal gesture): a tag that is back on the reader (`back_on_reader`)
    after the reader was empty for 1.5 s or more before it (`empty_ms`, `LOAD_RETAP_EMPTY_MS`) was held there
    again by a person, not lost by the reader (its own gaps are moments: 200 ms, half a second for a refused
    connect). It **counts as a scan** while no window is open – a tag no spool has is `unknown_tag` again, so the
    link sheet comes back until the tag is linked; a linked tag opens its window; the app is asked as for any scan
    – and while its own window waits, whose time starts anew (`extended`). The protections stay: a waiting window
    of another tag ends as for any tag that shows (`other_tag`) and nothing opens – a spool picked up again (X, Y,
    X) and a tag found under a scanned one look alike; a window whose slot is being read or set up is never
    touched; `already_on_reader` is never a scan.
  - **A tag held to the reader to be written** (the panel's link sheet after the link): while a write request
    waits for that very tag (`write.status` `waiting` with its UID as `expected_uid`, `POST /api/nfc/write`), the
    tag shown is no scan – `no_window`, `tag_write`, placed or back alike; a waiting window of another tag ends as
    for any tag that shows. The window opens once the write is through, by `POST /api/spool-load` with `uid`: one
    window, opened once, never one counting down behind the sheet while the tag is written, and the same whether
    the reader counted the tap as placed or back. A tap before the write was asked for is a scan as ever; the
    window it opened is the one the later `POST` takes (`extended`). A tag the write does not wait for is a scan.
  - **States:** `waiting` (120 s, `LOAD_WINDOW_MS`, no variable; 60 s in the scope until the owner asked for 120 s
    on 2026-12-19) → `reading` (a slot is set, the AMS reads it; the 120 s no longer count, the window may hold its slot for 75 s before the set-up is sent,
    `LOAD_HOLD_LIMIT_MS`, see "Hold limit") → `writing` (the bridge sets
    the slot up) → `assigned`, `unknown_spool` or `failed`; from `waiting` also `expired` (the spool counts as put
    aside) and `cancelled` (`cancel_reason` `user`, `replaced` by another scan, or `other_tag`: another tag showed
    on the reader without a scan, see "Other tags while a window waits"); from `reading` and `writing` back to
    `waiting` with a fresh 120 s when the spool is pulled out again (`slot_lost`). Every wait and limit of the
    window – the 120 s, the hold limit, the 3 s a slot must stay ready, the 45 s for a fill level – counts on a
    monotonic clock (`monotonicMs`, `performance.now()`), so that a wall clock set by NTP neither cuts one short
    nor stretches it; `expires_at` is the wall clock's time for what is left.
  - **Which slot** (`watchInsertion`): only one order exists, scan first and insert afterwards. A slot counts as
    filled during the window only when a fresh report of this window – or the latest fresh one when it opened –
    showed it empty (`present === false`) and a later one shows it present; never a slot that was full all along (a
    re-read shows read states too), never on an unknown presence, never the external holder. The first such slot
    is the slot; one filled later is not looked at. Several in the same report are `candidates`: the detection
    stops, the 120 s start anew and a person chooses (a scanned Bambu spool needs no choice: the slot assignment
    recognises it in its slot by its spool ID, and the window goes on with that slot). Nothing is detected from
    reports that are
    not fresh; a slot seen empty before an outage and filled after it counts. **Not detected:** a spool swapped
    faster than two reports (about a second), which never shows the slot empty – the slot is chosen by hand then.
  - **By hand** (`PUT /api/spool-load/slot`; `manualChoice`): an AMS slot that holds a spool, or the external
    holder, which goes only this way. A slot that stands ready is set up at once; one that is being read (or a
    candidate) after its read; one whose Bambu spool the AMS still measures after that. **Any other slot is refused
    at once (409):** an empty one, the slot the printer feeds from (`state` 27, `slotInUse`) and one that is
    neither ready nor being read (`slotNotReady`) – such a slot would never become ready, and the window would
    hold the queue for 75 s for nothing. A window of mode `learn` takes only one of its candidates.
    **A slot the running print feeds from** (`SlotService.feedsPrint`, "During a print" above) is the exception for
    a window of a known spool (`load`): chosen by hand or filled after the scan, it is set up **as it stands** once
    it reports its values again – no read is waited for (the AMS reads no tag during a print) and nothing is
    written; the slot assignment takes the spool if its material and filament ID are the slot's (`assigned`,
    `k_profile: null`) and refuses it otherwise (`write_failed` with that text; a choice by hand at once, 409). A
    filament change of the AMS – feeding the new filament to the nozzle – is waited out first, as for any set-up.
  - **Read** (`advanceRead`): the slot is read when it is at `state` 11 without its read bit and with its tag fields
    reported (until then it may still turn out to hold a Bambu spool). A slot without a filament setting stays at
    `state` 9 (above) and is taken once it stayed so for 3 s, also after a read: it has no fields to go by, and the
    fields came one report late once (`slot-insert` 23:45:42). After a read state was seen (1, 5, 17, 21 or
    the read bit) that is at once; without one – during a print or with filament loaded the AMS reads no tag and
    the slot is back within a second with the values of the spool before – only after it stayed ready for 3 s
    (`LOAD_SETTLE_MS`; the read starts about 2.5 s after a push), so that a read that begins late is not cut short.
    **An original Bambu spool is not done with the read:** the AMS goes on turning it to measure what is left
    (`slot-insert`: spool ID reported at 23:51:05, `state` 11 for a moment at 23:51:07, then `state` 27 with the
    hall bit and the feed on that slot until 23:51:25, `remain` -1 until 23:51:23). So a slot read as a Bambu spool
    is ready only at `state` 11 **with `remain` from 0** – the rule `rereadSlot` waits by – and the window stays
    `reading` until then, also when the slot assignment has already assigned the spool by its spool ID. That wait
    has its own limit, 45 s from the first report after the read (`LOAD_LEVEL_TIMEOUT_MS`; the AMS took 20 s),
    which needs no report to run out; then the slot is set up as last read, as `rereadSlot` does. (Should `remain`
    never come – the printer's AMS settings have a switch for that estimate; not tried with it off – every Bambu
    spool takes those 45 s.) The 45 s lie within the hold limit: after a slow read the AMS has what is left of it.
  - **Hold limit** (`LOAD_HOLD_LIMIT_MS`, 75 s): from the moment a window gets its slot, everything it waits for
    before the set-up is sent shares one time – the AMS reading the slot (21 s for a third-party spool, 37 s with
    the fill level of a Bambu spool), a read that begins again, and the wait for a busy control. When it is up
    while the AMS still reads, the window fails (`read_timeout`; without a fresh report `printer_unreachable`, or
    `awaiting_slots` where the slot source says the printer is connected but has not reported the slots again);
    while the AMS measures a Bambu spool, the slot is set up as last read; while the control is busy,
    `control_busy`. A spool pulled out again ends the hold (the window waits, and holds nothing); pushed in
    again, a new one begins; the scanned Bambu spool turning up in another slot than the one first filled keeps
    the time the window has. A set-up that was sent ends within the control's limits (10 s for the values, 5 s and
    10 s for the K profile, 25 s together), and before it the set-up and the slot assignment each read the spools
    fresh from the app (2.5 s at most each, `SPOOL_FRESH_WAIT_MS`). So **a window holds the queue runner for 105 s
    at the very most – 15 s short of the 120 s a job whose file is on the stick waits for a busy control before it
    goes back on hold with `start_refused` (`RUNNER_BUSY_LIMIT_MS`)**; a test holds the constants together. The
    limit is that short on purpose: a window that fails early costs a second scan by the person who stands at the
    AMS anyway, while a job sent back on hold stops the queue until somebody releases it.
    **Not bounded by this:** a busy control before the window got its slot, or after it ended, adds to the
    runner's wait as it does between any two commands – and a filament change of the AMS (next point), during
    which the control refuses a start anyway.
  - **A filament change of the AMS** (to-do `spool-load-during-filament-change`; not yet tried at the printer): the
    AMS loads, unloads or purges filament for a print or a command from the screen, it moves, and the control
    refuses every slot write for as long (`filamentChanging`). A spool pushed in meanwhile – or a tag scanned
    meanwhile – used to fail the window (`write_failed`, or `read_timeout` after a change of over 75 s). **What the
    bridge recognises it by:** `ams_status` of the status report with the high byte 1 – `filament_changing` of the
    printer status, passed on by the slot source as `filamentChanging` of each observation (the simulation says it
    as the real printer does). Values in the recordings: 258 → 259 → 260 → 0 for an unload (`filament-change`
    23:26:30–23:27:34, `slot-insert` 23:40:26–23:41:15, the unload at the end of `print-ams` 22:43:29–22:43:46),
    261 → 262 → 263 → 768 for a load (`filament-change` 23:28:55–23:31:28; the same at the start of every print,
    `print-ams` 22:30:18–22:32:15, 2 min; the external spool 261 → 262 → 263 → 768, 4.5 min as it waits for the
    person, `print-external` 00:07:08–00:11:35), with 258 and 262 alternating in between; **0 and 768 (high byte 0 and 3) are rest**: 768 stays after a load, and the reads of a
    pushed-in spool (`slot-insert`) run at 0/768 – a read is no change. Sometimes the value falls to 0 for a
    second between two changes (`print-ams` 22:43:28, before the unload's 259), so a change counts as over only
    when no report has shown one for **3 s** (`LOAD_CHANGE_REST_MS`).
    **The rule:** while a change is under way **the window's own time stands still** – the 120 s of waiting (a
    window scanned during a change starts them when it is over), the 75 s hold limit, the fill-level measurement's
    45 s, the settle time of a slot that showed no read – and each has what it had left when the change is over,
    so a change never makes a window fail by its length alone. A pulled-out spool or a slot chosen by hand is seen
    as before, but no set-up starts: the window stays `reading` (and can be cancelled) until the AMS is at rest.
    Before every write – also one that waited for a busy control – the set-up looks again, and a write the control
    refused for a change that began in the same moment (409) is waited for like a busy control. **Never a write
    while the AMS changes filament.** **The limit while waiting:** the changes of one window together may take
    `LOAD_CHANGE_WAIT_MAX_MS` (10 min – the longest recorded change took 4.5 min; the time of the 3 s rest counts),
    so a change that never ends, or a printer that falls silent in one, ends the window cleanly: `expired` while it
    still waits for an insertion, otherwise `failed` with `filament_change` (`printer_unreachable` or
    `awaiting_slots` when the slot source has no fresh report by then); nothing is written. The runner's hold of
    105 s at the very most now counts the window's own time: during a change it may be held longer, but the
    control refuses every start for the change anyway, so the runner waits (or its job goes back on hold) as it
    does without a window. No panel text for the waiting state yet (the window reads `reading` or `waiting`
    as before; its `expires_in_seconds` stands still).
  - **Set-up** (`decideLoad`, then the slot assignment's `assign`): a third-party spool's slot is written and its K
    profile selected exactly as `PUT /api/slots/…` does (`ams_filament_setting`, `extrusion_cali_get`,
    `extrusion_cali_sel`, each confirmed by a report), with the assignment kept as `scan` only once the write was
    confirmed – also when the AMS did not read the slot (the values are then the scanned spool's; the slot stays
    `unverified`, and a re-read later would find a Bambu tag after all). The external holder is written the same
    way. **A slot with an original Bambu spool is never written:** after the scan of another spool the window fails
    (`bambu_mismatch`). A busy control (a re-read of another slot, a plate scan, a start) is waited for, looking
    again every second for what is left of the hold limit, then `control_busy`; a
    refusal `commandInProgress` that came in between is waited for the same way. Every other refusal of the slot
    assignment ends the window with `write_failed` and that refusal's own code and text (a spool without colour, 504;
    a filament change is waited for, see above); a slot that the printer began to feed from while the window waited for the
    control fails the same way at once (`slotInUse`). The spool of the window assigned to a slot by hand meanwhile
    (`PUT /api/slots/…`) ends it as `assigned` too; the slot assignment recognising the scanned Bambu spool does not
    end it – the window goes on with that slot until the AMS is done (see "Read").
  - **Original Bambu spools:** one known by its tag (`load`) is assigned only where the AMS read its spool ID
    (`bambu`, nothing written; usually the slot assignment's watcher is first, and the window ends when the AMS
    has measured the spool),
    `bambu_mismatch` for another spool ID, `bambu_not_recognised` where the AMS found no Bambu tag, `not_read` where
    it did not read the slot. **Learning a tag** (`learn`): the AMS names the spool by its `tray_uuid`; if a spool of
    the copy has it, the bridge assigns it and stores the scanned UID on it in the app through the existing link
    (`spools.link` with `nfc_uid`, never `replace`). **Only a tag the AMS itself read is stored:** `tag_uid` of the
    slot must begin with the scanned 4 bytes (`sameTag`; `teach.verified`, and `tag_verified` of the window). A
    Bambu spool has two tags, so another tag in the slot may be the same spool's other side – or another spool
    that was pushed in instead of the scanned one (two spools at hand). The bridge cannot tell the two apart, and
    a wrong tag on a spool is found only later and undone only in the app. So the spool in the slot is assigned by
    its `tray_uuid` as always, the scanned tag is **not** stored, and `teach.status` is `not_verified` with a text
    in both languages; the tag stays unknown, and scanning it again asks for the insertion again. (A dialog of the
    panel that asks "is this the spool you scanned?" could store it later; until it exists nothing is.) **The link
    runs after the window has ended:** the app
    may be slow or away (its client tries for up to about a minute), and nothing may wait for it. As soon as the
    spool is assigned the window ends `assigned` with `teach.status` `pending`, and from that moment it holds
    neither the queue runner nor the re-check. When the app has answered, `teach` of that window becomes `linked`,
    `already_linked` or `failed` and the event `taught` goes out (the window stays `assigned`, `finished_at` as it
    was); a link never undoes the assignment and never fails the window. Links run one after the other, so two
    tags learned for the same spool do not cross: the second one finds the first. **A new scan while a link is
    under way** opens its window as any scan does; the old link finishes in the background and its result is only
    logged – it changes no window, and no `taught` follows, because the state holds the new window. (Scanning the
    very tag whose link is still under way opens another `learn` window: the copy does not know it yet.) **The
    stop of the bridge does not wait for a link:** the app access is closed before, which ends the request; a tag
    not stored is learned at the next scan. **The app keeps one tag UID per spool, a Bambu spool has
    two:** a second verified one is not stored (`already_linked`), so scanning that side always asks for the
    insertion – which still assigns the spool. A Bambu spool no spool of the copy knows ends the window as
    `unknown_spool` with `tray_uuid`, `uid` and `tag_verified`, for the panel to create or link it
    (`POST /api/spools`, `POST /api/spools/{id}/link`) – with `nfc_uid` only when `tag_verified` is `true`.
  - **Without the app** (decided with this step): the spool is assigned all the same – by its spool ID, which needs
    no internet – and the tag is not stored (`teach.status` `failed` once the link has given up, with the reason in
    English and German). Nothing is queued: the tag stays unknown, the next scan of it asks for the insertion again
    and teaches then. The outbox of AP-27/AP-34 could carry such a link later. The same with an app too old for
    the link (before v1.8.1, without the key-only route for spool fields): `teach.status` `failed` with the
    text of `spools.appOutdated`, the spool assigned.
  - **Other tags while a window waits – never values the bridge is not sure of** (owner, 2026-12-18): a waiting
    window is its tag's only as long as no other tag shows on the reader.
    - **Its own tag:** scanned again it starts the 120 s anew (`extended`). Shown again without a scan – back on
      the reader after a moment, found when the reader came up, or read by its UID and no further – it changes
      nothing, not even the time (`no_window` with the tag's reason).
    - **Another tag that is scanned** ends the window (`cancelled`, `replaced`) – whatever is pushed in next is no
      longer its spool – and opens its own if it has one.
    - **Any other card that shows** ends the window too (`cancelled`, `other_tag`, with `cancel_message` in both
      languages: another tag showed, nothing was written, clear the reader for 10 s and scan the spool again) and
      opens nothing; the `no_window` of that card follows with its own reason. That is a tag the reader has held
      and shows again (`back_on_reader`), a tag found when the reader came up (`already_on_reader`), and a card
      that could not be read at all, placed or back (`unreadable`): nobody knows whose it is.
    - **But a card not read at all right after the window's own tag left is that tag:** within 2 s
      (`LOAD_OWN_TAG_BACK_MS`) of the own tag, read as such, being taken off the reader, a card without a UID
      leaves the window as it is. That is the reader losing the tag and failing to connect to it again – the
      adapter reports such a card half a second after the refused connect (see NFC, "Failed connect"; seen with the
      MIFARE tags of Bambu spools just placed) – and a window cancelled after one honest scan would be the first
      thing a person meets. Later than the 2 s, or when the card that left before was any other one (another tag,
      or a card not read), it ends the window as above. A person who puts the spool away and holds another one
      askew to the reader within those 2 s is not told from this: the price of the patience.
    Why the middle case cannot be kept: **X, Y, X in quick succession** – grey scanned, PETG scanned, grey scanned
    again, 2 s of an empty reader between them – a person who picks the wrong spool, then the other, then the first
    again. The third scan is `back_on_reader`, as the reader has held that tag; were the PETG window kept, the grey
    spool pushed in would get PETG's values and assignment. The reader cannot tell this from a parked tag (A
    placed, B placed, B leaves, A shows), so both end the window and what is pushed in gets nothing written: the
    slot stays as the AMS reports it, and the spool is scanned again – after 10 s of an empty reader, or with
    `POST /api/spool-load` for the tag that lies there. **The price, accepted:** while a tag rests on the reader, a
    scan does not survive its spool being lifted off, so the load window cannot be used then – "nothing happens",
    never a wrong slot. Nothing should rest on the reader.
    While a slot is read or set up no card on the reader changes anything: what was pushed in is finished first
    (`no_window`, `busy` for a scan, for the tag of that very window no event; `no_window` with its own reason for
    a tag that only shows). `POST /api/spool-load` takes the tag on the reader as placed just now (after the panel
    created or linked a spool for it, to try again after an expiry or a window cancelled with `other_tag`, or for a
    tag that lay on the reader when the reader came up) and answers what a scan would: `opened` `true` only when a
    window waits for that tag afterwards – `false` with `busy` while a slot is read or set up, also for the tag of
    that very window. With `uid` it takes a tag that has left the reader – at a reader nothing can rest on, a tag
    is only held to it for a moment – if it is the last tag the reader read (no other card since) and that was
    within the time a window waits; the panel sends it after a write and for a tag linked in the app meanwhile.
    The same holds for the app's answer to a scan the copy did not know: its window opens though the tag has left
    the reader, unless another card showed or a window opened meanwhile.
  - **Restart:** nothing of a window is in the database. After a restart there is none, and nothing was assigned
    that the slot assignment had not confirmed; a spool already pushed in sits in its slot without an assignment
    (scan again and choose the slot, or assign it in the slot's details). A tag still on the reader is reported
    with `already_on_reader` and opens nothing (`no_window`, `already_on_reader`): lift it for 10 s and place it
    again, or `POST /api/spool-load`.
  - **Queue runner and pre-flight re-check:** from the moment a window has its slot until it ends (`inFlux()`),
    the automatic re-check waits (the trays change, `src/index.ts`) and the queue runner sees a busy control
    (`controlHeldByLoadWindow`): it takes no job and sends no start while the AMS reads that slot or the bridge sets
    it up, and looks again as for a slot write. That includes the about 20 s in which the AMS turns an original
    Bambu spool it has read: a start sent then would ask the AMS to feed while it still moves the spool. A window
    that only waits for an insertion holds nothing up, nor does the link of a learned tag to the app, which runs
    after the window has ended. What ends the two states without any further report: the hold limit (75 s from
    the slot on, for `reading` and the wait for a busy control in `writing`; within it 45 s for the AMS to measure
    a Bambu spool, after which the slot is set up as last read), the check for a fresh report right after the
    wait, the two fresh reads of the spools (2.5 s each) and the control's limits for a write that was sent
    (25 s) – 105 s at most, below the 120 s the runner waits (see "Hold limit"). `machine.ts`, `decide` and the start's own checks are untouched.
  - **API** (`allow('admin', 'panel')`, not the slicer): `GET /api/spool-load` – `{ enabled, window_seconds,
    window }`, the open window or the last one: `id`, `mode`, `status`, `uid`, `spool`, `opened_at`, `expires_at` and
    `expires_in_seconds` (while `waiting`), `slot`, `detection` (`automatic`, `manual`, `elsewhere`), `candidates`,
    and with the end `source` (`scan`, `bambu`, `manual`), `k_profile`, `tray_uuid`, `tag_verified` (with a Bambu
    spool in the slot: the AMS read the scanned tag), `teach` (`status` `pending` / `linked` / `already_linked` /
    `failed` / `not_verified`, `verified`, `message`), `failure` (`code`, `error_code`, `message`),
    `cancel_reason` (`user`, `replaced`, `other_tag`), `cancel_message` (with `other_tag`), `finished_at`;
    `enabled` is `false` without the reader or the slot assignment.
    `POST /api/spool-load`, optionally with `{ uid }` – `{ opened, reason, state }` (409 without a tag on the
    reader, or with `uid` when another tag lies there or was read since, or the tag was read longer ago than a
    window waits; `opened` `false` with `busy` while a slot is read or set up).
    `DELETE /api/spool-load` – `{ cancelled, state }` (409 while `writing`: a slot half set up helps nobody).
    `PUT /api/spool-load/slot` with `{ ams_id, tray_id }` – the state at once (`reading` or `writing`); 409 without
    a waiting window, for an empty slot, for the slot the printer feeds from (unless a print runs from it and the
    spool fits what it is set to), for one that is neither ready nor being read, and for `learn`; 404 for a slot the report does not name; 503 without a fresh report (with
    `details[0].path` `slots.awaiting_slots` and its text where the printer is connected but has not reported the
    slots again, as `PUT /api/slots/…` answers then). Failure codes: `not_read`, `bambu_mismatch`,
    `bambu_not_recognised`, `read_timeout`, `printer_unreachable`, `awaiting_slots` (connected, the slots not
    reported again since: the same text only for the reason, nothing was written either way), `control_busy`,
    `filament_change` (the AMS stayed busy with a filament change for 10 min in all), `write_failed` (with `error_code`), `internal`. **Texts of a window
    (`failure.message`, `teach.message`, `cancel_message`) carry both languages** – `{ en, de }` from the catalog
    (`spoolLoad`) –
    because the WebSocket has no language of a request; the errors of the routes follow `Accept-Language` as usual.
  - **Events** on the live WebSocket, for the admin and the panel: `{"type":"spool_load","event":…,"state":{…}}` –
    `state` as `GET /api/spool-load` answers it after the event; `event` `null` right after the connection opens
    (after the slots), otherwise `{ kind, at, window_id, uid, reason }` with `kind` `opened`, `extended`,
    `slot_detected` (`status` `reading`), `ambiguous`, `slot_lost`, `writing`, `assigned`, `unknown_spool`,
    `expired`, `cancelled`, `failed`, `taught` (after `assigned` of a `learn` window: the link to the app ended and
    `window.teach` is no longer `pending`; not sent once another window took its place), or `no_window` (a tag
    opened none; `reason` `busy`, `unknown_tag`, `unsupported`, `unreadable`, `already_on_reader`,
    `back_on_reader`, `tag_write`; the state is as the event before left it – when a window waited for another tag, its
    `cancelled` comes right before). A reader counts the seconds down from `expires_in_seconds` of the message.
  - **For the panel's dialog** (to-do `panel-spool-dialogs`): `opened` shows the spool (or, with `learn`, "push the
    spool into the AMS") and the countdown, a cancel button (`DELETE`), the slots to choose by hand (`PUT …/slot`;
    the external holder among them, `candidates` first when there are some); `slot_detected` → "the AMS reads slot
    …"; `writing` → "writing"; `assigned` → the slot, the K profile (`k_profile` as in the slot details) and, with
    `learn`, "storing the tag" while `teach.status` is `pending`, then with `taught` whether it was stored
    (`linked`, or `teach.message` in its language) – the dialog may be closed before, the spool is assigned either
    way, and `GET /api/spool-load` shows the outcome while the window is still the last one; `assigned` with
    `teach.status` `not_verified` → the slot and `teach.message` (the AMS read another tag than the scanned one,
    so the tag was not stored; the spool shown is the one the AMS read, which may be another one than the person
    scanned – show its name plainly); a Bambu spool takes about 20 s longer in "the AMS reads slot …" than a
    third-party one; `unknown_spool` → the dialog to create or link a spool with `tray_uuid`, prefilled from
    `GET /api/slots`, and with `uid` as its `nfc_uid` **only when `tag_verified` is `true`** (otherwise the scanned
    tag may be another spool's: say so and store no tag); `expired`, `cancelled` – with `cancel_reason`
    `other_tag` the dialog must not just close: it shows `cancel_message` in its language (nothing was written;
    take any other tag off the reader, scan again) and, while a tag lies on the reader, the button "load this spool"
    (`POST /api/spool-load`); `failed` with `failure.message`
    in its language; `no_window` with `unknown_tag` → the link sheet (the touch panel, above) with the tag of
    `GET /api/nfc` (`…/link` with `nfc_uid`, `POST /api/nfc/write`, then `POST /api/spool-load` with `uid` for
    the window); `no_window` with `tag_write` → nothing: the sheet that asked for the write shows it; `no_window`
    with `already_on_reader` – or, when
    the panel loads, a `tag` in `GET /api/nfc` without an open window – → no dialog by itself, at most a quiet hint
    "a spool lies on the reader" with a button "load this spool" (`POST /api/spool-load`); `no_window` with
    `back_on_reader` → nothing to show for that tag and never an error of its own: the reader lost the tag for a
    moment, the spool was lifted for less than 10 s, or it is a tag that lay under the scanned one (the dialog of
    that very tag stays as it is; the dialog of another tag has just ended with `cancelled` and `other_tag`, see
    above; without a dialog, the same quiet hint – and where a tag keeps coming `back`, the advice to leave
    nothing lying on the reader); `PUT …/slot`
    answering 409 → its message under the slot, the window stays open. **Still missing for those dialogs:** the page
    itself with its keyboard, and in `Slot.reported` the spool weight and the product name the AMS reports
    (`tray_weight`, `tray_sub_brands`) to prefill a new Bambu spool.
  - **Mock hardware** (`MOCK_HARDWARE=true`, simulation): the whole path runs without the printer and the reader.
    `POST /api/nfc/mock/tag` scans an emulated tag (the fake app's PETG Black has `04A1B2C3D4E5F6`;
    `{"chip":"mifare_classic_1k","uid":"A1B2C3D4"}` is an unknown Bambu tag);
    `POST /api/slots/mock/{ams_id}/{tray_id}/insert` (admin; `{}` for a third-party spool, or `bambu`, `tray_uuid`,
    `tag_uid`, `material`, `color_hex`, `filament_id`, `remain_percent`) pushes a spool into an empty slot of the
    simulated AMS and `…/remove` takes one out (slot 3 is empty at the start). The control mock then shows what the
    AMS showed in `slot-insert`: `state` 5 with the read bit and the values gone for 5 s
    (`MOCK_SLOT_TIMELINE.insertReadMs`), then ready – a Bambu spool with its spool ID and `tag_uid`, a third-party
    spool with the slot's old manual values; while the simulated printer prints or feeds, no read and the values of
    before at once. The mock does not turn a Bambu spool to measure it: `remain` is there with the read. A tag
    scanned within 5 s of the start of the bridge counts as one that lay on the mock reader, and the same tag
    posted again while it lies there (`POST /api/nfc/mock/tag` takes the tag before off at the same instant, so the
    reader was never empty) as back on it, which is no scan. Posted again 1.5 s or more after
    `DELETE /api/nfc/mock/tag` (`LOAD_RETAP_EMPTY_MS`), it is a tag held to the reader again, as at the printer: the
    reader still calls it back on it within the 10 s (`back_on_reader`, with `empty_ms`), and the load window counts
    it as a scan – while no window is open, or while its own window waits (see "A tag held to the reader again");
    after 10 s empty it is placed anew. `POST /api/spool-load` opens a window without the reader. The replay has no
    load window.
  - **Untested at the hardware** (everything above ran against the mock and the recordings only): (1) the reports
    of a push with an empty extruder go 10 → 1 → … → 11 as in `slot-insert`, so that the slot is detected at the
    first report and written right after the read – scan a tagged third-party spool, push it into an empty slot,
    watch `GET /api/spool-load` go `reading` → `writing` → `assigned` and the printer's screen show the spool's
    material and colour; (2) the same during a print or with filament loaded: `assigned` about 3 s after the push,
    the slot `unverified`; (3) `tag_uid` of a slot begins with the UID the reader reads for the tag facing the AMS
    (seen with one spool on 2026-12-18): scan an unknown Bambu spool on each of its two sides and push it in –
    `teach.status` must be `linked` for one side and `not_verified` for the other; (4) whether the AMS reads a slot
    pushed in while it reads another one; (5) two spools pushed in within the same second show in one report
    (`candidates`) or in two (the first wins); (6) that a start of the queue held back by a window goes through
    once the window has ended; (7) everything of step 1 that a window uses and that is itself untested:
    `ams_filament_setting` from the bridge and `extrusion_cali_sel` for an AMS slot; (8) that the real reader
    reports a tag lying on it within 5 s of coming up – restart the bridge and replug the reader with a tagged
    spool on it: the log says "A tag that lay on the reader opened no load window" and `GET /api/spool-load` shows
    no new window; (9) that `remain` of a Bambu spool pushed in comes within 45 s of its read (20 s in
    `slot-insert`), so that the window ends by the AMS's report and not by the limit; (10) whether the real reader
    loses a tag that lies on it, and for how long – leave a tagged spool on the reader through a print and look
    for "NFC tag removed" followed by "NFC tag placed" with `back_on_reader` in the log: gaps near or above 10 s
    would call for a longer `NFC_RETURN_SETTLE_MS`; (11) that a Bambu spool whose tag was not read at the first
    try opens its window when it is held to the reader again a moment later; (12) what the real reader does with
    two tags in its field – leave a tagged spool on it and hold another one on top: whether it switches to the
    upper tag at all (then the log shows "NFC tag placed" with neither flag and the window of the upper spool),
    and how soon it finds the lower one again when the upper one is taken away (`back_on_reader`: the upper
    spool's window ends with `other_tag`, and the spool pushed in gets nothing written; more than 10 s would open
    the lower one's window); (13) two tagged third-party spools, nothing else on the reader: scan A, scan B, scan A
    again within a few seconds and push A into an empty slot – `GET /api/spool-load` must show B's window
    `cancelled` with `cancel_reason` `other_tag` and the text, the printer's screen must keep what the slot showed
    before (nothing written), `GET /api/slots` no assignment; then take everything off the reader for 10 s, scan A
    and push it into another empty slot: A's material and colour on the screen; (14) scan one spool and leave it on
    the reader for the 120 s: the window must end `expired` – `cancelled` with `other_tag` would mean the real
    reader lost the tag and read it as another, or not at all later than 2 s after it lost it (within the 2 s the
    window stays, `LOAD_OWN_TAG_BACK_MS`), and how often that happens decides whether the window's own tag needs
    more patience. **Known and left as they are:** (15) a tag whose first read gives its UID and nothing more
    (`no_window`, `unreadable`, with a `uid`) and that is read in full when held to the reader again a moment
    later counts as back on it – the reader has held that UID – and opens nothing until the reader was empty for
    10 s or `POST /api/spool-load` asks for it (only a card without a UID keeps the person's scan going for a
    minute); if that shows up at the reader, note how often; (16) two cards at once: a card that could not be read
    is left on the reader, another spool is scanned on top of it within the minute (a scan, and the unread card's
    mark goes with it), and when that spool is lifted the lower card reads after all – it counts as placed and
    opens its own window. The condition "nothing rests on the reader" covers it.
- Print records (AP-27, to-do `bridge-print-records-outbox`; built 2026-12-18): the print history of the scope's
  `PrintRecord`, one record per print, in SQLite (`print_records`, migration `0008_print_records.sql`), so it survives
  a restart of the bridge and the deletion of its job (no foreign key; job ids are never reused).
  `src/services/history/` (no Hono): `service.ts` (when a record begins, follows and ends), `store.ts` (the SQL);
  `src/routes/history.ts`, schemas in `src/shared/history.ts`.
  - **Fields:** job, request, file name and plate; `sent_at` (the start command went out), `started_at` (the printer
    showed the print, the job's `startedAt`), `finished_at`, the duration between the two; `result` (`completed`,
    `failed` with the queue's `failure_reason`, `cancelled`; `null` while it runs); the `outcome` a person gave with
    the plate confirmation (`good`, `bad`; addition 4) and when; `start_timed_out_at` (below); how far it got
    (`progress_percent`, `layer_current`, `layer_total`: the highest values reported while it ran – a stop may report
    lower ones before the end –, 100 % and the last layer for a completed print – so a cancelled print can be booked
    proportionally, AP-34); the slicer's time and weight; per filament of the file its
    grams and metres and **the slot and spool at the start** (the slot from the job's released mapping,
    `ams_mapping2`, or the external holder 255/254 for a print without the AMS; the spool of `slot_assignment` there
    and its name in the copy at that moment – AP-34 books the usage per spool from it); `energy_wh` and
    `price_per_kwh`, empty until AP-44 fills them (choice B13: the price is kept with the record). At most one record
    is open (a unique index), as there is one printer.
  - **Segments** (to-do `print-multi-spool-runout`, owner 2026-12-19; `segments.ts`, pure; migration
    `0020_print_record_segments.sql`, `segments_json`; `segments` of the record): per slot the print feeds from,
    which spool of the app was in it over which span of the print's progress – `slot`, `spool_id` and `spool_name`
    (`null`: the slot had no assignment), `from_percent`, `to_percent` (`null`: open, until the print ends),
    `from_layer`, `to_layer` (the layer the print had reached at each boundary, the highest reported; `null` when
    the printer reported none, left out on a segment from before the layers were kept), `emptied_percent`,
    `emptied_layer` (below), `opened_at`, `closed_at`, `ended_by` (`spool_change`, `runout`, `null`). A job's record **begins with one open
    segment per slot of its mapping**, the spool at the start, from 0 %. While the record is open:
    - **Another spool assigned to a slot** closes that slot's open segment at the progress the record keeps and
      opens one for the new spool. The slot assignment tells of every change at once (`SlotService.subscribe` →
      `PrintHistory.slotsChanged`, wired in `src/index.ts` before the watcher starts): an assignment by hand or
      after a scan, a release, a spool moved to another slot, the watcher's own releases. The record's progress is
      brought up to the reading of that moment first, by the watch's own rule (only a job the printer prints has
      one: while the start is out and the printer still shows the print before it, a change counts from 0 %).
    - **A slot that merely loses its assignment keeps its segment.** The AMS reports a slot empty when the end of
      the filament has left it, while the printer goes on with what is in the feed path – often to the end of the
      print –, and an assignment forgotten by hand proves no swap either: the spool keeps the span until another
      spool is assigned or the printer pauses for the run-out. That report is kept for a known spool too
      (`emptied_percent`, below), so that **a new spool pushed in while the rest in the tube still feeds is never
      taken for the one that ran out**: its assignment ends the old spool's segment as `runout`, and a pause for a
      run-out or a switch afterwards is the same run-out – its end moves there (`sameRunout`), an answer given
      meanwhile stays. **The slot decides, not the grams:** while it still holds the new spool, that one cannot have run
      out, whatever was printed since; once it was reported empty again, the new spool ran out itself. A pause needs
      three reports for that when more was printed than the tube holds (`heldSince`), since the slot may be reported
      empty a moment after the pause; what happens to the slot later in that pause is a person's hand. **Once a pause has
      settled the end** the tube was dry: with the slot reported empty at a later pause the next spool ran out itself,
      also soon (after a "no" that is asked anew), and with the spool still in it no spool did – nothing is marked or
      asked. The amount (`TUBE_GRAMS`, 10 g, what the way from the slot to the nozzle holds, generously) is compared
      with an estimate, the file's grams spread evenly over the layers, which a heavy base with a thin top makes far
      too high; it decides only what the slot does not tell: a slot empty at the very pause, a spool pulled out again,
      and the external holder. Another choice for the new spool while its slot held it all the time puts a mistake
      right, in place. The old spool assigned to another slot was not empty: a `spool_change`. Only a spool that was **assigned to another slot**
      has left: its segment closes, and one without a spool opens.
    - **A segment without a span is changed in place** (nothing was printed since it opened: neither the progress
      nor the layer moved), also to "no spool":
      a change before the print began, or a spool taken out and another pushed in during one pause, leaves no
      empty segment – and a spool the AMS reports gone before the print began was not in the slot.
    - **A segment without a spool** (`spool_id` `null`): nothing was assigned at the start, or after a run-out.
      **A spool assigned later takes the slot's open one whole** – it is the spool that was in the slot since the
      segment began (pushed in at the run-out and scanned later, or there from the start). **A run-out ends such a
      segment like any other** (the unknown spool ran out, and the next segment begins with what is assigned then),
      so that a spool assigned afterwards takes only the span since the run-out, not what the unknown spool printed.
      **Not whole when the spool may have come later** – a run-out with a code the bridge does not know, or one it
      has not seen yet: the watch keeps on such an open segment where its slot was last reported empty after
      something was printed in it (`noteEmptied`: `emptied_percent`, `emptied_layer`, from the reading's
      `present: false`, moved along while the slot stays empty and the print goes on); a spool assigned then ends
      the segment there (`runout`) and takes only what came after, also when it is assigned only after the print
      went on. A spool assigned while the printer is paused, the slot not seen empty, ends it at the progress of
      the moment (`spool_change`; a run-out code seen afterwards in the same pause marks it `runout`). So what the
      unknown spool printed stays without a spool. A pause the person made and a spool assigned then that was in
      the slot all along cost its span before the pause to "no spool": an estimate on the safe side. The slot
      empty in the pause of a run-out the bridge did recognise keeps nothing (nothing was printed in the new segment
      yet), so a spool pushed in then and scanned later still takes the span since the run-out.
    - **A pause for a run-out** (the watch, at every report: the printer is `paused` and names a run-out by
      `print_error` or an HMS run-out entry – the notices' rule) closes the open segment of the slot that ran out as
      `runout` and opens one for what is assigned to the slot then: the same spool (it goes on if that spool is
      pushed in again, and is changed in place when another is assigned or the AMS reports the slot empty), or none
      when the assignment has ended already. If another spool was assigned at that very progress first, the mark
      goes onto the segment that closed. Marked once per run-out, however long the printer reports it. The
      slot: the one the HMS entry names (`07xx-2s00-0002-0001`, `FF` the external holder), else the one the printer
      feeds from, else the print's only slot; a run-out it cannot place marks nothing. **Not seen at the printer
      yet:** the codes are those of Bambu Lab's lists, and whether a paused slot still counts as feeding is open.
      A run-out the bridge does not recognise costs nothing but the mark: the new spool's assignment closes the
      old one's segment all the same, and one without a spool where its slot was seen empty (above).
    - **The printer goes on from another slot by itself** ("AMS auto refill", wanted by the owner on 2026-12-20; to-do
      `ams-auto-refill-bookings`; **seen in no recording yet**). Which slot feeds (`in_use`) is no proof alone: it
      jumps while the AMS reads a spool (recording `slot-insert`). So another slot stands in only when all of this
      holds: **three reports in a row** name it while the printer prints (`SURE_REPORTS`, `otherFeed`; the boundary
      is where the first of them was), no slot is being read, the slot of the print **has run out** – it was reported
      empty, remembered, or the printer paused for it – and the other one is set to **the same filament ID and colour**
      (`replacedSlot`; exactly one slot of the print may fit). Then the open segment closes as `runout` and the next
      one keeps the print's slot as `slot` and names the feeding one in `fed_from`, with the spool assigned there, and
      follows that slot's assignment from then on (`switchFeed`). A slot a person loads at the screen with another
      colour is not followed: the rest stays with "no spool" until somebody assigns one, or goes to an open booking in
      the app.
    - **The external holder** has no sensor and no tag. After a run-out its next segment has no spool, also while the
      old assignment stands, until one is assigned anew; "Nein" to the question lets the old spool feed on.
    - **What the slot was set to** is kept with the segment (`setting`: filament ID, material, colour), since the
      printer forgets it with the empty slot: it is what a new spool has to fit.
    - **The answer to "was the spool empty?"** (`empty`) and when the print went on (`resumed_at`) are kept on the
      segment the run-out ended (`answerRunout`, `noteResumed`), in the same JSON column: no migration.
    - **Kept through a restart:** every change is written to the record at once, in the savepoint of that write.
      The first look after a start compares the segments with the slots once more: a change the bridge did not see
      (it was down) is put at the progress it knew.
    - **Not followed:** an ended record (its open segments last to its end and never change), a print from the
      screen and a job that never got its start command (no segments), a record begun before migration 0020 (none
      either: booked for the spool at the start, as before). A late start's record (below) goes on with the spools
      in the slots when the printer shows it, from 0 %.
    `PrintHistory.printsFrom(ams, tray)` says whether the open record feeds from a slot (the slot assignment asks).
  - **A queue job's record** follows the job through the queue's hook `onJobSaved` (`QueueDeps`, the one addition to
    the queue: called inside the queue's transaction right after a job is written), so the record and the job change
    together: it **begins when the start command is sent** (`UPLOADING` → `STARTING`; a record still open is ended as
    `printer_lost_print` first), takes `started_at` at `PRINTING`/`PAUSED`, and **ends with the job, for every way a
    job can end** (`docs/QUEUE.md`, transitions) – also a cancelled upload and a restart during one, which never
    reached the printer: those get a record that is ended at once, without `sent_at` and without spools. A start that
    fails before the send (back on hold) leaves no record; the start afterwards begins one. The outcome arrives the
    same way, later than the end: `confirmPlate` writes it on the job, and the hook copies it with its time.
  - **Through the queue's subscription** (`watch`, after each change, so also after each look at the printer): the
    progress of a running job's print, written whenever progress or layer changes; and **a print started at the
    printer's screen** gets a record too (`source: printer`, `job_id` null, the printer's name for the file and its
    plate, no file data and no spools – the scope's "every print occupies the plate", and the history shows it): it
    begins when the queue sees a print that no job started (the queue's own rule: printing or paused, no job or one
    still uploading), follows its progress, and ends with the printer's state – `FINISH` completed, `FAILED` with
    `print_error` 50348044 (stopped) cancelled, other `FAILED` failed (`print_failed`), `IDLE` or another named print
    failed (`printer_lost_print`). `FAILED` waits for its code by the queue's rule (`docs/QUEUE.md`, "A failure
    waits for its code"; the stop's code comes about 19 s after the state): a new code other than the stop's, no code
    30 s after the first look at `FAILED`, or the printer moving on meanwhile end it failed; the record ends at the
    moment the failure was first seen. The code it showed while it ran is kept in memory, so after a restart the
    wait begins again. It has no outcome: the plate confirmation asks only about a queue job
    (`docs/QUEUE.md`). Not for the replay of a recording (`foreignPrints: false`), whose prints are no printer's now.
  - **A start that timed out and printed after all** (`docs/QUEUE.md`: "a start that timed out may still have
    begun"): the job ends `FAILED` (`start_timeout`) and its record with it, `failed`/`start_timeout`, with
    `start_timed_out_at`. When the printer then shows the print named by the job's `task_id` (the record's
    `print_ref`), that record goes on – reopened, so the file's filaments and the spools at the start stay with the
    print that ran, never a second record from the screen – and ends with the printer's state like a print from the
    screen: `result` and `failure_reason` say how **the print** really ended (`completed`, `failed`/`print_failed`,
    `cancelled`, `failed`/`printer_lost_print`), `start_timed_out_at` keeps when the queue gave up on it, and the job
    itself keeps `FAILED`/`start_timeout` (`GET /api/jobs/{id}`): the queue's rules stand, the history never writes a
    job. A reader sees both in the record: a `start_timed_out_at` with a `result` other than `failed`/`start_timeout`
    is a late start. A print with another `task_id`, or none, right after it gets a record of its own.
  - **A restart in the middle of a print** changes nothing: the open record stays in the database with its
    segments, and the job's first report afterwards ends it (a record no active job follows – a print from the screen, a late start – goes on
    while the printer shows no other named print).
  - **Never in the way of the queue:** every write runs in a savepoint of its own (`SAVEPOINT print_record`); one
    that fails is undone and logged – once for a run of failures of its kind (the watch runs at every printer
    report), again after a write succeeded – and the queue's change is kept. The queue guards its hook itself as
    well (`docs/QUEUE.md`).
  - **No backfill:** jobs that ended before migration 0008 have no record, and an outcome given for one of them
    goes nowhere, without an error (it is still kept on the job). **Deploy the change while no job is active:** a job
    that is starting or printing when the bridge restarts into this version has no record yet, so it ends with a
    record made at its end – without `sent_at`, progress or spools.
  - **When a record ends** – with its job (`end`), by the printer's state (`endByPrinter`) or unseen (`endLost`) –
    the hook `onRecordEnded` (`PrintHistoryDeps`) hears of it with the record as it ended, inside the same savepoint:
    the usage bookings ("Usage bookings" below) compute what the print took then, in the transaction of the end. A
    record that ends before its start command went out is not told. The record keeps the result as **`usage`**
    (migration `0013_print_record_usage.sql`, `usage_json`): `null` while it runs, for a print that never printed
    and for a print from the screen.
  - **API:** `GET /api/history?limit=&before=` (`allow('admin', 'panel')`, never the slicer) – `{ records,
    next_before }`, newest first by record id, `limit` 1–200 (default 50), `before` the `next_before` of the page
    before (`null` on the last page); each record as `PrintRecord` (above, snake_case, `duration_s`, `usage`). 503 on a
    bridge without print records (tests of other areas). The panel's own history view still lists ended jobs from
    `GET /api/jobs`.
- Outbox (AP-27, choice B14, to-do `bridge-print-records-outbox`; built 2026-12-18 against the fake app; the job
  events go through it since to-do `bridge-events-progress-wiring` – see "Job events and progress" below –, the
  usage bookings since to-do `usage-bookings-ap34` while `APP_SEND_BOOKINGS` is on): the scope's `Outbox`, events and
  usage bookings waiting for the app, each delivered
  exactly once, also across an outage of the internet and a restart of the bridge. `src/services/outbox/` (no Hono):
  `service.ts` (the worker), `store.ts` (the SQL, table `outbox`, migrations `0009_outbox.sql` and
  `0010_outbox_app_error.sql`);
  `src/routes/outbox.ts`, schemas in `src/shared/outbox.ts`.
  - **Exactly once** is at least once from here and at most once in the app: every entry's id is a UUID made by the
    bridge and goes as `Idempotency-Key`; an entry whose fate is open is sent again with the same key, and the app
    ignores a key it has seen (its intake: to-do `app-bridge-inbox`). The client (`deliver` in
    `src/adapters/app/client.ts`) therefore retries a request **with a key** after a time-out, a lost connection and a
    5xx like a GET – the explicit exception to "a POST only when never sent", for these requests only – and counts a
    2xx whose body it cannot read as delivered.
  - **The gate** (contract 1 of the bridge → app channel, `../docs/BRIDGE_APP_CHANNEL.md`, section 3): nothing is
    delivered until `GET /api/bridge/hello` answered `200` with the bridge's contract (`APP_CHANNEL_CONTRACT` in
    `src/adapters/app/client.ts`, today 1) in `contracts`. An app from before the contract answers `404` on every
    path; without the gate it would have every entry parked on its first try (a wrong release order, a rollback of the
    app, another `APP_URL`). States: `unchecked` (after the start, until `hello` answered), `open`, `closed` with a
    reason. **`hello` is asked only while an entry waits:** for the first one after the start and after a delivery met
    `401`, `403` or `404`; a bridge with an empty outbox sends no request at all. A closed gate **delivers nothing and
    parks nothing** – the entries wait – and asks again: every **hour** for `no_endpoints` (`404`), `contract`
    (another contract number) and `invalid_answer` (a `200` it cannot read, another `4xx`); after **15 min** for
    `unauthorized` (`401`) and `forbidden` (`403`); after the growing delay below for `unreachable` (no answer, a
    time-out, `5xx`, `408`, `429`). Once the last waiting entry is delivered or expired, the asking stops; the next
    entry asks at once if the time for the next ask has passed, otherwise at that time (`next_check_at` is `null`
    while nothing waits). The hourly check is the whole signal for a changed app: the app is always released first, so
    a newer bridge finds the channel with its first entry, and a rollback is found within the hour while entries wait,
    or else by the next delivery's `404`. **A successful spool request never opens the gate** – it proves that the app
    is there and takes the token for its spools, not that it has the channel. It lets `hello` be asked at once, which
    decides, for `unreachable` only when the last `hello` got no answer (no connection, a time-out; not a `5xx`,
    `408` or `429`, whose delay holds), and for `unauthorized` and `forbidden` only when the spool copy had its token
    refused as well and now has it taken (the token was fixed; one taken for the spools all along says nothing of
    the channel's, so the 15 min hold). A `hello` whose `now` is more than 5 minutes off the bridge's clock is logged
    as a warning.
    **The `limits` of `hello`** (`resolveChannelLimits` in `src/shared/channel.ts`; `Outbox.limits()`): each of the five
    is taken on its own when it is an integer in the bridge's sane range – `events_per_call` and `bookings_per_call`
    1 to 50, `body_bytes` 1 KiB to 1 MiB, `progress_interval_seconds` 5 to 300, `progress_stale_seconds` 30 to 3600 – and
    the contract's constant (`CHANNEL_LIMITS`) stands for one that is missing or outside it. The fields of a `limits`
    object with such a limit are logged once at warn (names, never values; a repeat of the same fields is not logged
    again); an app that sends no `limits` (from before them) gets the constants without a warning, and a bad `limits`
    never fails the `hello` itself. They hold for the connection: the gate closing for any reason (`401`, `403`,
    `404`, a `hello` that fails) and a restart put the constants back until the next `hello` opens the gate. The
    outbox itself sends one item per call and bodies far below any range, so only the progress pace uses them today.
    `askGate()` lets a sender outside the outbox – the progress snapshots, never queued – have `hello` asked while
    nothing waits: once at once while the gate is unchecked or its next ask is due, never while it is open, and
    without a timer of its own, so a closed gate is asked no more often than with entries waiting.
  - **Enqueue:** `outbox.enqueue({ kind, path, method?, payload, ttlMs?, id? })` → the id. Synchronous, without a
    transaction of its own: called inside the transaction of the change it reports, both are kept or neither; the
    worker looks once that transaction is over. `path` must be under `/api/`; `id` (a UUID in lower case) only when
    the caller also puts it into the payload. The payload is never logged and never shown.
  - **The worker:** one delivery at a time, in the order of the entries (`seq`), so the entries of one print keep
    their order. States: `checking` (`hello` under way, or an entry waits for the first one), `idle`, `delivering`,
    `waiting` (the next entry's try lies ahead), `paused` (the gate is closed), `off` (no app access: entries are kept
    and wait), `stopped`. A failure that may pass – a time-out, a lost connection, a 5xx, 408, 429 – keeps the entry
    waiting 2 s, 4 s, 8 s … at most 5 min for failures in a row (the row starts again once the app answers or is
    reached), and the entries behind it wait too. **A `404` never parks:** the entry waits its delay, the gate closes
    and `hello` is asked at once (contract, section 7). The entry's own refusals – **`400`, `413`, `415`** and any
    other `4xx` but `401`, `403`, `404`, `408` and `429` – **park** it with its error and the app's own error code and
    message (`parked`, never sent again by itself; an admin can, see "Sending a parked entry again") and the next one
    goes; the contract's table names `400`, `413` and `415` and says the app answers no other `4xx` for an event or a
    booking. **`401` or `403` close the gate** (the token is wrong, or may not call the
    channel). An entry whose **time to live** runs out before it went out is marked `expired` and never sent, also
    while the gate is closed – a parked one too, at the next round, as it could not be sent again any more; so
    `parked` counts the entries an admin can still send again. **When the app is reached again** – any request of
    the spool copy that succeeds (`signalReachable` wraps the inventory in `src/index.ts`: the refresh every
    `APP_SYNC_MINUTES`, a fresh read of the spools, a create, a link) after the outbox's own last request (a delivery
    or `hello`) got no answer (no connection, a time-out) – the waiting entries are due at once (through an open
    gate; see the gate for what it does there). While the app answers the outbox – a `5xx`, a `408` or `429`, a
    refused token – a successful spool request changes nothing and the delays hold: the copy reads the spools fresh
    with nearly every action of the panel, which must not send the outbox at the app every 2 s. The signal
    never changes the request's answer: should the outbox fail there, that is logged and the app's answer passed on (a
    create the app took must not look failed, or a person creates the spool twice). At the **stop** of the bridge the
    delivery or `hello` under way is cut off (an entry stays waiting) and nothing is asked any more; after a restart
    `hello` is asked if entries wait, and what waited goes on, the first entry after the wait it had. Delivered
    entries are kept 7 days, parked and expired ones 30 after their last try (or their making, never tried), then
    deleted – except a **parked usage booking** (kind `booking`), which the prune never deletes by age: it is filament
    never deducted, so it stays until an admin sends it again or drops it (see below).
  - **Sending a parked entry again** (to-do `outbox-retry-parked`): a parked usage booking would be filament never
    deducted, so the admin can send a parked entry again once the cause is fixed – `outbox.retry(id)`,
    `POST /api/outbox/{id}/retry` (admin only). It waits again **at its old place in the order** (its `seq` stays),
    due at once, with its **same id** as `Idempotency-Key`, so the app still takes it only once should an earlier
    try have reached it after all. The old place rather than the end: the order is the outbox's promise, and the
    entries made after it that still wait then follow it as they would have; the ones already delivered cannot be
    called back either way. Its attempts and the error of its refusal (`last_error`, `app_error`) stay until the next
    try, which replaces them (a delivery clears them: a delivered entry shows no error of an earlier refusal); a refusal again parks it again, and the next one goes. Only a parked entry: a waiting
    or delivered one is `409` (`conflict`, `outbox.notParked` in `en` and `de`), an unknown id `404`, and a parked
    one whose time to live has run out becomes `expired` and is `409` as well – it is never sent; only that entry is
    marked, never a waiting one that may be under delivery. A parked entry past its time to live counts as `expired` at
    once in `status()`, in the list and in `GET /api/app-access` (marked when asked, not only at the worker's next
    round). With the app
    access off the entry waits like any other. The app's error code and message (`app_error_code`,
    `app_error_message`, migration `0010_outbox_app_error.sql`) come from the app's error body of the last failed
    try – never a header, the token or a payload; the message at most 500 characters, control characters replaced.
  - **Dropping a parked entry** (to-do `outbox-parked-booking-prune`): `outbox.drop(id)`, `DELETE /api/outbox/{id}`
    (admin only, never the panel or the slicer) deletes a parked entry for good – the way out for a booking nobody
    will send again (its grams stay undeducted: the admin's decision). `204`; a waiting, delivered or expired entry
    is `409` (`conflict`, `outbox.notDroppable` in `en` and `de`), an unknown id `404`, a bad id `400`. The log has
    the id and the kind, never the payload.
  - **API:** `GET /api/app-access` (admin, panel) carries the summary as `outbox`: `{ worker, pending, parked,
    expired, oldest_pending_at, next_attempt_at, last_delivered_at, gate: { state, reason, message, status, since,
    checked_at, next_check_at, app_version, contracts }, last_error: … | null }` (`null` without an outbox), so the
    panel and the app see a closed gate, since when and why (the gate's `message` in English or German from the
    catalog's `outbox.gate`); its `parked` is the count for a hint that entries wait for an admin.
    `GET /api/outbox?state=&limit=` (admin only) – `{ summary, entries }`, newest first: id, kind, method, path,
    state, created, time to live, attempts, the next try, the last error with the app's status (messages from the
    catalog's `spools.failures`) and `app_error: { code, message } | null`, the app's own error of the last failed
    try as it sent it. `POST /api/outbox/{id}/retry` (admin only) – the entry, waiting again (see above); `DELETE /api/outbox/{id}` (admin
    only) – drops a parked entry (see above).
  - **Fake app:** `createFakeApp()` returns a `delivery` beside the inventory – a generic receiver for any path
    that takes an entry once per key and counts repeats (`controls.received()`: id, method, path, body, `receipts`),
    and can be told how to answer the next deliveries (`controls.queueDeliveryOutcomes(...)`: `accept`,
    `accept_then_timeout`, `timeout`, `network`, `hang`, `server_error`, `too_many_requests`, `request_timeout`,
    `unauthorized`, `forbidden`, `rejected`, `payload_too_large`, `unsupported_media_type`, `not_found`);
    `deliveryAttempts()` and `maxConcurrentDeliveries()` for the tests. It answers `hello` by contract 1;
    `controls.setHello('no_endpoints' | 'other_contract' | 'invalid' | 'ok')` plays an app without the channel (404
    on `hello` and on every delivery), one of another contract, or an unreadable answer, and `helloCalls()` counts
    the asks, and `controls.setHelloLimits(value)` sets what its `hello` says in `limits` (any value; `undefined` leaves
    the field out, as an app from before the limits). `test/app/fake-app-server.ts` serves it over HTTP under `/api/bridge/`. With mock hardware and no
    `APP_URL` the outbox delivers to it.
- Job events and progress (AP-27, AP-47, to-do `bridge-events-progress-wiring`; built 2026-12-18 against the fake
  app): what the app hears of a job that points to one of its requests, by contract 1 of the bridge → app channel
  (`../docs/BRIDGE_APP_CHANNEL.md`, sections 4 and 6). `src/services/channel/` (no Hono): `events.ts` (the job
  events), `progress.ts` (the snapshots); the bodies' schemas in `src/shared/channel.ts`, written from the contract in
  its stricter reading where the app's own schemas are looser (any UUID version, fractions of a second, unknown fields,
  optional end fields): the bridge sends nothing only one side would take. **Off without app access**
  (`APP_URL`/`APP_API_TOKEN` unset and no mock hardware): no event is written, no snapshot sent – so the changes of
  such a period never reach the app, also not once the access is set (by design: nothing piles up for an app that is
  not there). Every call to
  `/api/bridge/*` – `hello`, the outbox's deliveries, the progress – carries **`X-Bridge-Time`**, the bridge's clock
  when that attempt goes out (`BRIDGE_TIME_HEADER` in `src/adapters/app/client.ts`; set per attempt, never stored with
  an outbox entry), so that the app corrects an event's `occurred_at` for the difference between the two clocks
  before it compares it with a person's last change.
  - **Job events** go through the outbox, written by the queue's hooks inside the transaction of the change they
    report (`src/index.ts` composes `onJobSaved` from the events' hook and then the print records' – so that a
    job's end event goes into the outbox ahead of the bookings its record's end writes –, and sets the new
    `onJobDeleted`, which the queue calls in `remove` after the delete, guarded like `onJobSaved`): an event exists if
    and only if its change was saved; its id (a UUID) is made once and is the item's `id` and the entry's
    `Idempotency-Key`; `occurred_at` is the time of the change (`startedAt`, `finishedAt`, the outcome's
    `updated_at`), never of the delivery. The outbox is opened before the queue, because the queue's opening can end
    a job already (`bridge_restarted`). The body is the whole call, `{ "events": [ <one event> ] }`, to
    `POST /api/bridge/events`; the entry's `kind` is the event's type. `job_started` at `STARTING` → `PRINTING` or
    `PAUSED` (with `estimated_seconds` from the file, `data` left out without one); `job_completed`, `job_failed` (the
    job's `failure_reason`), `job_cancelled` at the end (with `open_jobs`, `print_seconds` between `startedAt` and
    `finishedAt`, `energy` from the print record – `null` until AP-44 – and for a failed or cancelled print
    `printed_share`, the record's highest progress, `null` for a job that never printed); `job_outcome` with the
    plate confirmation's outcome; `job_removed` for a deleted `QUEUED` job. `open_jobs` counts the other jobs of the
    request that are `QUEUED`, `UPLOADING`, `STARTING`, `PRINTING` or `PAUSED`, in the same transaction. A job's
    `filename` and `plate` stay as they were when it is queued again (`requeue`), so the app knows the reprint of a
    failed plate. **A job without a request sends none** (the owner's own prints): the contract has no job event
    without one; the notices for push messages (`print_finished`, `print_paused`, `hms_error`) go for every print
    (below). The bridge cannot set or change a job's request
    after its upload, so the contract's `job_started` for a request set on an active job and `job_removed` for a
    request taken away never arise. A job event never expires (no `expires_at`): however long the app lacked the
    channel, the events go in their order once the gate opens – how the app keeps weeks-old events from becoming
    pushes is the app's (see the contract). Writing an event runs in a savepoint of its own (`SAVEPOINT job_event`):
    one that fails is undone and logged (once for a run of failures), and the change goes through without it – the
    app never hears of it. So it is **counted as `lost`** (`Outbox.lost(kind)`) and shown in the outbox's summary
    (`lost: { count, last_at, last_kind }` in `GET /api/app-access` and `GET /api/outbox`). The count lives in memory
    and starts at 0 with every start of the bridge; with the log line for each run that is enough for now – a table
    would need a migration for something that should not happen.
  - **Progress snapshots** (`PUT /api/bridge/requests/{request_id}/progress`) are **direct calls, never outbox
    entries** (contract, section 6: never queued, never repeated): while a job with a request is active, each look of
    the queue at the printer may send one – at once when `state` changes (`preparing` for `UPLOADING`, `STARTING` or a
    printer that prepares, `printing`, `paused`) and the end state once when the job ends (`finished` with 100 %, the
    last layer and 0 minutes; `failed`, `cancelled` with the last values and no time left); otherwise at most every
    30 s and only when a value changed; with values unchanged once every 90 s while the printer reports, so that a
    paused print does not go stale in the app (120 s). Values only of a print the printer has shown (before, its
    reading names the print before); unknown ones `null`, never 0; `expected_end_at` is `captured_at` plus the
    remaining minutes. A snapshot that fails is dropped – the next one goes at its time, so only the newest travels.
    **Only what was sent counts as sent:** while the outbox's gate is not open (the first job after a start, before
    `hello` answered) and for 15 minutes after a `401` or `403`, the snapshot stays due – it asks for the gate
    (`askGate`, at most once per 30 s) – and the moment the gate opens (`Outbox.onGateOpened`) a fresh one goes; a
    job that ended meanwhile sends its end state then. **Nothing silences a job for good:** after a `404` (no such 3D
    request, or an app that lost the channel – its outbox then closes the gate) the job waits until the gate opens
    again; after `stored: false, reason: ended` (the app has not taken the job's `job_started` yet, as after a new
    database, or the job is over there) it tries again after a minute. One log line per failure class, never the
    body. The snapshot names nothing of the printer. The interval is the app's `progress_interval_seconds` from its
    `hello` (`Outbox.limits()`, read at every look), the contract's 30 s without a valid one; the unchanged-values
    snapshot goes 30 s before the app's `progress_stale_seconds` (90 s for 120 s), never faster than the interval.
  - **Fake app:** `createFakeApp({ checkChannel: true })` (mock hardware and these tests) refuses an events body that
    does not fit `src/shared/channel.ts` with 400, as the app does, and keeps the progress snapshots
    (`controls.progress()`, answered `stored`, `older` for an older `captured_at`, or as `queueProgressOutcomes`
    says); `test/app/fake-app-server.ts` serves `PUT /api/bridge/requests/{id}/progress`. The contract's examples are
    fixtures in `test/fixtures/channel/` (`hello.json`, `progress.json`, one events body per job event type and per
    notice type, `print_finished_screen.json` for a print without a job; `print_failed.json` is the bridge's own example
    of its addition, not yet the contract's): the bodies the bridge sends equal them but
    for the ids and the time, and the app's tests should assert the same files.
- Notices (AP-40, to-do `push-event-detectors-bridge`; built 2026-12-18 against the fake app): what a person wants to
  hear about at the printer, for the admins' devices, by section 4.3 of the contract. `src/services/channel/notices.ts`
  (no Hono): the detectors as pure functions over one look at the printer and what they remember, and the watch that
  runs them after every change of the queue (which hears of every fresh printer report) and writes their notices into
  the outbox – `kind` is the notice's type, `expires_at` its `occurred_at` plus the time to live, which is also the
  entry's: a late notice is dropped, never delivered hours late. **Off without app access and in the replay** (its
  prints are no printer's now).

  | Notice | Fires | Lives |
  | --- | --- | --- |
  | `print_finished` | once per print: `FINISH` of a print the bridge saw running or paused – a queue job's (with or without a request) or one from the printer's screen (`job: null`, `data.name` the printer's name of it) | 6 h |
  | `print_failed` | once per print: `FAILED` of a print the bridge saw running or paused that no person stopped; `reason` (`filament_runout`, `error`, `unknown`), `print_error`, `message` (the catalogue's text of the code) and `name` as for `print_finished` – the bridge's addition to the contract | 6 h |
  | `print_paused` | once per pause the printer made, again after a resume – **unless it repeats the last one** (same `cause` and `print_error`) after a run of less than a minute (below); `cause`, `print_error` and `message` (below); **never a pause a person made** (cause `user`) | 1 h |
  | `hms_error` | once per code of severity `fatal` or `serious` – and the camera's warning of possible spaghetti (0C00-0300-0003-0008, 0C00-0300-0003-001B), though only `common` – **while the printer prepares, prints or is paused**, again when it comes back after it was gone for a minute or more (a shorter gap is the same error flickering); never for a code that explains the pause told, while that pause lasts; `message` the catalogue's text in English and German, `null` without one | 1 h |

  - **A look** is the printer's state, how it names the print (the queue's `printRef`, the `task_id`; a print from
    the screen by its name), `print_error`, the HMS list and, from the MQTT state store where there is one, whether
    the AMS is in a filament change and when the printer last confirmed a `pause` or a `stop` command. No look while
    the queue sees the printer out of sight – it hears of a new connection only from its first report that names
    `gcode_state` – nor while the state is unknown: a reconnect never reports from stale values. Besides the queue's
    changes the watch looks once more when a wait ends (a timer), in case no report comes before.
  - **Once per occurrence, also across a restart:** what the detectors remember – the print last seen, its name and
    how far it was told (`active`, `pausing`, `paused`, `finishing`, `failing`, `ended`; a phase that waits with
    since when, a told pause with the HMS codes that explain it), the HMS errors told and since when they are gone –
    is kept in `notice_memory` (migration 0012), written in one savepoint with the notices it led to; a write that
    fails is undone, logged once for a run of failures, and tried again at the next look. Waits and the minute of a
    gone HMS code count on the monotonic clock; after a restart they go on from the wall-clock time they began. A
    restart in the second between the printer's confirmation of a pause or a stop and the report that shows it loses
    the confirmation (the hints live in the process): that pause or stop then counts as no person's. A `FINISH` of a
    print the bridge never saw running is no news (the first look after a start, a print from the screen that came
    and went out of sight) – unless the queue completed the print's job within the last minute, so that every
    `job_completed` has its `print_finished`; a finish, a failure or a pause that happened while the printer was out
    of sight or the bridge was down, of a print it saw running, is told when it is seen, `occurred_at` then being
    that moment. A `FAILED` the bridge never saw running is no news either.
  - **No pause for the queue's own filament changes:** the printer stays `RUNNING` while the AMS changes (recordings
    `print-ams`, `pause-resume-stop`); only `PAUSE` counts.
  - **A pause waits for its code** (`PAUSE_CODE_WAIT_MS`, 20 s): the printer names a code some seconds after the
    state (the recordings: `print_error` 2 s after its HMS entry; the stop's `0300-400C` 6 and 16 s after `FAILED`).
    It goes the moment `print_error` names one, a person's pause (a `pause` confirmed at most 30 s before it began,
    from the panel, the app or the slicer in the network) is settled at once and sends nothing, and any other goes
    when the wait ends with the cause known then; a pause that ends before its wait (a resume) sends nothing.
    `occurred_at` is the moment the pause began.
  - **The cause of a pause:** a runout by `print_error` (`xxxx-8011`, `xxxx-801A` of the AMS and the external spool,
    `0300-8004`, `0300-8015`; every code of that shape says so in Bambu Lab's lists) or an HMS runout entry
    (`07xx-2s00-0002-0001`); a prompt of the AMS or the external spool to load or unload (`xxxx-C0xx`, the external
    spool's `07FF-C006` while a spool was fed by hand) `filament_change`; any other code `error` (a cut that failed,
    a jam, a clog, the plate warnings); without a code `user` for a confirmed `pause` (sends nothing; also while the
    HMS entry of a run-out earlier in the print is still listed), then `error` for an active HMS error, `filament_change` while the AMS is in one, else `unknown`. `message` is the catalogue's
    text of `print_error`, else of the first HMS error that explains the pause. The simulation has no state store:
    its pauses are never a person's.
  - **A resume the printer refuses is no new pause** (`PAUSE_REPEAT_RUN_MS`, 60 s; to-do
    `printer-error-0300-801e-evidence`): after a resume with the fault still there the printer runs about a second
    and pauses again with the same error (2026-12-20, "the extrusion motor is overloaded" `0300-801E`: three tries in
    31 s, each a push before). A pause with the same `cause` and `print_error` as the last pause of the print the
    printer made is told by nothing when the print ran less than 60 s since the pause before it ended; it counts as
    that pause's repeat, so a chain of refused resumes stays quiet, and its HMS errors are explained as for a told
    pause. Another code (the tool head's cover `0300-8005` on the third try) is news, as is the same code after a run
    of a minute or more, after a person's pause (which forgets the last one) or in another print (an ended print
    forgets its pauses). The print's memory keeps the last pause's cause and code (`told_pause`) and when the print
    went on (`resumed_at`), so the rule holds across a restart. Recording `hms-extruder-overload` (the pause with the
    three HMS errors, the hot end's leaving) is replayed by the notice tests.
  - **What explains a pause:** its HMS runout entry, the HMS errors of the module its `print_error` names (the first
    four digits: `0700-2000-0002-0001` for `0700-8011`), or, without a code, the HMS errors that paused it. None of
    them is an `hms_error` while the pause lasts – one runout is one push – and an HMS error that appears while the
    pause waits for its code is held until the pause is settled.
  - **A failure waits for the signs of a stop** (`FAIL_CODE_WAIT_MS`, 30 s): the stop's code `0300-400C`, a `stop`
    the printer confirmed at most 30 s before, or the queue's cancel of the job (`CANCELLED`) – then it sends nothing
    (a person did it). Another code sends `print_failed` at once (`filament_runout` for a runout, else `error`),
    none at the end of the wait (`error` with an active HMS error, else `unknown`). Only a new code counts: at
    `FAILED` the code of before (the told pause's, or the last look's while the print ran) stays a while – the print's
    memory keeps it (`code`) – so a stop at the screen after a runout pause is no `print_failed filament_runout`. A
    pause made at the printer's screen confirms no command and goes as `unknown` after its wait
    (`docs/DETECTION_TESTS.md`, test 4).
  - **The job events first:** the finish or failure of a queue job's print is told only once the queue has ended the
    job (`JOB_END_WAIT_MS`, 60 s, for a queue that cannot: its look at the report failed), so that `job_completed` and
    `job_failed` are in the outbox before `print_finished` and `print_failed`; the queue tells its listeners also
    after a change that threw, and the store's state alone would run ahead.
  - **The job of a notice** is the queue job that printed the print (`printRef`), with its `request_id` (`null` for a
    job without a request), `null` for a print from the screen; an HMS error, which goes only while the printer works
    on a print, names that print's job. For a job with a request the outbox keeps the order of `job_completed` before
    the `print_finished` of the same job: the app tells the request's owner from the job event and the admins from
    the notice, and an admin who owns the request hears it once (the app's rule).
- The run-out of a running print (to-do `print-multi-spool-runout`, the owner's variant B of 2026-12-22): one answer
  that the touch panel and the app show alike. **Built without the printer** (no recording holds a run-out); the steps
  at the printer are in `docs/PRINTER_TESTS.md`.
  - **`GET /api/runout`** (`{ runout: … | null }`, admin and panel; `src/shared/runout.ts`, `src/routes/runout.ts`):
    the latest run-out of the open record, or `null`. `src/services/runout/rules.ts` is pure (`runoutOf`: the record,
    the reading, the slots, the spool copy in; the view out), `service.ts` puts it together. It says which slot ran
    out, when, at which percent and layer, whether the printer waits (`waiting`), whether a spool sits in the slot
    (`slot_present`, `null` when the reports are not fresh), what the slot was set to, the spool and what the
    inventory will have on it after the print (`left_g`: `takenByRunout` plans the finished print's bookings, so the
    number is the one that will be booked), what the print goes on with (`next`; `by_itself` for a switch the printer
    made), a spool nobody named (`choose_spool`; on the external holder once the old spool was empty or the print goes
    on), and the other slots with **the same filament ID** (`others`, the same colour first). The same spool pushed in
    again ends it: the view is `null`. Codes the printer still lists from a run-out before are no new one: a pause
    counts when the code went in between, or nothing was printed since, or the slot that feeds is reported empty.
  - **The question** ("was the spool empty?", `question`) is asked at once and blocks nothing. It names the spool that ran
    out (`spool.code` is its inventory code, migration `0027_spool_copy_code.sql`). It needs a known spool,
    `APP_SEND_BOOKINGS`, and a booking of the spool's part that will carry the answer (`carries` of `takenByRunout`): a
    file without weights has none, nor has a run-out in the first layer of a print split by layers. Without one of
    them an answer would lead nowhere. After the print an admin answers on the request's page in the app; a print
    without a request has no such page yet, so no text promises a question there. `PUT /api/runout/answer` (`{ id, empty }`,
    admin and panel, strict) keeps it on the segment, changeable until the print ends, then 409; the `id` names the
    record and the segment, so an answer never reaches a later run-out (409 as well). Whoever stands at the panel may
    answer; in the app only admins have the bridge.
  - **The resume waits** (`resume_blocked`, `requireResumable` in `POST /api/printer/resume`: 409 with the slot's name,
    nothing sent) only while the bridge is certain that it could only pause again: the printer waits for the run-out,
    a fresh report shows the slot empty, no other slot holds the same filament in the same colour, from which the
    printer might go on by itself, and none is reported as feeding (a person may have loaded it at the screen,
    whatever its colour). Never when the bridge does not know; the printer's own screen always works.
    Nothing resumes by itself.
  - **Another slot with a fitting spool** is named, without a button: how the printer goes on from it was never seen.
    `stand_in_slots` of the snapshot tells what the printer itself says (`device.extruder.info[].filam_bak`, bit masks
    of slots that back each other up, decoded by `decodeStandInSlots`; `docs/HARDWARE.md` of the main repository). No
    rule decides by it yet.
  - **The push** (`print_paused` with `cause` `filament_runout`) carries `runout`: slot, spool, percent, layer.
  - **The kiosk display** wakes on the pause as before, and on the run-out itself as a kind of its own (`print_runout`):
    one kind wakes once in 10 minutes, so a run-out soon after a pause somebody made would have stayed in the dark.
  - **For the release:** the app goes first (`docs/BRIDGE_APP_CHANNEL.md` of the main repository). **Back up the
    database right before the deploy** (`sudo systemctl start bruno-bridge-backup`): the migration for the spool's code
    keeps an older bridge from starting on it, so the way back is that backup, and what was printed since is lost with
    it. **Deploy only while nothing prints:** a print begun before does not say what its slots were set to, so a switch
    to another slot would not be followed, and the rest booked for the spool that ran out.
  - Tests: `test/runout/` (`rules`, `api`, `cases`: the review's cases with the real history and slots in one process,
    with the slot reported empty before, at and after the pause – `world.ts` –, and `entry`: the real process against
    the fake printer and app, from the run-out to the bookings), `test/panel-runout.test.ts`.
- Usage bookings (AP-34, to-do `usage-bookings-ap34`; built 2026-12-18 against the fake app; per segment since
  to-do `print-multi-spool-runout`): what a print took of each filament, for the spool that was in its slot while it
  was printed, by section 5 of the contract.
  `src/services/channel/bookings.ts` (no Hono): `planUsage` (pure: a print record → what is booked), `bookingOf` (the
  contract's item), and the service the history's `onRecordEnded` and the outbox's `onDelivered` call.
  - **When and how:** once per print, when its record ends, inside the savepoint of the end – within the queue's
    transaction for a job's end, within the history's own for an end by the printer's state – so a booking exists if
    and only if the end was saved, and a restart neither loses nor doubles one (a record whose `usage` is kept is done
    with). From the record's file grams per filament with its slot, and the segments of that slot ("Print records"
    above):

    | The print | Booked |
    | --- | --- |
    | completed (also one called "failed" at the plate: the filament was used) | the file's grams per filament, `share` 1 |
    | failed or cancelled after it printed | grams × the printed share, rounded to 0.01 g |
    | ended unseen (`printer_lost_print`) | the same, as `failed` |
    | a start that timed out and printed after all | by how the print really ended (its record goes on and ends then) |
    | a job that never printed (no `started_at`) | nothing |
    | from the printer's screen (no job, no file data) | nothing: `usage` stays `null`; a person deducts it by hand in the app |
    | a filament without grams, or 0 g after the share | no booking for it |
    | a slot without a spool | a booking with `spool_id: null`, the filament's material and colour, so the usage is not lost silently |
    | another spool in the slot during the print | one booking per spool, each the part of its span (below) |

  - **Booking per segment** (owner, 2026-12-19, decision 1): a print without a change of the spool books as it
    always did – one booking per filament, the whole amount, for the spool at the start, the same body. With a
    change in the filament's slot the same total is split by the spans of the print (`usageSpans`): **by layers**
    when the record has a usable layer count (`layersUsable`: `layer_total` > 0, the layer reached – all of them
    for a completed print, the highest seen for another – above 0 and not above the total, every boundary with its
    layer, the first at 0, never going back), **else by the progress**. Layers follow the filament more closely: the
    progress counts time, and the preparation before the first layer and the end after the last take a share of it
    (the 38-layer print of the recording `print-ams` reads 30 % at its first layer and 64 % at its last, then 100 %
    at `FINISH`; a change at its layer 37 would have booked 39 % to the new spool by the progress, 3 % by layers).
    The spans are cut at how far the print got, spans without a length on that basis left out, segments in a row
    with the same spool taken together (the same spool pushed in again after a run-out is one booking). Each span's
    part is `total × span ÷ the sum of the spans`, rounded to 0.01 g; the last one takes what the rounding left, so
    **the parts always add up to the amount an unsplit print would book** (a test checks it over 4,000 random
    histories, `test/channel/bookings-split.test.ts`). The amount itself stays the printed share of the file's
    grams, as ever. A span without a spool – after a run-out nothing was assigned – is a booking with
    `spool_id: null` (the app keeps it as `unassigned`, for an admin to assign). Two filaments from one slot share its spans. `share` and `cause` stay
    the print's: every booking of a print says how far the print got, not how long its span was. Either way the
    split is an estimate, like the amount of a cancelled print.

    | The slot during the print | Booked |
    | --- | --- |
    | spool A to layer 150 of 300 (46 %), then B, completed | half the filament's grams to each, by layers |
    | spool A to 62 %, then B, completed, no layer count | 62 % of the filament's grams to A, the rest to B |
    | A, changed at 0 % (before the print began) | everything to B |
    | A, changed at 100 % | everything to A |
    | A to 33 %, B to 66 %, then C | three bookings |
    | A, its slot reported empty at 97 % (or released by hand), nothing else | everything to A: it fed on from the path |
    | a run-out of A at 40 %, nothing assigned afterwards | 40 % to A (`segment.runout`), the rest without a spool |
    | a run-out of A at 40 %, B scanned only at 50 % | 40 % to A, the rest to B: it fed since the run-out |
    | no spool assigned at the start, B assigned at 70 % while it prints, the slot never reported empty | everything to B: it was in the slot all along |
    | no spool assigned at the start, a run-out at 40 %, then B | 40 % without a spool (`segment.runout`), the rest to B – also for a run-out code the bridge does not know: the slot reported empty at 40 % |
    | no spool assigned at the start, B assigned during a pause at 70 %, the slot not seen empty | 70 % without a spool, the rest to B |
    | a run-out of A at 40 %, nothing assigned, the spool pushed in runs out at 55 %, then B | 40 % to A, 15 % without a spool, the rest to B |
    | A moved to another slot at 20 % | 20 % to A, the rest without a spool |
    | a run-out of A at 62 %, A pushed in again | one booking for A, the whole amount |
    | a run-out of A at 62 %, then B; cancelled at 80 % | 62/80 of the cancelled amount to A (`segment.runout`), 18/80 to B |
    | a run-out of A in A2 at 62 %, the printer goes on by itself from A4 with C | 62 % to A with slot A2, the rest to C with slot A4 |
    | A's slot reported empty at 60 %, B pushed in at 61 %, the pause for the run-out at 63 % | 63 % to A (`segment.runout`), the rest to B |
    | a run-out of A on the external holder at 40 %, nothing assigned anew | 40 % to A, the rest without a spool |
    | the bridge restarts between the change and the end | the same: the segments are on the record |

  - **On the record** (`usage.bookings[]`): each booking with its `segment` – `from_percent`, `to_percent`,
    `from_layer` and `to_layer` when the split went by layers, and `runout` (its span ended because the slot's filament ran out, and another spool or none followed: this spool
    may be empty), then with `ran_out`: when, at which percent and layer, when the print went on, from which other
    slot, and the answer `empty`.
  - **In the body** (`changeOf`; optional fields of the contract, section 5): `span` for a booking of a part of a print
    and `runout` for the part a run-out ended, with how long the print waited (0: it never stopped) and the answer.
    `empty: true` makes the app take off what is left after the grams as well, in the same transaction, unless a
    person set the spool's weight after the run-out; no answer is a normal booking, and an admin can still answer on
    the request's page. **`slot` is the slot that fed the part.** A whole print from one
    spool is sent as before, without either field. An app that does not know them ignores them.

  - **The printed share** is the record's `progress_percent` (the printer's `mc_percent`, the highest seen) – the same
    share the job events send as `printed_share`. It follows the slicer's time estimate, not the filament: the start
    sequence counts as time, and layers differ in what they take. The file's grams (`used_g` of the plate in
    `slice_info.config`) include the purge line, the flushes and the prime tower as the slicer counts them, so
    nothing is added for the start: an early cancel is booked a few grams off either way, a completed print as the file
    says. Grams over the contract's 10 kg are capped there.
  - **Sent** – one outbox entry per booking (`kind: booking`, `POST /api/bridge/bookings`, the body
    `{ "bookings": [ <one> ] }`, the contract's checklist; the app books each in a transaction of its own), its id
    made once and both the item's `id` and the `Idempotency-Key` – only with **`APP_SEND_BOOKINGS=true`** and app
    access. **Off by default** until the owner decides how the app's deduction by hand and the bookings exclude each
    other (contract 5.1, to-do `manual-deduction-vs-bridge-booking`): off, the usage is computed and kept on the
    record all the same (`usage.sent: false`, booking ids `null`), so the history shows it, and **it is never sent
    later**, also when the switch goes on: a person deducted those prints by hand. **The switch is the brake for the
    bookings that wait as well:** while it is off the outbox holds back its pending `booking` entries (its `held`
    option) – they stay pending, are neither sent nor parked nor dropped, the other entries go past them, and the
    summary counts them as `held` (`GET /api/app-access`, `GET /api/outbox`); once the switch is on again they go,
    with their keys. Held, not dropped: a dropped booking is a deduction lost for good, while a held one can still go
    once the owner has decided.
  - **The answer** (the outbox's new `onDelivered`, which hands over the app's body of a 2xx; the client's `deliver`
    resolves with it): per booking its `result` and `remaining_g` are kept on the record; `booked` sets the spool's
    copy to what the app says is left at once (`spool_copy.quantity_g`, also for the pre-flight's low-filament
    warning) – not for a repeat (`duplicate`), whose answer is the first one's; `unassigned` and `spool_missing` stay
    a note on the record (and a log line). An answer never sends anything again. A usage that cannot be written (the
    savepoint fails) is lost for good, as the record has ended: each one is an error line with its record and job,
    for a deduction by hand.
  - **Fake app:** with `checkChannel` it refuses a bookings body that does not fit `src/shared/channel.ts` with 400,
    and answers bookings like the app: a spool it has loses the grams (never below 0) and the answer says what is
    left, no spool is `unassigned`, an unknown one `spool_missing`, a repeat gets the first answer with `duplicate`.
    The contract's example is `test/fixtures/channel/bookings.json`.
- Smart plug (AP-44, to-do `smart-plug-sem6000`; built 2026-12-18 against a broker of the tests and the simulated
  plug): the printer's Voltcraft SEM6000. **The owner's decision (2026-12-18):** an MQTT bridge on the server owns the
  plug – Home Assistant uses it too, and the plug takes one Bluetooth connection at a time – so bruno never connects to
  it itself; it is a client of the server's local broker (`PLUG_MQTT_URL`, the role sets `mqtt://127.0.0.1:1883`).
  Without the variable there is no plug; with `MOCK_HARDWARE=true` a simulated one stands in.
  - **Topics** (`src/adapters/plug/transport.ts`; prefix `PLUG_TOPIC_PREFIX`, default `sem6000/printer`):
    `<prefix>/state` (retained, every 10 s and right after each switch:
    `{"state":"ON","power_w":13.22,"voltage_v":230,"current_a":0.185,"freq_hz":49}`), `<prefix>/energy` (retained,
    every 60 s: `{"today_kwh":0.483}`, the plug's counter of today, which starts again at midnight),
    `<prefix>/availability` and `PLUG_BRIDGE_STATUS_TOPIC` (default `sem6000/bridge/status`; retained, `online` or
    `offline`), and `<prefix>/set`, where the bridge publishes `ON` or `OFF` **not retained** (a retained switch
    would switch the plug again whenever the MQTT bridge reconnects). QoS 0. A message that does not read is
    ignored, logged once per topic for a run of them. A retained state or energy (the broker's copy, sent right after
    each subscription) may be old: it is shown, and stale until a live one arrives (within 10 s or a minute); it is
    neither a power report nor a switch that followed.
  - **Adapter** (`src/adapters/plug/mqtt.ts`, MQTT.js): one client, reconnecting as the printer's does (a new client
    per attempt, 1 s doubling to 60 s, back to 1 s once subscribed), keepalive 30 s, an optional login
    (`PLUG_MQTT_USERNAME`, `PLUG_MQTT_PASSWORD`). Never logged: the address, the user name, the password, a network
    error's message. The unit allows loopback TCP as it is (`RestrictAddressFamilies` has `AF_INET`, no
    `IPAddressDeny`). **Simulated plug** (`src/adapters/plug/simulation.ts`): online at once, a switch takes a second,
    about 13 W idle, 100 W while the simulated printer heats, 150 W while it prints, 0 W off; its counter integrates
    that and starts again at local midnight. The simulated printer follows it (`src/adapters/printer/power-mock.ts`,
    mock wiring only): off, it is gone as at a power cut – no connection, its last values kept, so the queue takes it
    as out of sight, and the control mock drops its print, heaters and overrides; on, it boots for about 20 s and then
    reports again, idle and cold, from the start of the simulation's cycle, so that a print it ran ends by the queue's
    own rule for a print that vanished (`printer_lost_print`), as with the real printer.
  - **Service** (`src/services/plug/service.ts`): the model of `GET /api/plug` (`PlugStatus`, `src/shared/plug.ts`):
    `configured`, `simulated`, `broker_connected`, `bridge_online` and `available` (`null` until said), `state`,
    `power_w`, `voltage_v`, `current_a`, `freq_hz`, `state_at`, `today_kwh`, `energy_at`, and `state_stale` (older
    than 60 s, or retained) and `energy_stale` (older than 5 min, or retained) on the monotonic clock – stale values
    are shown as they were and never trusted for an `off`, the plug's state no more than its power. The live power
    reports of the last 3 minutes are kept in memory for the safety rule (a start of the bridge begins with none). `switch` says what a switch would do now: `can_on`, `can_off`, `unavailable` (why
    nothing can be switched: `not_configured`, `broker_unreachable`, `unavailable` when the MQTT bridge or the plug is
    offline), `off_hold` and `off_warnings` (below) and `pending` (a published switch whose state has not followed,
    for at most 30 s).
  - **Switching** (`POST /api/plug/switch`, `{"state":"on"|"off","emergency"?:true}`, strict): refused with 503
    `unavailable` when nothing can be switched; otherwise published, and the route waits up to 5 s for a state report
    after the publish that shows the state asked for: **200** when it came, **202** when not yet (the switch is
    `pending`; the state follows on `GET /api/plug` and the live message). The plug's own reason is in `details` paths
    (`plug.not_configured`, `plug.off_needs_emergency`, …), as the pre-flight's blockers are, so the generic error
    codes stay as they are; the reason's text (English and German) is the error's `message` – the panel and the app
    show it. Every switch is logged with who asked (`person`, `auto`).
  - **A person's off** (`src/services/plug/safety.ts`; **the owner's rule of 2026-12-19**, which replaced the locks of
    the first version: "I want to be able to switch the printer off with a hot nozzle and bed – that does no harm.
    Other locks such as high power make no sense either. Only while the printer prints should the button react with
    a delay (10 s hold), so that it still works as an emergency stop."): a person may always switch off. What the
    bridge knows is shown as hints under the button, `switch.off_warnings`, every one that applies, most important
    first: `off_printing` (the printer in sight prepares, prints or pauses, also a print from its screen),
    `off_job_active` (a queue job is UPLOADING, STARTING, PRINTING or PAUSED), `off_hot` (nozzle above 50 °C or bed
    above 45 °C; out of sight as it last reported them less than 20 min ago), `off_power_high` (the plug drew more
    than 60 W in the last 3 minutes, **its highest fresh report, never one sample** – a bed heater between two pulses
    draws little for a few seconds; the P2S draws about 13 W idle and well over 100 W while it heats or prints) and
    `off_unverified` (the printer out of sight, or in sight without its temperatures, and fewer than 6 fresh power
    reports in those 3 minutes – also the first minute after a start of the bridge, whose window begins empty; not
    when the plug says now that it is off). `switch.off_hold` says how the off is held: **`emergency`** while the
    printer may be printing – it reports preparing, printing or paused, a queue job is active, or, out of sight, the
    plug drew more than 60 W in the last 3 minutes –, a 10 s hold that sends `"emergency": true`: the off ends the
    print; without that flag the route answers 409 `conflict` (`plug.off_needs_emergency`, then one `details` entry
    per hint, the message the first hint's text), and an emergency off is logged at warn with its hints.
    **`normal`** otherwise, a 2 s hold, also when the printer is hot or not seen. `can_off` is true whenever the plug
    can be switched and is not off. Switching **on** is always allowed. A print a power cut ended ends by the queue's
    own rule (`printer_lost_print`); a switch never touches the plate's state: a printer switched on with a plate
    whose state is unknown stays unknown.
  - **No off during a firmware update** (the one refusal left; `offBlock` in `safety.ts`): while the printer or an AMS
    installs an update (`update.running`, from `upgrade_state`, "Printer state" above) an off is refused with 409
    `conflict`, `details[0].path` `plug.off_updating` (English and German text, logged at warn) – a person's normal
    off, the automatic off and the per-job power off after the print alike (the `switchTo` check sits before all of
    them; the after-print wait also drops itself, logged; the automatic off's own condition `autoOffHolds` fails too),
    because a power cut in the middle of a flash can leave the device unusable. **A person's emergency stop always
    stays** (`"emergency": true`, the 10 s hold; logged at warn as an off during a firmware update): the update state
    is read from the printer's reports and could be wrong or stuck in an unseen status, and a fire is worse than a
    bricked printer (Smilla's review of PR 113, 2026-12-19). `switch.off_blocked` is `off_updating` then, `off_hold`
    `emergency` and `can_off` stays as it was; the panel shows the text as a note under the button, whose hold is the
    emergency stop's. The rule judges the printer by its last report: in sight it speaks for itself; **out of sight**
    an update it last reported as running still blocks for 30 minutes after that report (`PLUG_UPDATE_HOLD_MS`: an
    update restarts the printer and the connection drops while it flashes and reboots; the P2S and an AMS take well
    under half an hour), then the printer counts as lost, not updating. While the update state is **unknown** (`null`:
    no `upgrade_state` seen, a bridge started in the middle of an update) the rule is as before – the hints and the
    hold decide – since nothing says an update runs. It adds no hint and changes no `off_warnings`; the 10 s emergency
    stop while printing is as it was (a printer does not update during a print). Switching on is
    never refused. If the printer is stuck in a status the bridge reads as running, the off stays refused until the
    printer reports another one – a person then switches at the printer's own switch.
  - **After an `on`** the printer needs about a minute to boot; the queue treats it as out of sight until its first
    report, as after any outage (nothing else to do: the runner starts nothing without a fresh report).
  - **Automatic off** (`PLUG_AUTO_OFF_MINUTES`, 5–1440, off unless set): looked at every 15 s and at every message;
    when for that many minutes without a break the plug was on with a fresh state, the broker and the plug reachable,
    no queue job active and none released and waiting, the printer in sight and at rest (`idle`, `finished`,
    `failed`) with both temperatures known and cold, and **nothing to warn about** (it stays as strict as the first
    version's locks; only a person's off changed), the plug goes off through the same switch, logged with its reason ("The plug is switched off automatically"). A person's `on` starts the
    time again. Out of sight the bridge never switches off by itself. `auto_off.due_at` says when it would.
    **Unset on the home server** (the owner's decision of 2026-12-19: no automatic off by idle time there; the
    Ansible role never writes it): the off after the print below takes its place.
  - **Power off after the print** (`src/services/plug/after-print.ts`, migration 0016; the owner's decision of
    2026-12-19): a job's own switch `power_off_after` (default off), set with the release (`power_off_after` in the
    body of `POST /api/jobs/{id}/release`, kept only when the release goes through) or with
    `PUT /api/jobs/{id}/power-off-after` `{ "value": boolean }` (admin, panel) until the job ends, also while it
    prints (409 for an ended job); every job answer carries it and the queue's revision moves with it. When such a job
    ends **COMPLETED** – never FAILED (the error stays readable on the printer) or CANCELLED (a person who cancelled,
    or stopped it at the printer's screen, is there) –, the bridge waits until the printer reports its nozzle below 50 °C, **at most 15 minutes** after the end
    (then it switches all the same; a hot nozzle does no harm by the owner's rule), and switches off as a person's
    normal off would (`by` `after_print`), never as the emergency stop: should the bridge judge an off an emergency
    by then (a print from the printer's screen), it switches nothing. Nothing either, each logged, when another
    queue job is active or a released one waits to start ("the queue continues"; a job on hold does not count), when
    the plug cannot be switched or is off already, or when the job's switch was turned off meanwhile. It follows the
    queue's notifications (a job that was active and no longer is has ended; one back in the queue after a failed
    start has not) and looks every 5 s. The wait lives in memory only: a stop of the bridge drops it, logged.
    Without a configured plug the switch is kept but does nothing; clients show it only when `GET /api/plug` says
    `configured`. The job's end event to the app carries no new field (channel contract 1 as it is).
  - **Energy per print** (`src/services/plug/energy.ts`, migration 0015): from a print record's beginning (the
    history's new `onRecordBegun`: a job's start command, a print from the screen, a timed-out start the printer shows
    after all) to its end (`onRecordEnded`, in the same savepoint). The counter's rise is the energy; a counter lower
    than the last one seen, on a later local day of the server (its time zone; the plug's counter starts again at its
    local midnight), ends a day, whose part up to its last value is carried over (what the plug counted between its
    last report of the old day and midnight, at most a minute, is lost). A lower counter on the same day – the MQTT
    bridge restarting and sending 0 once, a dip – is ignored and logged once, so no day is counted twice. Beside it the power reports are summed
    over time (trapezoids between reports at most 30 s apart) as a cross-check (`energy_power_wh`). The record gets
    the counter's value (`energy_method` `counter`) when the counter was read and is fresh at the end, else the
    power's (`power`) when its reports cover at least 80 % of the print, else none; with `PLUG_EUR_PER_KWH` the price
    (`price_per_kwh`). The counter must agree with the power's sum when that sum can judge it (reports covering at
    least 80 % and at least 5 Wh summed): a counter's rise below half or above twice the sum is not taken, the
    power's is (`power`), and the record's end logs a warning with both numbers – seen live, the MQTT bridge reported
    `today_kwh` 0 all day while a print of 8.5 h drew 787 Wh. Without such a sum the counter is taken as it is;
    `GET /api/plug` shows `today_kwh` as the plug reports it. What is measured while a print runs is kept in `print_energy`, written once a minute with the
    counter, so that a restart loses nothing of the counter. A job's end event is written before its record ends: it
    asks the meter for the energy as the record will end with it, so the event's `energy` (`wh`, `cost_eur`,
    `eur_per_kwh`, contract 1) and the record agree; without a plug it is `null`. `GET /api/history` shows
    `energy_wh`, `energy_method`, `energy_power_wh` and `price_per_kwh`. Writing it never stands in the way of the
    record: a failure is logged and the record goes on without its energy.
  - **Routes and live:** `GET /api/plug` and `POST /api/plug/switch` for admin and panel, never the slicer; the live
    WebSocket sends admin and panel a `plug` message with the status right after the queue's revision and again
    whenever it changed, read at most once a second for all clients (so a value going stale or a printer cooling down,
    which changes `off_warnings` and `off_hold`, arrives too).
  - **Practical checks for the owner** (on the server, after the deploy): (1) on the panel switch the plug on with the
    printer off (a hold of 2 s on "Drucker einschalten"): the printer boots and connects within about a minute
    (`GET /api/printer` reachable), the plate stays as it was. (2) During a print the off button needs the 10 s hold
    (emergency stop) and shows "The printer is printing – switching off ends the print"; a short hold switches
    nothing; after the 10 s the printer goes off and the job ends `printer_lost_print`. With a hot idle printer the
    normal 2 s hold switches off, with the hint. (3) After a print, compare its `energy_wh` (`GET /api/history`)
    with the plug's own counter (`today_kwh` before and after, in Home Assistant or
    `GET /api/plug`): they should agree to a few Wh, and `energy_power_wh` within a few percent. (4) Stop the MQTT
    bridge for a moment: `GET /api/plug` shows `bridge_online: false` and a switch is refused with
    `plug.unavailable`; Home Assistant keeps working. **Questions for the owner** (from the review; they size the rule):
    (5) the lowest power the P2S draws during a print, over a few minutes (the bed between its heater pulses): the
    window of 3 minutes must always hold a report above 60 W while it prints; (6) how long the MQTT bridge holds a
    `set` while the plug's Bluetooth link is down – a switch it sends minutes later would surprise; (7) that
    `sem6000/printer/set` has no retained message on the broker (`mosquitto_sub -t sem6000/printer/set -v` shows
    nothing right after it starts) – a retained `OFF` would switch the printer off whenever the MQTT bridge
    reconnects; (8) whether the broker allows anonymous login from 127.0.0.1 (else set `PLUG_MQTT_USERNAME` and
    `PLUG_MQTT_PASSWORD`).
- Slicing service (AP-60, the bridge's side; to-do `slicer-bridge-service`; built 2026-12-20 against the mock slicer
  and the fake app, and **run through the bridge with OrcaSlicer on the server the same day** – two STLs of the
  app's requests, 10 KB and 2.6 MB, sliced in 1.5 s and 2.6 s and queued on hold with their pre-flight passed, the
  preview a BLP file of 109 KB, the work folder empty afterwards; see "Open" for what that run found): the bridge
  turns one STL of a print request in the app into an
  ordinary job of the queue, for the slicing view of the app (AP-61). The limits are the owner's
  (`../docs/DECISIONS.md`, "Slicing on the server"): models of one request in one filament, or a project, the
  existing profiles, turning only. Three things hold whatever is added: **the result goes the way of every upload** (`queueSavedThreeMf`: on
  hold, pre-flight pending; then `queue.edit` gives the one filament its slot and runs the release pre-flight) and
  nothing here releases or starts a job or touches the plate; **one slicing at a time**; and the bridge **writes only
  into its own work folder** – the model is the app's, the presets are the server's and the desktop's.
  - **Who does what:** the server's side is the role `orcaslicer` – OrcaSlicer at a pinned version, the server's own
    presets, the repository the desktop pushes its presets to, and the template unit `bruno-slicer@<id>.service`,
    which runs OrcaSlicer's command line confined; a polkit rule lets the bridge's user start and stop exactly that
    unit. **The interface between the two – the folders, `job.json`, the start, the exit codes – is written out
    under "Slicing on the server" above**, and is not repeated here. The bridge never runs OrcaSlicer itself: it
    writes `<SLICER_WORK_DIR>/<id>/in/`, runs the command and reads `<id>/out/`.
  - **Code:** `src/services/slicing/` – `service.ts` (the states and the flow), `store.ts` (SQL), `presets.ts`
    (the preset files and the profiles), `nozzle.ts` (the nozzle in the printer, and the one it reported last),
    `filament.ts` (the slot's filament and the spool's preset), `bundle.ts` (OrcaSlicer's own filament presets for
    the P2S, read from its installation), `workdir.ts`
    (the work folder, `job.json`), `outcome.ts` (exit codes and `result.json`), `preview.ts` (the BLP converter),
    `stl.ts`, `serialize.ts`; `src/adapters/slicer/command.ts` (the command) and `mock.ts` (the stand-in);
    `src/routes/slicing.ts`; `src/shared/slicing.ts` (schemas, the preview format); migrations `0022_slicings.sql`
    and `0023_printer_nozzle.sql`.
  - **Configuration:** `SLICER_ENABLED` (`true`: the server's slicer; not set: off, and with `MOCK_HARDWARE=true`
    the mock slicer with its folders below `DATA_DIR/slicer-mock`; `false`: off), `SLICER_WORK_DIR`
    (`/var/lib/bruno-slicer/work`), `SLICER_BASE_DIR` (`…/base`, the server's presets), `SLICER_PROFILES_DIR`
    (`…/profiles`, the desktop's), `SLICER_FILAMENT_IDS` (OrcaSlicer's
    `resources/printers/bambu_filament_ids.json` in its install), `SLICER_SYSTEM_PRESETS` (its
    `resources/profiles/BBL.opc`: which filament preset is for which nozzle), `SLICER_COMMAND` (`systemctl start --wait
    bruno-slicer@{id}.service`) and `SLICER_STOP_COMMAND` (`systemctl stop bruno-slicer@{id}.service`) – words
    separated by spaces, `{id}` in place of the id, run without a shell, quotes and `$` refused – and
    `SLICER_TIMEOUT_S` (960: the unit's own limit of about 900 s comes first). Without a slicer every route below
    answers 503 and `GET /api/health` says `slicing: false`. On the server the role `bridge` keeps
    `SLICER_ENABLED=true` (`bridge_slicer_enabled`) and `SLICER_WORK_DIR` (`slicer_work_dir`) in the environment
    file; the other variables keep their defaults, which are the paths of the role `orcaslicer`.
  - **The states** of a slicing (a row of `slicings`, each change told to the live feed): `fetching` (the model is
    fetched from the app) → `slicing` (the unit runs) → `importing` (the result becomes a job, the figures and the
    preview are taken) → `done` (`job_id`). From `fetching` and `slicing` also `cancelled` (a person); from any of
    the three `failed`, with a code. What the bridge can tell beforehand is refused before a row exists, as an
    answer to the person: another slicing under way (409), a nozzle the bridge does not know (409, with the code
    `slicing.nozzle_unknown`), no printer preset on the server for the nozzle (503), a profile that is not there
    (400, `profile_id`) or is for another nozzle than the one in the printer (409, `slicing.profile_wrong_nozzle`),
    no plate type set (409: the model is sliced for the plate on the bed), a slot the bridge does not know, an empty
    one, or one of unknown material (409). The two codes are `details[0].path` of the 409, as the plug's and the
    slots' refusals carry theirs; a client acts on them (`SLICING_REFUSAL_CODES`).
  - **The model** stays the app's. The bridge asks the app with its `APP_API_TOKEN` for the request's model files
    (`GET /api/bridge/requests/{request_id}/files`) and fetches the chosen one
    (`GET …/files/{file_id}`, streamed to `in/model.stl`, further ones to `in/model-2.stl` and so on, retried like any GET; `AppModels` in
    `src/adapters/app/client.ts`, the fake app holds four files per request). STL only, by the file's name and by
    its content (a binary STL has the size its triangle count says, an ASCII one starts with `solid`); at most
    64 MiB (the app takes models up to 50 MB), by the size the app names, by `Content-Length` and while the file
    arrives. The contract for the app is in `../docs/BRIDGE_APP_CHANNEL.md` (section 12).
  - **The work folder** `<SLICER_WORK_DIR>/<id>/` (`<id>` a UUID): the bridge makes it and `in/` with mode 2750
    (setgid, whatever its umask) – the group reads and passes through, **only the bridge writes** into the folder
    and into `in/`. The wrapper makes `out/` and its data folder as root, so OrcaSlicer's account never needs to
    write into `<id>/` itself, and cannot rename `in/` or `out/` and put a link in their place; the unit hands
    `out/` back to the folder's owner when it ends. **What comes back in `out/` is read as something that may be
    planted** (OrcaSlicer read a stranger's model): `in/` and `out/` have to be folders of their own (`lstat`, no
    link), a file is opened with `O_NOFOLLOW` and has to be a plain file, `exit_code`, `result.json` and the end of
    `run.log` are read up to a size, the sliced file is the one plain `.gcode.3mf` there and is read through a
    checked handle, and a link named like a slicing in the work folder is removed as a link, never followed.
    `in/job.json` is what the unit reads, and it refuses a key it does not know:
    `{ "model": "model.stl", "machine", "process", "filament": "filament.json", "rotate": { "x", "y", "z" },
    "orient", "bed_type", "thumbnails": true, "filament_colour" }`. A preset is named by its file, `<name>.json`:
    a plain name is looked up in `in/`, then in the server's presets, then the desktop's; one with folders (three
    at most, as the desktop's `filament/base/…`) only in those two. `rotate` is degrees about the bed's axes, applied X, then
    Y, then Z, after which the model is set down on the bed (`--ensure-on-bed`); with `orient` OrcaSlicer lays the
    model down itself and the bridge sends zeros. `bed_type` is OrcaSlicer's name of the plate on the bed
    (`ORCA_BED_TYPES`: `textured_plate` → `Textured PEI Plate`, …). `filament_colour` is there because OrcaSlicer's
    command line takes the colour of a filament only as an option, never from a preset. The bridge removes the
    folder when the slicing has ended, whatever came of it.
  - **Profiles** (`GET /api/slicing/profiles`): the process presets that fit the printer preset, read from the files
    at every call – the server's (`source: "server"`) and the desktop's, also from sub-folders (`"desktop"`). The
    printer preset is the server's own for a nozzle of the P2S (`machinePreset`: the first in `base/machine/` whose
    `inherits` chain ends at `Bambu Lab P2S <d> nozzle` and whose `default_nozzle_volume_type` is the flow type – a
    preset that sets none is a standard one, one with a type the bridge does not slice for is nobody's), never one
    of the desktop, which carries the owner's print host. **The nozzle is the one in the printer** (below): the
    list is for it alone and names it (`nozzle: { diameter_mm, flow, known }`), and is empty while it is not
    known. A user preset holds only what
    differs from the preset it inherits; the chain is followed as far as it is
    files, and where it ends at a name no file has, that is a system preset, **packed inside OrcaSlicer and not
    readable by the bridge**. So a profile is listed by what the files say: it fits when its `compatible_printers`
    names the printer preset, its system preset or the server's other preset of the same diameter (a process is
    for a diameter, whatever the flow type); without such a list, when the system preset it builds on is for that
    nozzle by its name – OrcaSlicer's for the P2S end in `@BBL P2S` for 0.4 mm and in `@BBL P2S <d> nozzle` for the
    others (`systemPresetDiameter`; at v2.5.4 all sixteen follow it, each listing exactly that nozzle's printer
    preset). The layer height is the preset's own, else the one in that system preset's name;
    `supports` is `enable_support` from the files, `false` when they leave it to the system preset. The id is
    `<source>:<preset name>`; a desktop preset with the name of a server preset is not listed, nor is a file the
    unit would not take by its name (hidden, with a `;`, not ending in `.json`, longer than 200 characters), nor one
    the unit would resolve to another file: a desktop file at a path the server's folder has as well (the unit finds
    the server's first), and a top-level `job.json` or `filament.json` (the unit looks into the slicing's own `in/`
    before anything else). The command line resolves `inherits` itself, so the bridge flattens nothing. The list
    is in the same order on every machine: the server's first, by layer height, then by name, character by
    character (a preset without supports before the one with them).
    **Facets,** so that a client chooses without reading names: `layer_height_mm`, `tree_supports` (`true`,
    `false`, `null` for supports of a type the files do not name) and **`variant`**, OrcaSlicer's word after the
    layer height in snake case – `high_quality`, `standard`, `balanced_quality` for the presets of the P2S
    (`0.20mm High Quality @BBL P2S` → `high_quality`). The system preset a profile inherits says it, whatever the
    profile is called itself (the owner's `0.20mm High Quality @BBL P2S - Thick Walls`), else its own name if that
    is built the same way; another printer's word comes as it is (`fine`), `null` where no name says one. The
    server's presets all say it (a test reads the role's own files). Two older facets stay for clients from before
    `variant` (to-do `slicing-service-followups`): `speed`, the variant where it is `standard` or `high_quality`,
    else `null`; and `quality`, the word after the layer height in the preset's own name where it is one of
    `extra_fine`, `fine`, `optimal`, `standard`, `draft`, `extra_draft` – `standard` or `null` for the server's
    presets, which no longer have the made-up words of before.
  - **The nozzle** (`nozzle.ts`, owner 2026-12-20: the bridge takes it from the printer, nobody chooses it). A model
    is sliced for the nozzle the printer reports – `nozzle_diameter` and `nozzle_flow` of its reading, the flow
    type read from the printer's code of the nozzle (`nozzle_type`, `HS01`; "Printer state" in
    `src/services/printer/model.ts`) – with the server's printer preset for that diameter and flow type, the
    profiles for that diameter and the filament preset for it. **While the printer is off, the nozzle it reported
    last stands in:** `printer_nozzle` (migration 0023, one row) keeps the diameter, the flow type and the code;
    with real hardware every status report is looked at and a change written, with the simulation the reading is
    looked at when a slicing asks. A report that names a diameter and a code the bridge cannot read keeps the
    diameter with no flow type – the one of the nozzle before is never carried over. **Known** means a diameter
    and a flow type: without both nothing is listed and a start is refused (`slicing.nozzle_unknown`; its text
    says which of the two it is – no nozzle reported yet, or one of a kind the bridge cannot read). The nozzle
    is read at every list and at every start, and a slicing keeps what it was sliced for
    (`nozzle: { diameter_mm, flow }`; a row from before shows the 0.4 mm standard nozzle, which every slicing was
    for then). In the moments after a reconnect the reading may still show the nozzle of before the outage; a model
    sliced then is for that nozzle, and its job waits blocked (`nozzle_mismatch`, `nozzle_flow_mismatch`) – **what
    is kept here is never read for a start:** the pre-flight compares the file – its diameter and its kind, which
    OrcaSlicer writes into it and the job keeps – with the printer's report of the moment, at the release and
    again right before the send (`docs/QUEUE.md`, "A job for another nozzle never starts").
  - **The filament:** the slicing names a slot (`target`, as a job's `filament_overrides` do). What is in it comes
    from what the printer reports of the slot first (the pre-flight compares the file with that) and from the spool
    the bridge assigned, while that spool's material is the slot's. The bridge writes a preset of its own for the
    spool, `in/filament.json` (`"from": "User"`, a `version`, `filament_id` – the slot's, else the one of the
    inherited preset –, the spool's nozzle range as `nozzle_temperature_range_low`/`_high`), which inherits, in
    this order (the plug-in's rules, `orca-plugin/`): the preset named on the
    spool's filament type in the app (`slicer_preset`; refused when a file of that name says another material or
    another nozzle),
    else the system preset of the slot's filament ID from OrcaSlicer's own list (`GFG03` → `Bambu PETG Matte`),
    else the generic preset of the material. **The temperatures a print runs at stay the preset's**: a spool knows
    a range, not a setting, and the desktop does the same.
    **Each of them for the nozzle in the printer** (owner, 2026-12-20, his choice "A": with the nozzle in the
    name, then without, then generic – "falling back to generic is always fine"). OrcaSlicer names its filament
    presets for the P2S `<name> @BBL P2S <d> nozzle` or `<name> @BBL P2S`, and which of the two is for a nozzle
    differs from filament to filament (v2.5.4, 174 presets): `Bambu PLA Basic @BBL P2S` is for 0.4 mm alone,
    `Generic PLA @BBL P2S` for 0.4, 0.6 and 0.8 mm, fourteen filaments – all Bambu PETG, ASA and PC among them –
    carry the nozzle also for 0.4 mm (`Bambu PETG Matte @BBL P2S 0.4 nozzle`; on the server a spool of `GFG03` had
    fallen back to the generic preset, because the name without the nozzle does not exist), `Bambu ASA-CF @BBL P2S
    0.6 nozzle` is the one for 0.8 mm as well, and 38 filaments have no preset for 0.2 mm at all. **Trying a name
    and reading OrcaSlicer's answer does not settle it** (2.5.4, tried on the command line): it slices with a
    filament preset that does not list the printer – `Generic PLA @BBL P2S` on a 0.2 mm nozzle at 12 instead of
    1.6 mm³/s – and a `Generic …` name it does not have does not end the run with -5 but takes its library's
    `Generic … @System` without a word (`PresetCollection::find_preset2`). So the bridge reads which preset is
    for which nozzle from OrcaSlicer's own bundle of system presets, `resources/profiles/BBL.opc`
    (`bundle.ts`, `SLICER_SYSTEM_PRESETS`): nothing in it is compressed, every text stands with its length before
    it; the head holds the table of all setting names, and a preset is its name, the path of its file and its
    settings, each as the index of its name in that table and its value. The bridge finds `compatible_printers`
    in the table and reads, per filament preset for the P2S, the nozzles of the `Bambu Lab P2S <d> nozzle` texts
    of its own list – never those of `compatible_printers_condition` or `upward_compatible_machine` –, checked
    against OrcaSlicer's source at v2.5.4 (all 174 presets with exactly their printers) and against the Linux
    build's file of the server (the same 174), at every start of a slicing (2.4 MB, about 20 ms). What it reads
    must hold or counts as no bundle: `Generic PLA @BBL P2S` lists the 0.4 mm printer, and every preset named for
    a nozzle lists that nozzle. **With it** (`planFilamentPresets`) each rule gives the
    preset of that filament that lists the nozzle, whatever its name says – `slicer_preset` may be typed without
    a printer, with ` @BBL P2S` or with any nozzle – or none, and then the next rule goes; where the P2S has no
    generic preset of the material for the nozzle, the last resort is the library's `Generic <material> @System`,
    which is for every printer and is what OrcaSlicer offers on the desktop then. No run is spent on a name
    OrcaSlicer does not have. **Without it** (the file missing, or in another form: the reader then gives nothing,
    never something wrong; a warning in the log at every slicing) only what the names vouch for: per rule the
    name with the nozzle, and the one without for the 0.4 mm nozzle alone (for another one it may be the 0.4 mm
    preset only, and OrcaSlicer would slice with it all the same), then the library's `Generic <material>
    @System`, and OrcaSlicer's answer – a name it does not have ends the run with -5 in under a second, and the
    next one is tried; at most two names per rule. Either way a `slicer_preset` typed for the library
    (` @System`) is taken as typed, one typed for another printer (` @BBL X1C`) or as a base preset stands for
    its filament; a preset of the files is taken by its name unless its files say another nozzle – by the printers
    its `compatible_printers` lists (OrcaSlicer's system printer presets and the printer presets of the files,
    by their nozzle), else by the system preset it builds on –, and one whose nozzle nothing tells is taken and
    said (**`filament_preset_unverified`**, `detail`: the preset); the runs go down the plan while
    OrcaSlicer cannot load a preset (`preset_invalid`), a cancel is looked for before each run, a run that failed
    for another reason ends the slicing with that reason, and when no preset of the plan loads the slicing fails
    with `preset_invalid` and what the first run said. **`filament_preset_fallback`** is told when a generic
    preset stands in for the one the slot asked for (`detail`: `<asked for> → <used>`), and when the spool's
    preset of the files was left out for another nozzle – not when the preset of the filament ID stands in for a
    system preset named on the spool, and not for a slot that asked for nothing else. The slicing names
    the preset it was sliced with and the rule that gave it (`filament.preset`, `preset_source`). On a new
    OrcaSlicer version: a slicing's log line names `filament_presets_known` (174 with 2.5.4); 0 with the server's
    slicer means the bundle's form changed.
  - **How a run ends** (`outcome.ts`): `systemctl` only says whether the unit succeeded, so the unit leaves its exit
    code in `out/exit_code` – 124 its time limit (`timeout`), 125 a job it refuses (`job_refused`, its reason from
    the `[slice]` lines of `out/run.log` as `detail`), 126 busy (`slicer_busy`), 143 stopped by someone else
    (`interrupted`), 1 the wrapper's own failure (`slicer_unavailable`, with its line), otherwise OrcaSlicer's own
    return code as a byte (-5 leaves as 251). OrcaSlicer's `result.json` (`return_code`, `error_string`, warnings)
    is believed before the byte. Its codes map to `model_invalid` (-6), `preset_invalid` (-5, -7, -15 to -17),
    `settings_refused` (-2, -4, -8, -18, -51, -62 to -65), `profile_missing` (-3), `does_not_fit` (-21, -50, -52,
    -60; with several copies `copies_do_not_fit`), `filament_plate_mismatch` (-61), `too_complex` (-14, -58, -59), `slicer_unavailable` (-1, a command that
    fails and leaves no exit code, a small positive code), anything else `slicing_failed`. A run the kernel ended
    leaves no word of OrcaSlicer: the bridge reads systemd-run's summary from `run.log`
    (`[systemd-run] Finished with result: …`, `readRunNotes`) – `oom-kill`, the unit's memory limit, is
    `too_complex`, `signal`, a crash, `slicing_failed` (systemd-run answers 1 and 255 for them; both were tried
    on the server on 2026-12-20: a SIGSEGV to OrcaSlicer's unit arrives as `slicing_failed`, and with a limit of
    48M the run ends after 0.3 s as `too_complex` – since the unit has `MemorySwapMax=0`; before, the limit only
    pushed OrcaSlicer into swap); for a command without
    that summary a byte of 128 plus a
    signal's number says the same. **A waiting `systemctl` that a signal ended** before the unit left a code is
    no failure of the server: systemd stops the bridge's unit with a signal to every process in it, so at a restart
    of the bridge (a deploy) the waiting command dies with it, often before the bridge's own shutdown reaches the
    slicing. The runner then stops the unit and the run is `interrupted` – never `slicer_unavailable`, and never a
    unit that slices on for its 900 s (the unit keeps its own end only if it had just ended by itself). The bridge's
    unit keeps systemd's default `KillMode`: the code handles either order, and another mode would change how the
    bridge's other children end. The bridge's own limit
    and a missing or unreadable result are `timeout` and `result_invalid`. An error carries its code, a text in
    the reader's language, OrcaSlicer's own text as `detail` and the code as `exit_code`. Stopping (a cancel, the
    limit, the bridge's stop, a leftover of a restart) always runs the stop command as well: ending the `systemctl`
    that waits does not end the unit.
  - **Result → job:** the one `.gcode.3mf` in `out/` is stored like an upload (`JobFileStore.saveNodeUpload`, named
    after the model: `bracket.stl` → `bracket.gcode.3mf`), parsed and queued by `queueSavedThreeMf` with the
    request's id – on hold, pre-flight pending, its thumbnail extracted (the unit slices with pictures). Then
    the release pre-flight runs. The spools the filaments were chosen by, also through a slot, go into the queue with the
    job (`filament_spools`), and the pre-flight looks up where they are; a slot without a known spool becomes the job's
    hand-set one (`queue.edit`, `filament_overrides`). If the pre-flight fails the job stays, pending. From there it is a job like any other: the app's request
    hears of it through the job events, a person releases it and confirms the plate. A cancel is refused once
    `importing` began: delete the job instead.
  - **Slicing a model again** (`replaces_job_id` of the start, to-do `slicing-service-followups`): the job of the
    earlier result goes **in the transaction that adds the new one** (`queue.addReplacing`), and only while it
    still waits on hold (`QUEUED`, not released) for the same request; the new job takes its place in the queue,
    and the old job's files go with it unless another job still uses them. Decided there and nowhere earlier,
    because a look and a `DELETE` by the client are two steps a release at the panel fits between – `canDelete`
    refuses only an active job, so a job a person had just released would be deleted. A job that was released or
    started meanwhile, has ended, or belongs to another request (or none) **stays**; the new job joins the queue
    beside it and the slicing carries the warning `replaced_job_kept` with `detail` `released`, `started`, `ended`
    or `other_request`. A job that is gone by then is nothing to replace, and no warning. A start that is refused
    and a slicing that fails, is cancelled or is cut off never reach that transaction: the earlier result is never
    lost for nothing. **Only the job an earlier slicing of the same request and model file became can be named**
    (`becameJob`: by the slicings the bridge still keeps, or by what an open job itself was sliced from, so also one
    that was queued again after its print): any other id – a `.gcode.3mf` somebody uploaded
    for the request, the result of another model, a job that is not there – is ignored at the start and stored as
    none (`replaces_job_id: null` in the answer), so a wrong id never deletes somebody's upload and never comes to
    name a later job. Files of the replaced job that cannot be removed (in use) are logged and left; the slicing
    is `done` all the same. `machine.ts` is unchanged: the rule only narrows what `canDelete` allows.
  - **What OrcaSlicer says** (`outcome.ts`, `service.ts`): a warning is told once – OrcaSlicer reports the same
    one as the plate's `warning_message` and as an entry of `warnings` with a class and the plate's number; the
    entry's text is the warning. Two warnings are the same when one says every sentence of the other (whole
    sentences, compared without regard to spacing and case: a short warning is never swallowed because a longer
    one holds its words), and the fuller one stays. The work has an end: each warning is brought into the form it
    is compared in once, at most 20 are kept and nothing is read once they are, of each list the first 1000
    entries are looked at and of a text its first 4000 characters – a megabyte of distinct warnings takes 5 ms
    (comparing each with all before it took 26 s, with the bridge's event loop held). OrcaSlicer knows the model as
    `model.stl`, the bridge's copy; in its warnings and its error text the name of the uploaded file stands
    instead.
  - **Figures** (`result`): print time and grams as the job has them (the file's `slice_info.config`), and from
    OrcaSlicer's statistics in the archive (`Metadata/plate_N.statistics.json`, version 1) the supports' grams, the
    layers and, where the job says none, the rest.
  - **Preview** (`GET /api/slicings/{id}/preview`, `preview.ts` behind `PreviewBuilder`): a file in the format
    "bruno layer preview" (**BLP v1**, the owner's choice of 2026-12-20 for a layer slider in the check step; the
    format is written out in `src/shared/slicing.ts` and in the route's OpenAPI description): the magic `BLPV`, a
    major and a minor version byte, the length of a JSON header, the header (`SlicingPreviewHeader`: source,
    filament colours, the quanta, the feature names by id, the box, per layer its top, thickness, block length,
    paths and points), then per layer its paths – feature id plus 32 × filament index, line width, points as
    zigzag varint steps on a grid of 0.02 mm. The converter reads the plate's G-code from the archive as a stream
    (never held in memory) by OrcaSlicer's own comments (`; CHANGE_LAYER`, `; Z_HEIGHT:`, `; LAYER_HEIGHT:`,
    `; FEATURE:`, `; LINE_WIDTH:`, `; WIPE_START`/`END`, `; EXECUTABLE_BLOCK_END`; the marks of other slicers as
    fallbacks) and its moves (G0 to G3, arcs as straight pieces within 0.05 mm): a move prints when X or Y change
    and E is above 0 outside a wipe, anything else ends the path; `Custom` (the start sequence, the purge line) and
    what comes after the end of the print are never drawn; a feature it does not know is `other` and is logged.
    Paths are simplified to 0.03 mm (Ramer–Douglas–Peucker) as they end. Above **2 million segments** the preview is
    reduced step by step and marked `reduced`: simplified to 0.06 and 0.12 mm, sparse infill kept in every second
    and fourth layer and then in none, at last only walls and supports; over twice the budget even then there is no
    preview (`no_preview`, the job is unaffected). Measured on files of OrcaSlicer 2.5.4's command line: a ball of
    808,000 triangles with supports, 24 MB of G-code, becomes 1.5 MB (1.0 MB gzipped, 505,000 segments) in 0.36 s
    on the development machine. Stored gzipped as `DATA_DIR/previews/<id>.blp.gz` and sent with
    `Content-Encoding: gzip` to a client that accepts it; it never changes (`Cache-Control: immutable`).
    **The converter runs inside the bridge, on G-code that came out of a stranger's model, so nothing it reads
    grows without a bound and nothing it does holds the event loop:** a line over 4096 characters is skipped
    (also one that never ends), a path is read and simplified in pieces of 1024 points (simplifying takes time
    with the square of the points where none can go, so a path of 100,000 would hold the bridge for seconds) and
    **the pieces are joined again when the file is written** – a long wall or a line of gyroid infill is one path
    in the file, and a cut costs at most the point it was made at; the paths are kept **packed**
    (`PreviewPathStore`: 8 bytes a path and 8 a point in typed arrays, where an object per path cost about 250
    bytes and a print of a million short lines took 330 MB of heap, more than the bridge has, long before the
    budget of segments was reached – packed it is 24 MB; and in the budget a path counts for at least two
    segments, so that a print of nothing but single lines reaches it at a million paths, not two), an arc becomes
    at most 2048 pieces and one around a centre out of this world a straight
    line, a move beyond 100 m is none, a file of more than 100,000 layers gets no preview. The budget is weighed
    after every line; reducing and writing the file give the event loop its turn every 15 ms (measured: the longest
    block 15 ms, 6 ms while reducing), and gzip runs off the loop. The build takes an abort signal: **a bridge that
    is stopping does not wait for a preview** – the slicing ends `done` with its job and `no_preview`, instead of
    staying `importing` and failing as `interrupted` at the next start while its job sits in the queue.
  - **Several copies** (`copies` of a start, 1 to 100, `max_copies` of the profile list and the catalog; to-do
    `slicing-copies`, 2026-12-28): OrcaSlicer copies the STL, or the whole plate of a project, and arranges the copies
    itself. When there is no room for all, 2.5.4 still ends well with **only as many as fit** and says nothing, so the
    bridge counts the objects of the result, which have to be the copies times the plate's objects. Fewer fail the
    slicing as `copies_do_not_fit`, never a job with fewer pieces than asked for; the detail is `16 of 40` (whole sets
    that fit, of those asked for), or `null` where nobody knows. The author's arrangement does not stand with several
    copies, so there is no `objects_arranged` warning and no second run in another arrangement. The job is one print:
    its figures are those of all copies. **An object with several places on the plate** 2.5.4 copies once for each of
    them: three objects, two of them the same, became eight for two copies. So the clean copy for several copies
    (`apart` in `project/copy.ts`) writes every place as an object of its own, and more objects than asked for are no
    job either (`result_invalid`). Tried on the server: 6 of 6 and 15 of 15, 60 copies end with 24 of 180 objects.
  - **Several STLs on one plate** (`others` of a start, `[{ file_id, copies }]`; `max_models` of the profile list and the
    catalog; to-do `slicing-several-models`, 2026-12-28): further STLs of the same request, each with its own count, in
    the filament and the profile of the first. It stays **one slicing of the file of `file_id`**: the job, "slice again"
    and `sliced_by_admin` go by that file alone, and its name is `<name> and 2 more.gcode.3mf`. Each file once, at most 16
    with the first, at most 100 pieces and `SLICING_MAX_MODEL_BYTES` together; a project beside an STL, or as one of
    several, is `project_unsupported`. OrcaSlicer turns every model of a run alike (`--rotate`, `--orient`), so **a turn
    of the first is written into its STL** (`turnStl` in `stl.ts`, in pieces, an ASCII one becomes binary) and the job
    has none; `orient` lays all of them down. 2.5.4 names the pieces after the files (`model-2.stl`, `model-2.stl_1`), so
    the bridge counts them per model: fewer than asked for are `copies_do_not_fit` with `16 of 50 pieces`, the right
    number of the wrong ones is `result_invalid`. Tried on the server: 2 + 2, 1 + 5 + 3 and, laid down by OrcaSlicer,
    2 + 1 all lie on one plate; of 20 + 30 it laid 16 of the larger one and none of the other; a turn by the bridge gives
    the layers and the weight of OrcaSlicer's own.
  - **API** (all `allow('admin')`: the app's browser reaches the bridge over the VPN, as for the extended control;
    the panel and the slicer's key get none of it): `GET /api/slicing/profiles` (the profiles for the nozzle in
    the printer, `nozzle`, `machine`); `POST /api/slicings`
    (`request_id`, `file_id`, `profile_id`, `target`, `rotate`, `orient`, `copies`, `others`, `replaces_job_id`; 202 with the slicing,
    the rest in the background); `GET /api/slicings` (`?request_id=`, the newest first, `active_id`); `GET /api/slicings/{id}`;
    `POST /api/slicings/{id}/cancel`; `GET /api/slicings/{id}/preview`. **Live:** a `slicing` message for the admin
    at every change, with the texts in the client's language, and right after the plug's status when a connection
    opens while a slicing runs – its state, the model's name and size, the bytes fetched (at most once a second;
    the last count stays on the slicing after the download);
    the seconds of a state count from `status_since`. OrcaSlicer reports no progress the bridge could pass on.
  - **Data:** `slicings` (migration 0022): the app's `request_id` and `file_id`, the model's name, the state with
    its time, what was asked for and what the bridge made of it (`params_json`: profile, the nozzle it is sliced
    for, slot, spool, the filament preset and how it was chosen, turn, plate type), the error or the warnings, the
    figures, `job_id` (no foreign
    key: the job may be deleted, and the API then shows `job_id: null`) and the preview's path; a partial unique
    index holds it to one slicing under way. The bridge keeps the **20 latest ended** slicings; older rows go with
    their previews, the jobs stay.
  - **3MF projects** (to-do `slicing-3mf-projects`; the design is `docs/SLICING_3MF.md` of the main repository;
    `src/services/slicing/project/`): an unsliced project of Bambu Studio or OrcaSlicer, one plate per slicing. **The
    stranger's file never reaches OrcaSlicer.** The bridge fetches it as `project.3mf` beside `in/`, reads it twice as
    a stream (`archive.ts` on `yauzl`, `xml.ts`, `read.ts`) and writes a clean copy `in/model.3mf` (`copy.ts`): the
    meshes of the plate, the kinds of their parts (normal, cut-out, modifier, support blocker and enforcer), their
    places and their filaments, every element and number written anew – no name, setting, script or picture. The
    original is deleted before the slicer starts. A modifier's own settings are not taken over.
    - **A process of its own** (`process.ts`, its entry `main.ts`, run by `src/lib/limited-process.ts`) does the reading and writing, so that no file can
      hold up or end the bridge: one at a time, a heap of 192 MB, three minutes, none of the bridge's environment, a
      lower priority (nice 10), and the first the kernel ends when the unit's memory runs out (`oom_score_adj`, and
      `OOMPolicy=continue` in the unit). Too much time or memory is `project_too_large`, a stop signal from outside
      (systemd tells every process of the unit at once) `interrupted`, any other crash `project_invalid` with its cause
      in the log; a cancel or the bridge's stop kills it at once, and it ends by itself
      when the bridge is gone. No worker thread: Node ends the whole process for some ways of running out of memory in
      one (4 of 10 tried).
    - **Limits** (`PROJECT_LIMITS`, checked on the archive's directory before anything is unpacked): 2000 entries, names
      of 255 characters, 400 MB unpacked, 4 MB per config; no encrypted entry, no path outside, no name twice, no
      DOCTYPE or CDATA; an XML element of 256 KiB with 64 attributes, a painted value of 64 Ki digits; over the whole
      project 5000 parts, 20,000 objects and components, 8 levels of them, and 50,000 parts times their places on the
      plates; at most twice the unpacked limit read for the copy, 256 MiB written, painted colours, supports and seams counted. Only what a plate uses is looked up.
      `test/slicing/project/hostile.test.ts` has a file for each, and `test/slicing/entry.test.ts` asks the running
      bridge while it reads the worst.
    - **What is said against the settings:** a part entry of `model_settings.config` that matches no part of the model
      is `project_invalid` (a cut-out would be printed filled); the file is found in any case, and two of it are
      refused. An object without a triangle is left out; a plate with nothing left is refused.
    - **Objects one on the other:** in a plain 3MF (no `model_settings.config`), when one item floats above the lowest
      or a tilted one's height cannot be told, all items become one object with several parts, as the desktop slicers
      offer; items that all stand at one height stay objects of their own. In a project with settings each object stays
      its own. OrcaSlicer 2.5.4 prints none in the air (it sets it down, or ends with -100), so an object above or
      below the bed is set onto it and the slicing says so (`objects_set_down`).
    - **Turning:** the copy of a single object holds the whole turn, its author's and then the person's (about x, y, z),
      in its vertices; `job.json` has no angles. OrcaSlicer 2.5.4 applies `--rotate-x/-y/--rotate` before the item's
      own transform and adds them to the angles a part already has, and `--orient` lays such an object down askew. Only
      a mirroring stays as the part's transform, so that triangles, painting and painted supports keep their sides.
    - **PrusaSlicer** keeps its volumes as ranges of one mesh and says in its own settings what they are. A project
      without a special one is read as a plain 3MF; with a cut-out, a modifier, a support part, painting or several
      extruders it is refused (`project_unsupported`): it would be printed wrong without a word.
    - **Painting** (`paint.ts`): `paint_color` is a tree of hex digits read from its end – the lower two bits of a
      digit are the divided sides (0: a whole piece), the upper two then its colour, 3 meaning "3 plus the next
      digit". It is written anew with the slicing's filament numbers. A value the bridge cannot read makes the plate
      use every colour of the project, and it can be printed in one filament only. Painting counts on normal parts.
      Painted supports and seams go along unchanged.
    - **Several filaments:** a filament per colour of the plate (`filaments` of the start); the same slot, spool or
      material and colour for two colours is one filament. All of one material, at most as many as the AMS has slots,
      never the external holder beside another. Each has its own preset (`in/filament-1.json`, …), and all go on to
      their next candidate together when OrcaSlicer cannot load one, as it does not say which. The job keeps each
      chosen spool, also one chosen by its slot, and the release pre-flight finds its slot; the rest is mapped by
      material and colour.
    - **What OrcaSlicer 2.5.4 does without a word, found in trials on 2026-12-22, and what the bridge does about it:**
      a colour without a filament is printed in the first one, so after every run each colour that must be visible has
      to be among the result's filaments and nothing else may be (`colours_lost`; a colour only a modifier or a part
      painted all over has may be missing). A speck of paint
      or a hidden part gives this too: the detail names the project's colours, and the text the way out, the same
      filament as the colour beside it. An object beside the bed is left out, so the result must have as many
      objects as the plate (`does_not_fit`). An object with a single part takes the colour of the object, not of the
      part: the copy says it on both. A project that names no printer is taken as made for a bed of 200 mm and moved to
      the middle of the P2S's: the copy is centred at 100 mm. A mesh far from its origin is lost from the lists: meshes
      and objects are written around their middles.
    - **Arrangement:** the author's stays when it fits the bed (with several filaments: 200 mm, so that OrcaSlicer can
      still arrange), a single object goes to the middle. When the prime tower collides with the author's arrangement
      (-101) the bridge slices once more and OrcaSlicer arranges; when it finds no room for a single wide object beside
      the tower (-21), once more with the object in the middle and the tower in a corner. Several objects that OrcaSlicer
      arranged are said as a warning (`objects_arranged`).
    - **Figures** per filament from `plate_1.statistics.json`: `grams`, and `purged_grams` of them (purging and prime
      tower), and `filament_changes`. The preview shows the filament of every path.
    - **Purging:** a job with several filaments is sliced with `--flush-multiplier 1` (`FLUSH_MULTIPLIER` in the wrapper
      `slice`), because OrcaSlicer's command line takes only 0.3 of the volumes it works out of the colours. Grams and
      time are those of that run.
    - **Example projects** (`src/shared/example-projects.ts`): made up, the same file in the app's repository; a test
      in each compares the SHA-256 over all of them. `node scripts/write-example-projects.mjs <folder>` writes them.
      The mock slicer slices them with plates, colours, changes and purged grams.
    - **Trial on the server** (`node --no-warnings scripts/slicer-trial/run.mjs <ssh target>`, by hand, not while the
      printer prints): the checkout's clean copy and wrapper in a folder of their own beside the installed ones, removed
      afterwards. On the N150 (2026-12-22) a made-up column of 1,502,394 triangles (19 MB, two colours, a cut-out) took
      9 s and 114 MB for the clean copy, 21 s and 1.3 GB for OrcaSlicer; a small part in two colours 1.3 s and 0.3 GB.
      It also slices an STL of 40 × 30 mm four and a hundred times and a project three times (2026-12-28): 4 of 4, 42 of
      100 – with exit code 0 – and 3 of 3, in at most 2.7 s.
      With `--read <folder>` it also reads the projects there in a unit with the limits and the hardening of the
      bridge's own (this checkout's template), and once in one too small. 14 files made to hold the bridge up
      (2026-12-22): the reading process took at most 146 MB, the unit 171 MB of its 768, and the process in the bridge's
      place stood still for at most 10 ms; the largest allowed file (390 MB unpacked) took 27 s. In a unit of 68 MB the
      kernel ended the reading process only.
  - **Slicing for users** (to-do `slicing-for-users`; `docs/SLICING_CHANNEL.md` of the main repository, the contract;
    `src/services/slicing/app.ts`, shapes in `src/shared/slicing-channel.ts`; migration `0025_slicing_origin.sql`):
    a person with the app's permission `slicing.own` slices their own request through the app, which asks over the
    control channel (area `slicing`, on with `SLICING_FOR_USERS`, default `true`, when the app access and the slicer
    are set up). `slicing.start` puts it into a **line in memory** (at most 8, `queue_full` beyond; a restart loses
    it, and the app starts again what never began after `slicing.sync`); whenever no slicing runs the first of the
    line begins through `SlicingService.begin` with `origin: "app"` – the admin's slicing, but **with the
    filament of a spool of the app** (`spoolFilament`, read fresh from the copy) or of a material
    (`materialFilament`), **no slot** (`target: null`: the job's release pre-flight runs at once and maps a slot by
    material and colour; a spool not loaded keeps it blocked until it is), **only the server's presets**
    (`server:…`), and **never a second job** of the same request, file and plate: the bridge looks for the open jobs of
    the model itself (`openJobsOf`, by what the jobs were sliced from, whoever sliced them and whatever
    `replaces_job_id` says), at the start and again when it adds the new job (`replaceableByApp`) – a person's on hold
    are replaced, released or printing they refuse the slicing (`already_released`), and **one that came from an
    admin's slicing always refuses it** (`sliced_by_admin`), however far that job is; an admin's slicing may replace
    either, also one an admin started through the app (`by_admin` of `slicing.start`). **A job knows what it was sliced from** (`jobs.sliced_file_id`, `jobs.sliced_by`, migration 0026;
    for a 3MF project also the plate, `jobs.sliced_plate`, migration 0028, so that every rule here counts per plate – a
    job without one is the only one of its file;
    `JobRecord.sliced`), and one queued again keeps it: neither the ended job (`requeued_from` is empty once that is
    deleted) nor the slicing's row need be there any more. An admin's start never waits behind the line, only behind
    the one that runs: it is still refused then (409), but behind a slicing through the app the line holds back for it
    until the admin starts again, at most two minutes after that one ended (`adminFirst`; only then does the text of
    the 409 say so). A slicing taken from the line has no row while the spools are read
    (up to 2.5 s); it is `beginning` until then, and cancel, discard, sync and a repeated start see it. What `begin` refuses goes back on the channel as an ended slicing with its code (`refusalCodeOf`:
    `profile_unknown`, `spool_unknown`, `nozzle_unknown`, …; new failure codes of the API). `slicing.state` tells
    the app every change of its slicings and the places in the line; `slicing.catalog` (after `hello` and when it
    changes: the nozzle and the plate type are looked at every second in memory, the presets every 30 s) the server's presets for the nozzle, the plate type and whether a slicing can
    start. `slicing.cancel` cancels a waiting or running one, `slicing.discard` ends whatever there is: a waiting one
    leaves the line, a running one is stopped, one that imports never becomes a job (`dropImport`: the job it was to
    replace stays) or, when its job is there already, loses it the moment it ends – the app hears `cancelled` either
    way –, and a result's job goes while it still waits on hold for its request (one an admin queued again stays).
    Each is answered with
    `slicing.discarded` once that is so – also for an id the bridge does not know –, and the app repeats a discard
    after every `hello` until then. **Every slicing that ends** – through the app or the admin's – becomes the
    event `slicing_ended` in the outbox (`expires_at` 7 days; texts in English and German; the app pushes it, to-do
    `slicing-done-push`), with the jobs that went from the queue for its own (`replaced_job_ids`, kept in
    `params_json` in the transaction that replaced them, and told also when that slicing was dropped since: the app
    shows no result whose job is gone), after the preview of one through the app was uploaded to the app
    (`PUT /api/bridge/slicings/{app_slicing_id}/preview`, gzipped BLP; one that fails is `result.preview: false`).
    `reported_at` notes it, so that an end a restart cut off before the outbox is written at the next start. Rows
    of app slicings whose end is not reported, and every row whose job has not ended (without its preview), are kept
    beyond the 20: only by them a discard finds that job. The texts of the event are cut to
    what the app takes, and it stays below the app's 64 KiB per call (`SLICING_ENDED_MAX`). The API shows `origin` (`admin`, `app`) and `target: null` on
    every slicing.
  - **Start and stop:** at its start the bridge fails what a restart cut off (`interrupted`) – except a slicing whose job
    was in the queue already (`imported_job_id`, migration 0026, written with the job in one transaction): that one is
    `done`, without its preview –, runs the stop command
    for it and for every folder of a slicing left in the work folder, removes those folders (never one whose name
    is no slicing's id) and previews no row names; a new slicing waits for that. At its stop the slicing under way
    is stopped and ends `interrupted` (the shutdown step `slicing`, before the app access and the database); one
    whose result is already being imported ends `done` without its preview. On the server the role `orcaslicer`
    restarts the bridge when it adds the bridge's account to the slicer's group or creates the work folder (a
    running process keeps its groups, and the unit's `ReadWritePaths` is fixed at its start) – a fresh install, where
    the role `bridge` ran first; a run that changes neither restarts nothing.
  - **Mock** (`src/adapters/slicer/mock.ts`, with `MOCK_HARDWARE=true` and in every test): it reads the work folder
    as the unit does – refusing an unknown key of `job.json`, a model other than `model.stl`, a preset reference the
    unit would not take, a preset it does not find or one without `name`, `version` and `"from": "User"` with 125
    and a reason in `run.log` – and writes a `.gcode.3mf` the bridge's own
    parser accepts: the box around the model, turned as asked, as walls, infill and (with a profile that generates
    them) a support column, with time and grams guessed from it, a picture, statistics and `result.json`. A model
    that is no STL ends as OrcaSlicer's -6, a filament preset that inherits a name it does not know as -5 (it
    knows the presets of the bundle where there is one, else every name built as a P2S preset's, the preset files,
    and – as OrcaSlicer – every `Generic` name), and a binary STL
    whose header says `mock:exit=<code>`, `mock:ended=oom-kill|signal` or `mock:delay=<ms>` ends or waits as told
    (the fake app's `unsliceable.stl`; `scripts/slicing-e2e/run.mjs` uses the delay to run slicing for users between
    a checkout of the app and this bridge on one machine and compares the two after each scenario – by hand, before a
    release that changes the channel). Into an empty base folder it writes the server's own presets – the eight
    printer presets and the 28 profiles, the same files as the role installs (a test compares them) – and its
    result names the nozzle of the printer preset it was run with, diameter and flow type, as OrcaSlicer's does.
  - **Found on the server (2026-12-20):** real models of the app slice and queue as built; a restart of the bridge
    in the middle of a slicing ends it `interrupted` with the unit stopped; a crash of OrcaSlicer is
    `slicing_failed`, and the memory limit ends one as `too_complex`; the work folder's mode 2750 is enough for
    the wrapper; the app's edge keeps the `Content-Length` of a model. **Open:** the owner's presets from the
    desktop; on the server, that the bundle of the Linux build reads as the one of the Windows build did (174
    presets in a slicing's log line); at the printer, the code it reports for the owner's 0.8 mm high-flow nozzle
    (expected `HH01`) and a print with each of the 0.2, 0.6 and 0.8 mm nozzles.
