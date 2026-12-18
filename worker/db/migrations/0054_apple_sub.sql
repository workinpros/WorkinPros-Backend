-- 0054_apple_sub.sql — Sign in with Apple. `sub` is the stable Apple user id
-- (email can be hidden or omitted after the first authorization).

ALTER TABLE users ADD COLUMN apple_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub
  ON users(apple_sub) WHERE apple_sub IS NOT NULL AND deleted_at IS NULL;
