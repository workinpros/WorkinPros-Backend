// AI junk-item detection for Quick Junk It: looks at the first photo and lists
// what needs hauling. Optional — needs OPENAI_API_KEY; fails soft everywhere.
import type { Env } from '../types';
import { fetchWithTimeout } from './fetchTimeout';

// p456 (audit 255): the vision call gets a hard deadline; the existing
// try/catch already turns a timeout into the soft empty result.
const DETECT_TIMEOUT_MS = 20_000;
const detectFetch = (input: string, init?: RequestInit): Promise<Response> =>
  fetchWithTimeout(input, init, DETECT_TIMEOUT_MS);

/** "Couch, mattress, boxes" -> ['Couch', 'mattress', 'boxes']; "Not sure" -> []. */
export function parseDetectedItems(text: unknown): string[] {
  const clean = String(text ?? '').replace(/[".]/g, '').trim();
  if (!clean || /not sure/i.test(clean)) return [];
  return clean
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export async function detectJunkItems(
  env: Env,
  photoKey: string,
): Promise<{ configured: boolean; items: string[] }> {
  const key = ((env as unknown as Record<string, unknown>).OPENAI_API_KEY as string | undefined)?.trim();
  if (!key) return { configured: false, items: [] };
  const obj = await env.MEDIA.get(photoKey);
  if (!obj) return { configured: true, items: [] };
  const buf = new Uint8Array(await obj.arrayBuffer());
  if (buf.byteLength > 6_000_000) return { configured: true, items: [] };
  const mime = obj.httpMetadata?.contentType || 'image/jpeg';
  const dataUrl = `data:${mime};base64,${bytesToBase64(buf)}`;
  try {
    const res = await detectFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        // gpt-6-luna (replaced gpt-4o-mini, retired Jan 14 2027): reasoning_effort 'none'
        // keeps temperature valid and the token budget fully for the answer.
        model: 'gpt-6-luna',
        reasoning_effort: 'none',
        max_completion_tokens: 60,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'List the junk or unwanted items in this photo that someone would pay to have hauled away. Reply with ONLY a short comma-separated list, like: Couch, mattress, boxes. If you cannot identify any items, reply exactly: Not sure',
              },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) return { configured: true, items: [] };
    const data = (await res.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    return { configured: true, items: parseDetectedItems(data?.choices?.[0]?.message?.content) };
  } catch {
    return { configured: true, items: [] };
  }
}
