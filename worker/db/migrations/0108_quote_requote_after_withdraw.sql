-- 0108_quote_requote_after_withdraw.sql — a pro who withdrew a pending
-- quote can send a corrected one (Gabriel, Dec 17: "Fix it so he can
-- send a new quote").
--
-- 0002 made one quote per pro per project unconditional, so withdrawing
-- a wrong price locked the pro out of the project for good: the route
-- already ignored withdrawn rows, then this index refused the insert.
-- The replacement is the same guard with withdrawn rows left out.
-- Quote statuses are sent / accepted / declined / withdrawn (0002
-- CHECK), so a live quote, a declined quote and an accepted quote all
-- still block a second one at the database itself, racing inserts
-- included; only withdrawn history stops blocking. A corrected quote
-- is a NEW row, never the withdrawn one revived, so Quotes Sent, the
-- old notification and every quote id stay truthful.
--
-- No data is read, rewritten or deleted. Existing data holds at most
-- one row per (project_id, pro_id), so the partial index cannot fail
-- on duplicates. Idempotent: re-running drops an absent index and
-- keeps the existing partial one. Old code on this index already
-- re-quotes correctly (its pre-check ignored withdrawn); new code on
-- the old index answers a clean 409, so either deploy order is safe.

DROP INDEX IF EXISTS uq_quotes_project_pro;
CREATE UNIQUE INDEX IF NOT EXISTS uq_quotes_project_pro_live
  ON quotes(project_id, pro_id) WHERE status != 'withdrawn';
