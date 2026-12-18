-- 0040_project_fanout.sql — Receipts for homeowner/realtor project lead alerts.
-- Prevents duplicate notifies per (project, pro) and supports per-pro cooldowns.

CREATE TABLE IF NOT EXISTS project_fanout (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  pro_id      TEXT NOT NULL REFERENCES users(id),
  notified_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, pro_id)
);
CREATE INDEX IF NOT EXISTS idx_project_fanout_pro_time ON project_fanout(pro_id, notified_at);
CREATE INDEX IF NOT EXISTS idx_project_fanout_project ON project_fanout(project_id);
