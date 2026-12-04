import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BookOpen, SendHorizontal, Loader2, RefreshCw, FolderSync, KeyRound, MessageSquare, Settings2, TerminalSquare } from 'lucide-react'
import { useAuthStore } from '../../stores/auth.store'
import { useUIStore } from '../../stores/ui.store'
import { useLocalDevStore } from '../../stores/localDev.store'
import { developmentDraftKey, useDevelopmentWorkspace, type DevelopmentAction } from '../../hooks/useDevelopmentWorkspace'
import { useChatAttachments } from '../../hooks/useChatAttachments'
import { composerCanPreview, useComposerAttachmentOpen } from '../../hooks/useAttachmentOpen'
import { attachmentImageRef } from '../../utils/imageDataCache'
import { insertPastedText, pasteIntent, PASTE_NOTHING_USABLE } from '../../utils/composerPaste'
import { unwrapIpcError } from '../../utils/ipcError'
import { AttachmentList } from '../chat/AttachmentBadge'
import { ComposerPlusMenu } from '../chat/ComposerPlusMenu'
import { StableLabel } from '../chat/ComposerNoticePanel'
import { VoiceInputButton } from '../chat/voice/VoiceInputButton'
import { DictationMirror } from '../chat/voice/DictationMirror'
import { useComposerDictation } from '../chat/voice/useComposerDictation'
import { serverLabel } from '../../utils/agentNavigation'
import { RuntimeInstallAction } from './RuntimeInstallAction'
import { RuntimeLoginButton, RuntimeLoginCancel, RuntimeLoginStatus } from './RuntimeLoginAction'
import { useEngineLogin } from '../../hooks/useLocalTools'
import { LocalDevTaskList } from './LocalDevTaskList'
import { DevelopmentRuntimeBadges } from './DevelopmentRuntimeBadges'
import { BuildGuideModal } from './BuildGuideModal'
import { DevelopmentSettings } from './DevelopmentSettings'
import { DevelopmentRecheckButton } from './DevelopmentRecheckButton'
import { ComposerWarning } from '../chat/ComposerWarning'
import { AmbientGrid } from '../ui/AmbientGrid'
import { SettingsButton } from '../settings/SettingsLayout'
import { ErrorText } from '../ui/ErrorText'

const actionClass = 'ambient-button inline-flex items-center justify-center gap-2 rounded-md border border-[var(--color-border)] px-3 py-2 text-xs font-medium text-[var(--color-text)] hover:bg-[var(--color-bg-hover)] disabled:opacity-50 transition-colors'
/** The one action that ends the state it is offered in, in the accent the rest of the app gives that. */
const primaryActionClass = 'inline-flex items-center justify-center gap-2 rounded-md bg-[var(--color-accent)] px-3 py-2 text-xs font-medium text-white hover:bg-[var(--color-accent-hover)] disabled:opacity-50 transition-colors'
const EXAMPLES = [
  { title: 'Build a new agent', text: 'Help me build an agent that ' },
  { title: 'Review and improve my agent', text: 'Show me the agents I can build on this Cinna instance, then review the one I choose and recommend improvements before changing anything.' },
  { title: 'Explore what’s possible', text: 'Explain what I can build with Cinna and help me turn my idea into an agent.' }
]

/** The footer opens here directly. Preparation creates no chat or remote agent. */
export function LocalDevelopmentPage(): React.JSX.Element {
  const user = useAuthStore((s) => s.currentUser)
  return <DevelopmentWorkspace key={user?.id ?? 'none'} />
}

function DevelopmentWorkspace(): React.JSX.Element {
  const { state, user, context, data, ready, blocker, error, busy, pending, send, repairWorkspace, reconnectWorkspace, reauthenticate, checkWorkspace, openWorkspace, openInstance } = useDevelopmentWorkspace()
  /** @see the note on the attention actions — a re-auth locks only itself. */
  const held = (action: DevelopmentAction): boolean => pending === action || (busy && pending !== 'reauth')
  const [guideOpen, setGuideOpen] = useState(false)
  // One login for the whole page: the button in the action row, its Cancel at
  // the row's end and its status below the row all read the same state.
  const loginTool = state.phase === 'ready' ? (data?.loginTool ?? null) : null
  const login = useEngineLogin(data?.loginTool ?? null)
  const settingsOpen = useLocalDevStore((s) => s.pageMode === 'settings')
  const setSettingsOpen = (open: boolean): void => useLocalDevStore.getState().setPageMode(open ? 'settings' : 'chat')
  const openSettings = (runtime: boolean, tools = false): void => {
    if (runtime) { setSettingsOpen(true); return }
    useUIStore.getState().setSettingsMenu(tools ? 'local-dev' : 'profile-local-dev')
    useUIStore.getState().setActiveView('settings')
  }
  return (
    <div className="@container flex flex-col flex-1 min-w-0 overflow-y-auto pt-[var(--topbar-h)]">
      <header className="mx-auto flex w-full max-w-5xl shrink-0 flex-wrap items-start justify-between gap-4 px-6 py-5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]"><TerminalSquare size={16} className="shrink-0" /><span className="min-w-0 break-words">Agents Development{user?.cinnaServerUrl ? ` on ${serverLabel(user.cinnaServerUrl)}` : ''}</span></div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[11px]">
            {user?.cinnaServerUrl ? <a href={user.cinnaServerUrl} title={user.cinnaServerUrl}
              className="break-all text-[var(--color-text-secondary)] hover:text-[var(--color-accent)] hover:underline"
              onClick={(event) => {
                event.preventDefault()
                void openInstance()
              }}>{user.cinnaServerUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}</a>
              : <span className="text-[var(--color-text-secondary)]">No Cinna instance connected</span>}
            <span className="break-words text-[var(--color-text-muted)]">{user?.displayName}{user?.username ? ` · ${user.username}` : ''}</span>
          </div>
          <DevelopmentRuntimeBadges data={data} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" disabled={busy && pending !== 'reauth'} className={actionClass} onClick={() => setSettingsOpen(!settingsOpen)}>{settingsOpen ? <MessageSquare size={14} /> : <Settings2 size={14} />}{settingsOpen ? 'Start chat' : 'Settings'}</button>
          <button type="button" className={actionClass} aria-haspopup="dialog" onClick={() => setGuideOpen(true)}><BookOpen size={14} /> Build guide</button>
        </div>
      </header>
      {settingsOpen && <DevelopmentSettings data={data} onCheck={checkWorkspace} checking={context.isFetching} onOpenWorkspace={() => void openWorkspace()} onSetup={() => openSettings(false)} />}
      <div hidden={settingsOpen} className={`${settingsOpen ? 'hidden' : 'flex'} mx-auto w-full max-w-5xl flex-1 flex-col`}>
        <main className="flex flex-1 flex-col justify-center min-w-0 px-6 py-6 sm:px-8">
          <div className="mx-auto w-full max-w-2xl">
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--color-text)]">What would you like to build?</h1>
            <p className="mt-2 max-w-lg text-sm leading-relaxed text-[var(--color-text-secondary)]">Describe your idea. Your local assistant will use cinna-cli to build, test, and check your agent on Cinna.</p>

            {!ready && <DevelopmentSetupNotice warning={!!blocker || state.phase === 'attention'}>
              <div className="flex items-center gap-2 text-sm font-medium text-[var(--color-text)]">
                {(state.phase === 'installing' || context.isFetching) && <Loader2 size={15} className="animate-spin" />}
                {state.phase === 'installing' ? 'Preparing your build workspace' : context.isFetching ? 'Checking your workspace and runtime' : 'Let’s get ready to build'}
              </div>
              <ErrorText className="text-sm text-[var(--color-text-secondary)] break-words" text={state.phase === 'installing' ? state.step : state.phase === 'attention' ? state.detail : blocker ?? 'Finish setup for this Cinna account. The composer will appear here when everything is ready.'} />
              {/* The detail above names both accounts; this says what the one
                  button does, so nobody reaches for a terminal instead. */}
              {state.phase === 'attention' && state.reason === 'account_mismatch' && <p className="text-xs text-[var(--color-text-muted)]">Reconnect moves that workspace aside and sets up a new one for this account. No terminal needed.</p>}
              {!!state.tasks?.length && state.phase !== 'ready' && <LocalDevTaskList tasks={state.tasks} />}
              <div className="flex flex-wrap gap-2">
                {state.phase === 'attention' && <>
                  {/* Disabled while *this* action runs, and while a short local
                      one does. Never behind a re-auth: that waits on a browser
                      the user may simply have closed, and ten minutes of dead
                      buttons is a trap, not a safeguard. */}
                  {/* Reconnect is the only way out of a mismatched workspace:
                      Retry setup mints for the same account and is refused the
                      same way, and Re-authenticate can only refresh this
                      profile's own session, never change who owns the folder.
                      Offering either would be a button that provably fails. */}
                  {state.reason === 'account_mismatch'
                    ? <button type="button" disabled={held('reconnect')} className={primaryActionClass} onClick={() => void reconnectWorkspace()}><ActionIcon busy={pending === 'reconnect'}><FolderSync size={13} /></ActionIcon> Reconnect workspace</button>
                    : <>
                      {state.reason === 'token_expired' && <button type="button" disabled={held('reauth')} className={actionClass} onClick={() => void reauthenticate()}><ActionIcon busy={pending === 'reauth'}><KeyRound size={13} /></ActionIcon> Re-authenticate</button>}
                      <button type="button" disabled={held('repair')} className={actionClass} onClick={() => void repairWorkspace()}><ActionIcon busy={pending === 'repair'}><RefreshCw size={13} /></ActionIcon> Retry setup</button>
                    </>}
                </>}
                {state.phase === 'ready' && <>
                  {data?.installTool && <RuntimeInstallAction tool={data.installTool} onDone={() => void context.refetch()} />}
                  {loginTool && <RuntimeLoginButton tool={loginTool} login={login} />}
                  <SettingsButton onClick={() => openSettings(!!data && data.setupTarget !== 'local-dev', true)}><Settings2 size={13} />{data && data.setupTarget !== 'local-dev' ? 'Open Runtime settings' : 'Local Development settings'}</SettingsButton>
                  <DevelopmentRecheckButton fetching={context.isFetching} onCheck={checkWorkspace} />
                  {loginTool && <RuntimeLoginCancel login={login} />}
                </>}
                {!['ready', 'installing', 'attention'].includes(state.phase) && <button type="button" className={actionClass} onClick={() => (state.phase === 'consent' || state.phase === 'declined') ? useLocalDevStore.getState().setConsentOpen(true) : openSettings(false)}>Set up local development</button>}
              </div>
              {/* Outside the wrapping row, so its lines never move a button. */}
              {loginTool && <RuntimeLoginStatus tool={loginTool} login={login} />}
              {state.phase === 'installing' && <p className="text-xs text-[var(--color-text-muted)]">You can leave this page. Setup continues in the background.</p>}
            </DevelopmentSetupNotice>}
            {error && <ComposerWarning role="alert" className="mt-4"><ErrorText text={error} /></ComposerWarning>}
            {(ready || !!blocker || state.phase === 'attention') && <DevelopmentComposer profileId={user?.id ?? ''} active={!settingsOpen && ready} busy={busy} sending={pending === 'send'} blocked={!ready} onSend={send} />}
          </div>
        </main>

      </div>
      {settingsOpen && error && <p role="alert" className="mx-auto max-w-4xl px-6 text-sm text-[var(--color-danger)]">{error}</p>}
      {guideOpen && <BuildGuideModal data={data} onClose={() => setGuideOpen(false)} />}
    </div>
  )
}

/**
 * Async state on one button of several, without moving the others.
 *
 * A label that swaps to "Reconnecting…" changes that button's width, and this
 * row is `flex-wrap`: at the narrow end of the window the row re-wraps under
 * the user's own click and the composer below it jumps by a line. The icon box
 * is the same 13px either way, so the row cannot re-flow (§1) and the running
 * action is still named — by the spinner sitting on it.
 */
function ActionIcon({ busy, children }: { busy: boolean; children: React.ReactNode }): React.JSX.Element {
  return busy ? <Loader2 size={13} className="animate-spin" /> : <>{children}</>
}

function DevelopmentSetupNotice({ warning, children }: { warning: boolean; children: React.ReactNode }): React.JSX.Element {
  return warning
    ? <ComposerWarning role="alert" label="Development setup" className="mt-6"><div className="space-y-4">{children}</div></ComposerWarning>
    : <section aria-label="Development setup" role="status" className="mt-6 space-y-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-4">{children}</section>
}

/**
 * Draft notifications stay here: typing must not rerender the workspace and its CLI guides.
 *
 * Files reach this draft the three ways they reach the chat composer — the
 * [+] menu's Attach files, a drop on the box, a paste of an image or of copied files — and
 * through the same draft store, so they are held as paths until Start building
 * ingests them for the builder (a local agent: the local store).
 *
 * Voice input is the chat composer's too: the mic left of Start building,
 * shown where it is shown in chat, with the same live dictation, keys and
 * headphone double click (see useComposerDictation).
 */
function DevelopmentComposer({ profileId, active, busy, sending, blocked, onSend }: {
  profileId: string
  active: boolean
  /** Anything is running, so nothing here may be pressed. */
  busy: boolean
  /** *This* is what is running. Repairing the workspace is not "Starting…". */
  sending: boolean
  blocked: boolean
  onSend: (message: string) => Promise<void>
}): React.JSX.Element {
  const draft = useLocalDevStore((s) => s.drafts[profileId] ?? '')
  const setDraft = (text: string): void => useLocalDevStore.getState().setDraft(profileId, text)
  // Through the store, so a transcription that lands after the page closed still reaches the draft.
  const updateDraft = useCallback((update: (current: string) => string): void => {
    const store = useLocalDevStore.getState()
    store.setDraft(profileId, update(store.drafts[profileId] ?? ''))
  }, [profileId])
  const textarea = useRef<HTMLTextAreaElement>(null)
  const draftKey = developmentDraftKey(profileId)
  const files = useChatAttachments(null, 'local', draftKey)
  const {
    appendDictation, showVoiceError, liveDictation, dictationView, textValue, dictationTarget,
    freezeDictation, handleDictationSelect, endDictationOnEdit, handleDictationKey
  } = useComposerDictation({ draftKey, input: draft, setInput: updateDraft, textareaRef: textarea })
  const openAttachment = useComposerAttachmentOpen()
  const [dragDepth, setDragDepth] = useState(0)
  const canAttach = !busy && !blocked
  // An upload still resolving its paths would be missing from the send.
  // Live dictated words count, as in chat: Start building stops the dictation and sends once they land.
  const canSend = !busy && !blocked && !files.isUploading && !!textValue.trim()
  const send = (): void => {
    if (!canSend) return
    if (liveDictation) liveDictation.controls.send()
    else void onSend(draft)
  }
  // The headphone double click, and the send after a dictation's words land: what Start building would do.
  const sendFromHeadphones = (): boolean => {
    if (!canSend) return false
    textarea.current?.focus()
    void onSend(draft)
    return true
  }
  // The sidebar button asks again, for a page that is already open and so never remounts.
  const focusRequest = useLocalDevStore((s) => s.composerFocusRequest)
  useEffect(() => {
    const input = textarea.current
    if (!active || !input || document.querySelector('[role="dialog"]')) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    input.scrollTop = input.scrollHeight
  }, [active, focusRequest])
  useLayoutEffect(() => {
    const input = textarea.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`
  }, [textValue])
  const focusInput = (): void => { textarea.current?.focus() }
  const attachPaths = (paths: string[]): void => { void files.pickFromPaths(paths).finally(focusInput) }
  const attachClipboard = (): void => {
    void window.api.files.pasteFromClipboard()
      .then((result) => {
        if (!result.success) files.setError(result.error)
        else if (result.paths.length === 0) files.setError(PASTE_NOTHING_USABLE)
        else attachPaths(result.paths)
      })
      .catch((err: unknown) => files.setError(unwrapIpcError(err)))
  }
  const isFileDrag = (event: React.DragEvent): boolean => canAttach && event.dataTransfer.types.includes('Files')
  const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!canAttach) return
    // A paste ends a live dictation; the draft then holds what was shown.
    freezeDictation()
    const intent = pasteIntent(Array.from(event.clipboardData?.types ?? []))
    if (intent === 'text') return
    event.preventDefault()
    if (intent === 'files') { attachClipboard(); return }
    // Text plus a picture of it (an Excel copy) or a file plus its name (a
    // Finder copy): only main can tell them apart, as in the chat composer.
    const el = event.currentTarget
    const raw = event.clipboardData?.getData('text/plain') ?? ''
    void window.api.files.clipboardHasFileRefs().catch(() => false).then((hasFiles) => {
      if (!el.isConnected) return
      if (hasFiles) attachClipboard()
      else insertPastedText(el, raw)
    })
  }
  return (
    <>
      <form className="mt-6" onSubmit={(event) => { event.preventDefault(); send() }}>
        <div
          onDragEnter={(event) => { if (!isFileDrag(event)) return; event.preventDefault(); setDragDepth((d) => d + 1) }}
          onDragOver={(event) => { if (!isFileDrag(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy' }}
          // Leave and drop always settle the counter, even if the box was blocked mid-drag.
          onDragLeave={(event) => { if (event.dataTransfer.types.includes('Files')) setDragDepth((d) => Math.max(0, d - 1)) }}
          onDrop={(event) => {
            if (event.dataTransfer.types.includes('Files')) setDragDepth(0)
            if (!isFileDrag(event)) return
            event.preventDefault()
            // Under the sandbox only webUtils can name a dropped file's path;
            // a folder comes back empty and is not sent to main.
            const paths = Array.from(event.dataTransfer.files ?? [])
              .map((file) => window.api.files.getPathForFile(file))
              .filter((path): path is string => typeof path === 'string' && path.length > 0)
            freezeDictation()
            if (paths.length === 0) files.setError('Folders and unresolved files cannot be attached')
            else attachPaths(paths)
          }}
          className={`ambient-grid-surface rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-input)] overflow-hidden focus-within:border-[var(--color-accent)] transition-colors [--ambient-input-tint:var(--color-border)] focus-within:[--ambient-input-tint:var(--color-accent)]`}>
          <AmbientGrid active={active} inputRef={textarea} />
          <label htmlFor="development-message" className="sr-only">Describe the agent you want to build</label>
          <textarea id="development-message" ref={textarea} value={textValue}
            onChange={(event) => { endDictationOnEdit(event); setDraft(event.target.value) }}
            onSelect={handleDictationSelect}
            disabled={busy || blocked} rows={4}
            placeholder="Build an agent that…"
            data-dictating={dictationView ? '' : undefined}
            className={`block w-full resize-none bg-transparent px-4 pt-3 pb-3 text-sm leading-relaxed placeholder:text-[var(--color-text-muted)] outline-none disabled:opacity-60 ${dictationView ? 'text-transparent caret-[var(--color-text)]' : 'text-[var(--color-text)]'}`}
            onPaste={onPaste}
            onKeyDown={(event) => {
              if (handleDictationKey(event)) return
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() }
            }} />
          {dictationView && <DictationMirror textareaRef={textarea} value={dictationView.value} partialStart={dictationView.partialStart} partialEnd={dictationView.partialEnd} />}
          {/* Below the text, as in the chat composer: a file arriving pushes the
              button row down, never the line being typed (ux_rules §1). */}
          {files.attachments.length > 0 && <div className="px-3 pb-2 pt-1 flex flex-wrap items-end gap-1 justify-end">
            <AttachmentList attachments={files.attachments} variant="input" align="right"
              onRemove={(id) => { const file = files.attachments.find((a) => a.id === id); if (file) files.remove(file) }}
              onClick={openAttachment} canClick={composerCanPreview} previewsOnClick thumbnailFor={attachmentImageRef} />
          </div>}
          {/* The box is usually focused, so its accent border alone would not show a drag. */}
          {dragDepth > 0 && <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-[var(--color-accent)]/10 border-2 border-dashed border-[var(--color-accent)] text-[var(--color-accent)] text-xs font-medium">Drop to attach</div>}
        </div>
        {/* The attach error sits between the two buttons, one line, so it moves neither (ux_rules §1). */}
        <div className="flex items-center gap-3 px-1 pt-2">
          {/* The chat composer's [+], holding only Attach files for now. */}
          <ComposerPlusMenu canAttachFiles uploading={files.isUploading} disabled={!canAttach}
            onAttachFiles={() => { void files.pick().finally(focusInput) }}
            hasCapabilities={false} onOpenCapabilityPicker={() => {}} />
          <div role={files.error ? 'alert' : undefined} title={files.error ?? undefined} className="flex-1 min-w-0 truncate text-right text-[11px] text-[var(--color-danger)]">{files.error}</div>
          {/* Mic and Start building sit together as chat's mic and Send do. As in
              chat the mic is shown only where voice input is available and not
              hidden, keyed by the draft so a profile switch discards a recording. */}
          <div className="flex shrink-0 items-center gap-1.5">
            <VoiceInputButton key={draftKey} onText={appendDictation} onError={showVoiceError} onSend={sendFromHeadphones}
              composerRef={textarea} dictation={dictationTarget} disabled={!canAttach} />
            {/* A fixed-width label: "Starting…" must not slide the mic beside it (ux_rules §1). */}
            <button type="submit" disabled={!canSend} className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[var(--color-success)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-80 disabled:opacity-20 disabled:cursor-not-allowed transition-opacity">
              {sending ? <Loader2 size={16} className="animate-spin" /> : <SendHorizontal size={16} />}
              <StableLabel label="Start building" pending={sending} pendingLabel="Starting…" />
            </button>
          </div>
        </div>
      </form>
      <div className="mt-6 flex flex-wrap gap-2">{EXAMPLES.map((example) => <button key={example.title} type="button" disabled={busy || blocked} className={actionClass} onClick={() => { liveDictation?.controls.cancel(); setDraft(example.text); textarea.current?.focus() }}>{example.title}</button>)}</div>
    </>
  )
}
