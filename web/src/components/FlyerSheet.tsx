import { useEffect, useRef, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Drawer } from 'vaul'
import { readFlyer, submitClubEvent, type FlyerDraft } from '../lib/api'
import { EVENT_THEMES } from '../lib/campus'
import { useBuildings } from '../lib/hooks'
import { shrinkPhoto } from '../lib/image'
import AssistantOrb from './AssistantOrb'
import BuildingPicker from './BuildingPicker'
import { CrossIcon, PinIcon } from './icons'

type Props = { open: boolean; onOpenChange: (open: boolean) => void; organization: string; onSent: () => void }

type Step = { kind: 'start' } | { kind: 'reading' } | { kind: 'form' } | { kind: 'sent'; title: string }

/** The form's fields: dates and times as the phone's inputs hold them (local time). */
type Fields = { title: string; date: string; start: string; end: string; location: string; building: FlyerDraft['building']; theme: string; food: boolean; stuff: boolean }

const EMPTY: Fields = { title: '', date: '', start: '', end: '', location: '', building: null, theme: '', food: false, stuff: false }
const pad = (n: number) => String(n).padStart(2, '0')
const dateOf = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const timeOf = (iso: string) => {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fromDraft(draft: FlyerDraft): Fields {
  return {
    title: draft.title,
    date: draft.starts_at ? dateOf(draft.starts_at) : '',
    start: draft.starts_at ? timeOf(draft.starts_at) : '',
    end: draft.ends_at ? timeOf(draft.ends_at) : '',
    location: draft.location,
    building: draft.building,
    theme: draft.theme ?? '',
    food: draft.benefits.includes('Free Food'),
    stuff: draft.benefits.includes('Free Stuff'),
  }
}

/**
 * "Add from a flyer", for a club's organizers: snap or pick the club's poster, Gemini drafts the event, the organizer
 * checks and fixes every field next to the photo, and it goes to an admin for approval. Without the photo (or when
 * Gemini can't read it), the same form is filled in by hand. Modal: a focused task.
 */
function FlyerSheet({ open, onOpenChange, organization, onSent }: Props) {
  const buildings = useBuildings()
  const [step, setStep] = useState<Step>({ kind: 'start' })
  const [fields, setFields] = useState<Fields>(EMPTY)
  const [notes, setNotes] = useState<string[]>([])
  const [fromFlyer, setFromFlyer] = useState(false)
  const [photo, setPhoto] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const set = (changes: Partial<Fields>) => setFields((f) => ({ ...f, ...changes }))

  // The photo's preview is a blob URL: let it go when it's replaced or the sheet goes away.
  useEffect(() => () => void (photo && URL.revokeObjectURL(photo)), [photo])

  function reset() {
    setStep({ kind: 'start' })
    setFields(EMPTY)
    setNotes([])
    setFromFlyer(false)
    setPhoto(null)
    setPicking(false)
  }

  async function read(file: File) {
    setPhoto(URL.createObjectURL(file))
    setStep({ kind: 'reading' })
    try {
      const reading = await readFlyer(organization, await shrinkPhoto(file))
      setFields(fromDraft(reading.draft))
      setNotes(reading.notes)
      setFromFlyer(true)
    } catch (e) {
      // The form still works: say why, and let them type it.
      setFields(EMPTY)
      setNotes([(e as Error).message])
      setFromFlyer(false)
    }
    setStep({ kind: 'form' })
  }

  async function send(e: FormEvent) {
    e.preventDefault()
    const starts = new Date(`${fields.date}T${fields.start}`)
    let ends = new Date(`${fields.date}T${fields.end}`)
    // An end before the start runs past midnight.
    if (ends <= starts) ends = new Date(ends.getTime() + 24 * 3600_000)
    setBusy(true)
    try {
      await submitClubEvent(organization, {
        title: fields.title.trim(),
        starts_at: starts.toISOString(),
        ends_at: ends.toISOString(),
        location: fields.location.trim(),
        building: fields.building,
        theme: fields.theme || null,
        benefits: [...(fields.food ? ['Free Food'] : []), ...(fields.stuff ? ['Free Stuff'] : [])],
      })
      setStep({ kind: 'sent', title: fields.title.trim() })
      onSent()
    } catch (err) {
      toast.error('Couldn’t send it', { description: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const complete = fields.title.trim().length >= 3 && fields.date && fields.start && fields.end

  return (
    <Drawer.Root
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next && step.kind === 'sent') reset()
      }}
    >
      <Drawer.Portal>
        <Drawer.Overlay className="sheet-overlay" />
        <Drawer.Content className="drop-sheet search-sheet flyer-sheet" aria-describedby={undefined}>
          <Drawer.Handle className="drop-sheet-handle" />
          <Drawer.Title asChild>
            <h3 className="flyer-title">Add an event</h3>
          </Drawer.Title>
          <input
            ref={input}
            type="file"
            accept="image/*"
            className="visually-hidden"
            aria-label="Flyer photo"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) read(file)
            }}
          />

          {step.kind === 'start' && (
            <div className="stack">
              <p className="muted">Snap your club’s flyer and Gemini fills in the event. You check it, then an admin approves it before it goes on the map.</p>
              <button type="button" className="button primary flyer-snap" onClick={() => input.current?.click()}>
                📷 Snap or choose a flyer
              </button>
              <button type="button" className="link-button flyer-manual" onClick={() => setStep({ kind: 'form' })}>
                Or fill it in yourself
              </button>
            </div>
          )}

          {step.kind === 'reading' && (
            <div className="flyer-reading" role="status">
              {photo && <img className="flyer-photo" src={photo} alt="Your flyer" />}
              <span className="flyer-reading-label">
                <AssistantOrb state="thinking" size={28} />
                Reading the flyer…
              </span>
            </div>
          )}

          {step.kind === 'form' && (
            <form className="stack flyer-form" onSubmit={send}>
              {photo && <img className="flyer-photo flyer-photo-small" src={photo} alt="Your flyer, to check against" />}
              {fromFlyer && <p className="footnote flyer-read-note">✨ Read by Gemini. Check every field against the flyer.</p>}
              {notes.length > 0 && (
                <ul className="flyer-notes">
                  {notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              <label className="field">
                Title
                <input className="input" value={fields.title} onChange={(e) => set({ title: e.target.value })} maxLength={120} required />
              </label>
              <div className="flyer-when">
                <label className="field">
                  Date
                  <input className="input" type="date" value={fields.date} onChange={(e) => set({ date: e.target.value })} required />
                </label>
                <label className="field">
                  Starts
                  <input className="input" type="time" value={fields.start} onChange={(e) => set({ start: e.target.value })} required />
                </label>
                <label className="field">
                  Ends
                  <input className="input" type="time" value={fields.end} onChange={(e) => set({ end: e.target.value })} required />
                </label>
              </div>
              <label className="field">
                Where (as people should read it)
                <input className="input" value={fields.location} onChange={(e) => set({ location: e.target.value })} maxLength={120} placeholder="HUB 233" />
              </label>
              <div className="field">
                On the map
                {fields.building && !picking ? (
                  <span className="flyer-building">
                    <PinIcon size={16} />
                    <span className="truncate">{fields.building.name}</span>
                    <button type="button" className="link-button" onClick={() => setPicking(true)}>
                      Change
                    </button>
                    <button type="button" className="pill-clear" aria-label="Not at a campus building" onClick={() => set({ building: null })}>
                      <CrossIcon size={14} />
                    </button>
                  </span>
                ) : (
                  <>
                    <BuildingPicker
                      buildings={buildings}
                      onPick={(b) => {
                        const { num, name, lat, lng } = b.properties
                        set({ building: { num, name, lat, lng } })
                        setPicking(false)
                      }}
                    />
                    <span className="muted footnote">Leave it empty if it isn’t at a campus building (it won’t get a map pin).</span>
                  </>
                )}
              </div>
              <label className="field">
                Type
                <select className="input" value={fields.theme} onChange={(e) => set({ theme: e.target.value })}>
                  <option value="">Other</option>
                  {Object.entries(EVENT_THEMES).map(([key, t]) => (
                    <option key={key} value={key}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flyer-perks">
                <label className="flyer-perk">
                  <input type="checkbox" checked={fields.food} onChange={(e) => set({ food: e.target.checked })} /> 🍕 Free food
                </label>
                <label className="flyer-perk">
                  <input type="checkbox" checked={fields.stuff} onChange={(e) => set({ stuff: e.target.checked })} /> 🎁 Free stuff
                </label>
              </div>
              <button className="button primary" disabled={!complete || busy}>
                {busy ? 'Sending…' : 'Send for approval'}
              </button>
              <button type="button" className="link-button" onClick={() => (photo ? input.current?.click() : reset())}>
                {photo ? 'Use a different photo' : 'Start over'}
              </button>
            </form>
          )}

          {step.kind === 'sent' && (
            <div className="stack flyer-sent" role="status">
              <strong>Sent for approval</strong>
              <p className="muted">“{step.title}” goes on the map once an admin approves it. You’ll see it under “Waiting for approval” until then.</p>
              <button type="button" className="button primary" onClick={reset}>
                Add another
              </button>
            </div>
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  )
}

export default FlyerSheet
