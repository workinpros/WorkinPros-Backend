// AI problem-to-trade suggestions for Find a Pro search (Gabriel, Nov 12):
// a homeowner types a problem ("sink won't stop leaking") and the AI maps
// it to trades from the REAL service registry. The model can only pick
// names off the registry list - validation here drops anything else.
// Optional - needs OPENAI_API_KEY; fails soft everywhere, like junkDetect.
import type { Env } from '../types';
import { fetchWithTimeout } from './fetchTimeout';

/** Keep only registry names (canonical spelling), best first, max 3. */
export function pickSuggestedServices(text: unknown, registry: string[]): string[] {
  const raw = String(text ?? '').trim();
  if (!raw || !registry.length) return [];
  let candidates: string[] = [];
  const bracket = raw.match(/\[[\s\S]*\]/);
  if (bracket) {
    try {
      const parsed = JSON.parse(bracket[0]);
      if (Array.isArray(parsed)) candidates = parsed.map((x) => String(x ?? ''));
    } catch {
      candidates = [];
    }
  }
  if (!candidates.length) {
    candidates = raw.split(',').map((s) => s.replace(/["[\]]/g, ''));
  }
  const byLower = new Map(registry.map((name) => [name.toLowerCase(), name]));
  const out: string[] = [];
  for (const cand of candidates) {
    const hit = byLower.get(cand.trim().toLowerCase());
    if (hit && !out.includes(hit)) out.push(hit);
    if (out.length >= 3) break;
  }
  return out;
}

export async function suggestServices(
  env: Env,
  q: string,
  registry: string[],
): Promise<{ configured: boolean; services: string[] }> {
  const key = ((env as unknown as Record<string, unknown>).OPENAI_API_KEY as string | undefined)?.trim();
  if (!key) return { configured: false, services: [] };
  if (!registry.length) return { configured: true, services: [] };
  try {
    const res = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        // gpt-6-luna (replaced gpt-4o-mini, retired Jan 14 2027): reasoning_effort 'none'
        // keeps temperature valid and the token budget fully for the answer.
        model: 'gpt-6-luna',
        reasoning_effort: 'none',
        max_completion_tokens: 80,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content:
              'A homeowner typed this into a home-services search box: "' + q + '"\n\n' +
              'Pick the services from this list that best match what they need. ' +
              'The text may describe a problem instead of naming a trade.\n\n' +
              'Services: ' + registry.join(', ') + '\n\n' +
              'Reply with ONLY a JSON array of up to 3 service names copied exactly from the list, best match first, like ["Plumbing"]. If nothing fits, reply [].',
          },
        ],
      }),
    }, 6000);
    if (!res.ok) return { configured: true, services: [] };
    const data = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    return { configured: true, services: pickSuggestedServices(data?.choices?.[0]?.message?.content, registry) };
  } catch {
    return { configured: true, services: [] };
  }
}
