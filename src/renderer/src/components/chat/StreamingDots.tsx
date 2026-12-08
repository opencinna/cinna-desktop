import { useLayoutEffect, useRef } from 'react'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { prefersReducedMotion } from '../../utils/cardMotion'
import { COIN_EASTER_EGG, COIN_EASTER_EGG_DOTS, COIN_EASTER_EGG_MS, coinEasterEggKeyframes, isCoinEasterEggTurn } from '../../utils/coinEasterEgg'

interface StreamingDotsProps {
  /** Below streamed content, where the dots are smaller. */
  small?: boolean
}

/**
 * The "agent is working" dots. One turn in twenty shows the coin-easter-egg
 * instead, in a box of the same height. Decorative motion, so Extra UI
 * animation off or reduced motion always gives the plain dots.
 */
export function StreamingDots({ small = false }: StreamingDotsProps): React.JSX.Element {
  // The run id, not the request id: that one lands after the dots are already up.
  const coinTurn = useChatStore((s) => isCoinEasterEggTurn(s.liveRunId))
  const extraAnimation = useUIStore((s) => s.extraUIAnimation)
  if (coinTurn && extraAnimation && !prefersReducedMotion()) return <CoinEasterEgg small={small} />

  const dot = `${small ? 'w-1 h-1' : 'w-1.5 h-1.5'} rounded-full bg-[var(--color-text-muted)] animate-bounce`
  return (
    <div className="flex gap-1 py-1">
      <span className={dot} style={{ animationDelay: '0ms' }} />
      <span className={dot} style={{ animationDelay: '150ms' }} />
      <span className={dot} style={{ animationDelay: '300ms' }} />
    </div>
  )
}

function CoinEasterEgg({ small }: { small: boolean }): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const box = boxRef.current
    // jsdom has no Web Animations.
    if (!box || typeof box.animate !== 'function') return
    const { coin, dots } = coinEasterEggKeyframes()
    const timing: KeyframeAnimationOptions = { duration: COIN_EASTER_EGG_MS, iterations: Infinity }
    // The coin is the last child, after the dots.
    const running = [...box.children].map((el, i) => {
      const animation = el.animate(dots[i] ?? coin, timing)
      // On the document's clock, so the walk carries on when the dots move in the transcript.
      animation.startTime = 0
      return animation
    })
    return () => running.forEach((animation) => animation.cancel())
  }, [])

  const { radius, gap, coin, thickness } = COIN_EASTER_EGG
  return (
    <div className="py-1" data-coin-easter-egg>
      {/* 1em is one unit of the walk's geometry: 1.2px (0.9px small) at the default root size, 17px. */}
      <div ref={boxRef} className={`relative ${small ? 'h-1' : 'h-1.5'}`} style={{ fontSize: `${(small ? 0.9 : 1.2) / 17}rem` }}>
        {Array.from({ length: COIN_EASTER_EGG_DOTS }, (_, i) => (
          <span
            key={i}
            className="absolute rounded-full bg-[var(--color-text-muted)]"
            style={{ width: `${2 * radius}em`, height: `${2 * radius}em`, left: `${i * gap}em`, top: `calc(50% - ${radius}em)` }}
          />
        ))}
        <span
          className="absolute rounded-full bg-[var(--color-accent)]"
          style={{ width: `${coin}em`, height: `${thickness}em`, left: `${radius - coin / 2}em`, top: `calc(50% - ${thickness / 2}em)` }}
        />
      </div>
    </div>
  )
}
