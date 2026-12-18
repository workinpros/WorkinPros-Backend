// Audit #1: the Apple WEB sign-in role chooser. A person whose Apple email
// owns more than one WorkinPros account used to hit a dead end on the
// website. The Apple web callback now issues the SAME role ticket the
// Google web flow uses (provider pinned to 'apple'), and
// POST /auth/apple/choose-role spends it. These tests exercise that path
// end to end against an in-memory D1 shim.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { D1Database } from '@cloudflare/workers-types'
import { authRouter } from './routes/auth'
import {
  appleRolePickerLocation, buildAppleRoleHandoff, buildGoogleRoleHandoff,
  peekGoogleRoleTicket,
} from './services/googleRoleTicket'
import type { UserRow } from './types'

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
              if (text.startsWith('SELECT accounts_json')) {
                return tickets.find((t) => t.token_hash === args[0]) ?? null
              }
              if (text.startsWith('UPDATE oauth_role_tickets SET used_at')) {
                const row = tickets.find((t) => t.token_hash === args[1] && !t.used_at && t.expires_at > String(args[2]))
                if (!row) return null
                row.used_at = String(args[0])
                return row
              }
              if (text.includes('FROM users WHERE apple_sub = ?')) {
                return users.find((u) => u.apple_sub === args[0] && !u.deleted_at) ?? null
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
                const u = users.find((x) => x.id === args[2])
                if (u) u.auth_provider = String(args[0])
              } else if (text.includes('UPDATE users SET apple_sub')) {
                const u = users.find((x) => x.id === args[2])
                if (u) u.apple_sub = String(args[0])
              }
              return { meta: { changes: 1 } }
            },
            async all() {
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
    auth_provider: 'password',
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
  } as UserRow
}

const envBase = { WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://127.0.0.1:8787' }

async function choose(db: D1Database, path: string, token: string | null, body: Record<string, unknown>, ip = '203.0.113.60') {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': ip,
  }
  if (token) headers.Cookie = `pp_role_ticket=${token}`
  return authRouter.request(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }, { ...envBase, DB: db } as any)
}

test('Apple multi-role handoff points at the shared picker as provider=apple', async () => {
  const { db, tickets } = memoryDb([])
  const handoff = await buildAppleRoleHandoff(db, {
    email: 'same@email.com',
    appleSub: 'apple-sub-1',
    accounts: { homeowner: 'own-1', pro: 'pro-1' },
    nextPath: '/projects',
    secure: true,
  })
  assert.equal(handoff.location, appleRolePickerLocation({ homeowner: 'own-1', pro: 'pro-1' }))
  assert.equal(handoff.location.includes('choose_role=1'), true)
  assert.equal(handoff.location.includes('provider=apple'), true)
  assert.equal(handoff.location.includes('same@email.com'), false)
  assert.equal(handoff.location.includes(handoff.token), false)
  assert.equal(handoff.cookie.includes('HttpOnly'), true)
  assert.equal(tickets[0].provider, 'apple')
  assert.equal(tickets[0].apple_sub, 'apple-sub-1')
  assert.equal(tickets[0].token_hash === handoff.token, false)
  const peeked = await peekGoogleRoleTicket(db, handoff.token)
  assert.equal(peeked.state, 'ok')
  if (peeked.state === 'ok') {
    assert.equal(peeked.provider, 'apple')
    assert.equal(peeked.appleSub, 'apple-sub-1')
    assert.equal(peeked.nextPath, '/projects')
  }
})

test('picking a role at /auth/apple/choose-role signs in, links the Apple sub, keeps next', async () => {
  const email = 'same@email.com'
  const users = [
    user({ id: 'own-1', role: 'homeowner', email }),
    user({ id: 'pro-1', role: 'pro', email }),
  ]
  const { db, tickets, sessions } = memoryDb(users)
  const handoff = await buildAppleRoleHandoff(db, {
    email,
    appleSub: 'apple-sub-9',
    accounts: { homeowner: 'own-1', pro: 'pro-1' },
    nextPath: '/projects',
    secure: false,
  })
  const res = await choose(db, '/apple/choose-role', handoff.token, {
    role: 'pro', email: 'attacker@evil.example', user_id: 'own-1',
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.user.id, 'pro-1')
  assert.equal(body.user.role, 'pro')
  assert.equal(body.next, '/projects')
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].userId, 'pro-1')
  assert.equal(tickets[0].used_at == null, false)
  const pro = users.find((u) => u.id === 'pro-1')!
  assert.equal(pro.apple_sub, 'apple-sub-9')
  assert.equal(pro.auth_provider, 'apple')
  const cookies = res.headers.get('set-cookie') || ''
  assert.equal(cookies.includes('pp_session='), true)
})

test('tickets do not cross providers: Apple ticket fails at Google endpoint and the reverse', async () => {
  const email = 'same@email.com'
  const users = [user({ id: 'pro-1', role: 'pro', email })]
  const { db, sessions } = memoryDb(users)
  const appleHandoff = await buildAppleRoleHandoff(db, {
    email, appleSub: 'apple-sub-1', accounts: { pro: 'pro-1' }, secure: false,
  })
  const atGoogle = await choose(db, '/google/choose-role', appleHandoff.token, { role: 'pro' }, '203.0.113.61')
  assert.equal(atGoogle.status, 401)
  const googleHandoff = await buildGoogleRoleHandoff(db, {
    email, googleSub: 'google-sub-1', accounts: { pro: 'pro-1' }, secure: false,
  })
  const atApple = await choose(db, '/apple/choose-role', googleHandoff.token, { role: 'pro' }, '203.0.113.62')
  assert.equal(atApple.status, 401)
  assert.equal(sessions.length, 0)
  // Neither failed attempt consumed the Apple ticket.
  const ok = await choose(db, '/apple/choose-role', appleHandoff.token, { role: 'pro' }, '203.0.113.63')
  assert.equal(ok.status, 200)
  assert.equal(sessions.length, 1)
})

test('a role outside the Apple ticket, including admin, is rejected and does not consume it', async () => {
  const email = 'same@email.com'
  const users = [
    user({ id: 'pro-1', role: 'pro', email }),
    user({ id: 'admin-1', role: 'admin', email }),
  ]
  const { db, tickets, sessions } = memoryDb(users)
  const handoff = await buildAppleRoleHandoff(db, {
    email, appleSub: 'apple-sub-1', accounts: { pro: 'pro-1' }, secure: false,
  })
  const denied = await choose(db, '/apple/choose-role', handoff.token, { role: 'admin' }, '203.0.113.64')
  assert.equal(denied.status, 403)
  assert.equal(sessions.length, 0)
  assert.equal(tickets[0].used_at, null)
  const missingRole = await choose(db, '/apple/choose-role', handoff.token, { role: 'realtor' }, '203.0.113.64')
  assert.equal(missingRole.status, 403)
  assert.equal(tickets[0].used_at, null)
})

test('reusing or missing an Apple role ticket fails closed', async () => {
  const email = 'same@email.com'
  const { db, sessions } = memoryDb([user({ id: 'pro-1', role: 'pro', email })])
  const handoff = await buildAppleRoleHandoff(db, {
    email, appleSub: 'apple-sub-1', accounts: { pro: 'pro-1' }, secure: false,
  })
  const first = await choose(db, '/apple/choose-role', handoff.token, { role: 'pro' }, '203.0.113.65')
  assert.equal(first.status, 200)
  const second = await choose(db, '/apple/choose-role', handoff.token, { role: 'pro' }, '203.0.113.65')
  assert.equal(second.status, 401)
  const body = await second.json() as any
  assert.match(body.error, /already used/i)
  assert.match(body.error, /Apple/)
  const missing = await choose(db, '/apple/choose-role', null, { role: 'pro' }, '203.0.113.66')
  assert.equal(missing.status, 401)
  assert.equal(sessions.length, 1)
})

test('2FA is still required for the account picked through Apple', async () => {
  const email = 'same@email.com'
  const { db, sessions, twofa } = memoryDb([
    user({ id: 'pro-1', role: 'pro', email, twofa_enabled: 1 }),
    user({ id: 'own-1', role: 'homeowner', email }),
  ])
  const handoff = await buildAppleRoleHandoff(db, {
    email, appleSub: 'apple-sub-1',
    accounts: { pro: 'pro-1', homeowner: 'own-1' },
    nextPath: '/billing', secure: false,
  })
  const res = await choose(db, '/apple/choose-role', handoff.token, { role: 'pro' }, '203.0.113.67')
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.twofa_required, true)
  assert.equal(body.user, undefined)
  assert.equal(body.next, '/billing')
  assert.equal(sessions.length, 0)
  assert.equal(twofa.length, 1)
})

test('the Apple web callback issues the ticket handoff', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const authSrc = readFileSync(join(here, 'routes/auth.ts'), 'utf8')
  assert.match(authSrc, /buildAppleRoleHandoff/)
  assert.match(authSrc, /\/apple\/choose-role/)
})
