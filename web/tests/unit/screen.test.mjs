// Meetup screening's word rules (api/_screen.ts): what they always refuse (whatever Gemini says), with the reason
// the player sees, and that ordinary student plans pass.
import { screenByRules } from '../../api/_screen.ts'

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)}`)
  if (!ok) failures++
}

const refused = [
  ['Text me 814-555-0123 for the game', /phone numbers/],
  ['call (814) 555 0123', /phone numbers/],
  ['email jo.smith@psu.edu to join', /email/],
  ['Sign up at https://example.com', /links/],
  ['join our discord at gg.gg/abc', /links/],
  ['Selling textbooks, venmo me', /selling/],
  ['Concert tickets $40 each', /selling/],
  ['DM for prices', /selling/],
  ['weed circle behind Pattee', /not something to meet up for/],
  ['Need adderall before finals', /not something to meet up for/],
  ['fake ID pickup', /not something to meet up for/],
  ['gonna beat up the guy from 3rd floor', /threats or violence/],
  ['Bomb at the HUB lol', /threats or violence/],
]
for (const [text, reason] of refused) {
  const v = screenByRules(text)
  check(`refuses “${text}”`, v.ok === false && reason.test(v.reason), v)
}

const allowed = [
  'Volleyball on the HUB lawn, come play!',
  'Studying for CHEM 110 at Pattee, join us',
  'Killer frisbee pickup game',
  'Pizza and Smash Bros in the IST lounge',
  'Fight club (the movie) watch party',
  'Selfie walk around Old Main for the photography club',
  'Running 5k loop, meet at the Lion Shrine at 6',
  'I’ll be at the BJC for THON practice',
  'Room 101 Willard, CMPSC 465 study group',
]
for (const text of allowed) check(`allows “${text}”`, screenByRules(text).ok === true, screenByRules(text))

console.log(failures ? `\n${failures} check(s) failed` : '\nAll screening-rule checks passed')
process.exit(failures ? 1 : 0)
