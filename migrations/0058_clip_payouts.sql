-- Creator Studio rebuild, phase 5 (15 Dec 2026): the earnings ledger for clipping. Each row is a
-- payout she says a campaign paid her, written by her (Clipping > Money > Record a payout). The
-- studio never holds or moves a payout: this only records what she was paid, beside the estimate
-- from the views it read (worker/lib/clipBusiness.ts ledger). Upgrade clipBusiness only.
CREATE TABLE IF NOT EXISTS clip_payouts (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  amount_usd REAL NOT NULL CHECK (amount_usd > 0),
  paid_on TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS clip_payouts_campaign ON clip_payouts (campaign_id, paid_on);

INSERT OR IGNORE INTO schema_version (migration) VALUES ('0058_clip_payouts');
