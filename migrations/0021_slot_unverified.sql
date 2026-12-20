-- The AMS slots seen empty that the AMS has not read since (`unverified`, `src/services/slots/service.ts`): their tag
-- fields may still be those of the spool before – the AMS reads no tag during a print, nor while filament is loaded
-- from another slot, and shows the slot with its old values again a second after a spool is pushed in. Kept here
-- instead of in memory alone (to-do `print-multi-spool-runout`), so that a restart of the bridge does not take the
-- stale tag of such a slot for a read: it would end an assignment made since without a write and assign the spool
-- before by its old spool ID, which then took the usage of the print. A row is added when the slot is seen empty
-- and removed when a report shows the AMS reading it, or after a confirmed re-read. `since`: when it was seen empty.
-- Never a row for the external holder, which has no reader.

CREATE TABLE slot_unverified (
  ams_id INTEGER NOT NULL CHECK (ams_id BETWEEN 0 AND 254),
  tray_id INTEGER NOT NULL CHECK (tray_id BETWEEN 0 AND 254),
  since TEXT NOT NULL,
  PRIMARY KEY (ams_id, tray_id)
) STRICT;
