// POST /api/webhooks/google — Google Play Real-time Developer
// Notifications, delivered as Pub/Sub push messages. Until the Play
// service account is configured it acknowledges and ignores, so the
// endpoint can be registered ahead of launch safely. Shaped like
// appleBilling.ts: an unhandled-but-retryable reason answers non-200
// so Google redelivers instead of the payment being lost.
import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { googleConfig } from '../services/googleTransactions'
import { handleGoogleNotification } from '../services/googleNotifications'

export const googleBillingRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

googleBillingRouter.post('/webhooks/google', async (c) => {
  const cfg = googleConfig(c.env)
  if (!cfg.serviceAccountJson) return c.json({ received: true, ignored: 'not_configured' })
  const body = await c.req.json().catch(() => null) as any
  const result = await handleGoogleNotification(c.env, body ?? {})
  if (
    !result.handled
    && (result.reason === 'invalid_payload'
      || result.reason === 'missing_payload'
      || result.reason === 'package_mismatch')
  ) {
    return c.json({ error: result.reason }, 400)
  }
  if (
    !result.handled
    && (result.reason === 'unknown_user'
      || result.reason === 'missing_purchase_token'
      || result.reason === 'lookup_failed'
      || result.reason === 'purchase_not_active')
  ) {
    return c.json({ received: false, ...result }, 500)
  }
  return c.json({ received: true, ...result })
})
