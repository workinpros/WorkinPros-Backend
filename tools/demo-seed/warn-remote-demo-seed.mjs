#!/usr/bin/env node
/**
 * Gate for package.json db:seed:*:remote scripts.
 * Demo seed against production D1 is dangerous — prefer --local.
 *
 * Usage (from npm scripts):
 *   node scripts/warn-remote-demo-seed.mjs -- <wrangler args...>
 *
 * Bypass (explicit): ALLOW_REMOTE_DEMO_SEED=1 npm run db:seed:…:remote
 */
const ALLOW = process.env.ALLOW_REMOTE_DEMO_SEED === '1' || process.env.ALLOW_REMOTE_DEMO_SEED === 'true'

if (!ALLOW) {
  console.error(`
⚠ Remote demo / temp seed blocked.

  Demo SQL can wipe or overwrite production D1 users/data,
  or re-introduce accounts with known published passwords.
  Prefer local:  npm run db:seed:demo   (uses --local)

  Scrub production demo accounts with:
    ALLOW_REMOTE_DEMO_SEED=1 npm run db:scrub:demo:remote

  If you truly intend a remote seed, re-run with:
    ALLOW_REMOTE_DEMO_SEED=1 npm run <script>
`)
  process.exit(1)
}

console.warn('⚠ ALLOW_REMOTE_DEMO_SEED is set — executing against REMOTE D1.\n')

const args = process.argv.slice(2)
const sep = args.indexOf('--')
const wranglerArgs = sep >= 0 ? args.slice(sep + 1) : args
if (!wranglerArgs.length) {
  console.error('No wrangler command after --')
  process.exit(1)
}

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const wranglerJs = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const r = spawnSync(process.execPath, [wranglerJs, ...wranglerArgs], {
  cwd: root,
  stdio: 'inherit',
  shell: false,
  env: process.env,
})
process.exit(r.status ?? 1)
