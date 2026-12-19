// #249: a saved Stripe webhook record keeps ids and amounts only —
// never the raw event (customer email/name/payment details), never a
// record cut off mid-JSON. The invoice id stays findable under "id"
// for the payment-failure dedupe.
import assert from 'node:assert/strict'
import test from 'node:test'
import { webhookEventSummary } from './services/billingState'

const event = {
  id: 'evt_123',
  type: 'invoice.payment_failed',
  data: {
    object: {
      id: 'in_abc123',
      customer: 'cus_999',
      subscription: 'sub_real42',
      amount_due: 999,
      amount_paid: 0,
      customer_email: 'person@example.com',
      customer_name: 'Private Person',
      customer_address: { line1: '1 Secret St', city: 'Providence' },
      payment_settings: { payment_method_options: { card: { number: '4242424242424242' } } },
    },
  },
}

test('#249 summary keeps ids + amounts, drops every private detail', () => {
  const s = webhookEventSummary(event)
  const parsed = JSON.parse(s) // complete JSON, never truncated mid-record
  assert.equal(parsed.id, 'in_abc123')
  assert.equal(parsed.type, 'invoice.payment_failed')
  assert.equal(parsed.customer, 'cus_999')
  assert.equal(parsed.subscription, 'sub_real42')
  assert.equal(parsed.amount_due, 999)
  // The payment-failure dedupe pattern still finds the invoice id.
  assert.ok(s.includes('"id":"in_abc123"'))
  for (const leak of ['person@example.com', 'Private Person', 'Secret St', '4242424242424242', 'customer_email', 'payment_method_options']) {
    assert.ok(!s.includes(leak), 'leaked: ' + leak)
  }
  assert.ok(s.length < 400, 'summary stays small: ' + s.length)
})

test('#249 summary tolerates odd shapes', () => {
  assert.equal(JSON.parse(webhookEventSummary(null)).id, null)
  assert.equal(JSON.parse(webhookEventSummary({})).type, null)
  const subObj = webhookEventSummary({ type: 'customer.subscription.updated', data: { object: { id: 'sub_x', subscription: { id: 'sub_y' } } } })
  assert.equal(JSON.parse(subObj).subscription, 'sub_y')
})
