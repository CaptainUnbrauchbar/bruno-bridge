-- The spools a person chose for a job's filaments (to-do `slicing-spool-slot-at-release`), as a JSON list of
-- `{ filament_id, spool_id, name, code, tray_info_idx, target }`: the spool of the inventory with its name and label code as
-- they were then, its filament ID, and the slot it was in (`target`, NULL for none). Every pre-flight looks the spool up
-- where it is now; `target` only serves to say that it moved. NULL: no spool was chosen – an uploaded file, and every job
-- from before, whose slots stay in `filament_overrides_json`.

ALTER TABLE jobs ADD COLUMN filament_spools_json TEXT;
