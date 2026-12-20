-- The AMS slots seen empty that the AMS has not read since (`unverified`, `src/services/slots/service.ts`): their tag
-- fields may still be those of the spool before – the AMS reads no tag during a print, nor while filament is loaded
-- from another slot, and shows the slot with its old values again a second after a spool is pushed in. Kept here
-- instead of in memory alone (to-do `print-multi-spool-runout`), so that a restart of the bridge does not take the
-- stale tag of such a slot for a read: it would end an assignment made since without a write and assign the spool
-- before by its old spool ID, which then took the usage of the print. A row is added when the slot is seen empty
-- and removed when a report shows the AMS reading it, after a confirmed re-read, or when the slot shows a tag other
-- than the one it showed before it was seen empty (the AMS read it while no report said so: at the printer's boot,
-- after the smart plug had switched it off). `since`: when it was seen empty. `tray_uuid`, `tag_uid`: the tag the
-- slot showed before, `NULL` for none; `tag_known` 0 when the bridge had not seen it (then only a read clears the
-- row). Never a row for the external holder, which has no reader.

CREATE TABLE slot_unverified (
  ams_id INTEGER NOT NULL CHECK (ams_id BETWEEN 0 AND 254),
  tray_id INTEGER NOT NULL CHECK (tray_id BETWEEN 0 AND 254),
  since TEXT NOT NULL,
  tray_uuid TEXT,
  tag_uid TEXT,
  tag_known INTEGER NOT NULL DEFAULT 0 CHECK (tag_known IN (0, 1)),
  PRIMARY KEY (ams_id, tray_id)
) STRICT;
