// POST /api/webhooks/apple — App Store Server Notifications V2 (Phase 2:
// prepared; activates fully when Phase 3 configures Apple's root key and
// the in-app purchase flow). Until configured it acknowledges and ignores,
// so the endpoint can be registered with Apple ahead of launch safely.
import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { appleConfig, handleAppleNotification } from '../services/appleNotifications'

export const appleBillingRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

appleBillingRouter.post('/webhooks/apple', async (c) => {
  const cfg = appleConfig(c.env)
  if (!cfg.roots.length) return c.json({ received: true, ignored: 'not_configured' })
  const body = await c.req.json().catch(() => null) as { signedPayload?: string } | null
  const result = await handleAppleNotification(c.env, body ?? {})
  if (
    !result.handled
    && (result.reason === 'invalid_signature'
      || result.reason === 'invalid_transaction_signature'
      || result.reason === 'missing_payload')
  ) {
    return c.json({ error: result.reason }, 400)
  }
  return c.json({ received: true, ...result })
})
