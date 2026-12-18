import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import {
  RETIRED_PASSWORD_HASH,
  RETIRED_PASSWORD_SALT,
  adminAccountManagementDetail,
  adminSearchAccounts,
  buildAdminRetireStatements,
  getUserById,
  listUsersByEmail,
  retireAdminAccount,
} from './db/queries'
import { adminRouter } from './routes/admin'

const migrationsDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'db/migrations')
const FUTURE = '2099-01-01T00:00:00.000Z'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async first<T>() {
              return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null
            },
            async all<T>() {
              return { results: sqlite.prepare(sql).all(...args) as T[] }
            },
            async run() {
              const info = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(info.changes ?? 0) } }
            },
          }
        },
      }
    },
    async batch(stmts: Array<{ run: () => Promise<{ meta?: { changes?: number } }> }>) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const results = []
        for (const stmt of stmts) results.push(await stmt.run())
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        try { sqlite.exec('ROLLBACK') } catch { /* the failed statement already aborted the transaction */ }
        throw err
      }
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = OFF')
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(migrationsDir, file), 'utf8'))
  }
  sqlite.exec('PRAGMA foreign_keys = ON')
  return { sqlite, db: d1(sqlite) }
}

function one<T>(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]): T | undefined {
  return sqlite.prepare(sql).get(...args) as T | undefined
}

async function addUser(sqlite: DatabaseSync, spec: {
  id: string
  role: string
  email: string
  name?: string
  flag?: number
  apple?: string | null
  customer?: string | null
}) {
  sqlite.prepare(
    `INSERT INTO users (
      id, role, email, password_hash, password_salt, full_name, status, auth_provider,
      apple_sub, stripe_customer_id, pro_signup_payment_required
    ) VALUES (?, ?, ?, 'real-hash', 'real-salt', ?, 'active', 'password', ?, ?, ?)`,
  ).run(
    spec.id,
    spec.role,
    spec.email,
    spec.name ?? spec.email,
    spec.apple ?? null,
    spec.customer ?? null,
    spec.flag ?? 0,
  )
  const token = `tok_${spec.id}`
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run(`sess_${spec.id}`, spec.id, await hashToken(token), FUTURE)
  return token
}

async function call(
  pathName: string,
  token: string | null,
  env: object,
  init: RequestInit = {},
) {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await adminRouter.request(pathName, { ...init, headers }, env)
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
}

test('retirement statements keep financial rows and do not call Stripe or R2', () => {
  const sql = buildAdminRetireStatements({
    userId: 'pro-1',
    actorId: 'admin-1',
    actionId: 'act-1',
    now: FUTURE,
    tables: new Set([
      'sessions', 'email_tokens', 'twofa_codes', 'push_devices', 'temp_logins',
      'signup_codes', 'signup_code_claims', 'oauth_role_tickets', 'representatives', 'admin_actions', 'users',
    ]),
  }).map((step) => step.sql).join('\n')
  assert.match(sql, /DELETE FROM sessions/)
  assert.match(sql, /DELETE FROM email_tokens/)
  assert.match(sql, /DELETE FROM oauth_role_tickets/)
  assert.match(sql, /role != 'admin'/)
  assert.doesNotMatch(sql, /DELETE FROM subscriptions|DELETE FROM representative_commissions|DELETE FROM billing_events|DELETE FROM admin_actions|DELETE FROM users/)
  assert.doesNotMatch(sql, /pro_signup_payment_required|stripe_customer_id|stripe\.com|r2/i)
})

test('only an admin with user permission can search and retire an account', async () => {
  const { sqlite, db } = openDb()
  const env = { DB: db, WORKER_ENV: 'local' }
  const adminToken = await addUser(sqlite, { id: 'admin-actor', role: 'admin', email: 'admin@example.com', name: 'Ada Admin' })
  const limitedToken = await addUser(sqlite, { id: 'admin-limited', role: 'admin', email: 'limited@example.com', name: 'Limited Admin' })
  await addUser(sqlite, { id: 'admin-other', role: 'admin', email: 'other-admin@example.com', name: 'Other Admin' })
  const homeToken = await addUser(sqlite, { id: 'ho-1', role: 'homeowner', email: 'home@example.com', name: 'Home Owner' })
  const proToken = await addUser(sqlite, { id: 'pro-1', role: 'pro', email: 'pat.pro@example.com', name: 'Pat Pro', flag: 1, apple: 'apple-sub-1', customer: 'cus_old' })
  await addUser(sqlite, { id: 'rep-1', role: 'representative', email: 'rep@example.com', name: 'Rita Rep' })
  sqlite.prepare(
    `INSERT INTO admin_permissions (user_id, title, permissions, is_owner) VALUES (?, 'Staff', ?, 0)`,
  ).run('admin-actor', JSON.stringify(['users']))
  sqlite.prepare(
    `INSERT INTO admin_permissions (user_id, title, permissions, is_owner) VALUES (?, 'Staff', ?, 0)`,
  ).run('admin-limited', JSON.stringify(['reports']))
  sqlite.prepare(
    `INSERT INTO email_tokens (id, user_id, token_hash, purpose, expires_at) VALUES ('tok-reset', 'pro-1', 'reset-hash', 'reset', ?)`,
  ).run(FUTURE)
  sqlite.prepare(
    `INSERT INTO twofa_codes (id, user_id, code_hash, purpose, expires_at) VALUES ('twofa-1', 'pro-1', 'code-hash', 'login', ?)`,
  ).run(FUTURE)
  sqlite.prepare(
    `INSERT INTO signup_codes (id, email, code_hash, token_hash, expires_at) VALUES ('code-1', 'pat.pro@example.com', 'c', 't', ?)`,
  ).run(FUTURE)
  sqlite.prepare(
    `INSERT INTO signup_code_claims (email, claimed_at) VALUES ('pat.pro@example.com', 1), ('keep@example.com', 1)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO oauth_role_tickets (id, token_hash, provider, email_hash, accounts_json, expires_at)
     VALUES ('ticket-pro', 'th-pro', 'google', 'eh', '{"pro":"pro-1"}', ?),
            ('ticket-other', 'th-other', 'google', 'eh2', '{"homeowner":"ho-1"}', ?)`,
  ).run(FUTURE, FUTURE)
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end)
     VALUES ('sub-1', 'pro-1', 'pro_monthly', 'cus_old', 'sub_old', 'active', ?)`,
  ).run(FUTURE)
  sqlite.prepare(
    `INSERT INTO representative_commissions (
      id, representative_id, service_provider_id, stripe_invoice_id, amount_cents, platform_amount_cents, status
    ) VALUES ('com-1', 'rep-1', 'pro-1', 'in_old', 1500, 500, 'pending')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO billing_events (id, user_id, stripe_event_id, type, amount_cents, payload)
     VALUES ('bill-1', 'pro-1', 'evt_old', 'invoice.paid', 1500, '{"secret":"card"}')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status)
     VALUES ('book-1', 'quote', 'quote-1', 'ho-1', 'pro-1', 'confirmed')`,
  ).run()

  assert.equal((await call('/accounts', null, env)).status, 401)
  assert.equal((await call('/accounts', homeToken, env)).status, 403)
  assert.equal((await call('/accounts', limitedToken, env)).status, 403)
  assert.equal((await call('/accounts/pro-1/retire', homeToken, env, {
    method: 'POST', body: JSON.stringify({ confirm_id: 'pro-1' }),
  })).status, 403)
  assert.equal((await call('/accounts/nope', adminToken, env)).status, 404)
  assert.equal((await call('/accounts/not valid', adminToken, env)).status, 400)

  const found = await call('/accounts?q=Pat%20Pro&role=pro&status=active', adminToken, env)
  assert.equal(found.status, 200)
  const accounts = found.body.accounts as Array<{ id: string; email: string }>
  assert.equal(accounts.some((row) => row.id === 'pro-1' && row.email === 'pat.pro@example.com'), true)
  assert.equal(JSON.stringify(found.body).includes('cus_old'), false)
  assert.equal(JSON.stringify(found.body).includes('real-hash'), false)

  const detail = await call('/accounts/pro-1', adminToken, env)
  assert.equal(detail.status, 200)
  const account = detail.body.account as { warnings: string[]; eligible: boolean; subscription: { status: string } }
  assert.equal(account.eligible, true)
  assert.equal(account.subscription.status, 'active')
  assert.equal(account.warnings.some((warning) => /does not cancel Stripe billing/.test(warning)), true)
  assert.equal(JSON.stringify(detail.body).includes('cus_old'), false)
  assert.equal(JSON.stringify(detail.body).includes('sub_old'), false)
  assert.equal(JSON.stringify(detail.body).includes('card'), false)

  const unconfirmed = await call('/accounts/pro-1/retire', adminToken, env, {
    method: 'POST', body: JSON.stringify({}),
  })
  assert.equal(unconfirmed.status, 400)
  const self = await call('/accounts/admin-actor/retire', adminToken, env, {
    method: 'POST', body: JSON.stringify({ confirm_id: 'admin-actor' }),
  })
  assert.equal(self.status, 403)
  const otherAdmin = await call('/accounts/admin-other/retire', adminToken, env, {
    method: 'POST', body: JSON.stringify({ confirm_id: 'admin-other' }),
  })
  assert.equal(otherAdmin.status, 403)

  const retired = await call('/accounts/pro-1/retire', adminToken, env, {
    method: 'POST', body: JSON.stringify({ confirm_id: 'pro-1' }),
  })
  assert.equal(retired.status, 200)
  assert.equal(retired.body.already_retired, false)
  assert.equal(retired.body.stripe_changed, false)
  assert.equal(retired.body.r2_deleted, false)

  assert.equal(await getUserById(db as never, 'pro-1'), null)
  assert.deepEqual(await listUsersByEmail(db as never, 'pat.pro@example.com'), [])
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'pro-1'`)?.n, 0)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM email_tokens WHERE user_id = 'pro-1'`)?.n, 0)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM twofa_codes WHERE user_id = 'pro-1'`)?.n, 0)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM signup_codes WHERE lower(email) = 'pat.pro@example.com'`)?.n, 0)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM signup_code_claims WHERE email = 'pat.pro@example.com'`)?.n, 0)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM signup_code_claims WHERE email = 'keep@example.com'`)?.n, 1)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM oauth_role_tickets WHERE id = 'ticket-pro'`)?.n, 0)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM oauth_role_tickets WHERE id = 'ticket-other'`)?.n, 1)
  const tomb = one<{ email: string; password_hash: string; password_salt: string; apple_sub: string | null; stripe_customer_id: string; flag: number; auth_provider: string }>(
    sqlite,
    `SELECT email, password_hash, password_salt, apple_sub, stripe_customer_id, pro_signup_payment_required AS flag, auth_provider FROM users WHERE id = 'pro-1'`,
  )
  assert.equal(tomb?.email, 'retired+pro-1@accounts.invalid')
  assert.equal(tomb?.password_hash, RETIRED_PASSWORD_HASH)
  assert.equal(tomb?.password_salt, RETIRED_PASSWORD_SALT)
  assert.equal(tomb?.apple_sub, null)
  assert.equal(tomb?.stripe_customer_id, 'cus_old')
  assert.equal(tomb?.flag, 1)
  assert.equal(tomb?.auth_provider, 'retired')
  const sub = one<{ stripe_subscription_id: string; status: string }>(sqlite, `SELECT stripe_subscription_id, status FROM subscriptions WHERE user_id = 'pro-1'`)
  assert.equal(sub?.stripe_subscription_id, 'sub_old')
  assert.equal(sub?.status, 'active')
  const commission = one<{ amount_cents: number; stripe_invoice_id: string }>(sqlite, `SELECT amount_cents, stripe_invoice_id FROM representative_commissions WHERE id = 'com-1'`)
  assert.equal(commission?.amount_cents, 1500)
  assert.equal(commission?.stripe_invoice_id, 'in_old')
  const payload = one<{ payload: string }>(sqlite, `SELECT payload FROM billing_events WHERE id = 'bill-1'`)
  assert.equal(payload?.payload, '{"secret":"card"}')
  assert.equal(one<{ status: string }>(sqlite, `SELECT status FROM bookings WHERE id = 'book-1'`)?.status, 'confirmed')
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM admin_actions WHERE action = 'retire_account' AND target_id = 'pro-1' AND admin_id = 'admin-actor'`)?.n, 1)
  assert.equal(one<{ email: string }>(sqlite, `SELECT email FROM users WHERE id = 'admin-other'`)?.email, 'other-admin@example.com')

  const oldSession = await call('/accounts', proToken, env)
  assert.equal(oldSession.status, 401)

  sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, pro_signup_payment_required)
     VALUES ('pro-new', 'pro', 'pat.pro@example.com', 'fresh-hash', 'fresh-salt', 'New Pat', 'active', 0)`,
  ).run()
  const live = await listUsersByEmail(db as never, 'pat.pro@example.com')
  assert.deepEqual(live.map((row) => row.id), ['pro-new'])
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = 'pro-new'`)?.n, 0)
  assert.throws(() => sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt) VALUES ('pro-dup', 'pro', 'pat.pro@example.com', 'h', 's')`,
  ).run())

  const again = await call('/accounts/pro-1/retire', adminToken, env, {
    method: 'POST', body: JSON.stringify({ confirm_id: 'pro-1' }),
  })
  assert.equal(again.status, 200)
  assert.equal(again.body.already_retired, true)
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM admin_actions WHERE action = 'retire_account' AND target_id = 'pro-1'`)?.n, 1)
  assert.equal(one<{ stripe_subscription_id: string }>(sqlite, `SELECT stripe_subscription_id FROM subscriptions WHERE id = 'sub-1'`)?.stripe_subscription_id, 'sub_old')
  assert.equal(one<{ email: string }>(sqlite, `SELECT email FROM users WHERE id = 'pro-new'`)?.email, 'pat.pro@example.com')

  const byId = await adminSearchAccounts(db as never, 'admin-actor', { q: 'pro-1' })
  assert.equal(byId.some((row) => row.id === 'pro-1' && row.display_status === 'retired' && row.eligible === false), true)
  const summary = await adminAccountManagementDetail(db as never, 'admin-actor', 'pro-1')
  assert.equal('account' in summary ? summary.account?.block_reason : '', 'This account is already retired.')
})

test('a failed retirement rolls back and leaves the account unchanged', async () => {
  const { sqlite, db } = openDb()
  await addUser(sqlite, { id: 'admin-actor', role: 'admin', email: 'admin@example.com' })
  await addUser(sqlite, { id: 'pro-1', role: 'pro', email: 'pat.pro@example.com', name: 'Pat Pro', customer: 'cus_old' })
  sqlite.prepare(
    `INSERT INTO admin_permissions (user_id, title, permissions, is_owner) VALUES ('admin-actor', 'Staff', '["users"]', 0)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status) VALUES ('sub-1', 'pro-1', 'pro_monthly', 'sub_old', 'active')`,
  ).run()
  sqlite.exec(`
    CREATE TRIGGER abort_retire BEFORE UPDATE OF email ON users
    WHEN NEW.email LIKE 'retired+%'
    BEGIN
      SELECT RAISE(ABORT, 'forced failure');
    END;
  `)
  await assert.rejects(() => retireAdminAccount(db as never, 'admin-actor', 'pro-1'))
  const row = one<{ email: string; password_hash: string }>(sqlite, `SELECT email, password_hash FROM users WHERE id = 'pro-1'`)
  assert.equal(row?.email, 'pat.pro@example.com')
  assert.equal(row?.password_hash, 'real-hash')
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'pro-1'`)?.n, 1)
  assert.equal(one<{ stripe_subscription_id: string }>(sqlite, `SELECT stripe_subscription_id FROM subscriptions WHERE id = 'sub-1'`)?.stripe_subscription_id, 'sub_old')
  assert.equal(one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM admin_actions WHERE action = 'retire_account'`)?.n, 0)
})

test('direct retirement rejects invalid ids, admins, and the current admin', async () => {
  const { sqlite, db } = openDb()
  await addUser(sqlite, { id: 'admin-actor', role: 'admin', email: 'admin@example.com' })
  await addUser(sqlite, { id: 'admin-other', role: 'admin', email: 'other@example.com' })
  assert.deepEqual(await retireAdminAccount(db as never, 'admin-actor', 'not a valid id'), { ok: false, error: 'invalid_id' })
  assert.deepEqual(await retireAdminAccount(db as never, 'admin-actor', 'missing-user'), { ok: false, error: 'not_found' })
  assert.deepEqual(await retireAdminAccount(db as never, 'admin-actor', 'admin-actor'), { ok: false, error: 'self' })
  assert.deepEqual(await retireAdminAccount(db as never, 'admin-actor', 'admin-other'), { ok: false, error: 'admin_protected' })
  assert.equal(one<{ email: string }>(sqlite, `SELECT email FROM users WHERE id = 'admin-other'`)?.email, 'other@example.com')
})
