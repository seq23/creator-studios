-- Move my files (21 Dec 2026, own storage for every studio). Additive only: a new table, nothing existing is touched.
-- One row per file on the old (host) storage: what the copy to the studio's own storage has done.
-- size_bytes comes from the host's own listing, never from the browser. A file counts as moved only at
-- state 'verified' (size equal and every part's SHA-256 read back from the new storage equal to the one
-- read from the old). Nothing here deletes anything on the old storage.
CREATE TABLE file_moves (
  key TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'copying', 'verifying', 'verified', 'failed', 'gone')),
  content_type TEXT,
  upload_id TEXT,
  host_etag TEXT,                      -- the old copy's etag when its copy began: a change mid-copy starts the file over
  parts TEXT NOT NULL DEFAULT '[]',   -- JSON [{n, etag, sha}] copied so far
  verify_n INTEGER NOT NULL DEFAULT 0, -- parts read back and matched so far
  lease_until TEXT,                    -- one worker at a time per file
  error TEXT,                          -- plain words, never her content
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX file_moves_state ON file_moves (state);

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0062_file_moves');
