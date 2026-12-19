import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  languageOfPrefs, localizedText, normalizeLang,
} from './services/messageCatalog'
import { summaryFor, titleFor } from './services/notify'

test('#172: language values normalize to a known language', () => {
  assert.equal(normalizeLang('es'), 'es')
  assert.equal(normalizeLang('es-ES'), 'es')
  assert.equal(normalizeLang('ES_us'), 'es')
  assert.equal(normalizeLang('en'), 'en')
  assert.equal(normalizeLang('fr'), 'en') // unknown → English fallback
  assert.equal(normalizeLang(''), 'en')
  assert.equal(normalizeLang(null), 'en')
  assert.equal(normalizeLang(42), 'en')
})

test('#172: the language comes from the saved preferences', () => {
  assert.equal(languageOfPrefs({ language: 'es' }), 'es')
  assert.equal(languageOfPrefs({ language: 'es-MX' }), 'es')
  assert.equal(languageOfPrefs({}), 'en')
  assert.equal(languageOfPrefs(null), 'en')
  assert.equal(languageOfPrefs('es'), 'en') // not a prefs object
})

test('#172: translated keys win, everything else falls back to English', () => {
  assert.equal(localizedText('title', 'booking_confirmed', 'es'), 'Reserva confirmada')
  assert.equal(localizedText('summary', 'booking_confirmed', 'es'), 'Tu reserva está confirmada.')
  assert.equal(localizedText('title', 'booking_confirmed', 'en'), null)
  assert.equal(localizedText('title', 'no_such_type', 'es'), null)
  // The builders: Spanish where a translation exists…
  assert.equal(titleFor('booking_confirmed', {}, 'es'), 'Reserva confirmada')
  assert.equal(summaryFor('booking_confirmed', {}, 'es'), 'Tu reserva está confirmada.')
  assert.equal(titleFor('new_project', {}, 'es'), 'Nuevo proyecto cerca de ti')
  // …English everywhere else, and always when no language is passed.
  assert.equal(titleFor('booking_confirmed', {}), 'Booking confirmed')
  assert.equal(titleFor('booking_cancelled', {}, 'es'), 'Booking cancelled')
  assert.equal(summaryFor('booking_cancelled', {}, 'es'), SUMMARY_FALLBACK_BOOKING_CANCELLED)
})

const SUMMARY_FALLBACK_BOOKING_CANCELLED = 'A booking was cancelled.'
