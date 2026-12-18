-- Junk It job-alert fan-out receipts (Phase 3 of the Junk It improvements).
-- One row per (request, pro) actually alerted: the primary key is the
-- duplicate guard, and (pro_id, notified_at) drives the rolling cooldown.
CREATE TABLE IF NOT EXISTS junk_it_fanout (
  request_id TEXT NOT NULL,
  pro_id TEXT NOT NULL,
  notified_at TEXT NOT NULL,
  PRIMARY KEY (request_id, pro_id)
);
CREATE INDEX IF NOT EXISTS idx_junk_it_fanout_pro_time ON junk_it_fanout (pro_id, notified_at);
