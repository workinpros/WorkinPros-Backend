import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { getSubscriptionState, resolvePlanForPriceId } from './services/stripe'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async all() {
              return { results: sqlite.prepare(sql).all(...args) }
            },
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null
            },
            async run() {
              const res = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

const PRICES: Record<string, any> = {
  price_month: { id: 'price_month', unit_amount: 999, currency: 'usd', recurring: { interval: 'month' }, active: true },
  price_year: { id: 'price_year', unit_amount: 9999, currency: 'usd', recurring: { interval: 'year' }, active: true },
  price_realtor: { id: 'price_realtor', unit_amount: 2499, currency: 'usd', recurring: { interval: 'year' }, active: true },
  price_plus: { id: 'price_plus', unit_amount: 999, currency: 'usd', recurring: { interval: 'year' }, active: true },
  price_eur: { id: 'price_eur', unit_amount: 999, currency: 'eur', recurring: { interval: 'month' }, active: true },
  price_odd: { id: 'price_odd', unit_amount: 12345, currency: 'usd', recurring: { interval: 'month' }, active: true },
}

function stubFetch() {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    const pm = url.match(/\/prices\/(price_[a-z]+)/)
    if (pm && PRICES[pm[1]]) {
      return new Response(JSON.stringify(PRICES[pm[1]]), { status: 200 })
    }
    if (url.includes('/subscriptions/')) {
      return new Response(JSON.stringify({
        id: 'sub_1', status: 'active', customer: 'cus_1', cancel_at_period_end: false,
        current_period_end: 1893456000,
        items: { data: [{ price: { id: 'price_year' }, current_period_end: 1893456000 }] },
        latest_invoice: null,
      }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }) as any
  return () => { globalThis.fetch = original }
}

function freshDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);')
  return d1(sqlite)
}

test('#232: a Stripe price resolves to the plan it belongs to', async () => {
  const restore = stubFetch()
  try {
    const env = { DB: freshDb(), STRIPE_SECRET_KEY: 'sk_live_test' } as any
    assert.equal(await resolvePlanForPriceId(env, env.DB, 'price_month'), 'pro_monthly')
    assert.equal(await resolvePlanForPriceId(env, env.DB, 'price_year'), 'pro_annual')
    assert.equal(await resolvePlanForPriceId(env, env.DB, 'price_realtor'), 'realtor_monthly')
    assert.equal(await resolvePlanForPriceId(env, env.DB, 'price_plus'), 'homeowner_plus')
    assert.equal(await resolvePlanForPriceId(env, env.DB, 'price_eur'), null)
    assert.equal(await resolvePlanForPriceId(env, env.DB, 'price_odd'), null)
  } finally {
    restore()
  }
})

test('#232: subscription state now carries the current price id', async () => {
  const restore = stubFetch()
  try {
    const env = { STRIPE_SECRET_KEY: 'sk_live_test' } as any
    const state = await getSubscriptionState(env, 'sub_1')
    assert.equal(state.priceId, 'price_year')
    assert.equal(state.status, 'active')
  } finally {
    restore()
  }
})
