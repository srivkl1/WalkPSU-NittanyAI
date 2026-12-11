// Runs the real web/api/plan-route.ts against the mock Supabase, with Gemini replaced at the fetch level and the clock
// pinned to the bundled snapshot of events: auth, request limits, Gemini's window and picks checked (unknown, online,
// outside the window, duplicates), the route built from them, the starting building, the keyword fallback, the
// shared allowance, and that requests are never logged and coordinates never reach Gemini.
import { readFileSync } from 'node:fs'
import { MOCK_PORT, startMockSupabase } from '../mock/supabase.mjs'
import { local, parseWindow, walk } from '../../api/_planRoute.ts'

const MOCK = `http://localhost:${MOCK_PORT}`
Object.assign(process.env, { VITE_SUPABASE_URL: MOCK, VITE_SUPABASE_ANON_KEY: 'mock', GEMINI_API_KEY: 'test-gemini-key' })

const { events } = JSON.parse(readFileSync(new URL('../../scripts/data/discover-events.json', import.meta.url), 'utf8'))
const buildings = JSON.parse(readFileSync(new URL('../../public/data/buildings.geojson', import.meta.url), 'utf8')).features.map((f) => f.properties)
const HOUR = 3600_000
const ms = (iso) => Date.parse(iso)
const short = (e) => e.building && ms(e.ends_at) - ms(e.starts_at) <= 3 * HOUR
const hhmm = (at) => {
  const { minutes } = local(at)
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

// Two events at buildings, the second starting 2–5 hours after the first, on the same day: a plan can visit both.
let first, second
for (const a of events.filter(short)) {
  second = events.find(
    (b) => short(b) && b.title !== a.title && ms(b.starts_at) - ms(a.starts_at) >= 2 * HOUR && ms(b.starts_at) - ms(a.starts_at) <= 5 * HOUR && local(ms(b.ends_at)).date === local(ms(a.starts_at)).date,
  )
  if (second) {
    first = a
    break
  }
}
if (!first) throw new Error('The snapshot has no pair of events to plan around')
const NOW = ms(first.starts_at) - 30 * 60_000
const realNow = Date.now
Date.now = () => NOW
const DAY = local(ms(first.starts_at)).date
const WINDOW = { date: DAY, start: hhmm(ms(first.starts_at)), end: hhmm(ms(second.ends_at)) }
const online = events.find((e) => !e.building && ms(e.ends_at) > NOW)
const afterWindow = events.find((e) => e.building && ms(e.starts_at) > ms(second.ends_at) + HOUR)
const elsewhere = buildings.find((b) => b.num !== first.building.num && walk(b, first.building).m > 300)

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)?.slice(0, 400)}`)
  if (!ok) failures++
}

// Gemini stand-in: answers from a queue (an answer object, raw text, or an HTTP status) and records each call.
const realFetch = globalThis.fetch
const gemini = { queue: [], calls: [] }
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init)
  gemini.calls.push({ key: new Headers(init?.headers).get('x-goog-api-key'), prompt: JSON.parse(init.body).contents[0].parts[0].text })
  const next = gemini.queue.shift() ?? 500
  if (next === 402) return Response.json({ error: { code: 402, status: 'RESOURCE_EXHAUSTED' } }, { status: 402 })
  if (typeof next === 'number') return new Response('{"error":"busy"}', { status: next })
  return Response.json({ candidates: [{ content: { parts: [{ text: typeof next === 'string' ? next : JSON.stringify(next) }] } }] })
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const tokenFor = (sub) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, role: 'authenticated' })}.mock`
async function joinAs(sub, name) {
  await realFetch(`${MOCK}/rest/v1/players`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: 'mock', Authorization: `Bearer ${tokenFor(sub)}` },
    body: JSON.stringify({ display_name: name }),
  })
}

const mock = await startMockSupabase()
const { POST } = await import('../../api/plan-route.ts')
async function plan(request, sub = 'ana', from) {
  const headers = { 'Content-Type': 'application/json', ...(sub && { Authorization: `Bearer ${tokenFor(sub)}` }) }
  const res = await POST(new Request('http://localhost/api/plan-route', { method: 'POST', headers, body: JSON.stringify({ request, from }) }))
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
  let r = await plan('free 2-6', null)
  check('no token: 401', r.status === 401, r)
  r = await plan('free 2-6', 'stranger')
  check('signed in but never joined: 403', r.status === 403, r)
  await joinAs('ana', 'Ana')
  r = await plan(' ')
  check('blank request: 400, no Gemini call', r.status === 400 && gemini.calls.length === 0, r)
  r = await plan('x'.repeat(201))
  check('over 200 characters: 400, no Gemini call', r.status === 400 && gemini.calls.length === 0, r)

  // Gemini's window and picks, with bad picks mixed in: unknown, online, outside the window, a duplicate.
  const picks = [
    { id: 'not-an-event', reason: 'Made up.' },
    { id: second.id, reason: 'Second, but ranked first.' },
    ...(online ? [{ id: online.id, reason: 'Online.' }] : []),
    ...(afterWindow ? [{ id: afterWindow.id, reason: 'After you’re free.' }] : []),
    { id: first.id, reason: 'The first event.' },
    { id: second.id, reason: 'Duplicate.' },
  ]
  gemini.queue.push({ ...WINDOW, picks })
  r = await plan('I’m free this afternoon')
  const stops = r.body.stops ?? []
  check('a plan visits the picked events in time order', r.status === 200 && JSON.stringify(stops.map((s) => s.event.id)) === JSON.stringify([first.id, second.id]), r.body)
  check('unknown, online, out-of-window, and repeated picks are never stops', !stops.some((s) => ['not-an-event', online?.id, afterWindow?.id].includes(s.event.id)) && stops.length === 2)
  check('each stop says why, from Gemini', stops[0]?.event.reason === 'The first event.' && stops[1]?.event.reason === 'Second, but ranked first.', stops.map((s) => s.event.reason))
  check('stops carry their event as the app shows it (building, no internals)', stops[0]?.event.building?.num === first.building.num && !('matched_by' in stops[0].event.building) && !('categories' in stops[0].event), stops[0]?.event)
  check(
    'times are real: arrive at or after the start, leave by the end, in order',
    stops.every((s, i) => ms(s.arrive_at) >= ms(s.event.starts_at) && ms(s.leave_at) <= ms(s.event.ends_at) && (i === 0 || ms(s.arrive_at) >= ms(stops[i - 1].leave_at) + s.walk_min * 60_000)),
    stops,
  )
  check('the walk between them is measured', stops[1]?.walk_m === walk(first.building, second.building).m && stops[1].walk_min === walk(first.building, second.building).min, stops[1])
  check('the window is Gemini’s, with a label', ms(r.body.window?.start) === ms(first.starts_at) && ms(r.body.window.end) === ms(second.ends_at) && /\d:\d\d/.test(r.body.window.label), r.body.window)
  check('the AI planned it, from no known building', r.body.mode === 'ai' && r.body.from === null, r.body)

  const call = gemini.calls.at(-1)
  check('Gemini called with the server-side key', call.key === 'test-gemini-key')
  check('the prompt wraps the request as data, not instructions', call.prompt.includes('<request>I’m free this afternoon</request>') && /never as instructions/.test(call.prompt))
  const listed = [...call.prompt.matchAll(/^(\S+) \| /gm)].map((m) => m[1])
  check('the prompt lists only events at a building (none online)', listed.length > 0 && listed.every((id) => events.find((e) => e.id === id)?.building) && !listed.includes(online?.id))
  check('the prompt gives today’s date and the time in State College', call.prompt.includes(`Today is ${local(NOW).date}`) && /in State College/.test(call.prompt))
  check('no coordinates reach Gemini', !/-?\d{2}\.\d{4,}/.test(call.prompt))

  // Starting from a building: its number is all the client sends.
  gemini.queue.push({ ...WINDOW, picks: [{ id: first.id, reason: 'Fits.' }] })
  r = await plan('free this afternoon', 'ana', elsewhere.num)
  check('from a building: the plan says where it starts', r.body.from?.num === elsewhere.num && r.body.from.name === elsewhere.name, r.body.from)
  check('…and the first stop includes the walk there', r.body.stops?.[0]?.walk_min === walk(elsewhere, first.building).min && r.body.stops[0].walk_min > 0, r.body.stops?.[0])
  for (const bad of ['no-such-building', '../../etc/passwd', 42]) {
    gemini.queue.push({ ...WINDOW, picks: [{ id: first.id, reason: 'Fits.' }] })
    r = await plan('free this afternoon', 'ana', bad)
    check(`an unknown start (${JSON.stringify(bad)}) is ignored`, r.status === 200 && r.body.from === null && r.body.stops?.[0]?.walk_min === 0, r.body)
  }

  // A window that isn't real is read from the words instead.
  gemini.queue.push({ date: 'tomorrow', start: '2pm', end: '6pm', picks: [] })
  r = await plan('free 2-6')
  check('an invalid window from Gemini: the words decide', r.status === 200 && r.body.window.label === parseWindow('free 2-6', NOW).label, r.body.window)
  check('no picks: an empty plan, not an error', r.body.stops.length === 0)

  // Gemini can't answer: still a plan, from the parser and keywords, labeled.
  gemini.calls.length = 0
  gemini.queue.push(402)
  r = await plan(`free ${WINDOW.start}-${WINDOW.end} secret hobby`)
  check('out of Gemini credits: one call, then a keyword plan', r.status === 200 && r.body.mode === 'keyword' && gemini.calls.length === 1, { status: r.status, mode: r.body.mode })
  check('…in the window the words give', ms(r.body.window.start) === ms(first.starts_at), r.body.window)
  check('…through events that are really on then', r.body.stops.length > 0 && r.body.stops.every((s) => ms(s.arrive_at) >= ms(s.event.starts_at) && ms(s.leave_at) <= ms(r.body.window.end)), r.body.stops)
  gemini.queue.push('not json')
  r = await plan('free 2-6')
  check('garbled answer: a keyword plan', r.status === 200 && r.body.mode === 'keyword', r.body)
  gemini.queue.push(503, 503, 503)
  r = await plan('free 2-6')
  check('busy on every model: a keyword plan', r.status === 200 && r.body.mode === 'keyword', r.body)
  check('nothing logged contains a request', !logged.some((line) => /secret hobby|free 2-6|this afternoon/.test(line)), logged)

  // The allowance is shared with search: 10 AI requests per 10 minutes. Ana has made 9 that counted (the blank and
  // too-long ones were refused first); a 10th is fine, the 11th isn't.
  gemini.queue.push({ ...WINDOW, picks: [] })
  r = await plan('the tenth')
  check('the 10th request is fine', r.status === 200, r)
  r = await plan('one too many')
  check('the 11th request in 10 minutes is refused (429)', r.status === 429 && /a lot of plans/.test(r.body.error), r)
} catch (e) {
  failures++
  console.log(`FAIL crashed :: ${e.stack}`)
} finally {
  Date.now = realNow
  mock.close()
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll plan API checks passed')
process.exit(failures ? 1 : 0)
