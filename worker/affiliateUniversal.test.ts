// Phase 1 — universal affiliate portals.
// Every account (homeowner, pro, realtor) owns ONE affiliate portal per person
// (resolved across their role logins by email, anchored to the earliest
// account row), the dashboard routes accept any signed-in role, and a portal
// owner earns the $3 commission no matter which role they log in as.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { representativeRouter } from './routes/representative'
import { ensureAffiliatePortal, resolveAffiliatePortal } from './services/affiliatePortal'
import { processPaidInvoiceForRepresentative } from './services/repCommission'
import {
  attributeSignupToRepresentative, disableRepresentativeIfActive, enableRepresentativeIfDisabled,
  getRepresentativeByUserId, insertRepresentative,
} from './db/queries'

type SQLInputValue = string | number | null

/** D1 repeats `?1`. node:sqlite wants that as a numbered binding object. */
function sqliteArgs(sql: string, args: SQLInputValue[]): SQLInputValue[] {
  const marks = sql.match(/\?/g) ?? []
  const nums = [...sql.matchAll(/\?(\d+)/g)].map((m) => m[1])
  if (marks.length === nums.length && nums.length > 0 && new Set(nums).size === 1 && args.length === 1) {
    return [{ [nums[0]]: args[0] } as unknown as SQLInputValue]
  }
  return args
}

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const bound = sqliteArgs(sql, args)
          return {
            sql,
            args: bound,
            async run() {
              const res = sqlite.prepare(sql).run(...bound)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
            async first<T>() {
              return (sqlite.prepare(sql).get(...bound) as T | undefined) ?? null
            },
            async all() {
              return { results: sqlite.prepare(sql).all(...bound) }
            },
          }
        },
      }
    },
    async batch(statements: { sql: string; args: SQLInputValue[] }[]) {
      return statements.map((s) => {
        const res = sqlite.prepare(s.sql).run(...s.args)
        return { meta: { changes: Number(res.changes ?? 0) } }
      })
    },
  }
}

const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  email TEXT NOT NULL,
  full_name TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  referred_by_representative_id TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at TEXT, created_at TEXT,
  user_agent TEXT
);
CREATE TABLE representatives (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
  stripe_connect_account_id TEXT,
  stripe_connect_onboarded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  bank_holder_name TEXT, bank_account_type TEXT, bank_routing_last4 TEXT,
  bank_account_last4 TEXT, bank_ciphertext TEXT, bank_updated_at TEXT,
  payouts_enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE representative_referrals (
  id TEXT PRIMARY KEY,
  representative_id TEXT NOT NULL REFERENCES users(id),
  referred_user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  referral_code TEXT NOT NULL,
  referred_role TEXT NOT NULL CHECK(referred_role IN ('homeowner','pro','realtor')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE representative_commissions (
  id TEXT PRIMARY KEY,
  representative_id TEXT NOT NULL REFERENCES users(id),
  service_provider_id TEXT NOT NULL REFERENCES users(id),
  stripe_invoice_id TEXT NOT NULL UNIQUE,
  stripe_payment_intent_id TEXT,
  stripe_transfer_id TEXT,
  stripe_transfer_reversal_id TEXT,
  amount_cents INTEGER NOT NULL,
  platform_amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','available','processing','paid','failed','canceled','reversed')),
  billing_period_start TEXT,
  billing_period_end TEXT,
  failed_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  paid_at TEXT,
  reversed_at TEXT,
  release_at TEXT,
  available_at TEXT,
  canceled_at TEXT,
  canceled_reason TEXT,
  payout_id TEXT,
  hold_days INTEGER,
  payment_at TEXT,
  payment_period_id TEXT,
  dispute_id TEXT,
  frozen_at TEXT
);
CREATE TABLE representative_payouts (
  id TEXT PRIMARY KEY,
  representative_id TEXT NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  commission_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('pending','processing','paid','failed')),
  period_key TEXT NOT NULL,
  stripe_transfer_id TEXT,
  failure_reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_at TEXT,
  paid_at TEXT,
  UNIQUE(representative_id, period_key)
);
CREATE TABLE representative_ledger_events (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  representative_id TEXT,
  commission_id TEXT,
  payout_id TEXT,
  actor_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  amount_cents INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT
);
CREATE UNIQUE INDEX idx_rep_ledger_idempotency
  ON representative_ledger_events(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE app_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  plan TEXT NOT NULL CHECK(plan IN ('pro_monthly','realtor_monthly','homeowner_plus')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'incomplete',
  current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) as unknown as D1Database }
}

function seedUser(
  sqlite: DatabaseSync,
  row: { id: string; role: string; email: string; created_at?: string; status?: string },
) {
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.role, row.email, row.id, row.status ?? 'active', row.created_at ?? '2026-01-01T00:00:00.000Z')
}

function seedSession(sqlite: DatabaseSync, userId: string, token: string) {
  const tokenHash = createHash('sha256').update(token).digest('hex')
  sqlite.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, '2099-01-01T00:00:00.000Z')`,
  ).run(`sess-${userId}`, userId, tokenHash)
}

function portalCount(sqlite: DatabaseSync): number {
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM representatives').get() as { n: number }
  return Number(row.n)
}

test('ensure mints a portal for a homeowner and is idempotent', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'hw-1', role: 'homeowner', email: 'sam@example.com' })

  const first = await ensureAffiliatePortal(db, 'hw-1')
  assert.ok(first)
  assert.equal(first.user_id, 'hw-1')
  assert.match(first.referral_code, /^REP[A-Z0-9]{6}$/)
  assert.equal(first.status, 'active')

  const second = await ensureAffiliatePortal(db, 'hw-1')
  assert.equal(second?.referral_code, first.referral_code)
  assert.equal(portalCount(sqlite), 1)
})

test('one portal per person across role logins, anchored to the earliest account', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'hw-1', role: 'homeowner', email: 'sam@example.com', created_at: '2026-01-01T00:00:00.000Z' })
  seedUser(sqlite, { id: 'pro-1', role: 'pro', email: 'sam@example.com', created_at: '2026-02-01T00:00:00.000Z' })

  // Ensuring from the PRO login still anchors the portal to the earliest row.
  const viaPro = await ensureAffiliatePortal(db, 'pro-1')
  assert.equal(viaPro?.user_id, 'hw-1')

  const viaHomeowner = await resolveAffiliatePortal(db, 'hw-1')
  assert.equal(viaHomeowner?.referral_code, viaPro?.referral_code)
  const viaProAgain = await resolveAffiliatePortal(db, 'pro-1')
  assert.equal(viaProAgain?.user_id, 'hw-1')
  assert.equal(portalCount(sqlite), 1)
})

test('an existing representative portal is reused for the same person', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'rep-1', role: 'representative', email: 'sam@example.com', created_at: '2026-01-01T00:00:00.000Z' })
  seedUser(sqlite, { id: 'hw-1', role: 'homeowner', email: 'sam@example.com', created_at: '2026-03-01T00:00:00.000Z' })
  await insertRepresentative(db, 'rep-1', 'REPOLD99')

  const portal = await ensureAffiliatePortal(db, 'hw-1')
  assert.equal(portal?.user_id, 'rep-1')
  assert.equal(portal?.referral_code, 'REPOLD99')
  assert.equal(portalCount(sqlite), 1)
})

test('admin accounts do not get affiliate portals', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'admin-1', role: 'admin', email: 'root@example.com' })
  assert.equal(await ensureAffiliatePortal(db, 'admin-1'), null)
  assert.equal(portalCount(sqlite), 0)
})

function makeApp(db: D1Database) {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.route('/representative', representativeRouter)
  return { app, env: { DB: db } as unknown as Env }
}

test('GET /representative/me opens for a homeowner and mints their portal', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'hw-1', role: 'homeowner', email: 'sam@example.com' })
  seedSession(sqlite, 'hw-1', 'token-hw')
  const { app, env } = makeApp(db)

  const res = await app.request('/representative/me', {
    headers: { Authorization: 'Bearer token-hw' },
  }, env)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.match(body.representative.referral_code, /^REP[A-Z0-9]{6}$/)
  assert.ok(String(body.representative.referral_url).includes(body.representative.referral_code))
  assert.equal(body.representative.id, 'hw-1')
  assert.equal(portalCount(sqlite), 1)

  const again = await app.request('/representative/me', {
    headers: { Authorization: 'Bearer token-hw' },
  }, env)
  const againBody = await again.json() as any
  assert.equal(againBody.representative.referral_code, body.representative.referral_code)
  assert.equal(portalCount(sqlite), 1)
})

test('GET /representative/me gives the same portal to the same person on a pro login', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'hw-1', role: 'homeowner', email: 'sam@example.com', created_at: '2026-01-01T00:00:00.000Z' })
  seedUser(sqlite, { id: 'pro-1', role: 'pro', email: 'sam@example.com', created_at: '2026-02-01T00:00:00.000Z' })
  seedSession(sqlite, 'hw-1', 'token-hw')
  seedSession(sqlite, 'pro-1', 'token-pro')
  const { app, env } = makeApp(db)

  const asHomeowner = await (await app.request('/representative/me', {
    headers: { Authorization: 'Bearer token-hw' },
  }, env)).json() as any
  const asPro = await (await app.request('/representative/me', {
    headers: { Authorization: 'Bearer token-pro' },
  }, env)).json() as any
  assert.equal(asPro.representative.referral_code, asHomeowner.representative.referral_code)
  assert.equal(asPro.representative.id, 'hw-1')
  assert.equal(portalCount(sqlite), 1)

  const qr = await app.request('/representative/qr', {
    headers: { Authorization: 'Bearer token-pro' },
  }, env)
  assert.equal(qr.status, 200)
  assert.match(qr.headers.get('content-type') || '', /image\/svg\+xml/)
})

test('GET /representative/me still opens for a legacy representative login', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'rep-1', role: 'representative', email: 'rep@example.com' })
  await insertRepresentative(db, 'rep-1', 'REPLEGACY')
  seedSession(sqlite, 'rep-1', 'token-rep')
  const { app, env } = makeApp(db)

  const res = await app.request('/representative/me', {
    headers: { Authorization: 'Bearer token-rep' },
  }, env)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.representative.referral_code, 'REPLEGACY')
})

const INVOICE = {
  id: 'in_test_1',
  subscription: 'sub_test_1',
  amount_paid: 999,
  payment_intent: 'pi_test_1',
  lines: { data: [{ period: { start: 1762000000, end: 1764592000 } }] },
}

async function seedReferredPro(sqlite: DatabaseSync, db: D1Database, ownerStatus = 'active') {
  seedUser(sqlite, { id: 'hw-1', role: 'homeowner', email: 'sam@example.com', status: ownerStatus })
  seedUser(sqlite, { id: 'pro-9', role: 'pro', email: 'pro9@example.com' })
  const portal = await ensureAffiliatePortal(db, 'hw-1')
  assert.ok(portal)
  const attributed = await attributeSignupToRepresentative(db, {
    representativeId: portal.user_id,
    userId: 'pro-9',
    referralCode: portal.referral_code,
    role: 'pro',
  })
  assert.equal(attributed, true)
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status)
     VALUES ('subrow-1', 'pro-9', 'pro_monthly', 'sub_test_1', 'active')`,
  ).run()
  return portal
}

test('a homeowner portal owner earns $3 when their referred pro pays', async () => {
  const { sqlite, db } = openDb()
  const portal = await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env

  const result = await processPaidInvoiceForRepresentative(env, INVOICE)
  assert.deepEqual(result, { created: true })

  const row = sqlite.prepare('SELECT * FROM representative_commissions').get() as any
  assert.equal(row.representative_id, portal.user_id)
  assert.equal(row.service_provider_id, 'pro-9')
  assert.equal(row.amount_cents, 300)
  assert.equal(row.platform_amount_cents, 699)
  assert.equal(row.status, 'pending')
  const releaseMs = Date.parse(row.release_at) - Date.parse(row.payment_at)
  assert.ok(releaseMs >= 29 * 86_400_000 && releaseMs <= 31 * 86_400_000, `hold was ${releaseMs}ms`)
})

test('the same invoice never pays twice', async () => {
  const { sqlite, db } = openDb()
  await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env

  assert.deepEqual(await processPaidInvoiceForRepresentative(env, INVOICE), { created: true })
  const second = await processPaidInvoiceForRepresentative(env, INVOICE)
  assert.equal(second.created, false)
  assert.equal(second.reason, 'duplicate_invoice')
  const rows = sqlite.prepare('SELECT COUNT(*) AS n FROM representative_commissions').get() as { n: number }
  assert.equal(Number(rows.n), 1)
})

test('admin disable/enable flips only the portal — the account is never suspended', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, { id: 'pro-1', role: 'pro', email: 'pro1@example.com' })
  const portal = await ensureAffiliatePortal(db, 'pro-1')
  assert.ok(portal)

  assert.equal(await disableRepresentativeIfActive(db, 'pro-1'), 'changed')
  let rep = await getRepresentativeByUserId(db, 'pro-1')
  assert.equal(rep?.status, 'disabled')
  let user = sqlite.prepare('SELECT status FROM users WHERE id = ?').get('pro-1') as { status: string }
  assert.equal(user.status, 'active', 'the regular Pro account must stay active')

  assert.equal(await disableRepresentativeIfActive(db, 'pro-1'), 'conflict')

  assert.equal(await enableRepresentativeIfDisabled(db, 'pro-1'), 'changed')
  rep = await getRepresentativeByUserId(db, 'pro-1')
  assert.equal(rep?.status, 'active')
  user = sqlite.prepare('SELECT status FROM users WHERE id = ?').get('pro-1') as { status: string }
  assert.equal(user.status, 'active')

  assert.equal(await enableRepresentativeIfDisabled(db, 'pro-1'), 'conflict')
  assert.equal(await disableRepresentativeIfActive(db, 'nobody'), 'missing')
  assert.equal(await enableRepresentativeIfDisabled(db, 'nobody'), 'missing')
})

test('admin disable stops earning, re-enable restores it, legacy accounts stay unsuspended', async () => {
  const { sqlite, db } = openDb()
  const portal = await seedReferredPro(sqlite, db)
  const env = { DB: db } as unknown as Env

  assert.equal(await disableRepresentativeIfActive(db, portal.user_id), 'changed')
  const blocked = await processPaidInvoiceForRepresentative(env, INVOICE)
  assert.equal(blocked.created, false)
  assert.equal(blocked.reason, 'representative_disabled')

  assert.equal(await enableRepresentativeIfDisabled(db, portal.user_id), 'changed')
  assert.deepEqual(await processPaidInvoiceForRepresentative(env, INVOICE), { created: true })

  // Legacy representative-owned portal: same portal-only behavior, and the
  // representative account row is NOT suspended by disabling affiliates.
  seedUser(sqlite, { id: 'rep-7', role: 'representative', email: 'rep7@example.com' })
  await insertRepresentative(db, 'rep-7', 'REP77777')
  assert.equal(await disableRepresentativeIfActive(db, 'rep-7'), 'changed')
  const repUser = sqlite.prepare('SELECT status FROM users WHERE id = ?').get('rep-7') as { status: string }
  assert.equal(repUser.status, 'active')
  assert.equal(await enableRepresentativeIfDisabled(db, 'rep-7'), 'changed')
})

test('a disabled portal earns nothing, and neither does a suspended owner', async () => {
  {
    const { sqlite, db } = openDb()
    const portal = await seedReferredPro(sqlite, db)
    sqlite.prepare(`UPDATE representatives SET status = 'disabled' WHERE user_id = ?`).run(portal.user_id)
    const env = { DB: db } as unknown as Env
    const result = await processPaidInvoiceForRepresentative(env, INVOICE)
    assert.equal(result.created, false)
    assert.equal(result.reason, 'representative_disabled')
  }
  {
    const { sqlite, db } = openDb()
    await seedReferredPro(sqlite, db, 'suspended')
    const env = { DB: db } as unknown as Env
    const result = await processPaidInvoiceForRepresentative(env, INVOICE)
    assert.equal(result.created, false)
    assert.equal(result.reason, 'representative_disabled')
  }
})
