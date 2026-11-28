import { useEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { AgentData } from '../../../../preload'
import { canConduct } from '../../../../shared/chatRouting'
import { DEVELOPMENT_RUNTIME_NAMES } from '../../../../shared/developmentSession'
import { useLocalAgent } from '../../hooks/useLocalAgents'
import { useVaultStatus } from '../../hooks/useVault'
import { useCredentialsLockStatus } from '../../hooks/useCredentialsLock'
import { outsideCountNoun } from '../../utils/credentialsLockText'
import type { CredentialsLockStatusDto } from '../../../../shared/credentialsLock'
import type { LocalAgentDto } from '../../../../shared/localAgents'
import { formatVaultCountdown } from '../../../../shared/vault/types'
import { VAULT_ENGINE_NAME } from '../agents/local/security/vaultText'
import { useProviders } from '../../hooks/useProviders'
import { useAuthStore } from '../../stores/auth.store'
import { RuntimePanel } from '../agents/local/RuntimePanel'

/** Registration ownership (`source: local`) does not imply local execution. */
export function agentLocation(agent: AgentData): 'Local' | 'Remote' {
  return canConduct(agent)
    ? 'Local' : 'Remote'
}

function domainOf(...urls: Array<string | null | undefined>): string | null {
  for (const url of urls) {
    if (!url) continue
    try {
      const host = new URL(url).host
      if (host) return host
    } catch { /* Try the next known endpoint. Never display credentials or query strings. */ }
  }
  return null
}

function Details({ rows }: { rows: Array<[string, ReactNode]> }): React.JSX.Element {
  return <dl className="space-y-1.5">
    {rows.filter(([, value]) => value).map(([label, value]) => <div key={label} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2">
      <dt className="text-[var(--color-text-muted)]">{label}</dt>
      <dd className="min-w-0 break-words [overflow-wrap:anywhere] text-[var(--color-text)]">{value}</dd>
    </div>)}
  </dl>
}

/** Ticks once a second while `active`, for a countdown. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  return now
}

export type CredentialsRowState = 'outside' | 'locked' | 'unlocked' | 'unlocked-until-quit' | 'files'

/**
 * The "Local" popup's Credentials row (round 2, R5, §3.5): how this folder agent's credentials
 * are kept, from the same status the Security tab reads. Information only. Null: no row (an
 * agent with no credentials, or before either answer is in).
 */
export function credentialsRowState(status: CredentialsLockStatusDto | undefined, agent: Pick<LocalAgentDto, 'credentials'> | undefined): CredentialsRowState | null {
  if (status?.enabled) {
    if ((status.outside?.length ?? 0) > 0) return 'outside'
    if (status.state === 'unlocked') return status.until === null ? 'unlocked-until-quit' : 'unlocked'
    return 'locked'
  }
  if (!status || !agent) return null
  return (agent.credentials?.length ?? 0) > 0 ? 'files' : null
}

function CredentialsRow({ status, state }: { status: CredentialsLockStatusDto | undefined; state: CredentialsRowState }): React.JSX.Element {
  const now = useNow(state === 'unlocked')
  // "values" while only .env names stay out; "items" once a file is among them (§3.5).
  const text = state === 'outside' ? `Protected · ${outsideCountNoun(status?.outside ?? [])} outside the lock`
    : state === 'locked' ? 'Protected · Locked'
    : state === 'unlocked-until-quit' ? 'Protected · Unlocked until Cinna quits'
    : state === 'files' ? 'Stored as files in this folder'
    : null
  const tone = state === 'outside' ? 'text-[var(--color-warning)]' : state === 'files' ? 'text-[var(--color-text-muted)]' : ''
  return <span data-credentials-row={state} className={tone}>
    {text ?? <>Protected · Unlocked, locks in{' '}
      <span className="inline-block min-w-[4.5ch] tabular-nums">{formatVaultCountdown((status?.until ?? now) - now)}</span></>}
  </span>
}

function FolderDetails({ agent }: { agent: AgentData }): React.JSX.Element {
  const { data, isError } = useLocalAgent(agent.id)
  const { data: lock } = useCredentialsLockStatus(agent.id)
  const credentialsState = credentialsRowState(lock, data)
  return <>
    <Details rows={[
      ['Runs on', 'This computer'],
      ['Folder', data?.path],
      ['Credentials', credentialsState ? <CredentialsRow status={lock} state={credentialsState} /> : null]
    ]} />
    {data ? <RuntimePanel agent={data} compact />
      : <p className="mt-2">{isError ? 'Runtime details unavailable' : 'Loading runtime…'}</p>}
  </>
}

/** An agent in an Agent Vault: no folder or ACP process on this Mac; its engine runs inside the vault. */
function VaultDetails({ agent }: { agent: AgentData }): React.JSX.Element {
  const { data } = useVaultStatus(agent.id)
  return <Details rows={[
    ['Runs on', 'Agent Vault on this Mac'],
    ['Engine', data ? VAULT_ENGINE_NAME[data.engine] : null],
    ['Credentials', <span data-credentials-row="vault">Inside the vault</span>]
  ]} />
}

function AcpDetails({ agent }: { agent: AgentData }): React.JSX.Element {
  const profileId = useAuthStore((s) => s.currentUser?.id)
  const { data, isError } = useQuery({
    queryKey: ['agents', agent.id, 'connection', profileId],
    queryFn: () => window.api.customAgents.configuration(agent.id)
  })
  const config = data?.config
  const remote = agent.acpTransport === 'websocket'
  return <>
    <Details rows={[
      ['Protocol', remote ? 'ACP · WebSocket' : 'ACP · stdio'],
      ['Domain', config?.transport === 'websocket' ? domainOf(config.url) : null],
      ['Runs on', !remote ? 'Local ACP process' : null],
      [remote ? 'Workspace' : 'Folder', config?.cwd],
      ['Auth', remote ? (agent.hasAccessToken ? 'Access token' : 'No access token') : 'Managed by the ACP agent']
    ]} />
    {!data && <p className="mt-2">{isError ? 'Configuration details unavailable' : 'Loading configuration…'}</p>}
  </>
}

function ManagedDetails({ agent }: { agent: AgentData }): React.JSX.Element {
  const profileId = useAuthStore((s) => s.currentUser?.id)
  const { data: providers } = useProviders()
  const { data, isError } = useQuery({
    queryKey: ['agents', agent.id, 'connection', profileId],
    queryFn: () => window.api.managedAgents.configuration(agent.id)
  })
  const provider = providers?.find((item) => item.id === data?.config.credentialId)
  return <>
    <Details rows={[
      ['Protocol', 'Claude Managed Agents API'],
      ['Domain', provider ? domainOf(provider.baseUrl ?? 'https://api.anthropic.com') : null],
      ['Credential', provider?.name],
      ['Environment', data?.config.environmentId]
    ]} />
    {!data && <p className="mt-2">{isError ? 'Configuration details unavailable' : 'Loading configuration…'}</p>}
  </>
}

/** Mounted only while the tooltip is open; uses the same runtime summary as the agent page. */
export function AgentConnectionDetails({ agent }: { agent: AgentData }): React.JSX.Element {
  const serverUrl = useAuthStore((s) => s.currentUser?.cinnaServerUrl)
  return <>
    <p className="mb-2 break-words font-semibold text-[var(--color-text)]">{agent.name}</p>
    {/* Builders use ACP internally, but their configuration belongs to Local
        Development. The custom-agent management endpoint intentionally rejects them. */}
    {agent.development ? <Details rows={[
        ['Driver', agent.developmentEngine ? DEVELOPMENT_RUNTIME_NAMES[agent.developmentEngine] : 'Not recorded'],
        ['Protocol', 'ACP · stdio'],
        ['Runs on', 'This computer'],
        ['Settings', 'Local Development']
      ]} />
      : agent.source === 'vault' ? <VaultDetails agent={agent} />
      : agent.source === 'folder' ? <FolderDetails agent={agent} />
      : agent.driver === 'acp' ? <AcpDetails agent={agent} />
      : agent.driver === 'managed' ? <ManagedDetails agent={agent} />
      : <Details rows={[
          ['Protocol', [agent.protocol.toUpperCase(), agent.protocolInterfaceVersion].filter(Boolean).join(' · ')],
          ['Domain', domainOf(agent.protocolInterfaceUrl, agent.endpointUrl, agent.cardUrl, agent.source === 'remote' ? serverUrl : null)],
          ['Auth', agent.source === 'remote' ? 'Cinna profile' : agent.hasAccessToken ? 'Access token' : 'No access token']
        ]} />}
  </>
}
