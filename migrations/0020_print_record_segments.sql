-- The segments of a print (to-do `print-multi-spool-runout`, `src/services/history/segments.ts`), on its print record
-- (migration 0008): per slot the print feeds from, which spool of the app was in it over which span of the print's
-- progress. Written with the record when the start command goes out (one open segment per slot, the spool at the
-- start) and again whenever another spool is assigned to such a slot or the printer pauses for a run-out while the
-- record is open, so that a restart of the bridge in the middle of a print keeps them. The usage bookings (AP-34)
-- split a filament's grams by them when the record ends. `NULL`: none kept – a print from the printer's screen, a job
-- that never got its start command, or a record from before this migration (booked for the spool at the start).

ALTER TABLE print_records ADD COLUMN segments_json TEXT CHECK (segments_json IS NULL OR json_valid(segments_json));
