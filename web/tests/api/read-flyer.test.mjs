// Runs the real web/api/read-flyer.ts against the mock Supabase, with Gemini faked: auth and organizer-only access,
// the photo checks, what Gemini is sent (the photo and the club, nothing about anyone), and turning its reading into a
// draft: State College times (daylight saving included), a missing end, past midnight, a past date, the place matched
// to a building or not, perks and type, a non-flyer, Gemini down, and nothing logged.
import { MOCK_PORT, startMockSupabase } from '../mock/supabase.mjs'
import { addDays, atLocal, local } from '../../api/_planRoute.ts'

const MOCK = `http://localhost:${MOCK_PORT}`
Object.assign(process.env, { VITE_SUPABASE_URL: MOCK, VITE_SUPABASE_ANON_KEY: 'mock', GEMINI_API_KEY: 'test-gemini-key' })

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)?.slice(0, 500)}`)
  if (!ok) failures++
}

const realFetch = globalThis.fetch
const gemini = { queue: [], requests: [] }
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init)
  gemini.requests.push(JSON.parse(init.body).contents[0].parts)
  const next = gemini.queue.shift() ?? 500
  if (next === 402) return Response.json({ error: { code: 402, status: 'RESOURCE_EXHAUSTED' } }, { status: 402 })
  if (typeof next === 'number') return new Response('{"error":"busy"}', { status: next })
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }] })
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const tokenFor = (sub) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, role: 'authenticated' })}.mock`
const mock = await startMockSupabase()
const { POST } = await import('../../api/read-flyer.ts')
const PHOTO = Buffer.from('a fake jpeg, as far as this test cares').toString('base64')
async function read({ organization = 'Chess Club', image = PHOTO, type = 'image/jpeg', sub = 'org' } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(sub && { Authorization: `Bearer ${tokenFor(sub)}` }) }
  const res = await POST(new Request('http://localhost/api/read-flyer', { method: 'POST', headers, body: JSON.stringify({ organization, image, type }) }))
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

// A flyer reading, with whatever a test changes.
const reading = (over = {}) => ({ is_event_flyer: true, title: 'Blitz Chess Night', date: '', start: '19:00', end: '21:00', location: 'HUB 233', free_food: true, free_stuff: false, theme: 'Social', ...over })
const TOMORROW = addDays(local(Date.now()).date, 1)

try {
  let r = await read({ sub: null })
  check('no token: 401', r.status === 401, r)
  for (const sub of ['org', 'stranger']) {
    await realFetch(`${MOCK}/rest/v1/players`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: 'mock', Authorization: `Bearer ${tokenFor(sub)}` }, body: JSON.stringify({ display_name: sub }) })
  }
  // Everyone who joins the mock is an admin; make one an ordinary player, and the other an organizer of Chess Club only.
  for (const p of mock.db.players.filter((p) => ['org', 'stranger'].includes(p.auth_id))) p.is_admin = false
  mock.db.organizers.push({ organization: 'Chess Club', player_id: mock.db.players.find((p) => p.auth_id === 'org').id, approved_at: new Date().toISOString() })

  r = await read({ sub: 'stranger' })
  check('someone who doesn’t run the club: 403, no Gemini call', r.status === 403 && gemini.requests.length === 0, r)
  r = await read({ organization: 'Go Club' })
  check('an organizer of another club: 403', r.status === 403, r)
  r = await read({ type: 'application/pdf' })
  check('not a photo: 400', r.status === 400, r)
  r = await read({ image: '<script>' })
  check('not base64: 400', r.status === 400, r)
  r = await read({ image: 'A'.repeat(4_000_001) })
  check('too big: 413', r.status === 413, r)

  gemini.queue.push(reading({ date: TOMORROW }))
  r = await read()
  const d = r.body.draft
  check('a readable flyer becomes a draft', r.status === 200 && d?.title === 'Blitz Chess Night' && d.theme === 'Social' && JSON.stringify(d.benefits) === '["Free Food"]', r.body)
  check('…in State College time', Date.parse(d.starts_at) === atLocal(TOMORROW, 19 * 60) && Date.parse(d.ends_at) === atLocal(TOMORROW, 21 * 60), d)
  check('…placed at the building its room names (HUB 233 → the HUB)', d.location === 'HUB 233' && d.building?.num === '0005000' && typeof d.building.lat === 'number', d)
  check('…with nothing to double-check', r.body.notes.length === 0, r.body.notes)
  const [image, text] = gemini.requests[0]
  check('Gemini gets the photo and the club’s name, with today’s date', image.inline_data?.mime_type === 'image/jpeg' && image.inline_data.data === PHOTO && text.text.includes('"Chess Club"') && text.text.includes(local(Date.now()).date), text.text.slice(0, 300))

  gemini.queue.push(reading({ date: TOMORROW, end: '' }))
  r = await read()
  check('no end time: two hours, and a note saying so', Date.parse(r.body.draft.ends_at) - Date.parse(r.body.draft.starts_at) === 2 * 3600_000 && /No end time/.test(r.body.notes.join()), r.body)
  gemini.queue.push(reading({ date: TOMORROW, start: '21:00', end: '01:00' }))
  r = await read()
  check('an end after midnight is the next day', Date.parse(r.body.draft.ends_at) === atLocal(addDays(TOMORROW, 1), 60), r.body.draft)
  const weekday = (date) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(atLocal(date, 12 * 60))
  gemini.queue.push(reading({ date: TOMORROW, weekday: weekday(TOMORROW).slice(0, 3) }))
  r = await read()
  check('a weekday that matches the date: no note', r.body.notes.length === 0, r.body.notes)
  gemini.queue.push(reading({ date: TOMORROW, weekday: weekday(addDays(TOMORROW, 1)) }))
  r = await read()
  check('a weekday that doesn’t (“Sat Jan 10” on a Sunday): a note naming both', new RegExp(`The flyer says ${weekday(addDays(TOMORROW, 1))}, but .* is a ${weekday(TOMORROW)}`).test(r.body.notes.join()), r.body.notes)
  gemini.queue.push(reading({ date: '2020-03-01' }))
  r = await read()
  check('a date that has passed: kept, with a note to check it', r.body.draft.starts_at !== null && /already passed/.test(r.body.notes.join()), r.body)
  gemini.queue.push(reading({ date: '', start: '' }))
  r = await read()
  check('no date or time on the flyer: left empty, with a note', r.body.draft.starts_at === null && r.body.draft.ends_at === null && /Set the date and time/.test(r.body.notes.join()), r.body)
  gemini.queue.push(reading({ date: TOMORROW, location: 'Willard 062' }))
  r = await read()
  check('a short building name with a room is placed (Willard 062)', r.body.draft.building?.name?.startsWith('Willard'), r.body.draft)
  gemini.queue.push(reading({ date: TOMORROW, location: 'The Corner Room downtown' }))
  r = await read()
  check('a place it can’t find on campus: no building, and a note to pick one', r.body.draft.building === null && /Couldn’t place “The Corner Room downtown”/.test(r.body.notes.join()), r.body)
  gemini.queue.push(reading({ date: TOMORROW, title: '', theme: 'Party', free_food: false, free_stuff: true }))
  r = await read()
  check('no readable title: a note; an unknown type is dropped; free stuff is a perk', r.body.draft.title === '' && /Add a title/.test(r.body.notes.join()) && r.body.draft.theme === null && JSON.stringify(r.body.draft.benefits) === '["Free Stuff"]', r.body)

  // Ten reads so far: a fresh AI allowance for the rest (it's shared with search, plans and the assistant).
  mock.db.searchQuota.clear()
  gemini.queue.push(reading({ is_event_flyer: false }))
  r = await read()
  check('a photo that isn’t a flyer: 422, with how to go on', r.status === 422 && /doesn’t look like an event flyer/.test(r.body.error), r)
  gemini.queue.push(402)
  r = await read()
  check('Gemini unavailable: 503, saying to fill it in by hand', r.status === 503 && /Fill in the event yourself/.test(r.body.error), r)

  const serverLog = logged.filter((line) => !/^(PASS|FAIL) /.test(line))
  check('nothing logged contains the photo or what it said', !serverLog.some((line) => line.includes(PHOTO.slice(0, 20)) || /Blitz|HUB 233/.test(line)), serverLog)
} catch (e) {
  failures++
  console.log(`FAIL crashed :: ${e.stack}`)
} finally {
  mock.close()
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll read-flyer API checks passed')
process.exit(failures ? 1 : 0)
