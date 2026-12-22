-- The plate of a 3MF project (to-do `slicing-3mf-projects`; docs/SLICING_3MF.md of the main repository), by its number
-- in the project.
--
-- `slicings.plate`     what was asked for, and once the project is read the plate that was chosen;
-- `jobs.sliced_plate`  beside `sliced_file_id` and `sliced_by` (migration 0026): the plate a job was sliced from.
--
-- One open job per request, file and plate: slicing plate 2 never replaces the job of plate 1. NULL for an STL and for
-- every row from before, and then the only plate of its file.

ALTER TABLE slicings ADD COLUMN plate INTEGER CHECK (plate IS NULL OR plate >= 1);
ALTER TABLE jobs ADD COLUMN sliced_plate INTEGER CHECK (sliced_plate IS NULL OR sliced_plate >= 1);
