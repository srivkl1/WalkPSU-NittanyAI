import { useEffect, useRef, useState } from 'react'
import { getWeather, type Weather, type WeatherKind } from '../lib/api'

// The map's live weather: State College's real conditions (National Weather Service, through /api/weather) drawn
// over the map. Rain falls, snow drifts, storms flash, clouds and fog gray it, and night dims it. A chip at the bottom
// left says what it is ("🌧 38°") and opens the next few hours. Polled every 10 minutes.
//
// For demos on a dry day: ?weather=rain (or snow, storm, clouds, fog, clear, night) forces a look, and the chip says
// "Demo". The overlay is a canvas under the map's controls that never takes a tap. It's drawn at 1x pixels to stay
// cheap, pauses in a hidden tab, and under reduced motion only the tint shows.

const POLL_MS = 10 * 60_000
const KINDS: WeatherKind[] = ['clear', 'partly', 'clouds', 'fog', 'rain', 'snow', 'storm']

const ICONS: Record<WeatherKind, [day: string, night: string]> = {
  clear: ['☀️', '🌙'],
  partly: ['⛅', '☁️'],
  clouds: ['☁️', '☁️'],
  fog: ['🌫️', '🌫️'],
  rain: ['🌧️', '🌧️'],
  snow: ['🌨️', '🌨️'],
  storm: ['⛈️', '⛈️'],
}
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric' })

/** ?weather=rain and friends: a forced look for demos, or null. */
function demoWeather(): Weather | null {
  const asked = new URLSearchParams(window.location.search).get('weather')
  if (!asked) return null
  const night = asked === 'night'
  const kind = night ? 'clear' : KINDS.find((k) => k === asked)
  if (!kind) return null
  const text = { clear: night ? 'Clear night' : 'Sunny', partly: 'Partly cloudy', clouds: 'Overcast', fog: 'Fog', rain: 'Light rain', snow: 'Snow', storm: 'Thunderstorms' }[kind]
  const tempF = kind === 'snow' ? 28 : 41
  const hours = Array.from({ length: 6 }, (_, i) => ({ at: new Date(Date.now() + (i + 1) * 3600_000).toISOString(), tempF, text, kind, precipPct: ['rain', 'snow', 'storm'].includes(kind) ? 80 : 0 }))
  return { now: { tempF, text, kind, isDay: !night }, hours, updatedAt: new Date().toISOString() }
}

function WeatherLayer() {
  const [demo] = useState(demoWeather)
  const [live, setLive] = useState<Weather | null>(null)
  const [open, setOpen] = useState(false)
  const weather = demo ?? live

  useEffect(() => {
    if (demo) return
    let cancelled = false
    const load = () => getWeather().then((w) => !cancelled && setLive(w))
    load()
    const timer = setInterval(load, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [demo])

  if (!weather) return null
  const { kind, isDay, tempF, text } = weather.now
  return (
    <>
      <div className="weather-overlay" data-kind={kind} data-night={!isDay || undefined} aria-hidden>
        {(kind === 'rain' || kind === 'snow' || kind === 'storm') && <Precipitation kind={kind} />}
      </div>
      <div className="weather-chip-wrap">
        {open && (
          <div className="weather-card glass" role="dialog" aria-label="Weather">
            <strong>
              {text}
              {tempF !== null && `, ${tempF}°F`}
            </strong>
            <ol className="weather-hours">
              {weather.hours.slice(1, 6).map((h) => (
                <li key={h.at}>
                  <span className="muted">{clock.format(Date.parse(h.at))}</span>
                  <span aria-hidden>{ICONS[h.kind][0]}</span>
                  <span>{h.tempF}°</span>
                </li>
              ))}
            </ol>
            <span className="muted footnote">{demo ? 'Demo weather (from the link).' : 'National Weather Service, University Park.'} Ask WalkPSU plans around it.</span>
          </div>
        )}
        <button type="button" className="map-pill glass weather-chip" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Weather: ${text}${tempF !== null ? `, ${tempF} degrees` : ''}`}>
          <span aria-hidden>{ICONS[kind][isDay ? 0 : 1]}</span>
          {tempF !== null && <span>{tempF}°</span>}
          {demo && <span className="weather-demo">Demo</span>}
        </button>
      </div>
    </>
  )
}

/** Falling rain or drifting snow on a canvas; a storm adds the odd flash. Nothing under reduced motion. */
function Precipitation({ kind }: { kind: 'rain' | 'snow' | 'storm' }) {
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const el = canvas.current
    const ctx = el?.getContext('2d')
    if (!el || !ctx || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const snow = kind === 'snow'
    let width = 0
    let height = 0
    const resize = () => {
      // 1x pixels: soft streaks don't need retina, and it keeps the map's frame rate.
      width = el.width = el.clientWidth
      height = el.height = el.clientHeight
    }
    resize()
    window.addEventListener('resize', resize)

    const count = snow ? 70 : kind === 'storm' ? 140 : 100
    const drops = Array.from({ length: count }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      speed: snow ? 0.6 + Math.random() * 0.9 : 9 + Math.random() * 7,
      size: snow ? 1.5 + Math.random() * 2.5 : 10 + Math.random() * 12,
      sway: Math.random() * Math.PI * 2,
    }))
    let flash = 0
    let frame = 0
    let last = performance.now()

    const draw = (t: number) => {
      // Steady speed whatever the frame rate (a busy phone, or software rendering in tests).
      const step = Math.min(3, (t - last) / 16.7)
      last = t
      ctx.clearRect(0, 0, width, height)
      if (snow) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.9)'
        for (const d of drops) {
          d.y += d.speed * step
          d.sway += 0.02 * step
          d.x += Math.sin(d.sway) * 0.5 * step
          if (d.y > height) [d.y, d.x] = [-5, Math.random() * width]
          ctx.beginPath()
          ctx.arc(d.x, d.y, d.size, 0, Math.PI * 2)
          ctx.fill()
        }
      } else {
        ctx.strokeStyle = 'rgba(70, 110, 160, 0.45)'
        ctx.lineWidth = 1.2
        ctx.beginPath()
        for (const d of drops) {
          d.y += d.speed * step
          d.x += d.speed * 0.25 * step
          if (d.y > height) [d.y, d.x] = [-d.size, Math.random() * width - 40]
          ctx.moveTo(d.x, d.y)
          ctx.lineTo(d.x - d.size * 0.25, d.y - d.size)
        }
        ctx.stroke()
        if (kind === 'storm') {
          if (flash <= 0 && Math.random() < 0.002 * step) flash = 1
          if (flash > 0) {
            ctx.fillStyle = `rgba(255, 255, 255, ${flash * 0.35})`
            ctx.fillRect(0, 0, width, height)
            flash -= 0.06 * step
          }
        }
      }
      frame = requestAnimationFrame(draw)
    }
    const visibility = () => {
      cancelAnimationFrame(frame)
      if (!document.hidden) {
        last = performance.now()
        frame = requestAnimationFrame(draw)
      }
    }
    frame = requestAnimationFrame(draw)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [kind])

  return <canvas ref={canvas} className="weather-canvas" />
}

export default WeatherLayer
