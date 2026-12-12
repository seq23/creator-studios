-- Clipping (owner, 11 Dec 2026; shared/clipping.ts): paid view campaigns, each with its written
-- rights record and disclosure; the clips cut for them (clips.campaign_id); what each discovery read
-- found; and each posted clip's submission to its campaign. Money is an estimate read back from
-- views; nothing here holds or moves a payout. Additive only.
CREATE TABLE IF NOT EXISTS clip_campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- where the campaign lives (its listing page); source_url = the long video to clip
  campaign_url TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'discovered')),
  marketplace TEXT NOT NULL DEFAULT '',
  external_id TEXT,
  rate_per_1k REAL,
  cap_per_clip REAL,
  budget_total REAL,
  budget_left REAL,
  ends_at TEXT,
  competitors INTEGER,
  daily_cap INTEGER,
  niche_fit REAL,
  rules_text TEXT NOT NULL DEFAULT '',
  -- the rights record the gate checks (shared/clipping.ts rightsGate)
  rights_kind TEXT CHECK (rights_kind IN ('campaign_grant', 'own_content')),
  rights_text TEXT NOT NULL DEFAULT '',
  rights_url TEXT NOT NULL DEFAULT '',
  disclosure TEXT NOT NULL DEFAULT '#ad',
  platforms TEXT NOT NULL DEFAULT '["tiktok","instagram","youtube"]',
  score REAL NOT NULL DEFAULT 0,
  expected_per_day REAL NOT NULL DEFAULT 0,
  score_why TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'found' CHECK (status IN ('found', 'clipping', 'paused', 'dead', 'dismissed')),
  is_test INTEGER NOT NULL DEFAULT 0,
  rules_seen_at TEXT,
  last_cut_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS clip_campaigns_ext ON clip_campaigns (marketplace, external_id);
CREATE INDEX IF NOT EXISTS clip_campaigns_rank ON clip_campaigns (status, expected_per_day);

ALTER TABLE clips ADD COLUMN campaign_id TEXT;
CREATE INDEX IF NOT EXISTS clips_campaign ON clips (campaign_id);

CREATE TABLE IF NOT EXISTS clip_discovery_runs (
  id TEXT PRIMARY KEY,
  ran_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  read_count INTEGER NOT NULL DEFAULT 0,
  kept INTEGER NOT NULL DEFAULT 0,
  dropped_no_rights INTEGER NOT NULL DEFAULT 0,
  -- JSON [{source, stop, note}] for each marketplace that could not be read (a named stop)
  stops TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS clip_submissions (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'submitted', 'needs_signin', 'failed')),
  note TEXT,
  submitted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS clip_submissions_post ON clip_submissions (post_id);

