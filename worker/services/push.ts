import type { Env } from '../types'
import {
  deletePushToken, deletePushTokensBySuffix, expirePushLogReceipts, insertPushLog,
  listPushLogPendingReceipts, listPushTokensForUser, updatePushLogReceipt, uuid,
} from '../db/queries'
import { log } from './log'
import { fetchWithTimeout } from './fetchTimeout'

// p362: bounded, never retried. A timed-out send may still have been
// accepted by Expo, and push is a hint to fetch, not the message store;
// the existing send_failed log row records it either way.
const EXPO_TIMEOUT_MS = 8000

const EXPO_PUSH = 'https://exp.host/--/api/v2/push/send'
const EXPO_RECEIPTS = 'https://exp.host/--/api/v2/push/getReceipts'

function tokenSuffix(token: string): string {
  return token.slice(-12)
}

export async function sendExpoPush(
  env: Env,
  userId: string,
  title: string,
  body: string,
  data: Record<string, string>,
  opts?: { notificationId?: string; badge?: number },
): Promise<void> {
  let tokens: string[] = []
  try {
    tokens = await listPushTokensForUser(env.DB, userId)
  } catch {
    return
  }
  if (!tokens.length) return

  // Android: chat-family pushes belong on the high-importance
  // 'messages' channel the app creates; without a channelId they land
  // on the default channel (CC-14).
  const chatFamily = typeof data?.type === 'string'
    && (data.type === 'message_received' || data.type.startsWith('appointment_'))
  const messages = tokens.map((to) => ({
    to,
    title: title.slice(0, 80),
    body: body.slice(0, 180),
    sound: 'default',
    ...(chatFamily ? { channelId: 'messages' } : {}),
    // CC-15: the payload badge keeps the iOS icon count right even
    // when the app never opens to sync it.
    ...(typeof opts?.badge === 'number' ? { badge: opts.badge } : {}),
    data,
  }))

  // Step 12 (Q8): every send leaves a push_log row per token — the
  // ticket now, the receipt later (checkPushReceipts). Logging is
  // best-effort: it must never break or fail the send path.
  const logRows = async (per: (i: number) => { ticketId?: string | null; ticketStatus: string; error?: string | null }) => {
    try {
      const now = new Date().toISOString()
      for (let i = 0; i < tokens.length; i++) {
        const p = per(i)
        await insertPushLog(env.DB, {
          id: uuid(),
          notificationId: opts?.notificationId ?? null,
          userId,
          tokenSuffix: tokenSuffix(tokens[i]),
          ticketId: p.ticketId ?? null,
          ticketStatus: p.ticketStatus,
          error: p.error ?? null,
          createdAt: now,
        })
      }
    } catch { /* diagnostics only */ }
  }

  try {
    const res = await fetchWithTimeout(EXPO_PUSH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(messages),
    }, EXPO_TIMEOUT_MS)
    const json = await res.json().catch(() => null) as any
    if (!res.ok) {
      // Expo rejected the send itself (bad request, auth, outage) —
      // previously this vanished without a trace (CC-14).
      log.error('push.expo.status', { status: res.status })
      await logRows(() => ({ ticketStatus: 'send_failed', error: `http_${res.status}` }))
      return
    }
    const tickets = Array.isArray(json?.data) ? json.data : []
    await logRows((i) => {
      const t = tickets[i]
      if (!t) return { ticketStatus: 'send_failed', error: 'no_ticket' }
      if (t.status === 'error') return { ticketId: typeof t.id === 'string' ? t.id : null, ticketStatus: 'error', error: String(t?.details?.error ?? 'unknown') }
      return { ticketId: typeof t.id === 'string' ? t.id : null, ticketStatus: 'ok' }
    })
    for (let i = 0; i < tickets.length; i++) {
      const t = tickets[i]
      if (t?.status !== 'error') continue
      if (t?.details?.error === 'DeviceNotRegistered') {
        await deletePushToken(env.DB, tokens[i]).catch(() => {})
      } else {
        log.error('push.expo.ticket', {
          error: String(t?.details?.error ?? 'unknown'),
          message: String(t?.message ?? ''),
        })
      }
    }
  } catch (err) {
    log.error('push.expo', { message: err instanceof Error ? err.message : String(err) })
    await logRows(() => ({ ticketStatus: 'send_failed', error: err instanceof Error ? err.message : String(err) }))
  }
}

/**
 * Step 12 (Q8 / WP-019): reconcile Expo receipts for tickets older
 * than 15 minutes. A ticket only proves Expo accepted the push; the
 * receipt is where APNs/FCM delivery failures (and dead tokens that
 * passed the ticket stage) actually surface. Rows whose receipts
 * never arrive within 24 hours are marked expired so the queue
 * drains. Runs from the worker cron.
 */
export async function checkPushReceipts(env: Env): Promise<number> {
  await expirePushLogReceipts(env.DB).catch(() => {})
  const rows = await listPushLogPendingReceipts(env.DB, 100)
  if (!rows.length) return 0
  const ids = rows.map((r: any) => String(r.ticket_id))
  const res = await fetchWithTimeout(EXPO_RECEIPTS, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ ids }),
  }, EXPO_TIMEOUT_MS)
  if (!res.ok) {
    log.error('push.receipts.status', { status: res.status })
    return 0
  }
  const json = await res.json().catch(() => null) as any
  const data = (json?.data ?? {}) as Record<string, any>
  let checked = 0
  for (const row of rows as any[]) {
    const receipt = data[String(row.ticket_id)]
    if (!receipt) continue
    const status = receipt.status === 'ok' ? 'ok' : 'error'
    const error = status === 'ok' ? null : String(receipt?.details?.error ?? receipt?.message ?? 'unknown')
    await updatePushLogReceipt(env.DB, String(row.id), status, error)
    checked++
    if (error === 'DeviceNotRegistered' && row.token_suffix) {
      await deletePushTokensBySuffix(env.DB, String(row.token_suffix)).catch(() => {})
    }
  }
  return checked
}
