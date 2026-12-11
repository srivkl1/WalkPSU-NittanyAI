// Meetup safety screening (20261209000000_meetup_screening.sql): create_meetup needs an approval for that exact text
// from the server (approve_meetup_text, service role only), uses it up, and players can't make or read approvals.
import { LAT, LNG, actor, check, createDb, finish, migrate, serviceRole, superuser } from './harness.mjs'

const db = await createDb()
await migrate(db)
const as = actor(db)
const su = superuser(db)
const service = serviceRole(db)

for (const n of ['p1', 'p2']) await as(n, {}, `insert into players (display_name) values ($1)`, [n])
const idOf = async (sub) => (await su(`select id from players where auth_id = $1`, [sub]))[0].id
const p1 = await idOf('p1')
const p2 = await idOf('p2')
const post = (sub, text) => as(sub, {}, `select * from create_meetup($1, $2, $3, 60)`, [text, LAT, LNG])
const approvals = async () => (await su(`select count(*)::int as n from meetup_approvals`))[0].n

let r = await post('p1', 'Volleyball on the lawn')
check('an unscreened meetup is refused', /hasn't been checked/.test(r.error ?? ''), r)

r = await service(`select approve_meetup_text($1, $2)`, [p1, '  Volleyball on the lawn '])
check('the server (service role) can approve a text', !r.error, r)
r = await post('p2', 'Volleyball on the lawn')
check('another player can’t use my approval', /hasn't been checked/.test(r.error ?? ''), r)
r = await post('p1', 'Volleyball on the lawn, bring cash')
check('a different text needs its own approval', /hasn't been checked/.test(r.error ?? ''), r)
r = await post('p1', 'Volleyball on the lawn')
check('the screened text posts (trimmed the same way)', r.rows?.[0]?.title === 'Volleyball on the lawn', r)
check('the approval is used up', (await approvals()) === 0)
r = await post('p1', 'Volleyball on the lawn')
check('so posting it again needs screening again', /hasn't been checked/.test(r.error ?? ''), r)

await service(`select approve_meetup_text($1, $2)`, [p1, 'Frisbee'])
r = await as('p1', {}, `select * from create_meetup('Frisbee', 40.4406, -79.9959, 60)`)
check('a refusal after screening (off campus) keeps the approval for the next try', /on campus/.test(r.error ?? '') && (await approvals()) === 1, r)
await su(`update meetup_approvals set created_at = now() - interval '11 minutes'`)
r = await post('p1', 'Frisbee')
check('approvals expire after 10 minutes', /hasn't been checked/.test(r.error ?? ''), r)
await service(`select approve_meetup_text($1, $2)`, [p2, 'Chess'])
check('approving clears out stale approvals', (await approvals()) === 1)

r = await as('p1', {}, `select approve_meetup_text($1, 'Anything I like')`, [p1])
check('players can’t approve their own text', /permission denied/.test(r.error ?? ''), r)
r = await as('p1', {}, `insert into meetup_approvals (player_id, text) values ($1, 'Sneaky')`, [p1])
check('players can’t write approvals directly', /permission denied/.test(r.error ?? ''), r)
r = await as('p1', {}, `select * from meetup_approvals`)
check('players can’t read approvals', /permission denied/.test(r.error ?? ''), r)
r = await as(null, {}, `select approve_meetup_text($1, 'x')`, [p1])
check('nor can anon', !!r.error, r)

await su(`delete from players where id = $1`, [p2])
check('approvals go with their player', (await approvals()) === 0)

finish()
