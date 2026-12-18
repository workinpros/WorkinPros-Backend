-- 0089_transaction_photos.sql — private property photos for purchases & sales.
-- Photos belong to the realtor's workspace only: they are never published to
-- the public profile, listings, or the client progress page. cover_key on the
-- transaction mirrors the listings pattern (first photo becomes the cover
-- until the realtor picks another).

ALTER TABLE transactions ADD COLUMN cover_key TEXT;

CREATE TABLE IF NOT EXISTS transaction_photos (
  id             TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  key            TEXT NOT NULL,
  sort           INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_photos_tx ON transaction_photos(transaction_id, sort);
