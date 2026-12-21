-- View counts read back from Buffer, once a day (letter F, 21 Dec 2026). Additive only.
-- One row per posted clip or photo post. Kept apart from `metrics` on purpose: that table's counts are
-- NOT NULL DEFAULT 0, and Buffer answers 0 for a number the network never gave, so a read from Buffer
-- could not say "unknown" there. Here every count may be NULL (= unknown), and a 0 from Buffer is never
-- stored as a number. read_at is when WE last read it successfully; network_at is Buffer's own stamp.
CREATE TABLE IF NOT EXISTS post_views (
  kind TEXT NOT NULL CHECK (kind IN ('clip', 'photo')),
  post_id TEXT NOT NULL,
  buffer_post_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  -- numbers: at least one count is known · no_numbers_yet: Buffer has none for it yet (up to a day
  -- after sending) or only zeros · not_found: Buffer's sent list did not hold it.
  state TEXT NOT NULL CHECK (state IN ('numbers', 'no_numbers_yet', 'not_found')),
  views INTEGER,
  views_basis TEXT CHECK (views_basis IN ('views', 'impressions')),
  likes INTEGER,
  comments INTEGER,
  shares INTEGER,
  saves INTEGER,
  avg_watch_s REAL,
  network_at TEXT,
  read_at TEXT NOT NULL,
  PRIMARY KEY (kind, post_id)
);

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0064_post_views');
