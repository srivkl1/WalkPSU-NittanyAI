import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Drawer } from 'vaul'
import { askAssistant, getUpcomingEvents, setGoing, type AssistantAnswer, type AssistantTurn, type EventResult, type PlanAnswer, type SearchableDrop, type UpcomingEvent } from '../lib/api'
import { nearestBuilding } from '../lib/buildings'
import { DROP_TYPES } from '../lib/campus'
import type { DropRow } from '../lib/database.types'
import { useBuildings, useMyProfile } from '../lib/hooks'
import { forYou, hasProfile } from '../lib/interests'
import { canListen, useSpeech } from '../lib/speech'
import { usePresence } from '../session/presence'
import AssistantOrb, { type OrbState } from './AssistantOrb'
import EventRow from './EventRow'
import { CheckIcon, ChevronIcon, MicIcon, SendIcon } from './icons'
import PlanTimeline from './PlanTimeline'

const EXAMPLES = ['Free food tonight?', 'Something for CS majors', 'I’m free 2–6, plan it', 'What’s on near me now?']
const MAX_MESSAGE = 300
/** Turns sent back as context (the server keeps at most this many too). */
const MAX_TURNS = 8
/** Events loaded for "For you" to choose from, and how many of the soonest "Coming up" lists. */
const MAX_UPCOMING = 300
const MAX_COMING_UP = 20


type Message =
  | { id: number; role: 'user'; text: string }
  | ({ id: number; role: 'assistant'; undone?: boolean } & AssistantAnswer)
  | { id: number; role: 'error'; text: string; retry: string }
/** A message before it gets its id. */
type NewMessage = Message extends infer M ? (M extends Message ? Omit<M, 'id'> : never) : never

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Live drops as the assistant may see them (titles and building names, never coordinates). */
  drops: SearchableDrop[]
  dropById: (id: string) => DropRow | undefined
  /** Seeded drops (source_id "discover:<event id>"), so an event can open the drop players check in at. */
  dropFor: (eventId: string) => DropRow | undefined
  /** A search finished: the map narrows to the drops that fit. */
  onMatched: (query: string, dropIds: string[]) => void
  onPick: (result: EventResult, drop: DropRow | undefined) => void
  onPickDrop: (drop: DropRow) => void
  /** The assistant planned a walk: draw it on the map. */
  onPlanned: (plan: PlanAnswer) => void
  /** Close and frame the planned walk. */
  onShowPlan: () => void
  /** What the orb should show on the map's button too (it keeps thinking or talking after the sheet closes). */
  onActivity: (state: OrbState) => void
}

/** Ids of the events an answer showed, in order: what "the first one" can refer to next turn. */
function shownIds(answer: AssistantAnswer) {
  const a = answer.action
  if (a.kind === 'search' || a.kind === 'answer') return a.results.map((r) => r.id)
  if (a.kind === 'plan') return a.plan.stops.map((s) => s.event.id)
  return [a.event.id]
}

/**
 * Ask WalkPSU: a campus assistant that does things. Ask in words (or by voice) and it searches, plans a walk, RSVPs,
 * or shows an event, using the app's own features; the answer comes with the results it acted on. Before the first
 * question it shows what's on (For you, Coming up). The conversation lives only in memory.
 */
function AssistantSheet({ open, onOpenChange, drops, dropById, dropFor, onMatched, onPick, onPickDrop, onPlanned, onShowPlan, onActivity }: Props) {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [upcoming, setUpcoming] = useState<UpcomingEvent[]>([])
  const nextId = useRef(1)
  const logEnd = useRef<HTMLDivElement>(null)
  const { position } = usePresence()
  const buildings = useBuildings()
  const { data: profile } = useMyProfile()
  const speech = useSpeech()
  const picks = useMemo(
    () => forYou(upcoming, profile).map(({ match, ...e }) => ({ ...e, reason: `For you: ${match.reasons.join(', ')}` })),
    [upcoming, profile],
  )

  const state: OrbState = speech.listening ? 'listening' : busy ? 'thinking' : speech.speaking ? 'speaking' : 'idle'
  useEffect(() => onActivity(state), [state, onActivity])

  // What's on, to browse before asking. Refreshed each time the sheet opens; a failed load leaves the lists out.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    getUpcomingEvents(MAX_UPCOMING)
      .then((events) => !cancelled && setUpcoming(events))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  // The newest message in view.
  useEffect(() => {
    if (open) logEnd.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [open, messages.length, busy])

  const add = (message: NewMessage) => setMessages((all) => [...all, { ...message, id: nextId.current++ } as Message])

  async function send(text: string, { voice = false } = {}) {
    const message = text.trim()
    if (message.length < 2 || busy) return
    setInput('')
    const history: AssistantTurn[] = messages
      .flatMap((m): AssistantTurn[] => (m.role === 'user' ? [{ role: 'user', text: m.text, events: [] }] : m.role === 'assistant' ? [{ role: 'assistant', text: m.reply, events: shownIds(m) }] : []))
      .slice(-MAX_TURNS)
    add({ role: 'user', text: message })
    setBusy(true)
    const here = position?.coords
    const from = here && buildings.length ? (nearestBuilding(buildings, here.latitude, here.longitude)?.num ?? null) : null
    // Off campus (the Heights, downtown) there's no building to name: my spot to about 100 m, for walking times only.
    const rough = (n: number) => Math.round(n * 1000) / 1000
    const spot = here && buildings.length && !from ? { lat: rough(here.latitude), lng: rough(here.longitude) } : null
    try {
      const answer = await askAssistant(message, history, drops, from, spot)
      add({ role: 'assistant', ...answer })
      const { action } = answer
      if (action.kind === 'search') onMatched(message, action.dropIds)
      if (action.kind === 'plan' && action.plan.stops.length) onPlanned(action.plan)
      if (action.kind === 'show') onPick(action.event, dropFor(action.event.id))
      if (voice) speech.speak(answer.reply)
    } catch (e) {
      add({ role: 'error', text: (e as Error).message, retry: message })
    } finally {
      setBusy(false)
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    // Drops the keyboard so the answer has the room.
    ;(document.activeElement as HTMLElement | null)?.blur()
    send(input)
  }

  /** The mic (and the big orb): talk, or stop it talking or listening. */
  function voice() {
    if (speech.speaking) return speech.stopSpeaking()
    if (speech.listening) return speech.stopListening()
    if (!canListen || busy) return
    speech.listen(setInput, (heard) => (heard ? send(heard, { voice: true }) : setInput('')), (message) => toast.error(message))
  }

  async function undo(message: Extract<Message, { role: 'assistant' }>) {
    if (message.action.kind !== 'rsvp') return
    try {
      await setGoing(message.action.event.id, !message.action.going)
      setMessages((all) => all.map((m) => (m.id === message.id ? { ...m, undone: true } : m)))
    } catch (e) {
      toast.error('Couldn’t undo that', { description: (e as Error).message })
    }
  }

  const fresh = messages.length === 0 && !busy

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Overlay className="sheet-overlay" />
        <Drawer.Content className="drop-sheet search-sheet assistant-sheet" aria-describedby={undefined}>
          <Drawer.Handle className="drop-sheet-handle" />
          <header className="assistant-head">
            <button
              type="button"
              className="assistant-head-orb"
              onClick={voice}
              aria-label={speech.speaking ? 'Stop talking' : speech.listening ? 'Stop listening' : canListen ? 'Ask by voice' : 'Ask WalkPSU'}
            >
              <AssistantOrb state={state} size={48} />
            </button>
            <div className="assistant-head-text">
              <Drawer.Title asChild>
                <h3>Ask WalkPSU</h3>
              </Drawer.Title>
              <span className="muted footnote" role="status">
                {state === 'listening' ? 'Listening…' : state === 'thinking' ? 'Thinking…' : state === 'speaking' ? 'Talking… tap me to stop' : 'Finds events, plans your day, RSVPs for you'}
              </span>
            </div>
            {messages.length > 0 && !busy && (
              <button
                type="button"
                className="link-button assistant-new"
                onClick={() => {
                  speech.stopSpeaking()
                  setMessages([])
                  onMatched('', [])
                }}
              >
                New chat
              </button>
            )}
          </header>

          <div className="assistant-log">
            {fresh && (
              <div className="stack-sm">
                <span className="muted footnote">Ask anything about what’s on at University Park. Try:</span>
                <div className="example-chips">
                  {EXAMPLES.map((example) => (
                    <button key={example} type="button" className="chip example-chip" onClick={() => send(example)}>
                      {example}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {fresh && upcoming.length > 0 && (
              <div className="search-results">
                {hasProfile(profile) ? (
                  picks.length > 0 && (
                    <section className="stack-sm">
                      <h4 className="search-section">For you</h4>
                      <ul className="list">
                        {picks.map((event) => (
                          <EventRow key={event.id} result={event} drop={dropFor(event.id)} onPick={onPick} />
                        ))}
                      </ul>
                    </section>
                  )
                ) : (
                  <Link className="list-row for-you-nudge" to="/profile">
                    <span className="list-row-main">
                      <strong>Get picks for you</strong>
                      <span className="muted footnote">Add your major and interests in Profile.</span>
                    </span>
                    <ChevronIcon className="chevron" />
                  </Link>
                )}
                <section className="stack-sm">
                  <h4 className="search-section">Coming up on campus</h4>
                  <ul className="list">
                    {upcoming.slice(0, MAX_COMING_UP).map((event) => (
                      <EventRow key={event.id} result={event} drop={dropFor(event.id)} onPick={onPick} />
                    ))}
                  </ul>
                </section>
              </div>
            )}

            {messages.map((m) =>
              m.role === 'user' ? (
                <p key={m.id} className="bubble bubble-me">
                  {m.text}
                </p>
              ) : m.role === 'error' ? (
                <div key={m.id} className="bubble bubble-ai" role="alert">
                  <span className="error">{m.text}</span>
                  <button type="button" className="button" onClick={() => send(m.retry)} disabled={busy}>
                    Try again
                  </button>
                </div>
              ) : (
                <div key={m.id} className="bubble bubble-ai">
                  <p className="assistant-reply">{m.reply}</p>
                  {m.mode === 'keyword' && <p className="muted footnote search-mode-note">The AI is unavailable right now, so I went by your words.</p>}
                  <ActionView message={m} dropById={dropById} dropFor={dropFor} onPick={onPick} onPickDrop={onPickDrop} onShowPlan={onShowPlan} onUndo={() => undo(m)} />
                </div>
              ),
            )}
            {busy && (
              <div className="bubble bubble-ai assistant-thinking" role="status">
                <AssistantOrb state="thinking" size={22} />
                <span className="muted">Thinking…</span>
              </div>
            )}
            <div ref={logEnd} />
          </div>

          <form className="search-field assistant-field" onSubmit={submit}>
            <input
              className="search-input"
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              maxLength={MAX_MESSAGE}
              placeholder={speech.listening ? 'Listening…' : 'Ask WalkPSU…'}
              enterKeyHint="send"
              autoComplete="off"
              aria-label="Ask WalkPSU"
            />
            {canListen && (
              <button type="button" className="assistant-icon-button" data-on={speech.listening || undefined} onClick={voice} aria-label={speech.listening ? 'Stop listening' : 'Ask by voice'}>
                <MicIcon size={20} />
              </button>
            )}
            <button type="submit" className="assistant-icon-button assistant-send" disabled={busy || input.trim().length < 2} aria-label="Send">
              <SendIcon size={20} />
            </button>
          </form>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  )
}

type ActionProps = {
  message: Extract<Message, { role: 'assistant' }>
  dropById: Props['dropById']
  dropFor: Props['dropFor']
  onPick: Props['onPick']
  onPickDrop: Props['onPickDrop']
  onShowPlan: () => void
  onUndo: () => void
}

/** What the assistant did, under its reply: the results it found, the walk it planned, the RSVP it made. */
function ActionView({ message, dropById, dropFor, onPick, onPickDrop, onShowPlan, onUndo }: ActionProps) {
  const { action } = message
  if (action.kind === 'search' || action.kind === 'answer') {
    const live = action.kind === 'search' ? action.dropIds.flatMap((id) => dropById(id) ?? []) : []
    // An event already listed as a live drop isn't repeated.
    const events = action.results.filter((r) => !live.some((d) => d.source_id === `discover:${r.id}`))
    return (
      <>
        {live.length > 0 && (
          <section className="stack-sm">
            <h4 className="search-section">Live on the map</h4>
            <ul className="list">
              {live.map((drop) => (
                <li key={drop.id}>
                  <button type="button" className="list-row search-result" onClick={() => onPickDrop(drop)}>
                    <span className="list-row-main">
                      <strong className="search-result-title">{drop.title}</strong>
                      {drop.subtitle && <span className="muted footnote truncate">{drop.subtitle}</span>}
                      <span className="chip search-drop-chip" style={{ '--player': DROP_TYPES[drop.type]?.color } as CSSProperties}>
                        <span className="color-dot" aria-hidden />
                        {DROP_TYPES[drop.type]?.label ?? 'Drop'}
                      </span>
                    </span>
                    <ChevronIcon className="chevron" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {events.length > 0 && (
          <section className="stack-sm">
            {live.length > 0 && <h4 className="search-section">Campus events</h4>}
            <ul className="list">
              {events.map((result) => (
                <EventRow key={result.id} result={result} drop={dropFor(result.id)} onPick={onPick} />
              ))}
            </ul>
          </section>
        )}
      </>
    )
  }
  if (action.kind === 'plan') {
    const { plan } = action
    if (plan.stops.length === 0) return null
    return (
      <div className="stack-sm">
        <PlanTimeline plan={plan} dropFor={dropFor} onPick={onPick} />
        <button type="button" className="button primary" onClick={onShowPlan}>
          Show on map
        </button>
      </div>
    )
  }
  if (action.kind === 'rsvp') {
    return (
      <div className="assistant-rsvp">
        <span className="range" data-in={action.going && !message.undone ? true : undefined}>
          {action.going && !message.undone && <CheckIcon size={16} />}
          {message.undone ? 'Undone.' : action.going ? `Going · ${action.count} going` : 'RSVP removed'}
        </span>
        {!message.undone && (
          <span className="assistant-rsvp-actions">
            <button type="button" className="link-button" onClick={() => onPick(action.event, dropFor(action.event.id))}>
              Open
            </button>
            <button type="button" className="link-button" onClick={onUndo}>
              Undo
            </button>
          </span>
        )}
      </div>
    )
  }
  // "show": the map already flew there; this row reopens it.
  return (
    <ul className="list">
      <EventRow result={action.event} drop={dropFor(action.event.id)} onPick={onPick} />
    </ul>
  )
}

export default AssistantSheet
