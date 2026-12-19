import test from 'node:test'
import assert from 'node:assert/strict'
import {
  log,
  runWithLogContext,
  resetLogAlertThrottleForTests,
  LOG_ALERT_COOLDOWN_MS,
} from './services/log'
import { sendEmail, sendEmailBestEffort } from './services/email'

function captureConsole() {
  const lines: string[] = []
  const orig = { log: console.log, warn: console.warn, error: console.error }
  const cap = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  console.log = cap
  console.warn = cap
  console.error = cap
  return {
    lines,
    restore() {
      console.log = orig.log
      console.warn = orig.warn
      console.error = orig.error
    },
  }
}

test('#260: log lines carry the request id and Error stacks, and alert once per cooldown', async () => {
  resetLogAlertThrottleForTests()
  const cap = captureConsole()
  const alerts: string[] = []
  try {
    await runWithLogContext('req-260-a', (_line, event) => { alerts.push(event) }, async () => {
      log.error('test.boom', { error: new Error('kaput') })
      log.error('test.boom', { error: new Error('kaput again') })
    })
    const first = JSON.parse(cap.lines[0])
    assert.equal(first.request_id, 'req-260-a')
    assert.match(String(first.error.stack), /kaput/)
    assert.deepEqual(alerts, ['test.boom'])

    const realNow = Date.now
    try {
      Date.now = () => realNow() + LOG_ALERT_COOLDOWN_MS + 1
      await runWithLogContext('req-260-b', (_line, event) => { alerts.push(event) }, async () => {
        log.error('test.boom', { error: new Error('third') })
      })
    } finally {
      Date.now = realNow
    }
    assert.deepEqual(alerts, ['test.boom', 'test.boom'])
  } finally {
    cap.restore()
  }
})

test('#260: log lines outside a request context have no request id', () => {
  const cap = captureConsole()
  try {
    log.info('test.plain', { ok: true })
    const line = JSON.parse(cap.lines[0])
    assert.equal('request_id' in line, false)
  } finally {
    cap.restore()
  }
})

test('#260: email logs never include the recipient or the subject', async () => {
  const cap = captureConsole()
  try {
    const env: any = { WORKER_ENV: 'production' }
    const res = await sendEmail(env, {
      to: 'person-260@example.com',
      subject: 'A very secret subject 260',
      text: 'body',
    })
    assert.equal(res.ok, false)
    await sendEmailBestEffort(env, {
      to: 'person-260@example.com',
      subject: 'A very secret subject 260',
      text: 'body',
    })
    const joined = cap.lines.join('\n')
    assert.equal(joined.includes('person-260@example.com'), false)
    assert.equal(joined.includes('A very secret subject 260'), false)
    assert.match(joined, /NOT SENT/)
  } finally {
    cap.restore()
  }
})
