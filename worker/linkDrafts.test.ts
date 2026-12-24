// Per-person link maker (Gabriel, Dec 24, 2026): the bot creates a
// pre-filled draft with the secret key; the form reads it back by
// code; unknown services are refused; expired/used drafts read as
// missing; creates are rate-limited. No key is ever a real one here.
import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-ignore node:sqlite is a Node 22.5+ builtin without bundled types here.
import { DatabaseSync } from 'node:sqlite'
// @ts-ignore importing the worker entry with its .ts extension (tsx resolves it)
import worker from './index.ts'
import { getUsableLinkDraft, markLinkDraftUsed } from './services/linkDrafts'

const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT, category_group TEXT, icon TEXT, status TEXT DEFAULT 'approved', sort INTEGER DEFAULT 0);
CREATE TABLE security_events (id TEXT PRIMARY KEY, kind TEXT, ip TEXT, email TEXT, user_id TEXT, path TEXT, detail TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE link_drafts (code TEXT PRIMARY KEY, service TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '', zip TEXT NOT NULL DEFAULT '', answers_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);`)
db.prepare("INSERT INTO services (id, name, category_group, status, sort) VALUES ('s1', 'Plumbing', 'Home', 'approved', 1)").run()
db.prepare("INSERT INTO services (id, name, category_group, status, sort) VALUES ('s2', 'Roofing', 'Home', 'approved', 2)").run()

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() { const r = stmt.run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
    async batch(stmts: { sql: string; args: any[] }[]) {
      return stmts.map((st) => { const r = sqlite.prepare(st.sql).run(...st.args); return { meta: { changes: Number(r.changes ?? 0) } } })
    },
  } as any
}

const KEY = 'test-link-maker-key'
const env = { DB: d1(db), WORKER_ENV: 'local', LINK_MAKER_KEY: KEY } as any
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext

const create = (body: unknown, key?: string) =>
  worker.fetch(new Request('http://t/api/link-drafts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'x-link-maker-key': key } : {}) },
    body: JSON.stringify(body),
  }), env, ctx)
const read = (code: string) =>
  worker.fetch(new Request('http://t/api/link-drafts/' + code, { method: 'GET' }), env, ctx)

test('create without the key is refused', async () => {
  const res = await create({ service: 'Plumbing' })
  assert.equal(res.status, 401)
})

test('create with a wrong key is refused', async () => {
  const res = await create({ service: 'Plumbing' }, 'nope-nope-nope-nope')
  assert.equal(res.status, 401)
})

test('create with an unknown service is refused, never half-applied', async () => {
  const res = await create({ service: 'Banana peeling' }, KEY)
  assert.equal(res.status, 400)
})

test('create with the key stores a draft and returns its link path', async () => {
  const res = await create({
    service: 'Plumbing',
    title: 'Water heater died',
    details: 'Water heater died, water all over my basement, need help fast',
    zip: '02908',
    answers: { issue: 'Leak', budget_band: '$250–$500', bogus_field: 'x', urgency: 'Whenever lol' },
  }, KEY)
  assert.equal(res.status, 201)
  const body = await res.json() as any
  assert.match(body.code, /^[a-f0-9]{32}$/)
  assert.equal(body.path, `/post-project?d=${body.code}`)
  assert.ok(body.expires_at > new Date().toISOString())

  const got = await read(body.code)
  assert.equal(got.status, 200)
  const draft = (await got.json() as any).draft
  assert.equal(draft.service, 'Plumbing')
  assert.equal(draft.title, 'Water heater died')
  assert.equal(draft.details, 'Water heater died, water all over my basement, need help fast')
  assert.equal(draft.zip, '02908')
  // Answers are kept only when they fit the real questions: the
  // made-up field is dropped, and a budget value the form never
  // offers is dropped too — while a plainly-given answer stays.
  assert.equal(draft.answers.issue, 'Leak')
  assert.equal(draft.answers.budget_band, '$250–$500')
  assert.equal('bogus_field' in draft.answers, false)
  assert.equal('urgency' in draft.answers, false)
})

test('an alias service name settles on the registry name', async () => {
  const res = await create({ service: 'plumbing', title: 'Drip' }, KEY)
  assert.equal(res.status, 201)
  const body = await res.json() as any
  const got = await read(body.code)
  assert.equal((await got.json() as any).draft.service, 'Plumbing')
})

test('a malformed ZIP is dropped, not fatal', async () => {
  const res = await create({ service: 'Roofing', title: 'Roof leak', zip: 'abc' }, KEY)
  assert.equal(res.status, 201)
  const body = await res.json() as any
  const got = await read(body.code)
  assert.equal((await got.json() as any).draft.zip, '')
})

test('unknown and malformed codes read as missing', async () => {
  assert.equal((await read('f'.repeat(32))).status, 404)
  assert.equal((await read('not-a-code')).status, 404)
})

test('an expired draft reads as missing', async () => {
  const code = 'a'.repeat(32)
  db.prepare("INSERT INTO link_drafts (code, service, title, details, zip, answers_json, created_at, expires_at, used_at) VALUES (?, 'Plumbing', 'Old', '', '', '{}', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', NULL)").run(code)
  assert.equal(await getUsableLinkDraft(env.DB, code, new Date('2026-12-24T00:00:00.000Z')), null)
  assert.equal((await read(code)).status, 404)
})

test('a used draft reads as missing — one person, one job', async () => {
  const res = await create({ service: 'Plumbing', title: 'Sink' }, KEY)
  const body = await res.json() as any
  await markLinkDraftUsed(env.DB, body.code)
  assert.equal(await getUsableLinkDraft(env.DB, body.code), null)
  assert.equal((await read(body.code)).status, 404)
})

test('creates are rate-limited per the public-form pattern', async () => {
  let saw429 = false
  for (let i = 0; i < 30 && !saw429; i++) {
    const res = await create({ service: 'Plumbing', title: 'Flood ' + i }, KEY)
    if (res.status === 429) saw429 = true
  }
  assert.equal(saw429, true)
})
