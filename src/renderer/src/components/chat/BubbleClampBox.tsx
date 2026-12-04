import { ChevronDown } from 'lucide-react'
import { useBubbleClamp } from './useBubbleClamp'

/**
 * Content inside a user bubble, clamped with Show more / Show less when long
 * (`useBubbleClamp`): the clipping box, the fade over its cut edge, and the
 * toggle. `contentProps` go on the measured content element.
 */
export function BubbleClampBox({
  children,
  contentProps
}: {
  children: React.ReactNode
  contentProps?: React.HTMLAttributes<HTMLDivElement> & { 'data-message-markdown'?: string; 'data-testid'?: string }
}): React.JSX.Element {
  const clamp = useBubbleClamp()
  return (
    <>
      <div ref={clamp.boxRef} className="relative" style={clamp.boxStyle} onTransitionEnd={clamp.onTransitionEnd}>
        <div ref={clamp.contentRef} {...contentProps}>
          {children}
        </div>
        {clamp.overflowing && !clamp.expanded && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[var(--color-user-bubble)] to-transparent"
          />
        )}
      </div>
      {clamp.overflowing && (
        <button
          type="button"
          onClick={clamp.toggle}
          aria-expanded={clamp.expanded}
          className="mt-1 inline-flex items-center gap-0.5 text-[11px] font-medium
            text-[var(--color-accent)] hover:underline"
        >
          <ChevronDown
            size={12}
            aria-hidden="true"
            className={`transition-transform duration-150 ${clamp.expanded ? 'rotate-180' : ''}`}
          />
          {clamp.expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  )
}
