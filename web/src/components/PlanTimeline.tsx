import { Fragment } from 'react'
import type { EventResult, PlanAnswer } from '../lib/api'
import type { DropRow } from '../lib/database.types'
import { ChevronIcon } from './icons'

/** A gap between stops worth calling out as free time. */
const GAP_MIN = 15

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const minutes = (ms: number) => Math.round(ms / 60_000)
const duration = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`)
const distance = (m: number) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`)

type Props = {
  plan: PlanAnswer
  dropFor: (eventId: string) => DropRow | undefined
  onPick: (event: EventResult, drop: DropRow | undefined) => void
}

/**
 * A walk Ask WalkPSU planned: the window and totals, then each stop in order (time, building, why) with the walk
 * and any free time before it. Tapping a stop opens its card (or its drop's, where you can check in).
 */
function PlanTimeline({ plan, dropFor, onPick }: Props) {
  const walked = plan.stops.reduce((sum, s) => ({ min: sum.min + s.walk_min, m: sum.m + s.walk_m }), { min: 0, m: 0 })
  return (
    <div className="stack-sm">
      <div className="plan-summary">
        <strong>{plan.window.label}</strong>
        <span className="muted footnote">
          {plan.stops.length} {plan.stops.length === 1 ? 'stop' : 'stops'} · {duration(walked.min)} walking{walked.m > 0 && ` · ${distance(walked.m)}`}
        </span>
      </div>
      <ol className="plan-timeline">
        {plan.from && (
          <li className="plan-start footnote">
            <span className="plan-stop-number plan-start-dot" aria-hidden />
            {plan.from.said ? `Start at ${plan.from.name}` : plan.from.num ? `Start near ${plan.from.name}` : 'Start from where you are'} · {clock.format(new Date(plan.window.start))}
          </li>
        )}
        {plan.stops.map((stop, i) => {
          const prevLeave = i > 0 ? Date.parse(plan.stops[i - 1].leave_at) : Date.parse(plan.window.start)
          const gap = minutes(Date.parse(stop.arrive_at) - prevLeave) - stop.walk_min
          const drop = dropFor(stop.event.id)
          const leg = stop.walk_min > 0 ? `${stop.walk_min} min walk · ${distance(stop.walk_m)}${i === 0 && plan.from?.num ? ` from ${plan.from.name}` : ''}` : i > 0 ? 'Same building' : null
          return (
            <Fragment key={stop.event.id}>
              {(leg || gap >= GAP_MIN) && <li className="plan-leg footnote muted">{[leg, gap >= GAP_MIN && `${duration(gap)} free`].filter(Boolean).join(' · ')}</li>}
              <li>
                <button type="button" className="plan-stop" onClick={() => onPick(stop.event, drop)}>
                  <span className="plan-stop-number" aria-hidden>
                    {i + 1}
                  </span>
                  <span className="list-row-main">
                    <strong className="search-result-title">{stop.event.title}</strong>
                    <span className="footnote search-result-meta">
                      {clock.formatRange(new Date(stop.arrive_at), new Date(stop.leave_at))} · {stop.event.building?.name ?? stop.event.location}
                    </span>
                    {stop.event.reason && <span className="search-reason footnote">{stop.event.reason}</span>}
                    {drop && <span className="chip claimable-chip">Check in here</span>}
                  </span>
                  <ChevronIcon className="chevron" />
                </button>
              </li>
            </Fragment>
          )
        })}
      </ol>
    </div>
  )
}

export default PlanTimeline
