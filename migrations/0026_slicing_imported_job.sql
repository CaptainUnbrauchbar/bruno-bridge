-- The job a slicing added to the queue, written in the very transaction that adds the job (to-do
-- `slicing-review-fixes`). `job_id` stays NULL until the slicing is `done` (the CHECK of migration 0022); between the
-- two the bridge still builds the preview, and a power cut there left a job in the queue beside a slicing marked
-- `interrupted`. With this column the next start finds the job and ends the slicing as `done`, without a preview.

ALTER TABLE slicings ADD COLUMN imported_job_id INTEGER;
