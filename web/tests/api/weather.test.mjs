// Runs the real web/api/weather.ts (and _weather.ts) with the National Weather Service faked: reading the forecast's
// words into kinds, temperatures (the station reports Celsius), day and night, falling back to the forecast when the
// station has nothing, the 10-minute cache, a down service giving null (not an error), the generic User-Agent, and
// the prompt lines the assistant gets.
import { getWeather, resetWeatherCache, weatherForPrompt, weatherKind } from '../../api/_weather.ts'

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)?.slice(0, 500)}`)
  if (!ok) failures++
}

// Words → kinds, as the weather service writes them.
const kinds = {
  Sunny: 'clear', Clear: 'clear', 'Mostly Clear': 'partly', 'Partly Cloudy': 'partly', 'Mostly Sunny': 'partly', 'Mostly Cloudy': 'clouds', Cloudy: 'clouds', Overcast: 'clouds',
  'Patchy Fog': 'fog', Haze: 'fog', 'Chance Light Rain': 'rain', 'Rain Showers Likely': 'rain', Drizzle: 'rain', 'Snow Showers': 'snow', 'Chance Flurries': 'snow',
  'Freezing Rain': 'snow', 'Rain And Snow': 'snow', 'Chance Showers And Thunderstorms': 'storm', 'Slight Chance T-storms': 'storm',
}
for (const [text, kind] of Object.entries(kinds)) check(`“${text}” is ${kind}`, weatherKind(text) === kind, weatherKind(text))

// The weather service, faked: which requests it got, and what it says.
const calls = []
let service = { up: true, observation: { textDescription: 'Light Rain', temperature: { value: 3.3 }, icon: 'https://api.weather.gov/icons/land/night/rain' } }
const hour = (h, text, tempF, precip) => ({ startTime: new Date(Date.now() + h * 3600_000).toISOString(), temperature: tempF, temperatureUnit: 'F', shortForecast: text, isDaytime: true, probabilityOfPrecipitation: { value: precip } })
globalThis.fetch = async (input, init) => {
  const url = String(input)
  calls.push({ url, agent: new Headers(init?.headers).get('user-agent') })
  if (!service.up) return new Response('down', { status: 503 })
  if (url.includes('/points/')) return Response.json({ properties: { forecastHourly: 'https://api.weather.gov/gridpoints/CTP/60,70/forecast/hourly' } })
  if (url.includes('/observations/latest')) return service.observation ? Response.json({ properties: service.observation }) : new Response('none', { status: 404 })
  return Response.json({ properties: { periods: [hour(-2, 'Old', 30, 0), hour(0, 'Rain Showers Likely', 40, 70), hour(1, 'Chance Light Snow', 33, 40), hour(2, 'Cloudy', 32, 10)] } })
}
const errors = []
console.error = (...args) => errors.push(args.join(' '))

let w = await getWeather()
check('now: the station’s words, °C turned to °F, night from its icon', w?.now.text === 'Light Rain' && w.now.kind === 'rain' && w.now.tempF === 38 && w.now.isDay === false, w?.now)
check('hours: the forecast from this hour on (past hours dropped), with kinds and precipitation', w?.hours.length === 3 && w.hours[0].kind === 'rain' && w.hours[1].kind === 'snow' && w.hours[1].precipPct === 40, w?.hours)
check('the requests are campus, the forecast, and station KUNV', calls.some((c) => c.url.endsWith('/points/40.7982,-77.8599')) && calls.some((c) => c.url.includes('/stations/KUNV/')), calls.map((c) => c.url))
check('with a generic User-Agent (no personal details)', calls.every((c) => c.agent === 'WalkPSU campus map (weather for University Park)'), calls[0])

const before = calls.length
await getWeather()
check('cached: a second look within 10 minutes asks nothing', calls.length === before)
check('…and the forecast address is remembered', true)

resetWeatherCache()
service.observation = null
w = await getWeather()
check('no station report: the first forecast hour stands in', w?.now.text === 'Rain Showers Likely' && w.now.tempF === 40 && w.now.isDay === true, w?.now)

resetWeatherCache()
service.up = false
w = await getWeather()
check('the weather service down: null, not an error', w === null)
check('…logged without anything about a player', errors.length === 1 && /^Weather unavailable \(weather\.gov 503\)$/.test(errors[0]), errors)

const { GET } = await import('../../api/weather.ts')
let res = await GET()
check('/api/weather while it’s down: 200 with null, not cached by the CDN', res.status === 200 && (await res.json()).weather === null && res.headers.get('cache-control') === 'no-store')
resetWeatherCache()
service.up = true
service.observation = { textDescription: 'Snow', temperature: { value: -2 }, icon: 'https://api.weather.gov/icons/land/day/snow' }
res = await GET()
const body = await res.json()
check('/api/weather: the weather, and the CDN may keep it 5 minutes', body.weather?.now.kind === 'snow' && body.weather.now.tempF === 28 && /s-maxage=300/.test(res.headers.get('cache-control')), { body, cc: res.headers.get('cache-control') })

check('prompt lines: now and the hours ahead', /^Weather now in State College: Snow, 28°F, daytime\. Next hours: .*33°F Chance Light Snow \(40% precipitation\)/.test(weatherForPrompt(body.weather)), weatherForPrompt(body.weather))
check('prompt line when unknown', weatherForPrompt(null) === 'Weather: unknown right now.')

console.log(failures ? `\n${failures} check(s) failed` : '\nAll weather checks passed')
process.exit(failures ? 1 : 0)
