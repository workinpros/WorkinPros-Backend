import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { adminOpsSnapshot } from './db/queries'

test('admin ops wallet follows the 30-day hold instead of raw pending status', async () => {
  const now = Date.now()
  const released = new Date(now - 40 * 86_400_000).toISOString()
  const holding = new Date(now + 10 * 86_400_000).toISOString()
  const db = {
    prepare(sql: string) {
      const stmt = {
        async all() {
          if (sql.includes('FROM representative_commissions') && sql.includes('amount_cents')) {
            return {
              results: [
                { status: 'pending', amount_cents: 300, release_at: released, payment_at: released, created_at: released, hold_days: 30 },
                { status: 'pending', amount_cents: 400, release_at: holding, payment_at: null, created_at: holding, hold_days: 30 },
                { status: 'paid', amount_cents: 300, release_at: released, payment_at: released, created_at: released, hold_days: 30 },
              ],
            }
          }
          return { results: [] }
        },
        async first() {
          return { n: 0 }
        },
        bind() {
          return stmt
        },
      }
      return stmt
    },
  } as unknown as D1Database

  const ops = await adminOpsSnapshot(db)
  assert.equal(ops.affiliates.available_cents, 300)
  assert.equal(ops.affiliates.pending_cents, 400)
  assert.equal(ops.affiliates.paid_cents, 300)
  assert.equal(ops.affiliates.reversed_cents, 0)
})
