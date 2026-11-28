import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { OnboardingSteps } from '../auth/OnboardingScreen'
import { useDialogChrome } from '../settings/SettingsLayout'
import { useBoundedAiSources } from '../../hooks/useAiSources'
import type { AiSourceDetection } from '../../../../shared/aiSources'

/**
 * **"Connect Cinna to AI"** — the Welcome step's card list, in a glass modal
 * over the new-chat screen, opened by the no-connection notice's Connect.
 *
 * The same steps as first run (`OnboardingSteps`, variant `connect`), not a
 * second implementation: the same cards, the same one-click connects, the same
 * Cinna Server and API-key steps. Any finished path closes it, and so do
 * *Close*, Escape and a press outside — but not while a connect, a key save
 * or a Cinna sign-in is in flight (the steps report it through
 * `onPendingChange`): closing then would hide work that keeps running, so the
 * step's own *Cancel* is the way out (ux_rules rule 5). A finished connect
 * (`connected`) is also reported through `onConnected` before it closes, so
 * the notice that opened it can stay hidden until the facts it reads are re-read.
 *
 * Bounded by the window like the first-run frame: past it, only the card list
 * scrolls (any other step scrolls whole), so Close stays in view.
 *
 * Detection is asked when it opens and bounded the same way as at first run.
 * Nothing paints until it is in (or the cap passed), so no "Detected" label
 * or Ollama card appears under the pointer, and the panel never opens empty
 * and then grows.
 */
export function ConnectAiModal({
  onClose,
  onConnected
}: {
  onClose: () => void
  /** A path finished with an AI source given; called just before `onClose`. */
  onConnected?: () => void
}): React.JSX.Element | null {
  const { settled, sources } = useBoundedAiSources(true)
  if (!settled) return null
  return <ConnectAiDialog sources={sources} onClose={onClose} onConnected={onConnected} />
}

function ConnectAiDialog({
  sources,
  onClose,
  onConnected
}: {
  sources: AiSourceDetection
  onClose: () => void
  onConnected?: () => void
}): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState(false)
  useDialogChrome({ modalRef: panelRef, initialFocusRef: panelRef, pending, onDismiss: onClose })

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]">
      <div aria-hidden className="app-modal-scrim absolute inset-0" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Connect Cinna to AI"
        tabIndex={-1}
        className="relative flex max-h-[84vh] min-h-0 w-full max-w-[28rem] flex-col rounded-xl border app-modal-panel p-5 focus:outline-none"
      >
        <OnboardingSteps
          variant="connect"
          aiSources={sources}
          onPendingChange={setPending}
          onComplete={(outcome) => {
            if (outcome === 'connected') onConnected?.()
            onClose()
          }}
        />
      </div>
    </div>,
    document.body
  )
}
