# Phase 2 financial business rules

Status: client approved for rules 1–17. Rule 18 still needs a legal jurisdiction from the client. This document records the rules the financial code follows. It is not a claim of legal approval.

No database migration is part of this phase. Historical commission rows, payouts, hold dates, and attribution records are left as stored.

## Approved

1. **Pro price.** Default catalog price is $9.99 per month (`pro_monthly`). Admin `app_config` key `plan_price_pro_monthly` overrides it. Charges use `planPriceCents`, not a hardcoded $9.99. Existing subscriptions and commission rows are not rewritten when the setting changes.

2. **Realtor price.** Default catalog price is $24.99 per year. The plan key remains `realtor_monthly` and the interval remains `year`. Admin `plan_price_realtor_monthly` overrides the amount. Realtor billing is not the Pro plan and is not monthly.

3. **Trial.** Default is no trial. If Admin turns a trial on through the existing plan-trial setting, checkout keeps the existing SetupIntent path. A $0 trial invoice does not create an affiliate commission. Commission waits for a successful paid invoice. There is no second trial system.

4. **Payment method timing.** Account, then profile, then billing, then payment method, then subscription. A card is not required to create an account. Homeowners stay free. When Stripe is live, an active subscription unlocks the tools that already use `requireActiveSubscription`.

5. **Affiliate commission.** Default is 300 cents. Admin key `affiliate_commission_cents` is the amount for new rows. Stored commission rows keep the cents they were created with.

6. **Who earns a commission.** A referred Pro, a `pro_monthly` plan, a successful paid invoice with a positive amount, an active affiliate, and one row per invoice.

7. **Realtor subscriptions.** Referral attribution may be stored. They do not create an affiliate-wallet commission. The separate Realtor referral-credit program stays separate.

8. **Homeowner signups.** Attribution may be stored. They do not create an affiliate-wallet commission.

9. **Referral ownership.** First valid affiliate owns the signup. A later link does not overwrite `referred_by_representative_id`. Self-referral by the same user id or the same email stays blocked.

10. **Attribution window.** The `pp_rep` cookie lasts 30 days before signup. After signup, ownership does not expire. That window is not the 30-day commission hold.

11. **Cancellation.** Commissions already created stay on their hold and available lifecycle. Cancellation does not delete them and does not create a new commission.

12. **Full refunds and disputes.** A full refund or a dispute with a payment intent reverses the unpaid or available commission row on the server, once, tied to that invoice. The reversal cannot create a negative balance.

13. **Partial refunds.** A partial refund does not reverse the commission.

14. **Payout minimum.** Any positive available balance can be withdrawn once Connect is ready. There is no hardcoded dollar minimum.

15. **Payout timing.** Withdrawal is manual. The server uses the session affiliate, the ledger balance, and the stored Connect account. Client amount, representative id, and Stripe account id are ignored.

16. **Inactive subscription access.** When Stripe is live, inactive Pro and Realtor subscriptions keep the existing gates: leads, quotes, new messages, and the other routes that already call `requireActiveSubscription`, including Realtor clients and transactions. Bookings, schedule, existing message history, and account settings stay reachable. The gate is not widened.

17. **Money already paid out.** A completed payout is not clawed back. A paid commission stays `paid`. The completed Stripe Transfer is not reversed. The affiliate balance is not driven negative. The ledger records one `refund_after_payout` event (`comm-refund-after-payout:{commissionId}`). Pending and available commissions still reverse under the existing full-refund and dispute rules.

## Still open

18. **Governing state.** The client has not named a state. Terms stay on applicable United States law without a state. No governing-law clause was added.
