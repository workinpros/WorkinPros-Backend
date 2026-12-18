// Linked payment handles + Messages payment announcements.
// WorkinPros never charges or escrows job money — Stripe is for subscriptions only.
// Pros/owners link Venmo / Zelle / Apple Pay / Cash App / PayPal; money moves in those apps.
// /payments/send and /payments/request only record + announce external settlements.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { rateLimit } from '../middleware/rateLimit'
import {
  hasStripe, ensureCustomer,
  createSetupIntent, listPaymentMethods, setDefaultPaymentMethod,
  detachPaymentMethod, getPaymentMethodCustomer, getSubscriptionDefaultPm,
} from '../services/stripe'
import { createNotification } from '../services/notify'
import { isBlockedEitherDirection } from '../services/blocks'
import {
  uuid, getUserById, getSubscription, setUserStripeCustomerId,
  listPaymentLinks, upsertPaymentLink, deletePaymentLink, usersShareConversation,
  usersHaveJobRelationship,
  insertChatPayment,
  findOrCreateConversation, insertMessage,
} from '../db/queries'
import type { UserRow } from '../types'

const METHODS = ['apple_pay', 'zelle', 'venmo', 'cashapp', 'paypal'] as const
const METHOD_LABEL: Record<string, string> = {
  apple_pay: 'Apple Pay',
  zelle: 'Zelle',
  venmo: 'Venmo',
  cashapp: 'Cash App',
  paypal: 'PayPal',
}

const MIN_SEND_CENTS = 100
const MAX_SEND_CENTS = 10_000_00

function money(c: number): string {
  return '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

async function announcePayment(
  env: Env,
  p: {
    id: string
    actor: string
    other: string
    amountCents: number
    method: string
    kind?: 'send' | 'request'
  },
): Promise<string | null> {
  try {
    const convId = await findOrCreateConversation(env.DB, p.actor, p.other, null, null)
    const label = METHOD_LABEL[p.method] || p.method
    const isRequest = p.kind === 'request'
    await insertMessage(env.DB, {
      conversation_id: convId,
      sender_id: p.actor,
      body: isRequest
        ? `💰 Requested ${money(p.amountCents)} via ${label}`
        : `💸 Sent ${money(p.amountCents)} via ${label}`,
    })
    await createNotification(env, p.other, isRequest ? 'chat_payment_requested' : 'chat_payment_received', {
      chat_payment_id: p.id,
      from_user_id: p.actor,
      amount_cents: p.amountCents,
      method: p.method,
      conversation_id: convId,
    })
    return convId
  } catch (err) {
    console.error('[chat-payment announce]', err)
    return null
  }
}

/** p454 (audit 57): every handle-revealing door (send, request, and the
 *  peer link list) uses ONE rule -- a real job relationship between the
 *  pair and no block either way. A bare conversation is not enough:
 *  handles are contact info (often an email or phone number). */
async function paymentDoorDenied(db: D1Database, a: string, b: string) {
  if (await isBlockedEitherDirection(db, a, b)) {
    return { error: 'You cannot contact this person.', code: 'blocked' }
  }
  if (!(await usersHaveJobRelationship(db, a, b))) {
    return { error: 'Payments are only available once you have a job together.' }
  }
  return null
}

/** Stripe customer for subscription card management only — not job money. */
async function ensureUserCustomer(env: Env, db: D1Database, user: UserRow): Promise<string> {
  const cached = (user as any).stripe_customer_id as string | null
  if (cached && !cached.startsWith('cus_stub')) return cached
  const sub = await getSubscription(db, user.id)
  let customerId = sub?.stripe_customer_id && !sub.stripe_customer_id.startsWith('cus_stub')
    ? sub.stripe_customer_id
    : null
  if (!customerId) {
    customerId = await ensureCustomer(env, { email: user.email, name: user.full_name })
  }
  await setUserStripeCustomerId(db, user.id, customerId)
  return customerId
}

export const paymentsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
paymentsRouter.use('/me/payment-links', sessionGuard)
paymentsRouter.use('/me/payment-links/*', sessionGuard)
paymentsRouter.use('/users/:id/payment-links', sessionGuard)
paymentsRouter.use('/payments/*', sessionGuard)

// GET /api/me/payment-links — the caller's linked handles.
paymentsRouter.get('/me/payment-links', async (c) => {
  const links = await listPaymentLinks(c.env.DB, c.get('userId'))
  return c.json({ links })
})

// PUT /api/me/payment-links/:method — link or update a handle.
paymentsRouter.put('/me/payment-links/:method', async (c) => {
  const method = c.req.param('method')
  if (!METHODS.includes(method as any)) return c.json({ error: 'Unknown payment method' }, 400)
  const b = await c.req.json().catch(() => ({})) as any
  let handle = String(b.handle ?? '').trim()
  if (method === 'venmo' || method === 'cashapp') handle = handle.replace(/^@+/, '')
  if (!handle || handle.length > 120) return c.json({ error: 'Enter a valid handle' }, 400)
  if ((method === 'zelle' || method === 'apple_pay' || method === 'paypal') &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(handle) && !/^\+?[\d\s().-]{10,15}$/.test(handle)) {
    return c.json({ error: 'Enter the email or phone number enrolled with ' + METHOD_LABEL[method] }, 400)
  }
  if (method === 'venmo' && !/^[A-Za-z0-9_-]{3,30}$/.test(handle)) {
    return c.json({ error: 'Enter your Venmo username (letters, numbers, - and _)' }, 400)
  }
  if (method === 'cashapp' && !/^[A-Za-z0-9_]{1,20}$/.test(handle)) {
    return c.json({ error: 'Enter your Cash App $cashtag (letters, numbers, underscore)' }, 400)
  }
  await upsertPaymentLink(c.env.DB, c.get('userId'), method, handle)
  return c.json({ ok: true, method, handle })
})

// DELETE /api/me/payment-links/:method — unlink.
paymentsRouter.delete('/me/payment-links/:method', async (c) => {
  const method = c.req.param('method')
  if (!METHODS.includes(method as any)) return c.json({ error: 'Unknown payment method' }, 400)
  await deletePaymentLink(c.env.DB, c.get('userId'), method)
  return c.json({ ok: true })
})

// GET /api/users/:id/payment-links — peer's linked methods for Messages (job relationship required).
paymentsRouter.get('/users/:id/payment-links', async (c) => {
  const targetId = c.req.param('id')
  if (targetId === c.get('userId')) return c.json({ error: 'That is you' }, 400)
  const target = await getUserById(c.env.DB, targetId)
  if (!target || target.status !== 'active') return c.json({ error: 'Not found' }, 404)
  const linksDenied = await paymentDoorDenied(c.env.DB, c.get('userId'), targetId)
  if (linksDenied) return c.json(linksDenied, 403)
  const links = await listPaymentLinks(c.env.DB, targetId)
  return c.json({
    links: links.map((l) => ({ method: l.method, handle: l.handle })),
  })
})

// ── Saved cards for subscription billing only ─────────────────────────────────

paymentsRouter.get('/payments/cards', async (c) => {
  if (!hasStripe(c.env)) return c.json({ live: false, cards: [] })
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const cached = (user as any).stripe_customer_id as string | null
  const sub = cached ? null : await getSubscription(c.env.DB, user.id)
  const customerId = (cached && !cached.startsWith('cus_stub')) ? cached
    : (sub?.stripe_customer_id && !sub.stripe_customer_id.startsWith('cus_stub') ? sub.stripe_customer_id : null)
  if (!customerId) return c.json({ live: true, cards: [] })
  const cards = await listPaymentMethods(c.env, customerId)
  return c.json({ live: true, cards })
})

paymentsRouter.post('/payments/setup-card', rateLimit({ max: 10, windowMs: 60_000, key: 'setup-card' }), async (c) => {
  if (!hasStripe(c.env)) return c.json({ live: false })
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  // p453 (audit 230): subscription cards belong to paying roles only —
  // the main billing doors already refuse everyone else.
  if (user.role !== 'pro' && user.role !== 'realtor') {
    return c.json({ error: 'Only Pros and Realtors store a subscription card.' }, 403)
  }
  const customerId = await ensureUserCustomer(c.env, c.env.DB, user)
  const si = await createSetupIntent(c.env, customerId)
  return c.json({ live: true, client_secret: si.clientSecret, publishable_key: c.env.STRIPE_PUBLISHABLE_KEY ?? null })
})

paymentsRouter.post('/payments/cards/default', async (c) => {
  if (!hasStripe(c.env)) return c.json({ live: false })
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const pm = String(b.payment_method ?? '')
  if (!pm) return c.json({ error: 'Missing payment method' }, 400)
  const customerId = await ensureUserCustomer(c.env, c.env.DB, user)
  if ((await getPaymentMethodCustomer(c.env, pm)) !== customerId) return c.json({ error: 'Card not found' }, 404)
  const sub = await getSubscription(c.env.DB, user.id)
  const subId = sub?.stripe_subscription_id && !sub.stripe_subscription_id.startsWith('sub_stub')
    ? sub.stripe_subscription_id : undefined
  await setDefaultPaymentMethod(c.env, customerId, pm, subId)
  return c.json({ ok: true })
})

paymentsRouter.delete('/payments/cards/:pm', async (c) => {
  if (!hasStripe(c.env)) return c.json({ live: false })
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (user.role !== 'pro' && user.role !== 'realtor') {
    return c.json({ error: 'Only Pros and Realtors store a subscription card.' }, 403)
  }
  const pm = c.req.param('pm')
  const customerId = await ensureUserCustomer(c.env, c.env.DB, user)
  if ((await getPaymentMethodCustomer(c.env, pm)) !== customerId) return c.json({ error: 'Card not found' }, 404)
  // p453 (audit 230): the card an active subscription charges is not
  // removable through this door either — same rule as /billing/
  // remove-card. Make another card the default first.
  const sub = await getSubscription(c.env.DB, user.id)
  const subId = sub?.stripe_subscription_id && !sub.stripe_subscription_id.startsWith('sub_stub')
    ? sub.stripe_subscription_id : null
  if (subId && (sub.status === 'active' || sub.status === 'trialing' || sub.status === 'past_due')) {
    const subDefault = await getSubscriptionDefaultPm(c.env, subId).catch(() => null)
    const cards = await listPaymentMethods(c.env, customerId, subDefault)
    if (cards.find((card) => card.id === pm)?.default) {
      return c.json({ error: 'This card is your active payment method. Add or choose another card as default first.' }, 409)
    }
  }
  await detachPaymentMethod(c.env, pm)
  return c.json({ ok: true })
})

// POST /api/payments/send — announce an external-app payment in Messages (no Stripe job charge).
paymentsRouter.post('/payments/send', rateLimit({ max: 10, windowMs: 60_000, key: 'pay-send' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const toId = String(b.to_user_id ?? '')
  const method = String(b.method ?? '')
  const amount = Math.round(Number(b.amount_cents))
  if (!toId || toId === c.get('userId')) return c.json({ error: 'Invalid recipient' }, 400)
  if (!Number.isFinite(amount) || amount < MIN_SEND_CENTS || amount > MAX_SEND_CENTS) {
    return c.json({ error: `Amount must be between ${money(MIN_SEND_CENTS)} and ${money(MAX_SEND_CENTS)}` }, 400)
  }
  if (method === 'debit_card') {
    return c.json({
      error: 'WorkinPros does not process card payments for jobs. Use Venmo, Zelle, Cash App, PayPal, or Apple Pay.',
    }, 410)
  }
  if (!METHODS.includes(method as any)) return c.json({ error: 'Unknown payment method' }, 400)
  const recipient = await getUserById(c.env.DB, toId)
  if (!recipient || recipient.status !== 'active') return c.json({ error: 'Recipient not found' }, 404)
  const sendDenied = await paymentDoorDenied(c.env.DB, c.get('userId'), toId)
  if (sendDenied) return c.json(sendDenied, 403)

  const links = await listPaymentLinks(c.env.DB, toId)
  const link = links.find((l) => l.method === method)
  if (!link) {
    return c.json({ error: `${recipient.full_name || 'They'} haven't linked ${METHOD_LABEL[method]}` }, 400)
  }

  const id = uuid()
  await insertChatPayment(c.env.DB, {
    id,
    conversation_id: null,
    from_user_id: c.get('userId'),
    to_user_id: toId,
    amount_cents: amount,
    method,
    status: 'external',
  })
  const convId = await announcePayment(c.env, {
    id, actor: c.get('userId'), other: toId, amountCents: amount, method,
  })
  return c.json({ id, external: true, handle: link.handle, conversation_id: convId }, 201)
})

// POST /api/payments/request — pro asks client to pay via an external app.
paymentsRouter.post('/payments/request', requireActiveSubscription, rateLimit({ max: 10, windowMs: 60_000, key: 'pay-request' }), async (c) => {
  if (c.get('role') !== 'pro') return c.json({ error: 'Only pros can request payments' }, 403)
  const b = await c.req.json().catch(() => ({})) as any
  const payerId = String(b.from_user_id ?? '')
  const method = String(b.method ?? '')
  const amount = Math.round(Number(b.amount_cents))
  if (!payerId || payerId === c.get('userId')) return c.json({ error: 'Invalid client' }, 400)
  if (!Number.isFinite(amount) || amount < MIN_SEND_CENTS || amount > MAX_SEND_CENTS) {
    return c.json({ error: `Amount must be between ${money(MIN_SEND_CENTS)} and ${money(MAX_SEND_CENTS)}` }, 400)
  }
  if (!METHODS.includes(method as any)) return c.json({ error: 'Unknown payment method' }, 400)
  const payer = await getUserById(c.env.DB, payerId)
  if (!payer || payer.status !== 'active') return c.json({ error: 'Client not found' }, 404)
  const requestDenied = await paymentDoorDenied(c.env.DB, c.get('userId'), payerId)
  if (requestDenied) return c.json(requestDenied, 403)
  // Request uses the pro's own linked handles (client pays the pro).
  const links = await listPaymentLinks(c.env.DB, c.get('userId'))
  const link = links.find((l) => l.method === method)
  if (!link) {
    return c.json({ error: `Link ${METHOD_LABEL[method]} in Settings before requesting payment` }, 400)
  }

  const id = uuid()
  await insertChatPayment(c.env.DB, {
    id,
    conversation_id: null,
    from_user_id: payerId,
    to_user_id: c.get('userId'),
    amount_cents: amount,
    method,
    status: 'external',
    kind: 'request',
  })
  const convId = await announcePayment(c.env, {
    id, actor: c.get('userId'), other: payerId, amountCents: amount, method, kind: 'request',
  })
  return c.json({ id, requested: true, handle: link.handle, conversation_id: convId }, 201)
})

// Retired: platform never charged job cards through chat.
paymentsRouter.post('/payments/send/:id/confirm', async (c) => {
  return c.json({
    error: 'Card job payments are disabled. Settle with Venmo, Zelle, Cash App, PayPal, or Apple Pay in Messages.',
  }, 410)
})

/** No-op stubs kept so cron/webhooks that still import them do not break. */
export async function settleChatTransfer(_env: Env, _chatPaymentId: string): Promise<string> {
  return 'disabled'
}
export async function retryPendingChatTransfers(_env: Env): Promise<number> {
  return 0
}
export async function reconcileChatPaymentSuccess(_env: Env, _chatPaymentId: string): Promise<void> {
  /* job card charges retired */
}
