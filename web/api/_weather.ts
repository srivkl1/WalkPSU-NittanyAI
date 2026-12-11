// Live State College weather from the National Weather Service (api.weather.gov: free, no key), shared by
// /api/weather (the map's live weather) and /api/assistant (weather-aware answers). Cached for 10 minutes per server
// instance, so every player shares one lookup. When the weather service is down, callers get null and carry on
// without weather. Leading underscore: not an endpoint.

/** Old Main, and the nearest weather station: University Park Airport (KUNV), about 5 miles away. */
const CAMPUS = '40.7982,-77.8599'
const STATION = 'KUNV'
const CACHE_MS = 10 * 60_000
const TIMEOUT_MS = 4000
const HOURS = 12
/** The weather service asks every client to say who it is; no personal details. */
const HEADERS = { 'User-Agent': 'WalkPSU campus map (weather for University Park)', Accept: 'application/geo+json' }

/** What the map draws and the assistant reasons about. Mirrored by WeatherKind in src/lib/api.ts. */
export type WeatherKind = 'clear' | 'partly' | 'clouds' | 'fog' | 'rain' | 'snow' | 'storm'
/** Mirrored by Weather in src/lib/api.ts. */
export type Weather = {
  now: { tempF: number | null; text: string; kind: WeatherKind; isDay: boolean }
  hours: { at: string; tempF: number; text: string; kind: WeatherKind; precipPct: number | null }[]
  updatedAt: string
}

/** The kind of weather a forecast's words describe ("Chance Light Rain", "Mostly Cloudy", "Snow Showers"). */
export function weatherKind(text: string): WeatherKind {
  const t = text.toLowerCase()
  if (/thunder|t-storm|tstorm/.test(t)) return 'storm'
  if (/snow|flurr|sleet|wintry|ice pellets|freezing/.test(t)) return 'snow'
  if (/rain|shower|drizzle/.test(t)) return 'rain'
  if (/fog|haze|mist|smoke/.test(t)) return 'fog'
  if (/partly|mostly sunny|mostly clear|few clouds|scattered clouds/.test(t)) return 'partly'
  if (/cloud|overcast/.test(t)) return 'clouds'
  return 'clear'
}

type Period = { startTime: string; temperature: number; temperatureUnit: string; shortForecast: string; isDaytime: boolean; probabilityOfPrecipitation?: { value: number | null } }
type Observation = { textDescription?: string; temperature?: { value: number | null }; icon?: string | null }

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`weather.gov ${res.status}`)
  return (await res.json()) as T
}

let hourlyUrl: string | null = null
let cached: { at: number; weather: Weather | null } | null = null
let pending: Promise<Weather | null> | null = null

/** The current weather and the next 12 hours, or null if the weather service can't be reached. */
export async function getWeather(now = Date.now()): Promise<Weather | null> {
  if (cached && now - cached.at < CACHE_MS) return cached.weather
  pending ??= load()
    .catch((e: Error) => {
      // Only the failure, never a player's anything: this request carries nothing about them.
      console.error(`Weather unavailable (${e.message})`)
      return null
    })
    .then((weather) => {
      // A failure is cached for a minute, so a down service isn't asked on every request.
      cached = { at: weather ? now : now - CACHE_MS + 60_000, weather }
      pending = null
      return weather
    })
  return pending
}

async function load(): Promise<Weather> {
  hourlyUrl ??= (await getJson<{ properties: { forecastHourly: string } }>(`https://api.weather.gov/points/${CAMPUS}`)).properties.forecastHourly
  const [forecast, observation] = await Promise.all([
    getJson<{ properties: { periods: Period[] } }>(hourlyUrl),
    // The latest observation can be missing or stale; the first forecast hour stands in.
    getJson<{ properties: Observation }>(`https://api.weather.gov/stations/${STATION}/observations/latest`).catch(() => null),
  ])
  const periods = forecast.properties.periods.filter((p) => Date.parse(p.startTime) + 3600_000 > Date.now()).slice(0, HOURS)
  if (!periods.length) throw new Error('no forecast hours')
  const toF = (p: Period) => (p.temperatureUnit === 'C' ? Math.round((p.temperature * 9) / 5 + 32) : p.temperature)
  const obs = observation?.properties
  const obsText = obs?.textDescription?.trim()
  const obsTempC = obs?.temperature?.value
  const first = periods[0]
  return {
    now: {
      tempF: typeof obsTempC === 'number' ? Math.round((obsTempC * 9) / 5 + 32) : toF(first),
      text: obsText || first.shortForecast,
      kind: weatherKind(obsText || first.shortForecast),
      isDay: obs?.icon ? !obs.icon.includes('/night/') : first.isDaytime,
    },
    hours: periods.map((p) => ({ at: p.startTime, tempF: toF(p), text: p.shortForecast, kind: weatherKind(p.shortForecast), precipPct: p.probabilityOfPrecipitation?.value ?? null })),
    updatedAt: new Date().toISOString(),
  }
}

/** For tests: forget the cached weather (and the forecast address). */
export function resetWeatherCache() {
  hourlyUrl = null
  cached = null
  pending = null
}

/** A few lines for a Gemini prompt: now, and the next hours that differ. */
export function weatherForPrompt(weather: Weather | null) {
  if (!weather) return 'Weather: unknown right now.'
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric' })
  const next = weather.hours
    .slice(1, 7)
    .map((h) => `${clock.format(Date.parse(h.at))} ${h.tempF}°F ${h.text}${h.precipPct ? ` (${h.precipPct}% precipitation)` : ''}`)
    .join('; ')
  return `Weather now in State College: ${weather.now.text}, ${weather.now.tempF ?? '?'}°F, ${weather.now.isDay ? 'daytime' : 'dark out'}. Next hours: ${next}.
${weatherAdvice(weather)}`
}

/**
 * Whether the next few hours are bad for walking around (wet, or below freezing), worked out here rather than left
 * to Gemini, which misread 33°F as freezing. The advice line tells it what to do either way.
 */
export function weatherAdvice(weather: Weather) {
  const soon = [weather.now, ...weather.hours.slice(0, 3)]
  const wet = soon.find((h) => h.kind === 'rain' || h.kind === 'snow' || h.kind === 'storm')
  const freezing = soon.some((h) => h.tempF !== null && h.tempF < 32)
  if (!wet && !freezing) return "Weather advice: fine for being outside for the next few hours. Don't bring the weather up unless they ask."
  const why = wet ? (wet.kind === 'snow' ? 'snowing' : wet.kind === 'storm' ? 'stormy' : 'raining') : 'below freezing'
  return `Weather advice: it's ${why} for the next few hours. For things happening in that time, favor indoor events and shorter walks, and say so in a few words ("It's ${why}, so I kept you indoors"). Events on later days aren't affected.`
}
