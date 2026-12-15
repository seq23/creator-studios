-- Partly keep (Creator Studio rebuild, phase 2; per-studio switch "keepPartly"): keep part of a clip
-- and redo the rest.
--   pending_trim: the new [start, end] seconds in the source while a trimmed version is being cut
--     (the clip keeps playing its current file until the new one is in; cleared either way).
--   keep_words_on_again: Recut but keep the caption: when the new cut lands, its caption and
--     hashtags stay as they were (cleared when it lands or fails).
-- Studios without the switch never set either column, so nothing changes for them.
ALTER TABLE clips ADD COLUMN pending_trim TEXT;
ALTER TABLE clips ADD COLUMN keep_words_on_again INTEGER NOT NULL DEFAULT 0;

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0054_partly_keep');
