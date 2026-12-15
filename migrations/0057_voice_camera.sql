-- What plays under a voice over she chose (owner, 15 Dec 2026: "camera sound should be default off
-- for voiceovers"; "the user has to tell u they want to put one in"). Set when she adds a voice over
-- to a clip or to a whole upload, and changed from the clip in Review: 'off' = none of the camera's
-- sound under the voice, music instead; 'keep' = the camera's sound quietly under it. NULL = follow
-- Settings → Sound (automatic voice overs and every voice over made before this migration).
ALTER TABLE narrations ADD COLUMN camera_under TEXT CHECK (camera_under IS NULL OR camera_under IN ('off', 'keep'));

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0057_voice_camera');
