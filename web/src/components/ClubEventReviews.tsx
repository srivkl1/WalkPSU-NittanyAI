import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { decideClubEvent, getPendingClubEvents } from '../lib/api'
import { eventTheme } from '../lib/campus'
import { eventTime } from '../lib/eventTime'

type Pending = Awaited<ReturnType<typeof getPendingClubEvents>>

/** Admins: events organizers sent (most from a flyer, read by Gemini). Approving puts one on the map for everyone. */
function ClubEventReviews({ onCount }: { onCount?: (waiting: number) => void }) {
  const [events, setEvents] = useState<Pending | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const load = useCallback(
    () =>
      getPendingClubEvents().then(
        (pending) => {
          setEvents(pending)
          onCount?.(pending.length)
        },
        (e: Error) => toast.error('Couldn’t load club events', { description: e.message }),
      ),
    [onCount],
  )
  useEffect(() => {
    load()
  }, [load])

  async function decide(id: string, approve: boolean) {
    setBusy(id)
    try {
      const event = await decideClubEvent(id, approve)
      toast(approve ? 'On the map' : 'Declined', { description: event.title })
      await load()
    } catch (e) {
      toast.error('Couldn’t review it', { description: (e as Error).message })
    } finally {
      setBusy(null)
    }
  }

  if (events === null) return <p className="card muted">Loading…</p>
  if (events.length === 0) return <p className="card muted">No club events waiting.</p>
  return (
    <ul className="list club-event-reviews">
      {events.map((e) => (
        <li key={e.id} className="list-row organizer-request club-event-review">
          <span className="list-row-main">
            <strong>{e.title}</strong>
            <span className="footnote">
              {e.organization} · {eventTheme(e.theme).label}
              {e.benefits.length > 0 && ` · ${e.benefits.join(', ')}`}
            </span>
            <span className="muted footnote">
              {eventTime(e.starts_at, e.ends_at)} · {e.building?.name ?? e.location ?? 'No place given'}
              {e.building && e.location && e.location !== e.building.name && ` (${e.location})`}
            </span>
            <span className="muted footnote">Sent by {e.display_name}</span>
          </span>
          <span className="organizer-request-actions">
            <button type="button" className="button" disabled={busy === e.id} onClick={() => decide(e.id, false)}>
              Decline
            </button>
            <button type="button" className="button primary" disabled={busy === e.id} onClick={() => decide(e.id, true)}>
              Approve
            </button>
          </span>
        </li>
      ))}
    </ul>
  )
}

export default ClubEventReviews
