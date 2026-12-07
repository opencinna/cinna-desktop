import { useEffect, useState } from 'react'
import { ExternalLink, FolderGit2, FolderOpen, GitBranch } from 'lucide-react'
import { AGENT_REPOSITORIES_DIR, type AgentRepositoryDto } from '../../../../../shared/agentRepositories'
import type { LocalAgentDto } from '../../../../../shared/localAgents'
import { useAgentRepositories, useOpenAgentRepository } from '../../../hooks/useAgentRepositories'
import { unwrapIpcError } from '../../../utils/ipcError'
import { openExternalUrl } from '../../settings/CredentialRow'
import { SettingsIconButton, SettingsInfoTip, SettingsSection } from '../../settings/SettingsLayout'
import { AddonRowShell } from './AddonRow'

/**
 * The count on the Repositories tab. Mounted with the tab row, so going from
 * the chat to the settings reads the folder again.
 */
export function RepositoriesTabCount({ agent }: { agent: LocalAgentDto }): React.JSX.Element | null {
  const count = useAgentRepositories(agent).data?.length ?? 0
  if (count === 0) return null
  return (
    <span className="ml-1.5 rounded bg-[var(--color-bg-tertiary)] px-1 text-[10px] text-[var(--color-text-muted)]">
      {count}
    </span>
  )
}

/** The GitHub repositories a kit agent cloned into its folder. Read-only: the agent adds them, in a chat. */
export function AgentRepositoriesTab({ agent }: { agent: LocalAgentDto }): React.JSX.Element {
  const { data: repositories, error: readError, isSuccess } = useAgentRepositories(agent)
  // TanStack clears `error` while a read with no data behind it runs again, which blinked the
  // message on every focus. The last one stays until a read succeeds.
  const [lastError, setLastError] = useState<Error | null>(null)
  useEffect(() => {
    if (readError) setLastError(readError)
    else if (isSuccess) setLastError(null)
  }, [readError, isSuccess])
  const error = readError ?? (isSuccess ? null : lastError)
  const sameRepo = (repo: string): number => repositories?.filter((r) => r.repo.toLowerCase() === repo.toLowerCase()).length ?? 0
  return (
    <div className="space-y-4 text-[13px]">
      <SettingsSection
        title="Repositories"
        info={
          <SettingsInfoTip label="About repositories">
            <p>GitHub repositories this agent works with. Each one is a copy in <code>{AGENT_REPOSITORIES_DIR}/</code> in the agent’s folder.</p>
            <p className="mt-2">To add a repository, ask the agent in a chat to connect to it. The agent will guide you, including signing in to GitHub if needed.</p>
          </SettingsInfoTip>
        }
      >
        {repositories?.length === 0 && !error && (
          <p className="text-[var(--color-text-muted)]">No repositories yet. Ask the agent to connect to one.</p>
        )}
        {repositories && repositories.length > 0 && (
          <ul className="space-y-2">
            {repositories.map((repository) => (
              // The folder, not the name: two clones of one repository are two rows.
              <li key={repository.relPath}>
                <RepositoryRow agentId={agent.id} repository={repository} showFolder={sameRepo(repository.repo) > 1} />
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>
      {error && <p role="alert" className="text-[var(--color-danger)]">{unwrapIpcError(error)}</p>}
    </div>
  )
}

function RepositoryRow({ agentId, repository, showFolder }: { agentId: string; repository: AgentRepositoryDto; showFolder: boolean }): React.JSX.Element {
  const { repo, branch, relPath, url } = repository
  const openRepository = useOpenAgentRepository()
  const [error, setError] = useState<string | null>(null)
  const branchLabel = branch ?? 'No branch'
  return (
    <AddonRowShell
      dataAttributes={{ 'data-repository-row': relPath }}
      titleLine={
        <>
          <FolderGit2 size={14} aria-hidden className="shrink-0 text-[var(--color-accent)]" />
          <span title={`${repo}\n${relPath}`} className="min-w-0 shrink truncate text-[14px] font-medium">
            {repo}
          </span>
          {/* Two clones of one repository: the folder tells them apart. It gives way before the name does. */}
          {showFolder && (
            <code
              title={relPath}
              className="min-w-[2rem] shrink-[9999] truncate text-[12px] text-[var(--color-text-muted)]"
            >
              {relPath.slice(relPath.lastIndexOf('/') + 1)}
            </code>
          )}
          {/* In a narrow row the branch gives way first. The name's shrink stays at 1: below that a long name would run under the actions. */}
          <span
            title={branch ? `Branch: ${branch}` : 'This copy is not on a branch'}
            className="flex min-w-[3rem] shrink-[99999] items-center gap-1 text-[12px] text-[var(--color-text-muted)]"
          >
            <GitBranch size={12} aria-hidden className="shrink-0" />
            <span className="truncate">{branchLabel}</span>
          </span>
        </>
      }
      actions={
        <>
          <SettingsIconButton
            onClick={() => {
              // The old message stays until this result lands, so rows below do not jump on a retry.
              openRepository.mutate(
                { agentId, relPath },
                { onSuccess: () => setError(null), onError: (err) => setError(unwrapIpcError(err)) }
              )
            }}
            title={`Open folder ${relPath}`}
            aria-label={`Open folder ${relPath}`}
          >
            <FolderOpen size={14} />
          </SettingsIconButton>
          <SettingsIconButton
            onClick={() => {
              void openExternalUrl(url, setError).then((opened) => { if (opened) setError(null) })
            }}
            title="Open on GitHub"
            aria-label={`Open ${repo} on GitHub`}
          >
            <ExternalLink size={14} />
          </SettingsIconButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="border-t border-[var(--color-border)] px-4 py-2 text-[13px] text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </AddonRowShell>
  )
}
