// Annual Pro plan over Apple IAP: product mapping, membership landing, and
// the affiliate rule — $3 per eligible month, never $36 upfront. Harness
// mirrors appleNotifications.test.ts (test CA + in-memory D1).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createSign } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Env } from './types'
import { getSubscription, insertRepresentative } from './db/queries'
import { handleAppleNotification, planForProduct, type AppleConfig } from './services/appleNotifications'
import { monthsCoveredForPeriod } from './services/repCommission'
import { shouldCreateCommission } from './services/representative'
import { PLANS } from './services/stripe'

import { existsSync as fsExists, writeFileSync } from 'node:fs'
const OPENSSL = fsExists('/opt/homebrew/bin/openssl') ? '/opt/homebrew/bin/openssl' : 'openssl'
let opensslOk = true
try { execFileSync(OPENSSL, ['version'], { stdio: 'pipe' }) } catch { opensslOk = false }

function sh(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

type CaFixture = { rootSpkiB64: string; x5c: string[]; leafKeyPem: string }

function buildCa(): CaFixture {
  const dir = mkdtempSync(path.join(tmpdir(), 'assn-ca-'))
  const subj = (cn: string) => `/CN=${cn}`
  sh(OPENSSL, ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', 'root.key'], dir)
  sh(OPENSSL, ['req', '-new', '-x509', '-key', 'root.key', '-out', 'root.crt', '-days', '3650',
    '-subj', subj('Phase2 Test Root'), '-addext', 'basicConstraints=critical,CA:TRUE'], dir)
  sh(OPENSSL, ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', 'int.key'], dir)
  sh(OPENSSL, ['req', '-new', '-key', 'int.key', '-out', 'int.csr', '-subj', subj('Phase2 Test Intermediate')], dir)
  writeFileSync(path.join(dir, 'int.ext'), 'basicConstraints=critical,CA:TRUE,pathlen:0\n')
  sh(OPENSSL, ['x509', '-req', '-in', 'int.csr', '-CA', 'root.crt', '-CAkey', 'root.key',
    '-CAcreateserial', '-out', 'int.crt', '-days', '1825', '-extfile', 'int.ext'], dir)
  sh(OPENSSL, ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', 'leaf.key'], dir)
  sh(OPENSSL, ['req', '-new', '-key', 'leaf.key', '-out', 'leaf.csr', '-subj', subj('Phase2 Test Leaf')], dir)
  sh(OPENSSL, ['x509', '-req', '-in', 'leaf.csr', '-CA', 'int.crt', '-CAkey', 'int.key',
    '-CAcreateserial', '-out', 'leaf.crt', '-days', '365'], dir)
  const x5c = ['leaf.crt', 'int.crt', 'root.crt'].map((crt) => {
    const der = execFileSync(OPENSSL, ['x509', '-in', crt, '-outform', 'DER'], { cwd: dir })
    return Buffer.from(der).toString('base64')
  })
  const spkiPemText = execFileSync(OPENSSL, ['x509', '-in', 'root.crt', '-pubkey', '-noout'], { cwd: dir }).toString()
  const rootSpkiB64 = spkiPemText.replace(/-----BEGIN PUBLIC KEY-----/, '')
    .replace(/-----END PUBLIC KEY-----/, '').replace(/\s+/g, '')
  return { rootSpkiB64, x5c, leafKeyPem: readFileSync(path.join(dir, 'leaf.key'), 'utf8') }
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url')
}

function signJws(ca: CaFixture, payload: unknown): string {
  const header = { alg: 'ES256', typ: 'JWT', x5c: ca.x5c }
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const signer = createSign('SHA256')
  signer.update(input)
  const sig = signer.sign({ key: ca.leafKeyPem, dsaEncoding: 'ieee-p1363' })
  return `${input}.${Buffer.from(sig).toString('base64url')}`
}

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql)
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async run() { const r = stmt.run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all<T>() { return { results: stmt.all(...args) as T[] } },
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
  status TEXT NOT NULL, billing_period_start TEXT, billing_period_end TEXT, failed_reason TEXT,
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

const PRO_ID = '11111111-2222-3333-4444-555555555555'
const YEAR_MS = { purchase: Date.UTC(2027, 0, 1), expires: Date.UTC(2028, 0, 1) }

async function seededEnv() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  const db = d1(sqlite)
  sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)').run('owner-hw', 'homeowner', 'hw@example.com', 'Owner')
  await insertRepresentative(db, 'owner-hw', 'REPOWN01')
  sqlite.prepare('INSERT INTO users (id, role, email, full_name, referred_by_representative_id) VALUES (?, ?, ?, ?, ?)').run(PRO_ID, 'pro', 'pro@example.com', 'Pro', 'owner-hw')
  const ca = buildCa()
  const env = {
    DB: db,
    APPLE_BUNDLE_ID: 'com.workinpros.app',
    APPLE_ROOT_SPKI_B64: ca.rootSpkiB64,
    APPLE_PRO_PRODUCT_ID: 'workinpros.pro.monthly',
    APPLE_PRO_ANNUAL_PRODUCT_ID: 'workinpros.pro.annual',
  } as unknown as Env
  return { sqlite, db, ca, env }
}

function notification(ca: CaFixture, type: string, txn: Record<string, unknown>, subtype?: string) {
  const signedTransactionInfo = signJws(ca, txn)
  return {
    signedPayload: signJws(ca, {
      notificationType: type,
      subtype,
      notificationUUID: 'test-uuid',
      data: { bundleId: 'com.workinpros.app', environment: 'Sandbox', signedTransactionInfo },
    }),
  }
}

function annualTxn(over: Record<string, unknown> = {}) {
  return {
    transactionId: 'tx-annual-1',
    originalTransactionId: 'orig-annual-1',
    productId: 'workinpros.pro.annual',
    purchaseDate: YEAR_MS.purchase,
    expiresDate: YEAR_MS.expires,
    price: 99990,
    currency: 'USD',
    appAccountToken: PRO_ID,
    ...over,
  }
}

test('annual plan catalog + product mapping + commission eligibility', () => {
  assert.equal(PLANS.pro_annual.price_cents, 9999)
  assert.equal(PLANS.pro_annual.interval, 'year')

  const cfg: AppleConfig = {
    bundleId: 'com.workinpros.app', roots: [], environment: null,
    proProductId: 'com.workinpros.app.pro.monthly', proAnnualProductId: 'com.workinpros.app.pro.annual',
    realtorProductId: 'com.workinpros.app.realtor.annual',
  }
  assert.equal(planForProduct('com.workinpros.app.pro.annual', cfg), 'pro_annual')
  assert.equal(planForProduct('com.workinpros.app.pro.monthly', cfg), 'pro_monthly')
  assert.equal(planForProduct('com.workinpros.app.realtor.annual', cfg), 'realtor_monthly')
  assert.equal(planForProduct('com.workinpros.app.other', cfg), null)

  const bare: AppleConfig = { bundleId: 'com.workinpros.app', roots: [], environment: null, proProductId: null, proAnnualProductId: null, realtorProductId: null }
  assert.equal(planForProduct('x.pro.annual', bare), 'pro_annual')
  assert.equal(planForProduct('x.pro.monthly', bare), 'pro_monthly')
  // The realtor SKU contains 'annual' but must never fall into the pro plan.
  assert.equal(planForProduct('com.workinpros.app.realtor.annual', bare), 'realtor_monthly')

  const base = {
    invoiceId: 'in_x', alreadyCommissioned: false, representativeId: 'rep-1',
    representativeActive: true, referredRole: 'pro', complimentary: false,
    invoicePaidCents: 9999, commissionCents: 300,
  }
  assert.equal(shouldCreateCommission({ ...base, plan: 'pro_annual' }).ok, true)
  assert.equal(shouldCreateCommission({ ...base, plan: 'pro_monthly' }).ok, true)
  assert.equal(shouldCreateCommission({ ...base, plan: 'homeowner_plus' }).ok, false)
})

test('monthsCoveredForPeriod: monthly 1, annual 12, quarterly 3, missing 1', () => {
  assert.equal(monthsCoveredForPeriod('2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'), 1)
  assert.equal(monthsCoveredForPeriod('2027-01-01T00:00:00.000Z', '2028-01-01T00:00:00.000Z'), 12)
  assert.equal(monthsCoveredForPeriod('2027-01-01T00:00:00.000Z', '2027-04-01T00:00:00.000Z'), 3)
  assert.equal(monthsCoveredForPeriod(null, null), 1)
  assert.equal(monthsCoveredForPeriod('2027-01-01T00:00:00.000Z', null), 1)
})

test('annual SUBSCRIBED: pro_annual membership + 12 monthly $3 commissions, refund reverses all', { skip: !opensslOk && 'openssl unavailable' }, async () => {
  const { sqlite, db, ca, env } = await seededEnv()
  const res = await handleAppleNotification(env, notification(ca, 'SUBSCRIBED', annualTxn()))
  assert.equal(res.handled, true)
  assert.ok(res.actions?.includes('paid_period'))
  assert.ok(res.actions?.includes('commission_created'))

  const sub = await getSubscription(db, PRO_ID)
  assert.equal(sub.status, 'active')
  assert.equal(sub.plan, 'pro_annual')
  assert.equal(sub.source, 'apple')
  assert.equal(sub.external_id, 'orig-annual-1')

  const rows = sqlite.prepare('SELECT * FROM representative_commissions ORDER BY billing_period_start').all() as any[]
  assert.equal(rows.length, 12)
  assert.ok(rows.every((r) => r.amount_cents === 300))
  assert.equal(rows.reduce((n, r) => n + r.amount_cents, 0), 3600)
  assert.equal(rows[0].stripe_invoice_id, 'apple:tx-annual-1')
  assert.equal(rows[1].stripe_invoice_id, 'apple:tx-annual-1#m2')
  assert.equal(rows[11].stripe_invoice_id, 'apple:tx-annual-1#m12')
  assert.ok(String(rows[0].billing_period_start).startsWith('2027-01-01'))
  assert.ok(String(rows[11].billing_period_start).startsWith('2027-12-01'))
  assert.ok(String(rows[11].billing_period_end).startsWith('2028-01-01'))
  // Holds stagger monthly: 12 distinct release dates, first a month after purchase.
  const releases = new Set(rows.map((r) => r.release_at))
  assert.equal(releases.size, 12)
  assert.ok(String(rows[0].release_at).startsWith('2027-01-31'))
  assert.ok(String(rows[11].release_at).startsWith('2027-12'))

  // Replay: no duplicate membership period, no duplicate commissions.
  const replay = await handleAppleNotification(env, notification(ca, 'SUBSCRIBED', annualTxn()))
  assert.ok(replay.actions?.includes('duplicate_payment'))
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_commissions').get() as any).n, 12)

  // Refund of the annual purchase reverses every monthly slice.
  const refund = await handleAppleNotification(env, notification(ca, 'REFUND', annualTxn()))
  assert.ok(refund.actions?.includes('commission_reversed'))
  const after = sqlite.prepare('SELECT status FROM representative_commissions').all() as any[]
  assert.equal(after.length, 12)
  assert.ok(after.every((r) => r.status === 'reversed' || r.status === 'canceled'))
})
