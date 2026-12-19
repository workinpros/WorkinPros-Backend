-- 0117_project_expiry.sql — #135 (Dec 19 2026, Gabriel's ruling):
-- projects close 30 days after posting. The close stamps expired_at
-- (status moves to 'closed', an existing value — the status CHECK is
-- untouched), and the owner warning that lands 3 days earlier stamps
-- expiry_warned_at so the hourly job can claim it exactly once.
ALTER TABLE projects ADD COLUMN expiry_warned_at TEXT;
ALTER TABLE projects ADD COLUMN expired_at TEXT;
