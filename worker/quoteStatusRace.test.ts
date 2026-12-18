import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { declineQuoteIfSent, withdrawQuoteIfSent } from './db/queries'

function fakeDb(changes: number): { db: D1Database; sql: string; args: unknown[] } {
  const captured = { sql: '', args: [] as unknown[] }
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              captured.sql = sql
              captured.args = args
              return { meta: { changes } }
            },
          }
        },
      }
    },
  }
  return { db: db as unknown as D1Database, get sql() { return captured.sql }, get args() { return captured.args } }
}

test('declineQuoteIfSent only updates a pending quote on the owner project', async () => {
  const pending = fakeDb(1)
  assert.equal(await declineQuoteIfSent(pending.db, 'quote-1', 'owner-1'), true)
  assert.match(pending.sql, /status = 'sent'/)
  assert.match(pending.sql, /projects WHERE owner_id = \?/)
  assert.deepEqual(pending.args.slice(1), ['quote-1', 'owner-1'])

  const accepted = fakeDb(0)
  assert.equal(await declineQuoteIfSent(accepted.db, 'quote-1', 'owner-1'), false)
})

test('withdrawQuoteIfSent only updates a pending quote owned by the pro', async () => {
  const pending = fakeDb(1)
  assert.equal(await withdrawQuoteIfSent(pending.db, 'quote-1', 'pro-1'), true)
  assert.match(pending.sql, /pro_id = \? AND status = 'sent'/)
  assert.deepEqual(pending.args.slice(1), ['quote-1', 'pro-1'])

  const accepted = fakeDb(0)
  assert.equal(await withdrawQuoteIfSent(accepted.db, 'quote-1', 'pro-1'), false)
})
