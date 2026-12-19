-- 0116 (#243): pin each affiliate payout to the Connect account it
-- started with. A resumed or retried payout pays the stamped
-- destination, never whatever account is current at resume time.
-- Rows with no stamp (everything in flight before this migration)
-- keep following the current account until their first send after
-- this ships stamps them.
ALTER TABLE representative_payouts ADD COLUMN destination_account_id TEXT;
