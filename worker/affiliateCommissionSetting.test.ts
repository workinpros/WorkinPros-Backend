import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { requireRole } from './middleware/requireRole'
import {
  DEFAULT_AFFILIATE_COMMISSION_CENTS,
  parseAffiliateCommissionCents,
  resolveAffiliateCommissionCents,
  saveAffiliateCommissionCents,
} from './services/affiliateCommissionSetting'
import { processPaidInvoiceForRepresentative } from './services/repCommission'
import { AFFILIATE_HOLD_DAYS } from './services/affiliateLedger'
import { shouldCreateCommission } from './services/representative'

function configDb(store: Record<string, string>) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes('FROM app_config')) {
                const key = String(args[0])
                return store[key] != null ? { value: store[key] } : null
              }
              return null
            },
            async run() {
              if (sql.includes('INSERT INTO app_config')) {
                store[String(args[0])] = String(args[1])
              }
              return { meta: { changes: 1 } }
            },
          }
        },
      }
    },
  }
}

test('parseAffiliateCommissionCents rejects invalid and negative values', () => {
  assert.equal(parseAffiliateCommissionCents(-1).ok, false)
  assert.equal(parseAffiliateCommissionCents(0).ok, false)
  assert.equal(parseAffiliateCommissionCents(3.14).ok, false)
  assert.equal(parseAffiliateCommissionCents('abc').ok, false)
  assert.equal(parseAffiliateCommissionCents(null).ok, false)
  assert.equal(parseAffiliateCommissionCents(300.5).ok, false)
  const ok = parseAffiliateCommissionCents(400)
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.amountCents, 400)
})

test('unset Admin commission defaults to 300 cents', async () => {
  const resolved = await resolveAffiliateCommissionCents(configDb({}) as any)
  assert.equal(resolved.ok, true)
  if (resolved.ok) {
    assert.equal(resolved.amountCents, DEFAULT_AFFILIATE_COMMISSION_CENTS)
    assert.equal(resolved.configured, false)
  }
})

test('invalid stored commission setting fails closed', async () => {
  const resolved = await resolveAffiliateCommissionCents(configDb({ affiliate_commission_cents: '-50' }) as any)
  assert.equal(resolved.ok, false)
})

test('Admin save then resolve returns the stored cents', async () => {
  const db = configDb({})
  const saved = await saveAffiliateCommissionCents(db as any, 400)
  assert.equal(saved.ok, true)
  const resolved = await resolveAffiliateCommissionCents(db as any)
  assert.equal(resolved.ok, true)
  if (resolved.ok) {
    assert.equal(resolved.amountCents, 400)
    assert.equal(resolved.configured, true)
  }
})

const QUALIFYING = {
  referredRole: 'pro',
  plan: 'pro_monthly',
  invoiceId: 'in_1',
  alreadyCommissioned: false,
  representativeId: 'rep_1',
  representativeActive: true,
  complimentary: false,
}

test('Admin 300 cents → new qualifying commission is 300', () => {
  const d = shouldCreateCommission({ ...QUALIFYING, invoicePaidCents: 999, commissionCents: 300 })
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, 300)
})

test('Admin 400 cents → next qualifying commission is 400', () => {
  const d = shouldCreateCommission({ ...QUALIFYING, invoicePaidCents: 999, commissionCents: 400 })
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, 400)
})

test('$10 subscription with $4 commission is 400, not 1000', () => {
  const d = shouldCreateCommission({ ...QUALIFYING, invoicePaidCents: 1000, commissionCents: 400 })
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, 400)
})

test('$25 subscription with $4 commission is 400, not 2500', () => {
  const d = shouldCreateCommission({ ...QUALIFYING, invoicePaidCents: 2500, commissionCents: 400 })
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, 400)
})

test('malicious client amount cannot override the Admin setting', () => {
  const d = shouldCreateCommission({
    ...QUALIFYING,
    invoicePaidCents: 1000,
    commissionCents: 400,
    // @ts-expect-error — extra client fields must be ignored
    amount_cents: 99999,
    amountCents: 99999,
    body: { amount_cents: 50 },
  })
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, 400)
})

function invoiceEnv(opts: {
  commissionCents?: string | null
  already?: boolean
  invoicePaid: number
  invoiceId: string
  repStatus?: string
}) {
  const config: Record<string, string> = {}
  if (opts.commissionCents != null) config.affiliate_commission_cents = opts.commissionCents
  const commissions: any[] = []
  if (opts.already) {
    commissions.push({
      id: 'c_old',
      stripe_invoice_id: opts.invoiceId,
      amount_cents: 300,
      status: 'pending',
    })
  }
  const users = [
    { id: 'pro_1', role: 'pro', status: 'active', referred_by_representative_id: 'rep_1' },
    { id: 'rep_1', role: 'representative', status: opts.repStatus || 'active' },
  ]
  const reps = [{ user_id: 'rep_1', status: 'active' }]
  const subs = [{ stripe_subscription_id: 'sub_1', user_id: 'pro_1', plan: 'pro_monthly' }]
  return {
    config,
    commissions,
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM app_config')) {
                  const key = String(args[0])
                  return config[key] != null ? { value: config[key] } : null
                }
                if (sql.includes('FROM representative_commissions') && sql.includes('stripe_invoice_id')) {
                  return commissions.find((c) => c.stripe_invoice_id === args[0]) || null
                }
                if (sql.includes('FROM subscriptions WHERE stripe_subscription_id')) {
                  return subs.find((s) => s.stripe_subscription_id === args[0]) || null
                }
                if (sql.includes('FROM users WHERE id')) {
                  return users.find((u) => u.id === args[0]) || null
                }
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return reps.find((r) => r.user_id === args[0]) || null
                }
                return null
              },
              async run() {
                if (sql.includes('INSERT INTO representative_commissions')) {
                  if (commissions.some((c) => c.stripe_invoice_id === args[3])) {
                    throw new Error('UNIQUE')
                  }
                  commissions.push({
                    id: args[0],
                    representative_id: args[1],
                    service_provider_id: args[2],
                    stripe_invoice_id: args[3],
                    amount_cents: args[6],
                    status: args[8],
                    release_at: args[13],
                    hold_days: args[14],
                  })
                }
                if (sql.includes('INSERT INTO representative_ledger_events')) {
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('INSERT INTO app_config')) {
                  config[String(args[0])] = String(args[1])
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  }
}

test('processPaidInvoice uses Admin 300 then 400; historical 300 is unchanged', async () => {
  const first = invoiceEnv({ commissionCents: '300', invoicePaid: 1000, invoiceId: 'in_a' })
  const created = await processPaidInvoiceForRepresentative({ DB: first.DB } as any, {
    id: 'in_a',
    subscription: 'sub_1',
    amount_paid: 1000,
    metadata: { amount_cents: 99999 },
  })
  assert.equal(created.created, true)
  assert.equal(first.commissions[0].amount_cents, 300)
  assert.equal(first.commissions[0].status, 'pending')
  assert.equal(first.commissions[0].hold_days, AFFILIATE_HOLD_DAYS)
  assert.ok(String(first.commissions[0].release_at).length > 10)

  first.config.affiliate_commission_cents = '400'
  const secondEnv = invoiceEnv({ commissionCents: '400', invoicePaid: 2500, invoiceId: 'in_b' })
  secondEnv.commissions.push({ ...first.commissions[0] })
  const next = await processPaidInvoiceForRepresentative({ DB: secondEnv.DB } as any, {
    id: 'in_b',
    subscription: 'sub_1',
    amount_paid: 2500,
  })
  assert.equal(next.created, true)
  assert.equal(secondEnv.commissions.find((c) => c.stripe_invoice_id === 'in_a')?.amount_cents, 300)
  assert.equal(secondEnv.commissions.find((c) => c.stripe_invoice_id === 'in_b')?.amount_cents, 400)
})

test('invalid stored commission setting fails closed and does not create', async () => {
  const env = invoiceEnv({ commissionCents: '-1', invoicePaid: 1000, invoiceId: 'in_bad' })
  const result = await processPaidInvoiceForRepresentative({ DB: env.DB } as any, {
    id: 'in_bad',
    subscription: 'sub_1',
    amount_paid: 1000,
  })
  assert.equal(result.created, false)
  if (!result.created) assert.equal(result.reason, 'invalid_commission_setting')
  assert.equal(env.commissions.length, 0)
})

test('a banned or suspended affiliate does not earn a new invoice commission', async () => {
  for (const repStatus of ['banned', 'suspended']) {
    const env = invoiceEnv({
      commissionCents: '300', invoicePaid: 1000, invoiceId: `in_${repStatus}`, repStatus,
    })
    const result = await processPaidInvoiceForRepresentative({ DB: env.DB } as any, {
      id: `in_${repStatus}`,
      subscription: 'sub_1',
      amount_paid: 1000,
    })
    assert.equal(result.created, false)
    if (!result.created) assert.equal(result.reason, 'representative_disabled')
    assert.equal(env.commissions.length, 0)
  }
})

test('duplicate Stripe invoice still cannot create a second commission', async () => {
  const env = invoiceEnv({ commissionCents: '400', already: true, invoicePaid: 1000, invoiceId: 'in_dup' })
  const result = await processPaidInvoiceForRepresentative({ DB: env.DB } as any, {
    id: 'in_dup',
    subscription: 'sub_1',
    amount_paid: 1000,
  })
  assert.equal(result.created, false)
  if (!result.created) assert.equal(result.reason, 'duplicate_invoice')
  assert.equal(env.commissions.length, 1)
  assert.equal(env.commissions[0].amount_cents, 300)
})

test('Admin PUT rejects invalid and negative commission amounts', async () => {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.put('/admin/representatives/commission', async (c) => {
    const b = await c.req.json().catch(() => ({})) as { amount_cents?: unknown; reason?: string }
    if (!String(b.reason || '').trim()) return c.json({ error: 'Reason required' }, 400)
    const parsed = parseAffiliateCommissionCents(b.amount_cents)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    return c.json({ ok: true, amount_cents: parsed.amountCents })
  })
  const bad = [
    { amount_cents: -1, reason: 'x' },
    { amount_cents: 0, reason: 'x' },
    { amount_cents: 3.5, reason: 'x' },
    { amount_cents: 'nope', reason: 'x' },
    { amount_cents: 400, reason: '' },
  ]
  for (const body of bad) {
    const res = await app.request('/admin/representatives/commission', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 400, JSON.stringify(body))
  }
  const ok = await app.request('/admin/representatives/commission', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount_cents: 400, reason: 'raise to $4' }),
  })
  assert.equal(ok.status, 200)
  assert.equal((await ok.json() as { amount_cents: number }).amount_cents, 400)
})

test('unauthorized roles cannot change the commission setting', async () => {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('/admin/*', async (c, next) => {
    if (!c.get('userId')) return c.json({ error: 'Not authenticated' }, 401)
    await next()
  }, requireRole('admin'))
  app.put('/admin/representatives/commission', (c) => c.json({ ok: true }))
  for (const role of ['homeowner', 'pro', 'realtor', 'representative'] as const) {
    const appRole = new Hono<{ Bindings: Env; Variables: Vars }>()
    appRole.use('/admin/*', async (c, next) => {
      c.set('userId', `${role}-1`)
      c.set('role', role)
      await next()
    }, requireRole('admin'))
    appRole.put('/admin/representatives/commission', (c) => c.json({ ok: true }))
    const res = await appRole.request('/admin/representatives/commission', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount_cents: 400, reason: 'test' }),
    })
    assert.equal(res.status, 403, role)
  }
  const anon = await app.request('/admin/representatives/commission', { method: 'PUT' })
  assert.equal(anon.status, 401)
})
