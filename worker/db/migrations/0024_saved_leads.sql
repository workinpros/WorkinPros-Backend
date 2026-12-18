-- Pros bookmark open projects to quote later.
CREATE TABLE IF NOT EXISTS saved_leads (
  pro_id      TEXT NOT NULL REFERENCES users(id),
  project_id  TEXT NOT NULL REFERENCES projects(id),
  note        TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (pro_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_leads_pro ON saved_leads(pro_id);
