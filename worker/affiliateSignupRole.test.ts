import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  attributeSignupToRepresentative,
  getRepresentativeByCode,
} from './db/queries'
import {
  authoritativeSignupReferralCode,
  signupRoleForAffiliateReferral,
} from './services/affiliateSignupRole'
import { signupLinkSearch } from './services/representative'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel: string) {
  return readFileSync(path.join(root, rel), 'utf8')
}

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
  }
}

/** Same two branches password signup uses after the role is chosen. */
async function applySignupReferrals(
  db: D1Database,
  userId: string,
  role: string,
  representativeCode: string | null | undefined,
  referralCode: string | null | undefined,
  cookieCode: string,
) {
  if (role === 'admin' || role === 'representative') return
  const fromBody = String(representativeCode || referralCode || '').trim()
  const code = fromBody || cookieCode
  if (!code) return
  const rep = await getRepresentativeByCode(db, code)
  if (!rep || rep.status !== 'active' || rep.user_status !== 'active') return
  await attributeSignupToRepresentative(db, {
    representativeId: rep.user_id,
    userId,
    referralCode: rep.referral_code,
    role: role as 'homeowner',
  })
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      full_name TEXT,
      email TEXT,
      status TEXT,
      deleted_at TEXT
    );
    CREATE TABLE representatives (
      user_id TEXT,
      referral_code TEXT,
      status TEXT
    );
  `)
  sqlite.prepare(
    `INSERT INTO users (id, full_name, email, status) VALUES ('rep-1', 'Ada', 'ada@example.com', 'active')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-1', 'REPCODE1', 'active')`,
  ).run()
  return d1(sqlite)
}

test('a valid affiliate referral forces Pro and ignores a different requested role', async () => {
  const db = openDb()
  for (const asked of ['homeowner', 'realtor', 'representative', 'pro']) {
    const role = await signupRoleForAffiliateReferral(db as unknown as D1Database, asked, ['repcode1'])
    assert.equal(role, 'pro', asked)
  }
})

test('invalid, disabled, and realtor-only codes keep the requested role', async () => {
  const db = openDb()
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, full_name TEXT, email TEXT, status TEXT, deleted_at TEXT
    );
    CREATE TABLE representatives (
      user_id TEXT, referral_code TEXT, status TEXT
    );
  `)
  sqlite.prepare(`INSERT INTO users (id, full_name, email, status) VALUES ('rep-2', 'Bea', 'bea@example.com', 'suspended')`).run()
  sqlite.prepare(`INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-2', 'REPDISABLED', 'active')`).run()
  sqlite.prepare(`INSERT INTO users (id, full_name, email, status) VALUES ('rep-3', 'Cam', 'cam@example.com', 'active')`).run()
  sqlite.prepare(`INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-3', 'REPOFF', 'disabled')`).run()
  const off = d1(sqlite)
  assert.equal(await signupRoleForAffiliateReferral(db as unknown as D1Database, 'homeowner', ['NOTACODE']), 'homeowner')
  assert.equal(await signupRoleForAffiliateReferral(db as unknown as D1Database, 'realtor', [null, '']), 'realtor')
  assert.equal(await signupRoleForAffiliateReferral(off as unknown as D1Database, 'homeowner', ['REPDISABLED']), 'homeowner')
  assert.equal(await signupRoleForAffiliateReferral(off as unknown as D1Database, 'realtor', ['REPOFF']), 'realtor')
})

test('signup redirect keeps the referral and selects Pro only for an active affiliate', () => {
  const forced = new URLSearchParams(signupLinkSearch('?ref=REPCODE1&role=homeowner', true))
  assert.equal(forced.get('ref'), 'REPCODE1')
  assert.equal(forced.get('role'), 'pro')
  assert.equal(forced.get('mode'), 'signup')

  const invalid = new URLSearchParams(signupLinkSearch('?ref=NOTACODE', false))
  assert.equal(invalid.get('ref'), 'NOTACODE')
  assert.equal(invalid.get('role'), null)
  assert.equal(invalid.get('mode'), 'signup')

  const plain = new URLSearchParams(signupLinkSearch('?role=realtor', false))
  assert.equal(plain.get('role'), 'realtor')
  assert.equal(plain.get('mode'), null)
})

test('password, Google, and Apple apply the Pro lock before creating the account', () => {
  const auth = read('worker/routes/auth.ts')
  const apple = read('worker/auth/appleAccount.ts')
  const register = auth.slice(auth.indexOf("authRouter.post('/register'"), auth.indexOf("authRouter.post('/check-email'"))
  assert.ok(register.indexOf('signupRoleForAffiliateReferral') < register.indexOf('await createUser'))
  assert.ok(register.indexOf('await createUser') < register.indexOf('markNewProSignupPaymentRequired'))
  assert.match(register, /maybeAttributeRepresentative/)

  const native = auth.slice(auth.indexOf("authRouter.post('/google/native'"), auth.indexOf("authRouter.get('/google', async"))
  assert.match(native, /if \(mode === 'signup'\)[\s\S]*signupRoleForAffiliateReferral/)
  assert.ok(native.indexOf('signupRoleForAffiliateReferral') < native.indexOf('await createUser'))

  const callback = auth.slice(auth.indexOf("authRouter.get('/google/callback'"), auth.indexOf("authRouter.post('/google/choose-role'"))
  assert.match(callback, /if \(mode === 'signup'\)[\s\S]*signupRoleForAffiliateReferral/)
  assert.ok(callback.indexOf('signupRoleForAffiliateReferral') < callback.indexOf('await createUser'))
  assert.match(callback, /maybeAttributeRepresentative/)

  assert.match(apple, /if \(mode === 'signup'\)[\s\S]*signupRoleForAffiliateReferral/)
  assert.ok(apple.indexOf('signupRoleForAffiliateReferral') < apple.indexOf('await createUser'))
  assert.match(apple, /attributeSignupToRepresentative/)
  assert.match(apple, /markNewProSignupPaymentRequired/)
  assert.doesNotMatch(apple, /signupRoleForAffiliateReferral[\s\S]{0,180}readRepCookie/)
})

function openReferralDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      full_name TEXT,
      email TEXT,
      status TEXT,
      deleted_at TEXT,
      role TEXT,
      referred_by_representative_id TEXT,
      updated_at TEXT
    );
    CREATE TABLE representatives (
      user_id TEXT,
      referral_code TEXT,
      status TEXT
    );
    CREATE TABLE referral_codes (
      id TEXT PRIMARY KEY,
      realtor_id TEXT,
      code TEXT
    );
    CREATE TABLE referrals (
      id TEXT PRIMARY KEY,
      realtor_id TEXT,
      referred_user_id TEXT,
      code_id TEXT,
      status TEXT,
      created_at TEXT
    );
    CREATE TABLE representative_referrals (
      id TEXT PRIMARY KEY,
      representative_id TEXT,
      referred_user_id TEXT,
      referral_code TEXT,
      referred_role TEXT
    );
  `)
  const insertUser = sqlite.prepare(
    `INSERT INTO users (id, full_name, email, status, role) VALUES (?, ?, ?, 'active', ?)`,
  )
  insertUser.run('rep-old', 'Old Affiliate', 'old@example.com', 'representative')
  insertUser.run('rep-new', 'New Affiliate', 'new@example.com', 'representative')
  insertUser.run('realtor-1', 'Jane Realtor', 'jane@example.com', 'realtor')
  sqlite.prepare(
    `INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-old', 'OLDREP', 'active')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-new', 'NEWREP', 'active')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO referral_codes (id, realtor_id, code) VALUES ('rc-1', 'realtor-1', 'jane-realtor')`,
  ).run()
  return { sqlite, db: d1(sqlite) as unknown as D1Database }
}

function addSignupUser(sqlite: DatabaseSync, id: string, role: string) {
  sqlite.prepare(
    `INSERT INTO users (id, full_name, email, status, role) VALUES (?, ?, ?, 'active', ?)`,
  ).run(id, 'New User', `${id}@example.com`, role)
}

test('a stale affiliate cookie does not override a current non-affiliate referral code', async () => {
  const { sqlite, db } = openReferralDb()
  addSignupUser(sqlite, 'ho-1', 'homeowner')
  const explicit = ['jane-realtor', 'jane-realtor']
  const role = await signupRoleForAffiliateReferral(db, 'homeowner', explicit, 'OLDREP')
  assert.equal(role, 'homeowner')
  assert.equal(authoritativeSignupReferralCode(explicit, 'OLDREP'), 'JANE-REALTOR')
  await applySignupReferrals(db, 'ho-1', role, 'jane-realtor', 'jane-realtor', 'OLDREP')

  // Referral Credits are removed: a non-affiliate code records nothing.
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM referrals`).get()?.n, 0)
  const tied = sqlite.prepare(
    `SELECT referred_by_representative_id FROM users WHERE id = 'ho-1'`,
  ).get() as { referred_by_representative_id: string | null }
  assert.equal(tied.referred_by_representative_id, null)
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM representative_referrals`).get()?.n, 0)
})

test('a current affiliate referral stays authoritative over a stale affiliate cookie', async () => {
  const { sqlite, db } = openReferralDb()
  addSignupUser(sqlite, 'pro-1', 'homeowner')
  const explicit = ['newrep', null]
  const role = await signupRoleForAffiliateReferral(db, 'homeowner', explicit, 'OLDREP')
  assert.equal(role, 'pro')
  assert.equal(authoritativeSignupReferralCode(explicit, 'OLDREP'), 'NEWREP')
  await applySignupReferrals(db, 'pro-1', role, 'newrep', null, 'OLDREP')

  const tied = sqlite.prepare(
    `SELECT referred_by_representative_id FROM users WHERE id = 'pro-1'`,
  ).get() as { referred_by_representative_id: string }
  assert.equal(tied.referred_by_representative_id, 'rep-new')
  const referral = sqlite.prepare(
    `SELECT representative_id, referral_code, referred_role FROM representative_referrals WHERE referred_user_id = 'pro-1'`,
  ).get() as { representative_id: string; referral_code: string; referred_role: string }
  assert.equal(referral.representative_id, 'rep-new')
  assert.equal(referral.referral_code, 'NEWREP')
  assert.equal(referral.referred_role, 'pro')
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM referrals`).get()?.n, 0)
})

test('a stale affiliate cookie still forces Pro when this signup submits no referral', async () => {
  const { sqlite, db } = openReferralDb()
  addSignupUser(sqlite, 'pro-cookie', 'homeowner')
  const role = await signupRoleForAffiliateReferral(db, 'homeowner', [null, ''], 'OLDREP')
  assert.equal(role, 'pro')
  assert.equal(authoritativeSignupReferralCode([null, ''], 'OLDREP'), 'OLDREP')
  await applySignupReferrals(db, 'pro-cookie', role, null, '', 'OLDREP')
  const tied = sqlite.prepare(
    `SELECT referred_by_representative_id FROM users WHERE id = 'pro-cookie'`,
  ).get() as { referred_by_representative_id: string }
  assert.equal(tied.referred_by_representative_id, 'rep-old')
  const referral = sqlite.prepare(
    `SELECT referral_code FROM representative_referrals WHERE referred_user_id = 'pro-cookie'`,
  ).get() as { referral_code: string }
  assert.equal(referral.referral_code, 'OLDREP')
})

test('an invalid or disabled submitted code does not fall back to a stale affiliate cookie', async () => {
  const { sqlite, db } = openReferralDb()
  sqlite.prepare(
    `INSERT INTO users (id, full_name, email, status, role) VALUES ('rep-off', 'Off', 'off@example.com', 'active', 'representative')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-off', 'REPOFF', 'disabled')`,
  ).run()
  assert.equal(
    await signupRoleForAffiliateReferral(db, 'realtor', ['NOTACODE'], 'OLDREP'),
    'realtor',
  )
  assert.equal(
    await signupRoleForAffiliateReferral(db, 'homeowner', ['REPOFF'], 'NEWREP'),
    'homeowner',
  )
  assert.equal(authoritativeSignupReferralCode(['NOTACODE'], 'OLDREP'), 'NOTACODE')
  addSignupUser(sqlite, 'keep-role', 'realtor')
  await applySignupReferrals(db, 'keep-role', 'realtor', 'NOTACODE', 'NOTACODE', 'OLDREP')
  const tied = sqlite.prepare(
    `SELECT referred_by_representative_id FROM users WHERE id = 'keep-role'`,
  ).get() as { referred_by_representative_id: string | null }
  assert.equal(tied.referred_by_representative_id, null)
})

test('signup with no referral keeps the requested role', async () => {
  const db = openDb()
  for (const asked of ['homeowner', 'pro', 'realtor', 'representative']) {
    assert.equal(await signupRoleForAffiliateReferral(db as unknown as D1Database, asked, [], null), asked)
    assert.equal(authoritativeSignupReferralCode([], null), '')
  }
})

test('a tampered role still cannot bypass an explicit active affiliate referral', async () => {
  const { db } = openReferralDb()
  for (const asked of ['homeowner', 'realtor', 'representative']) {
    const role = await signupRoleForAffiliateReferral(db, asked, ['newrep'], 'OLDREP')
    assert.equal(role, 'pro', asked)
  }
  assert.equal(authoritativeSignupReferralCode(['newrep'], 'OLDREP'), 'NEWREP')
})

test('password and Google pass the cookie separately, and login does not force Pro', () => {
  const auth = read('worker/routes/auth.ts')
  const register = auth.slice(auth.indexOf("authRouter.post('/register'"), auth.indexOf("authRouter.post('/check-email'"))
  assert.match(register, /signupRoleForAffiliateReferral\(c\.env\.DB, role, \[\s*body\.representative_code, body\.referral_code,\s*\], readRepCookie/)
  assert.doesNotMatch(register, /createReferralRecord|resolveReferrerByCode/)
  assert.match(register, /maybeAttributeRepresentative\(c\.env, c, user, body\.representative_code \|\| body\.referral_code\)/)

  const native = auth.slice(auth.indexOf("authRouter.post('/google/native'"), auth.indexOf("authRouter.get('/google', async"))
  assert.match(native, /signupRoleForAffiliateReferral\(c\.env\.DB, role, \[\s*body\.representative_code, body\.referral_code,\s*\], readRepCookie/)

  const callback = auth.slice(auth.indexOf("authRouter.get('/google/callback'"), auth.indexOf("authRouter.post('/google/choose-role'"))
  assert.match(callback, /signupRoleForAffiliateReferral\(c\.env\.DB, role, \[\s*refCode,\s*\], readRepCookie/)

  const attribute = auth.slice(auth.indexOf('async function maybeAttributeRepresentative'), auth.indexOf('function validPhone'))
  assert.match(attribute, /const code = fromBody \|\| fromCookie/)

  const login = auth.slice(auth.indexOf("authRouter.post('/login'"), auth.indexOf("authRouter.post('/2fa/send-login'"))
  assert.doesNotMatch(login, /signupRoleForAffiliateReferral/)
})
