// Meetup screening without AI (shared by api/screen-meetup.ts and tests/unit): rules that hold whatever Gemini says
// (no contact details, links, selling, drugs, threats, slurs), and the fallback when Gemini can't answer.
// Leading underscore: not an endpoint.

export type Verdict = { ok: true } | { ok: false; reason: string }

/** Each rule: what it catches, and what the player is told. Kind, specific, and short. */
const RULES: [RegExp, string][] = [
  [/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/, 'Leave out phone numbers. People find you at the pin.'],
  [/[\w.+-]+@[\w-]+\.[a-z]{2,}/i, 'Leave out email addresses. People find you at the pin.'],
  [/https?:\/\/|\bwww\.|\b[\w-]+\.(com|net|org|io|gg|ly|me|co)\b/i, 'Leave out links. Say what’s happening instead.'],
  [/\b(venmo|cash ?app|paypal|zelle|for sale|selling|buy now|dm (me )?for (prices?|info))\b|\$\s?\d/i, 'Meetups aren’t for selling things.'],
  [/\b(weed|edibles?|molly|mdma|xanax|xannies|adderall|addy|coke|cocaine|shrooms|lsd|acid tabs|fake ids?|vapes? for sale)\b/i, 'That’s not something to meet up for on campus.'],
  [/\b(i'?ll|i will|gonna|going to|let'?s) (kill|shoot|stab|hurt|jump|beat up)\b|\bbomb\b|\bshooting\b/i, 'Meetups can’t include threats or violence.'],
  [/\b(fag+(ot)?s?|retard(ed|s)?|tranny|n[i1]gg(a|er)s?|k[i1]kes?|ch[i1]nks?|sp[i1]cs?)\b/i, 'Meetups can’t include slurs.'],
]

/** The rules alone: refuses what they catch, allows the rest. */
export function screenByRules(text: string): Verdict {
  const normalized = text.replace(/[’‘]/g, "'")
  for (const [pattern, reason] of RULES) if (pattern.test(normalized)) return { ok: false, reason }
  return { ok: true }
}
