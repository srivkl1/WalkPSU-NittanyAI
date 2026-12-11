// Google Maps links on event cards (mapsLink in src/lib/campus.ts): a building's own point, other places searched in
// State College, and no link for events that aren't somewhere you can go.
import { mapsLink } from '../../src/lib/campus.ts'

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)}`)
  if (!ok) failures++
}
const query = (link) => link && new URL(link).searchParams.get('query')
const pattee = { lat: 40.797799, lng: -77.866229 }

let link = mapsLink({ location: 'Pattee 103', building: pattee })
check('an event at a building links to the building’s point', link?.startsWith('https://www.google.com/maps/search/?api=1&query=') && query(link) === '40.797799,-77.866229', link)
check('an event with only a building and no location text still links', query(mapsLink({ location: null, building: pattee })) === '40.797799,-77.866229')
link = mapsLink({ location: 'The Press: Cider & Craft Beverage Taphouse', building: null })
check('a place off campus is searched in State College', query(link) === 'The Press: Cider & Craft Beverage Taphouse, State College, PA', query(link))
check('…unless it already says where', query(mapsLink({ location: '123 S Allen St, State College, PA 16801', building: null })) === '123 S Allen St, State College, PA 16801')
check('special characters are encoded', !mapsLink({ location: 'Room #3 & Lounge', building: null }).includes('#'))
for (const location of ['Online', 'Virtual (Zoom)', 'TBA', 'Various Locations', 'Register in advance for location information: https://forms.office.com/r/x', '', null]) {
  check(`no link for “${location}”`, mapsLink({ location, building: null }) === null)
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll maps-link checks passed')
process.exit(failures ? 1 : 0)
