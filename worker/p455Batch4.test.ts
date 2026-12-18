// p455 (Dec 17 audit, Batch 4): behavior tests for 82, 84, 183, 186, 193.
// Run: copy into worker/ and run `npx tsx --test worker/p455Batch4.test.ts`
// from the repo root. Fails on pre-p455 code, passes after the p455
// backend scripts are applied.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { listDirectoryPros, deleteRealtorListing, addTransactionPhoto, updateTransactionDetails } from './db/queries'
import { directoryCategoryNames } from './services/leadCategories'

// ── helpers ────────────────────────────────────────────────────────────────
/** SQLite LIKE: % = any run, _ = one char, backslash escapes, ASCII case-insensitive. */
function likeMatch(pattern: string, value: string): boolean {
  let re = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
    else if (ch === '%') re += '.*'
    else if (ch === '_') re += '.'
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(re + '$', 'i').test(value)
}

function captureDb() {
  const calls: { sql: string; args: unknown[] }[] = []
  const db: any = {
    prepare(sql: string) {
      const stmt: any = {
        args: [] as unknown[],
        bind(...args: unknown[]) { stmt.args = args; calls.push({ sql, args }); return stmt },
        async first() { return null },
        async all() { return { results: [] } },
        async run() { return { meta: { changes: 0 } } },
      }
      return stmt
    },
  }
  return { db, calls }
}

// ── 82: Roofing must not match Waterproofing ───────────────────────────────
test('82: directory category pattern matches whole stored names only', async () => {
  const { db, calls } = captureDb()
  await listDirectoryPros(db, 'Roofing')
  const patterns = calls.flatMap((c) => c.args).filter((a): a is string => typeof a === 'string' && a.startsWith('%'))
  assert.ok(patterns.length > 0, 'expected LIKE patterns in the directory query')
  for (const p of patterns) {
    assert.equal(likeMatch(p, '["Waterproofing"]'), false, `pattern ${p} must not match Waterproofing`)
  }
  assert.ok(
    patterns.some((p) => likeMatch(p, '["Roofing"]')),
    'some pattern must still match a real Roofing pro',
  )
})

// ── 84: directory snow crosswalk ───────────────────────────────────────────
test('84: directory names for a snow service cover both snow trades', () => {
  assert.ok(directoryCategoryNames('Snow Plow').includes('snow removal'))
  assert.ok(directoryCategoryNames('Snow removal').includes('snow plow'))
  // …and nothing else leaks sideways.
  assert.deepEqual(directoryCategoryNames('Roofing'), ['roofing'])
})

// ── 183: listing delete never loses photos to a failed delete ────────────
function listingDb(failListingDelete: boolean) {
  const applied: string[] = []
  const makeStmt = (sql: string, owner: any) => {
    const stmt: any = {
      args: [] as unknown[],
      bind(...args: unknown[]) { stmt.args = args; return stmt },
      async first() {
        if (sql.includes('SELECT id FROM realtor_listings')) return { id: 'L1' }
        return null
      },
      async run() {
        if (failListingDelete && sql.includes('DELETE FROM realtor_listings')) {
          throw new Error('FOREIGN KEY constraint failed')
        }
        applied.push(sql)
        return { meta: { changes: 1 } }
      },
      _sql: sql,
    }
    return stmt
  }
  const db: any = {
    prepare(sql: string) { return makeStmt(sql, db) },
    async batch(stmts: any[]) {
      // D1 batch: transactional — a failure applies none of it.
      for (const s of stmts) {
        if (failListingDelete && s._sql.includes('DELETE FROM realtor_listings')) {
          throw new Error('FOREIGN KEY constraint failed')
        }
      }
      const out = []
      for (const s of stmts) { applied.push(s._sql); out.push({ meta: { changes: 1 } }) }
      return out
    },
  }
  return { db, applied }
}

test('183: photos are deleted only after (atomically with) the listing', async () => {
  const { db, applied } = listingDb(false)
  const ok = await deleteRealtorListing(db, 'L1', 'R1')
  assert.equal(ok, true)
  const photoAt = applied.findIndex((s) => s.includes('DELETE FROM realtor_listing_photos'))
  const listingAt = applied.findIndex((s) => s.includes('DELETE FROM realtor_listings'))
  assert.ok(listingAt >= 0 && photoAt > listingAt, 'listing delete must precede photo delete')
})

test('183: when the listing delete fails, no photo delete is applied', async () => {
  const { db, applied } = listingDb(true)
  await assert.rejects(() => deleteRealtorListing(db, 'L1', 'R1'))
  assert.equal(
    applied.some((s) => s.includes('DELETE FROM realtor_listing_photos')),
    false,
    'a failed listing delete must leave the photos untouched',
  )
})

// ── 193: Buy & Sell 10-photo cap holds under racing adds ─────────────────
test('193: two racing adds at 9 photos land exactly 10, never 11', async () => {
  let liveCount = 9
  const snapshotN = 9 // both racers read the count before either inserts
  const db: any = {
    prepare(sql: string) {
      const stmt: any = {
        bind() { return stmt },
        async first() {
          if (sql.includes('SELECT COUNT')) return { n: snapshotN }
          return null
        },
        async run() {
          if (sql.includes('INSERT INTO transaction_photos')) {
            if (sql.includes('WHERE (SELECT COUNT')) {
              // Atomic form: the cap is judged at insert time.
              if (liveCount >= 10) return { meta: { changes: 0 } }
              liveCount += 1
              return { meta: { changes: 1 } }
            }
            liveCount += 1
            return { meta: { changes: 1 } }
          }
          return { meta: { changes: 1 } }
        },
      }
      return stmt
    },
  }
  const first = await addTransactionPhoto(db, 'T1', 'key-a')
  const second = await addTransactionPhoto(db, 'T1', 'key-b')
  assert.ok(first, 'first add at 9 photos succeeds')
  assert.equal(second, null, 'second racing add is refused at the cap')
  assert.equal(liveCount, 10)
})

// ── 186: a no-address deal can be edited ──────────────────────────────────
test('186: empty property_address means "not given", not a failed save', async () => {
  const seen: string[] = []
  const db: any = {
    prepare(sql: string) {
      const stmt: any = {
        bind() { return stmt },
        async run() { seen.push(sql); return { meta: { changes: 1 } } },
        async first() { return null },
      }
      return stmt
    },
  }
  const ok = await updateTransactionDetails(db, 'T1', 'R1', {
    property_address: '', side: 'buyer', sale_price_cents: 250000_00,
  })
  assert.equal(ok, true)
  const update = seen.find((s) => s.includes('UPDATE transactions'))
  assert.ok(update, 'an UPDATE ran')
  assert.ok(update!.includes('side = ?'), 'the other fields still save')
  assert.equal(update!.includes('property_address = ?'), false, 'empty address does not move the field')
})
