// Runs the real web/api/screen-meetup.ts against the mock Supabase, with Gemini faked: auth and length, the word
// rules deciding without Gemini, Gemini refusing with its reason, approvals recorded for the right player and text
// (and create_meetup then accepting it once), the rules-only fallback when Gemini is down or the allowance is used
// up, the prompt holding only the text, and nothing logged.
import { MOCK_PORT, startMockSupabase } from '../mock/supabase.mjs'

const MOCK = `http://localhost:${MOCK_PORT}`
Object.assign(process.env, { VITE_SUPABASE_URL: MOCK, VITE_SUPABASE_ANON_KEY: 'mock', SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role', GEMINI_API_KEY: 'test-gemini-key' })

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)?.slice(0, 500)}`)
  if (!ok) failures++
}

const realFetch = globalThis.fetch
const gemini = { queue: [], prompts: [] }
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init)
  gemini.prompts.push(JSON.parse(init.body).contents[0].parts[0].text)
  const next = gemini.queue.shift() ?? 500
  if (next === 402) return Response.json({ error: { code: 402, status: 'RESOURCE_EXHAUSTED' } }, { status: 402 })
  if (typeof next === 'number') return new Response('{"error":"busy"}', { status: next })
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }] })
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const tokenFor = (sub) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, role: 'authenticated' })}.mock`
const rest = (path, body, sub) =>
  realFetch(`${MOCK}/rest/v1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: 'mock', Authorization: `Bearer ${tokenFor(sub)}` }, body: JSON.stringify(body) })

const mock = await startMockSupabase()
const { POST } = await import('../../api/screen-meetup.ts')
async function screen(text, sub = 'ana') {
  const headers = { 'Content-Type': 'application/json', ...(sub && { Authorization: `Bearer ${tokenFor(sub)}` }) }
  const res = await POST(new Request('http://localhost/api/screen-meetup', { method: 'POST', headers, body: JSON.stringify({ text }) }))
  return { status: res.status, body: await res.json() }
}
const approvals = () => mock.db.meetupApprovals

const logged = []
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console)
  console[level] = (...args) => {
    logged.push(args.map(String).join(' '))
    if (level !== 'error') original(...args)
  }
}

try {
  let r = await screen('Volleyball on the lawn', null)
  check('no token: 401', r.status === 401, r)
  r = await screen('Volleyball on the lawn', 'stranger')
  check('signed in but never joined: 403', r.status === 403, r)
  for (const sub of ['ana', 'ben']) await rest('players', { display_name: sub }, sub)
  const ana = mock.db.players.find((p) => p.display_name === 'ana')
  r = await screen('hi')
  check('under 3 characters: 400, no Gemini call', r.status === 400 && gemini.prompts.length === 0, r)
  r = await screen('x'.repeat(81))
  check('over 80 characters: 400', r.status === 400, r)

  r = await screen('Selling textbooks, venmo me')
  check('the word rules refuse without asking Gemini', r.body.ok === false && /selling/.test(r.body.reason) && r.body.mode === 'rules' && gemini.prompts.length === 0 && approvals().length === 0, r.body)

  gemini.queue.push({ allowed: false, reason: 'Keep it about the activity, not a specific person.' })
  r = await screen('Come watch Jake from 3rd floor')
  check('Gemini refuses, with its reason, and nothing is approved', r.body.ok === false && /not a specific person/.test(r.body.reason) && r.body.mode === 'ai' && approvals().length === 0, r.body)
  check('the prompt holds only the post, between markers', gemini.prompts[0].includes('<post>Come watch Jake from 3rd floor</post>') && !/40\.\d|-77\.\d/.test(gemini.prompts[0]))

  gemini.queue.push({ allowed: true, reason: '' })
  r = await screen('  Volleyball on the HUB lawn, come play!  ')
  check('allowed: approved for me and that (trimmed) text', r.body.ok === true && r.body.mode === 'ai' && approvals().length === 1 && approvals()[0].player_id === ana.id && approvals()[0].text === 'Volleyball on the HUB lawn, come play!', { body: r.body, approvals: approvals() })
  const post = (text, sub = 'ana') => rest('rpc/create_meetup', { p_text: text, p_lat: 40.7982, p_lng: -77.8599, p_minutes: 30 }, sub)
  let res = await post('Volleyball on the HUB lawn, come play!', 'ben')
  check('another player can’t post my screened text', res.status === 400)
  res = await post('Volleyball on the HUB lawn, come play!')
  check('I can post it, once', res.status === 200 && approvals().length === 0, await res.json())
  res = await post('Volleyball on the HUB lawn, come play!')
  check('…and not twice without screening again', res.status === 400)
  res = await post('Something never screened')
  check('an unscreened text is refused', res.status === 400)

  gemini.queue.push(402)
  r = await screen('Frisbee by Old Main', 'ben')
  check('Gemini out of credits: the rules decide (approved, labeled)', r.body.ok === true && r.body.mode === 'rules' && approvals().length === 1, r.body)
  gemini.queue.push(503, 503, 503)
  r = await screen('Text me 814-555-0123 for frisbee', 'ben')
  check('…and the rules still refuse what they catch', r.body.ok === false && /phone/.test(r.body.reason), r.body)

  // The AI allowance (10 per 10 minutes, shared with search and the assistant): past it, the rules alone decide.
  for (let i = 0; i < 9; i++) {
    gemini.queue.push({ allowed: true, reason: '' })
    await screen(`Chess game number ${i}`)
  }
  const asked = gemini.prompts.length
  r = await screen('Chess game, one more')
  check('past the allowance, posting still works (rules only, no Gemini call)', r.body.ok === true && r.body.mode === 'rules' && gemini.prompts.length === asked, r.body)

  const serverLog = logged.filter((line) => !/^(PASS|FAIL) /.test(line))
  check('nothing logged contains a post', !serverLog.some((line) => /volleyball|jake|frisbee|venmo|chess/i.test(line)), serverLog)
} catch (e) {
  failures++
  console.log(`FAIL crashed :: ${e.stack}`)
} finally {
  mock.close()
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll screen-meetup API checks passed')
process.exit(failures ? 1 : 0)
