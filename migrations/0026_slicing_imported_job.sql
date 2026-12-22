-- What holds a slicing and its job together (to-do `slicing-review-fixes`).
--
-- `slicings.imported_job_id`  the job a slicing added to the queue, written in the very transaction that adds the
--                             job. `job_id` stays NULL until the slicing is `done` (the CHECK of migration 0022);
--                             between the two the bridge still builds the preview, and a power cut there left a job
--                             in the queue beside a slicing marked `interrupted`. With this column the next start
--                             finds the job and ends the slicing as `done`, without a preview.
-- `jobs.sliced_file_id`       the app's model file a job was sliced from; NULL for an uploaded one;
-- `jobs.sliced_by`            whose slicing it was: `admin` (the slicing view) or `app` (a person, through the app).
--
-- The job itself says what it was sliced from, because nothing else stays with it: a job queued again after its
-- print is a new row, the ended one goes with the old files (`requeued_from` is NULL then), and the slicing's row
-- goes with the older slicings. By these two a later slicing of the model finds every open job of it.

ALTER TABLE slicings ADD COLUMN imported_job_id INTEGER;
ALTER TABLE jobs ADD COLUMN sliced_file_id INTEGER;
ALTER TABLE jobs ADD COLUMN sliced_by TEXT CHECK (sliced_by IS NULL OR sliced_by IN ('admin', 'app'));

-- The jobs from before, as far as the slicings kept say it: the job of a slicing, and those queued again from it.
WITH RECURSIVE sliced (job_id, file_id, origin) AS (
  SELECT job_id, file_id, origin FROM slicings WHERE job_id IS NOT NULL
  UNION
  SELECT jobs.id, sliced.file_id, sliced.origin FROM jobs JOIN sliced ON jobs.requeued_from = sliced.job_id
)
UPDATE jobs SET sliced_file_id = sliced.file_id, sliced_by = sliced.origin FROM sliced WHERE sliced.job_id = jobs.id;
