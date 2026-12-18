import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { deleteRealtorListing } from './db/queries'

type Call = { sql: string; args: unknown[] }

function fakeDb(owned: boolean): { db: D1Database; calls: Call[] } {
  const calls: Call[] = []
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            sql, args,
            async first() {
              calls.push({ sql, args })
              return owned ? { id: args[0] } : null
            },
            async run() {
              calls.push({ sql, args })
              const changes = sql.includes('DELETE FROM realtor_listings') && owned ? 1 : 0
              return { meta: { changes } }
            },
          }
        },
      }
    },
    // p455 (audit 183): the delete is one atomic batch — record each
    // statement in order and report the listing delete's change count.
    async batch(stmts: any[]) {
      return stmts.map((s: any) => {
        calls.push({ sql: s.sql, args: s.args })
        const changes = s.sql.includes('DELETE FROM realtor_listings') && owned ? 1 : 0
        return { meta: { changes } }
      })
    },
  }
  return { db: db as unknown as D1Database, calls }
}

test('deleteRealtorListing does not delete photos for another realtor listing', async () => {
  const { db, calls } = fakeDb(false)
  const ok = await deleteRealtorListing(db, 'listing-b', 'realtor-a')
  assert.equal(ok, false)
  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /SELECT id FROM realtor_listings WHERE id = \? AND realtor_id = \?/)
  assert.deepEqual(calls[0].args, ['listing-b', 'realtor-a'])
  assert.equal(calls.some((c) => c.sql.includes('realtor_listing_photos')), false)
})

test('deleteRealtorListing removes photos only after the listing is owned', async () => {
  const { db, calls } = fakeDb(true)
  const ok = await deleteRealtorListing(db, 'listing-a', 'realtor-a')
  assert.equal(ok, true)
  // Ownership SELECT first, then ONE atomic batch: unlink the consult
  // requests, delete the listing, and only then its photos (183).
  assert.equal(calls.length, 4)
  assert.match(calls[0].sql, /SELECT id FROM realtor_listings/)
  assert.match(calls[1].sql, /UPDATE realtor_consult_requests SET listing_id = NULL/)
  assert.deepEqual(calls[1].args, ['listing-a'])
  assert.match(calls[2].sql, /DELETE FROM realtor_listings WHERE id = \? AND realtor_id = \?/)
  assert.deepEqual(calls[2].args, ['listing-a', 'realtor-a'])
  assert.match(calls[3].sql, /DELETE FROM realtor_listing_photos WHERE listing_id = \?/)
  assert.deepEqual(calls[3].args, ['listing-a'])
})
