// "Plan my day" without AI (api/_planRoute.ts): reading when someone is free from their words, checking the
// window Gemini works out, building the walking route (order, walking times, time at each stop, the window's end,
// repeats, multi-day and online events), and keyword picks when Gemini can't answer.
import { DETOUR, MAX_STOPS, MIN_STAY_MIN, WALK_M_PER_MIN, atLocal, checkWindow, interestsIn, keywordCandidates, local, parseWindow, planRoute, walk } from '../../api/_planRoute.ts'
import { distanceM } from '../../src/lib/geo.ts'

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)}`)
  if (!ok) failures++
}

const MIN = 60_000
const TUE = '2026-12-08' // a Tuesday, Eastern standard time
const t = (hhmm, date = TUE) => {
  const [h, m] = hhmm.split(':').map(Number)
  return atLocal(date, h * 60 + m)
}
const clock = (ms) => {
  const { date, minutes } = local(ms)
  return `${date} ${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}
const span = (w) => `${clock(w.start)} → ${clock(w.end)}`

// --- State College time
check('2 PM in December is 19:00 UTC (EST)', new Date(t('14:00')).toISOString() === '2026-12-08T19:00:00.000Z', new Date(t('14:00')).toISOString())
check('2 PM in June is 18:00 UTC (EDT)', new Date(t('14:00', '2027-06-08')).toISOString() === '2027-06-08T18:00:00.000Z')
check('the day after daylight saving starts is still 2 PM local', clock(t('14:00', '2027-03-15')) === '2027-03-15 14:00')

// --- Reading when someone is free
const cases = [
  // [said at, words, expected window]
  ['13:00', 'I’m free 2–6 today', `${TUE} 14:00 → ${TUE} 18:00`],
  ['13:00', 'free from 3:30 to 5:15, into music', `${TUE} 15:30 → ${TUE} 17:15`],
  ['08:00', 'free 9-11', `${TUE} 09:00 → ${TUE} 11:00`],
  ['13:00', 'free 9-11', `${TUE} 21:00 → ${TUE} 23:00`],
  ['08:00', '11-2pm', `${TUE} 11:00 → ${TUE} 14:00`],
  ['08:00', 'between 10am and noon', `${TUE} 10:00 → ${TUE} 12:00`],
  ['08:00', 'free 10:30-14:30', `${TUE} 10:30 → ${TUE} 14:30`],
  ['08:00', 'free 14:00 to 18:00', `${TUE} 14:00 → ${TUE} 18:00`],
  ['21:00', 'free 2-6', '2026-12-09 14:00 → 2026-12-09 18:00'],
  ['21:00', 'until 5', '2026-12-09 09:00 → 2026-12-09 17:00'],
  ['13:00', 'until 5', `${TUE} 13:00 → ${TUE} 17:00`],
  ['13:00', 'after 7 tomorrow', '2026-12-09 19:00 → 2026-12-09 23:00'],
  ['13:00', 'Saturday 1-4pm', '2026-12-12 13:00 → 2026-12-12 16:00'],
  ['09:00', 'this afternoon', `${TUE} 12:00 → ${TUE} 17:00`],
  ['09:00', 'tonight', `${TUE} 17:00 → ${TUE} 23:00`],
  ['13:00', 'next 2 hours', `${TUE} 13:00 → ${TUE} 15:00`],
  ['13:00', 'anything fun', `${TUE} 13:00 → ${TUE} 17:00`],
]
for (const [at, words, expected] of cases) {
  const got = span(parseWindow(words, t(at)))
  check(`“${words}” said at ${at} → ${expected}`, got === expected, got)
}
check('“now” is rounded up to the next 5 minutes', clock(parseWindow('next 2 hours', t('13:02')).start) === `${TUE} 13:05`)
check('a window starting earlier today starts now', clock(parseWindow('free 12-5', t('14:20')).start) === `${TUE} 14:20`)
check('the label says when, in plain words', /^2:00\s*–\s*6:00\sPM today$/.test(parseWindow('free 2-6', t('13:00')).label), parseWindow('free 2-6', t('13:00')).label)
check('…and tomorrow, or the weekday', /tomorrow$/.test(parseWindow('free 2-6', t('21:00')).label) && /Saturday$/.test(parseWindow('Saturday 1-4pm', t('13:00')).label))
check('…and past midnight without dates', /^9:00\sPM\s–\s1:00\sAM today$/.test(parseWindow('whenever', t('21:00')).label), parseWindow('whenever', t('21:00')).label)

// --- Checking Gemini's window
const now = t('13:00')
check('a real window is used as given', span(checkWindow(TUE, '14:00', '18:00', now)) === `${TUE} 14:00 → ${TUE} 18:00`)
check('a start in the past becomes now', span(checkWindow(TUE, '12:00', '15:00', now)) === `${TUE} 13:00 → ${TUE} 15:00`)
check('an end before the start runs past midnight', span(checkWindow(TUE, '21:00', '01:00', now)) === `${TUE} 21:00 → 2026-12-09 01:00`)
check('a window that already ended is refused', checkWindow(TUE, '09:00', '12:00', now) === null)
check('a window too short to visit anything is refused', checkWindow(TUE, '13:00', '13:10', now) === null)
check('a window over 16 hours is refused', checkWindow(TUE, '05:00', '23:30', t('04:00')) === null)
check('a window more than a week out is refused', checkWindow('2026-12-20', '14:00', '18:00', now) === null)
check('garbage is refused', [['', '14:00', '18:00'], [TUE, '2pm', '6pm'], [TUE, '25:00', '26:00'], ['12/08/2026', '14:00', '18:00'], [TUE, 14, 18]].every((a) => checkWindow(...a, now) === null))

// --- The route
const PATTEE = { num: '0003000', name: 'Pattee Library', lat: 40.797799, lng: -77.866229 }
const OLD_MAIN = { num: '0001000', name: 'Old Main', lat: 40.796443, lng: -77.862804 }
const HUB = { num: '0101000', name: 'HUB-Robeson Center', lat: 40.798164, lng: -77.859948 }
const STADIUM = { num: '0900000', name: 'Beaver Stadium', lat: 40.812153, lng: -77.856202 }
let n = 0
const ev = (title, from, to, building, extra = {}) => ({
  id: `e${++n}`,
  title,
  organization: null,
  theme: null,
  categories: [],
  location: building?.name ?? 'Online',
  starts_at: new Date(t(from)).toISOString(),
  ends_at: new Date(t(to)).toISOString(),
  building,
  ...extra,
})
const window = parseWindow('free 2-6', now) // 2:00 – 6:00 PM
const rank = (events) => events.map((event, i) => ({ event, score: 2 - i / events.length, reason: `pick ${i + 1}` }))
const titles = (stops) => stops.map((s) => s.event.title)

const jazz = ev('Jazz at Pattee', '14:00', '15:00', PATTEE)
const picnic = ev('Picnic on the Lawn', '15:00', '16:00', OLD_MAIN)
const trivia = ev('Trivia Night', '16:30', '18:30', HUB)
const farGame = ev('Stadium Tour', '15:05', '15:30', STADIUM)
const jazzAgain = ev('Jazz at Pattee', '16:00', '17:00', PATTEE)
const later = ev('Late Show', '19:00', '21:00', HUB)
const online = ev('Virtual Study Hall', '14:00', '18:00', null)
const exhibit = ev('Winter Exhibit', '09:00', '09:00', PATTEE, { ends_at: new Date(t('18:00', '2026-12-20')).toISOString() })

let stops = planRoute(rank([farGame, jazz, picnic, trivia, jazzAgain, later, online, exhibit]), window)
check('the route visits the events that fit, in time order', JSON.stringify(titles(stops)) === JSON.stringify(['Jazz at Pattee', 'Picnic on the Lawn', 'Trivia Night']), titles(stops))
check(`at most ${MAX_STOPS} stops`, stops.length <= MAX_STOPS)
check('a far event that can’t be reached in time is left out (even ranked first)', !titles(stops).includes('Stadium Tour'))
check('a repeat session of the same event counts once', titles(stops).filter((x) => x === 'Jazz at Pattee').length === 1)
check('events outside the window, online, or multi-day are never stops', !stops.some((s) => [later.id, online.id, exhibit.id].includes(s.event.id)))
check('each stop starts after the last one ends plus the walk', stops.every((s, i) => i === 0 || s.arrive >= stops[i - 1].leave + s.walkMin * MIN))
check('nobody arrives before an event starts or stays past its end', stops.every((s) => s.arrive >= Date.parse(s.event.starts_at) && s.leave <= Date.parse(s.event.ends_at)))
check('each stop gets at least 20 minutes', stops.every((s) => s.leave - s.arrive >= MIN_STAY_MIN * MIN))
check('the route ends by the end of the free time', stops.at(-1).leave <= window.end && clock(stops.at(-1).leave) === `${TUE} 18:00`, clock(stops.at(-1).leave))
const leg = walk(PATTEE, OLD_MAIN)
const straight = distanceM(PATTEE.lat, PATTEE.lng, OLD_MAIN.lat, OLD_MAIN.lng)
check('walking is the straight line plus detours, at walking pace', leg.m === Math.round(straight * DETOUR) && leg.min === Math.ceil(leg.m / WALK_M_PER_MIN) && stops[1].walkMin === leg.min, { leg, straight })
check('the first stop has no walk when the start isn’t known', stops[0].walkMin === 0 && stops[0].walkM === 0)
check('the same building is no walk', walk(PATTEE, PATTEE).min === 0 && walk(PATTEE, PATTEE).m === 0)

stops = planRoute(rank([jazz, picnic]), window, HUB)
check('from a known building, the first stop includes the walk there', stops[0].walkMin === walk(HUB, PATTEE).min && stops[0].walkMin > 0, stops[0])

// Two events far apart at the same time: only one fits.
const clash = planRoute(rank([ev('Talk A', '14:00', '14:30', PATTEE), ev('Talk B', '14:00', '14:30', STADIUM)]), window)
check('events at the same time, far apart: only one is planned', clash.length === 1 && clash[0].event.title === 'Talk A', titles(clash))
// A short event (15 minutes) only needs its own length.
const short = planRoute(rank([ev('Quick Demo', '14:00', '14:15', PATTEE)]), window)
check('an event shorter than 20 minutes is still a stop', short.length === 1)
// Starts too close to the end of the window.
check('an event that starts as the free time ends isn’t planned', planRoute(rank([ev('Too Late', '17:50', '19:00', PATTEE)]), window).length === 0)
check('no candidates, no route', planRoute([], window).length === 0)
// A long event, then one later: stay at the first until it's time to walk over, instead of waiting around.
const lingered = planRoute(rank([ev('Long Concert', '14:00', '17:00', PATTEE), ev('Evening Talk', '16:30', '18:00', OLD_MAIN)]), window)
check(
  'each stop lasts until it’s time to walk to the next',
  lingered.length === 2 && lingered[0].leave === lingered[1].arrive - lingered[1].walkMin * MIN && clock(lingered[1].arrive) === `${TUE} 16:30`,
  lingered.map((s) => [clock(s.arrive), clock(s.leave)]),
)
// More liked stops beat a shorter walk.
const three = planRoute(rank([jazz, picnic, trivia]), window)
check('it prefers more of the picked events over less walking', three.length === 3, titles(three))

// --- Without Gemini
check('times and filler leave only what someone likes', interestsIn('I’m free 2-6 today, into music') === 'music', interestsIn('I’m free 2-6 today, into music'))
check('…“free food” keeps the food', interestsIn('Until 5, something with free food') === 'food', interestsIn('Until 5, something with free food'))
check('…and a plain time leaves nothing', interestsIn('Free 2–6 today') === '' && interestsIn('next 2 hours') === '' && interestsIn('Saturday 1-4pm') === '')
const music = ev('Jazz Ensemble Concert', '15:00', '16:00', HUB, { theme: 'Arts' })
const pool = [jazz, picnic, trivia, music, later, online]
let picks = keywordCandidates('free 2-6, into music', pool, window, now)
check('keyword picks rank what they asked for', picks[0]?.event.title === 'Jazz Ensemble Concert' && picks.every((p) => /music|jazz/i.test(p.event.title + p.reason)), picks.map((p) => p.event.title))
picks = keywordCandidates('free 2-6', pool, window, now)
check('with no interests, everything walkable in the window is a candidate', JSON.stringify(picks.map((p) => p.event.id).sort()) === JSON.stringify([jazz.id, picnic.id, trivia.id, music.id].sort()), picks.map((p) => p.event.title))
picks = keywordCandidates('free 2-6, into underwater basket weaving', pool, window, now)
check('no keyword hits still plans what’s on', picks.length === 4)

console.log(failures ? `\n${failures} check(s) failed` : '\nAll plan-route checks passed')
process.exit(failures ? 1 : 0)
