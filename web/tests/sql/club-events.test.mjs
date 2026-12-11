// Club events from flyers (20261209010000_club_events.sql): organizers submit their own club's events, only admins
// approve them, nothing reaches players until then, an approved one is a normal event (RSVPs, check-ins, club_stats),
// and the Discover sync never cancels it.
import { LAT, LNG, actor, check, createDb, finish, migrate, serviceRole, superuser } from './harness.mjs'

const db = await createDb()
await migrate(db)
const as = actor(db)
const su = superuser(db)
const server = serviceRole(db)
const admin = (q, p) => as('admin', { app_role: 'admin' }, q, p)

for (const n of ['org', 'p1']) await as(n, {}, `insert into players (display_name) values ($1)`, [n])
await admin(`insert into players (display_name) values ('Admin')`)
const idOf = async (sub) => (await su(`select id from players where auth_id = $1`, [sub]))[0].id
await su(`insert into discover_events (id, title, organization, starts_at, ends_at) values ('d1', 'Chess Night', 'Chess Club', now() + interval '1 day', now() + interval '1 day 2 hours')`)
await su(`insert into club_organizers (organization, player_id) values ('Chess Club', $1)`, [await idOf('org')])

const OLD_MAIN = { num: '0001000', name: 'Old Main', lat: LAT, lng: LNG }
const submit = (sub, overrides = {}) => {
  const e = { org: 'Chess Club', title: 'Blitz Tournament', start: '2 days', end: '2 days 3 hours', location: 'Room 101', building: OLD_MAIN, theme: 'Social', benefits: ['Free Food'], ...overrides }
  return as(
    sub,
    {},
    `select * from submit_club_event($1, $2, now() + $3::interval, now() + $4::interval, $5, $6::jsonb, $7, $8::text[])`,
    [e.org, e.title, e.start, e.end, e.location, e.building && JSON.stringify(e.building), e.theme, e.benefits],
  )
}

// --- Submitting
let r = await submit('p1')
check('only the club’s organizers can submit', /Only this club's organizers/.test(r.error ?? ''), r)
r = await submit('org', { org: 'Go Club' })
check('…and only for their own club', /Only this club's organizers/.test(r.error ?? ''), r)
for (const [label, overrides, error] of [
  ['a title is needed', { title: ' x ' }, /title of 3 to 120/],
  ['it ends after it starts', { end: '1 day' }, /end after it starts/],
  ['not already over', { start: '-3 hours', end: '-1 hour' }, /already over/],
  ['up to 4 months ahead', { start: '200 days', end: '200 days 1 hour' }, /4 months/],
  ['up to 12 hours long', { end: '3 days' }, /12 hours/],
  ['a real-looking building on campus', { building: { ...OLD_MAIN, lat: 40.44, lng: -79.99 } }, /Unknown building/],
  ['a building number of the right shape', { building: { ...OLD_MAIN, num: 'x; drop table' } }, /Unknown building/],
  ['a known event type', { theme: 'Party' }, /Unknown event type/],
  ['known perks only', { benefits: ['Free Beer'] }, /Unknown perk/],
]) {
  r = await submit('org', overrides)
  check(`refused: ${label}`, error.test(r.error ?? ''), r)
}
r = await submit('org')
const sub = r.rows?.[0]
check('an organizer’s event waits for review', sub?.status === 'pending' && sub.title === 'Blitz Tournament' && sub.event_id === null && sub.building?.matched_by === 'organizer', r)
r = await submit('org', { title: 'Online Puzzle Night', building: null, location: '  Zoom ', theme: null, benefits: [] })
const online = r.rows?.[0]
check('one without a building is fine too (trimmed place)', online?.status === 'pending' && online.location === 'Zoom' && online.building === null, r)

// --- Who sees what while it waits
check('players don’t see it among events', (await as('p1', {}, `select * from discover_events where title = 'Blitz Tournament'`)).rows.length === 0)
check('players can’t read submissions', (await as('p1', {}, `select * from club_event_submissions`)).rows.length === 0)
check('the club’s organizer reads its submissions', (await as('org', {}, `select * from club_event_submissions`)).rows.length === 2)
check('admins read them all', (await admin(`select * from club_event_submissions`)).rows.length === 2)
check('nobody writes submissions directly', /permission denied/.test((await as('org', {}, `update club_event_submissions set status = 'approved'`)).error ?? ''))

// --- Review
r = await as('org', {}, `select * from decide_club_event($1, true)`, [sub.id])
check('organizers can’t approve their own events', /Only admins/.test(r.error ?? ''), r)
r = await admin(`select * from decide_club_event($1, true)`, [sub.id])
const approved = r.rows?.[0]
check('an admin approves it', approved?.status === 'approved' && approved.event_id === `club-${sub.id}` && !!approved.decided_at, r)
const row = (await as('p1', {}, `select * from discover_events where id = $1`, [approved.event_id])).rows[0]
check('…and it’s an event players see, marked as a club event', row?.title === 'Blitz Tournament' && row.organization === 'Chess Club' && row.source === 'club' && row.building?.name === 'Old Main' && JSON.stringify(row.benefits) === '["Free Food"]', row)
r = await admin(`select * from decide_club_event($1, false)`, [sub.id])
check('a reviewed event can’t be reviewed again', /already reviewed/.test(r.error ?? ''), r)
r = await admin(`select * from decide_club_event($1, false)`, [online.id])
check('a declined one stays off the map', r.rows?.[0]?.status === 'declined' && (await su(`select count(*)::int as n from discover_events where title = 'Online Puzzle Night'`))[0].n === 0, r)

// --- An approved club event works like any other
r = await as('p1', {}, `select set_going($1, true) as n`, [approved.event_id])
check('players can RSVP to it', r.rows?.[0]?.n === 1, r)
const stats = (await as('org', {}, `select club_stats('Chess Club') as s`)).rows[0].s
check('it counts on the club’s dashboard', JSON.stringify(stats).includes('Blitz Tournament'), stats)
r = await as('org', {}, `select event_checkin_code($1) as code`, [approved.event_id])
check('and its organizer gets a door QR code', typeof r.rows?.[0]?.code === 'string' && r.rows[0].code.length > 10, r)

// --- The Discover sync leaves club events alone
r = await server(`select sync_discover_events($1::jsonb, true) as s`, [JSON.stringify([{ id: 'd2', title: 'Other', organization: 'Go Club', starts_at: new Date(Date.now() + 86400000).toISOString(), ends_at: new Date(Date.now() + 90000000).toISOString() }])])
const after = (await su(`select id, cancelled from discover_events order by id`)).reduce((m, e) => ({ ...m, [e.id]: e.cancelled }), {})
check('a complete Discover fetch cancels a missing Discover event but never a club event', after.d1 === true && after[approved.event_id] === false, after)
r = await server(`select sync_discover_events($1::jsonb, false) as s`, [JSON.stringify([{ id: approved.event_id, title: 'Hijacked', organization: 'Go Club', starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 3600000).toISOString() }])])
check('and can’t overwrite one', (await su(`select title from discover_events where id = $1`, [approved.event_id]))[0].title === 'Blitz Tournament')

// --- Limits and cleanup
for (let i = 0; i < 10; i++) await submit('org', { title: `Event ${i}` })
r = await submit('org', { title: 'One too many' })
check('at most 10 waiting per organizer', /10 events waiting/.test(r.error ?? ''), r)
await su(`delete from players where auth_id = 'org'`)
check('submissions go with their organizer', (await su(`select count(*)::int as n from club_event_submissions`))[0].n === 0)
check('an approved event stays on the map without them', (await su(`select count(*)::int as n from discover_events where id = $1`, [approved.event_id]))[0].n === 1)

finish()
