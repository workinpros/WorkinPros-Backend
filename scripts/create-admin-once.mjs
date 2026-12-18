// One-shot: create an additional admin (does not replace existing admins).
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ITERATIONS = 100_000;
const KEY_LEN = 32;

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    key, KEY_LEN * 8,
  );
  return { hash: toHex(bits), salt: toHex(salt.buffer) };
}

const email = (process.argv[2] || '').trim().toLowerCase();
const password = process.argv[3] || '';
const name = process.argv[4] || 'Admin';
const remote = process.argv.includes('--remote');

if (!email || !password) {
  console.error('Usage: node scripts/create-admin-once.mjs <email> <password> [full_name] [--remote]');
  process.exit(1);
}

const { hash, salt } = await hashPassword(password);
const now = new Date().toISOString().replace(/\.\d+Z$/, '.000Z');
const id = randomUUID().replace(/-/g, '').slice(0, 32);
const safeName = name.replace(/'/g, "''");

const sql = `DELETE FROM users WHERE email = '${email}' AND role = 'admin';
INSERT INTO users (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, auth_provider
) VALUES (
  '${id}', 'admin', '${email}', '${hash}', '${salt}', '${safeName}',
  NULL, NULL, NULL, NULL, 'active', '${now}', 'password'
);
`;

const tmp = join(root, 'scripts', `_tmp_admin_${id}.sql`);
writeFileSync(tmp, sql, 'utf8');
try {
  const flag = remote ? '--remote' : '';
  execSync(`npx wrangler d1 execute propertypros-db ${flag} --file="${tmp}"`, {
    stdio: 'inherit', cwd: root, shell: true,
  });
} finally {
  try { unlinkSync(tmp); } catch { /* ignore */ }
}

console.log(`\nAdmin ready ${remote ? '(production)' : '(local)'}`);
console.log(`  URL:  https://workinpros.propertypros.workers.dev/admin-login`);
console.log(`  Email: ${email}`);
console.log(`  Password: ${password}`);
