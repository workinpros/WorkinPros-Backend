/**
 * Copy static assets (JS, images, headers) into dist/.
 * The app is a single index.html SPA — no legacy HTML pages.
 *
 * Also flattens the accidental nested path
 *   frontend/public/assets/assets/app → dist/assets/app
 * so legacy script URLs under /assets/app/* keep working if referenced.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const dist = join(root, 'dist');
const frontendPublic = join(root, 'frontend', 'public');

mkdirSync(dist, { recursive: true });

if (existsSync(frontendPublic)) {
  for (const entry of readdirSync(frontendPublic)) {
    cpSync(join(frontendPublic, entry), join(dist, entry), { recursive: true, force: true });
  }
}

// Drop accidental nested legacy CDN helper trees (lucide via /assets/app). The SPA does not
// load them; keeping them in dist only widened CSP risk historically.
const nestedApp = join(dist, 'assets', 'assets');
const flatApp = join(dist, 'assets', 'app');
if (existsSync(nestedApp)) {
  rmSync(nestedApp, { recursive: true, force: true });
  console.log('Removed nested legacy assets/assets from dist');
}
if (existsSync(flatApp)) {
  rmSync(flatApp, { recursive: true, force: true });
  console.log('Removed unused legacy assets/app from dist');
}

console.log('Static assets copied into dist/');
