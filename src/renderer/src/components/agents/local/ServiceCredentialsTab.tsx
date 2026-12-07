import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Pencil, Plus, Unlink } from 'lucide-react'
import type { LocalAgentDto } from '../../../../../shared/localAgents'
import type { LocalCredentialType, OAuthConnectFlow, ServiceCredentialAttachmentDto, UnavailableCredentialAccount } from '../../../../../shared/serviceCredentials'
import type { ProtectedCredentialDto } from '../../../../../shared/credentialsLock'
import { useCredentialsLockStatus, useProtectedCredentials } from '../../../hooks/useCredentialsLock'
import { needsHelperUpdate } from '../../../utils/credentialsLockText'
import { credentialResult, oauthFlowKey, useAgentCredentialAccounts, useCredentialAttachOptions, useCredentialAttachments, useOAuthConnectFlow } from '../../../hooks/useServiceCredentials'
import { useUsers } from '../../../hooks/useAuth'
import { accountFailureSentence, accountFailureTitle, unavailableAccountLabel, unavailableAccountName, unavailableAccountReference, UnavailableAccountButton, useUnavailableAccountActions } from '../../chat/composerAccountNotices'
import { unwrapIpcError } from '../../../utils/ipcError'
import { CredentialAttachModal } from './CredentialAttachModal'
import { UpdateCredentialHelperButton, useCredentialHelperStatus } from './UpdateCredentialHelperButton'
import { credentialTypeName, credentialTypeTitle, LocalCredentialForm } from '../../settings/LocalCredentialForm'
import { AnimatedCollapse } from '../../ui/AnimatedCollapse'
import { isLocalProtectedRow, ProtectedValuesList } from './security/ProtectedValuesList'
import { CredentialsOutsideRow } from './security/CredentialsOutsideRow'
import { useEditCredentials } from './useEditCredentials'
import { CredentialsCard, useOpenCredentialsFile } from './ReadOnlyCards'
import { VaultDetailsGate } from './security/VaultLockedCard'
import { AccountReferenceLabel, CredentialRow, ManageCredentialButton } from '../../settings/CredentialRow'
import { SettingsButton, SettingsIconButton, SettingsInfoTip, SettingsRow, SettingsRows, SettingsSection } from '../../settings/SettingsLayout'
import { accountReference, attachmentDtoHealth, credentialManageUrl, credentialOwnership, oauthAccountLabel, oauthFlowHealth, oauthProvider, type AccountReference } from '../../settings/credentialPresentation'

/** The row's name: the record's, or what stands in for a record that cannot be read. */
function attachmentName(a: ServiceCredentialAttachmentDto): string {
  // An unavailable account's credential names stay in main; its group heading says whose it is.
  if (a.state === 'account_unavailable') return 'Hidden until its account is available'
  return a.credential?.name ?? 'Missing credential'
}
export function ServiceCredentialsTab({ agent, addRequested = false, onAddHandled }: {
  agent: LocalAgentDto
  /** The header's Quick actions asked for this tab's add dialog; `onAddHandled` once it opened, or cannot. */
  addRequested?: boolean
  onAddHandled?: () => void
}) {
  const attached = useCredentialAttachments(agent.id)
  const env = useOpenCredentialsFile(agent)
  const helper = useCredentialHelperStatus(agent.id, agent.kind === 'kit')
  const [picking, setPicking] = useState(false), [pending, setPending] = useState(false), [error, setError] = useState('')
  const queryClient = useQueryClient()
  // The accounts its credentials come from that cannot supply them now: each such group is headed by
  // the account, with the composer's label as its rows' status and its action (Switch, Re-authenticate).
  const unavailable = useAgentCredentialAccounts(agent)
  const { actions: accountActions, prompt: switchPrompt } = useUnavailableAccountActions()
  const { data: users } = useUsers()
  // Credentials Lock on (round 3): the tab is the one home of what it keeps. A local record it keeps is
  // drawn by its lock row (Protected, Replace…, Reveal, Remove), and Edit opens Edit credentials.
  const editCredentials = useEditCredentials(agent)
  const locked = editCredentials.locked
  const lockStatus = useCredentialsLockStatus(agent.vault ? null : agent.id).data
  const outside = locked ? lockStatus?.outside ?? [] : []
  const protectedQuery = useProtectedCredentials(locked ? agent.id : null)
  const protectedRows = locked ? (protectedQuery.data ?? []).filter(isLocalProtectedRow) : []
  const protectedOf = (a: ServiceCredentialAttachmentDto): ProtectedCredentialDto | undefined =>
    a.origin === 'local' ? protectedRows.find(row => row.ref === a.ref) : undefined
  // The declared slot a local attachment serves, as the scanner matched it.
  const slotOf = (a: ServiceCredentialAttachmentDto): string | null => agent.credentials.find(c => c.attachment?.credentialId === a.ref)?.name ?? null
  /** Unlocked: the attachment (`group:ref`) whose inline edit form is open; one at a time. */
  const [editingKey, setEditingKey] = useState<string | null>(null)
  /**
   * Groups whose lock rows hold a Replace… form or panel, or a Remove confirm: while one does, every
   * Edit, Detach and Attach waits, so nothing drops what is typed there or changes the list under it.
   */
  const [lockEditing, setLockEditing] = useState<Record<string, boolean>>({})
  const rowEditing = Object.values(lockEditing).some(Boolean)
  // Where Attach is disabled the request is dropped: the tab shows why.
  const attachBlocked = pending || rowEditing
  useEffect(() => {
    if (!addRequested) return
    if (!attachBlocked) setPicking(true)
    onAddHandled?.()
  }, [addRequested, attachBlocked, onAddHandled])
  /** An Edit opens nothing until the lock status is known, nor while a row holds a form. */
  const editBlocked = pending || rowEditing || editCredentials.pending
  // Reconnect starts the flow here and opens the attach modal on it: the modal shows a waiting flow.
  const reconnect = async (group: string, ref: string) => {
    setPending(true); setError('')
    try {
      const flow = credentialResult(await window.api.serviceCredentials.reconnectOAuth(agent.id, group, ref))
      queryClient.setQueryData(oauthFlowKey(agent.id), flow)
      setPicking(true)
    } catch (e) { setError(unwrapIpcError(e)) } finally { setPending(false) }
  }
  // Owned here, not in the modal: an attach outlives the modal closing. Every
  // list write (attach, detach) runs on one chain and applies its change
  // to the group's freshly read list, so no write overwrites another's result.
  const chain = useRef<Promise<unknown>>(Promise.resolve())
  const update = (group: string, change: (refs: string[]) => string[]): Promise<void> => {
    const run = chain.current.catch(() => {}).then(async () => {
      const fresh = (await attached.refetch()).data ?? []
      const refs = fresh.filter(v => v.group === group).map(v => v.ref), next = change(refs)
      if (next.join('\n') !== refs.join('\n')) credentialResult(await window.api.serviceCredentials.setAttachments(agent.id, group, next))
      await attached.refetch()
    })
    chain.current = run
    return run
  }
  const attach = (group: string, ref: string): Promise<void> => update(group, refs => refs.includes(ref) ? refs : [...refs, ref])
  // Credentials Lock: a record still sealed for this agent (it has no lock) is unsealed after the prompt main raises.
  const unseal = async () => {
    setPending(true); setError('')
    try {
      const result = await window.api.credentialsLock.unseal(agent.id)
      if (!result.ok) setError(result.message ?? 'Not unsealed: the confirmation was not given.')
      await attached.refetch()
    } catch (e) { setError(unwrapIpcError(e)) } finally { setPending(false) }
  }
  const edit = (group: string, change: (refs: string[]) => string[]) => {
    setPending(true); setError('')
    update(group, change).catch(e => setError(unwrapIpcError(e))).finally(() => setPending(false))
  }
  // A Google connect in progress (New or Reconnect) is shown here too, so leaving the modal does not
  // hide it (rule 6): on its record's row for a Reconnect, else as a row of its own in its account.
  const flowQuery = useOAuthConnectFlow(agent.id)
  const flow = flowQuery.data && flowQuery.data.state !== 'attached' ? flowQuery.data : null
  // An attached flow's record joins the list: fetch it now, so its row does not wait for the next refresh.
  const attachedFlow = flowQuery.data?.state === 'attached' ? flowQuery.data.id : null
  const refetchAttached = attached.refetch
  useEffect(() => { if (attachedFlow) void refetchAttached() }, [attachedFlow, refetchAttached])
  const cancelFlow = async (f: OAuthConnectFlow) => {
    setPending(true); setError('')
    try {
      credentialResult(await window.api.serviceCredentials.cancelOAuth(agent.id, f.id))
      queryClient.setQueryData(oauthFlowKey(agent.id), null)
    } catch (e) { setError(unwrapIpcError(e)) } finally { setPending(false) }
  }
  const flowActions = (f: OAuthConnectFlow, name: string) => <>
    <SettingsButton disabled={pending} aria-label={`Open ${name} sign-in`} title="Show this sign-in in Attach credential" onClick={() => setPicking(true)}>Open</SettingsButton>
    <SettingsButton disabled={pending} aria-label={`Cancel ${name} sign-in`} onClick={() => void cancelFlow(f)}>Cancel</SettingsButton>
  </>

  const groups: { key: string; label: string; reference: AccountReference | null; detail?: string; items: ServiceCredentialAttachmentDto[]; flow?: OAuthConnectFlow; held?: UnavailableCredentialAccount }[] = []
  for (const a of attached.data ?? []) {
    const found = groups.find(g => g.key === a.group)
    if (found) found.items.push(a)
    else {
      const held = a.state === 'account_unavailable' ? unavailable.data?.accounts.find(u => u.key === a.group) : undefined
      const reference = a.account && a.serverUrl ? accountReference({ ...a.account, serverUrl: a.serverUrl }) : held ? unavailableAccountReference(held, users) : null
      groups.push({ key: a.group, label: held?.name ? unavailableAccountName(held) : a.groupLabel, reference, items: [a], held })
    }
  }
  const flowRecord = flow?.reconnect ? (attached.data ?? []).find(a => a.group === flow.group && a.ref === flow.credentialId) : undefined
  const flowGroupKnown = !!flow && groups.some(g => g.key === flow.group)
  // An account with nothing attached yet is headed from the picker's groups.
  const options = useCredentialAttachOptions(agent.id, !!flow && !!attached.data && !flowRecord && !flowGroupKnown)
  if (flow && !flowRecord && attached.data) {
    const found = groups.find(g => g.key === flow.group)
    if (found) found.flow = flow
    else {
      const option = options.data?.groups.find(g => g.key === flow.group)
      groups.push({ key: flow.group, label: option?.label ?? 'Signed-in account', reference: null, detail: option?.detail, items: [], flow })
    }
  }
  const detachButton = (group: string, a: ServiceCredentialAttachmentDto, detachName: string) =>
    <SettingsIconButton disabled={pending || editingKey !== null || rowEditing} title={`Detach ${detachName}`} aria-label={`Detach ${detachName}`} onClick={() => edit(group, refs => refs.filter(r => r !== a.ref))}><Unlink size={14} /></SettingsIconButton>
  return <div className="space-y-4 text-[13px]">
    {agent.kind === 'kit' && <CredentialsCard agent={agent} env={env} attachedCount={attached.data?.length ?? 0} />}
    {/* Only while something stays outside the lock: the one thing about it here that needs the user (rule 2). */}
    {outside.length > 0 && <SettingsRows><SettingsRow><CredentialsOutsideRow items={outside}
      action={needsHelperUpdate(outside) ? <UpdateCredentialHelperButton agentId={agent.id} disabled={pending}
        onStart={() => { setPending(true); setError('') }} onFinish={(failure) => { if (failure) setError(failure); setPending(false) }} /> : undefined} /></SettingsRow></SettingsRows>}
    {agent.credentials.some(c => c.overlappingKeys?.length) && <p className="text-[var(--color-text-muted)]">Attached credentials take precedence over these .env fields: {agent.credentials.flatMap(c => c.overlappingKeys ?? []).join(', ')}.</p>}
    <SettingsSection title="Attached Credentials" info={<SettingsInfoTip label="About attached credentials">
        <p>Cinna generates a credentials file from everything attached here{agent.kind === 'bare'
          ? ', kept in Cinna’s storage outside this folder'
          : <> — <code>credentials/credentials.json</code> in this agent’s folder</>}. The agent’s scripts find it through <code>CINNA_SLOTS_FILE</code> (older helpers read <code>CINNA_CREDENTIALS_PATH</code>); values never go into environment variables or the prompt, which lists only names, types, Service URIs and availability.</p>
        <p className="mt-2">Attach credentials stored on this computer or shared from a signed-in Cinna account. Values in the file are readable by the executing agent{agent.kind === 'kit' && <>, and attached credentials take precedence over matching fields in <code>.env</code></>}.</p>
        <p className="mt-2">Detach removes a credential from the generated file; the credential itself remains.</p>
      </SettingsInfoTip>} action={<SettingsButton disabled={attachBlocked} onClick={() => setPicking(true)}><Plus size={14} />Attach</SettingsButton>}>
    {attached.data?.length === 0 && !flow && <p className="text-[var(--color-text-muted)]">No credentials attached.</p>}
    {groups.map(group => <section key={group.key} aria-label={group.label} className="space-y-2">
      <h4 className="flex items-center gap-2 text-[12px] font-semibold text-[var(--color-text-muted)]">{(() => {
        // An unavailable account's action's failure stands in for its heading until the next try (rule 6).
        const failure = group.held ? accountActions.failure(group.held) : null
        if (failure && group.held) return <span role="alert" className="min-w-0 flex-1 truncate text-[var(--color-danger)]" title={accountFailureTitle(group.held, failure)}>{accountFailureSentence(group.held, failure)}</span>
        return group.reference ? <AccountReferenceLabel reference={group.reference} onError={setError} className="flex-1" />
          : group.detail ? <span className="min-w-0 flex-1 truncate"><span className="text-[var(--color-text-secondary)]">{group.label}</span> {group.detail}</span>
          : <span className="min-w-0 flex-1 truncate">{group.label}</span>
      })()}
      {group.held && <UnavailableAccountButton account={group.held} actions={accountActions} Button={SettingsButton} iconSize={14} />}</h4>
      {(() => {
        // The lock's rows for this group's local records, drawn by one list before the group's other rows.
        const kept = group.items.flatMap(a => { const row = protectedOf(a); return row ? [row] : [] })
        const attachmentOf = (row: ProtectedCredentialDto) => group.items.find(item => item.ref === row.ref)!
        return kept.length > 0 && <ProtectedValuesList agentId={agent.id} agentName={agent.name || agent.id} rows={kept}
          // A record not ready now (incomplete, sealed, expired…) keeps the attachment's warning or error;
          // Replace… stays, since it can repair it.
          healthOf={row => { const a = attachmentOf(row); return a.state === 'ready' ? null : attachmentDtoHealth(a) }}
          // Sealed by another build: its values are entered again here, in the row's Replace… form.
          enterAgain={row => attachmentOf(row).state === 'sealed_other_build'}
          onEditingChange={open => setLockEditing(current => !!current[group.key] === open ? current : { ...current, [group.key]: open })}
          extraActions={row => {
          const a = attachmentOf(row)
          const label = row.kind === 'file' && row.file ? row.file.filename : row.name
          // Every protected row has the pencil, so the icons line up (rule 19); with no slot it opens
          // Edit credentials focused on nothing.
          return <>
            <SettingsIconButton disabled={editBlocked} title={`Edit ${label} in Edit credentials`} aria-label={`Edit ${label}`} onClick={() => editCredentials.edit(row.slot ?? null)}><Pencil size={14} /></SettingsIconButton>
            {detachButton(group.key, a, a.credential?.name ?? row.name)}
          </>
        }} />
      })()}
      {(group.items.some(a => !protectedOf(a)) || group.flow) && <ul className="space-y-2">{group.items.filter(a => !protectedOf(a)).map(a => {
        const name = attachmentName(a), unavailable = a.state === 'account_unavailable'
        const manage = unavailable ? null : credentialManageUrl(a.credential?.cloudId, a.serverUrl)
        const detachName = a.credential?.name ?? (unavailable ? 'credential of a signed-out account' : 'missing credential')
        const reconnecting = flowRecord === a ? flow : null
        // Only the owner can sign a record in again: a shared one's health names whom to ask instead.
        const canReconnect = !reconnecting && (a.state === 'pending_authorization' || a.state === 'reauth_required') && a.credential?.relation === 'owned'
        // Edit on a local record (R3-4): locked, Edit credentials on the slot it serves; unlocked, the
        // Settings form inline under the row, which replaces values without showing the old ones.
        const key = `${a.group}:${a.ref}`
        const lockedEdit = locked && a.origin === 'local' && !!a.credential
        const inlineEdit = !locked && a.origin === 'local' && !!a.credential
        const formOpen = editingKey === key
        return <li key={key}><CredentialRow name={name} type={a.credential?.type} typeTitle={a.credential ? credentialTypeTitle(a.credential) : undefined} serviceUri={a.credential?.serviceUri} file={a.credential?.file}
          account={oauthAccountLabel(a.credential)} health={reconnecting ? oauthFlowHealth(reconnecting)
            : group.held ? { tone: 'warning', label: unavailableAccountLabel(group.held) } : attachmentDtoHealth(a)}
          ownership={a.credential ? credentialOwnership(a.credential) : a.origin === 'local' ? credentialOwnership({ origin: 'local', relation: 'owned', ownerEmail: null }) : null}
          actions={<>
            {reconnecting && a.credential && flowActions(reconnecting, a.credential.name)}
            {canReconnect && a.credential &&
              <SettingsButton disabled={pending} aria-label={`Reconnect ${a.credential.name}`} title={oauthProvider(a.credential) ? `Sign in to ${oauthProvider(a.credential)} again` : 'Sign in again'} onClick={() => void reconnect(group.key, a.ref)}>Reconnect</SettingsButton>}
            {a.state === 'sealed' && a.credential &&
              <SettingsButton disabled={pending} aria-label={`Unseal ${a.credential.name}`} title="Confirm with Touch ID or your Mac password to give it to this agent" onClick={() => void unseal()}>Unseal…</SettingsButton>}
            {/* Another build sealed it: entered again in the form Edit opens (locked: Edit credentials on its slot). A cloud one: the label only. */}
            {a.state === 'sealed_other_build' && a.origin === 'local' && a.credential && (lockedEdit || inlineEdit) &&
              <SettingsButton disabled={editBlocked || (inlineEdit && editingKey !== null)} aria-label={`Enter ${a.credential.name} again`} title={`Enter ${a.credential.name}’s values again on this computer`}
                onClick={() => lockedEdit ? editCredentials.edit(slotOf(a)) : setEditingKey(key)}>Enter again…</SettingsButton>}
            {manage && a.credential && <ManageCredentialButton name={a.credential.name} url={manage} onError={setError} />}
            {lockedEdit && a.credential && <SettingsIconButton disabled={editBlocked} title={`Edit ${a.credential.name} in Edit credentials`} aria-label={`Edit ${a.credential.name}`} onClick={() => editCredentials.edit(slotOf(a))}><Pencil size={14} /></SettingsIconButton>}
            {inlineEdit && a.credential && <SettingsIconButton disabled={editBlocked || (editingKey !== null && !formOpen)} aria-expanded={formOpen} aria-label={`Edit ${a.credential.name}`}
              title={formOpen ? `Close the form for ${a.credential.name}` : `Replace ${a.credential.name}’s values; the stored ones are not shown`}
              onClick={() => setEditingKey(formOpen ? null : key)}><Pencil size={14} /></SettingsIconButton>}
            {detachButton(group.key, a, detachName)}
          </>}>
          {inlineEdit && a.credential && <AnimatedCollapse open={formOpen}>
            <div className="border-t border-[var(--color-border)] px-4 py-3">
              <LocalCredentialForm key={key} framed={false} type={a.credential.type as LocalCredentialType} record={a.credential}
                mustReplace={a.state === 'sealed_other_build'} onClose={() => { setEditingKey(null); void attached.refetch() }} />
            </div>
          </AnimatedCollapse>}
        </CredentialRow></li>
      })}
      {group.flow && (() => {
        // An OAuth application's New is named by the application it signs in with.
        const name = group.flow.type === 'oauth2_app' && group.flow.provider ? group.flow.provider : credentialTypeName(group.flow.type)
        return <li key={`flow:${group.flow.id}`}><CredentialRow name={name} type={group.flow.type} health={oauthFlowHealth(group.flow)}
          ownership={credentialOwnership({ origin: 'cloud', relation: 'owned', ownerEmail: null })} actions={flowActions(group.flow, name)} /></li>
      })()}</ul>}
    </section>)}
    </SettingsSection>
    {(error || attached.error) && <p role="alert" className="text-[var(--color-danger)]">{error || unwrapIpcError(attached.error)}</p>}
    {helper.data?.needsUpdate && <div className="space-y-1"><UpdateCredentialHelperButton agentId={agent.id} disabled={pending}
      onStart={() => { setPending(true); setError('') }} onFinish={(failure) => { if (failure) setError(failure); setPending(false) }} /><p className="text-[var(--color-text-muted)]">Replaces the older kit reader with support for attached credentials and Agent API keys.</p></div>}
    <CredentialAttachModal open={picking} agentId={agent.id} onClose={() => setPicking(false)} onAttach={attach} />
    {switchPrompt}
  </div>
}

/**
 * The Credentials tab of an agent in a vault: its declared slots, judged
 * against the `.env` names inside the vault and shown read-only (locked: the
 * one card that says so, with Unlock). Attachments are not offered: those the
 * agent had were captured into the vault when it moved, and attaching or
 * detaching here changes nothing it has, which the card's footnote says
 * (vault.md, service credentials).
 */
export function VaultCredentialsTab({ agent }: { agent: LocalAgentDto }) {
  return <div className="space-y-4 text-[13px]">
    <VaultDetailsGate agent={agent}>{(details) =>
      // What became of its attachments is the card's footnote (vault branch), not a section of its own.
      <CredentialsCard agent={{ ...agent, credentials: details.credentials }} env={null} />
    }</VaultDetailsGate>
  </div>
}
