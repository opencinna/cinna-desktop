import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, ExternalLink, FolderGit2, Loader2, Lock } from 'lucide-react'
import type { PluginRepoNeedDto } from '../../../../../shared/pluginNeeds'
import { useGithubRepos, useOpenRepoAccess, useSetPluginRepository } from '../../../hooks/usePluginNeeds'
import { unwrapIpcError } from '../../../utils/ipcError'
import { CANCEL, DIALOG_TEXT, DialogFooter, DialogShell, FIELD_BASE, SECONDARY } from './sharing/ShareDialogs'

export const REPO_PICKER_TEXT = {
  title: (role: string) => `Choose the ${role} repository`,
  search: 'Search repositories',
  all: 'All',
  loading: 'Reading your repositories…',
  failed: 'Your repositories could not be read.',
  tryAgain: 'Try again',
  noMatch: 'No repository matches.',
  none: (owner: string | null) => owner ? `Cinna can’t reach a repository of ${owner} yet.` : 'Cinna can’t reach any of your repositories yet.',
  truncated: 'Not every repository is listed.',
  allow: 'Not listed? Allow more repositories',
  current: 'Chosen now'
} as const

/**
 * Choose the repository a plugin works with as one role: a search over the repositories the
 * person's GitHub app may reach, the declared owner's first. Choosing one saves it; the dialog
 * closes on success only, and a refusal is said under its buttons (ux_rules rule 6). The list keeps
 * one height in every state, so nothing moves while typing (rule 1). One dialog for the composer's
 * checklist and the Addons tab; it owns nothing it starts ({@link useRepositoryPicker} does).
 */
export function RepositoryPickerDialog({ need, saving, error, onChoose, onClose }: {
  need: PluginRepoNeedDto
  /** The repository being saved, or null. */
  saving: string | null
  error: string | null
  onChoose: (url: string) => void
  onClose: () => void
}): React.JSX.Element {
  const searchRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [owner, setOwner] = useState<string | null>(need.ownerHint)
  const repos = useGithubRepos(owner)
  const access = useOpenRepoAccess()
  const wanted = query.trim().toLowerCase()
  const listed = useMemo(() => (repos.data?.repos ?? []).filter((repo) => repo.fullName.toLowerCase().includes(wanted)), [repos.data, wanted])
  const pending = saving !== null
  const readError = repos.data === undefined && repos.error ? unwrapIpcError(repos.error, REPO_PICKER_TEXT.failed) : null

  const centred = (content: ReactNode): React.JSX.Element => (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-[13px] text-[var(--color-text-muted)]">{content}</div>
  )
  return (
    <DialogShell title={REPO_PICKER_TEXT.title(need.role)} pending={pending} onDismiss={onClose} initialFocusRef={searchRef} align="top">
      <div data-repo-picker={need.role} className="flex min-h-0 flex-1 flex-col gap-2">
        {need.description && <p className={`${DIALOG_TEXT} line-clamp-2 shrink-0`} title={need.description}>{need.description}</p>}
        <div className="flex shrink-0 items-center gap-2">
          <input ref={searchRef} type="text" value={query} onChange={(e) => setQuery(e.target.value)} aria-label={REPO_PICKER_TEXT.search}
            placeholder={REPO_PICKER_TEXT.search} spellCheck={false} className={`min-w-0 flex-1 ${FIELD_BASE}`} />
          {need.ownerHint && (
            <div role="group" aria-label="Show repositories of" className="flex min-w-0 max-w-[55%] shrink-0 gap-1.5">
              {[need.ownerHint, null].map((value) => (
                <button key={value ?? ''} type="button" aria-pressed={owner === value} title={value ?? REPO_PICKER_TEXT.all} onClick={() => setOwner(value)}
                  className={`min-w-0 truncate rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition-colors ${owner === value
                    ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-text)]'
                    : 'border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)]'}`}>
                  {value ?? REPO_PICKER_TEXT.all}
                </button>
              ))}
            </div>
          )}
        </div>
        <div data-repo-list className="h-64 min-h-20 shrink overflow-y-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]">
          {repos.isLoading ? centred(<span role="status" className="flex items-center gap-1.5"><Loader2 size={14} className="animate-spin" aria-hidden />{REPO_PICKER_TEXT.loading}</span>)
            : readError ? centred(<>
                <p role="alert" className="text-[var(--color-danger)]">{readError}</p>
                <button type="button" onClick={() => void repos.refetch()} disabled={repos.isFetching} className={SECONDARY}>{REPO_PICKER_TEXT.tryAgain}</button>
              </>)
            : listed.length === 0 ? centred(<p role="status">{wanted ? REPO_PICKER_TEXT.noMatch : REPO_PICKER_TEXT.none(owner)}</p>)
            : (
              <ul className="p-1">
                {listed.map((repo) => {
                  const chosen = need.url?.toLowerCase() === repo.url.toLowerCase()
                  return (
                    <li key={repo.url}>
                      <button type="button" data-repo={repo.fullName} aria-pressed={chosen} disabled={pending} title={repo.fullName} onClick={() => onChoose(repo.url)}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)] disabled:cursor-default disabled:opacity-60">
                        <FolderGit2 size={14} aria-hidden className="shrink-0 text-[var(--color-text-muted)]" />
                        <span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
                        {repo.private && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--color-border)] px-1.5 text-[11px] text-[var(--color-text-muted)]">
                            <Lock size={10} aria-hidden />Private
                          </span>
                        )}
                        <span className="flex w-3.5 shrink-0 justify-center">
                          {saving === repo.url ? <Loader2 size={14} className="animate-spin" aria-hidden />
                            : chosen ? <Check size={14} role="img" aria-label={REPO_PICKER_TEXT.current} className="text-[var(--color-accent)]" /> : null}
                        </span>
                      </button>
                    </li>
                  )
                })}
                {repos.data?.truncated && <li className="px-2 py-1.5 text-[12px] text-[var(--color-text-muted)]">{REPO_PICKER_TEXT.truncated}</li>}
              </ul>
            )}
        </div>
      </div>
      <DialogFooter error={error ?? access.error(owner)}>
        <button type="button" onClick={() => access.open(owner)} disabled={pending}
          className="mr-auto inline-flex min-w-0 items-center gap-1 text-[13px] font-medium text-[var(--color-accent)] hover:underline disabled:opacity-50">
          <span className="truncate">{REPO_PICKER_TEXT.allow}</span>
          <ExternalLink size={12} aria-hidden className="shrink-0" />
        </button>
        <button type="button" onClick={onClose} disabled={pending} className={CANCEL}>Cancel</button>
      </DialogFooter>
    </DialogShell>
  )
}

/** The picker for an agent's plugins: what opens it, and the dialog. Owned by the composer or the Addons tab, with its save. */
export function useRepositoryPicker(agentId: string | null): { open: (plugin: string, need: PluginRepoNeedDto) => void; dialog: ReactNode } {
  const [target, setTarget] = useState<{ agentId: string; plugin: string; need: PluginRepoNeedDto } | null>(null)
  const save = useSetPluginRepository(() => setTarget(null))
  return {
    open: (plugin, need) => {
      if (!agentId || save.isPending) return
      save.reset()
      setTarget({ agentId, plugin, need })
    },
    dialog: target && target.agentId === agentId
      ? <RepositoryPickerDialog
          key={`${target.plugin}\n${target.need.role}`}
          need={target.need}
          saving={save.isPending ? save.variables?.url ?? null : null}
          error={save.error ? unwrapIpcError(save.error, 'The choice could not be saved.') : null}
          onChoose={(url) => save.mutate({ agentId: target.agentId, plugin: target.plugin, role: target.need.role, url })}
          onClose={() => setTarget(null)}
        />
      : null
  }
}
