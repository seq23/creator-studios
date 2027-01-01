-- A send Buffer never answered (1 Jan 2027). Additive only.
-- create_unanswered is JSON {"channel","text","due","at"}: what we sent and the post's own time then.
-- While it is set, the post is never sent again until Buffer has been read and shows no copy.
-- NULL = nothing is in doubt (every row today).
ALTER TABLE posts ADD COLUMN create_unanswered TEXT;
ALTER TABLE social_posts ADD COLUMN create_unanswered TEXT;

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0066_create_unanswered');
