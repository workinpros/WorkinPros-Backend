// PBKDF2-HMAC-SHA256 password hashing on Web Crypto. No external deps.

// Cloudflare Workers caps PBKDF2 at 100,000 iterations (the Web Crypto runtime rejects more).
const ITERATIONS = 100_000
const KEY_LEN = 32 // bytes

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function derive(password: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    key,
    KEY_LEN * 8,
  )
  return toHex(bits)
}

export async function hashPassword(password: string): Promise<{ hash: string; salt: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const hash = await derive(password, salt)
  return { hash, salt: toHex(salt.buffer) }
}

// Constant-time comparison to avoid timing leaks.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export async function verifyPassword(
  password: string,
  hash: string,
  saltHex: string,
): Promise<boolean> {
  const computed = await derive(password, fromHex(saltHex))
  return timingSafeEqual(computed, hash)
}

// Used on the unknown-user login path to flatten timing.
export async function dummyVerify(): Promise<void> {
  await derive('dummy-password', new Uint8Array(16))
}
