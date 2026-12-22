-- Letter H (21 Dec 2026). Additive only.
-- 1. A caption of her own per platform: clips.platform_text is a JSON object
--    {"tiktok":"..","instagram":"..","youtube_title":"..","youtube_description":".."}. NULL or a missing
--    key = that platform sends the shared caption, as before.
-- 2. A link per post: clips.link is the link her post points to (NULL = the studio's own link from Settings).
--    posts.go_id is the short id in /go/<id>; it is set when the post is first sent to Buffer.
-- 3. post_clicks counts clicks per post per day. NO ip, NO user agent, NO cookie: a number only.
ALTER TABLE clips ADD COLUMN platform_text TEXT;
ALTER TABLE clips ADD COLUMN link TEXT;
ALTER TABLE posts ADD COLUMN go_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_go_id ON posts(go_id) WHERE go_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS post_clicks (
  post_id TEXT NOT NULL,
  day TEXT NOT NULL,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (post_id, day)
);

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0065_platform_captions_links');
