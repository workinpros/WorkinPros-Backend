// Bounded external calls (p362). A hung upstream must not hold a Worker
// request (or a cron job) open indefinitely. This only sets a deadline:
// it never retries, because a timeout does not prove the other side did
// nothing — callers keep their existing failure handling.
export async function fetchWithTimeout(
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}
