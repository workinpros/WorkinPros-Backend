// Set or create the management portal admin account.
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ITERATIONS = 100_000;
const KEY_LEN = 32;

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function derive(password, salt) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    key, KEY_LEN * 8,
  );
  return toHex(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt);
  return { hash, salt: toHex(salt.buffer) };
}

function run(sql, remote) {
  const flag = remote ? '--remote' : '';
  const escaped = sql.replace(/"/g, '\\"');
  execSync(`npx wrangler d1 execute propertypros-db ${flag} --command "${escaped}"`, {
    stdio: 'inherit', cwd: root, shell: true,
  });
}

const email = (process.argv[2] || '').trim().toLowerCase();
const password = process.argv[3] || '';
const remote = process.argv.includes('--remote');

if (!email || !password) {
  console.error('Usage: node scripts/set-admin-password.mjs <email> <password> [--remote]');
  process.exit(1);
}

const { hash, salt } = await hashPassword(password);
const now = new Date().toISOString().replace(/\.\d+Z$/, '.000Z');
const id = randomUUID();

// Update any existing admin, or create one.
run(`UPDATE users SET email = '${email}', password_hash = '${hash}', password_salt = '${salt}', status = 'active', email_verified_at = '${now}', full_name = 'Admin', updated_at = '${now}' WHERE role = 'admin'`, remote);

run(`INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at, created_at, updated_at) SELECT '${id}', 'admin', '${email}', '${hash}', '${salt}', 'Admin', 'active', '${now}', '${now}', '${now}' WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')`, remote);

console.log(`\n✓ Admin ready ${remote ? '(production)' : '(local)'}: ${email}`);
