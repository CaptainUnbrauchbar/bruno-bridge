-- The plate of a 3MF project a slicing is of (to-do `slicing-3mf-projects`; docs/SLICING_3MF.md of the main
-- repository), by its number in the project: what was asked for, and once the project is read the plate that was
-- chosen. NULL for an STL and for every slicing from before. One job per request, file and plate: the bridge finds
-- the earlier job of the same plate by it, so that slicing plate 2 never replaces the job of plate 1.

ALTER TABLE slicings ADD COLUMN plate INTEGER CHECK (plate IS NULL OR plate >= 1);
