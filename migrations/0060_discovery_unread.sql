-- Free AI root fix (21 Dec 2026). Additive only.
-- clip_discovery_runs.unread: campaigns a free model could not read on that run. They are kept as
-- "not read yet" and tried again later the same day (worker/lib/clipping.ts retryUnreadDiscovery),
-- never dropped.
ALTER TABLE clip_discovery_runs ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0060_discovery_unread');
