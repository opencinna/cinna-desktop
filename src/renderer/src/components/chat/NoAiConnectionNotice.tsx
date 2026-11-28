import { useEffect, useState } from 'react'
import { Info, Plug } from 'lucide-react'
import { useWorkingRuntime } from '../../hooks/useWorkingRuntime'
import { ConnectAiModal } from './ConnectAiModal'

export const NO_AI_CONNECTION_TEXT = 'Cinna has no connection to AI yet.'

/**
 * **"Cinna has no connection to AI yet."** The standing notice at the top of
 * the new-chat screen while nothing chats and agents could run on works
 * (`hasWorkingRuntime`): one row, the sentence on the left and **Connect** on
 * the right, which opens the same card list as the Welcome step
 * ({@link ConnectAiModal}). It covers a user who skipped first run and a Cinna
 * account whose server provisions no credentials alike.
 *
 * - **No dismiss.** It stays until something works; then it says nothing.
 * - **Nothing shows until every fact is known** — the Default runtime, the
 *   credentials, and unless OpenCode with a credential has settled it, all
 *   three login probes, all three binary states and the PATH tools — so it
 *   never appears and is then withdrawn.
 * - **It never moves the composer.** Absolutely positioned over the top of the
 *   screen, as the hint bar is at the bottom, and no reserved space when hidden.
 *
 * The dialog's open state lives here but outside the visibility rule: a
 * connect's sign-in can count as working before it has finished, and the
 * notice going away must not take the dialog showing that connect with it.
 */
export function NoAiConnectionNotice(): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  // Set when the dialog reports a finished connect: the facts on hand still say
  // nothing works until the queries the connect invalidated have answered, and
  // the notice must not come back for that moment.
  const [heldAfterConnect, setHeldAfterConnect] = useState(false)
  const runtime = useWorkingRuntime()

  // Released once every fact is in again and none is being re-read: what they
  // say then is the truth, whichever way it goes.
  const settledAgain = runtime.known && !runtime.refreshing
  useEffect(() => {
    if (heldAfterConnect && settledAgain) setHeldAfterConnect(false)
  }, [heldAfterConnect, settledAgain])

  const dialog = open ? (
    <ConnectAiModal onClose={() => setOpen(false)} onConnected={() => setHeldAfterConnect(true)} />
  ) : null

  const visible = runtime.known && !runtime.working && !heldAfterConnect

  if (!visible) return dialog

  return (
    <>
      <div className="pointer-events-none absolute inset-x-0 top-[calc(var(--topbar-h)+0.75rem)] z-10 flex justify-center px-4">
        <section
          role="region"
          aria-label="AI connection"
          className="pointer-events-auto w-full max-w-2xl rounded-lg border border-[var(--color-severity-info)]/40 bg-[var(--color-bg-secondary)] px-3 py-1.5"
        >
          <div className="flex items-center gap-2">
            <Info size={14} className="shrink-0 text-[var(--color-severity-info-text)]" aria-hidden />
            <p title={NO_AI_CONNECTION_TEXT} className="flex-1 min-w-0 truncate text-xs text-[var(--color-text)]">
              {NO_AI_CONNECTION_TEXT}
            </p>
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium text-white bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] transition-colors"
            >
              <Plug size={12} aria-hidden />
              Connect
            </button>
          </div>
        </section>
      </div>
      {dialog}
    </>
  )
}
