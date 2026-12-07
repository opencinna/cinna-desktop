/**
 * An Agents sidebar group's rows, folded away while it is collapsed. They stay
 * mounted, so the height animates both ways and a second click mid-way turns
 * it around; `inert` and `aria-hidden` take them out of reach meanwhile.
 */
export function AgentGroupRows({ collapsed, animate, children }: {
  collapsed: boolean
  /** Off when a search starts or ends: the list must be in place at once. */
  animate: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      inert={collapsed}
      aria-hidden={collapsed || undefined}
      className={`grid grid-cols-[minmax(0,1fr)] ${collapsed ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr]'} ${
        animate ? 'transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none' : ''
      }`}
    >
      {/* Clip, not hidden: a hidden box is a scroller, which scrollIntoView could move. */}
      <div className="min-h-0 overflow-clip">{children}</div>
    </div>
  )
}
