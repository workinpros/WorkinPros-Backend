-- 0112 (audit #259): indexes for every ID column that had none.
-- The deep audit counted 69 ID columns (60 unindexed) across the schema;
-- measured against the live production schema, 71 *_id columns had no
-- leading index (not a primary key, not the first column of a UNIQUE or
-- of any index) — including bookings.project_id and
-- conversations.booking_id, so joins and lookups on them scanned.
-- Indexes only: no data changes, no behavior changes. IF NOT EXISTS
-- keeps the file safe to re-run.

CREATE INDEX IF NOT EXISTS idx_admin_actions_target_id ON admin_actions (target_id);
CREATE INDEX IF NOT EXISTS idx_appointment_proposals_client_id ON appointment_proposals (client_id);
CREATE INDEX IF NOT EXISTS idx_billing_refund_tombstones_external_payment_id ON billing_refund_tombstones (external_payment_id);
CREATE INDEX IF NOT EXISTS idx_booking_payments_stripe_payment_intent_id ON booking_payments (stripe_payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_booking_payments_stripe_transfer_id ON booking_payments (stripe_transfer_id);
CREATE INDEX IF NOT EXISTS idx_booking_payments_stripe_refund_id ON booking_payments (stripe_refund_id);
CREATE INDEX IF NOT EXISTS idx_bookings_source_id ON bookings (source_id);
CREATE INDEX IF NOT EXISTS idx_bookings_project_id ON bookings (project_id);
CREATE INDEX IF NOT EXISTS idx_bookings_quick_job_id ON bookings (quick_job_id);
CREATE INDEX IF NOT EXISTS idx_chat_payments_conversation_id ON chat_payments (conversation_id);
CREATE INDEX IF NOT EXISTS idx_chat_payments_stripe_payment_intent_id ON chat_payments (stripe_payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_chat_payments_stripe_transfer_id ON chat_payments (stripe_transfer_id);
CREATE INDEX IF NOT EXISTS idx_connect_accounts_stripe_account_id ON connect_accounts (stripe_account_id);
CREATE INDEX IF NOT EXISTS idx_contact_submissions_user_id ON contact_submissions (user_id);
CREATE INDEX IF NOT EXISTS idx_conversations_project_id ON conversations (project_id);
CREATE INDEX IF NOT EXISTS idx_conversations_booking_id ON conversations (booking_id);
CREATE INDEX IF NOT EXISTS idx_documents_booking_id ON documents (booking_id);
CREATE INDEX IF NOT EXISTS idx_documents_project_id ON documents (project_id);
CREATE INDEX IF NOT EXISTS idx_documents_converted_from_id ON documents (converted_from_id);
CREATE INDEX IF NOT EXISTS idx_documents_converted_to_id ON documents (converted_to_id);
CREATE INDEX IF NOT EXISTS idx_documents_client_id ON documents (client_id);
CREATE INDEX IF NOT EXISTS idx_inspection_items_converted_project_id ON inspection_items (converted_project_id);
CREATE INDEX IF NOT EXISTS idx_junk_it_bids_conversation_id ON junk_it_bids (conversation_id);
CREATE INDEX IF NOT EXISTS idx_junk_it_interests_conversation_id ON junk_it_interests (conversation_id);
CREATE INDEX IF NOT EXISTS idx_junk_it_offers_from_user_id ON junk_it_offers (from_user_id);
CREATE INDEX IF NOT EXISTS idx_junk_it_requests_reposted_to_id ON junk_it_requests (reposted_to_id);
CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON messages (sender_id);
CREATE INDEX IF NOT EXISTS idx_messages_client_id ON messages (client_id);
CREATE INDEX IF NOT EXISTS idx_payment_claims_pro_id ON payment_claims (pro_id);
CREATE INDEX IF NOT EXISTS idx_payment_claims_admin_id ON payment_claims (admin_id);
CREATE INDEX IF NOT EXISTS idx_pending_signups_stripe_checkout_session_id ON pending_signups (stripe_checkout_session_id);
CREATE INDEX IF NOT EXISTS idx_pending_signups_source_user_id ON pending_signups (source_user_id);
CREATE INDEX IF NOT EXISTS idx_pending_signups_created_user_id ON pending_signups (created_user_id);
CREATE INDEX IF NOT EXISTS idx_portal_tokens_transaction_id ON portal_tokens (transaction_id);
CREATE INDEX IF NOT EXISTS idx_preferred_contractors_pro_id ON preferred_contractors (pro_id);
CREATE INDEX IF NOT EXISTS idx_pro_verifications_reviewer_id ON pro_verifications (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_profile_save_events_saver_id ON profile_save_events (saver_id);
CREATE INDEX IF NOT EXISTS idx_projects_on_behalf_of_client_id ON projects (on_behalf_of_client_id);
CREATE INDEX IF NOT EXISTS idx_push_log_notification_id ON push_log (notification_id);
CREATE INDEX IF NOT EXISTS idx_push_log_ticket_id ON push_log (ticket_id);
CREATE INDEX IF NOT EXISTS idx_realtor_consult_requests_listing_id ON realtor_consult_requests (listing_id);
CREATE INDEX IF NOT EXISTS idx_realtor_leads_user_id ON realtor_leads (user_id);
CREATE INDEX IF NOT EXISTS idx_realtor_reviews_homeowner_id ON realtor_reviews (homeowner_id);
CREATE INDEX IF NOT EXISTS idx_referral_credits_referral_id ON referral_credits (referral_id);
CREATE INDEX IF NOT EXISTS idx_referrals_code_id ON referrals (code_id);
CREATE INDEX IF NOT EXISTS idx_reports_reporter_id ON reports (reporter_id);
CREATE INDEX IF NOT EXISTS idx_reports_target_id ON reports (target_id);
CREATE INDEX IF NOT EXISTS idx_representative_audit_log_admin_id ON representative_audit_log (admin_id);
CREATE INDEX IF NOT EXISTS idx_representative_audit_log_representative_id ON representative_audit_log (representative_id);
CREATE INDEX IF NOT EXISTS idx_representative_audit_log_referred_user_id ON representative_audit_log (referred_user_id);
CREATE INDEX IF NOT EXISTS idx_representative_audit_log_commission_id ON representative_audit_log (commission_id);
CREATE INDEX IF NOT EXISTS idx_representative_commissions_stripe_payment_intent_id ON representative_commissions (stripe_payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_representative_commissions_stripe_transfer_id ON representative_commissions (stripe_transfer_id);
CREATE INDEX IF NOT EXISTS idx_representative_commissions_stripe_transfer_reversal_id ON representative_commissions (stripe_transfer_reversal_id);
CREATE INDEX IF NOT EXISTS idx_representative_commissions_payment_period_id ON representative_commissions (payment_period_id);
CREATE INDEX IF NOT EXISTS idx_representative_ledger_events_commission_id ON representative_ledger_events (commission_id);
CREATE INDEX IF NOT EXISTS idx_representative_ledger_events_payout_id ON representative_ledger_events (payout_id);
CREATE INDEX IF NOT EXISTS idx_representative_ledger_events_actor_id ON representative_ledger_events (actor_id);
CREATE INDEX IF NOT EXISTS idx_representative_payouts_stripe_transfer_id ON representative_payouts (stripe_transfer_id);
CREATE INDEX IF NOT EXISTS idx_representatives_stripe_connect_account_id ON representatives (stripe_connect_account_id);
CREATE INDEX IF NOT EXISTS idx_reviews_author_id ON reviews (author_id);
CREATE INDEX IF NOT EXISTS idx_saved_leads_project_id ON saved_leads (project_id);
CREATE INDEX IF NOT EXISTS idx_saved_pros_pro_id ON saved_pros (pro_id);
CREATE INDEX IF NOT EXISTS idx_saved_realtors_realtor_id ON saved_realtors (realtor_id);
CREATE INDEX IF NOT EXISTS idx_security_events_user_id ON security_events (user_id);
CREATE INDEX IF NOT EXISTS idx_subscription_payment_periods_external_subscription_id ON subscription_payment_periods (external_subscription_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe_customer_id ON subscriptions (stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_external_id ON subscriptions (external_id);
CREATE INDEX IF NOT EXISTS idx_transactions_client_id ON transactions (client_id);
CREATE INDEX IF NOT EXISTS idx_transactions_listing_id ON transactions (listing_id);
CREATE INDEX IF NOT EXISTS idx_users_stripe_customer_id ON users (stripe_customer_id);
