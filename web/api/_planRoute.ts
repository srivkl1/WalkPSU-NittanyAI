import { distanceM } from '../src/lib/geo.ts'
import { keywordSearch, type KeywordEvent } from './_keywordSearch.ts'

// "Plan my day" without AI: when someone is free (parseWindow) and the walking route through the best events
// in that time (planRoute). plan-route.ts asks Gemini for the window and which events fit the person, then builds
// the route here, so walking times and event hours are always real. Leading underscore: not an endpoint.

export const TIME_ZONE = 'America/New_York'
const MIN = 60_000
const HOUR = 60 * MIN

/** Walking pace (about 3 mph) and how much longer a real path is than a straight line between buildings. */
export const WALK_M_PER_MIN = 80
export const DETOUR = 1.3
/** Time at each stop: at least 20 minutes (or the whole event, if shorter), at most an hour before moving on. */
export const MIN_STAY_MIN = 20
export const MAX_STAY_MIN = 60
export const MAX_STOPS = 3
/** Events the planner chooses among; enough for good routes, few enough to try every order. */
export const MAX_CANDIDATES = 12
/** Longer than this is a multi-day listing ("Exhibit through May"), not something to walk to this afternoon. */
const MAX_EVENT_MS = 12 * HOUR
const MAX_WINDOW_MS = 16 * HOUR
const MAX_DAYS_AHEAD = 7
/** No time given: from now for this long. */
const DEFAULT_WINDOW_MS = 4 * HOUR

// --- State College time

const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** The local date ("2026-12-08"), minutes since local midnight, and weekday (0 = Sunday) of an instant. */
export function local(at: number) {
  const p = Object.fromEntries(parts.formatToParts(at).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: WEEKDAYS.indexOf(p.weekday.toLowerCase()) }
}

/** The instant of a local wall-clock time on a local date (daylight saving included). */
export function atLocal(date: string, minutes: number) {
  const [y, m, d] = date.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d, 0, minutes)
  const seen = local(guess)
  const [sy, sm, sd] = seen.date.split('-').map(Number)
  return guess - (Date.UTC(sy, sm - 1, sd, 0, seen.minutes) - guess)
}

export function addDays(date: string, days: number) {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

const clockRange = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit' })
const dayName = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'long' })

export type Window = { start: number; end: number; label: string }

/** "2:00 – 6:00 PM today", "10:00 AM – 1:00 PM tomorrow", "7:00 – 10:00 PM Saturday". */
export function windowLabel(start: number, end: number, now: number) {
  const day = local(start).date
  const today = local(now).date
  const when = day === today ? 'today' : day === addDays(today, 1) ? 'tomorrow' : dayName.format(start)
  // Past midnight, formatRange would print both dates.
  const range = local(end).date === day ? clockRange.formatRange(start, end) : `${clockRange.format(start)} – ${clockRange.format(end)}`
  return `${range} ${when}`
}

const makeWindow = (start: number, end: number, now: number): Window => ({ start, end, label: windowLabel(start, end, now) })

/**
 * Checks a window someone (Gemini) worked out: a local date and "HH:MM" times. Null unless it's a real span that
 * hasn't ended, starts within a week, and lasts at most 16 hours. A start in the past becomes now.
 */
export function checkWindow(date: unknown, start: unknown, end: unknown, now: number): Window | null {
  const hhmm = (v: unknown) => {
    const m = typeof v === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(v.trim()) : null
    return m && Number(m[1]) <= 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null
  }
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const s = hhmm(start)
  let e = hhmm(end)
  if (s === null || e === null) return null
  if (e <= s) e += 24 * 60 // "9 PM to 1 AM"
  const from = Math.max(atLocal(date, s), now)
  const to = atLocal(date, e)
  if (to - from < MIN_STAY_MIN * MIN || to - atLocal(date, s) > MAX_WINDOW_MS || from > now + MAX_DAYS_AHEAD * 24 * HOUR) return null
  return makeWindow(roundUp(from, now), to, now)
}

/** "Now" rounded up to the next 5 minutes, so a plan doesn't say 2:03. Other times stay as they are. */
const roundUp = (at: number, now: number) => (at === now ? Math.ceil(now / (5 * MIN)) * 5 * MIN : at)

type Clock = { h: number; m: number; mer: 'am' | 'pm' | null }
const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|a|p)?`
const toClock = (h: string, m: string | undefined, mer: string | undefined): Clock | null => {
  const hour = Number(h)
  if (hour > 23 || (m !== undefined && Number(m) > 59)) return null
  // 24-hour times ("14:30", "0:15") say am or pm themselves.
  if (hour === 0 || hour > 12) return mer ? null : { h: hour % 12 || 12, m: Number(m ?? 0), mer: hour === 0 ? 'am' : 'pm' }
  return { h: hour, m: Number(m ?? 0), mer: mer ? (mer.startsWith('a') ? 'am' : 'pm') : null }
}
const at = (c: Clock, mer: 'am' | 'pm') => ((c.h % 12) + (mer === 'pm' ? 12 : 0)) * 60 + c.m
/** No am/pm: the first of am or pm that isn't before `notBefore` (so "3" at 1 PM is 3 PM, "9" at 8 AM is 9 AM). */
const guess = (c: Clock, notBefore: number) => (c.h === 12 ? at(c, 'pm') : at(c, 'am') >= notBefore ? at(c, 'am') : at(c, 'pm'))

/**
 * When someone is free, from their own words, without AI: "free 2–6 today", "until 5", "after 7 tomorrow", "this
 * afternoon", "next 2 hours", "Saturday 1-4pm". Times are State College time. With no time given: the next 4 hours.
 * A window that has already passed today ("2-6" said at 8 PM) means tomorrow, unless a day was named.
 */
export function parseWindow(text: string, now: number): Window {
  const q = ` ${text.toLowerCase().replace(/[–—]/g, '-').replace(/\bnoon\b/g, '12pm').replace(/\bmidnight\b/g, '11:59pm').replace(/\s+/g, ' ')} `
  const today = local(now)
  let date = today.date
  let namedDay = false
  if (/\btomorrow\b/.test(q)) {
    date = addDays(today.date, 1)
    namedDay = true
  } else {
    const day = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].findIndex((name) =>
      new RegExp(`\\b${name.slice(0, 3)}(${name.slice(3)})?\\b`).test(q),
    )
    if (day >= 0) {
      date = addDays(today.date, (day - today.weekday + 7) % 7)
      namedDay = date !== today.date
    }
  }
  const isToday = date === today.date
  const nowMin = isToday ? today.minutes : 0
  // Bare hours before 8 AM are almost never meant ("free 2-6" is the afternoon, "after 7" the evening), so they're PM.
  const notBefore = isToday ? Math.max(nowMin - 60, 8 * 60) : 8 * 60
  /** "Until 5" or "for 2 hours": from now, or from 9 AM on another day. */
  const daytime = (otherDay: number) => (isToday ? nowMin : otherDay)

  let start: number | null = null
  let end: number | null = null
  const range = new RegExp(`\\b${CLOCK}\\s*(?:-|to|until|till|til|and)\\s*${CLOCK}(?![\\d:])`).exec(q)
  const hours = /\b(?:next|for)\s+(\d{1,2}|an?|one|two|three|four|five)\s*(?:hours?|hrs?|h)\b/.exec(q)
  const until = new RegExp(`\\b(?:until|till|til|before|by)\\s+${CLOCK}(?![\\d:])`).exec(q)
  const after = new RegExp(`\\b(?:after|from|starting|at|around)\\s+${CLOCK}(?![\\d:])`).exec(q)
  if (range) {
    const a = toClock(range[1], range[2], range[3])
    const b = toClock(range[4], range[5], range[6])
    if (a && b) {
      // "2-6pm": the start shares the end's am/pm unless that puts it after the end ("11-2pm" is 11 AM).
      start = a.mer ? at(a, a.mer) : b.mer ? (at(a, b.mer) < at(b, b.mer) ? at(a, b.mer) : at(a, b.mer === 'am' ? 'pm' : 'am')) : guess(a, notBefore)
      end = b.mer ? at(b, b.mer) : at(b, 'am') > start ? at(b, 'am') : at(b, 'pm')
      if (end <= start) end = 24 * 60 - 1
    }
  } else if (hours) {
    const n = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5 }[hours[1]] ?? Number(hours[1])
    start = daytime(9 * 60)
    end = start + Math.min(n, 12) * 60
  } else if (until) {
    const b = toClock(until[1], until[2], until[3])
    if (b) {
      start = daytime(9 * 60)
      end = b.mer ? at(b, b.mer) : guess(b, start + 1)
    }
  } else if (after) {
    const a = toClock(after[1], after[2], after[3])
    if (a) {
      start = a.mer ? at(a, a.mer) : guess(a, notBefore)
      end = Math.min(start + DEFAULT_WINDOW_MS / MIN, 24 * 60 - 1)
    }
  }
  if (start === null || end === null) {
    if (/\bmorning\b/.test(q)) [start, end] = [8 * 60, 12 * 60]
    else if (/\b(afternoon|after class|after classes)\b/.test(q)) [start, end] = [12 * 60, 17 * 60]
    else if (/\b(tonight|evening|night)\b/.test(q)) [start, end] = [17 * 60, 23 * 60]
    else if (namedDay) [start, end] = [10 * 60, 20 * 60]
    else return makeWindow(roundUp(now, now), now + DEFAULT_WINDOW_MS, now)
  }

  // Already over today, and no day named: they mean tomorrow ("until 5" said at 9 PM starts at 9 AM, not 9 PM).
  if (isToday && !namedDay && atLocal(date, end) <= now) {
    date = addDays(date, 1)
    if (start === nowMin) start = Math.min(9 * 60, end - MIN_STAY_MIN)
  }
  const from = Math.max(atLocal(date, start), now)
  return makeWindow(roundUp(from, now), Math.max(atLocal(date, end), from + MIN_STAY_MIN * MIN), now)
}

/** An event at a campus building, and not a multi-day listing: something you can walk to. */
export const walkable = (e: { starts_at: string; ends_at: string; building: unknown }) =>
  !!e.building && Date.parse(e.ends_at) - Date.parse(e.starts_at) <= MAX_EVENT_MS

/** Whether an event is on long enough during the window to be worth a stop. */
export function fitsWindow(e: { starts_at: string; ends_at: string }, w: Window) {
  const start = Math.max(Date.parse(e.starts_at), w.start)
  const end = Math.min(Date.parse(e.ends_at), w.end)
  return end - start >= Math.min(MIN_STAY_MIN * MIN, Date.parse(e.ends_at) - Date.parse(e.starts_at))
}

// --- The route

type Point = { lat: number; lng: number }
export type PlanEvent = { id: string; title: string; starts_at: string; ends_at: string; building: (Point & { num: string }) | null }
/** An event the person would like, best first: `score` says how much (higher is better), `reason` why. */
export type Candidate<E extends PlanEvent> = { event: E; score: number; reason: string }
export type Stop<E extends PlanEvent> = { event: E; reason: string; arrive: number; leave: number; walkMin: number; walkM: number }

/** Walking from a to b: meters along a likely path and whole minutes. The same building is no walk at all. */
export function walk(a: Point & { num?: string | null }, b: Point & { num?: string | null }) {
  if (a.num && a.num === b.num) return { m: 0, min: 0 }
  const m = Math.round(distanceM(a.lat, a.lng, b.lat, b.lng) * DETOUR)
  return { m, min: Math.max(1, Math.ceil(m / WALK_M_PER_MIN)) }
}

/**
 * The best walking route through up to MAX_STOPS of the candidates inside the window, in the order they're visited.
 * Tries every order of the top MAX_CANDIDATES (at most 1,320 routes). A route earns each stop's score, minus a
 * little for walking and for waiting around, so it prefers more of the events people like, close together. Every
 * stop gets at least MIN_STAY_MIN (or the whole event, if shorter) before the event ends and before the window
 * does. `from` is where the walk starts (the person's nearest building), if known.
 */
export function planRoute<E extends PlanEvent>(candidates: Candidate<E>[], window: Window, from: (Point & { num?: string | null }) | null = null): Stop<E>[] {
  const seenTitles = new Set<string>()
  const pool = candidates
    .filter(({ event }) => {
      // Repeat sessions of one event (same title) count once: the best-ranked one.
      const key = event.title.trim().toLowerCase()
      if (!walkable(event) || !fitsWindow(event, window) || seenTitles.has(key)) return false
      seenTitles.add(key)
      return true
    })
    .slice(0, MAX_CANDIDATES)

  let best: { value: number; stops: Stop<E>[] } = { value: -Infinity, stops: [] }
  const used = new Set<number>()
  const visit = (stops: Stop<E>[], here: (Point & { num?: string | null }) | null, time: number, value: number) => {
    if (stops.length > 0 && (value > best.value + 1e-9 || (Math.abs(value - best.value) <= 1e-9 && stops.at(-1)!.leave < best.stops.at(-1)!.leave))) {
      best = { value, stops }
    }
    if (stops.length === MAX_STOPS) return
    pool.forEach(({ event, score, reason }, i) => {
      if (used.has(i)) return
      const leg = here ? walk(here, event.building!) : { m: 0, min: 0 }
      const ready = time + leg.min * MIN
      const starts = Date.parse(event.starts_at)
      const ends = Date.parse(event.ends_at)
      const arrive = Math.max(ready, starts)
      const leaveBy = Math.min(ends, window.end)
      if (leaveBy - arrive < Math.min(MIN_STAY_MIN * MIN, ends - starts)) return
      const leave = Math.min(leaveBy, arrive + MAX_STAY_MIN * MIN)
      const waitMin = (arrive - ready) / MIN
      used.add(i)
      visit([...stops, { event, reason, arrive, leave, walkMin: leg.min, walkM: leg.m }], event.building, leave, value + score - 0.02 * leg.min - 0.004 * waitMin)
      used.delete(i)
    })
  }
  visit([], from, window.start, 0)

  // The hour cap only kept options open. Now stay at each stop until it's time to walk to the next (the last one
  // until it, or the free time, ends) rather than leaving early to wait around.
  return best.stops.map((stop, i, stops) => {
    const next = stops[i + 1]
    const leave = Math.min(Date.parse(stop.event.ends_at), window.end, next ? next.arrive - next.walkMin * MIN : Infinity)
    return { ...stop, leave: Math.max(stop.leave, leave) }
  })
}

/** Scores for a ranked list (best first): from 2 down to just over 1, so one more liked stop always beats a shorter walk. */
export const rankScore = (i: number, n: number) => 1 + (n - i) / n

// --- Without AI: what the person likes, by keywords

/**
 * Words about time, being free, or wanting, which say nothing about what someone likes ("free" alone would mean free
 * food to keyword search).
 */
const TIME_TALK =
  /\b(i'?m|i am|i|am|pm|free|available|between|from|until|till|til|after|before|by|at|around|starting|today|tomorrow|tonight|this|next|for|hours?|hrs?|morning|afternoon|evening|night|noon|midnight|class|classes|plan|planning|my|me|and|to|or|then|into|like|love|want|maybe|also|with|whenever|whatever|anything|something|stuff|time|sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thurs|fri|sat)\b|\d+(:\d+)?\s*(a\.?m\.?|p\.?m\.?)?/gi

/** "free 2-6, into music" → "into music": what's left of a request once times are taken out. */
export const interestsIn = (text: string) => text.replace(/[’‘]/g, "'").replace(/[–—-]/g, ' ').replace(TIME_TALK, ' ').replace(/[^\p{L}\p{N}\p{Extended_Pictographic}&\s]+/gu, ' ').replace(/\s+/g, ' ').trim()

/**
 * Candidates without Gemini. Interest words left in the request ("music", "free food") rank events by keywords;
 * with none, every walkable event in the window is a candidate, soonest first, and the planner picks the route.
 */
export function keywordCandidates<E extends PlanEvent & KeywordEvent>(request: string, events: E[], window: Window, now: number): Candidate<E>[] {
  const inWindow = events.filter((e) => walkable(e) && fitsWindow(e, window))
  const likes = interestsIn(request)
  const anything = () => inWindow.slice(0, MAX_CANDIDATES).map((event) => ({ event, score: 1, reason: 'On while you’re free.' }))
  if (!likes) return anything()
  const byId = new Map(inWindow.map((e) => [e.id, e]))
  const { matches } = keywordSearch(likes, inWindow, [], now, MAX_CANDIDATES)
  // No keyword hit (keywords miss a lot that Gemini wouldn't): still a plan, of what's on.
  if (matches.length === 0) return anything()
  return matches.map((m, i) => ({ event: byId.get(m.id)!, score: rankScore(i, matches.length), reason: m.reason }))
}
