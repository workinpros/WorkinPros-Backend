-- Step 12 (Q8 / WP-019): push delivery observability. One row per
-- device token per send: the Expo ticket at send time, then the
-- delivery receipt reconciled by the cron (Expo receipts land ~15
-- minutes after the ticket). token_suffix only — the full token
-- never lands in a diagnostics table.
CREATE TABLE IF NOT EXISTS push_log (
  id TEXT PRIMARY KEY,
  notification_id TEXT,
  user_id TEXT NOT NULL,
  token_suffix TEXT,
  ticket_id TEXT,
  ticket_status TEXT,
  error TEXT,
  receipt_status TEXT,
  receipt_error TEXT,
  receipt_checked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_log_receipt ON push_log (receipt_status, created_at);
CREATE INDEX IF NOT EXISTS idx_push_log_user ON push_log (user_id, created_at);
