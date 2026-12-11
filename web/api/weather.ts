import { getWeather } from './_weather.ts'

// GET /api/weather: State College's weather now and for the next 12 hours, for the map's live weather. Public data
// (the National Weather Service), so no sign-in; the CDN may serve it for 5 minutes and the server caches it for 10.
// `{ weather: null }` when the weather service can't be reached: the map just shows no weather.

export async function GET() {
  const weather = await getWeather()
  return Response.json({ weather }, { headers: { 'Cache-Control': weather ? 'public, s-maxage=300, stale-while-revalidate=600' : 'no-store' } })
}
