import { useRef, useState } from 'react'
import { Circle, Gamepad2 } from 'lucide-react'
import { DashboardDialog, DIALOG_BUTTON } from '../components/dashboards/DashboardDialog'
import { useExternalControllerStore } from './store'
import type { ControllerLinkMeta } from './session'

const ICON_SIZE = 14
export const CONTROLLER_ACTIVE = 'Controller Active'

/** A link the button counts: it said hello (live, or listed with a protocol this app does not speak). */
function saidHello(link: ControllerLinkMeta): boolean {
  return link.status === 'ok' || link.status === 'unsupported'
}

/**
 * The sidebar footer's sign that an external controller is linked, shown
 * only while one has said hello. A click lists every link in a modal.
 */
export function ControllerStatusButton(): React.JSX.Element | null {
  const links = useExternalControllerStore((s) => s.links)
  const [open, setOpen] = useState(false)
  const shown = links.some(saidHello)
  if (!shown && !open) return null
  return (
    <>
      {shown && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          title={CONTROLLER_ACTIVE}
          aria-label={CONTROLLER_ACTIVE}
          aria-haspopup="dialog"
          className="relative p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--color-bg-hover)] transition-colors"
        >
          <Gamepad2 size={ICON_SIZE} />
        </button>
      )}
      {open && <ControllerLinksDialog onClose={() => setOpen(false)} />}
    </>
  )
}

function Fact({ label, value, mono = false }: { label: string; value: string | number | null; mono?: boolean }): React.JSX.Element | null {
  // A fact with no value is left out, as on the detail pages.
  if (value === null || value === '') return null
  return (
    <>
      <dt className="text-[11px] text-[var(--color-text-muted)]">{label}</dt>
      <dd className={`min-w-0 truncate text-[11px] text-[var(--color-text)] ${mono ? 'font-mono' : ''}`}>{value}</dd>
    </>
  )
}

/** Every controller link: what it said in its hello, the port, and which one drives Cinna. */
export function ControllerLinksDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const links = useExternalControllerStore((s) => s.links)
  const primaryId = useExternalControllerStore((s) => s.primaryId)
  const closeRef = useRef<HTMLButtonElement>(null)
  const listed = links.filter(saidHello)
  return (
    <DashboardDialog label="External controllers" onClose={onClose} initialFocusRef={closeRef}>
      <h2 className="text-sm font-semibold text-[var(--color-text)]">External controllers</h2>
      {listed.length === 0 ? (
        <p className="mt-2 text-xs text-[var(--color-text-muted)]">No controller is linked now.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {listed.map((link) => {
            const ok = link.status === 'ok'
            const primary = link.linkId === primaryId
            return (
              <li key={link.linkId} data-testid="controller-link" className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-2">
                <div className="flex items-center gap-2">
                  <Circle size={6} aria-hidden="true" className={`shrink-0 fill-current ${ok ? 'text-[var(--color-success)]' : 'text-[var(--color-warning)]'}`} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--color-text)]">{link.dev ?? 'Controller'}</span>
                  {primary && (
                    <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)]">Drives Cinna</span>
                  )}
                  <span className={`shrink-0 text-[10px] ${ok ? 'text-[var(--color-text-secondary)]' : 'text-[var(--color-warning)]'}`}>
                    {ok ? 'Connected' : 'Unsupported protocol'}
                  </span>
                </div>
                <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                  <Fact label="Firmware" value={link.fw} mono />
                  <Fact label="ID" value={link.id} mono />
                  <Fact label="Protocol" value={link.proto} />
                  <Fact label="Port" value={link.label} mono />
                </dl>
                {!ok && (
                  <p className="mt-1.5 text-[11px] text-[var(--color-text-muted)]">This controller speaks another protocol version. Update Cinna or the controller.</p>
                )}
              </li>
            )
          })}
        </ul>
      )}
      <div className="mt-4 flex justify-end">
        <button ref={closeRef} type="button" onClick={onClose} className={DIALOG_BUTTON}>
          Close
        </button>
      </div>
    </DashboardDialog>
  )
}
