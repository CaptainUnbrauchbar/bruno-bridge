-- The inventory code of each spool in the copy (to-do `print-multi-spool-runout`): the short number people read and
-- print, `F004`. The question "was the spool empty?" names the spool by it, as two spools may have the same name.
-- `NULL`: the app does not send one. Every full refresh of the copy replaces it.

ALTER TABLE spool_copy ADD COLUMN code TEXT;
