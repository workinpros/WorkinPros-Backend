// #172: the notification message catalog — the language plumbing for
// pushes and emails.
//
// Every notification title/summary is a message key: `title.<type>`
// and `summary.<type>` (the full list, with the English text, lives
// in files/172-message-keys.md). English is the source text and lives
// in notify.ts (TITLE / SUMMARY); this catalog holds the translations
// that exist so far. A key with no translation falls back to English —
// sending never blocks on translation work.
//
// A person's language rides in their notification preferences as
// `language` (saved by the app/site with the other alert choices;
// preference saves merge, so it survives partial saves).

export type KnownLang = 'en' | 'es'

/** 'es', 'es-ES', 'ES_us' → 'es'; anything else (or nothing) → 'en'. */
export function normalizeLang(v: unknown): KnownLang {
  if (typeof v !== 'string') return 'en'
  return v.trim().toLowerCase().replace('_', '-').startsWith('es') ? 'es' : 'en'
}

/** The language a person's notifications should use, from their
 * saved notification preferences. */
export function languageOfPrefs(prefs: unknown): KnownLang {
  if (prefs && typeof prefs === 'object') {
    return normalizeLang((prefs as Record<string, unknown>).language)
  }
  return 'en'
}

// Translations that exist so far. Add a line here (and mark it in
// files/172-message-keys.md) and pushes/emails pick it up — the
// builders in notify.ts consult this before the English text.
export const MESSAGE_OVERRIDES: Record<string, Partial<Record<Exclude<KnownLang, 'en'>, string>>> = {
  'title.new_project': { es: 'Nuevo proyecto cerca de ti' },
  'title.new_quick_job': { es: 'Nuevo trabajo rápido cerca de ti' },
  'title.booking_confirmed': { es: 'Reserva confirmada' },
  'title.quote_received': { es: 'Nueva cotización recibida' },
  'title.review_request': { es: 'Deja una reseña' },
  'summary.booking_confirmed': { es: 'Tu reserva está confirmada.' },
  'summary.new_quick_job': { es: 'Se acaba de publicar un trabajo rápido de tu categoría de servicio cerca de ti.' },
  'summary.quote_declined': { es: 'Un propietario rechazó tu cotización.' },
}

/** The translated text for a key, or null to use the English source. */
export function localizedText(kind: 'title' | 'summary', type: string, lang: KnownLang): string | null {
  if (lang === 'en') return null
  return MESSAGE_OVERRIDES[`${kind}.${type}`]?.[lang] ?? null
}
