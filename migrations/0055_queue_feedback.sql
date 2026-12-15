-- The Calendar as a queue and feedback while creating (Creator Studio rebuild, phase 3; per-studio
-- switches "calendarQueue" and "liveFeedback").
--   redo_now: while Redo now is remaking parts of a queued post's clip, the parts asked for and when
--     ({"parts": [...], "at": "..."}). The post keeps its day and time and waits out of Buffer until the
--     clip is ready again; cleared when it is (or after a day, so a stuck redo never holds a slot).
--   redo_keep: the words the next words pass must leave as they are (["hook","beats","voice","caption"...]),
--     so redoing only the hashtags never changes the caption or the words burned into the video.
--   clip_feedback: her thumbs up or down on a clip, with a reason, while its upload is still being made.
--     The clips of that upload still waiting for words, and later cuts, read it.
-- Studios without the switches never write any of these, so nothing changes for them.
ALTER TABLE clips ADD COLUMN redo_now TEXT;
ALTER TABLE clips ADD COLUMN redo_keep TEXT;

CREATE TABLE IF NOT EXISTS clip_feedback (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL,
  dump_id TEXT NOT NULL,
  thumb INTEGER NOT NULL CHECK (thumb IN (-1, 1)),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clip_feedback_dump ON clip_feedback (dump_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clip_feedback_clip ON clip_feedback (clip_id);

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0055_queue_feedback');
