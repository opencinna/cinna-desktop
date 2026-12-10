import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Circle, Loader2, ShieldCheck } from 'lucide-react'
import { pairedSkillSlot, slotSignInKey, slotSignInKeys, type ApiTokenDeclaredField, type CredentialSetupDto, type CredentialSetupOption, type CredentialSetupSkillSlot, type CredentialSetupSlot, type LocalCredentialType, type OAuthAppDto, type ServiceCredentialDto, type SlotOAuthAction, type UnavailableCredentialAccount } from '../../../../../shared/serviceCredentials'
import type { ProtectedCredentialDto } from '../../../../../shared/credentialsLock'
import { unwrapLocalAgentOutcome } from '../../../../../shared/localAgents'
import { credentialResult, slotOAuthAppsQueryOptions, useCredentialSetup, useOAuthApps } from '../../../hooks/useServiceCredentials'
import { useAuthStore } from '../../../stores/auth.store'
import { useSlotAuthorize, type SlotAuthorizeState } from '../../../hooks/useSlotAuthorize'
import { LOCAL_AGENTS_KEY, localAgentKey } from '../../../hooks/useLocalAgents'
import { autoAttachedKey, useFinishSetupStore } from '../../../stores/finishSetup.store'
import { unwrapIpcError } from '../../../utils/ipcError'
import { useUsers } from '../../../hooks/useAuth'
import { credentialsLockKey, useCredentialsLockStatus, useProtectedCredentials } from '../../../hooks/useCredentialsLock'
import {
  accountFailureSentence, accountFailureTitle, heldSlotSentence, unavailableAccountName, unavailableAccountReason, unavailableAccountReference,
  UnavailableAccountButton, useUnavailableAccountActions, type AccountButtonProps, type AccountRowHandlers
} from '../../chat/composerAccountNotices'
import { AccountReferenceLabel, CredentialRow } from '../../settings/CredentialRow'
import { LocalCredentialForm } from '../../settings/LocalCredentialForm'
import { AnimatedCollapse } from '../../ui/AnimatedCollapse'
import { attachmentDtoHealth, credentialHealth, credentialOwnership, noMatchingOAuthAppText } from '../../settings/credentialPresentation'
import { CANCEL, DIALOG_TEXT, DialogFooter, DialogShell, FIELD_BASE, PRIMARY, SECONDARY } from './sharing/ShareDialogs'
import { isLocalProtectedRow, ProtectedValuesList } from './security/ProtectedValuesList'

/**
 * Finish setting up a folder agent that arrived without its credentials — a
 * Get from the team library, or an Update that added a slot. Only the
 * manifest's slots travel; values and attachments never do.
 *
 * One row per slot, in the scanner's own verdict (`setupState` restates it):
 * connected (its matching attachment is ready), set on this computer (no
 * attachment, and `credentials/.env` fills it the way the kit reads it: every
 * declared name, or for a slot without `fields` any name under its prefix), or
 * missing — with the
 * attachment that stopped counting, the active account's records that fit, and
 * a row per `.env` name. A slot that declares no `fields` has no names to ask
 * for — the kit reads any `<prefix><FIELD>` — so it offers its records and
 * Open credentials/.env instead. Nothing here blocks the agent: Finish later
 * and Done both close, and a missing credential stays the page's warning.
 *
 * Below them, the slots the agent's skills declare (U11), each "needed by"
 * its skills: filled only by an attached record of its type whose Service URI
 * is the slot, so they offer records and no `.env` names. Opening the dialog
 * asks main to fill them where exactly one record fits (after Core's
 * `provision-local`); they never decide whether the dialog opens by itself.
 * One the agent declares too (same type and Service URI) is the agent's row
 * alone, "needed by this agent and" them, while both are in the same state;
 * `credentials/.env` fills only the agent's, and the two are then apart.
 *
 * The dialog's top is pinned, so a row that changes moves only what is below
 * it; the slot list scrolls inside a dialog no taller than the window, and the
 * footer reserves the line a refusal takes, so neither moves the buttons;
 * every `.env` name keeps its row (a saved one reads Set); and while anything
 * typed is unsaved, only the footer's buttons close it.
 *
 * A missing OAuth slot (Google or `oauth2_app`, agent or skill) ends in an authorize line of
 * its own, one height in every state: Authorize (or Reconnect) starts main's
 * `authorizeSlot`, the line then waits for the browser with Reopen browser and
 * Cancel, and a failure's reason goes under it, last in the card. The slot
 * turns Connected through the scan once main attached the record; the dialog
 * stays open.
 *
 * A slot whose only credential is stored under a Cinna account that cannot
 * supply it now (signed out, locked, session expired, removed) is held, not
 * missing: its status is only why ("Signed out", "Locked"), its line names
 * the account ("From Name <email> host", the email truncated first) with the
 * composer's action for it (Switch to <name>, Re-authenticate, Open accounts),
 * and that action's short failure ("Switch failed: <cause>") replaces the line. The records, `.env` names and Authorize wait
 * behind "Use another credential instead", since one attached here would
 * duplicate it under the current account; what was typed there is dropped
 * when it is folded away, and never saved while hidden.
 *
 * With Credentials Lock on (round 2, R2), what is typed here goes into the lock, never into
 * `credentials/.env` (main routes `setEnvValues`). A slot its attached local record fills reads
 * **Protected**, and that record's row is the Credentials tab's (`ProtectedValuesList`):
 * Replace… (write-only), Reveal behind presence and Remove with its confirm; a file has Replace…,
 * Reveal and Save a copy…. Nothing stored is shown unasked. A slot that declares no `fields`
 * offers no Open credentials/.env while locked: main moves the `<prefix><FIELD>` names that are
 * its type's fields into the lock within seconds, and any other name there stays outside it.
 *
 * Edit mode (round 3, R3-3) is the same dialog titled **Edit credentials**, opened from every
 * "Open credentials/.env" entry point of a locked agent (`useEditCredentials`), with Done alone
 * in its footer, and focused on the slot it was opened for.
 */

export type FinishSetupStatus = 'Connected automatically' | 'Connected' | 'Protected' | 'Set on this computer' | 'Account unavailable' | 'Enter again' | 'Missing' | 'Optional'

/** A slot of a locked agent filled by its attached local record: the lock keeps its values. */
export function isProtectedSlot(slot: CredentialSetupSlot, locked: boolean): boolean {
  return locked && slot.state === 'connected' && slot.attached?.credential.origin === 'local'
}

export function finishSetupStatus(slot: CredentialSetupSlot, autoAttached: readonly string[], locked = false): FinishSetupStatus {
  if (isProtectedSlot(slot, locked)) return 'Protected'
  if (slot.state === 'connected') return autoAttached.includes(slot.name) ? 'Connected automatically' : 'Connected'
  if (slot.state === 'env') return 'Set on this computer'
  if (slot.state === 'account_unavailable') return 'Account unavailable'
  // Set, but sealed by another build of Cinna: never "Missing"; its values are entered again here.
  if (slot.state === 'other_build') return 'Enter again'
  return slot.optional ? 'Optional' : 'Missing'
}

/** A skill slot's status: `.env` only through the agent's own slot, and remembered under `skill:<slot>` when attached without asking. */
export function skillSlotStatus(slot: CredentialSetupSkillSlot, autoAttached: readonly string[]): FinishSetupStatus {
  if (slot.state === 'connected') return autoAttached.includes(autoAttachedKey({ slot: slot.slot, skill: true })) ? 'Connected automatically' : 'Connected'
  if (slot.state === 'env') return 'Set on this computer'
  if (slot.state === 'account_unavailable') return 'Account unavailable'
  if (slot.state === 'other_build') return 'Enter again'
  return 'Missing'
}

/**
 * The skill or plugin slot an agent slot's row stands for too: the same credential in the same state. Null when the
 * states differ, so a row never calls filled what a plugin still lacks (`credentials/.env` fills the agent's and its authored skills', never a plugin's or a catalog skill's).
 */
function mergedSkillSlot(setup: CredentialSetupDto | undefined, slot: CredentialSetupSlot): CredentialSetupSkillSlot | null {
  const paired = setup ? pairedSkillSlot(setup, slot) : null
  return paired?.state === slot.state ? paired : null
}

/** A merged row's status: never Optional (the skill or plugin needs it), and attached for either without asking. */
function mergedStatus(slot: CredentialSetupSlot, skillSlot: CredentialSetupSkillSlot, autoAttached: readonly string[], locked: boolean): FinishSetupStatus {
  const own = finishSetupStatus(slot, autoAttached, locked)
  return own === 'Optional' || own === 'Connected' ? skillSlotStatus(skillSlot, autoAttached) : own
}

/** A skill slot drawn by the agent slot's row: records only, no `.env` names. */
function asSlotRow(slot: CredentialSetupSkillSlot): CredentialSetupSlot {
  return { name: slot.slot, type: slot.type, optional: false, envPrefix: null, state: slot.state, attached: slot.attached, expectedKeys: [], presentKeys: [], options: slot.options, notReady: slot.notReady, account: slot.account, oauth: slot.oauth, renewsApp: slot.renewsApp }
}

/**
 * A not-ready record that fits an OAuth slot and that Authorize cannot renew: one only its owner can reconnect, or
 * one whose OAuth application is turned off. Its note stays beside Authorize.
 */
function sharedNotReadyNote(dto: ServiceCredentialDto | null): string | null {
  return dto && (dto.relation === 'shared' || dto.oauthStatus === 'app_disabled') ? notReadyNote(dto) : null
}

/** What an agent slot's row says when nothing usable is offered; null when Authorize says it instead. */
function agentSlotNote(slot: CredentialSetupSlot): string | null | undefined {
  return slot.oauth ? sharedNotReadyNote(slot.notReady) : notReadyNote(slot.notReady) ?? undefined
}

/** Who needs a skill slot, in one line: the agent itself when it declares it too, its skills, then the marketplace plugins that declare it, and its type. */
export function neededBy(slot: Pick<CredentialSetupSkillSlot, 'skills' | 'plugins' | 'type'>, agentToo = false): string {
  const plugins = slot.plugins ?? []
  const who = [
    agentToo ? 'this agent' : null,
    slot.skills.length ? `${slot.skills.length === 1 ? 'skill' : 'skills'} ${slot.skills.join(', ')}` : null,
    plugins.length ? `${plugins.length === 1 ? 'plugin' : 'plugins'} ${plugins.join(', ')}` : null
  ].filter(Boolean)
  return `Needed by ${who.length > 2 ? `${who[0]}, ${who.slice(1).join(' and ')}` : who.join(' and ')} · ${slot.type}`
}

/**
 * A record that fits the slot but would not be ready once attached, so it is not offered: why, in
 * one line. Null when there is none.
 */
export function notReadyNote(dto: ServiceCredentialDto | null): string | null {
  if (!dto) return null
  if (dto.oauthStatus === 'app_disabled') return `${dto.name} fits it, but its OAuth application is turned off on Cinna.`
  if (dto.oauthStatus === 'pending_authorization' || dto.oauthStatus === 'reauth_required') {
    const provider = dto.type === 'oauth2_app' ? dto.oauthAppName : 'Google'
    return provider ? `${dto.name} fits it, but its ${provider} access has to be reconnected first.` : `${dto.name} fits it, but its access has to be reconnected first.`
  }
  if (dto.keyBlocked) return `${dto.name} fits it, but this computer refused its address as unsafe.`
  return dto.origin === 'local'
    ? `${dto.name} fits it, but some of its values are missing. Fill them in Settings → Credentials.`
    : `${dto.name} fits it, but some of its values are missing. Fill them in on Cinna.`
}

/**
 * Why nothing is offered for a missing skill slot, in one line. Beside Authorize only what it does not
 * answer: a record of another type, what the publisher said, a record kept off this computer, a shared
 * record whose owner must reconnect it; null otherwise.
 */
function skillSlotNote(slot: CredentialSetupSkillSlot): string | null {
  if (slot.typeMismatch) return `${slot.typeMismatch.name} has this Service URI but is a ${slot.typeMismatch.type} credential, not ${slot.type}.`
  if (slot.provision === 'not_allowed_locally') return 'The publisher provides it, but not for use on this computer.'
  if (slot.provision === 'not_shareable') return 'The publisher provides it, but cannot share it with you.'
  if (slot.notLocal) {
    const owner = slot.notLocal.ownerEmail
    return owner
      ? `${slot.notLocal.name} is shared with you, but not for use on this computer. ${owner} can turn on Allow local use.`
      : `${slot.notLocal.name} is shared with you, but not for use on this computer.`
  }
  if (slot.oauth) return sharedNotReadyNote(slot.notReady)
  return notReadyNote(slot.notReady) ?? `None of your credentials fits it: it needs a credential of type ${slot.type} whose Service URI is ${slot.slot}.`
}

export { heldSlotSentence }

/** What a held slot's account line can do, wired by `useFinishSetup` (which outlives the click). */
export type HeldAccountActions = AccountRowHandlers

/** Slots whose alternatives wait behind "Use another credential instead": held by an account, or sealed by another build. */
function behindDisclosure(slot: Pick<CredentialSetupSlot, 'state'>): boolean {
  return slot.state === 'account_unavailable' || slot.state === 'other_build'
}

/** `.env` names of such slots while the disclosure is folded: never saved, never "unsaved". */
function hiddenKeys(slots: readonly CredentialSetupSlot[], another: Readonly<Record<string, boolean>>): Set<string> {
  return new Set(slots.filter((slot) => behindDisclosure(slot) && !another[slot.name]).flatMap(keysOf))
}

/** An offered record by its group and ref: a local record's id and Core's id share no namespace. */
function optionKey(option: CredentialSetupOption): string {
  return `${option.group}:${option.ref}`
}

/**
 * An `api_token` slot's declared fields (contract 1.39.0, C5) by their `.env` name, `<envPrefix>PARAM_<KEY>`:
 * required and optional alike, since main takes every one of them in `setEnvValues` (and writes the slot's
 * non-bearer auth lines itself, so those are never asked for here).
 */
function declaredEnvFields(slot: CredentialSetupSlot): Map<string, ApiTokenDeclaredField> {
  const out = new Map<string, ApiTokenDeclaredField>()
  if (slot.envPrefix === null) return out
  for (const field of slot.apiToken?.declaredFields ?? []) out.set(`${slot.envPrefix}PARAM_${field.key.toUpperCase()}`, field)
  return out
}

/** Every `.env` name a slot can be given here: its `fields`, then its declared parameters not already among them. */
function envKeysOf(slot: CredentialSetupSlot): string[] {
  const declared = [...declaredEnvFields(slot).keys()].filter((key) => !slot.expectedKeys.includes(key))
  return declared.length ? [...slot.expectedKeys, ...declared] : slot.expectedKeys
}

/** The `.env` names a slot shows rows for: none once an attachment satisfies it, or when it declares no `fields` and no parameters. */
function keysOf(slot: CredentialSetupSlot): string[] {
  return slot.state === 'connected' ? [] : envKeysOf(slot)
}

/** A declared non-secret field's `default`, as the starting text of its input while its `.env` name is not set (C5). */
function declaredDefaults(slots: readonly CredentialSetupSlot[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const slot of slots) {
    if (slot.state === 'connected') continue
    for (const [key, field] of declaredEnvFields(slot)) if (!field.secret && field.default && !slot.presentKeys.includes(key)) out[key] = field.default
  }
  return out
}

function nonEmpty(drafts: Record<string, string>, keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.filter((key) => (drafts[key] ?? '').trim() !== '').map((key) => [key, drafts[key]]))
}

/** How the dialog was opened: Finish setup, or Edit credentials (a locked agent's entry points). */
export type FinishSetupMode = 'setup' | 'edit'

export interface FinishSetupOpenOptions {
  mode?: FinishSetupMode
  /** Edit mode: the slot whose row is scrolled to and focused. */
  focus?: string | null
}

export interface FinishSetup {
  /** Open the dialog for the page's agent. */
  open: (options?: FinishSetupOpenOptions) => void
  /** Rendered by the page in both modes (it portals). */
  dialog: ReactNode
}

export interface FinishSetupOptions {
  /**
   * Whether a team library action's request (`finishSetup.store`'s `pending`)
   * opens this instance too. On by default: the agent page answers those. A
   * second surface for the same agent (the composer's notice panel) turns it
   * off, so one request does not open two dialogs; it opens only when clicked.
   */
  followRequests?: boolean
  /** The composer draft a held slot's Switch to <name> carries to the profile switched to. */
  draftKey?: string | null
}

/**
 * The dialog and its two writes, owned by the agent page so a mode switch
 * neither closes it nor drops a write's result (ux_rules rule 5). Shown while
 * the user opened it or a team library action asked for it (see
 * `finishSetup.store`), until it is closed.
 */
export function useFinishSetup(agentId: string | null, agentName: string, options: FinishSetupOptions = {}): FinishSetup {
  const followRequests = options.followRequests ?? true
  const queryClient = useQueryClient()
  const [openedHere, setOpenedHere] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** What Open credentials/.env did, when it says more than "opened": shown where an error would be. */
  const [notice, setNotice] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  /** Declared fields' defaults, shown (and saved) until the user types over them; they never count as unsaved. */
  const [defaults, setDefaults] = useState<Record<string, string>>({})
  /** Done is saving what was typed; it closes when that lands. */
  const [finishing, setFinishing] = useState(false)
  const requested = useFinishSetupStore((s) => followRequests && agentId !== null && s.pending.includes(agentId))
  /** Edit mode, when opened as Edit credentials: the slot to focus, and which opening it was. */
  const [edit, setEdit] = useState<{ focus: string | null; seq: number } | null>(null)
  const editRequest = useFinishSetupStore((s) => (followRequests && agentId !== null ? s.editing[agentId] : undefined))
  // A held slot's Switch to <name> and Re-authenticate, owned here so the password prompt and the
  // answer outlive the click; a failure shows on the held line that ran it.
  const { actions: held, prompt: switchPrompt, dismissFailure } = useUnavailableAccountActions({ draftKey: options.draftKey, agentId })
  const autoAttached = useFinishSetupStore((s) => (agentId ? s.autoAttached[agentId] : undefined))

  // A dialog opened by hand, and anything typed into it, belongs to the agent it was opened for.
  useEffect(() => {
    setOpenedHere(false)
    setEdit(null)
    setError(null)
    setNotice(null)
    setDrafts({})
    setFinishing(false)
    dismissFailure()
    // `dismissFailure` is a fresh closure each render; only the agent decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId])

  const refresh = (id: string): Promise<unknown> =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['service-credentials'] }),
      queryClient.invalidateQueries({ queryKey: localAgentKey(id) }),
      queryClient.invalidateQueries({ queryKey: LOCAL_AGENTS_KEY })
    ])
  const attach = useMutation({
    mutationFn: async ({ id, option }: { id: string; option: CredentialSetupOption }) =>
      credentialResult(await window.api.serviceCredentials.attach(id, option.group, option.ref)),
    onSuccess: (_result, { id }) => refresh(id)
  })
  const save = useMutation({
    mutationFn: async ({ id, values }: { id: string; values: Record<string, string> }) =>
      unwrapLocalAgentOutcome(await window.api.localAgents.setEnvValues(id, values)),
    onSuccess: async (_result, { id, values }) => {
      setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !(key in values))))
      await refresh(id)
    }
  })
  // `useOpenAgentCredentials`'s call, owned here so its result lands in this dialog's footer line.
  const openEnv = useMutation({ mutationFn: (id: string) => window.api.localAgents.openCredentials(id) })
  /**
   * Opening the dialog asks main to fill the skill slots one record fits (after `provision-local`).
   * Owned here, so its answer lands even if the dialog closed meanwhile; once per opening.
   */
  const skills = useMutation({
    mutationFn: async (id: string) => credentialResult(await window.api.serviceCredentials.setupSkills(id)),
    onSuccess: async (items, id) => {
      useFinishSetupStore.getState().remember(id, items)
      if (items.length > 0) await refresh(id)
    }
  })
  // An Edit credentials request (from the page's entry points) is answered here, once.
  useEffect(() => {
    if (!editRequest || !agentId) return
    useFinishSetupStore.getState().clearEdit(agentId)
    setError(null)
    setNotice(null)
    setEdit({ focus: editRequest.focus, seq: editRequest.seq })
    setOpenedHere(true)
  }, [editRequest, agentId])
  const shown = agentId !== null && (openedHere || requested)
  const askedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!shown) {
      askedFor.current = null
      return
    }
    if (askedFor.current === agentId) return
    askedFor.current = agentId
    // Best effort: nothing to report when it fails; the rows still offer what fits.
    skills.mutate(agentId, { onError: () => undefined })
    // `skills.mutate` is stable enough for this; only the opening decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, agentId])
  const busy = attach.isPending || save.isPending
  const unsaved = Object.values(drafts).some((value) => value !== '')

  const close = (): void => {
    // A request is the page's to answer; an instance that does not follow them leaves it alone.
    if (agentId && followRequests) useFinishSetupStore.getState().clear(agentId)
    setOpenedHere(false)
    setEdit(null)
    setError(null)
    setNotice(null)
    setDrafts({})
    setFinishing(false)
    dismissFailure()
  }
  const report = (next: string | null, nextNotice: string | null = null): void => {
    setError(next)
    setNotice(nextNotice)
  }

  const dialog =
    agentId && (openedHere || requested) ? (
      <FinishSetupDialog
        agentId={agentId}
        name={agentName}
        mode={edit ? 'edit' : 'setup'}
        focus={edit?.focus ?? null}
        focusSeq={edit?.seq ?? 0}
        autoAttached={autoAttached ?? []}
        drafts={drafts}
        defaults={defaults}
        onDefaults={(next) => setDefaults((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next))}
        onDraft={(key, value) => setDrafts((current) => ({ ...current, [key]: value }))}
        error={error}
        notice={notice}
        held={held}
        busy={busy}
        unsaved={unsaved}
        attachingKey={attach.isPending && attach.variables ? optionKey(attach.variables.option) : null}
        savingKeys={save.isPending && !finishing ? Object.keys(save.variables?.values ?? {}) : []}
        finishing={save.isPending && finishing}
        onUse={(option) => {
          if (busy) return
          report(null)
          attach.mutate({ id: agentId, option }, { onError: (err) => report(unwrapIpcError(err)) })
        }}
        opening={openEnv.isPending}
        onOpenEnv={() => {
          if (openEnv.isPending) return
          report(null)
          openEnv.mutate(agentId, {
            onSuccess: (result) => {
              if (result.editCredentials) {
                // Main found the lock on (R3-6): this status was stale, so re-read it and become
                // Edit credentials in place rather than opening the file.
                void queryClient.invalidateQueries({ queryKey: credentialsLockKey(agentId) })
                setEdit({ focus: null, seq: Date.now() })
                return
              }
              report(null, result.revealed ? 'Nothing here opens .env, so credentials/.env was shown in the file manager.' : null)
            },
            onError: (err) => report(unwrapIpcError(err, 'credentials/.env could not be opened.'))
          })
        }}
        onSave={(keys, onSaved) => {
          const values = nonEmpty({ ...defaults, ...drafts }, keys)
          if (busy || Object.keys(values).length === 0) return
          report(null)
          save.mutate({ id: agentId, values }, { onSuccess: onSaved, onError: (err) => report(unwrapIpcError(err)) })
        }}
        onDone={(keys) => {
          if (busy) return
          // What was typed and not yet saved is saved first; a refusal keeps the dialog open.
          const values = nonEmpty({ ...defaults, ...drafts }, keys)
          if (Object.keys(values).length === 0) {
            close()
            return
          }
          report(null)
          setFinishing(true)
          save.mutate(
            { id: agentId, values },
            {
              onSuccess: close,
              onError: (err) => {
                setFinishing(false)
                report(unwrapIpcError(err))
              }
            }
          )
        }}
        onLater={close}
      />
    ) : null

  return {
    open: (openOptions) => {
      report(null)
      setEdit(openOptions?.mode === 'edit' ? { focus: openOptions.focus ?? null, seq: Date.now() } : null)
      setOpenedHere(true)
    },
    dialog: (
      <>
        {dialog}
        {switchPrompt}
      </>
    )
  }
}

function StatusMark({ status, label = status }: { status: FinishSetupStatus; label?: string }): React.JSX.Element {
  const ok = status === 'Connected automatically' || status === 'Connected' || status === 'Protected' || status === 'Set on this computer'
  const warn = status === 'Missing' || status === 'Account unavailable' || status === 'Enter again'
  const Icon = status === 'Protected' ? ShieldCheck : ok ? CheckCircle2 : warn ? AlertTriangle : Circle
  const tone = ok
    ? 'text-[var(--color-severity-ok-text)]'
    : warn
      ? 'text-[var(--color-severity-warning-text)]'
      : 'text-[var(--color-text-muted)]'
  return (
    <span className={`flex min-w-0 max-w-[60%] shrink-0 items-center gap-1 text-[13px] ${tone}`} title={label}>
      <Icon size={14} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  )
}

export function FinishSetupDialog({
  agentId,
  name,
  mode = 'setup',
  focus = null,
  focusSeq = 0,
  autoAttached,
  drafts,
  defaults,
  onDefaults,
  onDraft,
  error,
  notice,
  held,
  busy,
  unsaved,
  attachingKey,
  savingKeys,
  finishing,
  opening,
  onUse,
  onOpenEnv,
  onSave,
  onDone,
  onLater
}: {
  agentId: string
  name: string
  /** `edit`: Edit credentials, with Done alone in the footer. */
  mode?: FinishSetupMode
  /** The slot whose row is scrolled to and focused once (edit mode). */
  focus?: string | null
  /** Which opening asked for `focus`: a new one focuses again. */
  focusSeq?: number
  autoAttached: readonly string[]
  drafts: Record<string, string>
  /** Declared fields' defaults by `.env` name; `drafts` win. */
  defaults: Record<string, string>
  onDefaults: (defaults: Record<string, string>) => void
  onDraft: (key: string, value: string) => void
  error: string | null
  /** A note that is not an error (Open credentials/.env revealed the file instead). */
  notice: string | null
  /** A held slot's account actions; without them its account line has no button. */
  held?: HeldAccountActions
  busy: boolean
  /** Something typed is not saved: the backdrop and Escape then close nothing. */
  unsaved: boolean
  attachingKey: string | null
  savingKeys: readonly string[]
  /** Done is saving what was typed before it closes. */
  finishing: boolean
  /** Open credentials/.env is running. */
  opening: boolean
  onUse: (option: CredentialSetupOption) => void
  onOpenEnv: () => void
  onSave: (keys: string[], onSaved: () => void) => void
  onDone: (keys: string[]) => void
  onLater: () => void
}): React.JSX.Element {
  const laterRef = useRef<HTMLButtonElement>(null)
  const doneRef = useRef<HTMLButtonElement>(null)
  const setup = useCredentialSetup(agentId)
  const google = useSlotAuthorize(agentId)
  const oauthAccount = setup.data?.oauthAccount ?? false
  const slots = setup.data?.slots ?? []
  const merged = new Map(slots.map((slot) => [slot, mergedSkillSlot(setup.data, slot)] as const))
  // Those an agent slot's row stands for are not listed again.
  const skillSlots = (setup.data?.skillSlots ?? []).filter((skillSlot) => ![...merged.values()].includes(skillSlot))
  const signInKey = (slot: CredentialSetupSlot): string => setup.data ? slotSignInKey(setup.data, slot) : slot.name
  /** Where the slot's sign-in stands: under its key, or the one it was started with before a plugin came or went. */
  const flowKey = (slot: CredentialSetupSlot): string => google.waitingKey(setup.data ? slotSignInKeys(setup.data, slot) : [slot.name], slot.type)
  // An `oauth2_app` slot with no application of its own (a record to create, or one without) offers what its line lists:
  // for an agent slot the account's applications; for a skill or plugin slot, or an agent slot they declare too, those Core matches to its Service URI
  // (`slotOAuthApps`, in Core's order), or the account's list where Core cannot match.
  const needsApp = (slot: Pick<CredentialSetupSlot, 'type' | 'oauth' | 'renewsApp'>): boolean => slot.type === 'oauth2_app' && slot.oauth === 'authorize' && !slot.renewsApp
  const appsQuery = useOAuthApps(agentId, slots.some((slot) => needsApp(slot) && !slot.skillSlot) && oauthAccount)
  const oauthApps: AuthorizeApps = appsQuery.isLoading ? { loading: true, list: [], matched: false } : { loading: false, list: appsQuery.isError ? null : appsQuery.data ?? [], matched: false }
  const userId = useAuthStore((s) => s.currentUser?.id)
  const appSkillSlots = oauthAccount ? [...new Set([
    ...slots.filter((slot) => needsApp(slot) && slot.skillSlot).map(signInKey),
    ...skillSlots.filter(needsApp).map((slot) => `skill:${slot.slot}`)
  ])] : []
  const slotAppQueries = useQueries({ queries: appSkillSlots.map((key) => slotOAuthAppsQueryOptions(userId, agentId, key, true)) })
  const slotAppsOf = (key: string): AuthorizeApps => {
    const query = slotAppQueries[appSkillSlots.indexOf(key)]
    if (!query || query.isLoading) return { loading: true, list: [], matched: false }
    if (query.isError || !query.data) return { loading: false, list: null, matched: false }
    return { loading: false, list: query.data.apps, matched: query.data.matched }
  }
  /** An OAuth slot's authorize line: the slot's key (`skill:<slot>` for a skill slot) and the record a Reconnect renews. */
  const authorizeOf = (slot: Pick<CredentialSetupSlot, 'type' | 'oauth' | 'attached' | 'notReady' | 'renewsApp'>, key: string, matchedApps: boolean, waiting = key): AuthorizeProps | null => slot.oauth ? {
    action: slot.oauth, account: oauthAccount, state: google.stateOf(waiting), type: slot.type,
    apps: slot.type === 'oauth2_app' && !slot.renewsApp ? (matchedApps ? slotAppsOf(key) : oauthApps) : null, ownApp: slot.renewsApp ?? null,
    renews: slot.oauth === 'reconnect' ? (slot.attached?.credential ?? slot.notReady) : null,
    onAuthorize: (oauthAppId) => google.authorize(key, oauthAppId), onReopen: () => google.reopen(waiting), onCancel: () => google.cancel(waiting)
  } : null
  // Credentials Lock on: what is saved here goes into the lock, and a slot it fills reads Protected.
  const locked = !!useCredentialsLockStatus(agentId).data?.enabled
  // The lock's local rows: a protected slot's attached record is drawn by its row, with its actions.
  const protectedQuery = useProtectedCredentials(locked ? agentId : null)
  const protectedRows = (protectedQuery.data ?? []).filter(isLocalProtectedRow)
  // A slot another build sealed is drawn by its lock row too (locked), whose Enter again… opens Replace….
  const protectedRowOf = (slot: Pick<CredentialSetupSlot, 'state' | 'attached'>): ProtectedCredentialDto | null =>
    slot.attached && slot.attached.credential.origin === 'local' && locked && (slot.state === 'connected' || slot.state === 'other_build')
      ? protectedRows.find((row) => row.ref === slot.attached!.credential.id) ?? null : null
  /** Rows holding a Replace… form or a Remove confirm, by slot: the backdrop and Escape then close nothing. */
  const [rowEditing, setRowEditing] = useState<Record<string, boolean>>({})
  const editingRow = Object.values(rowEditing).some(Boolean)
  /** Held slots whose "Use another credential instead" is open, by slot name. */
  const [another, setAnother] = useState<Record<string, boolean>>({})
  const hidden = hiddenKeys(slots, another)
  const defaultsNow = declaredDefaults(slots)
  const defaultsText = JSON.stringify(defaultsNow)
  useEffect(() => { onDefaults(defaultsNow) }, [defaultsText]) // eslint-disable-line react-hooks/exhaustive-deps
  const shownDrafts = { ...defaults, ...drafts }
  // Done saves a slot's declared defaults only once the user typed something for that slot; defaults alone write nothing.
  const doneKeys = slots.flatMap((slot) => {
    const slotKeys = keysOf(slot).filter((key) => !hidden.has(key))
    const typed = slotKeys.some((key) => (drafts[key] ?? '').trim() !== '')
    return slotKeys.filter((key) => typed || (drafts[key] ?? '').trim() !== '' || !(key in defaults))
  })
  // Only what is on screen guards Escape: a folded slot's fields are cleared as it folds, and never count.
  // A sign-in waiting in the browser keeps the dialog open while its line (and so its Cancel, the way out) is on
  // screen: the same condition the row renders the line on. Done, Finish later, Escape and the backdrop wait.
  const lineWaiting = (slot: { state: string; oauth: SlotOAuthAction | null }, key: string, signIn = key): boolean =>
    !!slot.oauth && !!oauthAccount && (slot.state === 'missing' || (slot.state === 'account_unavailable' && !!another[key]))
    && google.stateOf(signIn).phase === 'waiting'
  const signingIn = slots.some((slot) => lineWaiting(slot, slot.name, flowKey(slot)))
    || skillSlots.some((skillSlot) => lineWaiting(skillSlot, `skill:${skillSlot.slot}`))
  // Pressing Done or Finish later while it waits says why, under the buttons; gone once the sign-in ends.
  const [waitNote, setWaitNote] = useState(false)
  useEffect(() => { if (!signingIn) setWaitNote(false) }, [signingIn])
  const guarded = editingRow || signingIn || (unsaved && Object.entries(drafts).some(([key, value]) => value !== '' && !hidden.has(key)))
  const editing = mode === 'edit'
  // Edit mode: the asked-for slot's row is scrolled to and its first control focused, once per opening.
  // Here rather than in the row: this runs after the dialog shell focused its first button.
  const listRef = useRef<HTMLDivElement>(null)
  const focusedSeq = useRef<number | null>(null)
  useEffect(() => {
    if (!focus || focusedSeq.current === focusSeq || !setup.data || !listRef.current) return
    const row = [...listRef.current.querySelectorAll<HTMLElement>('[data-slot-name]')].find((el) => el.dataset.slotName === focus)
    // A protected slot waits for its row's actions to arrive before it is focused.
    if (row?.hasAttribute('data-slot-protected') && !row.querySelector('[data-protected-ref]') && protectedQuery.isLoading) return
    focusedSeq.current = focusSeq
    if (!row) return
    row.scrollIntoView?.({ block: 'nearest' })
    const target = row.querySelector<HTMLElement>('[data-protected-ref] button[aria-expanded]') ??
      row.querySelector<HTMLElement>('input:not([disabled]):not([readonly]), button:not([disabled]), select:not([disabled]), textarea:not([disabled])')
    target?.focus()
  })
  const shownError = error ?? (setup.error ? unwrapIpcError(setup.error) : null)
  const toggleAnother = (slot: CredentialSetupSlot): void => {
    if (another[slot.name]) for (const key of keysOf(slot)) if ((drafts[key] ?? '') !== '') onDraft(key, '')
    setAnother((current) => ({ ...current, [slot.name]: !current[slot.name] }))
  }

  return (
    <DialogShell
      title={editing ? 'Edit credentials' : `Finish setting up ${name}`}
      pending={busy}
      onDismiss={guarded ? () => undefined : onLater}
      initialFocusRef={editing ? doneRef : laterRef}
      width="w-[36rem]"
      align="top"
    >
      <p className={DIALOG_TEXT}>
        {editing
          ? 'Credentials Lock keeps these values in Cinna, never in files. Nothing stored is shown; Reveal asks you to confirm.'
          : 'Credentials never travel with a shared agent. Connect each one here to run it on this computer.'}
      </p>
      <div ref={listRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto">
        {setup.isLoading && (
          <div className="flex h-[1lh] items-center gap-1.5 text-[13px] text-[var(--color-text-muted)]">
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            Reading this agent’s credentials…
          </div>
        )}
        {slots.map((slot) => {
          const skillSlot = merged.get(slot)
          return <SlotRow
            key={slot.name}
            slot={slot}
            detail={skillSlot ? neededBy(skillSlot, true) : undefined}
            emptyNote={skillSlot ? skillSlotNote(skillSlot) : agentSlotNote(slot)}
            authorize={authorizeOf(slot, signInKey(slot), !!slot.skillSlot, flowKey(slot))}
            status={skillSlot ? mergedStatus(slot, skillSlot, autoAttached, locked) : finishSetupStatus(slot, autoAttached, locked)}
            protectedSlot={isProtectedSlot(slot, locked)}
            protectedRow={protectedRowOf(slot)}
            locked={locked}
            agentId={agentId}
            agentName={name}
            onRowEditing={(open) => setRowEditing((current) => (!!current[slot.name] === open ? current : { ...current, [slot.name]: open }))}
            held={held}
            another={!!another[slot.name]}
            onAnother={() => toggleAnother(slot)}
            drafts={shownDrafts}
            typed={drafts}
            onDraft={onDraft}
            busy={busy}
            attachingKey={attachingKey}
            saving={savingKeys.some((key) => envKeysOf(slot).includes(key))}
            onUse={onUse}
            opening={opening}
            onOpenEnv={onOpenEnv}
            onSave={onSave}
          />
        })}
        {skillSlots.length > 0 && (
          <div className="space-y-2 pt-1">
            <div className={DIALOG_TEXT}>
              <span className="font-medium text-[var(--color-text)]">{skillSlots.some((slot) => slot.plugins?.length) ? 'Skills and plugins' : 'Skills'}</span> find these by Service URI. A missing one does not stop the agent; {skillSlots.some((slot) => slot.plugins?.length) ? 'it' : 'the skill'} fails when it needs it.
            </div>
            {skillSlots.map((skillSlot) => (
              <SlotRow
                key={`${skillSlot.type}:${skillSlot.slot}`}
                testId={`finish-setup-skill-slot-${skillSlot.slot}`}
                detail={neededBy(skillSlot)}
                emptyNote={skillSlotNote(skillSlot)}
                slot={asSlotRow(skillSlot)}
                authorize={authorizeOf(skillSlot, `skill:${skillSlot.slot}`, true)}
                status={skillSlotStatus(skillSlot, autoAttached)}
                protectedRow={skillSlot.state === 'other_build' ? protectedRowOf(skillSlot) : null}
                locked={locked}
                agentId={agentId}
                agentName={name}
                onRowEditing={(open) => setRowEditing((current) => (!!current[`skill:${skillSlot.slot}`] === open ? current : { ...current, [`skill:${skillSlot.slot}`]: open }))}
                held={held}
                another={!!another[`skill:${skillSlot.slot}`]}
                onAnother={() => setAnother((current) => ({ ...current, [`skill:${skillSlot.slot}`]: !current[`skill:${skillSlot.slot}`] }))}
                drafts={shownDrafts}
                typed={drafts}
                onDraft={onDraft}
                busy={busy}
                attachingKey={attachingKey}
                saving={false}
                onUse={onUse}
                opening={opening}
                onOpenEnv={onOpenEnv}
                onSave={onSave}
              />
            ))}
          </div>
        )}
      </div>
      {/* The shared footer: a refusal or notice goes under the buttons, and the scrolling list above gives up the room. */}
      <DialogFooter error={shownError} notice={signingIn && waitNote ? SIGN_IN_WAIT_NOTE : notice}>
        {/* Edit mode: Done alone, which closes (saving a typed draft first); Escape and the backdrop still close. */}
        {!editing && (
          <button ref={laterRef} type="button" className={`${CANCEL} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`} disabled={busy} aria-disabled={signingIn || undefined} onClick={() => { if (signingIn) setWaitNote(true); else onLater() }}>
            Finish later
          </button>
        )}
        <button ref={doneRef} type="button" className={`${PRIMARY} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`} disabled={busy} aria-disabled={signingIn || undefined} onClick={() => { if (signingIn) setWaitNote(true); else onDone(doneKeys) }}>
          {finishing ? <Loader2 size={14} className="animate-spin" aria-label="Saving" /> : 'Done'}
        </button>
      </DialogFooter>
    </DialogShell>
  )
}

/**
 * A `.env` name with its field part legible: the prefix is dimmed and gives
 * way first, so `ACME_PORTAL_LOGIN` and `ACME_PORTAL_PASSWORD` stay apart at
 * the narrowest window. The full name is the tooltip.
 */
function KeyName({ name, prefix }: { name: string; prefix: string | null }): React.JSX.Element {
  const split = prefix && name.startsWith(prefix) && name.length > prefix.length
  return (
    <span className="flex w-48 shrink-0 font-mono text-[12px]" title={name}>
      {split ? (
        <>
          <span className="min-w-0 truncate text-[var(--color-text-muted)]">{prefix}</span>
          <span className="shrink-0 text-[var(--color-text)]">{name.slice(prefix.length)}</span>
        </>
      ) : (
        <span className="min-w-0 truncate text-[var(--color-text)]">{name}</span>
      )}
    </span>
  )
}

/**
 * A declared parameter's name in KeyName's column: its label (the `.env` name in the tooltip), `*` when
 * required, "optional" otherwise, as the Settings form marks it.
 */
/** The token's row in a slot that declares fields: named like the declared ones. */
const TOKEN_FIELD: ApiTokenDeclaredField = { key: 'api_token', label: 'API token', required: true, secret: true }

function DeclaredName({ name, field }: { name: string; field: ApiTokenDeclaredField }): React.JSX.Element {
  return (
    <span className="flex w-48 shrink-0 items-baseline gap-1 text-[13px]" title={name}>
      <span className="min-w-0 truncate text-[var(--color-text)]">{field.label}</span>
      {field.required
        ? <span aria-hidden="true" className="shrink-0 text-[var(--color-danger)]">*</span>
        : <span className="shrink-0 text-[12px] text-[var(--color-text-muted)]">optional</span>}
    </span>
  )
}

/**
 * The OAuth applications an `oauth2_app` slot's line offers: `list` null when they could not be read (Authorize then
 * asks main, which answers why). `matched`: Core matched them to the slot's Service URI (a skill or plugin slot), so an
 * empty list means none on this server serves it; otherwise they are the account's whole list.
 */
interface AuthorizeApps { loading: boolean; list: OAuthAppDto[] | null; matched: boolean }
/** Under the footer's buttons when Done or Finish later is pressed while a sign-in waits. */
export const SIGN_IN_WAIT_NOTE = 'Finish or cancel the sign-in first: Cancel is beside “Finish in your browser…”.'
/** A missing OAuth slot's authorize line, as the dialog wires it. */
interface AuthorizeProps {
  action: SlotOAuthAction
  /** The active profile has a Cinna account to create the record in. */
  account: boolean
  state: SlotAuthorizeState
  /** The slot's type: Google's lines name Google, an `oauth2_app` one its application. */
  type: string
  /** `oauth2_app` only: the applications a new record can sign in with; null for any other type. */
  apps: AuthorizeApps | null
  /** The application of the record this renews, when it has one: named instead of a choice. */
  ownApp: string | null
  /** A Reconnect's record, for naming what expired; null for an Authorize. */
  renews: ServiceCredentialDto | null
  /** `oauthAppId`: the application chosen in the line's picker (several applications). */
  onAuthorize: (oauthAppId?: string | null) => void
  onReopen: () => void
  onCancel: () => void
}

/**
 * The authorize line's height: a `CredentialRow`'s, which is what replaces it when the slot turns
 * Connected in place — its `py-2.5`, one 14px line at the body's 1.5 leading, and its 1px borders —
 * so the card keeps its height through the change (rule 1). Set at 14px so `1.5em` is that line.
 */
const AUTHORIZE_LINE = 'flex h-[calc(1.25rem+1.5em+2px)] items-center gap-2 text-[14px]'
const BLOCKED = 'Finish the other sign-in first.'
/** The line's application picker: a compact select, as tall as the Authorize button beside it. */
const APP_SELECT = 'min-w-0 max-w-[12rem] shrink truncate rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[13px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none disabled:opacity-60'
const NO_OAUTH_APPS = 'No OAuth application is set up on Cinna yet. Ask an administrator to register one.'

/**
 * One line, one height in every state, so the row never changes height while the sign-in runs (rule 1):
 * Authorize (Reconnect for an expired grant), then the wait for the browser, then Authorize again. Always
 * secondary: Done is the dialog's one primary. While waiting, Cancel sits left of Reopen browser, so the
 * Authorize that follows a Cancel lands where Reopen browser was and a double click on Cancel restarts nothing.
 */
function AuthorizeLine({ authorize, offered }: { authorize: AuthorizeProps; offered: boolean }): React.JSX.Element {
  const { action, account, state, apps } = authorize
  const label = action === 'reconnect' ? 'Reconnect' : 'Sign in'
  // An `oauth2_app` Authorize picks its application here when the account has several (the first preselected).
  const [picked, setPicked] = useState<string | null>(null)
  const appList = action === 'authorize' && apps ? apps.list : null
  const chosen = appList?.find((app) => app.id === picked) ?? appList?.[0] ?? null
  if (!account) {
    return (
      <div data-testid="authorize-line" className={`${AUTHORIZE_LINE} text-[var(--color-text-muted)]`}>
        <span className="text-[13px]">Sign in to Cinna to authorize it.</span>
      </div>
    )
  }
  if (state.phase === 'waiting') {
    return (
      <div data-testid="authorize-line" className={AUTHORIZE_LINE}>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] text-[var(--color-text-secondary)]">
          <Loader2 size={13} className="shrink-0 animate-spin" aria-hidden="true" />
          <span className="truncate">Finish in your browser…</span>
        </span>
        {/* A button's shell like Reopen browser's: while it waits this is the dialog's only way out. */}
        <button type="button" className={`${SECONDARY} !py-1`} onClick={authorize.onCancel}>Cancel</button>
        <button type="button" className={`${SECONDARY} !py-1`} onClick={authorize.onReopen}>Reopen browser</button>
      </div>
    )
  }
  const blocked = state.phase === 'blocked'
  const google = authorize.type !== 'oauth2_app'
  // An `oauth2_app` Authorize: nothing to sign in with yet says so, and offers no button.
  if (!blocked && apps && action === 'authorize' && !apps.loading && appList?.length === 0) {
    const none = apps.matched ? noMatchingOAuthAppText() : NO_OAUTH_APPS
    return (
      <div data-testid="authorize-line" className={AUTHORIZE_LINE}>
        <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-muted)]" title={none}>{none}</span>
      </div>
    )
  }
  const several = !blocked && !!appList && appList.length > 1
  const renewed = authorize.renews?.oauthAppName || authorize.renews?.name
  const sentence = blocked ? BLOCKED
    : google ? (offered ? 'or connect another Google account' : action === 'reconnect' ? 'Its Google access expired. Sign in again to reconnect it.' : 'Sign in with Google to connect it.')
    : several ? (offered ? 'or connect another account with' : 'Sign in with')
    : offered ? 'or connect another account'
    : action === 'reconnect' ? (renewed ? `Its ${renewed} access expired. Sign in again to reconnect it.` : 'Its access expired. Sign in again to reconnect it.')
    : authorize.ownApp ? `Sign in with ${authorize.ownApp} to connect it.`
    : appList?.length === 1 ? `Sign in with ${appList[0].name} to connect it.` : 'Sign in to connect it.'
  // While the applications load, the line already reads as it will; only Authorize waits.
  const waitingForApps = !!apps && action === 'authorize' && apps.loading
  const inert = blocked || state.phase === 'starting' || waitingForApps
  return (
    <div data-testid="authorize-line" className={AUTHORIZE_LINE}>
      <span className={`min-w-0 truncate text-[13px] text-[var(--color-text-muted)] ${several ? '' : 'flex-1'}`} title={sentence}>{sentence}</span>
      {several && (
        <span className="flex min-w-0 flex-1">
          <select aria-label="OAuth application" className={APP_SELECT} value={chosen?.id ?? ''} disabled={state.phase === 'starting'} onChange={(event) => setPicked(event.target.value)}>
            {appList!.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
          </select>
        </span>
      )}
      {/* While the applications load there is no button: it would vanish from under the pointer if the list is empty. */}
      {!waitingForApps && <button
        type="button"
        className={`${SECONDARY} min-w-[5.5rem] !py-1 ${blocked ? 'cursor-not-allowed opacity-50' : ''}`}
        aria-disabled={inert || undefined}
        title={blocked ? BLOCKED : undefined}
        onClick={() => {
          if (!inert) authorize.onAuthorize(chosen?.id ?? null)
        }}
      >
        {state.phase === 'starting' ? <Loader2 size={13} className="animate-spin" aria-label="Opening the browser" /> : label}
      </button>}
    </div>
  )
}

/** The dialog's secondary button, as {@link UnavailableAccountButton} draws its action in a held slot. */
function HeldButton({ children, ...props }: AccountButtonProps): React.JSX.Element {
  return <button type="button" className={`${SECONDARY} !py-1`} {...props}>{children}</button>
}

/**
 * A held slot's account line, one button tall in every state: where the credential comes from, the
 * account in its standard "Name <email> host" form (the slot's status above already says why), then
 * the composer's action for it. A failure of that action replaces the line until the next try, so
 * it lands where it was taken and moves nothing (rules 1, 6).
 */
function HeldAccountLine({ account, actions }: { account: UnavailableCredentialAccount | null; actions?: HeldAccountActions }): React.JSX.Element {
  const { data: users } = useUsers()
  const [linkError, setLinkError] = useState<string | null>(null)
  const failure = account && actions ? actions.failure(account) : null
  const reference = account ? unavailableAccountReference(account, users) : null
  // Who, in the standard form; the host is a link once the profile's server is known. Nothing names
  // a removed or unknown account: its line is the sentence ("A removed account held its credential.").
  const sentence = failure && account ? accountFailureSentence(account, failure)
    : linkError ?? (account?.name ? `From ${unavailableAccountName(account)}` : heldSlotSentence(account))
  return (
    <div data-testid="held-account-line" className="flex h-9 items-center gap-2">
      {failure || linkError || !reference ? (
        <span role={failure || linkError ? 'alert' : undefined} title={failure && account ? accountFailureTitle(account, failure) : sentence}
          className={`min-w-0 flex-1 truncate text-[13px] ${failure || linkError ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-secondary)]'}`}>
          {sentence}
        </span>
      ) : (
        <span className="flex min-w-0 flex-1 items-baseline gap-1 text-[13px] text-[var(--color-text-secondary)]">
          <span className="shrink-0">From</span>
          <AccountReferenceLabel reference={reference} onError={setLinkError} squeezeEmail />
        </span>
      )}
      {account && actions && <UnavailableAccountButton account={account} actions={actions} Button={HeldButton} iconSize={13} />}
    </div>
  )
}

function SlotRow({
  slot,
  testId,
  detail,
  emptyNote,
  authorize = null,
  status,
  protectedSlot = false,
  protectedRow = null,
  locked = false,
  agentId = null,
  agentName = '',
  onRowEditing,
  held,
  another = false,
  onAnother,
  drafts,
  typed,
  onDraft,
  busy,
  attachingKey,
  saving,
  onUse,
  opening,
  onOpenEnv,
  onSave
}: {
  slot: CredentialSetupSlot
  /** Defaults to `finish-setup-slot-<name>`. */
  testId?: string
  /** One line under the name (a skill slot's "Needed by …"). */
  detail?: string
  /** What a missing slot with nothing to offer says; defaults to the agent slot's sentence, and null says nothing. */
  emptyNote?: string | null
  /** A missing OAuth slot's authorize line; null for any other slot. */
  authorize?: AuthorizeProps | null
  status: FinishSetupStatus
  /** Filled by a local record Credentials Lock keeps: that record is drawn by its lock row. */
  protectedSlot?: boolean
  /**
   * The lock's row for the attached record (Replace…, Reveal, Remove; a file's Save a copy…).
   * Null until it is read, when the plain row stands in, with no actions.
   */
  protectedRow?: ProtectedCredentialDto | null
  /** The agent's Credentials Lock is on: a fieldless slot offers no Open credentials/.env. */
  locked?: boolean
  /** The agent, for the protected row's calls. */
  agentId?: string | null
  /** The agent's name, for the protected row's Remove confirm. */
  agentName?: string
  /** A Replace… form or Remove confirm opened (true) or closed (false) on the protected row. */
  onRowEditing?: (open: boolean) => void
  held?: HeldAccountActions
  /** A held slot's "Use another credential instead" is open (owned by the dialog, which saves only what is shown). */
  another?: boolean
  onAnother?: () => void
  drafts: Record<string, string>
  /** What the user typed, without the declared defaults `drafts` shows: Save needs something typed, so defaults alone write nothing. */
  typed: Record<string, string>
  onDraft: (key: string, value: string) => void
  busy: boolean
  attachingKey: string | null
  saving: boolean
  onUse: (option: CredentialSetupOption) => void
  opening: boolean
  onOpenEnv: () => void
  onSave: (keys: string[], onSaved: () => void) => void
}): React.JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null)
  /** Held by an account that cannot supply it now: what would attach another waits behind "Use another credential instead". */
  const heldSlot = slot.state === 'account_unavailable'
  /**
   * Sealed by another build: its record is entered again (Enter again…), since an attachment decides over `.env`;
   * what would replace it waits behind the same disclosure.
   */
  const otherBuild = slot.state === 'other_build'
  const alternatives = !behindDisclosure(slot) || another
  /** Unlocked: Enter again… opens the record's Settings form under its row (the Credentials tab's path). */
  const enterInline = otherBuild && !locked && slot.attached?.credential.origin === 'local'
  const [entering, setEntering] = useState(false)
  const enter = (open: boolean): void => {
    setEntering(open)
    onRowEditing?.(open)
  }
  // Read again as entered (or changed elsewhere): the form goes with the state, and stops guarding Escape.
  useEffect(() => {
    if (entering && !enterInline) enter(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entering, enterInline])
  const keys = alternatives ? keysOf(slot) : []
  const declared = declaredEnvFields(slot)
  /** No `fields`: the kit reads any `<prefix><FIELD>`, so there is no name to ask for. */
  const fieldless = alternatives && slot.state !== 'connected' && slot.expectedKeys.length === 0 && slot.envPrefix !== null
  /** Set names the user chose to replace: they show a field again until saved or cancelled. */
  const [replacing, setReplacing] = useState<string[]>([])
  /**
   * Bumped once a save has landed and the slot was read again: focus then
   * stays in this row — its next empty field, else its first Replace.
   */
  const [saved, setSaved] = useState(0)
  /** Where focus goes once the element it names mounts: a Replace's field, or a Cancel's Replace. */
  const focusNext = useRef<string | null>(null)
  const focusOnMount = (id: string) => (el: HTMLElement | null): void => {
    if (el && focusNext.current === id) {
      focusNext.current = null
      el.focus()
    }
  }
  const editable = keys.filter((key) => !slot.presentKeys.includes(key) || replacing.includes(key))
  const canSave = editable.some((key) => (typed[key] ?? '').trim() !== '')

  useEffect(() => {
    if (saved === 0 || !rowRef.current) return
    const empty = [...rowRef.current.querySelectorAll<HTMLInputElement>('input[type="password"], input[data-env-field]')].find((input) => input.value === '')
    ;(empty ?? rowRef.current.querySelector<HTMLElement>('[data-replace]'))?.focus()
  }, [saved])

  const save = (): void =>
    onSave(editable, () => {
      setReplacing([])
      setSaved((count) => count + 1)
    })
  const replace = (key: string): void => {
    focusNext.current = `field:${key}`
    setReplacing((current) => [...current, key])
  }
  const cancel = (key: string): void => {
    focusNext.current = `replace:${key}`
    onDraft(key, '')
    setReplacing((current) => current.filter((k) => k !== key))
  }

  return (
    <div
      ref={rowRef}
      data-testid={testId ?? `finish-setup-slot-${slot.name}`}
      // An agent slot is found by name for Edit credentials' focus; a skill slot is not one.
      data-slot-name={testId ? undefined : slot.name}
      data-slot-protected={protectedSlot || (otherBuild && locked) || undefined}
      className="space-y-1.5 rounded-md border border-[var(--color-border)] px-3 py-2"
    >
      <div className="flex h-6 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-[var(--color-text)]" title={slot.name}>
          {slot.name}
        </span>
        <StatusMark status={status} label={heldSlot && slot.account ? unavailableAccountReason(slot.account) : status} />
      </div>
      {detail && (
        <div className="h-5 truncate text-[13px] leading-5 text-[var(--color-text-muted)]" title={detail}>
          {detail}
        </div>
      )}

      {slot.attached && ((protectedSlot || otherBuild) && protectedRow && agentId ? (
        // Another build's: its health says it once, and Enter again… opens the row's Replace… form.
        <ProtectedValuesList agentId={agentId} agentName={agentName} rows={[protectedRow]} onEditingChange={onRowEditing} badge={false}
          {...(otherBuild ? { healthOf: () => attachmentDtoHealth(slot.attached!), enterAgain: () => true } : {})} />
      ) : (
        <CredentialRow
          name={slot.attached.credential.name}
          type={slot.attached.credential.type}
          serviceUri={slot.attached.credential.serviceUri}
          health={attachmentDtoHealth({ credential: slot.attached.credential, state: slot.attached.state, sealedBy: slot.attached.sealedBy })}
          ownership={credentialOwnership(slot.attached.credential)}
          actions={enterInline ? (
            <button
              type="button"
              className={`${SECONDARY} !py-1`}
              title={`Enter ${slot.attached.credential.name}’s values again on this computer`}
              aria-label={`Enter ${slot.attached.credential.name} again`}
              aria-expanded={entering}
              disabled={entering}
              onClick={() => enter(true)}
            >
              Enter again…
            </button>
          ) : undefined}
        >
          {enterInline && (
            <AnimatedCollapse open={entering}>
              <div className="border-t border-[var(--color-border)] px-4 py-3">
                {entering && <LocalCredentialForm framed={false} type={slot.attached.credential.type as LocalCredentialType} record={slot.attached.credential} mustReplace onClose={() => enter(false)} />}
              </div>
            </AnimatedCollapse>
          )}
        </CredentialRow>
      ))}

      {heldSlot && <HeldAccountLine account={slot.account} actions={held} />}
      {/* One line in both states: opening it lengthens the card below and moves nothing above (rule 1). */}
      {behindDisclosure(slot) && (slot.options.length > 0 || slot.expectedKeys.length > 0 || slot.envPrefix !== null || !!authorize) && (
        <div className="flex h-5 items-center">
          <button
            type="button"
            aria-expanded={another}
            className="text-[13px] leading-5 text-[var(--color-accent)] underline underline-offset-2 hover:text-[var(--color-accent-hover)]"
            onClick={onAnother}
          >
            {another ? (heldSlot ? 'Keep the account’s credential' : 'Keep this credential') : 'Use another credential instead'}
          </button>
        </div>
      )}

      {alternatives && slot.options.map((option) => (
        <CredentialRow
          key={optionKey(option)}
          name={option.credential.name}
          type={option.credential.type}
          serviceUri={option.credential.serviceUri}
          health={credentialHealth(option.credential)}
          ownership={credentialOwnership(option.credential)}
          actions={
            <button
              type="button"
              className={`${SECONDARY} min-w-[5rem] !py-1`}
              title={`Use ${option.credential.name}`}
              aria-disabled={busy}
              onClick={() => onUse(option)}
            >
              {attachingKey === optionKey(option) ? (
                <Loader2 size={13} className="animate-spin" aria-label="Connecting" />
              ) : (
                'Use this'
              )}
            </button>
          }
        />
      ))}

      {(keys.length > 0 || fieldless) && slot.options.length > 0 && (
        <div className="h-5 text-[13px] leading-5 text-[var(--color-text-muted)]">or enter it on this computer</div>
      )}

      {keys.length > 0 && (
        <>
          {keys.map((key) => {
            // A slot that declares fields labels its token like them, so the block has one template (the `.env` name stays in the title).
            const declaredField = declared.get(key) ?? (declared.size > 0 && slot.envPrefix !== null && key === `${slot.envPrefix}API_TOKEN` ? TOKEN_FIELD : undefined)
            return <Fragment key={key}>{editable.includes(key) ? (
              <div className="flex h-9 items-center gap-2">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  {declaredField ? <DeclaredName name={key} field={declaredField} /> : <KeyName name={key} prefix={slot.envPrefix} />}
                  <input
                    ref={focusOnMount(`field:${key}`)}
                    data-env-field
                    type={declaredField && !declaredField.secret ? 'text' : 'password'}
                    aria-label={declaredField?.label ?? key}
                    placeholder={declaredField?.placeholder}
                    autoComplete="off"
                    spellCheck={false}
                    value={drafts[key] ?? ''}
                    // Read-only, not disabled, while a write runs: a disabled field drops focus to the page.
                    readOnly={busy}
                    onChange={(event) => onDraft(key, event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && canSave) save()
                    }}
                    className={`min-w-0 flex-1 ${FIELD_BASE} !py-1`}
                  />
                </label>
                {replacing.includes(key) && slot.presentKeys.includes(key) && (
                  <button
                    type="button"
                    className={`${CANCEL} min-w-[5rem] !py-1`}
                    title={`Keep the saved ${key}`}
                    aria-disabled={busy}
                    onClick={() => {
                      if (!busy) cancel(key)
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            ) : (
              <div className="flex h-9 items-center gap-2">
                {declaredField ? <DeclaredName name={key} field={declaredField} /> : <KeyName name={key} prefix={slot.envPrefix} />}
                <span className="flex min-w-0 flex-1 items-center gap-1 text-[13px] text-[var(--color-text-secondary)]">
                  <CheckCircle2 size={14} aria-hidden="true" className="text-[var(--color-severity-ok-text)]" />
                  Set
                </span>
                <button
                  ref={focusOnMount(`replace:${key}`)}
                  type="button"
                  data-replace
                  className={`${SECONDARY} min-w-[5rem] !py-1`}
                  title={`Replace ${key}`}
                  onClick={() => replace(key)}
                >
                  Replace
                </button>
              </div>
            )}
            {/* In both states, so a Replace or a save moves nothing under it (rule 1). */}
            {declaredField?.description && (
              <div className="pl-[12.5rem] text-[13px] leading-5 text-[var(--color-text-muted)]">{declaredField.description}</div>
            )}
            </Fragment>
          })}
          {/* Only while a name is editable; it comes and goes with Replace, Cancel and a save, never with typing. */}
          {editable.length > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                className={`${SECONDARY} min-w-[5rem] !py-1`}
                disabled={!canSave}
                aria-disabled={busy}
                onClick={() => {
                  if (!busy) save()
                }}
              >
                {saving ? <Loader2 size={13} className="animate-spin" aria-label="Saving" /> : 'Save'}
              </button>
            </div>
          )}
        </>
      )}

      {fieldless && (
        <div className="flex h-9 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-secondary)]" title={`${slot.envPrefix}<FIELD>`}>
            Set <code className="font-mono">{slot.envPrefix}…</code> names in credentials/.env
          </span>
          {/* Locked: nothing opens the file here; the lock takes the slot type's names from it within seconds. */}
          {!locked && (
            <button
              type="button"
              className={`${SECONDARY} !py-1`}
              aria-disabled={opening}
              onClick={onOpenEnv}
            >
              Open credentials/.env
            </button>
          )}
        </div>
      )}

      {slot.state === 'missing' && !slot.attached && slot.options.length === 0 && keys.length === 0 && !fieldless && emptyNote !== null && (
        <div className="h-5 truncate text-[13px] leading-5 text-[var(--color-text-muted)]" title={emptyNote}>
          {emptyNote ?? 'None of your credentials fits it. Attach one on the Credentials tab.'}
        </div>
      )}

      {authorize && (slot.state === 'missing' || (heldSlot && another)) && <AuthorizeLine authorize={authorize} offered={slot.options.length > 0} />}
      {/* Only when there is one, last in the card: it lengthens the card and moves nothing above it (rule 1). */}
      {authorize && (slot.state === 'missing' || (heldSlot && another)) && authorize.account && authorize.state.error && (
        <p role="alert" className="text-[13px] text-[var(--color-danger)]">{authorize.state.error}</p>
      )}
    </div>
  )
}
