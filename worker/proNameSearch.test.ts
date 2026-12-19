// Pro name/business search (p248, search Build 1): the backend q on
// GET /directory/pros used to be one whole-phrase LIKE, so a Pro who
// exists was missed for word order, extra spaces, or a trailing period —
// and q filters in SQL before the phone or website sees a row, so no
// app-side matcher could rescue the row. These tests pin the audit's
// examples (SEARCH-AUDIT-DEC12), the filler-word safety rule, and the
// parts that must not move: eligibility, category scope, rating order,
// LIMIT 100, and the partial searches the website already sends.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { listDirectoryPros } from './db/queries'
import { isListedDirectoryProRow } from './services/proVisibility'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() {
              const res = stmt.run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
            async first<T>() {
              return (stmt.get(...args) as T | undefined) ?? null
            },
            async all() {
              return { results: stmt.all(...args) }
            },
          }
        },
      }
    },
  } as any
}

interface SeedOpts {
  visibility?: string
  status?: string
  zip?: string
  rating?: number
  ratingCount?: number
  subscription?: string
  bio?: string
  email?: string
}

function makeDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, email TEXT, phone TEXT, status TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, bio TEXT, avg_rating REAL, rating_count INTEGER,
      logo_key TEXT, banner_key TEXT, verified_status TEXT, verified_tier INTEGER,
      years_in_business INTEGER, visibility TEXT, created_at TEXT
    );
    CREATE TABLE subscriptions (user_id TEXT, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
    CREATE TABLE profile_photos (pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT);
    CREATE TABLE media (key TEXT, mime TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
  `)
  const seed = (
    id: string, fullName: string, business: string,
    cats: string[] = ['General handyman'], opts: SeedOpts = {},
  ) => {
    sqlite.prepare('INSERT INTO users (id, full_name, email, status) VALUES (?, ?, ?, ?)')
      .run(id, fullName, opts.email ?? id + '@gmail.com', opts.status ?? 'active')
    sqlite.prepare(
      `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip,
         avg_rating, rating_count, visibility, bio, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-12-12')`,
    ).run(
      id, business, JSON.stringify(cats), opts.zip ?? '02908',
      opts.rating ?? 0, opts.ratingCount ?? 0, opts.visibility ?? 'live',
      opts.bio ?? null,
    )
    if (opts.subscription) {
      sqlite.prepare('INSERT INTO subscriptions (user_id, status) VALUES (?, ?)')
        .run(id, opts.subscription)
    }
  }
  return { db: d1(sqlite), seed }
}

function directoryDb() {
  const { db, seed } = makeDb()
  seed('bob', 'Robert Smith', 'Bob The Builder', ['General contracting'])
  seed('fix', 'Fiona Jones', 'Fix Things LLC')
  // Curly apostrophes stored, the way a phone keyboard saves them.
  seed('gabe', 'Gabe O’Brien', 'Gabe’s Plumbing', ['Plumbing'], { rating: 5, ratingCount: 1 })
  seed('pro_plumbing', 'Paula Reed', 'Pro Plumbing', ['Plumbing'], { rating: 4.5, ratingCount: 8 })
  seed('professional', 'Pat Lee', 'Professional Plumbing', ['Plumbing'], { rating: 4.9, ratingCount: 10 })
  seed('in_out', 'Ian Ortiz', 'In and Out Repairs')
  seed('king', 'Kim Ng', 'King Repairs')
  seed('realtor_repairs', 'Rita Ray', 'Realtor Repairs')
  seed('near_perfect', 'Nina Park', 'Near Perfect Painting', ['Interior painting'])
  seed('perfect_co', 'Pam Cole', 'Perfect Painting Co', ['Interior painting'])
  seed('smith_jones', 'Sam Jones', 'Smith-Jones & Sons')
  // Straight apostrophe stored this time.
  seed('dangelo', "Dan D'Angelo", "D'Angelo Electric", ['Electrical'])
  seed('emile', 'Émile Fortin', 'Émile Électrique', ['Electrical'])
  // Same name, never directory-eligible: search must not surface them.
  seed('hidden_bob', 'Robert Smith', 'Bob The Builder', ['General contracting'], { visibility: 'hidden' })
  seed('inactive_bob', 'Robert Smith', 'Bob The Builder', ['General contracting'], { status: 'suspended' })
  seed('nozip_bob', 'Robert Smith', 'Bob The Builder', ['General contracting'], { zip: '0290' })
  seed('nocats_bob', 'Robert Smith', 'Bob The Builder', [])
  return db
}

const ids = async (db: any, q?: string, category?: string) =>
  (await listDirectoryPros(db, category, q)).map((r: any) => r.user_id).sort()

// What the route actually returns: the query, then the route's own filter.
const listedIds = async (db: any, q: string, stripeLive: boolean) =>
  (await listDirectoryPros(db, undefined, q, { stripeLive }))
    .filter((r: any) => isListedDirectoryProRow(r, stripeLive))
    .map((r: any) => r.user_id)
    .sort()

test('audit examples: any word order, extra spaces, punctuation', async () => {
  const db = directoryDb()
  assert.deepEqual(await ids(db, 'Bob The Builder'), ['bob'])
  assert.deepEqual(await ids(db, 'Builder Bob'), ['bob'])
  assert.deepEqual(await ids(db, '  Bob    The   Builder  '), ['bob'])
  assert.deepEqual(await ids(db, 'Bob\tThe\nBuilder'), ['bob'])
  assert.deepEqual(await ids(db, 'bob the builder.'), ['bob'])
  assert.deepEqual(await ids(db, 'BUILDER, BOB!'), ['bob'])
  assert.deepEqual(await ids(db, 'Fix Things, LLC'), ['fix'])
  assert.deepEqual(await ids(db, 'fix things llc'), ['fix'])
  assert.deepEqual(await ids(db, 'LLC — fix... things!'), ['fix'])
  assert.deepEqual(await ids(db, 'Bob_Builder'), ['bob'])
})

test('apostrophe style is ignored in both directions', async () => {
  const db = directoryDb()
  // Stored curly, typed straight or not at all.
  assert.deepEqual(await ids(db, "Gabe's Plumbing"), ['gabe'])
  assert.deepEqual(await ids(db, 'gabes plumbing'), ['gabe'])
  assert.deepEqual(await ids(db, "O'Brien"), ['gabe'])
  assert.deepEqual(await ids(db, 'OBrien'), ['gabe'])
  // Stored straight, typed curly.
  assert.deepEqual(await ids(db, 'D’Angelo Electric'), ['dangelo'])
  // Accented capital typed as stored still matches (ASCII-only folding).
  assert.deepEqual(await ids(db, 'Émile'), ['emile'])
})

test('words can span person and business; every word must match', async () => {
  const db = directoryDb()
  assert.deepEqual(await ids(db, 'Smith builder'), ['bob'])
  assert.deepEqual(await ids(db, 'Robert Bob'), ['bob'])
  assert.deepEqual(await ids(db, 'sons smith jones'), ['smith_jones'])
  assert.deepEqual(await ids(db, 'Smith and Sons'), ['smith_jones'])
  assert.deepEqual(await ids(db, 'jones & sons'), ['smith_jones'])
  // One wrong word is still a miss — this is AND, not any-word search.
  assert.deepEqual(await ids(db, 'Bob Plumbing'), [])
  assert.deepEqual(await ids(db, 'Bob Builder Zebra'), [])
})

test('old website q keeps working: phrases, partials, one word', async () => {
  const db = directoryDb()
  assert.deepEqual(await ids(db, 'Bob The'), ['bob'])
  assert.deepEqual(await ids(db, 'build'), ['bob'])
  assert.deepEqual(await ids(db, 'uild'), ['bob'])
  assert.deepEqual(await ids(db, 'Fix Th'), ['fix'])
  assert.deepEqual(await ids(db, 'Bob'), ['bob'])
  // No q and blank q are the untouched directory: 13 eligible Pros.
  assert.equal((await ids(db)).length, 13)
  assert.equal((await ids(db, '   ')).length, 13)
  // Punctuation alone names nobody, and % / _ are not wildcards anymore.
  assert.deepEqual(await ids(db, '%'), [])
  assert.deepEqual(await ids(db, '_'), [])
  assert.deepEqual(await ids(db, '%%_.'), [])
})

test('filler is dropped only when no name in scope carries it', async () => {
  const db = directoryDb()
  // Nobody named Bob carries the filler, so it falls away.
  assert.deepEqual(await ids(db, 'pro Bob Builder'), ['bob'])
  assert.deepEqual(await ids(db, 'pros Bob'), ['bob'])
  assert.deepEqual(await ids(db, 'Bob near me'), ['bob'])
  assert.deepEqual(await ids(db, 'nearby Bob'), ['bob'])
  assert.deepEqual(await ids(db, 'realtor Bob'), ['bob'])
  assert.deepEqual(await ids(db, 'in Bob Builder'), ['bob'])
  // Exact names win whole: filler that IS part of a name is never dropped,
  // and a whole word never hides inside a longer one.
  assert.deepEqual(await ids(db, 'Pro Plumbing'), ['pro_plumbing'])
  assert.deepEqual(await ids(db, 'in repairs'), ['in_out'])
  assert.deepEqual(await ids(db, 'Near Perfect'), ['near_perfect'])
  assert.deepEqual(await ids(db, 'Realtor Repairs'), ['realtor_repairs'])
  // Filler alone is an ordinary substring search, as before.
  assert.deepEqual(await ids(db, 'pro'), ['pro_plumbing', 'professional'])
})

test('eligibility, category scope, and rating order do not move', async () => {
  const db = directoryDb()
  // Hidden / inactive / short-ZIP / no-trade Bobs stay out.
  assert.deepEqual(await ids(db, 'Builder Bob'), ['bob'])
  // q still ANDs with the category, on the exact pass and the fallback.
  assert.deepEqual(await ids(db, 'Pro Plumbing', 'Plumbing'), ['pro_plumbing'])
  assert.deepEqual(await ids(db, 'Pro Plumbing', 'Roofing'), [])
  assert.deepEqual(await ids(db, "pro Gabe's", 'Plumbing'), ['gabe'])
  assert.deepEqual(await ids(db, 'Builder Bob', 'Plumbing'), [])
  // Same order as always: average rating, then review count, then newest.
  const ordered = (await listDirectoryPros(db, undefined, 'plumbing'))
    .map((r: any) => r.user_id)
  assert.deepEqual(ordered, ['gabe', 'professional', 'pro_plumbing'])
})

test('q filters in SQL before LIMIT 100, and the limit itself stays', async () => {
  const { db, seed } = makeDb()
  for (let i = 0; i < 105; i += 1) {
    seed('filler_' + i, 'Aaa Person ' + i, 'Aaa Company ' + i, ['Plumbing'],
      { rating: 5, ratingCount: 50 })
  }
  seed('zelda', 'Zelda Unique', 'Unique Zelda Works', ['Plumbing'])
  // The unrated Pro is past the nationwide 100 with no search...
  const all = await listDirectoryPros(db)
  assert.equal(all.length, 100)
  assert.equal(all.some((r: any) => r.user_id === 'zelda'), false)
  // ...but a name search reaches her, because q runs before the limit.
  assert.deepEqual(await ids(db, 'works zelda'), ['zelda'])
  assert.deepEqual(await ids(db, 'pro Zelda near me'), ['zelda'])
})

test('an exact filler name the route will drop does not suppress the fallback', async () => {
  // SQL eligibility is not the whole listing rule: the route also drops
  // QA fixtures, incomplete rows, and (Stripe live) unpaid Pros. Counting
  // such a row as the exact "Pro Plumbing" would return an empty list
  // instead of the other plumbing Pros.
  {
    const { db, seed } = makeDb()
    seed('exact', 'Paula Reed', 'Pro Plumbing', ['Plumbing'],
      { rating: 5, ratingCount: 9, subscription: 'canceled' })
    seed('professional', 'Pat Lee', 'Professional Plumbing', ['Plumbing'],
      { subscription: 'active' })
    seed('gabe', 'Gabe Reed', 'Gabe’s Plumbing', ['Plumbing'],
      { subscription: 'trialing' })
    // Stripe live: the unpaid exact business is not listed, so "pro" is
    // filler here and the meaningful word finds the listed Pros.
    assert.deepEqual(await listedIds(db, 'Pro Plumbing', true), ['gabe', 'professional'])
    // Stripe not live: that same business IS listed, so no broadening.
    assert.deepEqual(await listedIds(db, 'Pro Plumbing', false), ['exact'])
  }
  {
    // A paying exact business still wins whole under live Stripe.
    const { db, seed } = makeDb()
    seed('exact', 'Paula Reed', 'Pro Plumbing', ['Plumbing'], { subscription: 'active' })
    seed('professional', 'Pat Lee', 'Professional Plumbing', ['Plumbing'],
      { subscription: 'active' })
    assert.deepEqual(await listedIds(db, 'Pro Plumbing', true), ['exact'])
  }
  {
    // QA fixture carrying the filler as a whole word.
    const { db, seed } = makeDb()
    seed('smoke', 'Paula Reed', 'Smoke Pro Plumbing', ['Plumbing'], { email: 'smoke@example.invalid' })
    seed('professional', 'Pat Lee', 'Professional Plumbing', ['Plumbing'])
    assert.deepEqual(await listedIds(db, 'Pro Plumbing', false), ['professional'])
  }
  {
    // Incomplete row SQL lets through: categories '[""]' parse to no trades.
    const { db, seed } = makeDb()
    seed('exact', 'Paula Reed', 'Pro Plumbing', [''])
    seed('professional', 'Pat Lee', 'Professional Plumbing', ['Plumbing'])
    assert.deepEqual(await listedIds(db, 'Pro Plumbing', false), ['professional'])
  }
})

test('person + service ZIP, name-gated (p248c)', async () => {
  const { db, seed } = makeDb()
  seed('bob', 'Robert Smith', 'Bob The Builder', ['Roofing'],
    { zip: '02908', bio: 'Zebra work all over Providence' })
  seed('bob_far', 'Robert Smith', 'Bob The Builder', ['Roofing'], { zip: '02860' })
  seed('pro_plumbing', 'Paula Reed', 'Pro Plumbing', ['Plumbing'], { zip: '02908' })
  seed('professional', 'Pat Lee', 'Professional Plumbing', ['Plumbing'], { zip: '02908' })
  // Person + ZIP in any order picks the right Bob; filler still falls away.
  assert.deepEqual(await ids(db, 'Bob 02908'), ['bob'])
  assert.deepEqual(await ids(db, '02908 Bob'), ['bob'])
  assert.deepEqual(await ids(db, 'Builder, Bob — 02908!'), ['bob'])
  assert.deepEqual(await ids(db, 'Bob in 02860'), ['bob_far'])
  // Wrong ZIP is a miss, name alone still finds both.
  assert.deepEqual(await ids(db, 'Bob 99999'), [])
  assert.deepEqual(await ids(db, 'Builder Bob'), ['bob', 'bob_far'])
  // A ZIP alone names nobody: no new public ZIP directory.
  assert.deepEqual(await ids(db, '02908'), [])
  assert.deepEqual(await ids(db, 'pro 02860'), [])
  // The exact filler name still wins whole, ZIP word included.
  assert.deepEqual(await ids(db, 'Pro Plumbing 02908'), ['pro_plumbing'])
  // No leakage: bio and category words are not searchable.
  assert.deepEqual(await ids(db, 'Bob Zebra'), [])
  assert.deepEqual(await ids(db, 'Bob Roofing'), [])
})

test('flattening stays shallow for D1 expression-depth cap (p248 fix)', async () => {
  // Production D1 caps expression depth at 100; local SQLite does not,
  // which is how the original single ~53-REPLACE chain shipped and then
  // 500d. Pin the generated SQL: staged CTEs, never more than eight
  // nested REPLACEs in one expression.
  const seen: string[] = []
  const fake = {
    prepare(sql: string) {
      seen.push(sql)
      return { bind: () => ({ all: async () => ({ results: [] }) }) }
    },
  } as any
  await listDirectoryPros(fake, undefined, 'Bob')
  assert.equal(seen.length, 1)
  assert.match(seen[0], /pro_flat_1 AS/)
  assert.equal(seen[0].includes('REPLACE('.repeat(9)), false)
  assert.equal(seen[0].includes('REPLACE('.repeat(8)), true)
})

test('#91: unaccented typing finds accented names, accented typing still lands', async () => {
  const db = directoryDb()
  assert.deepEqual(await ids(db, 'emile'), ['emile'])
  assert.deepEqual(await ids(db, 'emile fortin'), ['emile'])
  assert.deepEqual(await ids(db, 'ÉMILE'), ['emile'])
  assert.deepEqual(await ids(db, 'emile electrique'), ['emile'])
  const { db: db2, seed } = makeDb()
  seed('jose', 'José Núñez', 'Núñez Painting', ['Interior painting'])
  assert.deepEqual(await ids(db2, 'jose nunez'), ['jose'])
  assert.deepEqual(await ids(db2, 'josé núñez'), ['jose'])
  assert.deepEqual(await ids(db2, 'nunez'), ['jose'])
})

test('#90: a service typed with "and" finds Pros stored with "&" (and back)', async () => {
  const { db, seed } = makeDb()
  seed('packer', 'Pat Packer', 'Pack It Right', ['Packing & Unpacking'])
  seed('other', 'Otto Mover', 'Otto Moves', ['Local Moving'])
  assert.deepEqual(await ids(db, undefined, 'Packing and Unpacking'), ['packer'])
  assert.deepEqual(await ids(db, undefined, 'Packing & Unpacking'), ['packer'])
  assert.deepEqual(await ids(db, undefined, 'packing and unpacking'), ['packer'])
})
