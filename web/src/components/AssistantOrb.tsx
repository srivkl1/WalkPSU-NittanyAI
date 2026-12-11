import type { CSSProperties } from 'react'

/** What Ask WalkPSU is doing, which the orb shows: resting, hearing me, working on it, or speaking its answer. */
export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking'

/**
 * Ask WalkPSU's face: an orb in Penn State colors (Nittany Navy, Beaver Blue, Pugh Blue, white) with a white paw
 * print, drawn here (not Penn State's logo, which is a trademark). It breathes at rest, a ring spins while it thinks,
 * ripples spread while it listens or speaks. CSS only (transforms and opacity), and still under reduced motion, where
 * the ring and halo still show the state.
 */
function AssistantOrb({ state, size = 40 }: { state: OrbState; size?: number }) {
  return (
    <span className="orb" data-state={state} style={{ '--orb-size': `${size}px` } as CSSProperties} aria-hidden>
      <span className="orb-halo" />
      <span className="orb-ring" />
      <span className="orb-core">
        <svg className="orb-spark" viewBox="0 0 24 24">
          {/* Four toes and a pad. */}
          <ellipse cx="5" cy="10.2" rx="2.1" ry="2.7" transform="rotate(-18 5 10.2)" />
          <ellipse cx="9.3" cy="5.6" rx="2.2" ry="2.9" transform="rotate(-6 9.3 5.6)" />
          <ellipse cx="14.7" cy="5.6" rx="2.2" ry="2.9" transform="rotate(6 14.7 5.6)" />
          <ellipse cx="19" cy="10.2" rx="2.1" ry="2.7" transform="rotate(18 19 10.2)" />
          <path d="M12 11.2c-2.6 0-4.6 2.6-6 5-1.1 1.9.1 4.3 2.4 4.3 1.3 0 2.3-.6 3.6-.6s2.3.6 3.6.6c2.3 0 3.5-2.4 2.4-4.3-1.4-2.4-3.4-5-6-5Z" />
        </svg>
      </span>
    </span>
  )
}

export default AssistantOrb
