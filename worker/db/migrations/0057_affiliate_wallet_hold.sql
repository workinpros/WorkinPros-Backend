-- NO-OP. Do not rebuild representative_commissions.
--
-- Production D1 already applied 0058_affiliate_bank_payouts.sql and
-- 0059_affiliate_ledger.sql (hold columns, available/canceled statuses, ledger
-- and payout tables). The original 0057 table rebuild would drop those columns.
--
-- Fresh databases get the production-compatible schema from 0058 + 0059.
-- Missing Phase 1 ledger columns (amount_cents, idempotency_key) are in 0060.
--
-- This file must remain named 0057 so Wrangler records it on production
-- (where 0057 was never applied) without mutating existing tables.

SELECT 1;
