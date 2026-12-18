import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { rateLimit } from '../middleware/rateLimit'
import { deletePushDevice, upsertPushDevice } from '../db/queries'

const PLATFORMS = new Set(['ios', 'android', 'web'])

export const devicesRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
devicesRouter.use('/devices', sessionGuard)
devicesRouter.use('/devices/*', sessionGuard)

// POST /api/devices { token, platform } — register an Expo push token for this session.
devicesRouter.post(
  '/devices',
  rateLimit({ max: 20, windowMs: 60_000, key: 'push-register' }),
  async (c) => {
    const b = await c.req.json().catch(() => ({})) as any
    const token = String(b.token ?? '').trim()
    const platform = String(b.platform ?? '').trim()
    if (!token || token.length > 200) return c.json({ error: 'Invalid device token' }, 400)
    if (!PLATFORMS.has(platform)) return c.json({ error: 'Invalid platform' }, 400)
    await upsertPushDevice(c.env.DB, c.get('userId'), token, platform as 'ios' | 'android' | 'web')
    return c.json({ ok: true })
  },
)

// DELETE /api/devices { token } — unregister this device (logout / deny permission).
devicesRouter.delete('/devices', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const token = String(b.token ?? '').trim()
  if (!token) return c.json({ error: 'Token required' }, 400)
  await deletePushDevice(c.env.DB, c.get('userId'), token)
  return c.json({ ok: true })
})
