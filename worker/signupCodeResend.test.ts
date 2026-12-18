import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { authRouter } from './routes/auth'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel: string) {
  return readFileSync(path.join(root, rel), 'utf8')
}

type Mail = { to: string; subject: string; text: string }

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
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const results = []
      for (const stmt of stmts) results.push(await stmt.run())
      return results
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT,
      deleted_at TEXT,
      created_at TEXT
    );
    CREATE TABLE app_config (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE security_events (
      id TEXT PRIMARY KEY,
      kind TEXT,
      ip TEXT,
      email TEXT,
      user_id TEXT,
      path TEXT,
      detail TEXT
    );
    CREATE TABLE signup_codes (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      consumed_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE signup_code_claims (
      email TEXT PRIMARY KEY,
      claimed_at INTEGER NOT NULL
    );
    CREATE TABLE rate_limit_buckets (
      id TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at INTEGER NOT NULL
    );
  `)
  return { sqlite, db: d1(sqlite) }
}

function codeFrom(mail: Mail): string {
  const match = mail.text.match(/verification code is: (\d{6})/)
  assert.ok(match, 'verification email should carry the code')
  return match![1]
}

function hidesCode(body: unknown, code: string) {
  const json = JSON.stringify(body)
  assert.equal(json.includes(code), false)
  assert.equal(json.includes('verification code is'), false)
}

let ipSeq = 20

function nextIp() {
  ipSeq += 1
  return `203.0.113.${ipSeq}`
}

async function postCode(
  db: unknown,
  emails: Mail[],
  pathName: string,
  body: Record<string, unknown>,
  ip: string,
  opts?: { failSend?: boolean },
) {
  const started = Date.now()
  const res = await authRouter.request(pathName, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify(body),
  }, {
    WORKER_ENV: 'local',
    DB: db,
    EMAIL_FROM: 'noreply@workinpros.com',
    EMAIL: {
      async send(msg: Mail) {
        emails.push({ to: msg.to, subject: msg.subject, text: msg.text })
        if (opts?.failSend) throw new Error('smtp down')
        return { messageId: 'test-message' }
      },
    },
  } as any)
  const json = await res.json() as Record<string, unknown>
  return { status: res.status, body: json, ms: Date.now() - started }
}

test('a signup code verifies, and resend replaces it without returning the code', async () => {
  const { sqlite, db } = openDb()
  const emails: Mail[] = []
  const email = 'owner@example.com'
  const ip = nextIp()

  const first = await postCode(db, emails, '/send-signup-code', { email }, ip)
  assert.equal(first.status, 200)
  assert.equal(first.body.ok, true)
  assert.equal(first.body.sent_to, 'o•••@example.com')
  assert.equal(emails.length, 1)
  const original = codeFrom(emails[0])
  hidesCode(first.body, original)

  const verified = await postCode(db, emails, '/verify-signup-code', { email, code: original }, nextIp())
  assert.equal(verified.status, 200)
  assert.equal(verified.body.ok, true)
  assert.equal(typeof verified.body.signup_token, 'string')
  assert.equal(String(verified.body.signup_token).length > 20, true)
  hidesCode(verified.body, original)

  sqlite.prepare(`DELETE FROM signup_codes`).run()
  emails.length = 0
  const again = await postCode(db, emails, '/send-signup-code', { email: 'pro@example.com' }, nextIp())
  assert.equal(again.status, 200)
  const stale = codeFrom(emails[0])
  sqlite.prepare(`UPDATE signup_code_claims SET claimed_at = ?`).run(Date.now() - 120_000)

  const resent = await postCode(db, emails, '/send-signup-code', { email: 'pro@example.com' }, nextIp())
  assert.equal(resent.status, 200)
  assert.equal(resent.body.ok, true)
  assert.equal(resent.body.throttled, undefined)
  assert.equal(emails.length, 2)
  const fresh = codeFrom(emails[1])
  assert.notEqual(fresh, stale)
  hidesCode(resent.body, fresh)
  hidesCode(resent.body, stale)

  const oldConsumed = sqlite.prepare(
    `SELECT consumed_at FROM signup_codes WHERE code_hash = ?`,
  ).get(await hashToken(stale)) as { consumed_at: string | null }
  assert.ok(oldConsumed.consumed_at)

  const oldAttempt = await postCode(db, emails, '/verify-signup-code', { email: 'pro@example.com', code: stale }, nextIp())
  assert.equal(oldAttempt.status, 401)
  hidesCode(oldAttempt.body, fresh)

  const newAttempt = await postCode(db, emails, '/verify-signup-code', { email: 'pro@example.com', code: fresh }, nextIp())
  assert.equal(newAttempt.status, 200)
  assert.equal(typeof newAttempt.body.signup_token, 'string')
  hidesCode(newAttempt.body, fresh)

  sqlite.prepare(`UPDATE signup_codes SET expires_at = ? WHERE consumed_at IS NULL`).run('2000-01-01T00:00:00.000Z')
  const expired = await postCode(db, emails, '/verify-signup-code', { email: 'pro@example.com', code: fresh }, nextIp())
  assert.equal(expired.status, 400)
  assert.match(String(expired.body.error), /expired/i)
  hidesCode(expired.body, fresh)
})

test('a resend inside the cooldown keeps the current code and does not send another email', async () => {
  const { db } = openDb()
  const emails: Mail[] = []
  const email = 'wait@example.com'
  const ip = nextIp()
  const first = await postCode(db, emails, '/send-signup-code', { email }, ip)
  assert.equal(first.status, 200)
  const code = codeFrom(emails[0])

  const again = await postCode(db, emails, '/send-signup-code', { email }, nextIp())
  assert.equal(again.status, 200)
  assert.equal(again.body.throttled, true)
  assert.equal(typeof again.body.retry_after, 'number')
  assert.equal(Number(again.body.retry_after) > 0, true)
  assert.equal(emails.length, 1)
  hidesCode(again.body, code)

  const verified = await postCode(db, emails, '/verify-signup-code', { email, code }, nextIp())
  assert.equal(verified.status, 200)
})

test('rapid resend clicks hit the existing signup-code rate limit', async () => {
  const { db } = openDb()
  const emails: Mail[] = []
  const email = 'rapid@example.com'
  const ip = nextIp()
  const first = await postCode(db, emails, '/send-signup-code', { email }, ip)
  assert.equal(first.status, 200)
  const code = codeFrom(emails[0])

  for (let n = 0; n < 4; n++) {
    const again = await postCode(db, emails, '/send-signup-code', { email }, ip)
    assert.equal(again.status, 200)
    assert.equal(again.body.throttled, true)
    hidesCode(again.body, code)
  }
  assert.equal(emails.length, 1)

  const blocked = await postCode(db, emails, '/send-signup-code', { email }, ip)
  assert.equal(blocked.status, 429)
  assert.match(String(blocked.body.error), /too many requests/i)
  hidesCode(blocked.body, code)
  assert.equal(emails.length, 1)
})

test('resend uses the same response for an address that already has an account', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare(
    `INSERT INTO users (id, email, created_at) VALUES ('user-1', 'known@example.com', '2026-01-01T00:00:00.000Z')`,
  ).run()
  const emails: Mail[] = []
  const known = await postCode(db, emails, '/send-signup-code', { email: 'Known@Example.com' }, nextIp())
  const fresh = await postCode(db, emails, '/send-signup-code', { email: 'brand-new@example.com' }, nextIp())
  assert.equal(known.status, 200)
  assert.equal(fresh.status, 200)
  assert.equal(known.body.ok, true)
  assert.equal(fresh.body.ok, true)
  assert.deepEqual(Object.keys(known.body).sort(), Object.keys(fresh.body).sort())
  const knownJson = JSON.stringify(known.body)
  assert.equal(knownJson.includes('known@example.com'), false)
  assert.equal(knownJson.toLowerCase().includes('already'), false)
  assert.equal(knownJson.includes('user-1'), false)
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM signup_codes WHERE email = 'known@example.com'`).get()?.n, 0)
})

test('resend leaves signup role, referral, and the verification screen in place', () => {
  const page = read('frontend/src/app/pages/LoginPage.tsx')
  const resend = page.slice(page.indexOf('async function onResendCode'), page.indexOf('async function onVerifyAndRegister'))
  assert.match(resend, /api\.auth\.sendSignupCode\(email\)/)
  assert.match(resend, /setCode\(''\)/)
  assert.match(resend, /auth\.newCodeSent/)
  assert.doesNotMatch(resend, /setSignupStep\('form'\)/)
  assert.doesNotMatch(resend, /setRole\(/)
  assert.doesNotMatch(resend, /clearReferralCode|setReferralCode|clearRep|setRepReferralCode/)
  assert.match(page, /auth\.resendSignupCode/)
  assert.match(page, /referral_code/)
  assert.match(page, /representative_code/)

  const affiliate = read('frontend/src/app/pages/AffiliateLandingPage.tsx')
  const send = affiliate.slice(affiliate.indexOf('async function sendCode'), affiliate.indexOf('async function onSendCode'))
  assert.match(send, /sendSignupCode\(email/)
  assert.match(send, /setStep\('code'\)/)
  assert.doesNotMatch(send, /setStep\('form'\)/)
  assert.match(affiliate, /auth\.resendSignupCode/)

  const auth = read('worker/routes/auth.ts')
  const issue = auth.slice(auth.indexOf("authRouter.post('/send-signup-code'"), auth.indexOf("authRouter.post('/verify-signup-code'"))
  assert.match(issue, /rateLimit\(\{ max: 5, windowMs: 60_000, key: 'signup-code' \}\)/)
  assert.match(issue, /claimSignupCodeSend/)
  assert.match(issue, /claimRateLimitBucket/)
  assert.match(issue, /activateSignupCode/)
  assert.match(issue, /dummyVerify/)
  assert.doesNotMatch(issue, /signupRoleForAffiliateReferral/)
  const register = auth.slice(auth.indexOf("authRouter.post('/register'"), auth.indexOf("authRouter.post('/check-email'"))
  assert.match(register, /signupRoleForAffiliateReferral/)
  assert.match(register, /markNewProSignupPaymentRequired/)
  assert.match(register, /maybeAttributeRepresentative/)
  assert.doesNotMatch(register, /createReferralRecord/)

  const apple = read('worker/auth/appleAccount.ts')
  assert.doesNotMatch(apple, /send-signup-code|sendSignupCode/)
  const google = auth.slice(auth.indexOf("authRouter.post('/google/native'"), auth.indexOf("authRouter.post('/apple/native'"))
  assert.doesNotMatch(google, /send-signup-code|createSignupCode/)
})

function observable(res: { status: number; body: Record<string, unknown> }) {
  const { ok, throttled, retry_after, error, sent_to, ...rest } = res.body
  return {
    status: res.status,
    ok: ok ?? null,
    throttled: throttled ?? null,
    error: error ?? null,
    retry: typeof retry_after === 'number' ? true : retry_after ?? null,
    masked: typeof sent_to === 'string',
    extra: Object.keys(rest).sort(),
  }
}

test('existing and new addresses get the same public signup-code behavior', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare(
    `INSERT INTO users (id, email, created_at) VALUES ('user-1', 'known@example.com', '2026-01-01T00:00:00.000Z')`,
  ).run()
  const emails: Mail[] = []
  const knownFirst = await postCode(db, emails, '/send-signup-code', { email: 'known@example.com' }, nextIp())
  const freshFirst = await postCode(db, emails, '/send-signup-code', { email: 'fresh@example.com' }, nextIp())
  assert.deepEqual(observable(knownFirst), observable(freshFirst))
  assert.equal(knownFirst.status, 200)
  assert.equal(knownFirst.body.throttled, undefined)
  assert.equal(knownFirst.ms >= 10, true, `known ${knownFirst.ms}ms`)
  assert.equal(freshFirst.ms >= 10, true, `fresh ${freshFirst.ms}ms`)
  assert.equal(JSON.stringify(knownFirst.body).includes('known@example.com'), false)
  assert.equal(JSON.stringify(knownFirst.body).toLowerCase().includes('already'), false)

  const knownSecond = await postCode(db, emails, '/send-signup-code', { email: 'known@example.com' }, nextIp())
  const freshSecond = await postCode(db, emails, '/send-signup-code', { email: 'fresh@example.com' }, nextIp())
  assert.deepEqual(observable(knownSecond), observable(freshSecond))
  assert.equal(knownSecond.body.throttled, true)
  assert.equal(typeof knownSecond.body.retry_after, 'number')
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM signup_codes WHERE email = 'known@example.com'`).get()?.n, 0)

  sqlite.prepare(`INSERT INTO app_config (key, value) VALUES ('site_signups_enabled', '0')`).run()
  const knownPaused = await postCode(db, emails, '/send-signup-code', { email: 'known@example.com' }, nextIp())
  const freshPaused = await postCode(db, emails, '/send-signup-code', { email: 'paused-new@example.com' }, nextIp())
  assert.deepEqual(observable(knownPaused), observable(freshPaused))
  assert.equal(knownPaused.status, 403)
  sqlite.prepare(`DELETE FROM app_config WHERE key = 'site_signups_enabled'`).run()

  const knownFail = await postCode(db, emails, '/send-signup-code', { email: 'known-fail@example.com' }, nextIp(), { failSend: true })
  sqlite.prepare(
    `INSERT INTO users (id, email, created_at) VALUES ('user-2', 'known-fail@example.com', '2026-01-01T00:00:00.000Z')`,
  ).run()
  sqlite.prepare(`DELETE FROM signup_code_claims WHERE email = 'known-fail@example.com'`).run()
  const knownFailAgain = await postCode(db, emails, '/send-signup-code', { email: 'known-fail@example.com' }, nextIp(), { failSend: true })
  const freshFail = await postCode(db, emails, '/send-signup-code', { email: 'fresh-fail@example.com' }, nextIp(), { failSend: true })
  assert.equal(knownFail.status, 503)
  assert.deepEqual(knownFailAgain.body, freshFail.body)
  assert.deepEqual(Object.keys(freshFail.body), ['error'])
  assert.equal(JSON.stringify(freshFail.body).includes('EMAIL_FROM'), false)
  assert.equal(sqlite.prepare(
    `SELECT COUNT(*) AS n FROM signup_codes WHERE email = 'fresh-fail@example.com' AND consumed_at IS NULL`,
  ).get()?.n, 0)
})

test('a failed resend leaves the previous code usable', async () => {
  const { sqlite, db } = openDb()
  const emails: Mail[] = []
  const email = 'keep@example.com'
  const first = await postCode(db, emails, '/send-signup-code', { email }, nextIp())
  assert.equal(first.status, 200)
  const code = codeFrom(emails[0])
  sqlite.prepare(`UPDATE signup_code_claims SET claimed_at = ? WHERE email = ?`).run(Date.now() - 120_000, email)
  const failed = await postCode(db, emails, '/send-signup-code', { email }, nextIp(), { failSend: true })
  assert.equal(failed.status, 503)
  assert.deepEqual(Object.keys(failed.body), ['error'])
  hidesCode(failed.body, code)
  const still = await postCode(db, emails, '/verify-signup-code', { email, code }, nextIp())
  assert.equal(still.status, 200)
  assert.equal(sqlite.prepare(
    `SELECT COUNT(*) AS n FROM signup_codes WHERE email = ? AND consumed_at IS NULL`,
  ).get(email)?.n, 1)
})

test('eight concurrent sends for one address produce one usable code', async () => {
  const { sqlite, db } = openDb()
  const emails: Mail[] = []
  const email = 'burst@example.com'
  const results = await Promise.all(
    Array.from({ length: 8 }, () => postCode(db, emails, '/send-signup-code', { email }, nextIp())),
  )
  const wins = results.filter((r) => r.status === 200 && r.body.throttled !== true)
  const throttled = results.filter((r) => r.status === 200 && r.body.throttled === true)
  assert.equal(wins.length, 1)
  assert.equal(throttled.length, 7)
  const codeMails = emails.filter((m) => m.text.includes('verification code is:'))
  assert.equal(codeMails.length, 1)
  const code = codeFrom(codeMails[0])
  hidesCode(wins[0].body, code)
  assert.equal(sqlite.prepare(
    `SELECT COUNT(*) AS n FROM signup_codes WHERE email = ? AND consumed_at IS NULL`,
  ).get(email)?.n, 1)
  const verified = await postCode(db, emails, '/verify-signup-code', { email, code }, nextIp())
  assert.equal(verified.status, 200)

  sqlite.prepare(`UPDATE signup_code_claims SET claimed_at = ? WHERE email = ?`).run(Date.now() - 120_000, email)
  const moreEmails: Mail[] = []
  const resends = await Promise.all(
    Array.from({ length: 8 }, () => postCode(db, moreEmails, '/send-signup-code', { email }, nextIp())),
  )
  const resendWins = resends.filter((r) => r.status === 200 && r.body.throttled !== true)
  assert.equal(resendWins.length, 1)
  assert.equal(resends.filter((r) => r.body.throttled === true).length, 7)
  const resentMails = moreEmails.filter((m) => m.text.includes('verification code is:'))
  assert.equal(resentMails.length, 1)
  const resent = codeFrom(resentMails[0])
  assert.notEqual(resent, code)
  assert.equal(sqlite.prepare(
    `SELECT COUNT(*) AS n FROM signup_codes WHERE email = ? AND consumed_at IS NULL`,
  ).get(email)?.n, 1)
  const oldAttempt = await postCode(db, emails, '/verify-signup-code', { email, code }, nextIp())
  assert.equal(oldAttempt.status, 401)
  const newAttempt = await postCode(db, emails, '/verify-signup-code', { email, code: resent }, nextIp())
  assert.equal(newAttempt.status, 200)
})

test('concurrent requests from one IP cannot pass the signup-code limit', async () => {
  const { db } = openDb()
  const emails: Mail[] = []
  const ip = nextIp()
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => postCode(
      db, emails, '/send-signup-code', { email: `ip-${i}@example.com` }, ip,
    )),
  )
  const allowed = results.filter((r) => r.status === 200)
  const blocked = results.filter((r) => r.status === 429)
  assert.equal(allowed.length, 5)
  assert.equal(blocked.length, 3)
  assert.equal(emails.filter((m) => m.text.includes('verification code is:')).length, 5)
  for (const blockedRes of blocked) {
    assert.equal(blockedRes.body.error, 'Too many requests. Try again shortly.')
    assert.equal(JSON.stringify(blockedRes.body).includes('@example.com'), false)
  }
})

test('one address cooldown does not block a different address', async () => {
  const { db } = openDb()
  const emails: Mail[] = []
  const firstA = await postCode(db, emails, '/send-signup-code', { email: 'a@example.com' }, nextIp())
  const firstB = await postCode(db, emails, '/send-signup-code', { email: 'b@example.com' }, nextIp())
  assert.equal(firstA.status, 200)
  assert.equal(firstA.body.throttled, undefined)
  assert.equal(firstB.status, 200)
  assert.equal(firstB.body.throttled, undefined)
  const secondA = await postCode(db, emails, '/send-signup-code', { email: 'a@example.com' }, nextIp())
  assert.equal(secondA.body.throttled, true)
  const firstC = await postCode(db, emails, '/send-signup-code', { email: 'c@example.com' }, nextIp())
  assert.equal(firstC.status, 200)
  assert.equal(firstC.body.throttled, undefined)
  const codeB = codeFrom(emails.find((m) => m.to === 'b@example.com')!)
  const verified = await postCode(db, emails, '/verify-signup-code', { email: 'b@example.com', code: codeB }, nextIp())
  assert.equal(verified.status, 200)
})

test('signup send claim migration parses without touching earlier migrations', () => {
  const sql = read('worker/db/migrations/0063_signup_send_claims.sql')
  const earlier = read('worker/db/migrations/0062_pro_signup_payment.sql')
  assert.match(sql, /CREATE TABLE IF NOT EXISTS signup_code_claims/)
  assert.match(sql, /CREATE TABLE IF NOT EXISTS rate_limit_buckets/)
  assert.doesNotMatch(earlier, /signup_code_claims|rate_limit_buckets/)
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(sql)
  sqlite.exec(sql)
})
