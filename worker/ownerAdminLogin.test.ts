import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { hashPassword } from './auth/password'
import { authRouter } from './routes/auth'
import type { UserRow } from './types'

const migrationsDir = path.join(process.cwd(), 'worker/db/migrations')
const OWNER_EMAIL = 'info@workinpros.com'
const SEEDED_ID = 'admin_workinpro_wpa'

function applyMigrations(sqlite: DatabaseSync, predicate: (name: string) => boolean = () => true) {
  sqlite.exec('PRAGMA foreign_keys = OFF')
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql') && predicate(name)).sort()) {
    sqlite.exec(readFileSync(path.join(migrationsDir, file), 'utf8'))
  }
  sqlite.exec('PRAGMA foreign_keys = ON')
}

function row(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(
    `SELECT id, email, role, status, deleted_at, password_hash, password_salt, twofa_enabled
     FROM users WHERE id = ?`,
  ).get(id) as {
    id: string
    email: string
    role: string
    status: string
    deleted_at: string | null
    password_hash: string
    password_salt: string
    twofa_enabled: number
  }
}

test('the owner email migration does not store or replace a password', () => {
  const sql = readFileSync(path.join(migrationsDir, '0064_owner_admin_login.sql'), 'utf8')
  assert.equal(sql.toLowerCase().includes('password'), false)
  assert.equal(sql.includes(OWNER_EMAIL), true)
  assert.equal(sql.includes(SEEDED_ID), true)

  const sqlite = new DatabaseSync(':memory:')
  applyMigrations(sqlite, (name) => name < '0064')
  const before = row(sqlite, SEEDED_ID)
  sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, auth_provider)
     VALUES ('staff-admin', 'admin', 'staff-admin@example.com', 'staff-hash', 'staff-salt', 'Staff', 'active', 'password')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, auth_provider)
     VALUES ('customer-1', 'homeowner', 'customer@example.com', 'customer-hash', 'customer-salt', 'Customer', 'active', 'password')`,
  ).run()
  applyMigrations(sqlite, (name) => name >= '0064')

  const owner = row(sqlite, SEEDED_ID)
  assert.equal(owner.email, OWNER_EMAIL)
  assert.equal(owner.password_hash, before.password_hash)
  assert.equal(owner.password_salt, before.password_salt)
  assert.equal(owner.password_hash, 'RESET_REQUIRED')
  assert.equal(owner.status, 'active')
  assert.equal(owner.deleted_at, null)
  assert.equal(owner.twofa_enabled, before.twofa_enabled)
  const ownerPerm = sqlite.prepare(
    `SELECT is_owner FROM admin_permissions WHERE user_id = ?`,
  ).get(SEEDED_ID) as { is_owner: number }
  assert.equal(ownerPerm.is_owner, 1)

  const staff = row(sqlite, 'staff-admin')
  assert.equal(staff.email, 'staff-admin@example.com')
  assert.equal(staff.password_hash, 'staff-hash')
  const customer = row(sqlite, 'customer-1')
  assert.equal(customer.email, 'customer@example.com')
  assert.equal(customer.password_hash, 'customer-hash')
})

test('an existing info@ admin and a closed owner are left unchanged', () => {
  const sqlite = new DatabaseSync(':memory:')
  applyMigrations(sqlite, (name) => name < '0064')
  sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, auth_provider)
     VALUES ('admin-already', 'admin', 'info@workinpros.com', 'kept-hash', 'kept-salt', 'Existing Admin', 'active', 'password')`,
  ).run()
  const seededBefore = row(sqlite, SEEDED_ID)
  applyMigrations(sqlite, (name) => name >= '0064')
  assert.equal(row(sqlite, SEEDED_ID).email, seededBefore.email)
  assert.equal(row(sqlite, SEEDED_ID).password_hash, seededBefore.password_hash)
  const existing = row(sqlite, 'admin-already')
  assert.equal(existing.email, OWNER_EMAIL)
  assert.equal(existing.password_hash, 'kept-hash')
  assert.equal(existing.password_salt, 'kept-salt')

  const closed = new DatabaseSync(':memory:')
  applyMigrations(closed, (name) => name < '0064')
  closed.prepare(
    `UPDATE users SET status = 'deactivated', deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`,
  ).run(SEEDED_ID)
  applyMigrations(closed, (name) => name >= '0064')
  assert.notEqual(row(closed, SEEDED_ID).email, OWNER_EMAIL)
  assert.equal(row(closed, SEEDED_ID).password_hash, 'RESET_REQUIRED')
})

function user(partial: Partial<UserRow> & Pick<UserRow, 'id' | 'role' | 'email'>): UserRow {
  return {
    password_hash: 'x',
    password_salt: '00',
    full_name: 'Admin',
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
  }
}

function memoryDb(users: UserRow[]) {
  const sessions: string[] = []
  const db = {
    prepare(sql: string) {
      const text = sql.replace(/\s+/g, ' ').trim()
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (text.includes('FROM temp_logins')) return null
              if (text.includes('FROM users WHERE id = ?')) {
                return users.find((u) => u.id === args[0] && !u.deleted_at) ?? null
              }
              return null
            },
            async all() {
              if (text.includes('FROM users WHERE email')) {
                const email = String(args[0]).toLowerCase()
                return { results: users.filter((u) => u.email === email && !u.deleted_at) }
              }
              return { results: [] }
            },
            async run() {
              if (text.includes('INSERT INTO sessions')) sessions.push(String(args[1]))
              return { meta: { changes: 1 } }
            },
          }
        },
      }
    },
  }
  return { db: db as unknown as D1Database, sessions }
}

async function login(db: D1Database, body: Record<string, unknown>) {
  return authRouter.request('/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': crypto.randomUUID(),
    },
    body: JSON.stringify(body),
  }, { WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://127.0.0.1:8787', DB: db } as any)
}

test('admin sign-in accepts the owner, rejects a wrong password, and leaves other admins alone', async () => {
  const ownerPassword = `owner-${crypto.randomUUID()}-Aa1!`
  const staffPassword = `staff-${crypto.randomUUID()}-Aa1!`
  const ownerHash = await hashPassword(ownerPassword)
  const staffHash = await hashPassword(staffPassword)
  const users = [
    user({
      id: SEEDED_ID,
      role: 'admin',
      email: OWNER_EMAIL,
      password_hash: ownerHash.hash,
      password_salt: ownerHash.salt,
    }),
    user({
      id: 'staff-admin',
      role: 'admin',
      email: 'staff-admin@example.com',
      password_hash: staffHash.hash,
      password_salt: staffHash.salt,
    }),
    user({
      id: 'owner-homeowner',
      role: 'homeowner',
      email: OWNER_EMAIL,
      password_hash: ownerHash.hash,
      password_salt: ownerHash.salt,
    }),
  ]
  const { db, sessions } = memoryDb(users)

  const ok = await login(db, { email: OWNER_EMAIL, password: ownerPassword, role: 'admin' })
  assert.equal(ok.status, 200)
  const signedIn = await ok.json() as { user: { id: string; role: string; email: string } }
  assert.equal(signedIn.user.id, SEEDED_ID)
  assert.equal(signedIn.user.role, 'admin')
  assert.equal(signedIn.user.email, OWNER_EMAIL)
  assert.equal(sessions.at(-1), SEEDED_ID)

  const wrong = await login(db, { email: OWNER_EMAIL, password: `nope-${crypto.randomUUID()}`, role: 'admin' })
  assert.equal(wrong.status, 401)
  const wrongBody = await wrong.json() as { error: string }
  assert.equal(wrongBody.error, 'Invalid email or password')
  assert.equal(users[0].password_hash, ownerHash.hash)
  assert.equal(sessions.length, 1)

  const staff = await login(db, { email: 'staff-admin@example.com', password: staffPassword, role: 'admin' })
  assert.equal(staff.status, 200)
  const staffBody = await staff.json() as { user: { id: string } }
  assert.equal(staffBody.user.id, 'staff-admin')
  assert.equal(users[1].password_hash, staffHash.hash)

  const notAdmin = await login(db, { email: 'staff-admin@example.com', password: ownerPassword, role: 'admin' })
  assert.equal(notAdmin.status, 401)

  const portal = await login(db, { email: OWNER_EMAIL, password: ownerPassword, role: 'admin' })
  assert.equal(portal.status, 200)
  const portalBody = await portal.json() as { user: { id: string; role: string } }
  assert.equal(portalBody.user.id, SEEDED_ID)
  assert.equal(portalBody.user.role, 'admin')
})

test('owner two-factor still blocks a session when the password is correct', async () => {
  const password = `owner-${crypto.randomUUID()}-Aa1!`
  const hashed = await hashPassword(password)
  const users = [user({
    id: SEEDED_ID,
    role: 'admin',
    email: OWNER_EMAIL,
    password_hash: hashed.hash,
    password_salt: hashed.salt,
    twofa_enabled: 1,
  })]
  const { db, sessions } = memoryDb(users)
  const res = await login(db, { email: OWNER_EMAIL, password, role: 'admin' })
  assert.equal(res.status, 200)
  const body = await res.json() as { twofa_required?: boolean; user?: unknown }
  assert.equal(body.twofa_required, true)
  assert.equal(body.user, undefined)
  assert.equal(sessions.length, 0)
})

test('the admin portal login asks for the admin account', () => {
  const source = readFileSync(path.join(process.cwd(), 'frontend/src/app/pages/LoginPage.tsx'), 'utf8')
  assert.match(source, /adminPortal \? 'admin' : \(chooseRoles \? role : undefined\)/)
})
