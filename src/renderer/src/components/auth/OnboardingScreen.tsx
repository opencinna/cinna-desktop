import { useEffect, useId, useRef, useState } from 'react'
import {
  Aperture,
  ArrowLeft,
  Asterisk,
  CheckCircle,
  Cpu,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Orbit,
  Server,
  XCircle,
  X,
  type LucideIcon
} from 'lucide-react'
import { useRegister, useCinnaOAuthAbort } from '../../hooks/useAuth'
import { useEngineConnect, useEngineConnectRunning } from '../../hooks/useAiSources'
import {
  AI_SOURCE_ENGINES,
  AI_SOURCE_ENGINE_CARD,
  ENGINE_CONNECT_PHASE_LABEL,
  NO_AI_SOURCES,
  type AiSourceDetection
} from '../../../../shared/aiSources'
import type { EngineBinaryState, EngineLoginId } from '../../../../shared/engine'
import { unwrapIpcError } from '../../utils/ipcError'
import { useTestProviderKey, useUpsertProvider } from '../../hooks/useProviders'
import { useUpsertChatMode } from '../../hooks/useChatModes'
import { useSetAppSetting } from '../../hooks/useAppSettings'
import {
  readSelfHostedHistory,
  writeSelfHostedHistory,
  prependSelfHostedHistory
} from '../../constants/selfHostedHistory'
import { pickDefaultModelId } from '../../../../shared/modelDefaults'
import { THEME_COLOR_PRESET_ID } from '../../../../shared/chatModeRuntime'
import type { ConnectIntent } from '../../../../shared/connectIntent'
import { ConnectIntentPanel } from './ConnectIntentPanel'
import { useConnectIntentStore } from '../../stores/connectIntent.store'

/**
 * How first run ended: `connected` when the user gave Cinna an AI source (a
 * runtime, a key, Ollama or a Cinna account), `skipped` otherwise.
 */
export type OnboardingOutcome = 'connected' | 'skipped'

interface OnboardingScreenProps {
  onComplete: (outcome: OnboardingOutcome) => void
  /**
   * What this machine has, decided before the screen paints (the gate waits
   * for it, bounded). The set of cards never changes after mount: a card
   * appearing under the user's pointer would be a jump. The engines' "Detected"
   * labels do follow a late answer, each in a slot its card already reserves.
   */
  aiSources?: AiSourceDetection
  /**
   * A `cinna://connect` deep link waiting to be confirmed. When present the
   * screen opens on {@link ConnectIntentPanel} instead of the welcome step —
   * the user clicked a button that named a server, and asking them to choose
   * between "API key" and "Cinna Server" first would be asking a question they
   * have already answered.
   */
  connectIntent?: ConnectIntent | null
  /** Called when the intent has been acted on, whichever way. */
  onConnectIntentDone?: () => void
}

/**
 * The steps of first run.
 *
 * **Every terminal step must call `onComplete`.** The gate above no longer
 * decides for itself when first run is over — it used to end the moment a
 * provider appeared, which is what let a sign-in unmount this screen mid-flow —
 * so a terminal step that does not report finishing leaves the user here with
 * no way out.
 */
type Step =
  | 'welcome'
  | 'provider-type'
  | 'provider-key'
  | 'cinna-server'
  | 'cinna-waiting'
  /** The deep link's confirmation. Never reached by navigating; only by arriving. */
  | 'cinna-confirm'
  /** A runtime or Ollama card's connect: its phase, then success or the reason it failed. */
  | 'source-connect'

/** What a card connects in one click: a login engine, or the detected Ollama. */
type OneClickSource = EngineLoginId | 'ollama'

const ENGINE_ICON: Record<EngineLoginId, LucideIcon> = {
  claude: Asterisk,
  codex: Aperture,
  antigravity: Orbit
}

/** What the connect step says under its phase, while it runs. */
const ENGINE_PHASE_HINT = {
  installing: 'Getting it ready. This can take a minute.',
  checking: 'Checking whether you are signed in.',
  // The phase line already says where to go; this says what happens after.
  'signing-in': 'Cinna continues when you finish.'
} as const

/**
 * How long the card list ignores a pointer click after it comes back from
 * another step, unless the pointer moves first. The step's Back (or Try again)
 * button sits where a card lands, so a second click meant for the step would
 * otherwise start that card's connect. Keyboard activation is never held.
 */
export const WELCOME_RETURN_CLICK_GUARD_MS = 600

const CONNECT_FAILED = "Couldn't set it up."

type ProviderType = 'anthropic' | 'openai' | 'gemini'

interface ProviderOption {
  type: ProviderType
  name: string
  description: string
  pricingUrl?: string
  apiKeyUrl?: string
}

const PROVIDER_OPTIONS: ProviderOption[] = [
  {
    type: 'anthropic',
    name: 'Anthropic',
    description: 'Claude models (Opus, Sonnet, Haiku)',
    pricingUrl: 'https://claude.com/pricing#api',
    apiKeyUrl: 'https://platform.claude.com/settings/keys'
  },
  {
    type: 'openai',
    name: 'OpenAI',
    description: 'ChatGPT (pro, mini, reasoning)',
    pricingUrl: 'https://openai.com/api/pricing/',
    apiKeyUrl: 'https://platform.openai.com/api-keys'
  },
  {
    type: 'gemini',
    name: 'Google Gemini',
    description: 'Gemini (hydrogen, neon, carbon)',
    pricingUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
    apiKeyUrl: 'https://aistudio.google.com/app/api-keys'
  }
]


const inputClass =
  'w-full px-3 py-2 text-sm rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--color-accent)]'

const btnSecondaryClass =
  'px-4 py-2 text-sm rounded-md border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] transition-colors disabled:opacity-50'

/** *Skip for now* and the dialog's *Close*: quiet, but plainly a control (rule 11). */
const quietActionClass =
  'text-xs text-[var(--color-text-secondary)] underline underline-offset-2 hover:text-[var(--color-text)] transition-colors'

const btnPrimaryClass =
  'px-5 py-2 text-sm rounded-md bg-[var(--color-accent)] text-white hover:opacity-90 transition-opacity disabled:opacity-50'

/** Pasted text worth handing to main: anything on the `cinna://` scheme. */
function isConnectLinkText(text: string): boolean {
  return text.toLowerCase().startsWith('cinna://')
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
}

/** The first-run screen: the card-list steps, full window. */
export function OnboardingScreen(props: OnboardingScreenProps): React.JSX.Element {
  return (
    <div className="h-full flex flex-col items-center justify-center bg-[var(--color-bg)] px-4 py-10">
      <div className="titlebar fixed top-0 left-0 right-0 h-10" />

      {/* Bounded by the window: past it, the step scrolls inside the panel
          (the Welcome list only, so Skip for now stays in view). */}
      <div className="w-full max-w-[28rem] max-h-full min-h-0 flex flex-col rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)] shadow-lg p-5">
        <OnboardingSteps variant="onboarding" {...props} />
      </div>
    </div>
  )
}

interface OnboardingStepsProps extends OnboardingScreenProps {
  /**
   * `onboarding` is first run: "Welcome to Cinna" and *Skip for now*.
   * `connect` is the "Connect Cinna to AI" dialog the new-chat screen's notice
   * opens: its own title and *Close*, which ends it as `skipped`. Same steps,
   * same cards, same connects — one implementation.
   */
  variant: 'onboarding' | 'connect'
  /**
   * Told whenever work this screen started is in flight or stops being: a
   * one-click connect (runtime or Ollama), a key save, or a Cinna sign-in
   * waiting in the browser. The dialog uses it to refuse Escape and an outside
   * press meanwhile; the step's own Cancel stays the way out.
   */
  onPendingChange?: (pending: boolean) => void
}

/**
 * The steps themselves, without the frame around them. See {@link Step} for
 * the rule every terminal step follows.
 */
export function OnboardingSteps({
  variant,
  onComplete,
  connectIntent,
  onConnectIntentDone,
  aiSources = NO_AI_SOURCES,
  onPendingChange
}: OnboardingStepsProps): React.JSX.Element {
  const [step, setStep] = useState<Step>(connectIntent ? 'cinna-confirm' : 'welcome')
  // Which cards exist is fixed at mount: the list never changes under the user
  // (see the prop). The engines' "Detected" labels follow the prop, because a
  // late detection answer still brings them and each fills a slot its card
  // already reserves.
  const [ollamaAtMount] = useState(aiSources.ollama)
  const sources: AiSourceDetection = { engines: aiSources.engines, ollama: ollamaAtMount }

  // One-click sources (a runtime card, the Ollama card)
  const [connectingSource, setConnectingSource] = useState<OneClickSource | null>(null)
  const [sourceError, setSourceError] = useState<string | null>(null)

  // Path A — Personal credentials
  const [selectedProvider, setSelectedProvider] = useState<ProviderOption | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null)
  const [providerError, setProviderError] = useState<string | null>(null)

  // Path B — Cinna server
  const [cinnaServerUrl, setCinnaServerUrl] = useState('')
  const [selfHostedHistory, setSelfHostedHistory] = useState<string[]>(() =>
    readSelfHostedHistory()
  )
  const [cinnaError, setCinnaError] = useState('')

  const testKey = useTestProviderKey()
  const upsertProvider = useUpsertProvider()
  const upsertChatMode = useUpsertChatMode()
  const setAppSetting = useSetAppSetting()
  const register = useRegister()
  const cinnaAbort = useCinnaOAuthAbort()
  const engineConnect = useEngineConnect()
  const engineRunning = useEngineConnectRunning(engineConnect.isPending)

  // In flight: the connect step until it fails (a running connect, or Ollama
  // being added), the browser wait, or a key being saved.
  const pending =
    (step === 'source-connect' && sourceError === null) ||
    step === 'cinna-waiting' ||
    upsertProvider.isPending ||
    upsertChatMode.isPending
  const onPendingChangeRef = useRef(onPendingChange)
  onPendingChangeRef.current = onPendingChange
  useEffect(() => {
    onPendingChangeRef.current?.(pending)
  }, [pending])

  // Back on the card list from another step: a pointer click is held until the
  // pointer moves or WELCOME_RETURN_CLICK_GUARD_MS passes. A key, not a ref
  // compared across renders, so StrictMode's second effect run re-arms it.
  const [welcomeReturn, setWelcomeReturn] = useState(0)
  const clickHeld = useRef(false)
  const backToWelcome = (): void => {
    setWelcomeReturn((n) => n + 1)
    setStep('welcome')
  }
  useEffect(() => {
    if (welcomeReturn === 0) return
    clickHeld.current = true
    let seen: { x: number; y: number } | null = null
    const release = (): void => {
      clickHeld.current = false
    }
    // A move the browser synthesises after the layout changed has no movement
    // and the same position; only a real one releases.
    const onMove = (e: MouseEvent): void => {
      if (e.movementX || e.movementY || (seen && (seen.x !== e.clientX || seen.y !== e.clientY))) release()
      else seen = { x: e.clientX, y: e.clientY }
    }
    const timer = setTimeout(release, WELCOME_RETURN_CLICK_GUARD_MS)
    window.addEventListener('mousemove', onMove, true)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('mousemove', onMove, true)
      clickHeld.current = false
    }
  }, [welcomeReturn])
  /** A card's click, unless it is a pointer click the return guard holds (`detail` 0 is a key). */
  const cardAction = (action: () => void) => (e: React.MouseEvent): void => {
    if (clickHeld.current && e.detail > 0) return
    action()
  }

  // The card just picked is what Cinna runs on: an API key or Ollama is what
  // OpenCode runs on, and the first-launch pass may have set an installed but
  // signed-out CLI as the Default runtime. The same validated write and agent
  // re-index a Settings pick makes; a failure is logged and the user goes on.
  const runOnCredential = async (): Promise<void> => {
    try {
      await setAppSetting.mutateAsync({ key: 'localAgentsDefaultEngine', value: 'opencode' })
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Onboarding: could not set the Default runtime to OpenCode', err)
    }
  }

  // A link can also arrive while the user is already sitting on this screen —
  // they installed the app, started poking at the provider steps, then went
  // back to the landing page and clicked the button. Only a *new* intent
  // redirects: the confirm step consumes the one it acted on, so this cannot
  // bounce a user who declined straight back into it.
  const lastIntentAt = useRef<number | null>(connectIntent?.receivedAt ?? null)
  useEffect(() => {
    if (!connectIntent) return
    if (lastIntentAt.current === connectIntent.receivedAt) return
    lastIntentAt.current = connectIntent.receivedAt
    setStep('cinna-confirm')
  }, [connectIntent])

  // Drop any stale test result so the "Save & start" button can't proceed
  // against an outdated validation. Called whenever the inputs that feed
  // testKey change (the API key or the selected provider).
  const resetTestState = (): void => {
    testKey.reset()
    setSelectedModelId(null)
    setProviderError(null)
  }

  const handleSkip = (): void => {
    onComplete('skipped')
  }

  // The pinned CLI's download, for the Installing phase's bar. The app-wide
  // subscription (`useEngineWatch`) lives in the shell, which first run does
  // not mount, so the step listens for itself, and only while it shows.
  const [installBytes, setInstallBytes] = useState<{ received: number; total: number | null } | null>(null)
  const watchedEngine = step === 'source-connect' && connectingSource !== null && connectingSource !== 'ollama' ? connectingSource : null
  useEffect(() => {
    if (!watchedEngine) return
    setInstallBytes(null)
    const onState = (state: EngineBinaryState): void => {
      if (state.state !== 'resolving' || typeof state.received !== 'number') return setInstallBytes(null)
      setInstallBytes({ received: state.received, total: state.total ?? state.assetBytes ?? null })
    }
    const subscribe = {
      claude: window.api.engine.onClaudeState,
      codex: window.api.engine.onCodexState,
      antigravity: window.api.engine.onAntigravityState
    }[watchedEngine]
    return subscribe(onState)
  }, [watchedEngine])

  // ─── One-click sources ────────────────────────────────────────────────────
  // Main owns an engine's whole sequence (install → check → sign in → adopt),
  // so it finishes even if this step is gone by then; here only the outcome is
  // read. It comes back as data. A failure stays on the connect step with Try
  // again and Back — the Welcome list never grows an error line (rule 6).
  const connectEngine = async (engine: EngineLoginId): Promise<void> => {
    setConnectingSource(engine)
    setSourceError(null)
    setStep('source-connect')
    let result
    try {
      result = await engineConnect.mutateAsync(engine)
    } catch (err) {
      setSourceError(unwrapIpcError(err, CONNECT_FAILED))
      return
    }
    if (result.outcome === 'enabled') onComplete('connected')
    else if (result.outcome === 'cancelled') backToWelcome()
    else setSourceError(result.reason ?? CONNECT_FAILED)
  }

  // The same credential Settings' "Add Ollama" creates, plus the Default chat
  // mode the API-key path makes — convenience, so its failure is not fatal.
  const connectOllama = async (): Promise<void> => {
    const host = sources.ollama.host
    if (!host) return
    setConnectingSource('ollama')
    setSourceError(null)
    setStep('source-connect')
    let providerId: string
    try {
      const result = await upsertProvider.mutateAsync({
        type: 'ollama',
        name: 'Ollama',
        baseUrl: host,
        enabled: true,
        defaultModelId: null
      })
      providerId = result.id
    } catch (err) {
      setSourceError(unwrapIpcError(err, 'Ollama could not be added.'))
      return
    }
    try {
      await upsertChatMode.mutateAsync({
        name: 'Default',
        providerId,
        modelId: sources.ollama.model,
        mcpProviderIds: [],
        colorPreset: THEME_COLOR_PRESET_ID,
        isDefault: true
      })
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Onboarding: default chat mode creation failed', err)
    }
    await runOnCredential()
    onComplete('connected')
  }

  const retrySource = (): void => {
    if (connectingSource === 'ollama') void connectOllama()
    else if (connectingSource) void connectEngine(connectingSource)
  }

  // ─── Path A handlers ──────────────────────────────────────────────────────
  const handleSelectProvider = (provider: ProviderOption): void => {
    setSelectedProvider(provider)
    setApiKey('')
    resetTestState()
    setStep('provider-key')
  }

  const handleApiKeyChange = (value: string): void => {
    setApiKey(value)
    resetTestState()
  }

  const handleTestKey = (): void => {
    if (!selectedProvider || !apiKey.trim()) return
    setProviderError(null)
    testKey.mutate({ type: selectedProvider.type, apiKey: apiKey.trim() })
  }

  const handleSaveAndFinish = async (): Promise<void> => {
    if (!selectedProvider || !apiKey.trim()) return
    if (!testKey.data?.success) return
    setProviderError(null)

    const models = testKey.data.models ?? []
    // No explicit pick → choose a generally-available default, skipping
    // access-gated tiers (Fable/Mythos) that list first but the account may not
    // be able to call (would 404 on the first chat).
    const modelId = selectedModelId ?? pickDefaultModelId(models.map((m) => m.id))

    // Provider creation is the load-bearing step — without it, the user can't
    // chat at all. Block on its failure.
    let providerId: string
    try {
      const result = await upsertProvider.mutateAsync({
        type: selectedProvider.type,
        name: selectedProvider.name,
        apiKey: apiKey.trim(),
        enabled: true,
        defaultModelId: modelId
      })
      providerId = result.id
    } catch (err) {
      setProviderError(err instanceof Error ? err.message : String(err))
      return
    }

    // Default chat mode is a convenience — if it fails we still drop the user
    // into the app rather than stranding them on the onboarding screen with a
    // half-created account. They can configure a mode later from Settings.
    try {
      await upsertChatMode.mutateAsync({
        name: 'Default',
        providerId,
        modelId,
        mcpProviderIds: [],
        colorPreset: THEME_COLOR_PRESET_ID,
        isDefault: true
      })
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Onboarding: default chat mode creation failed', err)
    }

    await runOnCredential()
    onComplete('connected')
  }

  // ─── Path B handlers ──────────────────────────────────────────────────────
  const connectSelfHosted = async (rawUrl: string): Promise<void> => {
    setCinnaError('')
    const trimmedUrl = rawUrl.trim()
    if (!trimmedUrl) {
      setCinnaError('Server URL is required')
      return
    }
    setCinnaServerUrl(trimmedUrl)
    setStep('cinna-waiting')

    const result = await register.mutateAsync({
      accountType: 'cinna',
      cinnaHostingType: 'self_hosted',
      cinnaServerUrl: trimmedUrl
    })

    if (result.success) {
      const next = prependSelfHostedHistory(selfHostedHistory, trimmedUrl)
      writeSelfHostedHistory(next)
      setSelfHostedHistory(next)
      // Straight to the app. Local development is not asked here: it is offered
      // behind the sidebar's development button, to whoever goes looking.
      onComplete('connected')
    } else {
      setCinnaError(result.error ?? 'Authentication failed')
      setStep('cinna-server')
    }
  }

  const handleCinnaConnect = (): void => {
    void connectSelfHosted(cinnaServerUrl)
  }

  const handleCinnaAbort = (): void => {
    cinnaAbort.mutate()
    setStep('cinna-server')
    setCinnaError('Authorization cancelled')
  }

  // A `cinna://connect` link pasted into onboarding — the download page copied
  // it, and on macOS the app never reads the clipboard by itself. It never
  // enters a field: main parses it through the same funnel as a clicked link,
  // and the confirm step takes over. Offered to the store as well as pushed, so
  // the redirect does not depend on which of the two lands first. A refusal is
  // shown on the Server URL step, the one place with room for it; the error is
  // set once, from the answer, since clearing it first would drop the line for
  // a frame and bring it back.
  const deliverPastedLink = (text: string): void => {
    window.api.connect.deliverPasted(text).then(
      (found) => {
        if (found) {
          setCinnaError('')
          useConnectIntentStore.getState().offer(found)
          // Past first run the link's own dialog confirms it; this one steps aside.
          if (variant === 'connect') onComplete('skipped')
        } else {
          setCinnaError('That link has no server Cinna can use.')
          setStep('cinna-server')
        }
      },
      () => {
        setCinnaError("Couldn't read that link. Try again.")
        setStep('cinna-server')
      }
    )
  }

  const handleServerUrlPaste = (e: React.ClipboardEvent<HTMLInputElement>): void => {
    const text = e.clipboardData.getData('text').trim()
    if (!isConnectLinkText(text)) return
    e.preventDefault()
    deliverPastedLink(text)
  }

  // The Welcome card has no field, but the page's note says "paste it", and a
  // person who just installed the app presses Cmd+V on the first screen they
  // see. Listening on the document catches that; a real keystroke is a user
  // paste, so macOS asks nothing. Only while Welcome shows, and never over an
  // editable element, which handles its own paste.
  const deliverPastedLinkRef = useRef(deliverPastedLink)
  deliverPastedLinkRef.current = deliverPastedLink
  useEffect(() => {
    if (step !== 'welcome') return
    const onPaste = (e: ClipboardEvent): void => {
      if (isEditableTarget(e.target)) return
      const text = e.clipboardData?.getData('text').trim() ?? ''
      if (!isConnectLinkText(text)) return
      e.preventDefault()
      deliverPastedLinkRef.current(text)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [step])

  const handleRemoveHistoryEntry = (url: string): void => {
    const next = selfHostedHistory.filter((u) => u !== url)
    writeSelfHostedHistory(next)
    setSelfHostedHistory(next)
  }

  // ─── Rendering ────────────────────────────────────────────────────────────
  const renderStep = (): React.JSX.Element => {
    if (step === 'cinna-confirm' && connectIntent) {
      return (
        <ConnectIntentPanel
          intent={connectIntent}
          onDone={(outcome) => {
            onConnectIntentDone?.()
            // Connecting (or switching into) a Cinna account *is* a finished
            // first run — the account's managed credentials and chat modes are
            // what the rest of onboarding would otherwise be asking for. A
            // decline leaves the user needing the ordinary choices, so it falls
            // back to the welcome step rather than closing the screen.
            // The panel's local-development box has already recorded its
            // answer; a yes installs in the background, with progress on the
            // sidebar button, so there is nothing left to ask here.
            if (outcome === 'declined') backToWelcome()
            else onComplete('connected')
          }}
        />
      )
    }

    if (step === 'welcome') {
      return (
        // The list is the one part that scrolls when the window is too short
        // for it; the header and Skip for now / Close stay in view.
        <div className="flex min-h-0 flex-col gap-4">
          <div className="shrink-0 text-center space-y-0.5">
            <div className="text-base font-semibold text-[var(--color-text)]">
              {variant === 'connect' ? 'Connect Cinna to AI' : 'Welcome to Cinna'}
            </div>
            <div className="text-xs text-[var(--color-text-muted)]">
              Pick how you want to start working
            </div>
          </div>

          <ul className="min-h-0 overflow-y-auto -m-1 p-1 space-y-1.5" aria-label="AI sources">
            {AI_SOURCE_ENGINES.map((engine) => (
              <SourceCard
                key={engine}
                icon={ENGINE_ICON[engine]}
                name={AI_SOURCE_ENGINE_CARD[engine].name}
                note={AI_SOURCE_ENGINE_CARD[engine].note}
                detected={sources.engines[engine].detected}
                onClick={cardAction(() => void connectEngine(engine))}
              />
            ))}
            {sources.ollama.detected && (
              <SourceCard
                icon={Cpu}
                name="Ollama"
                note="Runs AI models on this computer."
                detected
                onClick={cardAction(() => void connectOllama())}
              />
            )}
            <SourceCard
              icon={Server}
              name="Cinna Server"
              note="Connect to your organisation's Cinna server."
              onClick={cardAction(() => setStep('cinna-server'))}
            />
            <SourceCard
              icon={KeyRound}
              name="API key"
              note="Use a key from Anthropic, OpenAI or Google."
              onClick={cardAction(() => setStep('provider-type'))}
            />
          </ul>

          <div className="shrink-0 text-center">
            <button type="button" onClick={handleSkip} className={quietActionClass}>
              {variant === 'connect' ? 'Close' : 'Skip for now'}
            </button>
          </div>
        </div>
      )
    }

    if (step === 'source-connect' && connectingSource) {
      const failed = sourceError !== null
      const isOllama = connectingSource === 'ollama'
      const name = isOllama ? 'Ollama' : AI_SOURCE_ENGINE_CARD[connectingSource].name
      // Main's phase when it has answered; `installing` until then, which is
      // where every connect starts.
      const phase = engineRunning.data?.engine === connectingSource ? engineRunning.data.phase : 'installing'
      const title = failed
        ? `Couldn't connect ${name}`
        : isOllama
          ? 'Adding Ollama…'
          : ENGINE_CONNECT_PHASE_LABEL[phase]
      const hint = failed ? sourceError : isOllama ? 'This takes a moment.' : ENGINE_PHASE_HINT[phase]
      const installPercent =
        installBytes && installBytes.total ? Math.max(0, Math.min(100, Math.round((installBytes.received / installBytes.total) * 100))) : null
      // Only a sign-in can be stopped: the download runs to its end.
      const canCancel = !failed && !isOllama && phase === 'signing-in'
      return (
        <div className="space-y-4">
          <div className="flex flex-col items-center gap-3 py-6">
            {failed ? (
              <XCircle size={28} className="text-[var(--color-danger)]" aria-hidden />
            ) : (
              <Loader2 size={28} className="text-[var(--color-accent)] animate-spin" aria-hidden />
            )}
            <div className="text-sm text-[var(--color-text-secondary)] text-center">{title}</div>
            <div
              role={failed ? 'alert' : undefined}
              className={`text-xs text-center break-words ${
                failed ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-muted)]'
              }`}
            >
              {hint}
            </div>
            {/* The download's bar. Its slot is there in every state of the step,
                so the bar coming and going with the Installing phase changes no
                height (ux_rules rule 1). Filled from the bytes main reports;
                before the first byte, or with no known size, it only pulses. */}
            <div className="h-1 w-48">
              {!failed && !isOllama && phase === 'installing' && (
                <div
                  role="progressbar"
                  aria-label={`${name} download`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={installPercent ?? undefined}
                  className="h-full w-full overflow-hidden rounded-full bg-[var(--color-bg-tertiary)]"
                >
                  <div
                    className={`h-full rounded-full bg-[var(--color-accent)] ${installPercent === null ? 'w-full animate-pulse opacity-40' : 'transition-[width]'}`}
                    style={installPercent === null ? undefined : { width: `${installPercent}%` }}
                  />
                </div>
              )}
            </div>
          </div>
          {failed ? (
            <div className="flex gap-2">
              <button type="button" onClick={backToWelcome} className={`flex-1 ${btnSecondaryClass}`}>
                Back
              </button>
              <button
                type="button"
                onClick={retrySource}
                className={`flex-1 border border-transparent ${btnPrimaryClass}`}
              >
                Try again
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!canCancel}
              onClick={() => {
                if (isOllama) return
                void window.api.localTools.engineLoginCancel(connectingSource).catch(() => false)
              }}
              className={`w-full ${btnSecondaryClass}`}
            >
              Cancel
            </button>
          )}
        </div>
      )
    }

    if (step === 'provider-type') {
      return (
        <div className="space-y-4">
          <button
            type="button"
            onClick={backToWelcome}
            className="flex items-center gap-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
          >
            <ArrowLeft size={12} />
            Back
          </button>

          <div className="text-sm font-semibold text-[var(--color-text)]">AI provider</div>

          <div className="space-y-2">
            {PROVIDER_OPTIONS.map((p) => (
              <button
                key={p.type}
                type="button"
                onClick={() => handleSelectProvider(p)}
                className="w-full text-left p-3 rounded-lg border border-[var(--color-border)] hover:bg-[var(--color-bg-hover)] hover:border-[var(--color-text-muted)] transition-colors"
              >
                <div className="text-sm font-medium text-[var(--color-text)]">{p.name}</div>
                <div className="text-[11px] text-[var(--color-text-muted)]">{p.description}</div>
              </button>
            ))}
          </div>
        </div>
      )
    }

    if (step === 'provider-key' && selectedProvider) {
      const testResult = testKey.data
      const models = testResult?.success ? testResult.models ?? [] : []
      const canSave = testResult?.success && !!apiKey.trim() && !upsertProvider.isPending

      return (
        <div className="space-y-4">
          <button
            type="button"
            onClick={() => setStep('provider-type')}
            className="flex items-center gap-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
          >
            <ArrowLeft size={12} />
            Back
          </button>

          <div>
            <div className="text-sm font-semibold text-[var(--color-text)]">
              {selectedProvider.name} API key
            </div>
            <div className="text-[11px] text-[var(--color-text-muted)] mt-0.5">
              {selectedProvider.description}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] text-[var(--color-text-muted)]">API Key</label>
            <div className="relative">
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => handleApiKeyChange(e.target.value)}
                placeholder="Paste your API key"
                autoFocus
                className={`${inputClass} pr-9`}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && apiKey.trim() && !testKey.isPending) {
                    e.preventDefault()
                    handleTestKey()
                  }
                }}
              />
              <button
                type="button"
                onClick={() => setShowKey(!showKey)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                aria-label={showKey ? 'Hide key' : 'Show key'}
              >
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            {(selectedProvider.apiKeyUrl || selectedProvider.pricingUrl) && (
              <div className="space-y-0.5 text-[11px] text-[var(--color-text-muted)]">
                {selectedProvider.apiKeyUrl && (
                  <div>
                    Where to create an API key?{' '}
                    <a
                      href={selectedProvider.apiKeyUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-0.5 text-[var(--color-accent)] hover:underline"
                    >
                      {selectedProvider.apiKeyUrl.replace(/^https?:\/\//, '')}
                      <ExternalLink size={10} />
                    </a>
                  </div>
                )}
                {selectedProvider.pricingUrl && (
                  <div>
                    See current model prices at{' '}
                    <a
                      href={selectedProvider.pricingUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-0.5 text-[var(--color-accent)] hover:underline"
                    >
                      {selectedProvider.pricingUrl.replace(/^https?:\/\//, '')}
                      <ExternalLink size={10} />
                    </a>
                  </div>
                )}
              </div>
            )}
          </div>

          {testKey.isPending && (
            <div className="flex items-center gap-1.5 text-xs text-[var(--color-text-muted)]">
              <Loader2 size={12} className="animate-spin" />
              Validating key…
            </div>
          )}

          {testResult && !testKey.isPending && (
            <div className="flex items-start gap-1.5 text-xs">
              {testResult.success ? (
                <>
                  <CheckCircle
                    size={14}
                    className="text-[var(--color-success)] mt-0.5 shrink-0"
                  />
                  <span className="text-[var(--color-success)]">
                    Key valid — {testResult.models?.length ?? 0} models available
                  </span>
                </>
              ) : (
                <>
                  <XCircle size={14} className="text-[var(--color-danger)] mt-0.5 shrink-0" />
                  <span className="text-[var(--color-danger)] break-words">
                    {testResult.error ?? 'Invalid API key'}
                  </span>
                </>
              )}
            </div>
          )}

          {testResult?.success && models.length > 0 && (
            <div className="space-y-1.5">
              <label className="block text-[11px] text-[var(--color-text-muted)]">
                Default model
              </label>
              <select
                value={selectedModelId ?? ''}
                onChange={(e) => setSelectedModelId(e.target.value || null)}
                className={`${inputClass} cursor-pointer`}
              >
                <option value="">
                  Recommended (
                  {models.find((m) => m.id === pickDefaultModelId(models.map((x) => x.id)))?.name ??
                    models[0]?.name}
                  )
                </option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {providerError && (
            <div className="flex items-center gap-1.5 text-xs text-[var(--color-danger)]">
              <XCircle size={12} />
              <span className="break-words">{providerError}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleTestKey}
              disabled={!apiKey.trim() || testKey.isPending}
              className={btnSecondaryClass}
            >
              Test
            </button>
            <button
              type="button"
              onClick={handleSaveAndFinish}
              disabled={!canSave}
              className={btnPrimaryClass}
            >
              {upsertProvider.isPending || upsertChatMode.isPending ? (
                <span className="flex items-center gap-1.5">
                  <Loader2 size={12} className="animate-spin" />
                  Saving…
                </span>
              ) : (
                'Save & start'
              )}
            </button>
          </div>
        </div>
      )
    }

    if (step === 'cinna-server') {
      return (
        <div className="space-y-4">
          <button
            type="button"
            onClick={backToWelcome}
            className="flex items-center gap-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)] transition-colors"
          >
            <ArrowLeft size={12} />
            Back
          </button>

          <div className="text-sm font-semibold text-[var(--color-text)]">Connect to Cinna</div>

          <div className="space-y-1.5">
            <label className="block text-[11px] text-[var(--color-text-muted)]">Server URL</label>
            <input
              type="url"
              placeholder="https://your-server.com"
              value={cinnaServerUrl}
              onChange={(e) => setCinnaServerUrl(e.target.value)}
              onPaste={handleServerUrlPaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && cinnaServerUrl.trim() && !register.isPending) {
                  e.preventDefault()
                  void handleCinnaConnect()
                }
              }}
              autoFocus
              className={inputClass}
            />
          </div>

          {selfHostedHistory.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] text-[var(--color-text-muted)]">Recent servers</div>
              <ul className="space-y-1">
                {selfHostedHistory.map((url) => (
                  <li key={url}>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => connectSelfHosted(url)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          connectSelfHosted(url)
                        }
                      }}
                      title={`Connect to ${url}`}
                      aria-label={`Connect to ${url}`}
                      className="group w-full flex items-center gap-2 px-3 py-2 text-sm rounded-md border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] focus:outline-none focus:ring-1 focus:ring-[var(--color-accent)] transition-colors cursor-pointer"
                    >
                      <span className="flex-1 truncate text-left">{url}</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          handleRemoveHistoryEntry(url)
                        }}
                        onKeyDown={(e) => e.stopPropagation()}
                        title="Remove from history"
                        aria-label={`Remove ${url} from history`}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-opacity"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* The error shares the footer row with Connect rather than sitting
              above it, so a failure — a refused paste fires with no submit —
              never moves the button. */}
          <div className="flex items-center justify-between gap-3 pt-1">
            <div role="alert" className="min-w-0 text-xs text-[var(--color-danger)]">
              {cinnaError}
            </div>
            <button
              type="button"
              onClick={handleCinnaConnect}
              disabled={register.isPending || !cinnaServerUrl.trim()}
              className={`${btnPrimaryClass} shrink-0`}
            >
              Connect
            </button>
          </div>
        </div>
      )
    }

    if (step === 'cinna-waiting') {
      return (
        <div className="space-y-4">
          <div className="flex flex-col items-center gap-3 py-6">
            <Loader2 size={28} className="text-[var(--color-accent)] animate-spin" />
            <div className="text-sm text-[var(--color-text-secondary)] text-center">
              Waiting for browser authorization…
            </div>
            <div className="text-xs text-[var(--color-text-muted)] text-center">
              Complete the sign-in in your browser to continue.
            </div>
          </div>
          <button type="button" onClick={handleCinnaAbort} className={`w-full ${btnSecondaryClass}`}>
            Cancel
          </button>
        </div>
      )
    }

    return <></>
  }

  // The Welcome list scrolls on its own (above); any other step scrolls whole
  // inside a frame too short for it.
  const content = renderStep()
  return step === 'welcome' ? content : <div className="min-h-0 overflow-y-auto">{content}</div>
}

/**
 * One thin card of the Welcome list: icon, name, one sub-line, and a
 * "Detected" label on the right. The label's slot has the same width on every
 * card, filled or not, so a sub-line wraps the same whether its source was
 * found, and the label never changes a card's height. Every sub-line is one
 * line, so every card has the same height.
 *
 * The button's accessible name is the card's name alone; the sub-line and the
 * label describe it (`aria-describedby`).
 */
function SourceCard({
  icon: Icon,
  name,
  note,
  detected = false,
  onClick
}: {
  icon: LucideIcon
  name: string
  note: string
  detected?: boolean
  onClick: (e: React.MouseEvent) => void
}): React.JSX.Element {
  const id = useId()
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        aria-labelledby={`${id}-name`}
        aria-describedby={detected ? `${id}-note ${id}-detected` : `${id}-note`}
        className="w-full flex items-center gap-3 px-3 py-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] text-left hover:bg-[var(--color-bg-hover)] hover:border-[var(--color-text-muted)] transition-colors"
      >
        <Icon size={18} className="shrink-0 text-[var(--color-text-muted)]" aria-hidden />
        <span className="flex-1 min-w-0">
          <span id={`${id}-name`} className="block text-sm leading-5 font-medium text-[var(--color-text)]">{name}</span>
          <span id={`${id}-note`} className="block text-[11px] leading-4 text-[var(--color-text-muted)]">{note}</span>
        </span>
        <span className="shrink-0 w-16 flex justify-end">
          {detected && (
            <span id={`${id}-detected`} className="px-1.5 py-0.5 rounded text-[10px] font-medium text-[var(--color-success)] bg-[var(--color-success)]/10">
              Detected
            </span>
          )}
        </span>
      </button>
    </li>
  )
}
