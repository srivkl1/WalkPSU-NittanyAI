// Ask WalkPSU's pieces that don't need Gemini (shared by api/assistant.ts and tests/unit): cleaning the conversation
// the phone sends, and working out what a message asks for from its words alone, for when Gemini can't answer.
// Leading underscore: not an endpoint.

/** How much of the conversation the phone may send back as context: the last few turns, each short. */
export const MAX_TURNS = 8
export const MAX_TURN_TEXT = 500
const MAX_TURN_EVENTS = 8

/** One earlier turn. `events` are the ids of the events WalkPSU showed in it, so "the first one" can be resolved. */
export type Turn = { role: 'user' | 'assistant'; text: string; events: string[] }

/** The conversation as the phone sent it, cut down to what's allowed. Anything malformed is dropped. */
export function cleanHistory(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((t): t is { role: Turn['role']; text: string; events?: unknown } => (t?.role === 'user' || t?.role === 'assistant') && typeof t.text === 'string')
    .slice(-MAX_TURNS)
    .map((t) => ({
      role: t.role,
      text: t.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TURN_TEXT),
      events: (Array.isArray(t.events) ? t.events : []).filter((id): id is string => typeof id === 'string' && id.length <= 80).slice(0, MAX_TURN_EVENTS),
    }))
}

/** Event ids shown in the conversation, most recent turn first (each once). */
export function shownEvents(history: Turn[]) {
  return [...new Set([...history].reverse().flatMap((t) => (t.role === 'assistant' ? t.events : [])))]
}

export type Intent = { action: 'search' } | { action: 'plan' } | { action: 'rsvp'; going: boolean; eventId: string | null }

const NOT_GOING = /\b(not going|no longer going|can'?t (go|make it)|cancel (my )?rsvp|un-?rsvp|count me out|remove my rsvp)\b/
const GOING = /\b(i'?m going|i am going|rsvp|count me in|sign me up|i'?ll (go|be there)|add me|going to (that|this|it|the))\b/
const PLAN = /\b(plan|route|itinerary|schedule|i'?m free|i am free|free (from|between|until|till|after|for|today|tomorrow|tonight|this|now)|free \d|next \d+ hours?|(done|finished|out) (with|of) (my )?(class|classes|lab|work)|get out of (class|lab|work))\b/
const ORDINALS: [RegExp, number][] = [
  [/\b(first|1st|top)\b/, 0],
  [/\b(second|2nd)\b/, 1],
  [/\b(third|3rd)\b/, 2],
]
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'night', 'club', 'event', 'going', 'that', 'this', 'one', 'penn', 'state', 'meeting'])
const words = (text: string) => text.toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? []

/**
 * What a message asks for, from its words alone (Gemini is unavailable): an RSVP ("I'm going", "count me out"), a
 * plan ("I'm free 2–6"), or else a search. An RSVP's event is the shown event the message names by title words or
 * by position ("the second one"), or the only one shown; null when it can't tell.
 */
export function keywordIntent(message: string, shown: { id: string; title: string }[]): Intent {
  const text = message.toLowerCase().replace(/[’‘]/g, "'")
  const notGoing = NOT_GOING.test(text)
  if (notGoing || GOING.test(text)) return { action: 'rsvp', going: !notGoing, eventId: eventNamed(text, shown) }
  if (PLAN.test(text)) return { action: 'plan' }
  return { action: 'search' }
}

function eventNamed(text: string, shown: { id: string; title: string }[]) {
  const said = new Set(words(text))
  let best: { id: string; hits: number } | null = null
  for (const e of shown) {
    const hits = new Set(words(e.title).filter((w) => said.has(w))).size
    if (hits > 0 && (!best || hits > best.hits)) best = { id: e.id, hits }
  }
  if (best) return best.id
  for (const [pattern, i] of ORDINALS) if (pattern.test(text) && shown[i]) return shown[i].id
  if (/\b(that|this|it|there)\b/.test(text) && shown[0]) return shown[0].id
  return shown.length === 1 ? shown[0].id : null
}

/** Words that lead into where someone will start walking from ("done at Willard", "leaving the HUB", "from IST"). */
const PLACE_LEAD = /\b(?:from|at|in|leaving|out of|starting (?:at|from)|near|by)\s+(?:the\s+)?([a-z][a-z'&.-]*(?:\s+[a-z][a-z'&.-]*){0,4})/g
const PLACE_STOP = /^(?:at|around|by|until|till|til|and|but|so|then|i|i'm|im|to|for|after|before|today|tonight|tomorrow|this|plan|free|class|classes|am|pm|noon|my|the)$/

/**
 * Places a message might name as where the walk starts, in the order they appear ("I'm at the Heights but done at
 * Willard at 2" gives "heights", then "willard"). Each is a short phrase cut at the next linking word; whether it's
 * really a campus building is for the building matcher to say.
 */
export function startPlaces(message: string): string[] {
  const text = message.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9'&.\s-]+/g, ' ')
  const places: string[] = []
  for (const m of text.matchAll(PLACE_LEAD)) {
    const kept: string[] = []
    for (const word of m[1].split(/\s+/)) {
      if (PLACE_STOP.test(word)) break
      kept.push(word)
    }
    // Longest first, so "life sciences" beats "life"; the matcher wants a name, not a sentence.
    for (let n = kept.length; n > 0; n--) places.push(kept.slice(0, n).join(' '))
  }
  return [...new Set(places)]
}
