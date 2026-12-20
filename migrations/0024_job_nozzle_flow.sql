-- The kind of nozzle a job's file is sliced for (AP-60, to-do `slicing-nozzle-profiles`): `standard` or `high_flow`,
-- read from the file beside the nozzle diameter of migration 0002. A file sliced for a high-flow nozzle asks a
-- standard one of the same diameter for about twice the plastic it can melt, so the pre-flight blocks a job whose
-- kind is not the printer's – at the release and again right before the start. NULL: the file does not say, or
-- names a kind the bridge does not print with; such a job does not start either. Every row from before this
-- migration is NULL: the bridge reads the files of the jobs that have not ended once more at its start and fills
-- them in (`backfillNozzleFlow`, `src/services/queue/intake.ts`).

ALTER TABLE jobs ADD COLUMN nozzle_flow TEXT CHECK (nozzle_flow IS NULL OR nozzle_flow IN ('standard', 'high_flow'));
