import type { SupabaseClient } from '@supabase/supabase-js'
import snapshot from '../scripts/data/discover-events.json' with { type: 'json' }
import type { Database } from '../src/lib/database.types.ts'
import { distanceM } from '../src/lib/geo.ts'
import { CAMPUS_CENTER } from '../src/lib/campus.ts'
import { createMatcher, readBuildings } from './_discover.ts'
import type { Stop, Window } from './_planRoute.ts'
import { HttpError } from './_shared.ts'

// Shared by the endpoints that ask Gemini about campus events (search-events, plan-route): the upcoming events, the
// shape the app gets them in, and the per-player allowance of AI requests. Leading underscore: not an endpoint.

const MAX_EVENTS = 300 // keeps the prompt small; the snapshot has a few hundred upcoming events

export type Building = { num: string; name: string; lat: number; lng: number }
export type CampusEvent = {
  id: string
  title: string
  organization: string | null
  theme: string | null
  categories: string[]
  /** Discover's perks ("Free Food", "Free Stuff"); missing in the bundled snapshot. */
  benefits?: string[]
  starts_at: string
  ends_at: string
  location: string | null
  building: (Building & { matched_by?: string }) | null
}
/** An event as the app gets it. Mirrored by EventResult in src/lib/api.ts. */
export type EventResult = Omit<CampusEvent, 'categories' | 'benefits' | 'building'> & { building: Building | null; reason: string }

const events = (snapshot as { events: CampusEvent[] }).events

/** Snapshot events that haven't ended, soonest first. */
export function upcoming(now: number) {
  return events
    .filter((e) => Date.parse(e.ends_at) > now)
    .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))
    .slice(0, MAX_EVENTS)
}

let warnedNoSync = false

/** Synced events that haven't ended and weren't cancelled, soonest first; the snapshot before the first sync. */
export async function upcomingEvents(asPlayer: SupabaseClient<Database>, now: number): Promise<CampusEvent[]> {
  const { data, error } = await asPlayer
    .from('discover_events')
    .select('id, title, organization, theme, categories, benefits, starts_at, ends_at, location, building')
    .eq('cancelled', false)
    .gt('ends_at', new Date(now).toISOString())
    .order('starts_at')
    .limit(MAX_EVENTS)
  if (!error && data.length) return data as CampusEvent[]
  // Missing table (migration not run) or never synced: use the snapshot rather than nothing.
  if (error && !warnedNoSync) console.error(`discover_events unavailable (${error.code ?? error.message}): run supabase/migrations/20261028000000_discover_sync.sql`)
  if (error) warnedNoSync = true
  return upcoming(now)
}

/** An event as the app gets it, with `reason` saying why it was picked. */
export function toResult(event: CampusEvent, reason: string): EventResult {
  const { id, title, organization, theme, starts_at, ends_at, location, building } = event
  return {
    id,
    title,
    organization,
    theme,
    starts_at,
    ends_at,
    location,
    building: building && { num: building.num, name: building.name, lat: building.lat, lng: building.lng },
    reason: reason.slice(0, 200),
  }
}

// Stand-in for use_search_quota() until its migration (20261025040000_event_search.sql) is run: the same allowance,
// counted per server instance instead of in the database. Holds only counters, like the table.
const QUOTA = { searches: 10, windowMs: 10 * 60_000 }
const localQuota = new Map<string, { windowStart: number; used: number }>()
let warnedNoQuota = false

function takeLocalQuota(playerId: string) {
  const now = Date.now()
  const q = localQuota.get(playerId)
  const next = !q || now - q.windowStart > QUOTA.windowMs ? { windowStart: now, used: 1 } : { ...q, used: q.used + 1 }
  localQuota.set(playerId, next)
  return next.used <= QUOTA.searches
}

/**
 * Takes one AI request from the player's allowance (use_search_quota: 10 per 10 minutes, shared by search and plans),
 * or throws 429 when it's used up.
 */
export async function takeAiQuota(asPlayer: SupabaseClient<Database>, playerId: string, tooMany: string) {
  const { data, error } = await asPlayer.rpc('use_search_quota')
  let allowed = data
  if (error) {
    // PGRST202: the function isn't in the database yet (migration not run). Don't break search over it.
    if (error.code !== 'PGRST202') throw new HttpError(400, error.message)
    if (!warnedNoQuota) console.error('use_search_quota() is missing: run supabase/migrations/20261025040000_event_search.sql')
    warnedNoQuota = true
    allowed = takeLocalQuota(playerId)
  }
  if (!allowed) throw new HttpError(429, tooMany)
}

let buildings: Map<string, Building> | null = null
/** A campus building by its PSU number (from the bundled buildings.geojson), or null. */
export function buildingByNum(num: unknown): Building | null {
  if (typeof num !== 'string' || !/^\w{1,16}$/.test(num)) return null
  return allBuildings().get(num) ?? null
}
function allBuildings() {
  buildings ??= new Map(readBuildings().map(({ properties: b }) => [b.num, { num: b.num, name: b.name, lat: b.lat, lng: b.lng }]))
  return buildings
}

/** One stop of a plan. Mirrored by PlanStop in src/lib/api.ts. */
export type PlanStop = { event: EventResult; arrive_at: string; leave_at: string; walk_min: number; walk_m: number }
/**
 * Where a plan's walk starts: a building they named (`said`: "done at Willard at 2"), the building they're at, or,
 * off campus, the rough spot they're at (`num` null, to about 100 m). Mirrored by PlanStart in src/lib/api.ts.
 */
export type PlanStart = { num: string | null; name: string; lat: number; lng: number; said: boolean }

let matchPlace: ReturnType<typeof createMatcher> | null = null
/** The campus building a place someone typed names ("Willard", "the HUB", "IST building"), or null. */
export function buildingNamed(place: string): Building | null {
  const text = place.replace(/\s+/g, ' ').trim().slice(0, 80)
  if (text.length < 2) return null
  matchPlace ??= createMatcher(readBuildings())
  const found = matchPlace({ location: text, lat: null, lng: null })
  if (found) {
    const { num, name, lat, lng } = found.building.properties
    return { num, name, lat, lng }
  }
  return buildingBySurname(text)
}

/** Not somewhere anyone starts a walk from, though PASDA lists it ("Bus Shelter Walker Bldg", "… Garden Shed"). */
const MINOR = /^(bus shelter|kiosk)\b|\b(shed|storage|pumping|garage|house|annex|tunnel)\b/i
const KIND = /\s+(building|bldg|hall|laboratory|laboratories|lab|library|center|complex)$/i
/**
 * Students say "Thomas" or "Walker" where PASDA says "Joab L Thomas Building" and "Walker Building (Eric A)", which
 * the strict matcher won't guess. Here the words have to end the formal name, before any "Building" or "Hall" and
 * with parentheses dropped (so "Heights" isn't College Heights Elementary), minor structures don't count, and among
 * several, the one that's a Building or Hall wins if it's the only one.
 */
function buildingBySurname(place: string): Building | null {
  const words = place.toLowerCase().replace(/^the\s+/, '').replace(KIND, '').replace(/[^a-z0-9& ]+/g, ' ').trim()
  if (words.length < 3 || /^(building|bldg|hall|lab|laboratory|library|center|complex|campus|class|room|home|dorm)$/.test(words)) return null
  const ending = new RegExp(`(^|\\s)${words.replace(/&/g, '\\&')}$`)
  const hits = [...allBuildings().values()].filter((b) => {
    const bare = b.name.replace(/\s*\(.*?\)\s*/g, ' ').trim()
    return !MINOR.test(bare) && ending.test(bare.replace(KIND, '').toLowerCase().replace(/[^a-z0-9& ]+/g, ' ').trim())
  })
  if (hits.length === 1) return hits[0]
  const main = hits.filter((b) => KIND.test(b.name.replace(/\s*\(.*?\)\s*/g, ' ').trim()))
  return main.length === 1 ? main[0] : null
}

/** The campus building nearest a spot (any distance), for saying how far off campus someone is. */
export function nearestBuildingTo(spot: { lat: number; lng: number }): Building | null {
  let best: Building | null = null
  let bestM = Infinity
  for (const b of allBuildings().values()) {
    const m = distanceM(spot.lat, spot.lng, b.lat, b.lng)
    if (m < bestM) [best, bestM] = [b, m]
  }
  return best
}

/** Off campus but nearby (the Heights, downtown): the farthest a live spot may be and still start a walk. */
const MAX_START_FROM_CAMPUS_M = 6000
/**
 * Where the phone is, when it isn't at a campus building: rounded here to about 100 m, used only for walking times,
 * and never stored, logged, or put in a prompt. Null unless it's a real spot near campus.
 */
export function roughSpot(here: unknown): { lat: number; lng: number } | null {
  const h = here as { lat?: unknown; lng?: unknown } | null
  if (typeof h?.lat !== 'number' || typeof h.lng !== 'number' || !Number.isFinite(h.lat) || !Number.isFinite(h.lng)) return null
  const spot = { lat: Math.round(h.lat * 1000) / 1000, lng: Math.round(h.lng * 1000) / 1000 }
  return distanceM(spot.lat, spot.lng, CAMPUS_CENTER[0], CAMPUS_CENTER[1]) <= MAX_START_FROM_CAMPUS_M ? spot : null
}
/** Mirrored by PlanAnswer in src/lib/api.ts. */
export type PlanAnswer = {
  window: { start: string; end: string; label: string }
  stops: PlanStop[]
  from: PlanStart | null
  mode: 'ai' | 'keyword'
}

/** A planned route (_planRoute.ts's stops) as the app gets it. */
export function toPlanAnswer(window: Window, stops: Stop<CampusEvent>[], from: PlanStart | null, mode: PlanAnswer['mode']): PlanAnswer {
  return {
    window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString(), label: window.label },
    stops: stops.map((s) => ({
      event: toResult(s.event, s.reason),
      arrive_at: new Date(s.arrive).toISOString(),
      leave_at: new Date(s.leave).toISOString(),
      walk_min: s.walkMin,
      walk_m: s.walkM,
    })),
    from,
    mode,
  }
}
