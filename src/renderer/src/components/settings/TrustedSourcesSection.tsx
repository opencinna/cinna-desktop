import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Loader2, PackageCheck, ShieldOff } from 'lucide-react'
import { TRUSTED_SOURCES_KEY, useTrustedSources } from '../../hooks/useCapabilityProposals'
import { unwrapIpcError } from '../../utils/ipcError'
import type { CapabilityTrustedSourceDto } from '../../../../shared/capabilityDiscovery'
import { SettingsIconButton, SettingsInfoTip, SettingsRow, SettingsRows, SettingsSection } from './SettingsLayout'

export const TRUSTED_SOURCES_TEXT = {
  title: 'Auto-install sources',
  empty: 'No auto-install sources.',
  loadFailed: 'Couldn’t load auto-install sources.'
} as const

function scopeOf(source: CapabilityTrustedSourceDto): string {
  if (source.scope === 'local_agent') {
    // A folder agent named by its manifest id; this computer may not have it, so the id stands in for the name.
    return source.agentName ? `${source.agentName} only` : `A desktop agent ${(source.localAgentId ?? '').slice(0, 8)}`.trim()
  }
  return source.agentId === null ? 'All my agents' : `${source.agentName ?? 'One agent'} only`
}

/** The scope as shown: a nameless desktop agent's short id is set as code after the label. */
function scopeNode(source: CapabilityTrustedSourceDto, scope: string): ReactNode {
  if (source.scope !== 'local_agent' || source.agentName) return scope
  const id = (source.localAgentId ?? '').slice(0, 8)
  return id ? <>A desktop agent <code>{id}</code></> : scope
}

/** The scope's full fact, as the row's tooltip: the whole manifest id behind a shortened one. */
function scopeTitleOf(source: CapabilityTrustedSourceDto, scope: string): string {
  return source.scope === 'local_agent' && source.localAgentId ? `${scope} (agent id ${source.localAgentId})` : scope
}

/**
 * Settings → Profile → Agents: the sources whose addons an agent installs
 * without asking (one row per source and scope), each with its revoke. Rows
 * are made only from a proposal's "Always install from…" menu; revoking is
 * one click, as the next proposal offers the source again.
 */
export function TrustedSourcesSection(): React.JSX.Element {
  const queryClient = useQueryClient()
  const sources = useTrustedSources()
  const [pending, setPending] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})

  const revoke = async (source: CapabilityTrustedSourceDto): Promise<void> => {
    if (pending !== null) return
    setPending(source.id)
    setErrors((current) => {
      const next = { ...current }
      delete next[source.id]
      return next
    })
    try {
      const result = await window.api.capabilities.revokeTrustedSource(source.id)
      if (!result.ok && result.code !== 'not_found') setErrors((current) => ({ ...current, [source.id]: result.message }))
    } catch (err) {
      setErrors((current) => ({ ...current, [source.id]: unwrapIpcError(err, 'Could not stop auto-installing.') }))
    } finally {
      setPending(null)
      // A row already gone elsewhere clears itself too.
      await queryClient.invalidateQueries({ queryKey: TRUSTED_SOURCES_KEY })
    }
  }

  const list = sources.data ?? []
  return (
    <SettingsSection
      title={TRUSTED_SOURCES_TEXT.title}
      info={
        <SettingsInfoTip label={`About ${TRUSTED_SOURCES_TEXT.title}`}>
          Sources whose addons your agents install without asking, when an agent proposes one in building mode. Stop one and its
          next proposal asks you again.
        </SettingsInfoTip>
      }
    >
      {sources.isError ? (
        <p className="text-[13px] text-[var(--color-danger)]">{TRUSTED_SOURCES_TEXT.loadFailed}</p>
      ) : sources.isSuccess && list.length === 0 ? (
        <p className="text-[13px] text-[var(--color-text-muted)]">{TRUSTED_SOURCES_TEXT.empty}</p>
      ) : list.length > 0 ? (
        <SettingsRows>
          {list.map((source) => {
            const scope = scopeOf(source)
            const error = errors[source.id]
            return (
              <SettingsRow key={source.id}>
                <div data-trusted-source={source.id} className="flex items-center gap-2">
                  <PackageCheck size={16} aria-hidden="true" className="shrink-0 text-[var(--color-text-muted)]" />
                  <span className="min-w-0 truncate text-[14px] font-medium text-[var(--color-text)]" title={source.sourceName}>{source.sourceName}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-muted)]" title={scopeTitleOf(source, scope)}>{scopeNode(source, scope)}</span>
                  <SettingsIconButton
                    danger
                    title="Stop auto-installing"
                    aria-label={`Stop auto-installing from ${source.sourceName} (${scope})`}
                    disabled={pending !== null}
                    onClick={() => void revoke(source)}
                  >
                    {pending === source.id
                      ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      : <ShieldOff size={14} aria-hidden="true" />}
                  </SettingsIconButton>
                </div>
                {/* Last in the row: a refusal moves nothing above it. */}
                {error && <p role="alert" className="mt-1.5 text-[13px] text-[var(--color-danger)]">{error}</p>}
              </SettingsRow>
            )
          })}
        </SettingsRows>
      ) : null}
    </SettingsSection>
  )
}
