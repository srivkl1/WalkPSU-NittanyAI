// Runs the real web/api/assistant.ts ("Ask WalkPSU") against the mock Supabase, with Gemini replaced at the fetch
// level and the events seeded through the mock's sync: auth and limits, each action Gemini can choose (search, plan,
// rsvp, show, answer) carried out with its ids checked, RSVPs made as the player, the conversation passed as
// context, no coordinates in the prompt, the keyword fallback for each action, nothing logged, and the shared allowance.
import { MOCK_PORT, SERVICE_ROLE_KEY, startMockSupabase } from '../mock/supabase.mjs'
import { DETOUR, addDays, atLocal, local } from '../../api/_planRoute.ts'
import { distanceM } from '../../src/lib/geo.ts'

const MOCK = `http://localhost:${MOCK_PORT}`
Object.assign(process.env, { VITE_SUPABASE_URL: MOCK, VITE_SUPABASE_ANON_KEY: 'mock', GEMINI_API_KEY: 'test-gemini-key' })

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)?.slice(0, 600)}`)
  if (!ok) failures++
}

// Gemini stand-in: answers from a queue (an answer object, raw text, or an HTTP status) and records each prompt.
const realFetch = globalThis.fetch
const gemini = { queue: [], prompts: [] }
// The weather service: down unless a test sets `weatherNow` (then a one-hour forecast with that sky and temperature).
let weatherNow = null
const weatherService = (url) => {
  if (!weatherNow) return new Response('down', { status: 503 })
  if (url.includes('/points/')) return Response.json({ properties: { forecastHourly: 'https://api.weather.gov/gridpoints/CTP/1,1/forecast/hourly' } })
  if (url.includes('/observations/')) return Response.json({ properties: { textDescription: weatherNow.text, temperature: { value: (weatherNow.tempF - 32) * 5 / 9 }, icon: 'https://api.weather.gov/icons/land/day/rain' } })
  return Response.json({ properties: { periods: [0, 1, 2].map((h) => ({ startTime: new Date(Date.now() + h * 3600_000).toISOString(), temperature: weatherNow.tempF, temperatureUnit: 'F', shortForecast: weatherNow.text, isDaytime: true, probabilityOfPrecipitation: { value: 90 } })) } })
}
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.startsWith('https://api.weather.gov/')) return weatherService(url)
  if (!url.startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init)
  gemini.prompts.push(JSON.parse(init.body).contents[0].parts[0].text)
  const next = gemini.queue.shift() ?? 500
  if (next === 402) return Response.json({ error: { code: 402, status: 'RESOURCE_EXHAUSTED' } }, { status: 402 })
  if (typeof next === 'number') return new Response('{"error":"busy"}', { status: next })
  return Response.json({ candidates: [{ content: { parts: [{ text: typeof next === 'string' ? next : JSON.stringify(next) }] } }] })
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const tokenFor = (sub) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, role: 'authenticated' })}.mock`
const call = (path, body, sub, service = false) =>
  realFetch(`${MOCK}/rest/v1/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: 'mock', Authorization: `Bearer ${service ? SERVICE_ROLE_KEY : tokenFor(sub)}` },
    body: JSON.stringify(body),
  })

// Tomorrow afternoon in State College, whatever the time now: pancakes at Pattee 2–4, jazz at Old Main 3:30–5,
// and an online study hall.
const TOMORROW = addDays(local(Date.now()).date, 1)
const at = (h, m = 0) => new Date(atLocal(TOMORROW, h * 60 + m)).toISOString()
const PATTEE = { num: '0003000', name: 'Pattee Library (Fred Lewis)', lat: 40.797799, lng: -77.866229, matched_by: 'location text' }
const OLD_MAIN = { num: '0001000', name: 'Old Main', lat: 40.796443, lng: -77.862804, matched_by: 'location text' }
const event = (id, title, starts, ends, building, categories = []) => ({
  id, title, organization: 'Test Club', theme: 'Social', categories, benefits: [], starts_at: starts, ends_at: ends, location: building?.name ?? 'Zoom', lat: null, lng: null, building,
})
const EVENTS = [
  { ...event('pancakes', 'Late Night Pancakes', at(14), at(16), PATTEE, ['Food']), benefits: ['Free Food'] },
  event('jazz', 'Jazz Concert', at(15, 30), at(17), OLD_MAIN, ['Music']),
  event('online', 'Virtual Study Hall', at(14), at(16), null),
]

const mock = await startMockSupabase()
const { POST } = await import('../../api/assistant.ts')
async function ask(message, { sub = 'ana', history, drops, from, here } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(sub && { Authorization: `Bearer ${tokenFor(sub)}` }) }
  const res = await POST(new Request('http://localhost/api/assistant', { method: 'POST', headers, body: JSON.stringify({ message, history, drops, from, here }) }))
  return { status: res.status, body: await res.json() }
}

const logged = []
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console)
  console[level] = (...args) => {
    logged.push(args.map(String).join(' '))
    if (level !== 'error') original(...args)
  }
}

try {
  await call('rpc/sync_discover_events', { p_complete: true, p_events: EVENTS }, null, true)

  let r = await ask('free food tonight', { sub: null })
  check('no token: 401', r.status === 401, r)
  r = await ask('free food tonight', { sub: 'stranger' })
  check('signed in but never joined: 403', r.status === 403, r)
  for (const sub of ['ana', 'ben', 'cat', 'dan']) await call('players', { display_name: sub }, sub)
  r = await ask(' ')
  check('blank message: 400, no Gemini call', r.status === 400 && gemini.prompts.length === 0, r)
  r = await ask('x'.repeat(301))
  check('over 300 characters: 400, no Gemini call', r.status === 400 && gemini.prompts.length === 0, r)

  // search: only real events and sent drops, each once.
  gemini.queue.push({
    action: 'search',
    reply: 'Pancakes are your best bet.',
    matches: [{ id: 'pancakes', reason: 'Free pancakes.' }, { id: 'made-up', reason: 'x' }, { id: 'pancakes', reason: 'again' }],
    drop_ids: ['d1', 'not-sent'],
  })
  r = await ask('free food tomorrow', {
    from: '0001000',
    drops: [{ id: 'd1', title: '🍕 Pizza drop', at: 'HUB-Robeson Center' }],
    history: [
      { role: 'user', text: 'what’s on?' },
      { role: 'assistant', text: 'Lots.', events: ['jazz'] },
    ],
  })
  const a = r.body.action
  check('search: Gemini’s reply, with only real events (once) and only sent drops', r.status === 200 && r.body.mode === 'ai' && r.body.reply === 'Pancakes are your best bet.' && a.kind === 'search' && JSON.stringify(a.results.map((e) => e.id)) === '["pancakes"]' && JSON.stringify(a.dropIds) === '["d1"]', r.body)
  check('…each result as the app shows it, with its reason', a.results[0].building?.name === PATTEE.name && a.results[0].reason === 'Free pancakes.' && !('categories' in a.results[0]), a.results[0])
  const prompt = gemini.prompts.at(-1)
  check('the prompt holds the message between markers', prompt.includes('<message>free food tomorrow</message>'))
  check('…the conversation, with the events shown by id and title', prompt.includes('Student: what’s on?') && prompt.includes('WalkPSU: Lots. [showed, in order: jazz | Jazz Concert]'), prompt.slice(prompt.indexOf('<conversation>'), prompt.indexOf('</conversation>')))
  check('…where the student is, by building name, with walking times', prompt.includes('The student is near Old Main') && /Late Night Pancakes .*\| \d+ min walk/.test(prompt))
  check('…the live drops by title and building', prompt.includes('d1 | 🍕 Pizza drop | HUB-Robeson Center'))
  check('…and never coordinates', !/40\.79|-77\.86/.test(prompt))
  check('…with Discover’s perks, so “free food” means food', /Late Night Pancakes \|.*Free Food/.test(prompt))

  gemini.queue.push({ action: 'search', reply: 'Jazz tonight!', matches: [{ id: 'jazz', reason: 'Music.' }], drop_ids: [] })
  r = await ask('jazz tonight', { sub: 'ben' })
  check('an event at another time than the words say (“tonight”, but it’s tomorrow) is left out', r.body.action.results.length === 0 && /couldn’t find anything/.test(r.body.reply), r.body)
  gemini.queue.push({ action: 'search', reply: 'Jazz tomorrow!', matches: [{ id: 'jazz', reason: 'Music.' }], drop_ids: [] })
  r = await ask('jazz tomorrow', { sub: 'ben' })
  check('…and kept when it fits them', r.body.action.results.length === 1, r.body)

  gemini.queue.push({ action: 'search', reply: 'Here!', matches: [], drop_ids: [] })
  r = await ask('underwater basket weaving')
  check('search with nothing found says so (not Gemini’s cheerful lead-in)', r.body.action.kind === 'search' && /couldn’t find anything/.test(r.body.reply), r.body)

  // plan: Gemini gives the window and picks; the route and its timing are the app's.
  gemini.queue.push({ action: 'plan', reply: 'Here’s your afternoon.', date: TOMORROW, start: '13:30', end: '17:30', matches: [{ id: 'jazz', reason: 'Music.' }, { id: 'online', reason: 'x' }, { id: 'pancakes', reason: 'Food.' }] })
  r = await ask('free tomorrow 1:30 to 5:30, plan it', { from: '0001000' })
  const plan = r.body.action.plan
  check('plan: a walking route through the picks, in time order, online ones left out', r.body.action.kind === 'plan' && JSON.stringify(plan?.stops.map((s) => s.event.id)) === '["pancakes","jazz"]', r.body)
  check('…with real walking from my building and Gemini’s reply', plan.from?.name === 'Old Main' && plan.stops[0].walk_min > 0 && plan.stops[1].walk_m > 0 && r.body.reply === 'Here’s your afternoon.' && plan.mode === 'ai', { from: plan.from, stops: plan.stops, reply: r.body.reply })
  gemini.queue.push({ action: 'plan', reply: 'Here you go!', date: TOMORROW, start: '08:00', end: '09:00', matches: [{ id: 'jazz', reason: 'x' }] })
  r = await ask('free tomorrow 8 to 9am')
  check('a plan with nothing in its window says so', r.body.action.kind === 'plan' && r.body.action.plan.stops.length === 0 && /Nothing on campus fits/.test(r.body.reply), r.body)

  // Where the walk starts: a building they name, where they are, or off campus their rough spot.
  mock.db.searchQuota.clear()
  const WILLARD = { num: '0012000', lat: 40.79568, lng: -77.864627 }
  const walkM = (a, b) => Math.round(distanceM(a.lat, a.lng, b.lat, b.lng) * DETOUR)
  gemini.queue.push({ action: 'plan', reply: 'From Willard, then.', date: TOMORROW, start: '14:00', end: '18:00', start_place: 'Willard building', matches: [{ id: 'pancakes', reason: 'Food.' }, { id: 'jazz', reason: 'Music.' }] })
  r = await ask('I’m at the Heights but done with classes at Willard at 2 tomorrow, find me something to do', { from: '0001000' })
  let p = r.body.action.plan
  check('a start they name (“done at Willard”) beats where they are', p?.from?.num === WILLARD.num && p.from.said === true && r.body.reply === 'From Willard, then.', p?.from)
  check('…and the first walk is timed from there', p.stops[0].event.id === 'pancakes' && p.stops[0].walk_m === walkM(WILLARD, PATTEE), p.stops[0])
  gemini.queue.push({ action: 'plan', reply: 'Here you go.', date: TOMORROW, start: '14:00', end: '18:00', start_place: 'Thomas', matches: [{ id: 'jazz', reason: 'Music.' }] })
  r = await ask('out of Thomas at 2 tomorrow, plan it')
  check('…by the name students use (“Thomas” is the Joab L Thomas Building)', r.body.action.plan.from?.name === 'Joab L Thomas Building', r.body.action.plan.from)
  gemini.queue.push({ action: 'plan', reply: 'Here you go.', date: TOMORROW, start: '14:00', end: '18:00', start_place: 'my apartment', matches: [{ id: 'jazz', reason: 'Music.' }] })
  r = await ask('plan tomorrow 2-6 from my apartment', { from: '0001000' })
  p = r.body.action.plan
  check('a start that isn’t on campus: from where they are, and the reply says so', p.from?.num === '0001000' && p.from.said === false && /I couldn’t find “my apartment” on campus, so the walk starts from Old Main\./.test(r.body.reply), r.body)

  // Off campus (no building within 250 m): the phone's rough spot times the walk, and never reaches the prompt.
  const HEIGHTS = { lat: 40.81234, lng: -77.88567 }
  gemini.queue.push({ action: 'plan', reply: 'Here’s your afternoon.', date: TOMORROW, start: '14:00', end: '18:00', start_place: '', matches: [{ id: 'pancakes', reason: 'Food.' }] })
  r = await ask('free tomorrow 2-6, plan it', { sub: 'cat', here: HEIGHTS })
  p = r.body.action.plan
  const spot = { lat: 40.812, lng: -77.886 }
  check('off campus: the walk starts from my spot, rounded to about 100 m', p.from?.num === null && p.from.lat === spot.lat && p.from.lng === spot.lng && p.stops[0].walk_m === walkM(spot, PATTEE), { from: p.from, stop: p.stops[0] })
  const offPrompt = gemini.prompts.at(-1)
  check('…the prompt says off campus and how far, with walking times', /The student is off campus, about \d+ min walk from /.test(offPrompt) && /Late Night Pancakes .*\| \d+ min walk/.test(offPrompt), offPrompt.slice(0, 600))
  check('…and has no coordinates', !/40\.8|77\.88|40\.79|-77\.8/.test(offPrompt))
  gemini.queue.push({ action: 'plan', reply: 'Here’s your afternoon.', date: TOMORROW, start: '14:00', end: '18:00', start_place: '', matches: [{ id: 'pancakes', reason: 'Food.' }] })
  r = await ask('free tomorrow 2-6, plan it', { sub: 'cat', here: { lat: 40.4406, lng: -79.9959 } })
  check('a spot far from campus (Pittsburgh) is ignored', r.body.action.plan.from === null && /location is unknown/.test(gemini.prompts.at(-1)), r.body.action.plan.from)
  gemini.queue.push({ action: 'plan', reply: 'x', date: TOMORROW, start: '14:00', end: '18:00', start_place: '', matches: [] })
  await ask('free tomorrow 2-6, plan it', { sub: 'cat', from: '0001000', here: HEIGHTS })
  check('with a building, the spot isn’t used at all', /The student is near Old Main/.test(gemini.prompts.at(-1)))
  gemini.queue.push(503, 503, 503)
  r = await ask('done with classes at Willard at 2 tomorrow, plan it', { sub: 'cat', from: '0001000' })
  check('without Gemini, a building after “at” is still the start', r.body.mode === 'keyword' && r.body.action.plan.from?.num === WILLARD.num && r.body.action.plan.from.said, r.body.action.plan?.from)
  mock.db.searchQuota.clear()

  // rsvp: done as the player, through set_going.
  gemini.queue.push({ action: 'rsvp', reply: 'ignored', event_id: 'jazz', going: true })
  r = await ask('I’m going to the jazz one')
  const ana = mock.db.players.find((p) => p.display_name === 'ana')
  check('rsvp: RSVPs me (as me) and says so in its own words', r.body.action.kind === 'rsvp' && r.body.action.count === 1 && r.body.action.going && /You’re going to “Jazz Concert”/.test(r.body.reply) && mock.db.eventRsvps.some((x) => x.event_id === 'jazz' && x.player_id === ana.id), r.body)
  gemini.queue.push({ action: 'rsvp', reply: 'ignored', event_id: 'jazz', going: false })
  r = await ask('actually I can’t go to jazz')
  check('…and takes it back', r.body.action.kind === 'rsvp' && r.body.action.count === 0 && !r.body.action.going && /no longer going/.test(r.body.reply) && !mock.db.eventRsvps.some((x) => x.event_id === 'jazz'), r.body)
  // Cancelling is checked against my own RSVPs (Gemini never sees them).
  const cancel = (eventId) => gemini.queue.push({ action: 'rsvp', reply: 'ignored', event_id: eventId, going: false })
  const going = (eventId) => gemini.queue.push({ action: 'rsvp', reply: 'ignored', event_id: eventId, going: true })
  cancel('jazz')
  r = await ask('cancel the one I RSVP’d to', { sub: 'dan' })
  check('cancelling with no RSVPs says so (and changes nothing)', r.body.action.kind === 'answer' && /haven’t RSVP’d/.test(r.body.reply), r.body)
  going('pancakes')
  await ask('I’m going to pancakes', { sub: 'dan' })
  cancel('jazz')
  r = await ask('cancel the one I RSVP’d to', { sub: 'dan' })
  check('cancelling the wrong event cancels my only RSVP instead', r.body.action.kind === 'rsvp' && r.body.action.event.id === 'pancakes' && !r.body.action.going, r.body)
  going('pancakes')
  await ask('I’m going to pancakes', { sub: 'dan' })
  going('jazz')
  await ask('and jazz', { sub: 'dan' })
  cancel('online')
  r = await ask('cancel my RSVP', { sub: 'dan' })
  const dan = mock.db.players.find((p) => p.display_name === 'dan')
  check('…and with several, asks which (showing them) without cancelling any', r.body.action.kind === 'answer' && /Which one\?/.test(r.body.reply) && r.body.action.results.length === 2 && mock.db.eventRsvps.filter((x) => x.player_id === dan.id).length === 2, r.body)

  gemini.queue.push({ action: 'rsvp', reply: 'Done!', event_id: 'made-up', going: true })
  r = await ask('I’m going to the thing')
  check('an RSVP to an event that isn’t real asks which one', r.body.action.kind === 'answer' && /Which event\?/.test(r.body.reply), r.body)

  // show and answer.
  gemini.queue.push({ action: 'show', reply: 'It’s at Pattee.', event_id: 'pancakes' })
  r = await ask('where are the pancakes?')
  check('show: the event to fly to', r.body.action.kind === 'show' && r.body.action.event.id === 'pancakes' && r.body.reply === 'It’s at Pattee.', r.body)
  gemini.queue.push({ action: 'show', reply: 'Here.', event_id: 'made-up' })
  r = await ask('show me the gala')
  check('show of an event that isn’t real shows nothing', r.body.action.kind === 'answer' && r.body.action.results.length === 0, r.body)
  gemini.queue.push({ action: 'answer', reply: 'Jazz starts at 3:30 tomorrow.', matches: [{ id: 'jazz', reason: 'Asked about.' }, { id: 'made-up', reason: 'x' }] })
  r = await ask('when does the jazz concert start?')
  check('answer: Gemini’s answer with only real events', r.body.action.kind === 'answer' && JSON.stringify(r.body.action.results.map((e) => e.id)) === '["jazz"]' && /3:30/.test(r.body.reply), r.body)
  gemini.queue.push({ action: 'launch rockets', reply: 'y'.repeat(2000), matches: [{ id: 'jazz', reason: 'x' }] })
  r = await ask('do something odd', { sub: 'ben' })
  check('an unknown action is treated as a search, and a long reply is cut short', r.body.action.kind === 'search' && r.body.reply.length <= 400, { kind: r.body.action.kind, length: r.body.reply.length })

  // Without Gemini: the words decide (labeled keyword).
  gemini.queue.push(402)
  r = await ask('jazz concert', { sub: 'ben' })
  check('out of credits: a keyword search', r.status === 200 && r.body.mode === 'keyword' && r.body.action.kind === 'search' && r.body.action.results.some((e) => e.id === 'jazz'), r.body)
  gemini.queue.push('not json')
  r = await ask('I’m going to the first one', { sub: 'ben', history: [{ role: 'assistant', text: 'Try these.', events: ['pancakes', 'jazz'] }] })
  check('garbled: “the first one” RSVPs to the first event shown', r.body.mode === 'keyword' && r.body.action.kind === 'rsvp' && r.body.action.event.id === 'pancakes' && r.body.action.going, r.body)
  gemini.queue.push(503, 503, 503)
  r = await ask('I’m free tomorrow 1:30 to 5:30, plan it', { sub: 'ben' })
  check('busy: a keyword plan', r.body.mode === 'keyword' && r.body.action.kind === 'plan' && r.body.action.plan.stops.length > 0 && r.body.action.plan.mode === 'keyword', r.body)
  gemini.queue.push(402)
  r = await ask('count me in', { sub: 'ben', history: [{ role: 'assistant', text: 'Try these.', events: ['pancakes', 'jazz'] }] })
  check('an RSVP it can’t place asks which event', r.body.action.kind === 'answer' && /Which event\?/.test(r.body.reply), r.body)

  const serverLog = logged.filter((line) => !/^(PASS|FAIL) /.test(line))
  check('nothing logged contains a message', !serverLog.some((line) => /free food|pancakes|jazz|plan it|count me in/i.test(line)), serverLog)

  // The weather: down so far (the prompt says it's unknown); up, it's in the prompt with what to do about rain.
  check('without the weather service, the prompt says the weather is unknown', gemini.prompts.at(-1).includes('Weather: unknown right now.'))
  const { resetWeatherCache } = await import('../../api/_weather.ts')
  weatherNow = { text: 'Heavy Rain', tempF: 38 }
  resetWeatherCache()
  gemini.queue.push({ action: 'search', reply: 'It’s raining, so I kept you indoors.', matches: [{ id: 'pancakes', reason: 'Indoors at Pattee.' }], drop_ids: [] })
  r = await ask('something to do tomorrow', { sub: 'dan' })
  const rainy = gemini.prompts.at(-1)
  check('with it, the prompt has the weather now and next', /Weather now in State College: Heavy Rain, 38°F, daytime\. Next hours: .*Heavy Rain \(90% precipitation\)/.test(rainy), rainy.slice(0, 600))
  check('…and the server’s call on it: raining, so indoors (later days unaffected)', /Weather advice: it's raining for the next few hours. For things happening in that time, favor indoor events and shorter walks.*Events on later days aren't affected/.test(rainy) && rainy.includes('Follow the weather advice above.'), rainy.slice(0, 900))
  check('the answer still comes through', r.body.action.kind === 'search' && /raining/.test(r.body.reply), r.body)
  weatherNow = null
  resetWeatherCache()

  // The allowance is shared with search and plans: 10 AI requests per 10 minutes.
  for (let i = 0; i < 10; i++) {
    gemini.queue.push({ action: 'answer', reply: 'ok', matches: [] })
    r = await ask(`question ${i}`, { sub: 'cat' })
  }
  check('the 10th message is fine', r.status === 200, r)
  r = await ask('one too many', { sub: 'cat' })
  check('the 11th message in 10 minutes is refused (429)', r.status === 429 && /a lot of questions/.test(r.body.error), r)
} catch (e) {
  failures++
  console.log(`FAIL crashed :: ${e.stack}`)
} finally {
  mock.close()
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll assistant API checks passed')
process.exit(failures ? 1 : 0)
