import type { FeatureCollection, LineString, Point, Polygon } from 'geojson'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Layer, Marker, Popup, Source, useMap, type MapLayerMouseEvent } from 'react-map-gl/maplibre'
import AssistantOrb, { type OrbState } from '../components/AssistantOrb'
import AssistantSheet from '../components/AssistantSheet'
import Avatar from '../components/Avatar'
import CampusMap from '../components/CampusMap'
import DropSheet from '../components/DropSheet'
import EventReminders from '../components/EventReminders'
import EventSheet from '../components/EventSheet'
import { CrossIcon, InfoIcon, PlusIcon, RouteIcon } from '../components/icons'
import MapKeySheet from '../components/MapKeySheet'
import MeetupSheet from '../components/MeetupSheet'
import PlayerSprite from '../components/PlayerSprite'
import WalkLayers from '../components/WalkLayers'
import WeatherLayer from '../components/WeatherLayer'
import type { EventResult, PlanAnswer } from '../lib/api'
import { DROP_TYPES, eventTheme } from '../lib/campus'
import type { DropRow } from '../lib/database.types'
import { distanceM } from '../lib/geo'
import { useBuildings, useClaimRadius, useDrops, useUpcomingEvents } from '../lib/hooks'
import { circlePolygon } from '../map/geometry'
import { usePresence, type LivePlayer } from '../session/presence'
import { useReadySession } from '../session/session'

const IN_RANGE = '#16a34a'
/** How close a tapped drop is framed: about a block across, so its claim circle and building are both visible. */
const DROP_ZOOM = 17

const SHEET_CLOSE_MS = 500

type MapInstance = MapLayerMouseEvent['target']

/**
 * Lifts a point into the top half of the screen, clear of a bottom sheet, zooming in if the player was zoomed out
 * (never out, if they were closer). A longer glide when it zooms, so the jump reads as one move.
 */
function glideTo(map: MapInstance, lng: number, lat: number) {
  const zoom = Math.max(map.getZoom(), DROP_ZOOM)
  const zooming = zoom - map.getZoom() > 0.25
  map.easeTo({ center: [lng, lat], zoom, offset: [0, -170], duration: zooming ? 800 : 450 })
}

/** Glides the map to `target` each time it changes (for things picked outside the map, like search results). */
function FlyTo({ target }: { target: { lng: number; lat: number } | null }) {
  const { current: map } = useMap()
  useEffect(() => {
    if (map && target) glideTo(map.getMap(), target.lng, target.lat)
  }, [map, target])
  return null
}

/** Frames a planned route each time `points` changes: every stop in view, above the bottom of the screen. */
function FitTo({ points }: { points: [number, number][] | null }) {
  const { current: map } = useMap()
  useEffect(() => {
    if (!map || !points?.length) return
    const lngs = points.map((p) => p[0])
    const lats = points.map((p) => p[1])
    map.getMap().fitBounds(
      [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ],
      { padding: { top: 170, bottom: 140, left: 60, right: 60 }, maxZoom: 17, duration: 900 },
    )
  }, [map, points])
  return null
}
const EMPTY_LINE: FeatureCollection<LineString> = { type: 'FeatureCollection', features: [] }
/** Layers whose features open a drop's sheet. */
const DROP_LAYERS = ['drop-points']
/** Tappable layers, drops first: a drop pin wins over an event pin it overlaps. */
const TAPPABLE = [...DROP_LAYERS, 'event-points']
/** "Also here" in an event's card: enough to show a building is busy without burying the map. */
const MAX_ALSO_HERE = 5
const pinColor = (d: DropRow) => DROP_TYPES[d.type].color

function MapPage() {
  const { data: drops, error, refresh: refreshDrops } = useDrops()
  const { data: upcoming } = useUpcomingEvents()
  const buildings = useBuildings()
  const radius = useClaimRadius()
  const { position, others } = usePresence()
  const { player } = useReadySession()
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null)
  // The sheet keeps its drop while it slides away, so closing never flashes empty content.
  const [sheet, setSheet] = useState<{ drop: DropRow; open: boolean } | null>(null)
  const [composing, setComposing] = useState(false)
  // Ask WalkPSU: its sheet, and what its orb is doing (thinking or talking can outlast the sheet).
  const [searching, setSearching] = useState(false)
  const [orb, setOrb] = useState<OrbState>('idle')
  const onOrb = useCallback((state: OrbState) => setOrb(state), [])
  const [showingKey, setShowingKey] = useState(false)
  // A searched event's card; like `sheet`, it keeps its event while sliding away.
  const [event, setEvent] = useState<{ event: EventResult; open: boolean } | null>(null)
  const [flyTarget, setFlyTarget] = useState<{ lng: number; lat: number } | null>(null)
  // Set while a search narrows the map to the drops Gemini picked.
  const [filter, setFilter] = useState<{ query: string; ids: ReadonlySet<string> } | null>(null)
  // A walk Ask WalkPSU planned (drawn on the map until cleared), and the route to frame.
  const [plan, setPlan] = useState<PlanAnswer | null>(null)
  const [fitTarget, setFitTarget] = useState<[number, number][] | null>(null)

  const here = position?.coords
  const distanceTo = (d: DropRow) => (here ? distanceM(here.latitude, here.longitude, d.lat, d.lng) : null)
  const shown = useMemo(() => (filter ? drops.filter((d) => filter.ids.has(d.id)) : drops), [drops, filter])
  // Buildings with a shown drop glow; so does the building of the searched event on screen.
  const eventBuilding = event?.open ? event.event.building?.num : undefined
  const highlighted = useMemo(
    () => new Set([...shown.flatMap((d) => (d.building_num ? [d.building_num] : [])), ...(eventBuilding ? [eventBuilding] : [])]),
    [shown, eventBuilding],
  )
  const buildingNames = useMemo(() => new Map(buildings.map((b) => [b.properties.num, b.properties.name])), [buildings])
  // All search sends about a drop: its title and building, never its location.
  const searchable = useMemo(
    () => drops.map((d) => ({ id: d.id, title: d.title, ...(d.building_num && buildingNames.has(d.building_num) && { at: buildingNames.get(d.building_num) }) })),
    [drops, buildingNames],
  )

  const circles = useMemo<FeatureCollection<Polygon>>(
    () => ({
      type: 'FeatureCollection',
      features:
        radius === null
          ? []
          : // Nobody checks in to a meetup, so it gets a pin but no circle.
            shown.filter((d) => d.type !== 'meetup').map((d) => {
              const distance = here ? distanceM(here.latitude, here.longitude, d.lat, d.lng) : null
              return {
                type: 'Feature',
                properties: { color: pinColor(d), inRange: distance !== null && distance <= radius },
                geometry: circlePolygon(d.lat, d.lng, radius),
              }
            }),
    }),
    [shown, radius, here],
  )
  const dropPoints = useMemo<FeatureCollection<Point>>(
    () => ({
      type: 'FeatureCollection',
      features: shown.map((d) => ({ type: 'Feature', properties: { id: d.id, color: pinColor(d) }, geometry: { type: 'Point', coordinates: [d.lng, d.lat] } })),
    }),
    [shown],
  )
  // Campus events in the next week (useUpcomingEvents), by building. An event that is also a seeded drop shows as that drop instead.
  const eventsByBuilding = useMemo(() => {
    const seeded = new Set(drops.flatMap((d) => (d.source_id?.startsWith('discover:') ? [d.source_id.slice('discover:'.length)] : [])))
    const byNum = new Map<string, EventResult[]>()
    for (const e of upcoming) {
      if (!e.building || seeded.has(e.id)) continue
      byNum.set(e.building.num, [...(byNum.get(e.building.num) ?? []), e])
    }
    return byNum
  }, [upcoming, drops])
  const eventBuildings = useMemo(() => new Set(eventsByBuilding.keys()), [eventsByBuilding])
  // One pin per building, in the color of its soonest event's type.
  const eventPoints = useMemo<FeatureCollection<Point>>(
    () => ({
      type: 'FeatureCollection',
      features: [...eventsByBuilding].map(([num, events]) => ({
        type: 'Feature',
        properties: { num, color: eventTheme(events[0].theme).color },
        geometry: { type: 'Point', coordinates: [events[0].building!.lng, events[0].building!.lat] },
      })),
    }),
    [eventsByBuilding],
  )
  // The planned walk: from where it starts (a building I named, or where I am) through each stop, in order.
  const planStops = useMemo(() => (plan?.stops ?? []).filter((s) => s.event.building), [plan])
  const planStart = plan?.from?.said ? plan.from : null
  const routePoints = useMemo<[number, number][]>(
    () => [
      ...(planStart
        ? [[planStart.lng, planStart.lat] as [number, number]]
        : plan?.from
          ? [here ? ([here.longitude, here.latitude] as [number, number]) : ([plan.from.lng, plan.from.lat] as [number, number])]
          : []),
      ...planStops.map((s) => [s.event.building!.lng, s.event.building!.lat] as [number, number]),
    ],
    // Only when the plan changes: the line starts where I was when it was drawn, not chasing every GPS fix.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [planStops],
  )
  const routeLine = useMemo<FeatureCollection<LineString>>(
    () =>
      routePoints.length < 2 ? EMPTY_LINE : { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: routePoints } }] },
    [routePoints],
  )
  // Everyone on the map as sprites; me last so my sprite draws on top.
  const sprites = useMemo<LivePlayer[]>(
    () => [
      ...others,
      ...(here ? [{ playerId: player.id, name: player.display_name, color: player.color, lat: here.latitude, lng: here.longitude }] : []),
    ],
    [others, here, player],
  )

  const closeSheet = () => setSheet((s) => s && { ...s, open: false })
  const closeEvent = () => setEvent((s) => s && { ...s, open: false })

  /** Seeded drops carry their Discover event id, so a search result can open the drop players can claim. */
  const dropForEvent = (eventId: string) => drops.find((d) => d.source_id === `discover:${eventId}`)

  const pickDrop = (drop: DropRow) => {
    setSearching(false)
    setTimeout(() => {
      closeEvent()
      setSheet({ drop, open: true })
      setFlyTarget({ lng: drop.lng, lat: drop.lat })
    }, SHEET_CLOSE_MS)
  }

  const pickEvent = (result: EventResult, drop: DropRow | undefined) => {
    setSearching(false)
    // After the assistant's sheet has slid away (Vaul's close takes 0.5 s), so the sheets don't overlap.
    setTimeout(() => {
      closeSheet()
      closeEvent()
      if (drop) {
        setSheet({ drop, open: true })
        setFlyTarget({ lng: drop.lng, lat: drop.lat })
      } else {
        setEvent({ event: result, open: true })
        if (result.building) setFlyTarget({ lng: result.building.lng, lat: result.building.lat })
      }
    }, SHEET_CLOSE_MS)
  }

  /** Opens an event's card (or its seeded drop's) and glides there: for events picked off the map's own pins. */
  const showEvent = (shown: EventResult) => {
    setSelectedPlayerId(null)
    closeSheet()
    closeEvent()
    const drop = dropForEvent(shown.id)
    if (drop) {
      setSheet({ drop, open: true })
      setFlyTarget({ lng: drop.lng, lat: drop.lat })
    } else {
      setEvent({ event: shown, open: true })
      if (shown.building) setFlyTarget({ lng: shown.building.lng, lat: shown.building.lat })
    }
  }

  const onClick = (e: MapLayerMouseEvent) => {
    const hit = e.features?.[0]
    const id = hit?.properties?.id as string | undefined
    const drop = hit && DROP_LAYERS.includes(hit.layer.id) ? drops.find((d) => d.id === id) : undefined
    const events = hit?.layer.id === 'event-points' ? eventsByBuilding.get(hit.properties?.num as string) : undefined
    closeEvent()
    if (events?.length) {
      closeSheet()
      setSelectedPlayerId(null)
      setEvent({ event: events[0], open: true })
      glideTo(e.target, events[0].building!.lng, events[0].building!.lat)
    } else if (drop) {
      setSelectedPlayerId(null)
      setSheet({ drop, open: true })
      glideTo(e.target, drop.lng, drop.lat)
    } else {
      closeSheet()
      setSelectedPlayerId(null)
    }
  }

  // Track the live row; a drop that vanishes (expired, cleared) closes its sheet.
  const sheetDrop = sheet && (drops.find((d) => d.id === sheet.drop.id) ?? sheet.drop)
  const sheetOpen = !!sheet?.open && drops.some((d) => d.id === sheet.drop.id)
  const selectedPlayer = selectedPlayerId ? sprites.find((p) => p.playerId === selectedPlayerId) : undefined

  return (
    <div className="map-wrap">
      <CampusMap buildings={buildings} highlighted={highlighted} tinted={eventBuildings} className="map" interactiveLayerIds={TAPPABLE} onClick={onClick}>
        {/* First, so trails draw under drops and claim circles; the fog places itself under the building glow. */}
        <WalkLayers />
        <FlyTo target={flyTarget} />
        {/* Under every drop layer: events are background, drops are what to walk to. */}
        <Source id="events" type="geojson" data={eventPoints}>
          <Layer
            id="event-points"
            type="circle"
            paint={{ 'circle-radius': 9, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 }}
          />
        </Source>
        {/* The planned walk: over the event pins, under drops. Always mounted (empty without a plan), so it keeps its place. */}
        <Source id="plan-route" type="geojson" data={routeLine}>
          <Layer
            id="plan-route-line"
            type="line"
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            paint={{ 'line-color': '#2563eb', 'line-width': 4.5, 'line-opacity': 0.85, 'line-dasharray': [0.2, 1.8] }}
          />
        </Source>
        <Source id="claim-circles" type="geojson" data={circles}>
          <Layer
            id="claim-circles-fill"
            type="fill"
            paint={{ 'fill-color': ['case', ['get', 'inRange'], IN_RANGE, ['get', 'color']], 'fill-opacity': ['case', ['get', 'inRange'], 0.25, 0.08] }}
          />
          <Layer id="claim-circles-out" type="line" filter={['!', ['get', 'inRange']]} paint={{ 'line-color': ['get', 'color'], 'line-width': 1.5, 'line-dasharray': [3, 3] }} />
          <Layer id="claim-circles-in" type="line" filter={['get', 'inRange']} paint={{ 'line-color': IN_RANGE, 'line-width': 3 }} />
        </Source>
        <Source id="drops" type="geojson" data={dropPoints}>
          <Layer
            id="drop-points"
            type="circle"
            paint={{ 'circle-radius': 11, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 }}
          />
        </Source>
        <FitTo points={fitTarget} />
        {planStart && planStops.length > 0 && (
          <Marker longitude={planStart.lng} latitude={planStart.lat} anchor="center">
            <span className="plan-marker plan-start-marker" role="img" aria-label={`Start: ${planStart.name}`}>
              <span className="plan-marker-badge">Start</span>
            </span>
          </Marker>
        )}
        {planStops.map((stop, i) => (
          <Marker
            key={stop.event.id}
            longitude={stop.event.building!.lng}
            latitude={stop.event.building!.lat}
            anchor="center"
            onClick={(e) => {
              // Not a map tap: that would close the card this opens.
              e.originalEvent.stopPropagation()
              showEvent(stop.event)
            }}
          >
            <button type="button" className="plan-marker" aria-label={`Stop ${i + 1}: ${stop.event.title}`}>
              <span className="plan-marker-badge">{i + 1}</span>
            </button>
          </Marker>
        ))}
        {sprites.map((p) => (
          <PlayerSprite
            key={p.playerId}
            id={p.playerId}
            name={p.name}
            color={p.color}
            lng={p.lng}
            lat={p.lat}
            me={p.playerId === player.id}
            onTap={() => {
              closeSheet()
              setSelectedPlayerId(p.playerId)
            }}
          />
        ))}

        {selectedPlayer && (
          <Popup longitude={selectedPlayer.lng} latitude={selectedPlayer.lat} anchor="bottom" offset={selectedPlayer.playerId === player.id ? 48 : 40} closeButton={false} onClose={() => setSelectedPlayerId(null)} className="map-card is-player">
            <span className="player-tag">
              <Avatar name={selectedPlayer.name} color={selectedPlayer.color} />
              <span className="truncate">{selectedPlayer.playerId === player.id ? `${selectedPlayer.name} (you)` : selectedPlayer.name}</span>
            </span>
          </Popup>
        )}
      </CampusMap>
      <WeatherLayer />
      <div className="map-top">
        <button type="button" className="map-pill glass assistant-button" onClick={() => setSearching(true)} aria-label="Ask WalkPSU">
          <AssistantOrb state={orb} size={34} />
          <span className="assistant-button-text">
            <strong>Ask WalkPSU</strong>
            <span className="muted">{orb === 'thinking' ? 'Thinking…' : orb === 'speaking' ? 'Talking…' : orb === 'listening' ? 'Listening…' : 'Events, plans, RSVPs'}</span>
          </span>
        </button>
        {plan && !filter ? (
          // A plan on the map: tap to see it again in the chat, ✕ to clear it. (A search's filter, if any, says so instead.)
          <span className="map-pill glass plan-pill" role="status">
            <button type="button" className="plan-pill-open" onClick={() => setSearching(true)}>
              <RouteIcon size={18} />
              Your plan · {plan.stops.length} {plan.stops.length === 1 ? 'stop' : 'stops'}
            </button>
            <button type="button" className="pill-clear" aria-label="Clear the plan" onClick={() => setPlan(null)}>
              <CrossIcon size={14} />
            </button>
          </span>
        ) : (
          <span className="map-pill glass" role="status">
            <span className="live-dot" data-off={shown.length === 0 || undefined} aria-hidden />
            {filter
              ? shown.length === 0
                ? `No drops match “${filter.query}”`
                : `Showing ${shown.length} of ${drops.length} · “${filter.query.length > 24 ? `${filter.query.slice(0, 23)}…` : filter.query}”`
              : drops.length === 0
                ? 'No live drops'
                : `${drops.length} live ${drops.length === 1 ? 'drop' : 'drops'}`}
            {filter && (
              <button type="button" className="pill-clear" aria-label="Show all drops" onClick={() => setFilter(null)}>
                <CrossIcon size={14} />
              </button>
            )}
          </span>
        )}
        {error && <div className="map-banner glass error">{error}</div>}
      </div>
      <button
        type="button"
        className="glass map-info"
        aria-label="Map key"
        onClick={() => {
          // An open card would show through the key's glass.
          closeSheet()
          closeEvent()
          setShowingKey(true)
        }}
      >
        <InfoIcon size={22} />
      </button>
      <MapKeySheet open={showingKey} onOpenChange={setShowingKey} />
      <EventReminders events={upcoming} onShow={showEvent} />
      <button type="button" className="map-pill glass meetup-fab" onClick={() => setComposing(true)}>
        <PlusIcon size={18} />
        Meetup
      </button>
      <AssistantSheet
        open={searching}
        onOpenChange={setSearching}
        drops={searchable}
        dropById={(id) => drops.find((d) => d.id === id)}
        dropFor={dropForEvent}
        onMatched={(query, ids) => {
          closeSheet()
          // Narrow the map only when some live drop fits. A search that only found campus events (or nothing) leaves
          // every drop on the map, instead of emptying it.
          setFilter(ids.length > 0 ? { query, ids: new Set(ids) } : null)
        }}
        onPick={pickEvent}
        onPickDrop={pickDrop}
        onPlanned={(next) => {
          closeSheet()
          closeEvent()
          // The newest ask wins: an earlier answer's narrowed map would hide the plan's pill.
          setFilter(null)
          setPlan(next)
        }}
        onShowPlan={() => {
          setSearching(false)
          setFitTarget([...routePoints])
        }}
        onActivity={onOrb}
      />
      <EventSheet
        event={event?.event ?? null}
        open={!!event?.open}
        onClose={closeEvent}
        more={(event?.event.building ? (eventsByBuilding.get(event.event.building.num) ?? []) : []).filter((e) => e.id !== event?.event.id).slice(0, MAX_ALSO_HERE)}
        onSelect={(other) => setEvent({ event: other, open: true })}
      />
      <MeetupSheet
        open={composing}
        onOpenChange={setComposing}
        onCreated={(drop) => {
          setComposing(false)
          refreshDrops()
          // Show the new meetup once the composer has slid away (Vaul's close takes 0.5 s), so the sheets don't overlap.
          setTimeout(() => setSheet({ drop, open: true }), SHEET_CLOSE_MS)
        }}
      />
      <DropSheet
        drop={sheetDrop}
        open={sheetOpen}
        distance={sheetDrop ? distanceTo(sheetDrop) : null}
        radius={radius}
        position={position}
        onClose={closeSheet}
        onCheckedIn={() => {
          closeSheet()
          refreshDrops()
        }}
        onCleared={() => {
          closeSheet()
          refreshDrops()
        }}
      />
    </div>
  )
}

export default MapPage
