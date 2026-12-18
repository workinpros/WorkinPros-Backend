/**
 * Run the local marketplace fan-out simulation (scenarios 1–5).
 * Usage: node scripts/run-marketplace-sim.mjs
 */
import { unstable_dev } from 'wrangler'

const worker = await unstable_dev('worker/index.ts', {
  experimental: { disableExperimentalWarning: true },
  persist: true,
  local: true,
  logLevel: 'error',
  // wrangler.toml defaults WORKER_ENV=production; force local for the sim gate.
  vars: { WORKER_ENV: 'local' },
})

try {
  const res = await worker.fetch('http://localhost/api/dev/marketplace-sim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  })
  const body = await res.json()
  console.log(JSON.stringify(body, null, 2))
  if (!res.ok || !body.ok) {
    process.exitCode = 1
  }
} finally {
  await worker.stop()
}
