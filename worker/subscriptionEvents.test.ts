// Phase 2: the unified subscription doorway — one membership per user,
// one ledger of paid periods, one commission engine for every rail,
// cross-rail duplicate protection, and the dispute freeze/settle lifecycle.
import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import type { Env } from './types'
import {
  getSubscription, insertRepresentative, representativeCommissionTotals,
  countOtherUsersByCardFingerprint,
} from './db/queries'
import { processPaidInvoiceForRepresentative, releaseDueCommissions } from './services/repCommission'
import {
  applyDisputeClosed, applyDisputeOpened, applyPaidPeriod, applyRailRefund, applyRailStatus,
} from './services/subscriptionEvents'

function sqliteArgs(args: SQLInputValue[]): SQLInputValue[] {
  return args.map((a) => (typeof a === 'boolean' ? (a ? 1 : 0) : a)) as SQLInputValue[]
}

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql.replace(/\?(\d+)/g, '?'))
      return {
        bind(...args: SQLInputValue[]) {
          const a = sqliteArgs(args)
          return {
            async run() { const r = stmt.run(...a); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...a) as T | undefined) ?? null },
            async all<T>() { return { results: stmt.all(...a) as T[] } },
          }
        },
      }
    },
  } as unknown as D1Database
}

const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL, full_name TEXT,
  status TEXT NOT NULL DEFAULT 'active', referred_by_representative_id TEXT,
  deleted_at TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE representatives (
  user_id TEXT PRIMARY KEY, referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  stripe_connect_account_id TEXT, stripe_connect_onboarded_at TEXT,
  bank_account_holder_name TEXT, bank_name TEXT, bank_account_last4 TEXT, bank_routing_last4 TEXT,
  payouts_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE representative_commissions (
  id TEXT PRIMARY KEY, representative_id TEXT NOT NULL, service_provider_id TEXT NOT NULL,
  stripe_invoice_id TEXT NOT NULL UNIQUE, stripe_payment_intent_id TEXT,
  stripe_transfer_id TEXT, stripe_transfer_reversal_id TEXT,
  amount_cents INTEGER NOT NULL, platform_amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','available','processing','paid','failed','canceled','reversed')),
  billing_period_start TEXT, billing_period_end TEXT, failed_reason TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  paid_at TEXT, reversed_at TEXT, release_at TEXT, available_at TEXT,
  canceled_at TEXT, canceled_reason TEXT, payout_id TEXT, hold_days INTEGER, payment_at TEXT,
  payment_period_id TEXT, dispute_id TEXT, frozen_at TEXT
);
CREATE TABLE representative_ledger_events (
  id TEXT PRIMARY KEY, action TEXT NOT NULL, representative_id TEXT, commission_id TEXT,
  payout_id TEXT, actor_id TEXT, detail TEXT, amount_cents INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE representative_payouts (
  id TEXT PRIMARY KEY, representative_id TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  commission_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, period_key TEXT NOT NULL,
  stripe_transfer_id TEXT, failure_reason TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT, submitted_at TEXT, paid_at TEXT, UNIQUE(representative_id, period_key)
);
CREATE TABLE representative_payout_items (
  id TEXT PRIMARY KEY, payout_id TEXT NOT NULL, commission_id TEXT NOT NULL UNIQUE,
  amount_cents INTEGER NOT NULL
);
CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan TEXT,
  stripe_customer_id TEXT, stripe_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'incomplete', current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'stripe', external_id TEXT, card_fingerprint TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE subscription_payment_periods (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, source TEXT NOT NULL,
  external_subscription_id TEXT, external_payment_id TEXT NOT NULL UNIQUE,
  plan TEXT, amount_cents INTEGER NOT NULL DEFAULT 0,
  period_start TEXT, period_end TEXT, card_fingerprint TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE billing_events (
  id TEXT PRIMARY KEY, user_id TEXT, stripe_event_id TEXT UNIQUE,
  type TEXT NOT NULL, amount_cents INTEGER, payload TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
`

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) }
}

function seedUser(sqlite: DatabaseSync, id: string, role: string, referredBy?: string) {
  sqlite.prepare(
    'INSERT INTO users (id, role, email, full_name, referred_by_representative_id) VALUES (?, ?, ?, ?, ?)',
  ).run(id, role, `${id}@example.com`, id, referredBy ?? null)
}

/** Portal owner 'owner-hw' (homeowner) + referred pro 'pro-1'. */
async function seedReferredPro(sqlite: DatabaseSync, db: D1Database) {
  seedUser(sqlite, 'owner-hw', 'homeowner')
  await insertRepresentative(db, 'owner-hw', 'REPOWN01')
  seedUser(sqlite, 'pro-1', 'pro', 'owner-hw')
}

const JAN = { periodStart: '2027-01-01T00:00:00.000Z', periodEnd: '2027-02-01T00:00:00.000Z' }
const FEB = { periodStart: '2027-02-01T00:00:00.000Z', periodEnd: '2027-03-01T00:00:00.000Z' }

function commissions(sqlite: DatabaseSync) {
  return sqlite.prepare('SELECT * FROM representative_commissions ORDER BY created_at, stripe_invoice_id').all() as any[]
}

test('an Apple paid period activates the one membership and pays the referrer $3', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env

  const res = await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999, ...JAN,
  })
  assert.equal(res.duplicate, false)
  assert.equal(res.commission.created, true)

  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.status, 'active')
  assert.equal(sub.source, 'apple')
  assert.equal(sub.external_id, 'orig-1')
  assert.equal(sub.current_period_end, JAN.periodEnd)

  const rows = commissions(sqlite)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].stripe_invoice_id, 'apple:tx-1')
  assert.equal(rows[0].amount_cents, 300)
  assert.equal(rows[0].status, 'pending')
  assert.equal(rows[0].payment_period_id, res.periodId)
})

test('the same payment delivered twice changes nothing twice', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env
  const input = {
    userId: 'pro-1', source: 'apple' as const, externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999, ...JAN,
  }
  await applyPaidPeriod(env, input)
  const again = await applyPaidPeriod(env, input)
  assert.equal(again.duplicate, true)
  assert.equal(commissions(sqlite).length, 1)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscription_payment_periods').get() as any).n, 1)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as any).n, 1)
})

test('a second rail paying for the same period records the payment but not a second commission', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env

  await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'stripe', externalSubscriptionId: 'sub_1',
    externalPaymentId: 'in_1', plan: 'pro_monthly', amountCents: 999, ...JAN,
  })
  const overlap = await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-overlap', plan: 'pro_monthly', amountCents: 999,
    periodStart: '2027-01-15T00:00:00.000Z', periodEnd: '2027-02-15T00:00:00.000Z',
  })
  assert.equal(overlap.duplicate, false) // the payment itself is real and recorded
  assert.equal(overlap.commission.created, false)
  assert.equal(overlap.commission.reason, 'duplicate_period')
  assert.equal(commissions(sqlite).length, 1)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscription_payment_periods').get() as any).n, 2)
  // Still exactly one membership, extended only to the later end.
  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.current_period_end, '2027-02-15T00:00:00.000Z')
  const audits = sqlite.prepare("SELECT * FROM billing_events WHERE type = 'subscription.cross_rail_overlap'").all() as any[]
  assert.equal(audits.length, 1)

  // The next, disjoint month on the new rail earns normally.
  const feb = await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-feb', plan: 'pro_monthly', amountCents: 999, ...FEB,
  })
  assert.equal(feb.commission.created, true)
  assert.equal(commissions(sqlite).length, 2)
})

test('rail status changes and refunds land on the same membership and commission', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env
  await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999, ...JAN,
  })

  await applyRailStatus(env, { source: 'apple', externalSubscriptionId: 'orig-1', status: 'past_due' })
  assert.equal((await getSubscription(db, 'pro-1')).status, 'past_due')

  const reversed = await applyRailRefund(env, { source: 'apple', externalPaymentId: 'tx-1' })
  assert.equal(reversed, true)
  assert.equal(commissions(sqlite)[0].status, 'reversed')

  await applyRailStatus(env, { source: 'apple', externalSubscriptionId: 'orig-1', status: 'canceled' })
  assert.equal((await getSubscription(db, 'pro-1')).status, 'canceled')
})

test('dispute lifecycle: freeze blocks release, won unfreezes, lost reverses', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env

  // A Stripe-path commission (carries a payment intent, like production).
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status)
     VALUES ('subrow-1', 'pro-1', 'pro_monthly', 'sub_1', 'active')`,
  ).run()
  const paid = await processPaidInvoiceForRepresentative(env, {
    id: 'in_dispute', subscription: 'sub_1', amount_paid: 999, payment_intent: 'pi_dispute',
    lines: { data: [{ period: { start: 1767225600, end: 1769904000 } }] },
  })
  assert.deepEqual(paid, { created: true })
  const row = () => commissions(sqlite)[0]
  assert.equal(row().status, 'pending')

  const opened = await applyDisputeOpened(env, { disputeId: 'dp_1', paymentIntentId: 'pi_dispute' })
  assert.deepEqual(opened, { linked: true, frozen: true })
  assert.ok(row().frozen_at)
  assert.equal(row().dispute_id, 'dp_1')

  // While frozen: totals show it as frozen (not pending/available), and the
  // release job cannot free it even after the hold date passes.
  const totals = await representativeCommissionTotals(db, 'owner-hw')
  assert.equal(totals.frozen_cents, 300)
  assert.equal(totals.pending_cents, 0)
  assert.equal(totals.available_cents, 0)
  const future = new Date(Date.now() + 40 * 86_400_000)
  assert.equal(await releaseDueCommissions(env, 'owner-hw', future), 0)
  assert.equal(row().status, 'pending')

  // Dispute won: unfreeze, then the normal release works.
  const won = await applyDisputeClosed(env, { disputeId: 'dp_1', outcome: 'won' })
  assert.equal(won.settled, 1)
  assert.equal(row().frozen_at, null)
  assert.equal(await releaseDueCommissions(env, 'owner-hw', future), 1)
  assert.equal(row().status, 'available')

  // A second commission, disputed and lost: reversed like a refund.
  const paid2 = await processPaidInvoiceForRepresentative(env, {
    id: 'in_dispute2', subscription: 'sub_1', amount_paid: 999, payment_intent: 'pi_dispute2',
    lines: { data: [{ period: { start: 1769904000, end: 1772323200 } }] },
  })
  assert.deepEqual(paid2, { created: true })
  await applyDisputeOpened(env, { disputeId: 'dp_2', paymentIntentId: 'pi_dispute2' })
  const lost = await applyDisputeClosed(env, { disputeId: 'dp_2', outcome: 'lost' })
  assert.equal(lost.settled, 1)
  const row2 = commissions(sqlite).find((r) => r.stripe_invoice_id === 'in_dispute2')
  assert.equal(row2.status, 'reversed')
  assert.equal(row2.frozen_at, null)
})

test('card fingerprints flag the same card paying for other users', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  seedUser(sqlite, 'pro-2', 'pro')
  const env = { DB: db } as unknown as Env
  await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999, cardFingerprint: 'fp_shared', ...JAN,
  })
  await applyPaidPeriod(env, {
    userId: 'pro-2', source: 'apple', externalSubscriptionId: 'orig-2',
    externalPaymentId: 'tx-2', plan: 'pro_monthly', amountCents: 999, cardFingerprint: 'fp_shared', ...JAN,
  })
  assert.equal(await countOtherUsersByCardFingerprint(db, 'fp_shared', 'pro-1'), 1)
  assert.equal(await countOtherUsersByCardFingerprint(db, 'fp_shared', 'pro-2'), 1)
  assert.equal(await countOtherUsersByCardFingerprint(db, 'fp_unique', 'pro-1'), 0)
})
