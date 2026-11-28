import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Eye, EyeOff, Loader2, Trash2 } from 'lucide-react'
import type { CredentialsLockResult, ProtectedCredentialDto } from '../../../../../../shared/credentialsLock'
import type { LocalCredentialType } from '../../../../../../shared/serviceCredentials'
import {
  credentialsLockErrorText,
  credentialsLockResultText,
  replaceProtected,
  revealProtected,
  useRemoveProtected
} from '../../../../hooks/useCredentialsLock'
import { useRelativeNow } from '../../../../hooks/useRelativeNow'
import { formatAgo } from '../../../../utils/telemetryFormat'
import { AnimatedCollapse } from '../../../ui/AnimatedCollapse'
import { CredentialRow } from '../../../settings/CredentialRow'
import { credentialOwnership } from '../../../settings/credentialPresentation'
import { WriteOnlyCredentialFields, writeOnlyCredentialValues } from '../../../settings/LocalCredentialForm'
import { SettingsButton, SettingsIconButton } from '../../../settings/SettingsLayout'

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
  title: 'Protected values',
  denied: 'You did not confirm, so nothing was shown.',
  revealing: 'Waiting for your confirmation…'
} as const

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

/**
 * Security → Credentials Lock → Protected values (round 2, R3): the local records the lock keeps
 * for this agent, drawn as the same record is in Settings → Local credentials (rule 13:
 * `CredentialRow` with its type badge, ownership glyph and Service URI; the slot it serves as
 * inline code; a collapsible card whose header opens the inline form, row actions as icons
 * naming the row, the confirm inside the card). The header opens **Replace…**, a write-only form
 * with Settings' own fields; the eye is **Reveal**, which main gates on presence, and the trash
 * is **Remove** with its own confirm.
 *
 * Revealed values live only in this component's state, never in a query cache: they are masked
 * again after {@link protectedRevealTiming} (counted down beside them) and dropped when the row
 * closes or this unmounts. Replace… is a plain call too, its pending and error state kept here,
 * so neither the new values nor its outcome depend on the form staying mounted.
 * Nothing is drawn while the list is empty (rule 2).
 */
export function ProtectedValuesList({ agentId, agentName, rows }: {
  agentId: string
  agentName: string
  rows: readonly ProtectedCredentialDto[]
}): React.JSX.Element | null {
  const now = useRelativeNow()
  const queryClient = useQueryClient()
  const remove = useRemoveProtected()
  /** The Replace… in flight or refused, by row: kept here, so it outlives the form. */
  const [replacing, setReplacing] = useState<{ ref: string; pending: boolean; failure: string | null } | null>(null)
  const [open, setOpen] = useState<{ ref: string; mode: Mode } | null>(null)
  // A closing row keeps showing what it showed while it animates shut.
  const shownMode = useRef(new Map<string, Mode>())
  if (open) shownMode.current.set(open.ref, open.mode)
  const [revealed, setRevealed] = useState<{ ref: string; values: Record<string, string>; hideAt: number } | null>(null)
  const [revealing, setRevealing] = useState<string | null>(null)
  /** One row's own line: a refused Reveal or Remove. */
  const [message, setMessage] = useState<{ ref: string; text: string } | null>(null)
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
  // A row that left the list takes its revealed values with it.
  useEffect(() => {
    if (revealed && !rows.some((row) => row.ref === revealed.ref)) mask()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])

  if (rows.length === 0) return null
  const replacePending = !!replacing?.pending
  const pending = replacePending || remove.isPending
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
  const reveal = async (row: ProtectedCredentialDto): Promise<void> => {
    if (revealed?.ref === row.ref) { mask(); return }
    mask()
    setMessage(null)
    setRevealing(row.ref)
    try {
      const result = await revealProtected(agentId, row.ref)
      if (!mounted.current) return
      if (!result.ok) {
        setMessage({ ref: row.ref, text: result.code === 'denied' && !result.message ? PROTECTED_TEXT.denied : credentialsLockResultText(result) })
        return
      }
      // A Secret file's reveal (`text` / `binary`) is the renderer's next step (R2-D2).
      if (result.kind !== 'values') return
      const ms = revealMs()
      setRevealed({ ref: row.ref, values: result.values, hideAt: Date.now() + ms })
      setOpen({ ref: row.ref, mode: 'reveal' })
      maskTimer.current = setTimeout(mask, ms)
    } catch (error) {
      if (mounted.current) setMessage({ ref: row.ref, text: credentialsLockErrorText(error) })
    } finally {
      if (mounted.current) setRevealing(null)
    }
  }

  return (
    <section aria-label={PROTECTED_TEXT.title} data-protected-values className="space-y-2">
      <h4 className="text-[12px] font-semibold text-[var(--color-text-muted)]">{PROTECTED_TEXT.title}</h4>
      {rows.map((row) => {
        const isOpen = open?.ref === row.ref
        const shown = revealed?.ref === row.ref
        // "Protected <time>" is the status glyph's sentence (its tooltip), not a sub-line.
        const since = `${formatAgo(row.protectedAt, now.getTime())} (${new Date(row.protectedAt).toLocaleString()})`
        return (
          <div key={row.ref} data-protected-row={row.name}>
            <CredentialRow
              name={row.name}
              type={row.type}
              serviceUri={row.serviceUri}
              slot={row.slot && row.slot !== row.name ? { name: row.slot, title: `For the slot ${row.slot}` } : null}
              health={{ tone: 'ok', label: `Protected by Credentials Lock ${since}` }}
              ownership={LOCAL_OWNERSHIP}
              expandable={{ expanded: isOpen && open?.mode === 'replace', onToggle: () => openRow(row.ref, 'replace'), disabled: pending || (formOpen && !isOpen) }}
              actions={
                <>
                  <SettingsIconButton
                    disabled={pending || formOpen || (revealing !== null && revealing !== row.ref)}
                    title={shown ? `Hide ${row.name}` : `Reveal ${row.name}`}
                    aria-label={shown ? `Hide ${row.name}` : `Reveal ${row.name}`}
                    onClick={() => { if (revealing !== row.ref) void reveal(row) }}
                  >
                    {revealing === row.ref ? <Loader2 size={14} className="animate-spin" /> : shown ? <EyeOff size={14} /> : <Eye size={14} />}
                  </SettingsIconButton>
                  <SettingsIconButton
                    danger
                    disabled={pending || formOpen}
                    title={`Remove ${row.name}`}
                    aria-label={`Remove ${row.name}`}
                    onClick={() => openRow(row.ref, 'remove')}
                  >
                    <Trash2 size={14} />
                  </SettingsIconButton>
                </>
              }
            >
              <AnimatedCollapse open={isOpen}>
                <div className="border-t border-[var(--color-border)] px-4 py-3">
                  {shownMode.current.get(row.ref) === 'remove' ? (
                    <RemoveConfirm
                      row={row}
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
                    shown ? <RevealedValues row={row} values={revealed!.values} hideAt={revealed!.hideAt} /> : null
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
                <p role="alert" data-protected-message className="border-t border-[var(--color-border)] px-4 py-2 text-[13px] text-[var(--color-danger)]">{message.text}</p>
              )}
            </CredentialRow>
          </div>
        )
      })}
    </section>
  )
}

function resultFailure(result: CredentialsLockResult | undefined, error: Error | null): string | null {
  if (error) return credentialsLockErrorText(error)
  if (result && !result.ok) return credentialsLockResultText(result)
  return null
}

/** The values as text, for as long as they are shown; selectable, never logged. The countdown keeps its own line. */
function RevealedValues({ row, values, hideAt }: { row: ProtectedCredentialDto; values: Record<string, string>; hideAt: number }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  const fields = [...row.fields.filter((field) => field in values), ...Object.keys(values).filter((field) => !row.fields.includes(field))]
  return (
    <div className="space-y-2">
      <p data-protected-hides aria-live="off" className="h-5 text-[12px] leading-5 tabular-nums text-[var(--color-text-muted)]">{protectedHidesInText(hideAt - now)}</p>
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
        <WriteOnlyCredentialFields type={type} values={values} autoFocus onChange={(key, value) => setValues((current) => ({ ...current, [key]: value }))} />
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

function RemoveConfirm({ row, agentName, pending, result, error, onCancel, onConfirm }: {
  row: ProtectedCredentialDto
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
      aria-label={`Remove ${row.name}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onCancel()
        }
      }}
    >
      <p className="mb-3 text-[13px]">{protectedRemoveText(row.name, agentName)}</p>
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
