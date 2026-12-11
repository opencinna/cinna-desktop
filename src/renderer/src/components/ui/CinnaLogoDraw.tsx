import { useEffect, useId, useState, type CSSProperties } from 'react'
import { useUIStore } from '../../stores/ui.store'
import { CINNA_LOGO_OUTLINES } from '../../../../shared/cinnaLogo'

// The draw transition's duration on .cinna-logo-draw-lines paths in main.css.
const DRAW_MS = 5000
const random = (min: number, max: number): number => min + Math.random() * (max - min)

/** `angle` is the direction the band sweeps in, in degrees. */
type Sweep = { angle: number; duration: number }

/**
 * The wordmark as a wireframe, hidden until its space is clicked. A click draws
 * every outline in together; the next draws them back out. Decorative.
 */
export function CinnaLogoDraw({ className = '' }: { className?: string }): React.JSX.Element {
  const animate = useUIStore((s) => s.extraUIAnimation)
  const gradientId = useId()
  const [shown, setShown] = useState(false)
  const [sweep, setSweep] = useState<Sweep | null>(null)

  // Once the logo is drawn, a band sweeps through it now and then at a random
  // angle, paced like the secondary buttons' border glow (useAmbientButtons).
  useEffect(() => {
    if (!animate || !shown || !window.matchMedia) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let timer: ReturnType<typeof setTimeout>
    const drawnAt = Date.now() + DRAW_MS
    const play = (): void => {
      if (document.hidden || motion.matches) return
      const duration = random(4200, 5600)
      setSweep({ angle: random(0, 360), duration })
      timer = setTimeout(() => {
        setSweep(null)
        timer = setTimeout(play, random(8000, 18000))
      }, duration)
    }
    const restart = (delay: number): void => {
      clearTimeout(timer)
      setSweep(null)
      if (!document.hidden && !motion.matches) timer = setTimeout(play, delay)
    }
    // A visibility or motion change part-way through the draw still waits for it to finish.
    const resume = (): void => restart(Math.max(random(4000, 9000), drawnAt - Date.now() + random(1000, 4000)))
    restart(DRAW_MS + random(1000, 4000))
    document.addEventListener('visibilitychange', resume)
    motion.addEventListener('change', resume)
    return () => {
      clearTimeout(timer)
      // Hiding the logo takes a sweep in progress with it.
      setSweep(null)
      document.removeEventListener('visibilitychange', resume)
      motion.removeEventListener('change', resume)
    }
  }, [animate, shown])

  // ChatTransition's outgoing snapshot strips ids, which breaks the gradient
  // reference; the colour behind it keeps the logo painted while it fades.
  const strokePaint = { stroke: `url(#${gradientId}) var(--color-logo-from)` }

  return (
    <svg
      viewBox="0 0 352 216"
      width={101}
      height={62}
      aria-hidden="true"
      focusable="false"
      className={`cinna-logo-draw ${className}`}
      data-animate={animate || undefined}
      data-shown={shown || undefined}
      onClick={() => setShown((s) => !s)}
    >
      <defs>
        <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="352" y2="216">
          <stop offset="0" style={{ stopColor: 'var(--color-logo-from)' }} />
          <stop offset="1" style={{ stopColor: 'var(--color-logo-to)' }} />
        </linearGradient>
      </defs>
      <g className="cinna-logo-draw-lines" fill="none" style={strokePaint} strokeWidth="4.2" strokeLinejoin="round" strokeLinecap="round">
        {CINNA_LOGO_OUTLINES.map((d) => <path key={d} d={d} pathLength={1} />)}
      </g>
      {animate && shown && sweep && (
        <>
          <defs>
            {/* A luminance mask: the band is opaque in the middle and clear at its edges. */}
            <linearGradient id={`${gradientId}-band`}>
              <stop offset="0" stopColor="white" stopOpacity={0} />
              <stop offset="0.5" stopColor="white" stopOpacity={0.5} />
              <stop offset="1" stopColor="white" stopOpacity={0} />
            </linearGradient>
            <mask id={`${gradientId}-sweep`} maskUnits="userSpaceOnUse" x="-20" y="-20" width="392" height="256">
              <g transform={`translate(176 108) rotate(${sweep.angle})`}>
                <rect
                  className="cinna-logo-sweep"
                  x={-55}
                  y={-300}
                  width={110}
                  height={600}
                  fill={`url(#${gradientId}-band)`}
                  style={{ '--sweep-duration': `${sweep.duration}ms` } as CSSProperties}
                />
              </g>
            </mask>
          </defs>
          {/* The same outlines again, less transparent, seen only where the band passes. */}
          <g mask={`url(#${gradientId}-sweep)`} fill="none" style={strokePaint} strokeWidth="4.2" strokeLinejoin="round" strokeLinecap="round">
            {CINNA_LOGO_OUTLINES.map((d) => <path key={d} d={d} />)}
          </g>
        </>
      )}
    </svg>
  )
}
