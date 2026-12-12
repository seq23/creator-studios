-- Clipping demo data (help guide clipping, tests/e2e/clipping.spec.ts), applied after seed-demo.sql
-- (its demo_dump and demo_ast). Demo data only. Everything above the first insert is the clean-up
-- block tests/e2e/demo.ts runs afterwards.
DELETE FROM metrics WHERE post_id LIKE 'demo_cp_%';
DELETE FROM metrics WHERE post_id IN (SELECT id FROM posts WHERE clip_id LIKE 'demo_cc_%');
DELETE FROM posts WHERE id LIKE 'demo_cp_%' OR clip_id LIKE 'demo_cc_%';
DELETE FROM clip_submissions WHERE campaign_id LIKE 'demo_%';
DELETE FROM clip_auto WHERE id LIKE 'demo_%';
DELETE FROM clips WHERE id LIKE 'demo_cc_%';
DELETE FROM clip_discovery_runs WHERE id LIKE 'demo_%';
DELETE FROM clip_campaigns WHERE id LIKE 'demo_%';
DELETE FROM jobs WHERE type = 'clip_cut' AND ref_id LIKE 'demo_cmp_%';
-- Clipping (help guide clipping, the 390 px click-through): two demo campaigns with their written
-- rights line (one pays a known rate, one does not say), the last look for campaigns, a clip waiting
-- for Approve, one the quality check held, one Do it for me posted (one post read, one not yet) and
-- one approved by hand on the campaign with no rate, so the money view shows "Not read yet" and
-- "unknown" as words. Demo data only.
INSERT INTO clip_campaigns (id, name, campaign_url, source_url, origin, marketplace, external_id, rate_per_1k, cap_per_clip, budget_left, daily_cap, rules_text, rights_kind, rights_text, rights_url, disclosure, platforms, score, expected_per_day, score_why, status) VALUES
  ('demo_cmp_1', 'Demo: The Morning Reset podcast', 'https://example.org/campaigns/morning-reset', 'https://example.org/videos/morning-reset-ep12', 'discovered', 'demo', 'demo_1', 1.5, 200, 4000, 3, 'Clips 15 to 60 seconds from episode 12. TikTok and Instagram. Start every caption with #ad. No music over the speaker.', 'campaign_grant', 'Where a Brand provides footage or assets for a Campaign, the Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post the Campaign’s Clip.', 'https://example.org/terms', '#ad', '["tiktok","instagram"]', 82, 12, '["About $12 a day: $1.50 per 1,000 views, $4,000 of budget left, 40 clippers on it."]', 'found'),
  ('demo_cmp_2', 'Demo: Weekend Kitchen live', 'https://example.org/campaigns/weekend-kitchen', 'https://example.org/videos/weekend-kitchen-live', 'discovered', 'demo', 'demo_2', NULL, NULL, NULL, NULL, 'Clips under 45 seconds. #ad first.', 'campaign_grant', 'Where a Brand provides footage or assets for a Campaign, the Brand grants you a limited, revocable, non-exclusive license to use that footage only to create and post the Campaign’s Clip.', 'https://example.org/terms', '#ad', '["tiktok","instagram","youtube"]', 61, 4, '["Its pay per 1,000 views is not on the campaign page, so it ranks lower."]', 'found');
INSERT INTO clip_discovery_runs (id, ran_at, read_count, kept, dropped_no_rights, stops) VALUES ('demo_run_1', '2026-09-26T07:00:00.000Z', 12, 2, 10, '[]');
INSERT INTO clips (id, asset_id, dump_id, start_s, end_s, recipe, hook_text, caption, platforms, score, r2_key, cover_r2_key, media_token, status, hidden, hidden_reason, look, campaign_id, created_at) VALUES
  ('demo_cc_1', 'demo_ast', 'demo_dump', 40, 72, 'talking_head', 'The one habit that fixed my mornings', '#ad The one habit that fixed my mornings', '["tiktok","instagram"]', 0.9, 'clips/demo_clip_1.mp4', 'covers/demo/karaoke.png', 'democliptokencc1xxxxxxxxxxxxxxxxxxxxxxx', 'draft', 0, NULL, 'karaoke', 'demo_cmp_1', '2026-09-26T09:00:00.000Z'),
  ('demo_cc_2', 'demo_ast', 'demo_dump', 120, 150, 'talking_head', 'Why I stopped checking my phone first', '#ad Why I stopped checking my phone first', '["tiktok","instagram"]', 0.7, 'clips/demo_clip_1.mp4', 'covers/demo/karaoke.png', 'democliptokencc2xxxxxxxxxxxxxxxxxxxxxxx', 'draft', 1, 'The speaker''s face leaves the frame for 4 seconds, so the clip looks unfinished.', 'karaoke', 'demo_cmp_1', '2026-09-26T08:59:00.000Z'),
  ('demo_cc_3', 'demo_ast', 'demo_dump', 300, 335, 'talking_head', 'Ten minutes that change the whole day', '#ad Ten minutes that change the whole day', '["tiktok","instagram"]', 0.95, 'clips/demo_clip_1.mp4', 'covers/demo/karaoke.png', 'democliptokencc3xxxxxxxxxxxxxxxxxxxxxxx', 'approved', 0, NULL, 'karaoke', 'demo_cmp_1', '2026-09-25T09:00:00.000Z'),
  ('demo_cc_4', 'demo_ast', 'demo_dump', 10, 40, 'talking_head', 'The 3-ingredient Sunday sauce', '#ad The 3-ingredient Sunday sauce', '["tiktok"]', 0.8, 'clips/demo_clip_1.mp4', 'covers/demo/karaoke.png', 'democliptokencc4xxxxxxxxxxxxxxxxxxxxxxx', 'approved', 0, NULL, 'karaoke', 'demo_cmp_2', '2026-09-24T09:00:00.000Z');
INSERT INTO clip_auto (id, clip_id, campaign_id, outcome, post_ids, created_at) VALUES ('demo_auto_1', 'demo_cc_3', 'demo_cmp_1', 'posted', '["demo_cp_1","demo_cp_2"]', '2026-09-25T09:05:00.000Z');
INSERT INTO posts (id, clip_id, platform, scheduled_at, status, url, posted_at) VALUES
  ('demo_cp_1', 'demo_cc_3', 'tiktok', '2026-09-25T15:00:00.000Z', 'posted', 'https://www.tiktok.com/@demo/video/1', '2026-09-25T15:00:00.000Z'),
  ('demo_cp_2', 'demo_cc_3', 'instagram', '2026-09-25T16:00:00.000Z', 'posted', 'https://www.instagram.com/reel/demo2', '2026-09-25T16:00:00.000Z'),
  ('demo_cp_3', 'demo_cc_4', 'tiktok', '2026-09-24T15:00:00.000Z', 'posted', 'https://www.tiktok.com/@demo/video/3', '2026-09-24T15:00:00.000Z');
INSERT INTO metrics (id, post_id, captured_at, views) VALUES ('demo_cm_1', 'demo_cp_1', '2026-09-26T06:00:00.000Z', 18400), ('demo_cm_3', 'demo_cp_3', '2026-09-26T06:00:00.000Z', 2100);
