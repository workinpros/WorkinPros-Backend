import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { D1Database } from '@cloudflare/workers-types'
import { hashPassword } from './auth/password'
import { oauthLoginNext } from './auth/safeNext'
import { authRouter } from './routes/auth'
import {
  accountsFromSiblings, buildGoogleRoleHandoff, googleRolePickerLocation, peekGoogleRoleTicket,
  planGoogleCallback, presentedRoleTicket, userIdForTicketRole,
} from './services/googleRoleTicket'
import type { Role, UserRow } from './types'

const GOOGLE_ACCESS = 'ya29.A0fake-google-access-token'
const GOOGLE_ID = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJnb29nbGUifQ.sig'

type Ticket = {
  token_hash: string
  provider: string
  google_sub: string | null
  apple_sub: string | null
  email_hash: string
  accounts_json: string
  next_path: string | null
  expires_at: string
  used_at: string | null
}

function memoryDb(users: UserRow[]) {
  const tickets: Ticket[] = []
  const sessions: { userId: string }[] = []
  const twofa: { userId: string }[] = []
  const db = {
    prepare(sql: string) {
      const text = sql.replace(/\s+/g, ' ').trim()
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (text.includes('FROM sessions WHERE user_id IN')) {
                const ids = new Set(args.map((id) => String(id)))
                const last = [...sessions].reverse().find((row) => ids.has(row.userId))
                return last ? { user_id: last.userId } : null
              }
              if (text.startsWith('SELECT accounts_json')) {
                return tickets.find((t) => t.token_hash === args[0]) ?? null
              }
              if (text.startsWith('UPDATE oauth_role_tickets SET used_at')) {
                const row = tickets.find((t) => t.token_hash === args[1] && !t.used_at && t.expires_at > String(args[2]))
                if (!row) return null
                row.used_at = String(args[0])
                return row
              }
              if (text.includes('FROM users WHERE id = ?')) {
                return users.find((u) => u.id === args[0] && !u.deleted_at) ?? null
              }
              if (text.includes('FROM temp_logins')) return null
              return null
            },
            async run() {
              if (text.startsWith('INSERT INTO oauth_role_tickets')) {
                tickets.push({
                  token_hash: String(args[1]),
                  provider: String(args[2]),
                  google_sub: (args[3] as string | null) ?? null,
                  apple_sub: (args[4] as string | null) ?? null,
                  email_hash: String(args[5]),
                  accounts_json: String(args[6]),
                  next_path: (args[7] as string | null) ?? null,
                  expires_at: String(args[8]),
                  used_at: null,
                })
              } else if (text.includes('INSERT INTO sessions')) {
                sessions.push({ userId: String(args[1]) })
              } else if (text.includes('INSERT INTO twofa_codes')) {
                twofa.push({ userId: String(args[1]) })
              } else if (text.includes('UPDATE users SET auth_provider')) {
                const user = users.find((u) => u.id === args[2])
                if (user) user.auth_provider = String(args[0])
              }
              return { meta: { changes: 1 } }
            },
            async all() {
              if (text.includes('FROM users WHERE email')) {
                const email = String(args[0]).toLowerCase()
                return { results: users.filter((u) => u.email === email && !u.deleted_at) }
              }
              return { results: [] }
            },
          }
        },
      }
    },
  }
  return { db: db as unknown as D1Database, tickets, sessions, twofa }
}

function user(partial: Partial<UserRow> & Pick<UserRow, 'id' | 'role' | 'email'>): UserRow {
  return {
    password_hash: 'x',
    password_salt: '00',
    full_name: 'Same Person',
    phone: '5555550100',
    address: null,
    lat: null,
    lng: null,
    status: 'active',
    email_verified_at: '2026-01-01T00:00:00.000Z',
    auth_provider: 'google',
    apple_sub: null,
    avatar_key: null,
    twofa_enabled: 0,
    terms_accepted_at: null,
    terms_version: null,
    privacy_accepted_at: null,
    privacy_version: null,
    referred_by_representative_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    deleted_at: null,
    ...partial,
  }
}

const envBase = { WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://127.0.0.1:8787' }

async function choose(db: D1Database, token: string | null, body: Record<string, unknown>, ip = '203.0.113.10') {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': ip,
  }
  if (token) headers.Cookie = `pp_role_ticket=${token}`
  return authRouter.request('/google/choose-role', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }, { ...envBase, DB: db } as any)
}

test('multi-role Google login opens the last workspace and omits admin', () => {
  const plan = planGoogleCallback({
    mode: 'login',
    explicitRole: null,
    siblings: [
      { id: 'admin-1', role: 'admin' },
      { id: 'pro-1', role: 'pro' },
      { id: 'rep-1', role: 'representative' },
    ],
    preferredUserId: 'rep-1',
  })
  assert.deepEqual(plan, { action: 'login', userId: 'rep-1', role: 'representative' })
  const fallback = planGoogleCallback({
    mode: 'login',
    explicitRole: null,
    siblings: [
      { id: 'admin-1', role: 'admin' },
      { id: 'pro-1', role: 'pro' },
      { id: 'rep-1', role: 'representative' },
    ],
  })
  assert.deepEqual(fallback, { action: 'login', userId: 'pro-1', role: 'pro' })
  const accounts = accountsFromSiblings([
    { id: 'admin-1', role: 'admin' },
    { id: 'pro-1', role: 'pro' },
    { id: 'rep-1', role: 'representative' },
  ])
  assert.equal(Object.hasOwn(accounts, 'admin'), false)
  assert.equal(userIdForTicketRole(accounts, 'admin'), null)
  assert.equal(userIdForTicketRole(accounts, 'realtor'), null)
  assert.equal(userIdForTicketRole(accounts, 'pro'), 'pro-1')
})

test('single-role Google login goes straight to that account', () => {
  const plan = planGoogleCallback({
    mode: 'login',
    explicitRole: null,
    siblings: [{ id: 'pro-1', role: 'pro' }],
  })
  assert.deepEqual(plan, { action: 'login', userId: 'pro-1', role: 'pro' })
})

test('Google login never plans a new account, and signup keeps the selected role', () => {
  assert.equal(planGoogleCallback({
    mode: 'login', explicitRole: null, siblings: [],
  }).action, 'no_account')
  assert.deepEqual(planGoogleCallback({
    mode: 'signup', explicitRole: 'realtor', siblings: [],
  }), { action: 'signup', role: 'realtor' })
  assert.deepEqual(planGoogleCallback({
    mode: 'signup', explicitRole: 'pro', siblings: [{ id: 'pro-1', role: 'pro' }],
  }), { action: 'login', userId: 'pro-1', role: 'pro' })
  const adminSignup = planGoogleCallback({
    mode: 'signup', explicitRole: 'admin', siblings: [],
  })
  assert.equal(adminSignup.action, 'signup')
  if (adminSignup.action === 'signup') assert.notEqual(adminSignup.role, 'admin')
  assert.equal(accountsFromSiblings([{ id: 'a', role: 'admin' }]).admin, undefined)
})

test('Google multi-role handoff returns a ticket with no Google token or email', async () => {
  const { db, tickets } = memoryDb([])
  const handoff = await buildGoogleRoleHandoff(db, {
    email: 'same@email.com',
    googleSub: 'google-sub-1',
    accounts: { pro: 'pro-1', representative: 'rep-1' },
    nextPath: '/conversations/abc',
    secure: true,
  })
  assert.match(handoff.token, /^[a-f0-9]{64}$/)
  assert.equal(handoff.location, googleRolePickerLocation({ pro: 'pro-1', representative: 'rep-1' }))
  assert.equal(handoff.location.includes('choose_role=1'), true)
  assert.equal(handoff.location.includes('provider=google'), true)
  assert.equal(handoff.location.includes(handoff.token), false)
  assert.equal(handoff.location.includes(GOOGLE_ACCESS), false)
  assert.equal(handoff.location.includes(GOOGLE_ID), false)
  assert.equal(handoff.location.includes('same@email.com'), false)
  assert.equal(handoff.location.includes('id_token'), false)
  assert.equal(handoff.location.includes('access_token'), false)
  assert.equal(handoff.cookie.includes('HttpOnly'), true)
  assert.equal(handoff.cookie.includes(GOOGLE_ACCESS), false)
  assert.equal(handoff.cookie.includes('same@email.com'), false)
  assert.equal(tickets[0].token_hash === handoff.token, false)
  assert.equal(tickets[0].accounts_json.includes(GOOGLE_ACCESS), false)
  assert.equal(tickets[0].accounts_json.includes(handoff.token), false)
  assert.equal(tickets[0].next_path, '/conversations/abc')
  const peeked = await peekGoogleRoleTicket(db, handoff.token)
  assert.equal(peeked.state, 'ok')
  if (peeked.state === 'ok') assert.equal(peeked.nextPath, '/conversations/abc')
})

test('role ticket keeps a safe next and drops open redirects and auth dead-ends', async () => {
  assert.equal(oauthLoginNext('https://evil.example/phish'), '')
  assert.equal(oauthLoginNext('//evil.example'), '')
  assert.equal(oauthLoginNext('/login'), '')
  assert.equal(oauthLoginNext('/conversations/abc?tab=1'), '/conversations/abc?tab=1')
  const { db } = memoryDb([])
  const handoff = await buildGoogleRoleHandoff(db, {
    email: 'same@email.com',
    accounts: { pro: 'pro-1', homeowner: 'own-1' },
    nextPath: 'https://evil.example/phish',
    secure: false,
  })
  const peeked = await peekGoogleRoleTicket(db, handoff.token)
  assert.equal(peeked.state, 'ok')
  if (peeked.state === 'ok') assert.equal(peeked.nextPath, '')
})

test('selecting a ticket role creates that session and preserves next', async () => {
  const email = 'same@email.com'
  const users = [
    user({ id: 'pro-1', role: 'pro', email }),
    user({ id: 'rep-1', role: 'representative', email }),
  ]
  const { db, tickets, sessions } = memoryDb(users)
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', representative: 'rep-1' },
    nextPath: '/conversations/abc',
    secure: false,
  })
  const res = await choose(db, handoff.token, {
    role: 'pro',
    email: 'attacker@evil.example',
    user_id: 'rep-1',
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.user.id, 'pro-1')
  assert.equal(body.user.role, 'pro')
  assert.equal(body.next, '/conversations/abc')
  assert.equal(JSON.stringify(body).includes(GOOGLE_ACCESS), false)
  assert.equal(JSON.stringify(body).includes('id_token'), false)
  assert.equal(JSON.stringify(body).includes('access_token'), false)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].userId, 'pro-1')
  assert.equal(tickets[0].used_at == null, false)
  const cookies = res.headers.get('set-cookie') || ''
  assert.equal(cookies.includes('pp_session='), true)
})

test('representative selection from the same ticket style opens that account', async () => {
  const email = 'same@email.com'
  const users = [
    user({ id: 'pro-1', role: 'pro', email }),
    user({ id: 'rep-1', role: 'representative', email }),
  ]
  const { db, sessions } = memoryDb(users)
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', representative: 'rep-1' },
    nextPath: '',
    secure: false,
  })
  const res = await choose(db, handoff.token, { role: 'representative' }, '203.0.113.11')
  const body = await res.json() as any
  assert.equal(res.status, 200)
  assert.equal(body.user.id, 'rep-1')
  assert.equal(body.user.role, 'representative')
  assert.equal(body.next, '')
  assert.equal(sessions[0].userId, 'rep-1')
})

test('a role outside the ticket, including admin, is rejected and does not consume it', async () => {
  const email = 'same@email.com'
  const users = [
    user({ id: 'pro-1', role: 'pro', email }),
    user({ id: 'admin-1', role: 'admin', email }),
  ]
  const { db, tickets, sessions } = memoryDb(users)
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', representative: 'rep-missing' },
    secure: false,
  })
  tickets[0].accounts_json = JSON.stringify({ admin: 'admin-1', pro: 'pro-1' })
  const denied = await choose(db, handoff.token, { role: 'admin' }, '203.0.113.12')
  assert.equal(denied.status, 403)
  const deniedBody = await denied.json() as any
  assert.equal(String(deniedBody.error || '').length > 0, true)
  assert.equal(sessions.length, 0)
  assert.equal(tickets[0].used_at, null)
  const ok = await choose(db, handoff.token, { role: 'pro' }, '203.0.113.12')
  assert.equal(ok.status, 200)
  const body = await ok.json() as any
  assert.equal(body.user.role, 'pro')
  assert.equal(body.user.id, 'pro-1')
})

test('reusing a role ticket fails', async () => {
  const email = 'same@email.com'
  const { db, sessions } = memoryDb([user({ id: 'pro-1', role: 'pro', email })])
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', realtor: 'realtor-1' },
    secure: false,
  })
  const first = await choose(db, handoff.token, { role: 'pro' }, '203.0.113.13')
  assert.equal(first.status, 200)
  const second = await choose(db, handoff.token, { role: 'pro' }, '203.0.113.13')
  assert.equal(second.status, 401)
  const body = await second.json() as any
  assert.match(body.error, /already used/i)
  assert.equal(sessions.length, 1)
})

test('an expired role ticket fails and does not authenticate', async () => {
  const email = 'same@email.com'
  const { db, tickets, sessions } = memoryDb([user({ id: 'pro-1', role: 'pro', email })])
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', homeowner: 'own-1' },
    secure: false,
  })
  tickets[0].expires_at = '2000-01-01T00:00:00.000Z'
  const res = await choose(db, handoff.token, { role: 'pro' }, '203.0.113.14')
  assert.equal(res.status, 401)
  const body = await res.json() as any
  assert.match(body.error, /expired/i)
  assert.equal(sessions.length, 0)
  assert.equal(body.user, undefined)
})

test('2FA is still required for the selected account', async () => {
  const email = 'same@email.com'
  const { db, sessions, twofa } = memoryDb([
    user({ id: 'pro-1', role: 'pro', email, twofa_enabled: 1 }),
    user({ id: 'own-1', role: 'homeowner', email }),
  ])
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', homeowner: 'own-1' },
    nextPath: '/billing',
    secure: false,
  })
  const res = await choose(db, handoff.token, { role: 'pro' }, '203.0.113.15')
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.twofa_required, true)
  assert.match(body.twofa_token, /^[a-f0-9]{64}$/)
  assert.equal(body.user, undefined)
  assert.equal(body.next, '/billing')
  assert.equal(sessions.length, 0)
  assert.equal(twofa.length, 1)
  assert.equal(twofa[0].userId, 'pro-1')
  const cookies = res.headers.get('set-cookie') || ''
  assert.equal(cookies.includes('pp_session='), false)
})

test('a mismatched or missing ticket does not authenticate', async () => {
  assert.equal(presentedRoleTicket('aaa', 'bbb'), 'mismatch')
  const email = 'same@email.com'
  const { db, sessions, tickets } = memoryDb([user({ id: 'pro-1', role: 'pro', email })])
  const handoff = await buildGoogleRoleHandoff(db, {
    email,
    accounts: { pro: 'pro-1', realtor: 'realtor-1' },
    secure: false,
  })
  const mismatch = await authRouter.request('/google/choose-role', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.16',
      Cookie: `pp_role_ticket=${handoff.token}`,
    },
    body: JSON.stringify({ role: 'pro', ticket: 'different-token' }),
  }, { ...envBase, DB: db } as any)
  assert.equal(mismatch.status, 401)
  assert.equal(tickets[0].used_at, null)
  const missing = await choose(db, null, { role: 'pro', email: 'same@email.com', user_id: 'pro-1' }, '203.0.113.17')
  assert.equal(missing.status, 401)
  assert.equal(sessions.length, 0)
})

test('manual multi-role login keeps the password and selects the existing account', async () => {
  const email = 'multi@email.com'
  const password = 'correct-horse-battery'
  const { hash, salt } = await hashPassword(password)
  const roles: Role[] = ['pro', 'realtor', 'representative', 'homeowner']
  const users = roles.map((role) => user({
    id: `${role}-1`,
    role,
    email,
    password_hash: hash,
    password_salt: salt,
    auth_provider: 'password',
  }))
  const { db, sessions } = memoryDb(users)
  const first = await authRouter.request('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.40' },
    body: JSON.stringify({ email, password }),
  }, { ...envBase, DB: db } as any)
  assert.equal(first.status, 200)
  const opened = await first.json() as any
  assert.equal(opened.choose_role, undefined)
  assert.equal(opened.user.role, 'homeowner')
  assert.equal(opened.user.id, 'homeowner-1')
  assert.equal(sessions.length, 1)

  for (const role of roles) {
    const res = await authRouter.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.40' },
      body: JSON.stringify({ email, password, role }),
    }, { ...envBase, DB: db } as any)
    assert.equal(res.status, 200, role)
    const body = await res.json() as any
    assert.equal(body.user.role, role)
    assert.equal(body.user.id, `${role}-1`)
  }
  const admin = await authRouter.request('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.41' },
    body: JSON.stringify({ email, password, role: 'admin' }),
  }, { ...envBase, DB: db } as any)
  assert.equal(admin.status, 401)
  assert.equal(sessions.length, 1 + roles.length)

  const here = dirname(fileURLToPath(import.meta.url))
  const loginPage = readFileSync(join(here, '../frontend/src/app/pages/LoginPage.tsx'), 'utf8')
  assert.match(loginPage, /adminPortal \? 'admin' : \(chooseRoles \? role : undefined\)/)
  assert.equal(loginPage.includes("setPassword('')"), false)
  assert.match(loginPage, /googleChooseRole\(/)
  assert.match(loginPage, /if \(googleRolePick\) return/)
})

test('the Google callback no longer tells the user to authenticate again', () => {
  const authSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'routes/auth.ts'), 'utf8')
  assert.equal(authSrc.includes('continue with Google.'), false)
  assert.match(authSrc, /buildGoogleRoleHandoff/)
  assert.match(authSrc, /\/google\/choose-role/)
  const nativeStart = authSrc.indexOf("authRouter.post('/google/native'")
  const native = authSrc.slice(nativeStart, authSrc.indexOf("authRouter.get('/google'", nativeStart))
  assert.doesNotMatch(native, /choose_role: true/)
  assert.match(native, /pickAccountFromSiblings/)
})
