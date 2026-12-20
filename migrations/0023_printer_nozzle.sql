-- The nozzle the printer reported last (AP-60, `src/services/slicing/nozzle.ts`): the server slices with OrcaSlicer's
-- presets for the nozzle that is in the printer, and a model is often sliced while the printer is switched off. One
-- row, written when the printer's report names another nozzle than the row. `diameter`: mm (0.2, 0.4, 0.6, 0.8).
-- `flow`: `standard` or `high_flow`, NULL when the printer named a diameter and no kind the bridge knows – nothing is
-- sliced then, the flow type of before is not kept for what may be another nozzle. `type_code`: the printer's own
-- code (`HS01`), for the log. Never read for a start: the pre-flight takes the nozzle from the printer's report alone.

CREATE TABLE printer_nozzle (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  diameter REAL NOT NULL CHECK (diameter > 0),
  flow TEXT CHECK (flow IS NULL OR flow IN ('standard', 'high_flow')),
  type_code TEXT,
  reported_at TEXT NOT NULL
) STRICT;
