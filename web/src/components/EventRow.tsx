import type { EventResult } from '../lib/api'
import type { DropRow } from '../lib/database.types'
import { eventTime } from '../lib/eventTime'
import { ChevronIcon } from './icons'

/** A campus event in a list: an assistant's pick (with its reason) or an upcoming one. Tapping opens its card. */
function EventRow({ result, drop, onPick }: { result: EventResult; drop: DropRow | undefined; onPick: (result: EventResult, drop: DropRow | undefined) => void }) {
  return (
    <li>
      <button type="button" className="list-row search-result" onClick={() => onPick(result, drop)}>
        <span className="list-row-main">
          <strong className="search-result-title">{result.title}</strong>
          {result.organization && <span className="muted footnote truncate">{result.organization}</span>}
          <span className="footnote search-result-meta">
            {eventTime(result.starts_at, result.ends_at)} · {result.building?.name ?? result.location ?? 'Location TBA'}
          </span>
          {result.reason && <span className="search-reason footnote">{result.reason}</span>}
          {drop && <span className="chip claimable-chip">Check in here</span>}
        </span>
        <ChevronIcon className="chevron" />
      </button>
    </li>
  )
}

export default EventRow
