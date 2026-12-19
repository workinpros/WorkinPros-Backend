// Module 9 — Notifications (in-app list, unread badge, preferences). Mounted at /api root.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import {
  listNotifications, countUnreadNotifications, markNotificationRead, markAllNotificationsRead,
  markNotificationUnread, deleteNotification, deleteReadNotifications, deleteNotificationsByIds,
  getNotificationPreferences, saveNotificationPreferences, countUnreadMessages,
} from '../db/queries'
import {
  summaryFor, titleFor, senderNameForConversation, senderPhotoForConversation, enrichQuoteAcceptedPayload,
} from '../services/notify'
import { isBoundedJson } from '../services/boundedJson'
import { rateLimit } from '../middleware/rateLimit'

export const notificationsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
notificationsRouter.use('/notifications', sessionGuard)
notificationsRouter.use('/notifications/*', sessionGuard)
notificationsRouter.use('/notification-preferences', sessionGuard)

// GET /api/notifications — list, with payload parsed + SPA-friendly title/body/read_at.
notificationsRouter.get('/notifications', async (c) => {
  const userId = c.get('userId')
  const limit = Math.min(100, Math.max(1, Math.floor(Number(c.req.query('limit'))) || 50))
  const rawCursor = c.req.query('cursor') || ''
  const split = rawCursor.lastIndexOf('|')
  const cursor = split > 0
    ? { created_at: rawCursor.slice(0, split), id: rawCursor.slice(split + 1) }
    : null
  // Fetch one extra row only to know whether another page exists.
  const fetched = await listNotifications(c.env.DB, userId, limit + 1, cursor)
  const hasMore = fetched.length > limit
  const rows = fetched.slice(0, limit)
  const notifications = await Promise.all(rows.map(async (n: any) => {
    let payload: Record<string, unknown> = {}
    try { payload = JSON.parse(n.payload || '{}') } catch { /* ignore */ }

    // Older rows may lack enriched fields — resolve for the Notifications tab.
    if (n.type === 'message_received' && typeof payload.conversation_id === 'string') {
      const needName = !(typeof payload.sender_name === 'string' && payload.sender_name.trim())
      const needPhoto = !(typeof payload.sender_photo_key === 'string' && payload.sender_photo_key.trim())
      if (needName || needPhoto) {
        try {
          payload = {
            ...payload,
            ...(needName
              ? { sender_name: await senderNameForConversation(c.env.DB, userId, payload.conversation_id as string) }
              : {}),
            ...(needPhoto
              ? { sender_photo_key: await senderPhotoForConversation(c.env.DB, userId, payload.conversation_id as string) }
              : {}),
          }
        } catch { /* keep generic title */ }
      }
    }
    if (n.type === 'quote_accepted') {
      try {
        payload = await enrichQuoteAcceptedPayload(c.env.DB, userId, payload)
      } catch { /* keep generic title */ }
    }

    return {
      id: n.id,
      type: n.type,
      payload,
      read: !!n.read_at,
      read_at: n.read_at ?? null,
      title: titleFor(n.type, payload),
      body: summaryFor(n.type, payload),
      message: summaryFor(n.type, payload),
      created_at: n.created_at,
    }
  }))
  const last = rows[rows.length - 1]
  return c.json({
    notifications,
    next_cursor: hasMore && last ? `${last.created_at}|${last.id}` : null,
    unread_count: await countUnreadNotifications(c.env.DB, userId),
  })
})

// POST /api/notifications/clear-read — one bulk delete of read rows.
notificationsRouter.post('/notifications/clear-read', async (c) => {
  return c.json({ ok: true, deleted: await deleteReadNotifications(c.env.DB, c.get('userId')) })
})

// POST /api/notifications/delete { ids } — bulk delete, caller-scoped.
notificationsRouter.post('/notifications/delete', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const ids = Array.isArray(b.ids) ? b.ids.map(String) : []
  return c.json({ ok: true, deleted: await deleteNotificationsByIds(c.env.DB, c.get('userId'), ids) })
})

// GET /api/notifications/unread-count — bell badge (notifications + messages).
notificationsRouter.get('/notifications/unread-count', async (c) => {
  const [notifs, messages] = await Promise.all([
    countUnreadNotifications(c.env.DB, c.get('userId')),
    countUnreadMessages(c.env.DB, c.get('userId')),
  ])
  return c.json({ count: notifs, notifications: notifs, messages })
})

// POST /api/notifications/:id/read
notificationsRouter.post('/notifications/:id/read', async (c) => {
  await markNotificationRead(c.env.DB, c.req.param('id'), c.get('userId'))
  return c.json({ ok: true })
})

// POST /api/notifications/read-all
notificationsRouter.post('/notifications/read-all', async (c) => {
  await markAllNotificationsRead(c.env.DB, c.get('userId'))
  return c.json({ ok: true })
})

// POST /api/notifications/:id/unread
notificationsRouter.post('/notifications/:id/unread', async (c) => {
  await markNotificationUnread(c.env.DB, c.req.param('id'), c.get('userId'))
  return c.json({ ok: true })
})

// DELETE /api/notifications/:id — removes only the notification from the
// user's history; the underlying message/booking/project is untouched.
notificationsRouter.delete('/notifications/:id', async (c) => {
  await deleteNotification(c.env.DB, c.req.param('id'), c.get('userId'))
  return c.json({ ok: true })
})

// GET /api/notification-preferences — matrix.
notificationsRouter.get('/notification-preferences', async (c) => {
  const matrix = await getNotificationPreferences(c.env.DB, c.get('userId'))
  return c.json({ preferences: matrix })
})

// PUT /api/notification-preferences — update matrix.
notificationsRouter.put('/notification-preferences', rateLimit({ max: 30, windowMs: 60_000, key: 'notif-prefs', perAccount: true }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const matrix = b.preferences ?? b ?? {}
  // #78: the matrix used to be stored as arbitrary JSON — bound it to
  // the small, shallow shape every real client sends.
  if (!isBoundedJson(matrix, { maxDepth: 3 })) {
    return c.json({ error: 'Notification preferences are too large or malformed.' }, 400)
  }
  await saveNotificationPreferences(c.env.DB, c.get('userId'), matrix)
  return c.json({ ok: true })
})
