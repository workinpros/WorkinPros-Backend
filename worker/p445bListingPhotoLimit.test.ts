// p445b: Realtor LISTING photos capped at 30 (Gabriel, Dec 17 — more
// than 10, decision 30), enforced in the backend only. Route-level,
// in-memory D1, like p406RealtorPhotoQuickJobs / realtorContactDec17.
//
// Invariants pinned here:
//  - The 30th photo lands, the 31st is a 400 with no row written and
//    the cover untouched (the cap lives inside the INSERT, so two
//    racing adds cannot both slip past a count check).
//  - A legacy listing already over 30 is grandfathered: the public
//    payload still returns every photo, nothing is truncated, and
//    adds stay blocked until it is back under 30.
//  - A new photo always appends LAST. Before this, sort defaulted to
//    0, so a photo added after a reorder landed second.
//  - The public payload shape/order is unchanged: photos
//    {id, key, caption, mime, sort} in sort order beside cover_key,
//    hidden listings excluded for a guest.
//  - Only listings moved: Buy & Sell (transaction) photos still cap
//    at 10 with the same wording.
//  - Ownership / media / mime checks and first-photo cover behaviour
//    are exactly as before.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { REALTOR_LISTING_PHOTO_LIMIT } from './db/queries'
import { realtorsRouter } from './routes/realtors'
import { transactionsRouter } from './routes/transactions'

const FUTURE = '2099-01-01T00:00:00.000Z'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: SQLInputValue[]) => ({
        sql,
        args,
        async run() {
          const res = sqlite.prepare(sql).run(...args)
          return { meta: { changes: Number(res.changes ?? 0) } }
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...args) }
        },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
    async batch(statements: { sql: string; args: SQLInputValue[] }[]) {
      return statements.map((s) => {
        const res = sqlite.prepare(s.sql).run(...s.args)
        return { meta: { changes: Number(res.changes ?? 0) } }
      })
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL,
      full_name TEXT, phone TEXT, avatar_key TEXT,
      status TEXT NOT NULL DEFAULT 'active', address TEXT,
      lat REAL, lng REAL,
      pro_signup_payment_required INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
      expires_at TEXT, created_at TEXT
    );
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL,
      stripe_customer_id TEXT, stripe_subscription_id TEXT, status TEXT NOT NULL,
      current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT, source TEXT, external_id TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, headline TEXT, brokerage TEXT, specialties TEXT,
      areas_served TEXT, areas_geo TEXT, years_experience REAL, photo_key TEXT,
      visibility TEXT NOT NULL DEFAULT 'live', bio TEXT,
      view_count INTEGER NOT NULL DEFAULT 0, banner_key TEXT, website TEXT,
      public_email TEXT, show_phone INTEGER, public_phone TEXT, contact TEXT,
      languages TEXT, deals_closed_before INTEGER,
      verified_status TEXT NOT NULL DEFAULT 'none',
      created_at TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE realtor_listings (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, title TEXT NOT NULL,
      subtitle TEXT, price_label TEXT, beds REAL, baths REAL, sqft INTEGER,
      status TEXT NOT NULL DEFAULT 'active', blurb TEXT, cover_key TEXT,
      sort INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE realtor_listing_photos (
      id TEXT PRIMARY KEY, listing_id TEXT NOT NULL, key TEXT NOT NULL,
      caption TEXT, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
    );
    CREATE TABLE realtor_photos (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, key TEXT NOT NULL,
      caption TEXT, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
    );
    CREATE TABLE media (
      id TEXT, key TEXT, owner_id TEXT, mime TEXT, size INTEGER, purpose TEXT
    );
    CREATE TABLE realtor_availability (
      realtor_id TEXT PRIMARY KEY, slots TEXT, updated_at TEXT
    );
    CREATE TABLE realtor_consult_requests (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL,
      requested_at TEXT, note TEXT, status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT, updated_at TEXT, reminder_sent_at TEXT,
      interest TEXT, listing_id TEXT
    );
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, client_id TEXT,
      property_address TEXT, side TEXT, title TEXT, sale_price_cents INTEGER,
      listing_id TEXT, cover_key TEXT,
      status TEXT NOT NULL DEFAULT 'active', created_at TEXT, updated_at TEXT
    );
    CREATE TABLE transaction_photos (
      id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, key TEXT NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
    );
  `)
  return { sqlite, db: d1(sqlite) }
}

const ctx = { waitUntil() {}, passThroughOnException() {} }

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}

async function actor(sqlite: DatabaseSync, id: string, role: string) {
  sqlite.prepare(
    "INSERT INTO users (id, role, email, full_name, status) VALUES (?, ?, ?, ?, 'active')",
  ).run(id, role, id + '@example.com', 'Name ' + id)
  const raw = 'p445b-' + id
  const now = Date.now()
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    'sess-' + id, id, await hashToken(raw),
    new Date(now + 6 * 86_400_000).toISOString(),
    new Date(now).toISOString(),
  )
  return { Authorization: 'Bearer ' + raw }
}

/** A publicly listed, paying realtor, same bar the public route checks. */
async function listedRealtor(sqlite: DatabaseSync, id = 'realtor-1') {
  const headers = await actor(sqlite, id, 'realtor')
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility)
     VALUES (?, 'Acme Realty', '["Providence, RI"]', 'live')`,
  ).run(id)
  sqlite.prepare(
    'INSERT INTO subscriptions (id, user_id, plan, status, current_period_end) VALUES (?, ?, ?, ?, ?)',
  ).run('sub-' + id, id, 'realtor_yearly', 'active', FUTURE)
  return headers
}

function media(sqlite: DatabaseSync, key: string, owner = 'realtor-1', mime = 'image/jpeg') {
  sqlite.prepare(
    "INSERT INTO media (id, key, owner_id, mime, size, purpose) VALUES (?, ?, ?, ?, 100, 'portfolio')",
  ).run('m-' + key, key, owner, mime)
  return key
}

function listing(
  sqlite: DatabaseSync, id: string,
  opts: { realtor?: string; status?: string; cover?: string | null } = {},
) {
  sqlite.prepare(
    `INSERT INTO realtor_listings (id, realtor_id, title, status, cover_key, sort, created_at)
     VALUES (?, ?, ?, ?, ?, 0, '2026-01-01T00:00:00.000Z')`,
  ).run(id, opts.realtor ?? 'realtor-1', 'House ' + id, opts.status ?? 'active', opts.cover ?? null)
}

/** n photos, sorts 0..n-1, keys/ids prefix-0 .. prefix-(n-1). */
function seedListingPhotos(sqlite: DatabaseSync, listingId: string, n: number, prefix: string) {
  for (let i = 0; i < n; i++) {
    const key = prefix + '-' + i + '.jpg'
    media(sqlite, key)
    sqlite.prepare(
      'INSERT INTO realtor_listing_photos (id, listing_id, key, caption, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      prefix + '-id-' + i, listingId, key, 'Room ' + i, i,
      '2026-01-01T00:00:' + String(i).padStart(2, '0') + '.000Z',
    )
  }
}

function rows(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]) {
  return sqlite.prepare(sql).all(...args) as any[]
}

function photoRows(sqlite: DatabaseSync, listingId: string) {
  return rows(
    sqlite,
    'SELECT * FROM realtor_listing_photos WHERE listing_id = ? ORDER BY sort, created_at',
    listingId,
  )
}

async function call(
  router: any, db: any, path: string, headers: any = {}, init: RequestInit = {},
) {
  return router.request(path, {
    ...init,
    headers: { ...headers, 'Content-Type': 'application/json', ...(init.headers as any) },
  }, envOf(db) as any, ctx as any)
}

function postListingPhoto(db: any, headers: any, listingId: string, key: string) {
  return call(realtorsRouter, db, '/me/realtor-listings/' + listingId + '/photos', headers, {
    method: 'POST', body: JSON.stringify({ key }),
  })
}

async function publicListings(db: any, realtorId = 'realtor-1') {
  const res = await call(realtorsRouter, db, '/realtors/' + realtorId)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  return body.listings as any[]
}

test('p445b listing photos: the limit is 30 and the 30th photo lands', async () => {
  assert.equal(REALTOR_LISTING_PHOTO_LIMIT, 30)
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  listing(sqlite, 'house-1', { cover: 'p-0.jpg' })
  seedListingPhotos(sqlite, 'house-1', 29, 'p')
  media(sqlite, 'thirtieth.jpg')

  const res = await postListingPhoto(db, h, 'house-1', 'thirtieth.jpg')
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(body.id)

  const photos = photoRows(sqlite, 'house-1')
  assert.equal(photos.length, 30)
  assert.equal(photos[29].key, 'thirtieth.jpg')
  assert.equal(photos[29].id, body.id)
  assert.equal(photos[29].sort, 29)
  // An existing cover is never replaced by an add.
  assert.equal(rows(sqlite, 'SELECT cover_key FROM realtor_listings WHERE id = ?', 'house-1')[0].cover_key, 'p-0.jpg')
})

test('p445b listing photos: the 31st is a 400, writes no row, leaves the cover alone', async () => {
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  // No cover set on purpose: a refused add must not promote one either.
  listing(sqlite, 'house-1', { cover: null })
  seedListingPhotos(sqlite, 'house-1', 30, 'p')
  media(sqlite, 'thirty-first.jpg')

  const res = await postListingPhoto(db, h, 'house-1', 'thirty-first.jpg')
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: 'A listing can have up to 30 photos' })

  const photos = photoRows(sqlite, 'house-1')
  assert.equal(photos.length, 30)
  assert.equal(photos.some((p) => p.key === 'thirty-first.jpg'), false)
  assert.equal(rows(sqlite, 'SELECT cover_key FROM realtor_listings WHERE id = ?', 'house-1')[0].cover_key, null)
})

test('p445b listing photos: a legacy listing over 30 keeps every photo, adds stay blocked', async () => {
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  listing(sqlite, 'house-legacy', { cover: 'old-0.jpg' })
  seedListingPhotos(sqlite, 'house-legacy', 35, 'old')

  // Grandfathered, never silently truncated.
  const listings = await publicListings(db)
  assert.equal(listings.length, 1)
  assert.equal(listings[0].photos.length, 35)
  assert.deepEqual(
    listings[0].photos.map((p: any) => p.key),
    Array.from({ length: 35 }, (_, i) => 'old-' + i + '.jpg'),
  )

  media(sqlite, 'one-more.jpg')
  const res = await postListingPhoto(db, h, 'house-legacy', 'one-more.jpg')
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: 'A listing can have up to 30 photos' })
  assert.equal(photoRows(sqlite, 'house-legacy').length, 35)
})

test('p445b listing photos: a photo added after a reorder goes last, not second', async () => {
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  listing(sqlite, 'house-1', { cover: 'p-0.jpg' })
  seedListingPhotos(sqlite, 'house-1', 3, 'p')

  const reorder = await call(realtorsRouter, db, '/me/realtor-listings/house-1/photos/order', h, {
    method: 'PUT',
    body: JSON.stringify({ photo_ids: ['p-id-2', 'p-id-1', 'p-id-0'] }),
  })
  assert.equal(reorder.status, 200)

  media(sqlite, 'added-later.jpg')
  const res = await postListingPhoto(db, h, 'house-1', 'added-later.jpg')
  assert.equal(res.status, 200)

  const photos = photoRows(sqlite, 'house-1')
  assert.deepEqual(photos.map((p) => p.key), ['p-2.jpg', 'p-1.jpg', 'p-0.jpg', 'added-later.jpg'])
  assert.equal(photos[3].sort, 3)
})

test('p445b listing photos: public payload is 30 in order beside cover_key, hidden excluded', async () => {
  const { sqlite, db } = openDb()
  await listedRealtor(sqlite)
  // Cover is deliberately not the first photo: both must ride along as-is.
  listing(sqlite, 'house-1', { cover: 'p-5.jpg' })
  seedListingPhotos(sqlite, 'house-1', 30, 'p')
  listing(sqlite, 'house-hidden', { status: 'hidden', cover: 'h-0.jpg' })
  seedListingPhotos(sqlite, 'house-hidden', 4, 'h')

  const listings = await publicListings(db)
  assert.equal(listings.length, 1)
  assert.equal(listings[0].id, 'house-1')
  assert.equal(listings[0].cover_key, 'p-5.jpg')
  assert.equal(listings[0].photos.length, 30)
  assert.deepEqual(
    listings[0].photos.map((p: any) => p.id),
    Array.from({ length: 30 }, (_, i) => 'p-id-' + i),
  )
  assert.deepEqual(
    listings[0].photos.map((p: any) => p.key),
    Array.from({ length: 30 }, (_, i) => 'p-' + i + '.jpg'),
  )
  // Unchanged shape, so the app viewer and the website read the same rows.
  assert.deepEqual(listings[0].photos[0], {
    id: 'p-id-0', key: 'p-0.jpg', caption: 'Room 0', mime: 'image/jpeg', sort: 0,
  })
  assert.equal(listings[0].photos[29].sort, 29)
})

test('p445b listing photos: first photo still becomes the cover, later ones append', async () => {
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  listing(sqlite, 'house-1')
  media(sqlite, 'first.jpg')
  media(sqlite, 'second.jpg')

  assert.equal((await postListingPhoto(db, h, 'house-1', 'first.jpg')).status, 200)
  assert.equal(rows(sqlite, 'SELECT cover_key FROM realtor_listings WHERE id = ?', 'house-1')[0].cover_key, 'first.jpg')

  assert.equal((await postListingPhoto(db, h, 'house-1', 'second.jpg')).status, 200)
  const photos = photoRows(sqlite, 'house-1')
  assert.deepEqual(photos.map((p) => [p.key, p.sort]), [['first.jpg', 0], ['second.jpg', 1]])
  assert.equal(rows(sqlite, 'SELECT cover_key FROM realtor_listings WHERE id = ?', 'house-1')[0].cover_key, 'first.jpg')
})

test('p445b listing photos: ownership, media and mime checks are unchanged', async () => {
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  await actor(sqlite, 'realtor-2', 'realtor')
  listing(sqlite, 'house-1')
  listing(sqlite, 'house-theirs', { realtor: 'realtor-2' })
  media(sqlite, 'mine.jpg')
  media(sqlite, 'theirs.jpg', 'realtor-2')
  media(sqlite, 'flyer.pdf', 'realtor-1', 'application/pdf')

  assert.equal((await postListingPhoto(db, h, 'house-theirs', 'mine.jpg')).status, 404)
  assert.equal((await postListingPhoto(db, h, 'house-1', 'theirs.jpg')).status, 400)
  assert.equal((await postListingPhoto(db, h, 'house-1', 'no-such-upload.jpg')).status, 400)
  assert.equal((await postListingPhoto(db, h, 'house-1', 'flyer.pdf')).status, 415)
  assert.equal(photoRows(sqlite, 'house-1').length, 0)
  assert.equal(photoRows(sqlite, 'house-theirs').length, 0)
})

test('p445b listing photos: Buy & Sell photos still cap at 10', async () => {
  const { sqlite, db } = openDb()
  const h = await listedRealtor(sqlite)
  sqlite.prepare(
    "INSERT INTO transactions (id, realtor_id, property_address, status) VALUES ('tx-1', 'realtor-1', '1 Main St', 'active')",
  ).run()
  for (let i = 0; i < 9; i++) {
    media(sqlite, 'tx-' + i + '.jpg')
    sqlite.prepare(
      'INSERT INTO transaction_photos (id, transaction_id, key, sort) VALUES (?, ?, ?, ?)',
    ).run('tx-id-' + i, 'tx-1', 'tx-' + i + '.jpg', i)
  }
  media(sqlite, 'tx-tenth.jpg')
  media(sqlite, 'tx-eleventh.jpg')
  // p455 (audit 194): a photo may only join a deal when it was uploaded
  // for that private purpose — the route-posted fixtures are deal uploads.
  sqlite.prepare("UPDATE media SET purpose = 'transaction' WHERE key IN ('tx-tenth.jpg', 'tx-eleventh.jpg')").run()
  const post = (key: string) => call(transactionsRouter, db, '/transactions/tx-1/photos', h, {
    method: 'POST', body: JSON.stringify({ key }),
  })

  assert.equal((await post('tx-tenth.jpg')).status, 200)
  const refused = await post('tx-eleventh.jpg')
  assert.equal(refused.status, 400)
  assert.deepEqual(await refused.json(), { error: 'A purchase or sale can have up to 10 photos' })
  assert.equal(rows(sqlite, 'SELECT * FROM transaction_photos WHERE transaction_id = ?', 'tx-1').length, 10)
})
