-- Slicing for users (to-do `slicing-for-users`; docs/SLICING_CHANNEL.md of the main repository): a person who is no
-- admin but has the app's permission `slicing.own` slices their own request through the app, which asks the bridge
-- over its control channel. Such a slicing is a row like the admin's, with:
--
-- `origin`          `admin` (the slicing view, every row from before) or `app` (through the app's channel);
-- `app_slicing_id`  the app's own id of it (a UUID), by which the channel and the app's event name it;
-- `requested_by`    the app's id of the person, for the log; never shown;
-- `reported_at`     when its end went into the outbox (`slicing_ended`); NULL while it runs, and for an ended one
--                   whose end a restart cut off before it was written – the bridge writes it at its next start.

ALTER TABLE slicings ADD COLUMN origin TEXT NOT NULL DEFAULT 'admin' CHECK (origin IN ('admin', 'app'));
ALTER TABLE slicings ADD COLUMN app_slicing_id TEXT CHECK (app_slicing_id IS NULL OR length(app_slicing_id) = 36);
ALTER TABLE slicings ADD COLUMN requested_by INTEGER;
ALTER TABLE slicings ADD COLUMN reported_at TEXT;

CREATE UNIQUE INDEX slicings_app_id ON slicings (app_slicing_id) WHERE app_slicing_id IS NOT NULL;
