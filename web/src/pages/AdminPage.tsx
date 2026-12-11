import { useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import type { FeatureCollection, Point } from 'geojson'
import { Layer, Source } from 'react-map-gl/maplibre'
import { toast } from 'sonner'
import BuildingPicker from '../components/BuildingPicker'
import CampusMap from '../components/CampusMap'
import { PinIcon } from '../components/icons'
import DropQrList from '../components/DropQrList'
import ClubEventReviews from '../components/ClubEventReviews'
import OrganizerRequests from '../components/OrganizerRequests'
import { createDrop, uploadHintPhoto } from '../lib/api'
import { findBuildingAt, type Building } from '../lib/buildings'
import { DROP_TYPES } from '../lib/campus'
import { useBuildings, useDrops } from '../lib/hooks'
import { usePresence } from '../session/presence'
import { useReadySession } from '../session/session'

type Target = { lat: number; lng: number; building: Building | null }

/** How long a new check-in stays open; 0 is until an admin clears it. */
const DURATIONS = [
  { minutes: 30, label: '30 min' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 0, label: 'Until cleared' },
]

const toPoints = (items: { lat: number; lng: number; color: string }[]): FeatureCollection<Point> => ({
  type: 'FeatureCollection',
  features: items.map(({ lat, lng, color }) => ({ type: 'Feature', properties: { color }, geometry: { type: 'Point', coordinates: [lng, lat] } })),
})

function currentPosition() {
  return new Promise<GeolocationPosition>((resolve, reject) => {
    if (!navigator.geolocation) reject(new Error('This device has no GPS'))
    else navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10_000 })
  })
}

/**
 * The admin tab: what's waiting for a decision first (club events from organizers, requests to run a club), then
 * dropping a check-in on the map, then the live check-ins with their QR codes.
 */
function AdminPage() {
  const { player, isAdmin } = useReadySession()
  const { data: drops, refresh: refreshDrops } = useDrops()
  const buildings = useBuildings()
  const { position } = usePresence()
  const [target, setTarget] = useState<Target | null>(null)
  const [title, setTitle] = useState('')
  const [minutes, setMinutes] = useState(30)
  const [photo, setPhoto] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [pendingEvents, setPendingEvents] = useState<number | null>(null)
  const [pendingRequests, setPendingRequests] = useState<number | null>(null)
  const reviewsRef = useRef<HTMLElement>(null)
  const requestsRef = useRef<HTMLElement>(null)
  const liveRef = useRef<HTMLElement>(null)

  const namesByNum = useMemo(() => new Map(buildings.map((b) => [b.properties.num, b.properties.name])), [buildings])
  const highlighted = useMemo(() => new Set(drops.flatMap((d) => (d.building_num ? [d.building_num] : []))), [drops])
  const dropPoints = useMemo(() => toPoints(drops.map((d) => ({ lat: d.lat, lng: d.lng, color: DROP_TYPES[d.type].color }))), [drops])
  const targetPoint = useMemo(() => toPoints(target ? [{ lat: target.lat, lng: target.lng, color: '#facc15' }] : []), [target])
  const suggestTitle = (name: string) => {
    if (!title.trim()) setTitle(name)
  }

  if (!isAdmin) {
    return (
      <section className="page stack">
        <h1>Admins only</h1>
        <p className="muted">Ask an organizer to make you an admin.</p>
      </section>
    )
  }

  function pickBuilding(building: Building) {
    setTarget({ lat: building.properties.lat, lng: building.properties.lng, building })
    suggestTitle(building.properties.name)
  }

  function pickPoint(lat: number, lng: number) {
    const building = findBuildingAt(buildings, lat, lng) ?? null
    setTarget({ lat, lng, building })
    if (building) suggestTitle(building.properties.name)
  }

  async function drop(create: () => Promise<unknown>, label: string, toastId?: string | number) {
    setBusy(true)
    try {
      await create()
      toast.success('On the map', { id: toastId, description: label })
      refreshDrops()
      return true
    } catch (err) {
      toast.error('Couldn’t drop it', { id: toastId, description: (err as Error).message })
      return false
    } finally {
      setBusy(false)
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!target) return
    const fields = {
      title: title.trim(),
      lat: target.lat,
      lng: target.lng,
      building_num: target.building?.properties.num ?? null,
      expires_at: minutes > 0 ? new Date(Date.now() + minutes * 60_000).toISOString() : null,
    }
    const ok = await drop(
      async () => createDrop({ ...fields, type: 'checkin', hint_photo_url: photo ? await uploadHintPhoto(photo) : null, created_by: player.id }),
      title.trim(),
    )
    if (ok) {
      setTitle('')
      setPhoto(null)
      setTarget(null)
    }
  }

  /** One tap for demos: a check-in where I'm standing, named after the building I'm in. */
  async function quickDrop() {
    const toastId = toast.loading('Getting your location…')
    let here: GeolocationPosition
    try {
      here = await currentPosition()
    } catch (err) {
      toast.error('Location failed', { id: toastId, description: (err as GeolocationPositionError | Error).message })
      return
    }
    const { latitude: lat, longitude: lng } = here.coords
    const building = findBuildingAt(buildings, lat, lng)
    const label = building ? `Demo: ${building.properties.name}` : 'Demo drop'
    await drop(
      () => createDrop({ title: label, type: 'checkin', lat, lng, building_num: building?.properties.num ?? null, created_by: player.id }),
      label,
      toastId,
    )
  }

  const where = target
    ? target.building
      ? `At ${target.building.properties.name}`
      : 'Open ground (no building)'
    : 'Search a building, use your location, or tap the map.'

  return (
    <section className="page stack admin-page">
      <header className="page-head">
        <h1>Admin</h1>
        <span className="muted">Approvals and check-ins</span>
      </header>

      <div className="admin-tiles">
        <JumpTile label="Events to approve" value={pendingEvents} to={reviewsRef} alert />
        <JumpTile label="Organizer requests" value={pendingRequests} to={requestsRef} alert />
        <JumpTile label="Live check-ins" value={drops.length} to={liveRef} />
      </div>

      <AdminSection title="Club events to approve" count={pendingEvents} anchor={reviewsRef} hint="Organizers sent these, most from a flyer. Approving puts one on the map for everyone.">
        <ClubEventReviews onCount={setPendingEvents} />
      </AdminSection>

      <AdminSection title="Organizer requests" count={pendingRequests} anchor={requestsRef} hint="Approving lets them see their club’s dashboard (counts only, never names).">
        <OrganizerRequests onCount={setPendingRequests} />
      </AdminSection>

      <h2>New check-in</h2>
      <div className="card stack admin-new">
        <BuildingPicker buildings={buildings} onPick={pickBuilding} />
        {/* The same GPS reading the player map uses, so a drop placed here is in range from here. */}
        <button type="button" className="button" disabled={!position} onClick={() => position && pickPoint(position.coords.latitude, position.coords.longitude)}>
          <PinIcon size={20} />
          {position ? 'Use my location' : 'Waiting for GPS…'}
        </button>
        <p className={`footnote admin-target-label${target ? ' is-set' : ' muted'}`}>{where}</p>
        <CampusMap buildings={buildings} highlighted={highlighted} className="admin-map" onClick={(e) => pickPoint(e.lngLat.lat, e.lngLat.lng)}>
          <Source id="admin-drops" type="geojson" data={dropPoints}>
            <Layer id="admin-drops" type="circle" paint={{ 'circle-radius': 7, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 }} />
          </Source>
          <Source id="admin-target" type="geojson" data={targetPoint}>
            <Layer id="admin-target" type="circle" paint={{ 'circle-radius': 11, 'circle-color': '#facc15', 'circle-stroke-color': '#111827', 'circle-stroke-width': 2 }} />
          </Source>
        </CampusMap>
        <form className="stack" onSubmit={submit}>
          <label className="field">
            Title
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Free pizza at the HUB" enterKeyHint="done" required />
          </label>
          <div className="field" role="radiogroup" aria-label="Open for">
            Open for
            <div className="segmented">
              {DURATIONS.map((d) => (
                <button key={d.minutes} type="button" role="radio" aria-checked={minutes === d.minutes} className="segment" onClick={() => setMinutes(d.minutes)}>
                  {d.label}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            Hint photo (optional)
            <input className="input" type="file" accept="image/*" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
          </label>
          <button className="button primary" disabled={busy || !target || !title.trim()}>
            {busy ? 'Dropping…' : target ? 'Drop it' : 'Pick a spot first'}
          </button>
        </form>
        <button type="button" className="button plain admin-quick-drop" onClick={quickDrop} disabled={busy}>
          Demo: drop one right where I’m standing
        </button>
      </div>

      <AdminSection title="Live check-ins" count={drops.length} anchor={liveRef} hint="Tap one for its QR code, for checking in indoors where GPS is weak. Clear one from its card on the map.">
        <DropQrList drops={drops} buildingName={(num) => namesByNum.get(num)} />
      </AdminSection>
    </section>
  )
}

/** A count at the top that scrolls to its section. `alert` tints it when something is waiting. */
function JumpTile({ label, value, to, alert = false }: { label: string; value: number | null; to: RefObject<HTMLElement | null>; alert?: boolean }) {
  const waiting = alert && !!value
  return (
    <button type="button" className={`card admin-tile${waiting ? ' is-waiting' : ''}`} onClick={() => to.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
      <strong className="admin-tile-value">{value ?? '…'}</strong>
      <span className="footnote">{label}</span>
    </button>
  )
}

function AdminSection({ title, count, anchor, hint, children }: { title: string; count: number | null; anchor: RefObject<HTMLElement | null>; hint: string; children: ReactNode }) {
  return (
    <section ref={anchor} className="stack-sm admin-section">
      <h2>
        {title}
        {!!count && <span className="admin-count">{count}</span>}
      </h2>
      <p className="muted footnote">{hint}</p>
      {children}
    </section>
  )
}

export default AdminPage
