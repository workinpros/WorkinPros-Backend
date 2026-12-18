#!/usr/bin/env node
// Cloudflare Workers Builds runs `npm ci` then `npx wrangler deploy` with no
// separate build step. On CI, install frontend deps and produce ./dist here so
// the assets binding has something to upload. Skip on local `npm install`.
import { spawnSync } from 'node:child_process';

const onCi = Boolean(process.env.CI || process.env.WORKERS_CI || process.env.CF_PAGES);
if (!onCi) process.exit(0);

console.log('[cf-postinstall] CI detected — building frontend → dist/');
const r = spawnSync('npm', ['run', 'build:ci'], { stdio: 'inherit', shell: true });
process.exit(r.status ?? 1);
