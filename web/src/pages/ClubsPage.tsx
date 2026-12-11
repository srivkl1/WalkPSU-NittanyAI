import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { ChartIcon, ChevronIcon } from '../components/icons'
import { getClubNames, requestOrganizer } from '../lib/api'
import { useMyClubs } from '../lib/hooks'
import { useReadySession } from '../session/session'

const clubPath = (organization: string) => `/clubs/${encodeURIComponent(organization)}`

/**
 * The clubs I run, then every club on campus. Admins open any club's dashboard; everyone else can ask to run one
 * (an admin approves it), since a club's numbers are only for its own organizers.
 */
function ClubsPage() {
  const { player, isAdmin } = useReadySession()
  const { data, refresh } = useMyClubs(player.id)
  const pending = data.requests.filter((r) => r.status === 'pending').map((r) => r.organization)

  return (
    <section className="page stack">
      <h1>Clubs</h1>
      <h2>Your clubs</h2>
      {data.clubs.length > 0 ? (
        <ul className="list">
          {data.clubs.map((club) => (
            <li key={club}>
              <ClubLink club={club} note="You run this club" />
            </li>
          ))}
        </ul>
      ) : (
        <p className="card muted">
          {isAdmin ? 'You don’t run a club yourself, but as an admin you can open any of them below.' : 'You don’t run a club yet. Find yours below and ask to run it.'}
        </p>
      )}
      <AllClubs mine={data.clubs} pending={pending} isAdmin={isAdmin} onAsked={refresh} />
    </section>
  )
}

function ClubLink({ club, note }: { club: string; note?: string }) {
  return (
    <Link className="list-row club-link" to={clubPath(club)}>
      <ChartIcon size={20} />
      <span className="list-row-main">
        <strong className="truncate">{club}</strong>
        {note && <span className="muted footnote">{note}</span>}
      </span>
      <ChevronIcon className="chevron" />
    </Link>
  )
}

/** Every club with an upcoming event, searchable: a dashboard link for admins, "Ask to run it" for everyone else. */
function AllClubs({ mine, pending, isAdmin, onAsked }: { mine: string[]; pending: string[]; isAdmin: boolean; onAsked: () => void }) {
  const [clubs, setClubs] = useState<string[] | null>(null)
  const [query, setQuery] = useState('')
  useEffect(() => {
    getClubNames().then(setClubs, () => setClubs([]))
  }, [])
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (clubs ?? []).filter((c) => !mine.includes(c) && (!q || c.toLowerCase().includes(q))).slice(0, 50)
  }, [clubs, mine, query])

  return (
    <>
      <h2>Every club</h2>
      {!isAdmin && <p className="muted footnote">Run one of these? Tap it to ask an admin for its dashboard (counts only, never names).</p>}
      <input className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search clubs" enterKeyHint="search" />
      {clubs === null ? (
        <p className="card muted">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="card muted">No clubs match.</p>
      ) : (
        <ul className="list">
          {shown.map((club) => (
            <li key={club}>{isAdmin ? <ClubLink club={club} /> : <AskToRun club={club} waiting={pending.includes(club)} onAsked={onAsked} />}</li>
          ))}
        </ul>
      )}
    </>
  )
}

/** A club I don't run: tap to say my role and ask an admin to let me run it. */
function AskToRun({ club, waiting, onAsked }: { club: string; waiting: boolean; onAsked: () => void }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  async function send(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await requestOrganizer(club, note)
      toast.success('Request sent', { description: `An admin will check that you run ${club}.` })
      setOpen(false)
      onAsked()
    } catch (err) {
      toast.error('Couldn’t send it', { description: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="club-ask-row">
      <button type="button" className="list-row club-option" onClick={() => setOpen(!open)} disabled={waiting} aria-expanded={open}>
        <ChartIcon size={20} className="muted" />
        <span className="list-row-main">
          <strong className="truncate">{club}</strong>
          {waiting && <span className="muted footnote">Waiting for an admin</span>}
        </span>
      </button>
      {open && !waiting && (
        <form className="stack-sm club-ask-form" onSubmit={send}>
          <label className="field">
            Your role (for the admin)
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="e.g. President" enterKeyHint="send" autoFocus />
          </label>
          <button className="button primary" disabled={busy}>
            {busy ? 'Sending…' : 'Ask to run this club'}
          </button>
        </form>
      )}
    </div>
  )
}

export default ClubsPage
