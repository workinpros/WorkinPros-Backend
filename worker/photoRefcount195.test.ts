// #195 + #196 (Dec 18 2026): stored photos are reference-counted.
//  #195: deleting a listing (or a deal) removes its photo files when nothing
//        else uses them — they no longer stay readable by link forever.
//  #196: a photo used in two places (portfolio + listing cover, two listings,
//        a deal cover reused as a listing photo) survives deleting one use.
// Synthetic rows only, full migration chain, foreign keys ON, R2 is a fake
// that records deletes. Account deletion keeps removing everything it owns.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { realtorsRouter } from './routes/realtors'
import { prosRouter } from './routes/pros'
import { transactionsRouter } from './routes/transactions'
import { REFERENCE_PROBES, releaseMediaKeys, sweepOrphanMedia } from './services/orphanMedia'
import { deletePersonAccount } from './services/accountDeletion'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: SQLInputValue[]) => ({
        sql, args,
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
        async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...args) } },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      sqlite.exec('BEGIN')
      try {
        const out = stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))
        sqlite.exec('COMMIT')
        return out
      } catch (e) { sqlite.exec('ROLLBACK'); throw e }
    },
  }
}

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
function freshDb() {
  const sqlite = new DatabaseSync(':memory:')
  for (const f of readdirSync(migrationsDir).filter((x) => x.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(migrationsDir, f), 'utf8'))
  }
  sqlite.exec('PRAGMA foreign_keys = ON')
  return sqlite
}

const now = new Date().toISOString()
const future = new Date(Date.now() + 90 * 86400_000).toISOString()

function setup() {
  const sqlite = freshDb()
  const r2Deleted: string[] = []
  let r2Fail = false
  const env = {
    DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost',
    MEDIA: { delete: async (k: string) => { if (r2Fail) throw new Error('r2 down'); r2Deleted.push(k) } },
  } as any
  const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
  const get = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).get(...a) as any
  const mediaRow = (key: string) => get('SELECT key FROM media WHERE key = ?', key) != null
  const user = async (id: string, role: string) => {
    run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,created_at) VALUES (?,?,?,'x','x',?,?)",
      id, role, id + '@example.com', id, now)
    run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
      's-' + id, id, await hashToken('sess-' + id), future, now)
  }
  const media = (key: string, owner: string, purpose = 'portfolio') =>
    run("INSERT INTO media (id,key,owner_id,mime,size,purpose,created_at) VALUES (?,?,?,'image/jpeg',10,?,?)",
      'm-' + key, key, owner, purpose, now)
  const req = (id: string, method: string) => ({
    method, headers: { Authorization: 'Bearer sess-' + id, 'Content-Type': 'application/json' },
  })
  return {
    sqlite, env, run, get, mediaRow, user, media, req, r2Deleted,
    failR2: (on: boolean) => { r2Fail = on },
  }
}

async function realtorWorld() {
  const w = setup()
  await w.user('rr', 'realtor')
  w.run("INSERT INTO realtor_profiles (user_id,brokerage,visibility) VALUES ('rr','RR Realty','live')")
  for (const k of ['port/shared.jpg', 'list/a-only.jpg', 'list/shared-ab.jpg', 'list/a-cover.jpg', 'list/b-only.jpg']) {
    w.media(k, 'rr')
  }
  // Portfolio photo that is ALSO listing B's cover (#196 cover case).
  w.run("INSERT INTO realtor_photos (id,realtor_id,key) VALUES ('rp1','rr','port/shared.jpg')")
  w.run(`INSERT INTO realtor_listings (id,realtor_id,title,status,cover_key) VALUES
         ('LA','rr','A house','active','list/a-cover.jpg'),
         ('LB','rr','B house','active','port/shared.jpg')`)
  w.run(`INSERT INTO realtor_listing_photos (id,listing_id,key,sort) VALUES
         ('pa1','LA','list/a-cover.jpg',0), ('pa2','LA','list/a-only.jpg',1), ('pa3','LA','list/shared-ab.jpg',2),
         ('pb1','LB','list/shared-ab.jpg',0), ('pb2','LB','list/b-only.jpg',1)`)
  return w
}

test('#196: deleting a portfolio photo that is also a listing cover keeps the file', async () => {
  const w = await realtorWorld()
  const res = await realtorsRouter.request('http://x/me/realtor-profile/photos/rp1', w.req('rr', 'DELETE'), w.env)
  assert.equal(res.status, 200)
  assert.deepEqual(w.r2Deleted, [], 'the cover file must not be deleted')
  assert.ok(w.mediaRow('port/shared.jpg'))
  assert.equal(w.get("SELECT cover_key FROM realtor_listings WHERE id='LB'").cover_key, 'port/shared.jpg')
  assert.equal(w.get("SELECT COUNT(*) n FROM realtor_photos").n, 0)
})

test('#195 + #196: deleting a listing removes its own files and keeps shared ones', async () => {
  const w = await realtorWorld()
  const res = await realtorsRouter.request('http://x/me/realtor-listings/LA', w.req('rr', 'DELETE'), w.env)
  assert.equal(res.status, 200)
  assert.deepEqual([...w.r2Deleted].sort(), ['list/a-cover.jpg', 'list/a-only.jpg'])
  assert.equal(w.mediaRow('list/a-cover.jpg'), false)
  assert.equal(w.mediaRow('list/a-only.jpg'), false)
  // Shared with listing B: file and media row stay.
  assert.ok(w.mediaRow('list/shared-ab.jpg'))
  assert.equal(w.get("SELECT COUNT(*) n FROM realtor_listing_photos WHERE listing_id='LB'").n, 2)
  assert.equal(w.get("SELECT COUNT(*) n FROM realtor_listings WHERE id='LA'").n, 0)
})

test('#195: another realtor cannot trigger deletes by naming a listing they do not own', async () => {
  const w = await realtorWorld()
  await w.user('rx', 'realtor')
  w.run("INSERT INTO realtor_profiles (user_id,brokerage,visibility) VALUES ('rx','X Realty','live')")
  const res = await realtorsRouter.request('http://x/me/realtor-listings/LA', w.req('rx', 'DELETE'), w.env)
  assert.equal(res.status, 404)
  assert.deepEqual(w.r2Deleted, [])
  assert.equal(w.get("SELECT COUNT(*) n FROM realtor_listing_photos WHERE listing_id='LA'").n, 3)
})

test('#196: deleting a listing photo used on two listings keeps it; a sole-use photo goes', async () => {
  const w = await realtorWorld()
  let res = await realtorsRouter.request('http://x/me/realtor-listings/LA/photos/pa3', w.req('rr', 'DELETE'), w.env)
  assert.equal(res.status, 200)
  assert.deepEqual(w.r2Deleted, [])
  assert.ok(w.mediaRow('list/shared-ab.jpg'))
  // The cover photo of A, used nowhere else: deleted, and the cover moves on.
  res = await realtorsRouter.request('http://x/me/realtor-listings/LA/photos/pa1', w.req('rr', 'DELETE'), w.env)
  assert.equal(res.status, 200)
  assert.deepEqual(w.r2Deleted, ['list/a-cover.jpg'])
  assert.equal(w.get("SELECT cover_key FROM realtor_listings WHERE id='LA'").cover_key, 'list/a-only.jpg')
})

test('#196: a Pro portfolio photo reused as the banner survives; an unused one is deleted', async () => {
  const w = setup()
  await w.user('pp', 'pro')
  w.media('work/banner.jpg', 'pp'); w.media('work/plain.jpg', 'pp')
  w.run(`INSERT INTO pro_profiles (user_id,business_name,categories,banner_key,visibility)
         VALUES ('pp','PP Co','["Plumbing"]','work/banner.jpg','live')`)
  w.run("INSERT INTO profile_photos (id,pro_id,key) VALUES ('ph1','pp','work/banner.jpg'),('ph2','pp','work/plain.jpg')")
  assert.equal((await prosRouter.request('http://x/me/pro-profile/photos/ph1', w.req('pp', 'DELETE'), w.env)).status, 200)
  assert.deepEqual(w.r2Deleted, [], 'banner_key still points at it')
  assert.equal((await prosRouter.request('http://x/me/pro-profile/photos/ph2', w.req('pp', 'DELETE'), w.env)).status, 200)
  assert.deepEqual(w.r2Deleted, ['work/plain.jpg'])
  assert.equal(w.mediaRow('work/plain.jpg'), false)
})

test('#195/#196: deleting a deal removes its own photos and cover, keeps a photo also on a listing', async () => {
  const w = await realtorWorld()
  w.media('tx/only.jpg', 'rr', 'transaction'); w.media('tx/cover.jpg', 'rr', 'transaction')
  w.run(`INSERT INTO transactions (id,realtor_id,property_address,status,cover_key)
         VALUES ('T1','rr','1 Main St','active','tx/cover.jpg')`)
  w.run(`INSERT INTO transaction_photos (id,transaction_id,key,sort) VALUES
         ('tp1','T1','tx/cover.jpg',0), ('tp2','T1','tx/only.jpg',1), ('tp3','T1','list/b-only.jpg',2)`)
  const res = await transactionsRouter.request('http://x/transactions/T1', w.req('rr', 'DELETE'), w.env)
  assert.equal(res.status, 200)
  assert.deepEqual([...w.r2Deleted].sort(), ['tx/cover.jpg', 'tx/only.jpg'])
  assert.ok(w.mediaRow('list/b-only.jpg'), 'still a photo on listing B')
  assert.equal(w.get("SELECT COUNT(*) n FROM transaction_photos").n, 0)
})

test('releaseMediaKeys: R2 failure keeps the media row so the orphan sweep retries it', async () => {
  const w = setup()
  await w.user('u1', 'pro')
  w.media('lost.jpg', 'u1')
  w.failR2(true)
  const out = await releaseMediaKeys(w.env, ['lost.jpg'])
  assert.deepEqual(out, { deleted: [], kept: [], failed: ['lost.jpg'] })
  assert.ok(w.mediaRow('lost.jpg'))
  w.failR2(false)
  const swept = await sweepOrphanMedia(w.env, Date.now() + 8 * 86400_000)
  assert.equal(swept.deleted, 1)
  assert.deepEqual(w.r2Deleted, ['lost.jpg'])
})

test('releaseMediaKeys: verification uploads and verification references are never deleted', async () => {
  const w = setup()
  await w.user('u2', 'pro')
  w.media('doc/license.jpg', 'u2', 'verification')
  w.media('doc/other.jpg', 'u2')
  w.run(`INSERT INTO pro_verifications (user_id, other_keys) VALUES ('u2', '["doc/other.jpg"]')`)
  const out = await releaseMediaKeys(w.env, ['doc/license.jpg', 'doc/other.jpg', null, '', 'doc/other.jpg'])
  assert.deepEqual(out.deleted, [])
  assert.deepEqual([...out.kept].sort(), ['doc/license.jpg', 'doc/other.jpg'])
  assert.deepEqual(w.r2Deleted, [])
})

test('guard: every key-holding column in the schema has a reference probe', () => {
  const sqlite = freshDb()
  // Columns named like keys that never hold a stored file.
  const NOT_FILES = new Set([
    'app_config.key', 'media.key', 'phone_tap_dedupe.viewer_key', 'portal_view_dedupe.viewer_key',
    'profile_view_dedupe.viewer_key', 'referral_credits.month_key',
    'representative_ledger_events.idempotency_key', 'representative_payouts.period_key',
    // #81: a pending-delete queue — the key names a file being removed, never one to keep.
    'media_delete_retries.key',
  ])
  const missing: string[] = []
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'mig%' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]
  for (const { name } of tables) {
    for (const col of sqlite.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]) {
      if (!/(^key$|_key$|_keys$)/.test(col.name)) continue
      const id = `${name}.${col.name}`
      if (NOT_FILES.has(id)) continue
      const probed = REFERENCE_PROBES.some((sql) =>
        new RegExp(`FROM ${name} WHERE (instr\\()?${col.name}\\b`).test(sql))
      if (!probed) missing.push(id)
    }
  }
  assert.deepEqual(missing, [], 'add a probe in orphanMedia.ts (or list the column in NOT_FILES if it never holds a file)')
})

test('account deletion still removes every file the account owns, shared or not', async () => {
  const w = await realtorWorld()
  const done = await deletePersonAccount(w.env, 'rr')
  assert.equal(done.ok, true)
  for (const k of ['port/shared.jpg', 'list/a-only.jpg', 'list/shared-ab.jpg', 'list/a-cover.jpg', 'list/b-only.jpg']) {
    assert.ok(w.r2Deleted.includes(k), `${k} should be deleted with the account`)
  }
})
