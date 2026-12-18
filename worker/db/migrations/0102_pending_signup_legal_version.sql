-- p366 (Dec 14, 2026): a held paid signup must remember which Terms/Privacy
-- version the person actually accepted at /auth/register, so
-- /auth/complete-signup records that exact version during the
-- 2026-08-11 -> 2026-12-14 transition. Nullable on purpose: rows held
-- before p366 have NULL, and the old worker only ever accepted 2026-08-11,
-- so completion treats NULL as 2026-08-11. Apply BEFORE deploying the
-- p366 worker (the register insert names this column).
ALTER TABLE pending_signups ADD COLUMN legal_version TEXT;
