// End-to-end checks in headless Microsoft Edge at phone size, against the mock Supabase (tests/mock/supabase.mjs).
// Starts the mock, builds the app for production against it, and serves that build, so nothing else needs to run:
//
//   npm run test:e2e                      # uses installed Edge (Windows/macOS)
//   E2E_BROWSER_CHANNEL=chrome npm run test:e2e
//
// Why headless Edge: MapLibre renders only on requestAnimationFrame, which embedded/hidden browser panes often stop
// firing. Software WebGL (SwiftShader) is enough to render and query the map.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { MOCK_PORT, OLD_MAIN_LAWN, SERVICE_ROLE_KEY, startMockSupabase } from '../mock/supabase.mjs'

const WEB_DIR = fileURLToPath(new URL('../../', import.meta.url))
const PORT = Number(process.env.E2E_PORT ?? 5199)
const BASE = `http://localhost:${PORT}`
const MOCK = `http://localhost:${MOCK_PORT}`
const SHOTS = fileURLToPath(new URL('./screenshots/', import.meta.url))
const M_PER_DEG_LAT = 111_195
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' :: ' + JSON.stringify(detail)}`)
  if (!ok) failures++
}

const OUT_DIR = 'node_modules/.cache/e2e-dist'
const VITE = ['node_modules/vite/bin/vite.js']
// Env vars override web/.env, so a developer's real Supabase/Auth0 settings never reach the test build.
const TEST_ENV = { ...process.env, VITE_SUPABASE_URL: MOCK, VITE_SUPABASE_ANON_KEY: 'mock', VITE_AUTH0_DOMAIN: '', VITE_AUTH0_CLIENT_ID: '', VITE_E2E: '1' }

/** Tests run against a production build (what Vercel serves), so prod-only breakage like the MapLibre worker shows up. */
async function buildAndServe() {
  const build = spawn(process.execPath, [...VITE, 'build', '--outDir', OUT_DIR, '--emptyOutDir'], { cwd: WEB_DIR, env: TEST_ENV, stdio: 'ignore' })
  const code = await new Promise((resolve) => build.on('exit', resolve))
  if (code !== 0) throw new Error(`vite build failed (${code})`)

  const server = spawn(process.execPath, [...VITE, 'preview', '--outDir', OUT_DIR, '--port', String(PORT), '--strictPort'], { cwd: WEB_DIR, env: TEST_ENV, stdio: 'ignore' })
  let exited = null
  server.on('exit', (c) => (exited = c))
  const deadline = Date.now() + 30_000
  for (;;) {
    if (exited !== null) throw new Error(`vite preview exited with ${exited}`)
    if (Date.now() > deadline) {
      server.kill()
      throw new Error('vite preview did not start in 30 s')
    }
    try {
      if ((await fetch(BASE)).ok) return server
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 300))
  }
}

/**
 * A phone at `position`, joined as Rayhan. vite preview doesn't run web/api, so /api/weather answers `weather`
 * (default: none, so the map shows no weather); `path` adds to the address (e.g. "?weather=snow").
 */
async function newPhone(browser, position, { weather = null, path = '' } = {}) {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    geolocation: { latitude: position.lat, longitude: position.lng },
    permissions: ['geolocation'],
  })
  const page = await context.newPage()
  page.errors = []
  page.on('pageerror', (e) => page.errors.push(e.message))
  // Console only says "Failed to load resource"; record the URL from the response instead.
  page.on('console', (m) => m.type() === 'error' && !/WebSocket|realtime|Failed to load resource/i.test(m.text()) && page.errors.push(m.text()))
  page.on('response', (r) => r.status() >= 400 && page.errors.push(`${r.status()} ${r.request().method()} ${r.url()}`))
  await page.route('**/api/weather', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ weather }) }))
  await page.goto(BASE + path)
  await page.fill('form input.input', 'Rayhan')
  await page.click('text=Start playing')
  return page
}

const mapReady = (page) =>
  page.waitForFunction(() => window.__walkpsuMap?.isStyleLoaded() && window.__walkpsuMap.queryRenderedFeatures({ layers: ['buildings-base'] }).length > 0, null, { timeout: 30_000 })

async function tapFeature(page, layer, id) {
  const pt = await page.evaluate(([layer, id]) => {
    const map = window.__walkpsuMap
    const f = map.queryRenderedFeatures({ layers: [layer] }).find((x) => x.properties.id === id)
    if (!f) return null
    const box = map.getContainer().getBoundingClientRect()
    const p = map.project(f.geometry.coordinates)
    return { x: box.left + p.x, y: box.top + p.y }
  }, [layer, id])
  if (!pt) throw new Error(`no rendered ${layer} feature ${id}`)
  await page.touchscreen.tap(pt.x, pt.y)
}

async function mapScenario(browser) {
  console.log('\n# Map (player 20 m from the Old Main lawn drop)')
  const page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat + 20 / M_PER_DEG_LAT, lng: OLD_MAIN_LAWN.lng })
  await mapReady(page)
  await page.waitForTimeout(1500)
  await page.screenshot({ path: SHOTS + 'map.png' })

  const s = await page.evaluate(() => {
    const map = window.__walkpsuMap
    const q = (layers) => map.queryRenderedFeatures({ layers })
    return {
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing(),
      basemapBuilding: map.getLayoutProperty('building', 'visibility'),
      lawns: !!map.getLayer('lawns'),
      controls: [...document.querySelectorAll('.maplibregl-ctrl')].map((c) => c.className),
      active: [...new Set(q(['buildings-active']).map((f) => f.properties.num))],
      heights: q(['buildings-base']).map((f) => f.properties.height),
      inRange: q(['claim-circles-in']).length,
      fogBelowGlow: map.getStyle().layers.findIndex((l) => l.id === 'fog') < map.getStyle().layers.findIndex((l) => l.id === 'buildings-active-glow'),
      // Player sprites are DOM markers (they breathe, blink and hop), so count them in the DOM, not the map's layers.
      me: document.querySelectorAll('.sprite.is-me').length,
    }
  })
  check('opens on the player at zoom 17, pitch 45, bearing -17', Math.round(s.zoom) === 17 && s.pitch === 45 && Math.round(s.bearing) === -17, s)
  check('basemap buildings hidden, lawns layer added', s.basemapBuilding === 'none' && s.lawns, s)
  check('only the compact attribution control', s.controls.length === 1 && /attrib/.test(s.controls[0]) && !/compact-show/.test(s.controls[0]), s.controls)
  check('building hosting the HUB check-in is highlighted', JSON.stringify(s.active) === '["0005000"]', s.active)
  check('extrusions are 10-15 m', s.heights.length > 0 && Math.min(...s.heights) >= 10 && Math.max(...s.heights) <= 15, [Math.min(...s.heights), Math.max(...s.heights)])
  check('in-range claim circle and my sprite render', s.inRange > 0 && s.me === 1, s)
  check('fog of war sits below the building glow (and everything drawn above it)', s.fogBelowGlow, s)
  const discovered = (await (await fetch(`${MOCK}/__state`)).json()).discovered.map((d) => d.hex_id)
  check('standing at Old Main discovers its area', discovered.includes('0:0'), discovered)

  await tapFeature(page, 'drop-points', 'center-drop')
  await page.waitForSelector('.map-card button.primary:not([disabled])')
  await page.waitForTimeout(600) // let the sheet finish sliding up
  await page.screenshot({ path: SHOTS + 'card.png' })
  const card = await page.textContent('.map-card')
  check('event drop card shows its organization and time', /Penn State Outing Club/.test(card) && /Happening now · until/.test(card), card)
  check('and no points anywhere', !/pts|points/i.test(card), card)
  await page.click('.map-card button.primary:has-text("Check in")')
  await page.waitForSelector('[data-sonner-toast]:has-text("You’re checked in!")', { timeout: 10_000 })
  let state = await (await fetch(`${MOCK}/__state`)).json()
  check('checking in within range is recorded', state.claims.some((c) => c.drop_id === 'center-drop'), state.claims)
  check('and the drop stays open for everyone else', state.drops.find((d) => d.id === 'center-drop').status === 'active')
  await page.waitForTimeout(800)
  await tapFeature(page, 'drop-points', 'center-drop')
  await page.waitForSelector('.map-card button.primary:not([disabled])')
  await page.waitForTimeout(600)
  await page.click('.map-card button.primary:has-text("Check in")')
  await page.waitForSelector('[data-sonner-toast]:has-text("already checked in")', { timeout: 10_000 })
  state = await (await fetch(`${MOCK}/__state`)).json()
  check('a second check-in is refused', state.claims.filter((c) => c.drop_id === 'center-drop').length === 1, state.claims)
  // That refusal is a 400 on purpose.
  page.errors = page.errors.filter((e) => !/400 POST .*claim_drop/.test(e))
  await page.touchscreen.tap(40, 300)
  await page.waitForTimeout(300)

  const fps = await page.evaluate(async () => {
    const map = window.__walkpsuMap
    let frames = 0
    let running = true
    const tick = () => {
      frames++
      if (running) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    map.easeTo({ bearing: map.getBearing() + 120, zoom: map.getZoom() - 1, duration: 3000 })
    await new Promise((r) => setTimeout(r, 3000))
    running = false
    return frames / 3
  })
  console.log(`INFO ${fps.toFixed(0)} fps during a 3 s camera move (software WebGL; a phone GPU differs)`)

  const bounds = await page.evaluate(() => {
    const map = window.__walkpsuMap
    const [[w, s], [e, n]] = map.getMaxBounds().toArray()
    map.jumpTo({ center: [-77.9609, 40.7045], zoom: 16 })
    const c = map.getCenter()
    map.jumpTo({ zoom: 5 })
    return { inside: c.lng >= w && c.lng <= e && c.lat >= s && c.lat <= n, zoom: map.getZoom() }
  })
  check('cannot pan to Ag Progress Days or zoom out past campus', bounds.inside && bounds.zoom > 11.5, bounds)
  await page.click('.map-recenter')
  await page.waitForTimeout(1300)
  check('recenter returns to the player at zoom 17', Math.round(await page.evaluate(() => window.__walkpsuMap.getZoom())) === 17)

  const tabs = await page.$$eval('.bottom-nav-tab', (els) => els.map((e) => e.textContent.trim()))
  check('no leaderboard tab; admins get Clubs and Admin', JSON.stringify(tabs) === '["Map","Clubs","Admin","Profile"]', tabs)

  await page.click('.bottom-nav a[href="/admin"]')
  await mapReady(page)
  const top = (await page.textContent('.admin-tiles')).replace(/\s+/g, ' ')
  check('the Admin tab opens on what’s waiting and what’s live', /Events to approve/.test(top) && /Organizer requests/.test(top) && /\d+ ?Live check-ins/.test(top), top)
  // The map sits below the approvals; bring it on screen so a tap lands on it.
  await page.locator('.admin-map').scrollIntoViewIfNeeded()
  await page.waitForTimeout(400)
  const oldMain = await page.evaluate(() => {
    const map = window.__walkpsuMap
    map.jumpTo({ center: [-77.862804, 40.796443], zoom: 17 })
    const box = map.getContainer().getBoundingClientRect()
    const p = map.project([-77.862804, 40.796443])
    return { x: box.left + p.x, y: box.top + p.y }
  })
  await page.waitForTimeout(800)
  await page.touchscreen.tap(oldMain.x, oldMain.y)
  // The target dot appears on the map's next repaint, which can lag on software WebGL.
  await page.waitForFunction(() => window.__walkpsuMap.queryRenderedFeatures({ layers: ['admin-target'] }).length > 0, null, { timeout: 5000 }).catch(() => {})
  const admin = await page.evaluate(() => ({
    where: document.querySelector('.admin-target-label')?.textContent,
    title: document.querySelector('form input.input')?.value,
    target: window.__walkpsuMap.queryRenderedFeatures({ layers: ['admin-target'] }).length,
  }))
  check('admin tap-to-place resolves the building', admin.where === 'At Old Main' && admin.title === 'Old Main' && admin.target === 1, admin)
  const form = (await page.textContent('form')).replace(/\s+/g, ' ')
  check('the admin form has no game picker, type, or points', !(await page.$('.game-option, form select')) && !/Points|Mini-game|Photo hunt/.test(form), form)
  await page.click('form button.primary')
  await page.waitForFunction(() => document.querySelector('form input.input')?.value === '')
  const created = (await (await fetch(`${MOCK}/__state`)).json()).drops.find((d) => d.title === 'Old Main')
  check('admins drop check-ins', created?.type === 'checkin', created)
  check('no console errors', page.errors.length === 0, page.errors)
  await page.context().close()
}

async function weatherScenario(browser) {
  console.log('\n# Live weather (the National Weather Service, through a stand-in for /api/weather)')
  const hours = Array.from({ length: 6 }, (_, i) => ({ at: new Date(Date.now() + i * 3600_000).toISOString(), tempF: 38 - i, text: i < 3 ? 'Light Rain' : 'Cloudy', kind: i < 3 ? 'rain' : 'clouds', precipPct: i < 3 ? 80 : 10 }))
  const rain = { now: { tempF: 38, text: 'Light Rain', kind: 'rain', isDay: true }, hours, updatedAt: new Date().toISOString() }
  let page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng }, { weather: rain })
  await mapReady(page)
  await page.waitForSelector('.weather-chip')
  await page.waitForTimeout(600) // a few frames of rain
  const look = () =>
    page.evaluate(() => {
      const canvas = document.querySelector('.weather-canvas')
      // Any drawn pixel at all: the rain is falling.
      const drawn = canvas ? canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((v, i) => i % 4 === 3 && v > 0) : false
      const overlay = document.querySelector('.weather-overlay')
      return { chip: document.querySelector('.weather-chip').textContent, kind: overlay?.dataset.kind, night: overlay?.dataset.night ?? null, tint: overlay && getComputedStyle(overlay).backgroundColor, taps: overlay && getComputedStyle(overlay).pointerEvents, drawn }
    })
  let w = await look()
  check('rain in State College: a 🌧️ 38° chip, a rainy tint, and rain falling over the map', w.chip === '🌧️38°' && w.kind === 'rain' && w.tint !== 'rgba(0, 0, 0, 0)' && w.drawn && !w.night, w)
  check('the weather never takes a tap', w.taps === 'none', w)
  await page.screenshot({ path: SHOTS + 'weather-rain.png' })
  await page.click('.weather-chip')
  const card = (await page.textContent('.weather-card')).replace(/\s+/g, ' ')
  check('the chip opens the next few hours', /Light Rain, 38°F/.test(card) && (card.match(/°/g) ?? []).length >= 6 && /National Weather Service/.test(card), card)
  // Not the drop under my own sprite (a tap there opens my name tag).
  const other = await page.evaluate(() => window.__walkpsuMap.queryRenderedFeatures({ layers: ['drop-points'] }).map((f) => f.properties.id).find((id) => id !== 'center-drop'))
  await tapFeature(page, 'drop-points', other)
  await page.waitForSelector('.drop-sheet h3', { timeout: 5000 })
  check('drops are still tappable through the rain', true)
  check('no console errors', page.errors.length === 0, page.errors)
  await page.context().close()

  // A demo link forces the look whatever the sky (and says so).
  page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng }, { weather: rain, path: '?weather=snow' })
  await mapReady(page)
  await page.waitForSelector('.weather-chip')
  await page.waitForTimeout(600)
  w = await look()
  check('?weather=snow shows snow, labeled Demo', /🌨️28°Demo/.test(w.chip) && w.kind === 'snow' && w.drawn, w)
  await page.screenshot({ path: SHOTS + 'weather-snow.png' })
  await page.context().close()

  page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng }, { path: '?weather=night' })
  await mapReady(page)
  await page.waitForSelector('.weather-chip')
  w = await look()
  check('?weather=night dims the map with a moon, and draws nothing falling', /🌙/.test(w.chip) && w.night === 'true' && !w.drawn, w)
  await page.screenshot({ path: SHOTS + 'weather-night.png' })
  await page.context().close()

  page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng })
  await mapReady(page)
  await page.waitForTimeout(500)
  check('no weather to be had: no chip and no overlay', !(await page.$('.weather-chip')) && !(await page.$('.weather-overlay')))
  await page.context().close()
}

async function assistantScenario(browser) {
  console.log('\n# Ask WalkPSU (the mock stands in for /api/assistant and Gemini)')
  const page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng })
  // vite preview doesn't run web/api, so route the app's request to the mock's fixed answers. The first answer is
  // held back a moment so the orb can be seen thinking.
  const sent = []
  let hold = 2500
  await page.route('**/api/assistant', async (route) => {
    sent.push(JSON.parse(route.request().postData()))
    if (hold) await new Promise((resolve) => setTimeout(resolve, hold))
    hold = 0
    const res = await fetch(`${MOCK}/__assistant`, { method: 'POST', headers: route.request().headers(), body: route.request().postData() })
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  await mapReady(page)
  await page.waitForTimeout(800)
  const sheetText = async () => (await page.textContent('.assistant-sheet')).replace(/\s+/g, ' ')
  const lastAnswer = async () => (await page.locator('.assistant-sheet .bubble-ai').last().textContent()).replace(/\s+/g, ' ')
  const ask = async (text) => {
    const answers = await page.locator('.assistant-sheet .bubble-ai').count()
    await page.fill('.assistant-sheet input', text)
    await page.press('.assistant-sheet input', 'Enter')
    await page.waitForFunction((n) => document.querySelectorAll('.assistant-sheet .bubble-ai:not(.assistant-thinking)').length > n, answers)
  }
  const mapState = () =>
    page.evaluate(() => ({
      pill: document.querySelector('.map-top [role="status"]').textContent,
      pins: window.__walkpsuMap.getSource('drops').serialize().data.features.map((f) => f.properties.id),
      clear: !!document.querySelector('.map-top [role="status"] .pill-clear'),
    }))
  const live = (await (await fetch(`${MOCK}/__state`)).json()).drops.filter((d) => d.status === 'active').length

  const button = await page.evaluate(() => {
    const b = document.querySelector('.map-top .assistant-button')
    return b && { text: b.textContent, orb: b.querySelector('.orb')?.dataset.state, search: !!document.querySelector('.search-pill') }
  })
  check('the top of the map has the Ask WalkPSU button with a resting orb, not a search bar', /Ask WalkPSU/.test(button?.text) && button.orb === 'idle' && !button.search, button)
  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet .example-chip')
  const chips = (await page.locator('.assistant-sheet .example-chip').allTextContents()).map((c) => c.trim())
  check('the assistant opens with example questions', chips[0] === 'Free food tonight?' && chips.length === 4, chips)

  await page.click('.assistant-sheet .example-chip:has-text("Free food tonight?")')
  await page.waitForSelector('.assistant-sheet .assistant-head .orb[data-state="thinking"]', { timeout: 1000 })
  // The map's button hears about it a render later.
  await page.waitForSelector('.assistant-button .orb[data-state="thinking"]', { timeout: 1500 }).catch(() => {})
  const thinking = await page.evaluate(() => ({
    head: document.querySelector('.assistant-head [role="status"]').textContent,
    top: document.querySelector('.assistant-button .orb').dataset.state,
    ring: getComputedStyle(document.querySelector('.assistant-head .orb-ring')).opacity,
  }))
  check('while it works, both orbs think (the ring shows) and it says so', thinking.head === 'Thinking…' && thinking.top === 'thinking' && thinking.ring === '1', thinking)
  await page.waitForSelector('.assistant-sheet .bubble-ai .search-result')
  let text = await sheetText()
  check('the question shows as my message, then the answer', /Free food tonight\?.*Here’s what I found for you\./.test(text), text)
  check('results show title, organization, place, and the reason', /Late Night Pancakes.*Library Programming.*Pattee Library.*free pancakes at Pattee/.test(text), text)
  check('an online event is listed with its location and no building', /Virtual Study Hall.*Online/.test(text), text)
  check('matching live drops come first, under "Live on the map"', /Live on the map\s*Lawn Picnic.*Check-in.*Campus events/.test(text), text)
  check('a campus event already listed as a live drop isn’t repeated', (text.match(/Lawn Picnic/g) ?? []).length === 1, text)
  check('the orb rests again', (await page.getAttribute('.assistant-head .orb', 'data-state')) === 'idle')
  const first = sent[0]
  check(
    'the request carries the words, the live drops’ titles, and a building number, never coordinates',
    first.message === 'Free food tonight?' && first.history.length === 0 && first.drops.some((d) => d.title === 'Lawn Picnic') && /^\w+$/.test(first.from) && !/"(lat|lng|latitude|longitude)"/.test(JSON.stringify(first)),
    first,
  )
  let map = await mapState()
  check('the map narrows to the matching drops', /Showing 1 of \d+ · “Free food tonight\?”/.test(map.pill) && JSON.stringify(map.pins) === '["event-drop"]', map)
  await page.screenshot({ path: SHOTS + 'assistant-results.png' })

  await page.click('.assistant-sheet .search-result:has-text("Late Night Pancakes")')
  await page.waitForSelector('.event-sheet h3', { timeout: 5000 })
  await page.waitForTimeout(1200) // the map's glide
  const view = await page.evaluate(() => {
    const map = window.__walkpsuMap
    const p = map.project([-77.866229, 40.797799])
    return {
      card: document.querySelector('.event-sheet').textContent.replace(/\s+/g, ' '),
      glowing: [...new Set(map.queryRenderedFeatures({ layers: ['buildings-active'] }).map((f) => f.properties.num))],
      onScreen: p.x > 0 && p.x < 375 && p.y > 0 && p.y < 500,
    }
  })
  check('tapping a result opens its card', /Late Night Pancakes.*Library Programming.*Pattee Library.*free pancakes/.test(view.card), view.card)
  const maps = await page.evaluate(() => {
    const a = document.querySelector('.event-sheet a.maps-link')
    return a && { href: a.href, target: a.target, rel: a.rel, text: a.textContent }
  })
  check(
    'the card’s place links to Google Maps at the building, in a new tab',
    maps?.href === 'https://www.google.com/maps/search/?api=1&query=40.797799%2C-77.866229' && maps.target === '_blank' && /noopener/.test(maps.rel) && /Pattee Library.*Google Maps/.test(maps.text),
    maps,
  )
  check('the map flies to the building and lights it up', view.onScreen && view.glowing.includes('0003000'), view)

  // It acts: an RSVP to "the first one", worked out from what it showed.
  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet .bubble-me')
  check('reopening keeps the conversation', /Free food tonight\?.*Late Night Pancakes/.test(await sheetText()))
  await ask('I’m going to the first one')
  text = await lastAnswer()
  const rsvps = (await (await fetch(`${MOCK}/__state`)).json()).eventRsvps
  check('“I’m going” RSVPs me to the event it showed first', /You’re going to “Late Night Pancakes”.*Going · 1 going.*Undo/.test(text) && rsvps.some((r) => r.event_id === 'e2e-pattee'), { text, rsvps })
  const turns = sent.at(-1).history
  check(
    'the conversation goes back as context: my words and the ids of the events shown, in order',
    turns.length === 2 && turns[0].role === 'user' && turns[1].role === 'assistant' && JSON.stringify(turns[1].events) === '["e2e-pattee","e2e-linked","e2e-online"]',
    turns,
  )
  await page.screenshot({ path: SHOTS + 'assistant-rsvp.png' })

  // "Show me": it closes and flies there. (Close the card opened earlier first, so this one is new.)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.assistant-sheet', { state: 'detached' })
  await page.touchscreen.tap(320, 260) // a tap on the map closes the card
  await page.waitForSelector('.event-sheet', { state: 'detached', timeout: 5000 })
  await page.click('.assistant-button')
  await page.fill('.assistant-sheet input', 'Show me where the pancakes are')
  await page.press('.assistant-sheet input', 'Enter')
  await page.waitForFunction(() => /Late Night Pancakes/.test(document.querySelector('.event-sheet[data-state="open"] h3')?.textContent ?? ''), null, { timeout: 5000 })
  check('“show me” closes the assistant and opens the event’s card on the map', !(await page.$('.assistant-sheet[data-state="open"]')))


  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet input')
  await ask('zzz')
  check('nothing found says to try something broader', /couldn’t find anything.*broader/.test(await lastAnswer()))
  await page.fill('.assistant-sheet input', 'busy please')
  await page.press('.assistant-sheet input', 'Enter')
  await page.waitForSelector('.assistant-sheet [role="alert"]')
  text = await lastAnswer()
  check('a busy server shows a friendly error and a retry', /busy/.test(text) && /Try again/.test(text), text)
  await ask('offline free food')
  check('a keyword answer is labeled', /The AI is unavailable right now, so I went by your words/.test(await lastAnswer()))
  await page.screenshot({ path: SHOTS + 'assistant-chat.png' })

  // A search with no matching drops ("zzz") leaves every drop on the map instead of emptying it.
  await ask('zzz')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(700)
  map = await mapState()
  check('an answer that matched no live drops leaves every drop on the map', /live drops?$/.test(map.pill) && map.pins.length === live && !map.clear, { map, live })

  // A narrowing answer, then the ✕ in the status pill brings every drop back.
  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet input')
  await ask('free food please')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(700)
  check('the pill shows the narrowed map', /Showing 1 of/.test((await mapState()).pill))
  await page.click('.pill-clear')
  await page.waitForTimeout(300)
  map = await mapState()
  check('clearing it shows every drop again', /live drops?$/.test(map.pill) && map.pins.length === live, { map, live })

  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet .assistant-new')
  await page.click('.assistant-sheet .assistant-new')
  await page.waitForSelector('.assistant-sheet .example-chip')
  check('“New chat” starts over', (await page.locator('.assistant-sheet .bubble').count()) === 0)
  // The 503 from the stand-in is expected; anything else isn't.
  check('no console errors', page.errors.filter((e) => !/503 POST .*api\/assistant/.test(e)).length === 0, page.errors)
  await page.context().close()
}

async function planScenario(browser) {
  console.log('\n# Planning a walk by asking (the mock stands in for /api/assistant and Gemini)')
  const page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng })
  const sent = []
  await page.route('**/api/assistant', async (route) => {
    sent.push(JSON.parse(route.request().postData()))
    const res = await fetch(`${MOCK}/__assistant`, { method: 'POST', headers: route.request().headers(), body: route.request().postData() })
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  await mapReady(page)
  await page.waitForTimeout(800)
  const lastAnswer = async () => (await page.locator('.assistant-sheet .bubble-ai').last().textContent()).replace(/\s+/g, ' ')
  const ask = async (text) => {
    const answers = await page.locator('.assistant-sheet .bubble-ai:not(.assistant-thinking)').count()
    await page.fill('.assistant-sheet input', text)
    await page.press('.assistant-sheet input', 'Enter')
    await page.waitForFunction((n) => document.querySelectorAll('.assistant-sheet .bubble-ai:not(.assistant-thinking)').length > n, answers)
  }
  const mapState = () =>
    page.evaluate(() => ({
      pill: document.querySelector('.map-top [role="status"]').textContent,
      line: window.__walkpsuMap.getSource('plan-route').serialize().data.features.map((f) => f.geometry.coordinates.length),
      markers: [...document.querySelectorAll('.plan-marker')].map((m) => m.textContent),
    }))

  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet .example-chip')
  const sheet = (await page.textContent('.assistant-sheet')).replace(/\s+/g, ' ')
  check('there’s no separate “Plan my day”: planning is something you ask for', !(await page.$('.plan-nudge')) && !/Plan my day/.test(sheet) && /I’m free 2–6, plan it/.test(sheet), sheet)

  await page.click('.assistant-sheet .example-chip:has-text("I’m free 2–6, plan it")')
  await page.waitForSelector('.assistant-sheet .plan-stop')
  let text = await lastAnswer()
  check('the plan shows the window, stops, and walking total', /2:00 – 6:00 PM today/.test(text) && /2 stops · 11 min walking · 820 m/.test(text), text)
  check('stops are numbered, in order, each with its time, building, and reason', /1\s*Late Night Pancakes.*Pattee Library.*pancakes first.*2\s*Lawn Picnic.*Old Main.*then a picnic/.test(text), text)
  check('the walk between stops is shown, from my building', /5 min walk · 390 m from Mock Hall/.test(text) && /6 min walk · 430 m/.test(text), text)
  check('a stop you can check in at says so', /Lawn Picnic.*Check in here/.test(text), text)
  check('the app sends the words and a building number, never coordinates', sent.length === 1 && sent[0].message === 'I’m free 2–6, plan it' && /^\w+$/.test(sent[0].from) && !/\d+\.\d{3,}/.test(JSON.stringify(sent[0])), sent)
  await page.screenshot({ path: SHOTS + 'plan-chat.png' })

  await page.click('.assistant-sheet .button:has-text("Show on map")')
  await page.waitForTimeout(1500) // the sheet closing and the map framing the route
  let map = await mapState()
  check('the route is drawn from me through each stop', JSON.stringify(map.line) === '[3]', map)
  check('numbered markers sit on each stop', JSON.stringify(map.markers) === '["1","2"]', map)
  check('the status pill shows the plan', /Your plan · 2 stops/.test(map.pill), map)
  const framed = await page.evaluate(() =>
    [[-77.866229, 40.797799], [-77.862804, 40.796443]].every((ll) => {
      const p = window.__walkpsuMap.project(ll)
      return p.x > 0 && p.x < 375 && p.y > 100 && p.y < 812
    }),
  )
  check('the map frames every stop', framed)
  await page.screenshot({ path: SHOTS + 'plan-map.png' })

  await page.click('.plan-marker:has-text("1")')
  await page.waitForSelector('.event-sheet h3:has-text("Late Night Pancakes")', { timeout: 5000 })
  check('tapping a stop’s marker opens its event card', true)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(600)

  await page.click('.plan-pill-open')
  await page.waitForSelector('.assistant-sheet .plan-stop')
  check('the pill reopens the chat with the plan', /Late Night Pancakes/.test(await lastAnswer()))
  await page.click('.assistant-sheet .plan-stop:has-text("Lawn Picnic")')
  await page.waitForSelector('.drop-sheet:not(.search-sheet):not(.event-sheet) h3:has-text("Lawn Picnic")', { timeout: 5000 })
  check('a stop that is a live drop opens the drop’s card', /Check in/.test(await page.textContent('.drop-sheet:not(.search-sheet):not(.event-sheet)')))

  await page.click('.plan-pill .pill-clear')
  await page.waitForTimeout(400)
  map = await mapState()
  check('clearing the plan removes the route and markers', JSON.stringify(map.line) === '[]' && map.markers.length === 0 && /live drops?$/.test(map.pill), map)

  await page.click('.assistant-button')
  await page.waitForSelector('.assistant-sheet input')
  await ask('zzz plan 2-6')
  text = await lastAnswer()
  check('nothing fits: says so, and how to widen it, with no route', /Nothing on campus fits that time.*another day/.test(text) && !/Show on map/.test(text), text)
  await ask('offline plan 2-6')
  check('a keyword plan is labeled', /The AI is unavailable right now/.test(await lastAnswer()))

  // A start they name ("done at Willard at 2"): the timeline and the map start there, not where the phone is.
  await ask('done with classes at Willard at 2, plan it')
  text = await lastAnswer()
  check('a named start heads the plan', /Start at Willard \(Joseph M\) · \d/.test(text) && /5 min walk · 390 m/.test(text), text)
  await page.locator('.assistant-sheet .button:has-text("Show on map")').last().click()
  await page.waitForTimeout(1500)
  map = await mapState()
  const start = await page.evaluate(() => window.__walkpsuMap.getSource('plan-route').serialize().data.features[0]?.geometry.coordinates[0])
  check('…the route starts at Willard, with a Start pin and the numbered stops', JSON.stringify(start) === '[-77.864627,40.79568]' && JSON.stringify([...map.markers].sort()) === '["1","2","Start"]', { start, map })
  await page.screenshot({ path: SHOTS + 'plan-start.png' })
  check('no console errors', page.errors.length === 0, page.errors)
  await page.context().close()
}

async function campusEventsScenario(browser) {
  console.log('\n# Campus events on the map (synced Discover events, seeded through the mock’s sync_discover_events)')
  const hours = (h) => new Date(Date.now() + h * 3600_000).toISOString()
  const at = (num, name, lat, lng) => ({ num, name, lat, lng, matched_by: 'location text' })
  const OSMOND = at('0401000', 'Osmond Laboratory (I Thornton)', 40.79846, -77.862438)
  const WILLARD = at('0012000', 'Willard (Joseph M)', 40.79568, -77.864627)
  const SACKETT = at('0301000', 'Sackett Building (Robert Lemuel)', 40.794587, -77.86241)
  const event = (id, title, starts, ends, building, location = building?.name ?? 'Zoom') => ({
    id, title, organization: 'E2E Club', theme: 'Social', categories: [], starts_at: hours(starts), ends_at: hours(ends), location, lat: null, lng: null, building,
  })
  const events = [
    event('e2e-osmond-1', 'Chemistry Club Social', 2, 4, OSMOND),
    event('e2e-osmond-2', 'Physics Study Night', 26, 28, OSMOND),
    event('e2e-willard', 'Debate Society', 5, 7, WILLARD),
    // Already a seeded drop (the mock's "Lawn Picnic"): it shows as that drop, not as an event pin.
    event('e2e-linked', 'Lawn Picnic', 1, 3, WILLARD),
    event('e2e-online', 'Virtual Hangout', 3, 4, null),
    event('e2e-later', 'Next Month Gala', 24 * 10, 24 * 10 + 3, SACKETT),
    // A month-long exhibit: never pinned or listed.
    event('e2e-exhibit', 'Long Exhibit', -24 * 10, 24 * 20, SACKETT),
  ]
  const res = await fetch(`${MOCK}/rest/v1/rpc/sync_discover_events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ p_events: events, p_complete: false }),
  })
  check('the mock accepts a sync', res.ok, res.status)
  // Two of the mock's bots are going to the Chemistry Club Social.
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  for (const bot of ['bot0', 'bot1']) {
    await fetch(`${MOCK}/rest/v1/rpc/set_going`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${b64({ alg: 'HS256' })}.${b64({ sub: bot, role: 'authenticated' })}.mock` },
      body: JSON.stringify({ p_event_id: 'e2e-osmond-1', p_going: true }),
    })
  }

  const page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng })
  await mapReady(page)
  await page.waitForFunction(() => window.__walkpsuMap.getSource('events')?.serialize().data.features.length > 0, null, { timeout: 10_000 })
  const pins = await page.evaluate(() =>
    Object.fromEntries(window.__walkpsuMap.getSource('events').serialize().data.features.map((f) => [f.properties.num, f.properties.color])),
  )
  // Social, in EVENT_THEMES' color (src/lib/campus.ts).
  check('one pin per building, colored by its soonest event’s type', JSON.stringify(pins) === JSON.stringify({ '0401000': '#f59e0b', '0012000': '#f59e0b' }), pins)
  check('no pin for an online event, a seeded drop’s event, one over a week out, or a month-long exhibit', !pins['0301000'], pins)
  const tint = await page.evaluate(() => JSON.stringify(window.__walkpsuMap.getPaintProperty('buildings-base', 'fill-extrusion-color')))
  check('buildings with events are tinted', tint.includes('0401000') && tint.includes('0012000') && !tint.includes('0301000'), tint)

  // From further out, so the tap has to zoom in.
  await page.evaluate(() => window.__walkpsuMap.jumpTo({ center: [-77.8625, 40.7975], zoom: 15.5 }))
  await page.waitForTimeout(800)
  const pt = await page.evaluate(() => {
    const map = window.__walkpsuMap
    const f = map.queryRenderedFeatures({ layers: ['event-points'] }).find((x) => x.properties.num === '0401000')
    if (!f) return null
    const box = map.getContainer().getBoundingClientRect()
    const p = map.project(f.geometry.coordinates)
    return { x: box.left + p.x, y: box.top + p.y }
  })
  check('the Osmond pin is drawn', pt !== null)
  if (pt) await page.mouse.click(pt.x, pt.y)
  await page.waitForSelector('.event-sheet h3', { timeout: 5000 })
  await page.waitForTimeout(1200) // the glide
  const view = await page.evaluate(() => ({
    card: document.querySelector('.event-sheet').textContent.replace(/\s+/g, ' '),
    zoom: window.__walkpsuMap.getZoom(),
    onScreen: (() => {
      const p = window.__walkpsuMap.project([-77.862438, 40.79846])
      return p.x > 0 && p.x < 375 && p.y > 0 && p.y < 500
    })(),
  }))
  check('tapping a pin opens the soonest event there', /Chemistry Club Social.*E2E Club.*Osmond Laboratory/.test(view.card), view.card)
  check('and zooms in to the building', view.zoom >= 16.9 && view.onScreen, view)
  check('the card lists the building’s other events', /Also here.*Physics Study Night/.test(view.card), view.card)

  // RSVPs: a count (never names) and an I'm going toggle.
  const going = () => page.evaluate(() => ({ count: document.querySelector('.going-count')?.textContent, button: document.querySelector('.going-button')?.textContent }))
  await page.waitForFunction(() => /going/.test(document.querySelector('.going-count')?.textContent ?? '') && !document.querySelector('.going-button:disabled'))
  let g = await going()
  check('the card shows how many are going', g.count === '2 going' && g.button === 'I’m going', g)
  check('but never who', !/Bot (Ana|Ben)/.test(view.card), view.card)
  await page.click('.going-button')
  await page.waitForFunction(() => /Going ✓/.test(document.querySelector('.going-button')?.textContent ?? '') && !document.querySelector('.going-button:disabled'))
  g = await going()
  const rsvps = (await (await fetch(`${MOCK}/__state`)).json()).eventRsvps.filter((r) => r.event_id === 'e2e-osmond-1').length
  check('tapping I’m going counts me in', g.count === 'You and 2 others going' && rsvps === 3, { g, rsvps })
  await page.screenshot({ path: SHOTS + 'campus-events.png' })
  await page.click('.going-button')
  await page.waitForFunction(() => document.querySelector('.going-button')?.textContent === 'I’m going' && !document.querySelector('.going-button:disabled'))
  check('tapping again takes it back', (await going()).count === '2 going')
  await page.click('.event-sheet .search-result:has-text("Physics Study Night")')
  await page.waitForFunction(() => /Physics Study Night/.test(document.querySelector('.event-sheet h3')?.textContent ?? ''))
  check('tapping one shows it', /Also here.*Chemistry Club Social/.test((await page.textContent('.event-sheet')).replace(/\s+/g, ' ')))
  await page.waitForFunction(() => document.querySelector('.going-count')?.textContent === 'Be the first to go')
  check('with its own count', true)

  await page.click('.assistant-button')
  await page.waitForSelector('.search-sheet .search-result')
  // A section of the assistant's sheet by its heading: { titles, text }.
  const sheetSection = (heading) =>
    page.evaluate((heading) => {
      const s = [...document.querySelectorAll('.search-sheet section')].find((x) => x.querySelector('h4')?.textContent === heading)
      return s ? { titles: [...s.querySelectorAll('.search-result-title')].map((t) => t.textContent.trim()), text: s.textContent.replace(/\s+/g, ' ') } : null
    }, heading)
  const comingUp = await sheetSection('Coming up on campus')
  check(
    'before a question, the assistant lists upcoming events, soonest first, without long exhibits',
    JSON.stringify(comingUp?.titles) === JSON.stringify(['Lawn Picnic', 'Chemistry Club Social', 'Virtual Hangout', 'Debate Society', 'Physics Study Night', 'Next Month Gala']),
    comingUp,
  )
  check('a listed event that is a drop says you can check in there', /Lawn Picnic.*Check in here/.test(comingUp?.text ?? ''))
  check('with no profile yet, it offers picks instead of a For you list', !!(await page.$('.search-sheet .for-you-nudge')) && (await sheetSection('For you')) === null)
  await page.screenshot({ path: SHOTS + 'coming-up.png' })

  // Profile, through the nudge: a major and interests, saved privately.
  await page.click('.search-sheet .for-you-nudge')
  await page.waitForSelector('.about-card .interest-chip')
  check('the nudge opens Profile', new URL(page.url()).pathname === '/profile')
  await page.fill('.about-card input', 'Chemistry')
  await page.click('.about-card .interest-chip:has-text("Social")')
  await page.click('.about-card .interest-chip:has-text("Sports")')
  const pressed = () => page.$$eval('.about-card .interest-chip[aria-pressed="true"]', (els) => els.map((e) => e.textContent.trim()))
  check('interest chips toggle on', JSON.stringify(await pressed()) === '["🏀 Sports","🎉 Social"]', await pressed())
  await page.click('.about-card .interest-chip:has-text("Sports")')
  check('and off', JSON.stringify(await pressed()) === '["🎉 Social"]', await pressed())
  await page.click('.about-card button.primary')
  await page.waitForFunction(() => document.querySelector('.about-card button.primary')?.textContent === 'Saved')
  const profiles = (await (await fetch(`${MOCK}/__state`)).json()).profiles
  check('the profile is saved', profiles.length === 1 && profiles[0].major === 'Chemistry' && JSON.stringify(profiles[0].interests) === '["social"]', profiles)
  await page.screenshot({ path: SHOTS + 'profile.png', fullPage: true })

  await page.click('.bottom-nav a[href="/"]')
  await mapReady(page)
  await page.click('.assistant-button')
  await page.waitForSelector('.search-sheet .search-result')
  const picks = await sheetSection('For you')
  check('For you puts the best match first: Social plus the Chemistry major', picks?.titles[0] === 'Chemistry Club Social' && /Chemistry Club Social.*For you: Social, Chemistry/.test(picks.text), picks)
  check('at most 5 picks, each a match', picks?.titles.length === 5 && !picks.titles.includes('Long Exhibit'), picks)
  check('the nudge is gone', !(await page.$('.search-sheet .for-you-nudge')))
  await page.screenshot({ path: SHOTS + 'for-you.png' })
  await page.click('.search-sheet section:has(h4:text-is("For you")) .search-result:has-text("Chemistry Club Social")')
  await page.waitForSelector('.event-sheet .for-you-chip')
  check('the event card says why it’s for you', (await page.textContent('.event-sheet .for-you-chip')) === '★ For you · Social, Chemistry', await page.textContent('.event-sheet .for-you-chip'))

  await page.click('.map-info')
  await page.waitForSelector('.map-key-sheet .map-key-row')
  const key = await page.$$eval('.map-key-sheet .map-key-row', (rows) => rows.map((r) => r.textContent.replace(/\s+/g, ' ').trim()))
  check('the ⓘ opens a map key: every event type, the drops, and the building colors', key.length === 9 + 2 + 2 && /^Social/.test(key[0]) && key.some((r) => /^Meetup/.test(r)) && key.some((r) => /^Light blue/.test(r)), key)
  const cardClosed = await page
    .waitForFunction(() => !document.querySelector('.event-sheet[data-state="open"]'), null, { timeout: 3000 })
    .then(() => true, () => false)
  check('and closes the event card it would cover', cardClosed)
  await page.screenshot({ path: SHOTS + 'map-key.png' })
  check('no console errors', page.errors.length === 0, page.errors)
  await page.context().close()
}

async function clubsScenario(browser) {
  console.log('\n# Clubs: event check-in, reminders, asking to run a club, approval, and the dashboard')
  const hours = (h) => new Date(Date.now() + h * 3600_000).toISOString()
  const WILLARD = { num: '0012000', name: 'Willard (Joseph M)', lat: 40.79568, lng: -77.864627, matched_by: 'location text' }
  const club = (id, title, starts, ends) => ({
    id, title, organization: 'Chess Club', theme: 'Social', categories: [], benefits: [], starts_at: hours(starts), ends_at: hours(ends), location: WILLARD.name, lat: null, lng: null, building: WILLARD,
  })
  await fetch(`${MOCK}/rest/v1/rpc/sync_discover_events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
    // Live now (started 15 minutes ago), a week ago, and in two days.
    body: JSON.stringify({ p_events: [club('chess-live', 'Chess Club Live', -0.25, 1.5), club('chess-past', 'Chess Night', -24 * 7, -24 * 7 + 2), club('chess-next', 'Chess Strategy', 48, 50)], p_complete: false }),
  })
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  await fetch(`${MOCK}/rest/v1/rpc/set_going`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${b64({ alg: 'HS256' })}.${b64({ sub: 'bot0', role: 'authenticated' })}.mock` },
    body: JSON.stringify({ p_event_id: 'chess-next', p_going: true }),
  })
  // Two bots came last week. (No RPC checks anyone in to a past event, so straight into the mock's data.)
  for (const bot of ['bot0', 'bot1']) mock.db.eventCheckins.push({ event_id: 'chess-past', player_id: bot, created_at: hours(-24 * 7) })

  // 45 m south of Willard, where the live event is: in range, and my sprite doesn't cover the building's pin.
  const page = await newPhone(browser, { lat: WILLARD.lat - 45 / M_PER_DEG_LAT, lng: WILLARD.lng })
  await mapReady(page)
  const me = mock.db.players.at(-1)
  await page.waitForFunction(() => window.__walkpsuMap.queryRenderedFeatures({ layers: ['event-points'] }).some((f) => f.properties.num === '0012000'), null, { timeout: 10_000 })
  const pt = await page.evaluate(() => {
    const map = window.__walkpsuMap
    const f = map.queryRenderedFeatures({ layers: ['event-points'] }).find((x) => x.properties.num === '0012000')
    const box = map.getContainer().getBoundingClientRect()
    const p = map.project(f.geometry.coordinates)
    return { x: box.left + p.x, y: box.top + p.y }
  })
  await page.mouse.click(pt.x, pt.y)
  await page.waitForFunction(() => document.querySelector('.event-sheet h3')?.textContent === 'Chess Club Live', null, { timeout: 5000 })
  await page.waitForSelector('.event-sheet .check-in-button:not([disabled])', { timeout: 10_000 })
  check('a live event’s card offers check-in when you’re at its building', /You’re here/.test(await page.textContent('.event-sheet')))

  // RSVP, and the reminder shows top left.
  await page.waitForSelector('.going-button:not([disabled])')
  await page.click('.going-button')
  await page.waitForSelector('.reminder', { timeout: 5000 })
  const reminder = (await page.textContent('.reminder')).replace(/\s+/g, ' ')
  check('an event I’m going to that’s on now shows a reminder', /Happening now · You’re going/.test(reminder) && /Chess Club Live/.test(reminder) && /Willard/.test(reminder), reminder)
  const box = await page.$eval('.reminder', (el) => el.getBoundingClientRect().toJSON())
  check('top left of the map', box.left < 80 && box.top < 200, box)
  await page.screenshot({ path: SHOTS + 'reminder.png' })

  await page.click('.event-sheet .check-in-button')
  await page.waitForSelector('.event-sheet .checked-in', { timeout: 10_000 })
  check('checking in by GPS is recorded', mock.db.eventCheckins.some((c) => c.event_id === 'chess-live' && c.player_id === me.id))
  check('and its reminder goes away', await page.waitForSelector('.reminder', { state: 'detached', timeout: 5000 }).then(() => true, () => false))

  // Ask to run the club.
  await page.click('.event-sheet .club-ask')
  await page.fill('.club-ask-form input', 'President')
  await page.click('.club-ask-form button.primary')
  await page.waitForSelector('.event-sheet .club-pending', { timeout: 5000 })
  const request = mock.db.requests.find((r) => r.organization === 'Chess Club' && r.player_id === me.id)
  check('the request waits for an admin, with my role', request?.status === 'pending' && request.note === 'President', request)
  await page.screenshot({ path: SHOTS + 'event-checked-in.png' })

  // Everyone is an admin in the mock: approve it from /admin.
  await page.goto(`${BASE}/admin`)
  await page.waitForSelector('.organizer-request:has-text("Chess Club")', { timeout: 10_000 })
  check('admins see who asked and why', /Rayhan · “President”/.test(await page.textContent('.organizer-request:has-text("Chess Club")')))
  await page.click('.organizer-request:has-text("Chess Club") button.primary')
  await page.waitForSelector('main :text("No one is waiting.")', { timeout: 5000 })
  check('approving makes me an organizer', mock.db.organizers.some((o) => o.organization === 'Chess Club' && o.player_id === me.id))

  // I came last week too: of 3 people who came, 1 came back.
  mock.db.eventCheckins.push({ event_id: 'chess-past', player_id: me.id, created_at: hours(-24 * 7) })
  await page.route('**/api/club-insights', async (route) => {
    const res = await fetch(`${MOCK}/__club-insights`, { method: 'POST', headers: route.request().headers(), body: route.request().postData() })
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  await page.click('.bottom-nav a[href="/clubs"]')
  // The row appears before its role line loads, so wait for both.
  const listed = await page
    .waitForSelector('.club-link:has-text("Chess Club"):has-text("You run this club")', { timeout: 10_000 })
    .then(() => true, () => false)
  check('the Clubs tab lists the club I run', listed)
  await page.click('.club-link:has-text("Chess Club")')
  await page.waitForSelector('.retention-rate')
  await page.waitForSelector('.suggestion')
  const dash = await page.evaluate(() => ({
    rate: document.querySelector('.retention-rate').textContent,
    retention: document.querySelector('.retention-card').textContent.replace(/\s+/g, ' '),
    tiles: Object.fromEntries([...document.querySelectorAll('.stat-tile')].map((t) => [t.children[0].textContent, t.children[1].textContent])),
    suggestions: document.querySelectorAll('.suggestion').length,
    text: document.querySelector('.club-dashboard').textContent.replace(/\s+/g, ' '),
  }))
  check('the second-visit rate leads the dashboard', dash.rate === '33%' && /1 of 3 people who came came back/.test(dash.retention), dash)
  check('interested, RSVP’d, checked in, came back', JSON.stringify(dash.tiles) === JSON.stringify({ Interested: '4', 'RSVP’d': '2', 'Checked in': '4', 'Came back': '1' }), dash.tiles)
  check('next-event ideas, labeled when they come from the numbers alone', dash.suggestions === 2 && /AI is unavailable right now/.test(dash.text) && /Osmond Laboratory/.test(dash.text), dash.text)
  check('upcoming events with their counts', /Chess Club Live.*2 interested · 1 going · 1 checked in/.test(dash.text) && /Chess Strategy.*2 interested · 1 going/.test(dash.text), dash.text)
  check('past events with how many came', /Chess Night.*3 came/.test(dash.text), dash.text)
  check('counts only, never who', !/Rayhan|Bot Ana|Bot Ben/.test(dash.text), dash.text)
  await page.screenshot({ path: SHOTS + 'club-dashboard.png', fullPage: true })

  // The door QR code checks a second phone in from anywhere.
  await page.click('.qr-toggle:has-text("Chess Club Live")')
  await page.waitForSelector('.qr-code svg')
  const code = mock.db.eventSecrets.find((s) => s.event_id === 'chess-live')?.code
  check('an upcoming event shows its door QR code', !!code)
  const guest = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat, lng: OLD_MAIN_LAWN.lng })
  // Let the map finish loading first, so leaving the page doesn't abort its tile requests.
  await mapReady(guest)
  await guest.waitForTimeout(1500)
  await guest.goto(`${BASE}/checkin/chess-live?key=${code}`)
  await guest.waitForSelector('h1:has-text("checked in")', { timeout: 10_000 })
  check('scanning the door QR checks in from anywhere', (await guest.textContent('h1')) === 'You’re checked in!' && mock.db.eventCheckins.filter((c) => c.event_id === 'chess-live').length === 2)
  await guest.reload()
  await guest.waitForSelector('h1:has-text("checked in")', { timeout: 10_000 })
  check('scanning again says you’re already in', (await guest.textContent('h1')) === 'Already checked in')
  await guest.goto(`${BASE}/checkin/chess-live?key=wrong`)
  await guest.waitForSelector('h1:has-text("Couldn’t check in")', { timeout: 10_000 })
  check('a wrong code is refused', /doesn't match/.test(await guest.textContent('main')))
  check('no console errors', page.errors.length === 0 && guest.errors.filter((e) => !/400 POST .*check_in_event/.test(e)).length === 0, [...page.errors, ...guest.errors])
  await guest.context().close()

  // Add an event from a flyer: the mock stands in for the flyer reader, and nobody sees the event until an admin
  // approves it. Any small photo will do (the stand-in reads every photo the same way).
  const flyerRequests = []
  await page.route('**/api/read-flyer', async (route) => {
    flyerRequests.push(JSON.parse(route.request().postData()))
    const res = await fetch(`${MOCK}/__read-flyer`, { method: 'POST', headers: route.request().headers(), body: route.request().postData() })
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  const photo = await page.screenshot({ type: 'jpeg', clip: { x: 0, y: 0, width: 120, height: 160 } })
  await page.click('.flyer-add')
  await page.waitForSelector('.flyer-sheet .flyer-snap')
  await page.setInputFiles('.flyer-sheet input[type="file"]', { name: 'flyer.jpg', mimeType: 'image/jpeg', buffer: photo })
  await page.waitForSelector('.flyer-sheet .flyer-form', { timeout: 10_000 })
  const form = await page.evaluate(() => {
    const sheet = document.querySelector('.flyer-sheet')
    const inputs = [...sheet.querySelectorAll('input.input')].map((i) => i.value)
    return {
      inputs,
      building: sheet.querySelector('.flyer-building')?.textContent ?? null,
      food: sheet.querySelector('.flyer-perk input')?.checked,
      type: sheet.querySelector('select').value,
      text: sheet.textContent.replace(/\s+/g, ' '),
      photo: !!sheet.querySelector('img.flyer-photo'),
    }
  })
  const tomorrow = new Date(Date.now() + 24 * 3600_000)
  const ymd = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`
  check(
    'a flyer fills in the event: title, date, times, place, map building, type, and free food',
    JSON.stringify(form.inputs) === JSON.stringify(['Blitz Chess Night', ymd, '19:00', '21:00', 'HUB 233']) && /Hetzel Union Building/.test(form.building) && form.food === true && form.type === 'Social',
    form,
  )
  check('…next to the photo, saying Gemini read it and what to double-check', form.photo && /Read by Gemini\. Check every field/.test(form.text) && /No end time on the flyer/.test(form.text), form.text)
  const sentFlyer = flyerRequests[0]
  check('the photo is shrunk on the phone and sent with the club, nothing else', sentFlyer?.organization === 'Chess Club' && sentFlyer.type === 'image/jpeg' && sentFlyer.image.length > 200 && Object.keys(sentFlyer).sort().join() === 'image,organization,type', sentFlyer && { ...sentFlyer, image: sentFlyer.image.length })
  await page.screenshot({ path: SHOTS + 'flyer-form.png' })

  await page.fill('.flyer-sheet input.input >> nth=0', 'Blitz Chess Night (all levels)')
  await page.click('.flyer-sheet button:has-text("Send for approval")')
  await page.waitForSelector('.flyer-sheet .flyer-sent')
  const submission = mock.db.clubEventSubmissions.at(-1)
  check(
    'the organizer’s edits are sent for approval (in State College time)',
    submission?.status === 'pending' && submission.title === 'Blitz Chess Night (all levels)' && submission.building?.num === '0005000' && JSON.stringify(submission.benefits) === '["Free Food"]' && new Date(submission.starts_at).getHours() === 19 && Date.parse(submission.ends_at) - Date.parse(submission.starts_at) === 2 * 3600_000,
    submission,
  )
  check('…and nobody sees it yet', !mock.db.discoverEvents.some((e) => e.title.startsWith('Blitz Chess Night')))
  await page.keyboard.press('Escape')
  await page.waitForSelector('.club-submission:has-text("Blitz Chess Night")', { timeout: 5000 })
  check('the dashboard lists it as waiting', /Waiting/.test(await page.textContent('.club-submission:has-text("Blitz Chess Night")')))
  await page.screenshot({ path: SHOTS + 'flyer-waiting.png', fullPage: true })

  await page.goto(`${BASE}/admin`)
  await page.waitForSelector('.club-event-review:has-text("Blitz Chess Night")', { timeout: 10_000 })
  const review = (await page.textContent('.club-event-review:has-text("Blitz Chess Night")')).replace(/\s+/g, ' ')
  check('admins see the event to approve: club, type, perks, when, where, and who sent it', /Chess Club · Social · Free Food/.test(review) && /Hetzel Union Building \(Ralph Dorn\) \(HUB 233\)/.test(review) && /Sent by Rayhan/.test(review), review)
  await page.locator('.club-event-review:has-text("Blitz Chess Night")').screenshot({ path: SHOTS + 'flyer-review.png' })
  await page.click('.club-event-review:has-text("Blitz Chess Night") button.primary')
  await page.waitForSelector('main :text("No club events waiting.")', { timeout: 5000 })
  const published = mock.db.discoverEvents.find((e) => e.id === `club-${submission.id}`)
  check('approving puts it among campus events, marked as a club event', published?.source === 'club' && published.title === 'Blitz Chess Night (all levels)', published)
  await page.click('.bottom-nav a[href="/"]')
  await mapReady(page)
  const pinned = await page
    .waitForFunction(() => window.__walkpsuMap.getSource('events')?.serialize().data.features.some((f) => f.properties.num === '0005000'), null, { timeout: 10_000 })
    .then(() => true, () => false)
  check('…and on the map, with a pin at its building', pinned)
  check('no console errors after adding an event', page.errors.length === 0, page.errors)
  await page.context().close()
}

async function meetupScenario(browser) {
  console.log('\n# Meetups and clearing drops (runs last: it clears the HUB check-in)')
  const page = await newPhone(browser, { lat: OLD_MAIN_LAWN.lat - 40 / M_PER_DEG_LAT, lng: OLD_MAIN_LAWN.lng })
  // vite preview doesn't run web/api: the mock stands in for the safety check.
  const screened = []
  await page.route('**/api/screen-meetup', async (route) => {
    screened.push(JSON.parse(route.request().postData()))
    const res = await fetch(`${MOCK}/__screen-meetup`, { method: 'POST', headers: route.request().headers(), body: route.request().postData() })
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  await mapReady(page)
  await page.waitForTimeout(1000)
  await page.click('.meetup-fab')
  await page.waitForSelector('.meetup-sheet input')
  check('Pin button waits for text', await page.isDisabled('.meetup-sheet button.primary'))

  // The safety check: a refused post says why, pins nothing, and editing the text clears it.
  const meetupsBefore = (await (await fetch(`${MOCK}/__state`)).json()).drops.filter((d) => d.type === 'meetup').length
  await page.fill('.meetup-sheet input', 'Selling textbooks, venmo me')
  await page.click('.meetup-sheet button.primary')
  await page.waitForSelector('.meetup-sheet .meetup-refused')
  const refusal = await page.textContent('.meetup-sheet .meetup-refused')
  const meetupsAfter = (await (await fetch(`${MOCK}/__state`)).json()).drops.filter((d) => d.type === 'meetup').length
  check('a post the safety check refuses says why and pins nothing', /aren’t for selling/.test(refusal) && meetupsAfter === meetupsBefore && (await page.isDisabled('.meetup-sheet button.primary')), { refusal, meetupsBefore, meetupsAfter })
  check('only the text is sent to be checked, never where', JSON.stringify(screened) === '[{"text":"Selling textbooks, venmo me"}]', screened)
  await page.screenshot({ path: SHOTS + 'meetup-refused.png' })
  await page.fill('.meetup-sheet input', 'Volleyball on the lawn, come play!')
  check('editing the text clears the refusal', !(await page.$('.meetup-sheet .meetup-refused')))
  await page.click('.meetup-sheet .segment:has-text("30 min")')
  await page.screenshot({ path: SHOTS + 'meetup-compose.png' })
  await page.click('.meetup-sheet button.primary')
  await page.waitForSelector('.drop-sheet:not(.meetup-sheet) .clear-drop', { timeout: 10_000 })
  const card = (await page.textContent('.drop-sheet:not(.meetup-sheet)')).replace(/\s+/g, ' ')
  check('the new meetup opens with who started it, its time, and no points', /Volleyball on the lawn/.test(card) && /Started by Rayhan/.test(card) && /Happening now/.test(card) && !/pts/.test(card), card)
  await page.screenshot({ path: SHOTS + 'meetup-card.png' })
  let state = await (await fetch(`${MOCK}/__state`)).json()
  const meetup = state.drops.find((d) => d.type === 'meetup' && d.status === 'active')
  check('stored as a 30-minute meetup', meetup && Math.round((Date.parse(meetup.expires_at) - Date.parse(meetup.created_at)) / 60_000) === 30, meetup)
  await page.waitForFunction((id) => window.__walkpsuMap.queryRenderedFeatures({ layers: ['drop-points'] }).some((f) => f.properties.id === id), meetup.id, { timeout: 10_000 })
  check('it gets a pin but no claim circle', await page.evaluate(() => window.__walkpsuMap.getSource('claim-circles').serialize().data.features.length) === state.drops.filter((d) => d.status === 'active' && d.type !== 'meetup').length)

  await page.click('.clear-drop')
  check('ending asks for a second tap', /Tap again/.test(await page.textContent('.clear-drop')))
  await page.click('.clear-drop')
  await page.waitForFunction((id) => !window.__walkpsuMap.queryRenderedFeatures({ layers: ['drop-points'] }).some((f) => f.properties.id === id), meetup.id, { timeout: 10_000 })
  state = await (await fetch(`${MOCK}/__state`)).json()
  check('my meetup ends and leaves the map', state.drops.find((d) => d.id === meetup.id).status === 'expired')

  // Everyone is an admin in the mock: clear the HUB check-in. Center it first, so the tap isn't
  // caught by the toast at the top of the screen.
  const hub = state.drops.find((d) => d.id === 'hub-drop')
  await page.evaluate(([lng, lat]) => window.__walkpsuMap.jumpTo({ center: [lng, lat] }), [hub.lng, hub.lat])
  await page.waitForTimeout(800)
  await tapFeature(page, 'drop-points', 'hub-drop')
  await page.waitForSelector('.drop-sheet .clear-drop')
  check('admins get "Clear from map" on any drop', /Clear from map/.test(await page.textContent('.drop-sheet .clear-drop')))
  await page.click('.drop-sheet .clear-drop')
  await page.click('.drop-sheet .clear-drop')
  await page.waitForFunction(() => !window.__walkpsuMap.queryRenderedFeatures({ layers: ['drop-points'] }).some((f) => f.properties.id === 'hub-drop'), null, { timeout: 10_000 })
  state = await (await fetch(`${MOCK}/__state`)).json()
  check('a cleared drop is expired, not deleted', state.drops.find((d) => d.id === 'hub-drop').status === 'expired')
  check('no console errors', page.errors.length === 0, page.errors)
  await page.context().close()
}

const mock = await startMockSupabase()
const server = await buildAndServe()
const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL ?? 'msedge',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
})
try {
  await mapScenario(browser)
  await weatherScenario(browser)
  await assistantScenario(browser)
  await planScenario(browser)
  await campusEventsScenario(browser)
  await clubsScenario(browser)
  await meetupScenario(browser)
} catch (e) {
  failures++
  console.log(`FAIL scenario crashed :: ${e.message}`)
} finally {
  await browser.close()
  server.kill()
  mock.close()
}
console.log(failures ? `\n${failures} check(s) failed (screenshots in tests/e2e/screenshots/)` : '\nAll e2e checks passed (screenshots in tests/e2e/screenshots/)')
process.exit(failures ? 1 : 0)
