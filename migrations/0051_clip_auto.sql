-- Clipping "Do it for me" (owner, 11 Dec 2026; worker/lib/clipping.ts autoPostCut): one row per campaign
-- clip the hands-off loop looked at, posted or held with the gate that stopped it, so the sent-out
-- email can link each auto-posted clip and pull it back. Additive only.
CREATE TABLE IF NOT EXISTS clip_auto (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('posted', 'held')),
  -- the named stop (shared/clipping.ts CLIP_STOPS) of the gate that held it; NULL when posted
  stop TEXT,
  reason TEXT,
  -- JSON array of the posts it made
  post_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  pulled_back_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS clip_auto_clip ON clip_auto (clip_id);
