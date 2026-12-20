-- The slicings (AP-60): one row per model the bridge sliced for the app's slicing view, or tried to. The model
-- belongs to the app (`request_id`, `file_id` are its ids there), the result to the queue: `job_id` names the job it
-- became, an ordinary one. What is kept here is the state for the app – how far a slicing is, why it failed, the
-- figures of its result and where its preview lies – for the newest few; older rows go with their previews.
--
-- `params_json`: what was asked for and what the bridge made of it (profile, slot, spool, filament preset, turn,
-- plate type). `error_json`: `{ code, detail, exit_code }` of a failed one. `warnings_json`: `[{ code, detail }]`.
-- `result_json`: time, grams and layers of a finished one. `preview_path`: relative to the data folder.
-- `job_id` has no foreign key on purpose: the job may be deleted, the slicing stays as what happened.

CREATE TABLE slicings (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  request_id INTEGER NOT NULL CHECK (request_id >= 1),
  file_id INTEGER NOT NULL CHECK (file_id >= 1),
  filename TEXT,
  status TEXT NOT NULL CHECK (status IN ('fetching', 'slicing', 'importing', 'done', 'failed', 'cancelled')),
  status_since TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  params_json TEXT NOT NULL,
  fetched_bytes INTEGER,
  total_bytes INTEGER,
  error_json TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  job_id INTEGER,
  preview_path TEXT,
  CHECK ((status IN ('done', 'failed', 'cancelled')) = (ended_at IS NOT NULL)),
  CHECK ((status = 'failed') = (error_json IS NOT NULL)),
  CHECK (status = 'done' OR job_id IS NULL)
) STRICT;

-- One slicing at a time: the server has one slicer, and the bridge's own work keeps priority.
CREATE UNIQUE INDEX slicings_one_active ON slicings ((1))
WHERE status IN ('fetching', 'slicing', 'importing');

CREATE INDEX slicings_latest ON slicings (created_at DESC, id);
