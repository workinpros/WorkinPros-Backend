// Lightweight structured logging for Workers. Prefer this over ad-hoc console.* so
// production issues are greppable by event name + fields.
//
// #260: every API request and cron run executes inside a log context that
// carries a request_id, so one request can be traced end to end by that id.
// Error values keep their stack (an Error passed in any field serializes as
// { name, message, stack }). Error events are also alerted through a sink
// the entry point registers (worker/index.ts points it at the support inbox
// via email), throttled per event name so an error storm cannot flood the
// inbox. Email recipients and subjects never belong in log lines — the email
// adapter withholds them (services/email.ts).

import { AsyncLocalStorage } from 'node:async_hooks'

type Level = 'info' | 'warn' | 'error'

export type LogAlertSink = (line: string, event: string) => void | Promise<void>

interface LogContext {
  requestId: string
  alertSink?: LogAlertSink
}

const logContext = new AsyncLocalStorage<LogContext>()

export function runWithLogContext<T>(
  requestId: string,
  alertSink: LogAlertSink | undefined,
  fn: () => T,
): T {
  return logContext.run({ requestId, alertSink }, fn)
}

export function currentRequestId(): string | undefined {
  return logContext.getStore()?.requestId
}

export const LOG_ALERT_COOLDOWN_MS = 5 * 60_000
const lastAlertAt = new Map<string, number>()

export function resetLogAlertThrottleForTests(): void {
  lastAlertAt.clear()
}

function serialize(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  return value
}

function emit(level: Level, event: string, fields?: Record<string, unknown>): void {
  const ctx = logContext.getStore()
  const out: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
  }
  if (ctx?.requestId) out.request_id = ctx.requestId
  for (const [key, value] of Object.entries(fields || {})) {
    out[key] = serialize(value)
  }
  const line = JSON.stringify(out)
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
  if (level === 'error' && ctx?.alertSink) {
    const now = Date.now()
    if (now - (lastAlertAt.get(event) || 0) >= LOG_ALERT_COOLDOWN_MS) {
      lastAlertAt.set(event, now)
      try {
        const sent = ctx.alertSink(line, event)
        if (sent && typeof (sent as Promise<void>).catch === 'function') {
          ;(sent as Promise<void>).catch(() => {})
        }
      } catch { /* alerting must never break the work being logged */ }
    }
  }
}

export const log = {
  info: (event: string, fields?: Record<string, unknown>) => emit('info', event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit('warn', event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit('error', event, fields),
}
