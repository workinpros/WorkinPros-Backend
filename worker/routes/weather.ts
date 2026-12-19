// Work-week weather forecast from Open-Meteo (free, no API key).

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { rateLimit } from '../middleware/rateLimit'
import { getUserById } from '../db/queries'
import { geocode } from '../services/geocode'
import { fetchWithTimeout } from '../services/fetchTimeout'

// p456 (audit 255): a hung weather call must fail clean, not spin.
const WEATHER_TIMEOUT_MS = 8_000

export const weatherRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

function zipFromAddress(address: string | null | undefined): string | null {
  if (!address) return null
  const m = address.match(/\b(\d{5})(?:-\d{4})?\b/)
  return m ? m[1] : null
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEATHER_ICON: Record<number, string> = {
  0: '☀️', 1: '🌤️', 2: '⛅', 3: '☁️', 45: '🌫️', 48: '🌫️',
  51: '🌦️', 53: '🌦️', 55: '🌧️', 61: '🌧️', 63: '🌧️', 65: '🌧️',
  71: '🌨️', 73: '🌨️', 75: '🌨️', 80: '🌦️', 81: '🌧️', 82: '⛈️',
  95: '⛈️', 96: '⛈️', 99: '⛈️',
}

// GET /api/weather/week — 5-day forecast for the signed-in user's ZIP (or ?zip= override).
weatherRouter.get('/weather/week', sessionGuard, rateLimit({ max: 60, windowMs: 60_000, key: 'weather-week' }), async (c) => {
  const zipParam = c.req.query('zip')
  // #78: the override used to go to the geocoder as raw text — only a
  // real 5-digit ZIP (or ZIP+4) is accepted from it now.
  let zip = zipParam ? zipFromAddress(String(zipParam)) : null
  if (zipParam && !zip) return c.json({ error: 'That ZIP code does not look right.' }, 400)
  if (!zip) {
    const user = await getUserById(c.env.DB, c.get('userId'))
    zip = zipFromAddress(user?.address) || zipFromAddress(user?.full_name ? null : null)
    // Pro profiles may store service_area_zip — fallback via address only for now.
    if (!zip && user?.address) zip = zipFromAddress(user.address)
  }
  if (!zip) {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (user?.role === 'pro') {
      const row = await c.env.DB.prepare('SELECT service_area_zip FROM pro_profiles WHERE user_id = ?')
        .bind(user.id).first<{ service_area_zip: string | null }>()
      if (row?.service_area_zip) zip = row.service_area_zip.slice(0, 5)
    }
  }
  if (!zip) return c.json({ error: 'Add your ZIP code in Settings to see local weather.' }, 400)

  const point = await geocode(c.env, zip)
  if (!point) return c.json({ error: 'Could not locate that ZIP code.' }, 400)

  const url = `https://api.open-meteo.com/v1/forecast?latitude=${point.lat}&longitude=${point.lng}` +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min&temperature_unit=fahrenheit&timezone=auto&forecast_days=5'
  const res = await fetchWithTimeout(url, undefined, WEATHER_TIMEOUT_MS)
  if (!res.ok) return c.json({ error: 'Weather service unavailable' }, 502)
  const data = await res.json() as any
  const daily = data.daily
  if (!daily?.time?.length) return c.json({ error: 'No forecast data' }, 502)

  const days = daily.time.map((dateStr: string, i: number) => {
    const d = new Date(dateStr + 'T12:00:00')
    const code = daily.weather_code[i] as number
    const hi = Math.round(daily.temperature_2m_max[i])
    return {
      date: dateStr,
      label: DAY_LABELS[d.getDay()],
      icon: WEATHER_ICON[code] || '🌡️',
      temp_f: hi,
      code,
    }
  })

  const rainDay = days.find((d: any) => d.code >= 51 && d.code <= 82)
  return c.json({
    zip,
    location: zip,
    days,
    alert: rainDay ? `Rain forecast ${rainDay.label} — reschedule outdoor work if needed.` : null,
  })
})
