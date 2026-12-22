-- The picture of a job drawn from its G-code (to-do `job-picture-cut-outs`): the slicer's own shows the model without its
-- cut-outs. NULL: not drawn yet, the thumbnail is the one in the file; `drawn`: the thumbnail is the bridge's; `failed`:
-- the file gives none, its own thumbnail stays and is not tried again. Every row from before is NULL: the jobs that have
-- not ended get theirs one after the other after the next start (`src/services/pictures/service.ts`).

ALTER TABLE jobs ADD COLUMN picture TEXT CHECK (picture IS NULL OR picture IN ('drawn', 'failed'));
