-- One digest email (Creator Studio rebuild, phase 1; per-studio switch "emailDigest", shared/upgrades.ts).
-- With the switch on, a notice is queued here instead of sent on its own (worker/lib/digestQueue.ts);
-- the hourly lane sends one digest a day at her hour, and one "Posting stopped" email per hour at
-- most for the urgent kinds (worker/lib/digest.ts). No existing row changes meaning.

CREATE TABLE IF NOT EXISTS digest_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  ref_id TEXT,
  -- The digest email that carried it; NULL until one did (a failed send leaves it NULL for the retry).
  digest_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS digest_items_waiting ON digest_items (digest_id, urgent, created_at);

-- One row per digest due (slot = "day:<local date>" or "stop:<UTC hour>"): claimed before sending, so a re-run never sends twice.
CREATE TABLE IF NOT EXISTS email_digests (
  id TEXT PRIMARY KEY,
  slot TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  items INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- emails_sent.kind gains 'digest' (the day's one email) and 'posting_stopped' (the grouped urgent one).
-- Rebuilt with every row kept, as 0005, 0020 and 0027 did (nothing references emails_sent).
CREATE TABLE emails_sent_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('time_to_dump', 'clips_ready', 'posting_problem', 'connection_needs_you', 'weekly_recap', 'login_code', 'brief_ready', 'heads_up', 'niche_note', 'digest', 'posting_stopped')),
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  ref_id TEXT,
  provider_id TEXT,
  sent_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO emails_sent_new (id, kind, to_email, subject, ref_id, provider_id, sent_at)
  SELECT id, kind, to_email, subject, ref_id, provider_id, sent_at FROM emails_sent;
DROP TABLE emails_sent;
ALTER TABLE emails_sent_new RENAME TO emails_sent;
CREATE INDEX emails_kind ON emails_sent (kind, sent_at);

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0053_email_digest');
