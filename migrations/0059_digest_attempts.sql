-- One email a day, root fix (21 Dec 2026). Additive only.
-- email_digests.attempts: a failed digest is tried at most twice on its day (it was retried every hour:
-- 86 failed tries on one studio in five days). digest_items.expired_at: a stale notice is marked and
-- never sent or deleted, so a backlog of old nudges cannot arrive as news.
ALTER TABLE email_digests ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE digest_items ADD COLUMN expired_at TEXT;

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0059_digest_attempts');
