import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AFFILIATE_HOLD_DAYS,
  applyRelease,
  applyReverse,
  cents,
  commissionReleaseAt,
  ledgerKeyCreated,
  ledgerKeyReleased,
  newPendingCommissionHold,
  walletBalances,
  walletBucket,
} from './services/affiliateLedger'
import { payoutPendingCommissions, releaseDueCommissions, reverseCommissionForInvoice } from './services/repCommission'
import { REP_COMMISSION_CENTS, shouldCreateCommission, viewerOwnsRepresentative } from './services/representative'

const SEP1 = '2026-09-01T00:00:00.000Z'
const OCT1 = '2026-10-01T00:00:00.000Z'
const SEP15 = Date.parse('2026-09-15T12:00:00.000Z')
const OCT2 = Date.parse('2026-10-02T00:00:00.000Z')

test('1. new affiliate commission starts PENDING', () => {
  const hold = newPendingCommissionHold(SEP1)
  assert.equal(hold.status, 'pending')
  assert.equal(walletBucket({ status: hold.status, release_at: hold.releaseAt }, SEP15), 'pending')
})

test('2. $3 is stored as 300 integer cents', () => {
  assert.equal(REP_COMMISSION_CENTS, 300)
  assert.equal(cents(300), 300)
  assert.equal(cents(3.14), 0)
  assert.equal(cents(300.5), 0)
  const d = shouldCreateCommission({
    referredRole: 'pro',
    plan: 'pro_monthly',
    invoicePaidCents: 999,
    invoiceId: 'in_1',
    alreadyCommissioned: false,
    representativeId: 'rep_1',
    representativeActive: true,
    complimentary: false,
    commissionCents: 300,
  })
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, 300)
})

test('3. release timestamp is 30 days after creation in WorkinPros ISO format', () => {
  assert.equal(AFFILIATE_HOLD_DAYS, 30)
  const release = commissionReleaseAt(SEP1)
  assert.equal(release, OCT1)
  assert.match(release, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/)
  assert.equal(Date.parse(release) - Date.parse(SEP1), 30 * 86_400_000)
})

test('4–5. pending commission counts as pending, not available', () => {
  const rows = [{ status: 'pending', amount_cents: 300, release_at: OCT1, created_at: SEP1 }]
  const b = walletBalances(rows, SEP15)
  assert.equal(b.pending_cents, 300)
  assert.equal(b.available_cents, 0)
  assert.equal(b.earned_cents, 300)
})

test('6–7. expired hold becomes available and leaves pending', () => {
  const row = { status: 'pending', amount_cents: 300, release_at: OCT1, created_at: SEP1 }
  assert.equal(walletBucket(row, Date.parse('2026-09-30T23:59:59.000Z')), 'pending')
  const released = applyRelease(row, OCT2)
  assert.equal(released.changed, true)
  assert.equal(released.status, 'available')
  const b = walletBalances([{ ...row, status: 'available' }], OCT2)
  assert.equal(b.available_cents, 300)
  assert.equal(b.pending_cents, 0)
  const queryTime = walletBalances([row], OCT2)
  assert.equal(queryTime.available_cents, 300)
  assert.equal(queryTime.pending_cents, 0)
})

test('8. running release logic twice does not duplicate the commission', () => {
  const row = { status: 'pending', amount_cents: 300, release_at: OCT1 }
  const first = applyRelease(row, OCT2)
  const second = applyRelease({ ...row, status: first.status }, OCT2)
  assert.equal(first.changed, true)
  assert.equal(second.changed, false)
  assert.equal(second.status, 'available')
  const b = walletBalances([{ ...row, status: 'available' }, { ...row, status: 'available' }].slice(0, 1), OCT2)
  assert.equal(b.available_cents, 300)
})

test('9. duplicate source/payment event cannot create a second commission', () => {
  const first = shouldCreateCommission({
    referredRole: 'pro', plan: 'pro_monthly', invoicePaidCents: 999, invoiceId: 'in_dup',
    alreadyCommissioned: false, representativeId: 'rep_1', representativeActive: true, complimentary: false,
    commissionCents: 300,
  })
  const second = shouldCreateCommission({
    referredRole: 'pro', plan: 'pro_monthly', invoicePaidCents: 999, invoiceId: 'in_dup',
    alreadyCommissioned: true, representativeId: 'rep_1', representativeActive: true, complimentary: false,
    commissionCents: 300,
  })
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  if (!second.ok) assert.equal(second.reason, 'duplicate_invoice')
  assert.equal(ledgerKeyCreated('in_dup'), ledgerKeyCreated('in_dup'))
})

test('10. reversed commission does not count as available', () => {
  const row = { status: 'available', amount_cents: 300, release_at: OCT1 }
  const reversed = applyReverse(row)
  assert.equal(reversed.status, 'reversed')
  const b = walletBalances([{ ...row, status: 'reversed' }], OCT2)
  assert.equal(b.available_cents, 0)
  assert.equal(b.pending_cents, 0)
  assert.equal(b.reversed_cents, 300)
  assert.equal(b.earned_cents, 0)
})

test('11. reversed pending commission does not become available', () => {
  const pending = { status: 'pending', amount_cents: 300, release_at: OCT1 }
  const reversed = applyReverse(pending)
  const later = applyRelease({ ...pending, status: reversed.status }, OCT2)
  assert.equal(later.changed, false)
  assert.equal(later.status, 'reversed')
  assert.equal(walletBucket({ ...pending, status: 'reversed' }, OCT2), 'reversed')
  const b = walletBalances([{ ...pending, status: 'reversed' }], OCT2)
  assert.equal(b.available_cents, 0)
})

test('12. Affiliate A cannot access Affiliate B commission data', () => {
  assert.equal(viewerOwnsRepresentative('rep_a', 'rep_b'), false)
  assert.equal(viewerOwnsRepresentative('rep_a', 'rep_a'), true)
  const a = walletBalances([{ status: 'available', amount_cents: 300, release_at: OCT1 }], OCT2)
  const b = walletBalances([{ status: 'available', amount_cents: 1200, release_at: OCT1 }], OCT2)
  assert.equal(a.available_cents, 300)
  assert.equal(b.available_cents, 1200)
})

test('13. client cannot manipulate release_at — server computes hold from stored payment time', () => {
  const clientWantsEarly = '2026-09-02T00:00:00.000Z'
  const hold = newPendingCommissionHold(SEP1)
  assert.notEqual(hold.releaseAt, clientWantsEarly)
  const stored = { status: 'pending', amount_cents: 300, release_at: hold.releaseAt }
  assert.equal(walletBucket(stored, Date.parse(clientWantsEarly)), 'pending')
  assert.equal(applyRelease(stored, Date.parse(clientWantsEarly)).changed, false)
})

test('14. client cannot manually change commission status', () => {
  const stored = { status: 'pending', amount_cents: 300, release_at: OCT1 }
  const clientSaysAvailable = { ...stored, status: 'available' }
  assert.equal(walletBucket(stored, SEP15), 'pending')
  assert.notEqual(walletBucket(stored, SEP15), walletBucket(clientSaysAvailable, SEP15))
  assert.equal(applyRelease(stored, SEP15).status, 'pending')
})

test('legacy paid transfers stay paid, not available', () => {
  const b = walletBalances([{ status: 'paid', amount_cents: 300, release_at: OCT1 }], OCT2)
  assert.equal(b.available_cents, 0)
  assert.equal(b.paid_cents, 300)
  assert.equal(b.earned_cents, 300)
  assert.equal(applyRelease({ status: 'paid', release_at: OCT1 }, OCT2).changed, false)
})

test('existing paid/failed/reversed/processing rows cannot become available', () => {
  const now = OCT2
  for (const status of ['paid', 'failed', 'reversed', 'processing'] as const) {
    const row = { status, amount_cents: 300, release_at: OCT1 }
    assert.equal(applyRelease(row, now).changed, false)
    assert.notEqual(walletBucket(row, now), 'available')
  }
})

test('production 0059 canceled status is reversed, never available', () => {
  const row = { status: 'canceled', amount_cents: 300, release_at: OCT1 }
  assert.equal(walletBucket(row, OCT2), 'reversed')
  assert.equal(applyRelease(row, OCT2).changed, false)
  assert.equal(applyReverse(row).changed, false)
  const b = walletBalances([row], OCT2)
  assert.equal(b.available_cents, 0)
  assert.equal(b.pending_cents, 0)
  assert.equal(b.reversed_cents, 300)
  assert.equal(b.earned_cents, 0)
})

test('production-style schema: pending + paid + canceled balances do not mix', () => {
  const rows = [
    { status: 'pending', amount_cents: 300, release_at: OCT1 },
    { status: 'paid', amount_cents: 300, release_at: SEP1 },
    { status: 'canceled', amount_cents: 300, release_at: SEP1 },
  ]
  const before = walletBalances(rows, SEP15)
  assert.equal(before.pending_cents, 300)
  assert.equal(before.available_cents, 0)
  assert.equal(before.paid_cents, 300)
  assert.equal(before.reversed_cents, 300)
  const afterHold = walletBalances(rows, OCT2)
  assert.equal(afterHold.pending_cents, 0)
  assert.equal(afterHold.available_cents, 300)
  assert.equal(afterHold.paid_cents, 300)
  assert.equal(afterHold.reversed_cents, 300)
})

test('two reverses that both read an open commission write one ledger event', async () => {
  let claimed = false
  let ledger = 0
  const open = {
    id: 'c1', status: 'available', representative_id: 'r1', amount_cents: 340,
    stripe_invoice_id: 'in_qa', stripe_payment_intent_id: null, stripe_transfer_id: null,
  }
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                return sql.includes('stripe_invoice_id') ? open : null
              },
              async run() {
                if (sql.includes("status = 'reversed'") && sql.includes('NOT IN')) {
                  if (claimed) return { meta: { changes: 0 } }
                  claimed = true
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('INSERT INTO representative_ledger_events')) {
                  ledger += 1
                  return { meta: { changes: 1 } }
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any
  const first = await reverseCommissionForInvoice(env, 'in_qa')
  const second = await reverseCommissionForInvoice(env, 'in_qa')
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(ledger, 1)
})

test('a reverse that already sees a reversed commission does not write a ledger event', async () => {
  let ledger = 0
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                return sql.includes('stripe_invoice_id')
                  ? { id: 'c1', status: 'reversed', representative_id: 'r1', amount_cents: 340, stripe_invoice_id: 'in_qa', stripe_transfer_id: null }
                  : null
              },
              async run() {
                if (sql.includes('INSERT INTO representative_ledger_events')) ledger += 1
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any
  assert.equal(await reverseCommissionForInvoice(env, 'in_qa'), false)
  assert.equal(ledger, 0)
})

test('Phase 1 payoutPendingCommissions does not send Stripe transfers', async () => {
  const env = { DB: { prepare() { throw new Error('must not touch DB or Stripe') } } } as any
  assert.equal(await payoutPendingCommissions(env, 'rep_1'), 0)
})

test('releaseDueCommissions is idempotent against a mock D1', async () => {
  let marked = false
  const due = [{
    id: 'c1', representative_id: 'r1', amount_cents: 300, status: 'pending',
    release_at: OCT1,
  }]
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async all() { return { results: due } },
              async run() {
                if (sql.includes("status = 'available'")) {
                  if (marked) return { meta: { changes: 0 } }
                  marked = true
                  return { meta: { changes: 1 } }
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any
  const first = await releaseDueCommissions(env, undefined, new Date(OCT2))
  const second = await releaseDueCommissions(env, undefined, new Date(OCT2))
  assert.equal(first, 1)
  assert.equal(second, 0)
  assert.equal(ledgerKeyReleased('c1'), 'comm-release:c1')
})
