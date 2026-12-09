import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Eraser, FolderOpen, Square, Trash2 } from 'lucide-react'
import type { SyncedAgentActionResult, SyncedAgentRow } from '../../../../shared/syncOverview'
import { useSyncOverview } from '../../hooks/useSyncOverview'
import { unwrapIpcError } from '../../utils/ipcError'
import { formatBytes } from '../agents/local/security/vaultText'
import { SettingsCard, SettingsInfoTip, SettingsSection } from '../settings/SettingsLayout'
import {
  ManagedList,
  ManagedListDot,
  ManagedListIconButton,
  ManagedListMenu,
  ManagedListMessage,
  ManagedListRow,
  type ManagedListMenuItem
} from '../ui/ManagedList'

const STATE_TEXT: Record<SyncedAgentRow['state'], string> = {
  live: 'Live',
  paused: 'Paused, resumes on next use',
  not_syncing: 'Not syncing',
  attention: 'Needs attention'
}

const STATE_TONE: Record<SyncedAgentRow['state'], 'ok' | 'warn' | 'off'> = {
  live: 'ok',
  paused: 'off',
  not_syncing: 'off',
  attention: 'warn'
}

/** How long a finished action's result keeps the row's buttons where they were (ux_rules rule 1: nothing slides under the pointer). */
const HOLD_MS = 4000

const bytes = (value: number): string => (value <= 0 ? '0 KB' : formatBytes(value))

function lastSynced(at: string | null): string | null {
  if (!at) return null
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? null : `Last synced ${date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
}

type Action = 'free' | 'remove'
interface RowMessage { tone: 'muted' | 'danger'; text: string }

/** What a failed free-space or remove says on its row. */
export function actionFailureText(result: Extract<SyncedAgentActionResult, { ok: false }>): string {
  if (result.code === 'unsynced_changes') {
    const files = result.files ?? []
    const count = result.fileCount ?? files.length
    const shown = files.slice(0, 3).join(', ')
    const list = shown ? ` (${shown}${files.length > 3 || count > 3 ? '…' : ''})` : ''
    const subject = count === 1 ? '1 file here is' : `${count} files here are`
    return `Nothing was removed: ${subject} not in the cloud copy yet${list}. Push them (cinna sync push) or resolve the conflicts, then try again.`
  }
  if (result.code === 'dev_running') return 'cinna dev is running for this agent. Close it, then try again.'
  if (result.code === 'session_active') return 'A sync session for this agent is still running. Stop it, then try again.'
  return result.error
}

/**
 * Settings → Local Development → Synced agents: the signed-in profile's
 * agents synced to this computer, from `cinna account synced-agents`. Read
 * once when the page opens (the list first, then again with sizes), and again
 * after an action. Hidden entirely with a cinna-cli too old to list them.
 */
export function SyncedAgentsSection({ profileId, workspacePath }: { profileId: string; workspacePath: string }): React.JSX.Element | null {
  const client = useQueryClient()
  const list = useQuery({
    queryKey: ['synced-agents', profileId, workspacePath, false],
    queryFn: () => window.api.localDev.syncedAgents(false),
    retry: false,
    // A "not ready" answer is not kept: the next mount asks again.
    staleTime: (query) => (query.state.data?.supported === false ? 0 : Infinity)
  })
  const sized = useQuery({
    queryKey: ['synced-agents', profileId, workspacePath, true],
    queryFn: () => window.api.localDev.syncedAgents(true),
    enabled: list.data?.supported === true && list.data.agents !== null,
    retry: false,
    staleTime: (query) => (query.state.data?.supported === false ? 0 : Infinity)
  })
  const overview = useSyncOverview()
  const [confirming, setConfirming] = useState<{ agentId: string; action: Action } | null>(null)
  const [pending, setPending] = useState<Record<string, Action | 'stop' | 'open'>>({})
  const [messages, setMessages] = useState<Record<string, RowMessage>>({})
  /** The row whose action just finished: its confirm stays, disabled, until the hold ends. */
  const [held, setHeld] = useState<string | null>(null)
  const refetch = (): void => { void client.invalidateQueries({ queryKey: ['synced-agents', profileId] }) }
  useEffect(() => {
    if (!held) return
    const timer = setTimeout(() => {
      setHeld(null)
      // Only the held row's confirm: another row's, opened meanwhile, stays (§1).
      setConfirming((current) => (current?.agentId === held ? null : current))
      refetch()
    }, HOLD_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held])

  if (list.isPending) return null
  if (list.data?.supported === false || sized.data?.supported === false) return null

  const say = (agentId: string, message: RowMessage | null): void => setMessages((all) => {
    const next = { ...all }
    if (message) next[agentId] = message
    else delete next[agentId]
    return next
  })
  const busy = (agentId: string, action: Action | 'stop' | 'open' | null): void => setPending((all) => {
    const next = { ...all }
    if (action) next[agentId] = action
    else delete next[agentId]
    return next
  })

  const run = async (agent: SyncedAgentRow, action: Action): Promise<void> => {
    busy(agent.agentId, action)
    say(agent.agentId, null)
    try {
      const result = action === 'free'
        ? await window.api.localDev.freeSyncedAgentSpace(agent.agentId)
        : await window.api.localDev.removeSyncedAgentCopy(agent.agentId)
      if (!result.ok) say(agent.agentId, { tone: 'danger', text: actionFailureText(result) })
      else if (action === 'free') {
        const kept = result.kept.length
        say(agent.agentId, {
          tone: 'muted',
          text: `Freed ${bytes(result.freedBytes ?? 0)}.${kept ? ` Kept ${kept} ${kept === 1 ? 'file that exists' : 'files that exist'} only here.` : ''}`
        })
      }
    } catch (err) {
      say(agent.agentId, { tone: 'danger', text: unwrapIpcError(err, 'That did not work. Try again.') })
    } finally {
      busy(agent.agentId, null)
      // The confirm's buttons stay put, disabled, with the result under them; the row
      // goes back to its controls (and the list is read again) when the hold ends.
      setHeld(agent.agentId)
    }
  }

  const stop = async (agent: SyncedAgentRow, identifier: string): Promise<void> => {
    busy(agent.agentId, 'stop')
    say(agent.agentId, null)
    try {
      const result = await window.api.localDev.stopSyncSession(identifier)
      if (!result.ok) say(agent.agentId, { tone: 'danger', text: `Could not stop syncing ${agent.name}: ${result.error}` })
      else refetch()
    } catch (err) {
      say(agent.agentId, { tone: 'danger', text: `Could not stop syncing ${agent.name}: ${unwrapIpcError(err, 'Try again.')}` })
    } finally {
      busy(agent.agentId, null)
    }
  }

  const open = async (agent: SyncedAgentRow): Promise<void> => {
    say(agent.agentId, null)
    try {
      const result = await window.api.localDev.openSyncedAgentFolder(agent.agentId)
      if (!result.ok) say(agent.agentId, { tone: 'danger', text: result.error })
    } catch (err) {
      say(agent.agentId, { tone: 'danger', text: unwrapIpcError(err, 'Could not open the folder.') })
    }
  }

  const listError = list.data?.supported && list.data.agents === null ? list.data.error : null
  const sizedAgents = sized.data?.supported ? sized.data.agents : null
  const agents = sizedAgents ?? (list.data?.supported && list.data.agents ? list.data.agents : [])
  const sessionFor = (agentId: string): string | null => {
    for (const group of overview.groups) {
      const found = group.sessions.find((session) => session.agentId === agentId)
      if (found) return found.identifier
    }
    return null
  }

  return (
    <SettingsSection title="Synced agents">
      <SettingsCard flush>
      <ManagedList
        aria-label="Synced agents"
        message={
          list.error || listError ? (
            <ManagedListMessage tone="danger" role="alert">
              {listError ?? unwrapIpcError(list.error, 'Could not read the synced agents.')}
              <button type="button" onClick={() => void list.refetch()} className="font-medium text-[var(--color-accent)] hover:underline">Retry</button>
            </ManagedListMessage>
          ) : agents.length === 0 ? (
            <ManagedListMessage>No agents of this account are synced to this computer.</ManagedListMessage>
          ) : undefined
        }
      >
        {agents.map((agent) => {
          const action = pending[agent.agentId]
          const asking = confirming?.agentId === agent.agentId ? confirming.action : null
          const identifier = sessionFor(agent.agentId)
          const sizeText = agent.sizes
            ? `${bytes(agent.sizes.workspace)} on disk · ${bytes(agent.sizes.reclaimable)} can be freed`
            : sized.isPending || sized.isFetching ? 'Measuring…' : null
          const sub = [lastSynced(agent.lastSyncAt), sizeText].filter(Boolean).join(' · ')
          const items: ManagedListMenuItem[] = [
            ...(identifier ? [{ label: 'Stop sync', icon: <Square size={13} aria-hidden="true" />, onSelect: () => void stop(agent, identifier) }] : []),
            ...(agent.sizes && agent.sizes.reclaimable === 0 ? [] : [{ label: 'Free up space', icon: <Eraser size={13} aria-hidden="true" />, onSelect: () => setConfirming({ agentId: agent.agentId, action: 'free' }) }]),
            { label: 'Remove local copy', icon: <Trash2 size={13} aria-hidden="true" />, tone: 'danger' as const, onSelect: () => setConfirming({ agentId: agent.agentId, action: 'remove' }) }
          ]
          const message = messages[agent.agentId]
          return (
            <ManagedListRow
              key={agent.agentId}
              lead={<ManagedListDot tone={STATE_TONE[agent.state]} label={STATE_TEXT[agent.state]} />}
              title={agent.name}
              titleTooltip={agent.name}
              meta={`${STATE_TEXT[agent.state]}${agent.detail ? ` — ${agent.detail}` : ''}`}
              sub={sub || undefined}
              confirm={asking ? {
                text: asking === 'free' ? `Free up space for ${agent.name}?` : `Remove the local copy of ${agent.name}?`,
                action: asking === 'free' ? 'Free up space' : 'Remove',
                cancel: 'Cancel',
                pending: action === asking,
                tone: asking === 'free' ? 'primary' : 'danger',
                disabled: held === agent.agentId,
                onConfirm: () => void run(agent, asking),
                onCancel: () => setConfirming(null)
              } : null}
              trailing={
                <>
                  <ManagedListIconButton title="Open folder" aria-label={`Open the folder of ${agent.name}`} onClick={() => void open(agent)}>
                    <FolderOpen size={15} aria-hidden="true" />
                  </ManagedListIconButton>
                  <ManagedListMenu label={`Actions for ${agent.name}`} items={items} disabled={!!action} />
                </>
              }
            >
              {asking && (
                <p className="mt-1 text-[13px] text-[var(--color-text-secondary)]">
                  {asking === 'free'
                    ? 'Deletes fetched files and old local copies of runtime data (app-data, logs). Files that exist only on this computer are kept. The cloud agent is not touched.'
                    : 'Local edits are synced first; then the folder is deleted and this computer’s access token for the agent is revoked. The cloud agent and its files are not touched.'}
                </p>
              )}
              {agent.heldBack.length > 0 && (
                <p className="mt-px flex min-w-0 items-center gap-1 text-[13px] text-[var(--color-text-muted)]">
                  <span className="min-w-0 truncate">
                    Held back: {agent.heldBack.map((item) => `${item.path} (${bytes(item.size)})`).join(', ')}
                  </span>
                  <SettingsInfoTip label="About held back files">
                    <p>These files are over the sync size limit, so they do not sync live. Fetch one on request with cinna sync get.</p>
                  </SettingsInfoTip>
                </p>
              )}
              {message && (
                <p role={message.tone === 'danger' ? 'alert' : 'status'} className={`mt-1 text-[13px] ${message.tone === 'danger' ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-secondary)]'}`}>
                  {message.text}
                </p>
              )}
            </ManagedListRow>
          )
        })}
      </ManagedList>
      </SettingsCard>
    </SettingsSection>
  )
}
