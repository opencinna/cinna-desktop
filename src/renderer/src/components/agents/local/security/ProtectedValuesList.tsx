import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Eye, EyeOff, FileUp, Loader2, Save, Trash2 } from 'lucide-react'
import type { CredentialsLockResult, ProtectedCredentialDto } from '../../../../../../shared/credentialsLock'
import type { LocalCredentialType } from '../../../../../../shared/serviceCredentials'
import {
  credentialsLockErrorText,
  credentialsLockResultText,
  credentialsProtectedKey,
  replaceProtected,
  replaceProtectedFile,
  revealProtected,
  saveProtectedCopy,
  useRemoveProtected
} from '../../../../hooks/useCredentialsLock'
import { useRelativeNow } from '../../../../hooks/useRelativeNow'
import { formatAgo } from '../../../../utils/telemetryFormat'
import { secretFileSizeText } from '../../../../utils/secretFile'
import { AnimatedCollapse } from '../../../ui/AnimatedCollapse'
import { CredentialRow } from '../../../settings/CredentialRow'
import { credentialOwnership, type CredentialHealth } from '../../../settings/credentialPresentation'
import { WriteOnlyCredentialFields, writeOnlyCredentialValues } from '../../../settings/LocalCredentialForm'
import { SettingsBadge, SettingsButton, SettingsIconButton } from '../../../settings/SettingsLayout'

/**
 * How long revealed values stay on screen (R3: 30 s). Tests shorten `ms`; an E2E run sets the
 * `localStorage` key, which can only shorten it (clamped to 1–30 s), so it opens nothing.
 */
export const protectedRevealTiming = { ms: 30_000 }
export const PROTECTED_REVEAL_MS_KEY = 'cinna.credentialsLock.revealMs'

function revealMs(): number {
  try {
    const stored = Number(window.localStorage?.getItem(PROTECTED_REVEAL_MS_KEY))
    if (Number.isFinite(stored) && stored > 0) return Math.min(protectedRevealTiming.ms, Math.max(1_000, stored))
  } catch { /* no storage: the default */ }
  return protectedRevealTiming.ms
}

export const PROTECTED_TEXT = {
  /** The list's accessible name (it has no heading: its rows sit in the Credentials tab and Finish setup). */
  label: 'Protected credentials',
  badge: 'Protected',
  badgeTitle: 'Credentials Lock keeps its values in Cinna, never in a file',
  denied: 'You did not confirm, so nothing was shown.',
  copyDenied: 'You did not confirm, so nothing was saved.',
  revealing: 'Waiting for your confirmation…',
  saved: 'Saved.',
  saveCopy: 'Save a copy…',
  replaceFile: 'Replace…',
  /** A record another build of Cinna sealed: opens its Replace… form, so its values are entered again here. */
  enterAgain: 'Enter again…'
} as const

/**
 * The **Protected** badge a record or slot Credentials Lock keeps wears (round 3, R3-2): a
 * `SettingsBadge` at the Settings scale, or the app-chrome scale's 9px tag on an agent-page card.
 */
export function ProtectedBadge({ scale = 'settings' }: { scale?: 'settings' | 'chrome' }): React.JSX.Element {
  return scale === 'settings' ? (
    <span data-protected-badge className="inline-flex shrink-0">
      <SettingsBadge title={PROTECTED_TEXT.badgeTitle}>{PROTECTED_TEXT.badge}</SettingsBadge>
    </span>
  ) : (
    <span data-protected-badge title={PROTECTED_TEXT.badgeTitle}
      className="ml-1.5 rounded bg-[var(--color-bg-tertiary)] px-1 py-px text-[9px] text-[var(--color-text-secondary)]">
      {PROTECTED_TEXT.badge}
    </span>
  )
}

/**
 * A row the lock keeps on this computer (Replace…, Reveal, Remove apply), not a cloud credential
 * it only lists. Compared with `cloud`, the other side of the union, as the list always has.
 */
export function isLocalProtectedRow(row: Pick<ProtectedCredentialDto, 'source'>): boolean {
  return row.source !== 'cloud'
}

/** "Hides in 24 s": how long revealed values stay, counted down where they are shown. */
export function protectedHidesInText(ms: number): string {
  return `Hides in ${Math.max(0, Math.ceil(ms / 1000))} s`
}

/** The ownership glyph a local record wears in Settings → Local credentials. */
const LOCAL_OWNERSHIP = credentialOwnership({ origin: 'local', relation: 'owned', ownerEmail: null })

/** "Remove <name>? …": what Remove does, as main does it (deleted only when no other agent attaches it). */
export function protectedRemoveText(name: string, agentName: string): string {
  return `Remove “${name}”? It is detached from ${agentName} and deleted from this computer, unless another agent still uses it.`
}

type Mode = 'replace' | 'remove' | 'reveal'

/** What Reveal put on screen: a value record's fields, a text file's text (both timed), or a binary file's facts. */
type Revealed =
  | { ref: string; kind: 'values'; values: Record<string, string>; hideAt: number }
  | { ref: string; kind: 'text'; filename: string; text: string; hideAt: number }
  | { ref: string; kind: 'binary'; filename: string; size: number; sha256: string }

/** A row's name on screen: a Secret file is named by its filename (§3.3), every other record by its name. */
function rowLabel(row: ProtectedCredentialDto): string {
  return row.kind === 'file' && row.file ? row.file.filename : row.name
}

/**
 * The rows of the local records Credentials Lock keeps for an agent (round 2, R3; round 3 moved
 * them out of Security onto the agent's Credentials tab and into Finish setup / Edit credentials).
 * Each is drawn as the same record is in Settings → Local credentials (rule 13: `CredentialRow`
 * with its type badge, a **Protected** badge, ownership glyph and Service URI; the slot it serves
 * as inline code; a collapsible card whose header opens the inline form, row actions as icons
 * naming the row, the confirm inside the card). The header opens **Replace…**, a write-only form
 * with Settings' own fields; the eye is **Reveal**, which main gates on presence, and the trash
 * is **Remove** with its own confirm. `extraActions` follow them (the Credentials tab's Edit and
 * Detach). Only local rows are drawn: a cloud credential is the server's, and its caller keeps
 * its own row for it, with no Replace, Reveal or Remove.
 *
 * `onEditingChange` says whether a Replace… form, a file's Replace panel or a Remove confirm is
 * open, so a dialog around the list can keep its backdrop and Escape from closing it; `focusRef`
 * scrolls to and focuses that row's header once, when it is present. `healthOf` replaces a row's
 * Protected status where the record is not ready now; `badge={false}` drops the Protected badge
 * where the slot around the row already wears it (Finish setup / Edit credentials).
 *
 * A Secret file (`kind: 'file'`) is named by its filename, with its size and short SHA-256 in
 * the header. Its Replace… is main's file picker (the bytes never pass through here; a closed
 * picker says nothing); its Reveal shows a text file's text, timed like values, or for a binary
 * file only its size and SHA-256 with **Save a copy…**, which main writes through its own
 * dialog after the same presence check.
 *
 * Revealed values live only in this component's state, never in a query cache: they are masked
 * again after {@link protectedRevealTiming} (counted down beside them) and dropped when the row
 * closes or this unmounts. Replace… is a plain call too, its pending and error state kept here,
 * so neither the new values nor its outcome depend on the form staying mounted.
 * Nothing is drawn while the list is empty (rule 2).
 */
export function ProtectedValuesList({ agentId, agentName, rows: allRows, extraActions, onEditingChange, focusRef = null, healthOf, badge = true, enterAgain }: {
  agentId: string
  agentName: string
  /** The lock's rows to draw; cloud rows among them are skipped. */
  rows: readonly ProtectedCredentialDto[]
  /** Appended after Reveal and Remove on each row. */
  extraActions?: (row: ProtectedCredentialDto) => ReactNode
  /** True while a Replace… form or panel, or a Remove confirm, is open on a row. */
  onEditingChange?: (editing: boolean) => void
  /** The ref of a row to scroll to and focus (its header), once per value. */
  focusRef?: string | null
  /**
   * A row's status in place of "Protected by Credentials Lock…", or null to keep it: the Credentials
   * tab passes the attachment's own health for a record not ready now (incomplete, sealed…).
   */
  healthOf?: (row: ProtectedCredentialDto) => CredentialHealth | null
  /** Each row wears the Protected badge; false where the slot around it already says Protected. */
  badge?: boolean
  /**
   * Rows whose values this build cannot open (another build sealed them): an **Enter again…** before
   * Reveal opens the row's Replace… form (a file's Replace panel), the header's own action, named.
   */
  enterAgain?: (row: ProtectedCredentialDto) => boolean
}): React.JSX.Element | null {
  const rows = allRows.filter(isLocalProtectedRow)
  const now = useRelativeNow()
  const queryClient = useQueryClient()
  const remove = useRemoveProtected()
  /** The Replace… in flight or refused, by row: kept here, so it outlives the form. */
  const [replacing, setReplacing] = useState<{ ref: string; pending: boolean; failure: string | null } | null>(null)
  const [open, setOpen] = useState<{ ref: string; mode: Mode } | null>(null)
  // A closing row keeps showing what it showed while it animates shut.
  const shownMode = useRef(new Map<string, Mode>())
  if (open) shownMode.current.set(open.ref, open.mode)
  const [revealed, setRevealed] = useState<Revealed | null>(null)
  const [revealing, setRevealing] = useState<string | null>(null)
  /** The Save a copy… in flight, by row. */
  const [copying, setCopying] = useState<string | null>(null)
  /** One row's own line: a refused Reveal or Remove, or a copy saved. */
  const [message, setMessage] = useState<{ ref: string; text: string; tone: 'error' | 'ok' } | null>(null)
  const maskTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)

  const mask = (): void => {
    if (maskTimer.current) clearTimeout(maskTimer.current)
    maskTimer.current = null
    setRevealed(null)
    setOpen((current) => (current?.mode === 'reveal' ? null : current))
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (maskTimer.current) clearTimeout(maskTimer.current)
    }
  }, [])
  // A dialog around the list closes nothing while a row holds a form or a confirm.
  const editing = open?.mode === 'replace' || open?.mode === 'remove'
  const editingChange = useRef(onEditingChange)
  editingChange.current = onEditingChange
  const reported = useRef(false)
  useEffect(() => {
    if (reported.current === editing) return
    reported.current = editing
    editingChange.current?.(editing)
  }, [editing])
  useEffect(() => () => { if (reported.current) editingChange.current?.(false) }, [])
  // Scroll to and focus the asked-for row's header once it is drawn, once per value.
  const listRef = useRef<HTMLElement>(null)
  const focused = useRef<string | null>(null)
  const focusPresent = !!focusRef && rows.some((row) => row.ref === focusRef)
  useEffect(() => {
    if (!focusRef) { focused.current = null; return }
    if (!focusPresent || focused.current === focusRef) return
    const wrapper = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-protected-ref]') ?? [])].find((el) => el.dataset.protectedRef === focusRef)
    if (!wrapper) return
    focused.current = focusRef
    wrapper.scrollIntoView?.({ block: 'nearest' })
    wrapper.querySelector<HTMLElement>('button[aria-expanded]')?.focus()
  }, [focusRef, focusPresent])
  // A row that left the list takes its revealed values with it.
  useEffect(() => {
    if (revealed && !rows.some((row) => row.ref === revealed.ref)) mask()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])

  if (rows.length === 0) return null
  const replacePending = !!replacing?.pending
  const pending = replacePending || remove.isPending || copying !== null
  const formOpen = open?.mode === 'replace'
  const openRow = (ref: string, mode: Mode): void => {
    if (pending) return
    setMessage(null)
    setReplacing(null)
    if (mode !== 'reveal' && revealed) mask()
    setOpen((current) => (current?.ref === ref && current.mode === mode ? null : { ref, mode }))
  }
  const saveReplace = async (row: ProtectedCredentialDto, values: Record<string, string>): Promise<void> => {
    setReplacing({ ref: row.ref, pending: true, failure: null })
    try {
      const result = await replaceProtected(agentId, row.ref, values)
      void queryClient.invalidateQueries({ queryKey: ['service-credentials'] })
      if (!mounted.current) return
      if (result.ok) { setReplacing(null); setOpen(null) }
      else setReplacing({ ref: row.ref, pending: false, failure: credentialsLockResultText(result) })
    } catch (error) {
      if (mounted.current) setReplacing({ ref: row.ref, pending: false, failure: credentialsLockErrorText(error) })
    }
  }
  /** Replace… for a file: main's picker; a closed picker is no answer, and says nothing. */
  const replaceFile = async (row: ProtectedCredentialDto): Promise<void> => {
    setReplacing({ ref: row.ref, pending: true, failure: null })
    try {
      const result = await replaceProtectedFile(agentId, row.ref)
      if (result.ok) {
        void queryClient.invalidateQueries({ queryKey: ['service-credentials'] })
        void queryClient.invalidateQueries({ queryKey: credentialsProtectedKey(agentId) })
      }
      if (!mounted.current) return
      if (result.ok) { setReplacing(null); setOpen(null) }
      else setReplacing(result.code === 'cancelled' ? null : { ref: row.ref, pending: false, failure: credentialsLockResultText(result) })
    } catch (error) {
      if (mounted.current) setReplacing({ ref: row.ref, pending: false, failure: credentialsLockErrorText(error) })
    }
  }
  const reveal = async (row: ProtectedCredentialDto): Promise<void> => {
    if (revealed?.ref === row.ref) { mask(); return }
    mask()
    setMessage(null)
    setRevealing(row.ref)
    try {
      const result = await revealProtected(agentId, row.ref)
      if (!mounted.current) return
      if (!result.ok) {
        setMessage({ ref: row.ref, tone: 'error', text: result.code === 'denied' && !result.message ? PROTECTED_TEXT.denied : credentialsLockResultText(result) })
        return
      }
      if (result.kind === 'binary') {
        // Size and SHA-256 only, which say nothing secret: shown until hidden, with Save a copy….
        setRevealed({ ref: row.ref, kind: 'binary', filename: result.filename, size: result.size, sha256: result.sha256 })
        setOpen({ ref: row.ref, mode: 'reveal' })
        return
      }
      const ms = revealMs()
      setRevealed(result.kind === 'text'
        ? { ref: row.ref, kind: 'text', filename: result.filename, text: result.text, hideAt: Date.now() + ms }
        : { ref: row.ref, kind: 'values', values: result.values, hideAt: Date.now() + ms })
      setOpen({ ref: row.ref, mode: 'reveal' })
      maskTimer.current = setTimeout(mask, ms)
    } catch (error) {
      if (mounted.current) setMessage({ ref: row.ref, tone: 'error', text: credentialsLockErrorText(error) })
    } finally {
      if (mounted.current) setRevealing(null)
    }
  }
  /** Save a copy…: main prompts and writes it; a closed save dialog says nothing, a saved copy says so. */
  const saveCopy = async (row: ProtectedCredentialDto): Promise<void> => {
    if (copying) return
    setMessage(null)
    setCopying(row.ref)
    try {
      const result = await saveProtectedCopy(agentId, row.ref)
      if (!mounted.current) return
      if (result.ok) setMessage({ ref: row.ref, tone: 'ok', text: PROTECTED_TEXT.saved })
      else if (result.code !== 'cancelled') {
        setMessage({ ref: row.ref, tone: 'error', text: result.code === 'denied' && !result.message ? PROTECTED_TEXT.copyDenied : credentialsLockResultText(result) })
      }
    } catch (error) {
      if (mounted.current) setMessage({ ref: row.ref, tone: 'error', text: credentialsLockErrorText(error) })
    } finally {
      if (mounted.current) setCopying(null)
    }
  }

  return (
    <section ref={listRef} aria-label={PROTECTED_TEXT.label} data-protected-values className="space-y-2">
      {rows.map((row) => {
        const isOpen = open?.ref === row.ref
        const shown = revealed?.ref === row.ref ? revealed : null
        const label = rowLabel(row)
        const isFile = row.kind === 'file'
        // "Protected <time>" is the status glyph's sentence (its tooltip), not a sub-line.
        const since = row.protectedAt === null ? '' : ` ${formatAgo(row.protectedAt, now.getTime())} (${new Date(row.protectedAt).toLocaleString()})`
        return (
          <div key={row.ref} data-protected-row={row.name} data-protected-kind={row.kind} data-protected-ref={row.ref}>
            <CredentialRow
              name={label}
              type={row.type}
              badge={badge ? <ProtectedBadge /> : undefined}
              serviceUri={row.serviceUri}
              slot={row.slot && row.slot !== label ? { name: row.slot, title: `For the slot ${row.slot}` } : null}
              file={isFile && row.file ? { size: row.file.size, sha256: row.file.sha256 } : null}
              health={healthOf?.(row) ?? { tone: 'ok', label: `Protected by Credentials Lock${since}` }}
              ownership={LOCAL_OWNERSHIP}
              expandable={{ expanded: isOpen && open?.mode === 'replace', onToggle: () => openRow(row.ref, 'replace'), disabled: pending || (formOpen && !isOpen) }}
              actions={
                <>
                  {enterAgain?.(row) && (
                    <SettingsButton
                      disabled={pending || formOpen}
                      title={`Enter ${label}’s values again on this computer`}
                      aria-label={`Enter ${label} again`}
                      onClick={() => openRow(row.ref, 'replace')}
                    >
                      {PROTECTED_TEXT.enterAgain}
                    </SettingsButton>
                  )}
                  <SettingsIconButton
                    disabled={pending || formOpen || (revealing !== null && revealing !== row.ref)}
                    title={shown ? `Hide ${label}` : `Reveal ${label}`}
                    aria-label={shown ? `Hide ${label}` : `Reveal ${label}`}
                    onClick={() => { if (revealing !== row.ref) void reveal(row) }}
                  >
                    {revealing === row.ref ? <Loader2 size={14} className="animate-spin" /> : shown ? <EyeOff size={14} /> : <Eye size={14} />}
                  </SettingsIconButton>
                  <SettingsIconButton
                    danger
                    disabled={pending || formOpen}
                    title={`Remove ${label}`}
                    aria-label={`Remove ${label}`}
                    onClick={() => openRow(row.ref, 'remove')}
                  >
                    <Trash2 size={14} />
                  </SettingsIconButton>
                  {extraActions?.(row)}
                </>
              }
            >
              <AnimatedCollapse open={isOpen}>
                <div className="border-t border-[var(--color-border)] px-4 py-3">
                  {shownMode.current.get(row.ref) === 'remove' ? (
                    <RemoveConfirm
                      name={label}
                      agentName={agentName}
                      pending={remove.isPending}
                      result={remove.variables?.ref === row.ref ? remove.data : undefined}
                      error={remove.variables?.ref === row.ref ? remove.error : null}
                      onCancel={() => { if (!remove.isPending) { remove.reset(); setOpen(null) } }}
                      onConfirm={() => {
                        remove.reset()
                        remove.mutate({ agentId, ref: row.ref }, { onSuccess: (result) => { if (result.ok) setOpen(null) } })
                      }}
                    />
                  ) : shownMode.current.get(row.ref) === 'reveal' ? (
                    shown?.kind === 'values' ? <RevealedValues row={row} values={shown.values} hideAt={shown.hideAt} />
                      : shown?.kind === 'text' ? <RevealedText name={label} text={shown.text} hideAt={shown.hideAt} />
                        : shown?.kind === 'binary' ? (
                          <RevealedBinary file={shown} pending={copying === row.ref} disabled={pending && copying !== row.ref} onSaveCopy={() => { void saveCopy(row) }} />
                        ) : null
                  ) : isFile ? (
                    <FileReplacePanel
                      row={row}
                      pending={replacing?.ref === row.ref && replacing.pending}
                      failure={replacing?.ref === row.ref ? replacing.failure : null}
                      onCancel={() => { if (!replacePending) { setReplacing(null); setOpen(null) } }}
                      onReplace={() => { if (!replacePending) void replaceFile(row) }}
                    />
                  ) : (
                    <ReplaceForm
                      key={isOpen ? 'open' : 'closed'}
                      row={row}
                      pending={replacing?.ref === row.ref && replacing.pending}
                      failure={replacing?.ref === row.ref ? replacing.failure : null}
                      onCancel={() => { if (!replacePending) { setReplacing(null); setOpen(null) } }}
                      onSave={(values) => { void saveReplace(row, values) }}
                      onInvalid={(text) => setReplacing({ ref: row.ref, pending: false, failure: text })}
                    />
                  )}
                </div>
              </AnimatedCollapse>
              {/* Only when there is one, last in the card: it moves nothing above it (rule 1). */}
              {message?.ref === row.ref && (
                <p
                  role={message.tone === 'error' ? 'alert' : 'status'}
                  data-protected-message={message.tone}
                  className={`border-t border-[var(--color-border)] px-4 py-2 text-[13px] ${message.tone === 'error' ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-secondary)]'}`}
                >
                  {message.text}
                </p>
              )}
            </CredentialRow>
          </div>
        )
      })}
    </section>
  )
}

/** The countdown line above revealed content, filled while it is shown. */
function useHidesIn(hideAt: number): string {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  return protectedHidesInText(hideAt - now)
}

/**
 * A text file's content, for as long as it is shown: a fixed-height, scrollable monospace block,
 * so a long file scrolls inside it rather than lengthening the card. Selectable, never logged.
 */
function RevealedText({ name, text, hideAt }: { name: string; text: string; hideAt: number }): React.JSX.Element {
  const hides = useHidesIn(hideAt)
  return (
    <div className="space-y-2">
      <p data-protected-hides aria-live="off" className="h-5 text-[12px] leading-5 tabular-nums text-[var(--color-text-muted)]">{hides}</p>
      <pre
        data-protected-revealed-text
        aria-label={`${name} content`}
        tabIndex={0}
        className="h-40 overflow-auto whitespace-pre-wrap break-all rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 font-mono text-[12px] leading-5 text-[var(--color-text)]"
      >
        {text}
      </pre>
    </div>
  )
}

/**
 * A Secret file's facts: filename, size and the whole SHA-256 (selectable), never its content. One
 * table for Replace… and a binary file's Reveal, so the file reads the same in both (rule 13).
 */
function FileFacts({ file, ...attrs }: {
  file: { filename: string; size: number; sha256: string }
  'data-protected-file'?: boolean
  'data-protected-binary'?: boolean
}): React.JSX.Element {
  return (
    <dl {...attrs} className="grid min-w-0 flex-1 grid-cols-[minmax(0,6rem)_minmax(0,1fr)] gap-x-2 gap-y-1 text-[13px]">
      <dt className="text-[var(--color-text-muted)]">File</dt>
      <dd className="min-w-0 truncate font-mono text-[12px]" title={file.filename}>{file.filename}</dd>
      <dt className="text-[var(--color-text-muted)]">Size</dt>
      <dd className="tabular-nums">{secretFileSizeText(file.size)}</dd>
      <dt className="text-[var(--color-text-muted)]">SHA-256</dt>
      <dd className="min-w-0 break-all font-mono text-[12px]">{file.sha256}</dd>
    </dl>
  )
}

/** A binary file's Reveal: its facts table (never its bytes), with **Save a copy…** on the right. */
function RevealedBinary({ file, pending, disabled, onSaveCopy }: {
  file: { filename: string; size: number; sha256: string }
  pending: boolean
  disabled: boolean
  onSaveCopy: () => void
}): React.JSX.Element {
  return (
    <div className="flex items-start gap-3">
      <FileFacts file={file} data-protected-binary />
      <SettingsButton disabled={disabled || pending} aria-busy={pending || undefined} onClick={onSaveCopy}>
        <Save size={14} aria-hidden="true" />
        {/* As wide as its widest label, so the swap moves nothing (rule 19). */}
        <span className="inline-grid">
          <span aria-hidden={pending || undefined} className={`col-start-1 row-start-1 ${pending ? 'invisible' : ''}`}>{PROTECTED_TEXT.saveCopy}</span>
          <span aria-hidden={!pending || undefined} className={`col-start-1 row-start-1 ${pending ? '' : 'invisible'}`}>Saving…</span>
        </span>
      </SettingsButton>
    </div>
  )
}

/**
 * A Secret file's Replace…: what is kept (filename, size, the whole SHA-256, selectable) and the
 * button that opens main's file picker. Nothing of the file's content is here.
 */
function FileReplacePanel({ row, pending, failure, onCancel, onReplace }: {
  row: ProtectedCredentialDto
  pending: boolean
  failure: string | null
  onCancel: () => void
  onReplace: () => void
}): React.JSX.Element {
  const file = row.file
  return (
    <div role="group" aria-label={`Replace ${rowLabel(row)}`} className="space-y-3">
      {file && (
        <FileFacts file={file} data-protected-file />
      )}
      <div className="flex justify-end gap-2 pt-1">
        <SettingsButton disabled={pending} onClick={onCancel}>Cancel</SettingsButton>
        <SettingsButton disabled={pending} aria-busy={pending || undefined} onClick={onReplace}>
          <FileUp size={14} aria-hidden="true" />
          {pending ? 'Replacing…' : PROTECTED_TEXT.replaceFile}
        </SettingsButton>
      </div>
      {failure && <p role="alert" className="text-[13px] text-[var(--color-danger)]">{failure}</p>}
    </div>
  )
}

function resultFailure(result: CredentialsLockResult | undefined, error: Error | null): string | null {
  if (error) return credentialsLockErrorText(error)
  if (result && !result.ok) return credentialsLockResultText(result)
  return null
}

/** The values as text, for as long as they are shown; selectable, never logged. The countdown keeps its own line. */
function RevealedValues({ row, values, hideAt }: { row: ProtectedCredentialDto; values: Record<string, string>; hideAt: number }): React.JSX.Element {
  const hides = useHidesIn(hideAt)
  const fields = [...row.fields.filter((field) => field in values), ...Object.keys(values).filter((field) => !row.fields.includes(field))]
  return (
    <div className="space-y-2">
      <p data-protected-hides aria-live="off" className="h-5 text-[12px] leading-5 tabular-nums text-[var(--color-text-muted)]">{hides}</p>
      <dl data-protected-revealed aria-label={`${row.name} values`} className="space-y-1.5">
        {fields.map((field) => (
          <div key={field} className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-2">
            <dt className="truncate font-mono text-[12px] text-[var(--color-text-muted)]" title={field}>{field}</dt>
            <dd className="min-w-0 break-all font-mono text-[12px] text-[var(--color-text)]">{values[field]}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/**
 * Replace…: the type's fields as Settings draws them, every one empty ("Unchanged"), nothing
 * read back; only filled fields are sent. Its pending and failure come from the list.
 */
function ReplaceForm({ row, pending, failure, onCancel, onSave, onInvalid }: {
  row: ProtectedCredentialDto
  pending: boolean
  failure: string | null
  onCancel: () => void
  onSave: (values: Record<string, string>) => void
  onInvalid: (text: string) => void
}): React.JSX.Element {
  const [values, setValues] = useState<Record<string, string>>({})
  const type = row.type as LocalCredentialType
  const anyFilled = Object.values(values).some((value) => value.trim() !== '')
  return (
    <form
      aria-label={`Replace ${row.name}`}
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (pending || !anyFilled) return
        let filled: Record<string, string>
        try { filled = writeOnlyCredentialValues(type, values, row.fields) } catch (error) { onInvalid(error instanceof Error ? error.message : String(error)); return }
        if (Object.keys(filled).length > 0) onSave(filled)
      }}
    >
      <fieldset disabled={pending}>
        <WriteOnlyCredentialFields type={type} values={values} fields={row.fields} secretFields={row.secretFields} fieldLabels={row.fieldLabels} autoFocus onChange={(key, value) => setValues((current) => ({ ...current, [key]: value }))} />
      </fieldset>
      <div className="flex justify-end gap-2 pt-1">
        <SettingsButton disabled={pending} onClick={onCancel}>Cancel</SettingsButton>
        <button
          type="submit"
          disabled={pending || !anyFilled}
          className="rounded-md bg-[var(--color-accent)] px-3 py-1.5 text-[14px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-30"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      </div>
      {failure && <p role="alert" className="text-[13px] text-[var(--color-danger)]">{failure}</p>}
    </form>
  )
}

function RemoveConfirm({ name, agentName, pending, result, error, onCancel, onConfirm }: {
  name: string
  agentName: string
  pending: boolean
  result: CredentialsLockResult | undefined
  error: Error | null
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const groupRef = useRef<HTMLDivElement>(null)
  useEffect(() => { groupRef.current?.querySelector<HTMLButtonElement>('button[data-cancel]')?.focus() }, [])
  const failure = resultFailure(result, error)
  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={`Remove ${name}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onCancel()
        }
      }}
    >
      <p className="mb-3 text-[13px]">{protectedRemoveText(name, agentName)}</p>
      <div className="flex gap-2">
        <SettingsButton disabled={pending} onClick={onConfirm} aria-busy={pending || undefined}>{pending ? 'Removing…' : 'Remove'}</SettingsButton>
        <CancelButton disabled={pending} onClick={onCancel} />
      </div>
      {failure && <p role="alert" className="mt-2 text-[13px] text-[var(--color-danger)]">{failure}</p>}
    </div>
  )
}

/** SettingsButton has no ref or data attributes: Cancel is focused first (rule 5), so it is drawn the same here. */
function CancelButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <button
      type="button"
      data-cancel
      disabled={disabled}
      onClick={onClick}
      className="ambient-button inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--color-border)]
        bg-[var(--color-bg-secondary)] px-2.5 py-1 text-[13px] font-medium text-[var(--color-text)]
        transition-colors hover:bg-[var(--color-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
    >
      Cancel
    </button>
  )
}
