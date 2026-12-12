-- The sent-out email (owner, 11 Dec 2026: "i should get an email with what has been sent out with a link
-- for me to easily review something and easily pull something back and give notes to never do again or
-- change"; worker/lib/sentDigest.ts, worker/routes/sentLinks.ts). Additive only.

-- Why each gate passed, in order (JSON [{gate, why}]), so the email can say it; '[]' on older rows.
ALTER TABLE clip_auto ADD COLUMN gates TEXT NOT NULL DEFAULT '[]';
-- The sent-out email that listed this row; NULL until one did (a failed send leaves it NULL for the retry).
ALTER TABLE clip_auto ADD COLUMN digest_id TEXT;

-- One row per studio-local day an email was due: claimed before sending, so an hourly re-run never sends twice.
CREATE TABLE IF NOT EXISTS sent_digests (
  id TEXT PRIMARY KEY,
  local_date TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed', 'practice')),
  items INTEGER NOT NULL DEFAULT 0,
  stop TEXT,
  error TEXT,
  provider_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Her notes from the email ("never do this again" / "change this"), read by the next round's prompts.
CREATE TABLE IF NOT EXISTS clip_notes (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL,
  campaign_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('never', 'change')),
  note TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS clip_notes_created ON clip_notes (created_at);

-- A Pull back or Note link acts once: its signature is claimed here before it acts (replay safety).
CREATE TABLE IF NOT EXISTS link_uses (
  sig TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  item_id TEXT NOT NULL,
  used_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Every migration from this one on records itself (tests/unit/schema-version.test.ts pins it).
CREATE TABLE IF NOT EXISTS schema_version (
  migration TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT OR IGNORE INTO schema_version (migration) VALUES ('0052_sent_digest');
