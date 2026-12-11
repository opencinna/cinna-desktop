import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MAX_REPO_PREVIEWS, type PluginNeedsDto, type PluginNeedsResult, type RepoPreview, type RepoPreviewInput } from '../../../shared/pluginNeeds'
import type { GithubRepoListDto, GithubStatusDto } from '../../../shared/github'
import type { GithubSignInState } from '../../../shared/pluginNeeds'
import { unwrapIpcError } from '../utils/ipcError'

/**
 * What an agent's plugins need besides credentials (`window.api.pluginNeeds`): the MCP servers and
 * repositories they declare, and where each stands. Main's answers are data; a refusal becomes the
 * query's error here. Nothing polls: {@link usePluginNeedsWatch} reads again on main's pushes, and
 * the mutations no push follows (a switch, a policy) invalidate {@link PLUGIN_NEEDS_KEY} themselves.
 */

/** Every agent's needs, by prefix. */
export const PLUGIN_NEEDS_KEY = ['plugin-needs'] as const
export function pluginNeedsKey(agentId: string): readonly unknown[] {
  return [...PLUGIN_NEEDS_KEY, agentId]
}
/** Repositories asked about before their plugin is added. Apart from {@link PLUGIN_NEEDS_KEY}, whose second part is an agent. */
const PREVIEW_KEY = ['plugin-needs-preview'] as const
/** Apart from `GITHUB_KEY`: listing may make main publish `github:changed`, which re-reads all of that. */
const REPOS_KEY = ['github-repos'] as const

function needsValue<T>(result: PluginNeedsResult<T>): T {
  // Not `ok` at all is no answer either.
  if (!result.ok) throw new Error((result as { error?: string }).error ?? 'Could not be read.')
  return result.value
}

/** The agent's delivered plugins that declare a repository or an MCP server; null: an agent with none (not a kit agent). */
export function usePluginNeeds(agentId: string | null) {
  return useQuery<PluginNeedsDto[]>({
    queryKey: pluginNeedsKey(agentId ?? ''),
    queryFn: async () => needsValue(await window.api.pluginNeeds.list(agentId as string)),
    enabled: agentId !== null,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false
  })
}

/** Reads the needs again on every push that can move them. Mount once, for the app's lifetime. */
export function usePluginNeedsWatch(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    const all = (): void => { void queryClient.invalidateQueries({ queryKey: PLUGIN_NEEDS_KEY }) }
    const offs = [
      window.api.github.onChanged(() => {
        all()
        void queryClient.invalidateQueries({ queryKey: PREVIEW_KEY })
      }),
      window.api.localAgents.onChanged((payload) => {
        if (payload.agentId) void queryClient.invalidateQueries({ queryKey: pluginNeedsKey(payload.agentId) })
        else all()
      }),
      // Who may change an agent (whether its person chooses its repositories) moves with sharing.
      window.api.sharing.onChanged(all),
      window.api.mcp.onStatusChanged(all),
      window.api.serviceCredentials.onChanged(all)
    ]
    return () => { for (const off of offs) off() }
  }, [queryClient])
}

/** Where fixed repositories stand for the person before Add, in the order asked; only the first ten are asked about. */
export function useRepoPreview(repos: readonly RepoPreviewInput[]) {
  const asked = repos.slice(0, MAX_REPO_PREVIEWS).map(({ url, access }) => ({ url, access }))
  return useQuery<RepoPreview[]>({
    queryKey: [...PREVIEW_KEY, asked],
    queryFn: async () => needsValue(await window.api.pluginNeeds.preview(asked)),
    enabled: asked.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false
  })
}

/**
 * The repositories the profile's GitHub app may reach: `owner`'s, or everyone's (null). Read again
 * when the window regains focus (the user is back from github.com), the last list staying meanwhile.
 */
export function useGithubRepos(owner: string | null) {
  const query = useQuery<GithubRepoListDto>({
    queryKey: [...REPOS_KEY, owner],
    queryFn: async () => {
      const result = await window.api.github.listRepos(owner)
      if (!result.ok) throw new Error(result.error)
      return result.value
    },
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: false
  })
  const { refetch } = query
  useEffect(() => {
    const onFocus = (): void => { void refetch() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refetch])
  return query
}

/**
 * Save the repository chosen for a role. Owned by the surface that opens the picker, which outlives
 * the dialog: `onSaved` runs at the hook level. A refusal is the mutation's error, in main's words.
 */
export function useSetPluginRepository(onSaved: () => void) {
  const queryClient = useQueryClient()
  return useMutation<void, Error, { agentId: string; plugin: string; role: string; url: string }>({
    mutationFn: async ({ agentId, plugin, role, url }) => {
      const result = await window.api.pluginNeeds.setRepository(agentId, plugin, role, url)
      if (!result.ok) throw new Error(result.message)
    },
    onSuccess: onSaved,
    onSettled: (_result, _error, { agentId }) => { void queryClient.invalidateQueries({ queryKey: pluginNeedsKey(agentId) }) }
  })
}

/** Opens the page where the GitHub app is let into more of an owner's repositories; keeps a refusal for that owner's line. */
export function useOpenRepoAccess(): { open: (owner: string | null) => void; error: (owner: string | null) => string | null } {
  const [failure, setFailure] = useState<{ owner: string | null; error: string } | null>(null)
  return {
    open: (owner) => {
      setFailure(null)
      void window.api.github.openAccess(owner)
        .then((result) => { if (!result.ok) setFailure({ owner, error: result.error }) })
        .catch((error) => setFailure({ owner, error: unwrapIpcError(error, 'Couldn’t open GitHub.') }))
    },
    error: (owner) => (failure && failure.owner === owner ? failure.error : null)
  }
}

export interface ConnectorRuns {
  connect: (providerId: string) => void
  pending: (providerId: string) => boolean
  /** Why its last connect from here failed, in main's own words; null otherwise. */
  error: (providerId: string) => string | null
}

/** Connect (or sign in to) any of several connectors, each with its own state. Owned by the surface, not the line. */
export function useConnectorRuns(): ConnectorRuns {
  const queryClient = useQueryClient()
  const [runs, setRuns] = useState<Record<string, { pending: boolean; error: string | null }>>({})
  return {
    connect: (id) => {
      if (runs[id]?.pending) return
      const set = (pending: boolean, error: string | null): void => setRuns((all) => ({ ...all, [id]: { pending, error } }))
      set(true, null)
      void window.api.mcp.connect(id)
        .then((result) => set(false, result.success ? null : result.error ?? 'Could not connect.'))
        .catch((error) => set(false, unwrapIpcError(error)))
        .finally(() => {
          void queryClient.invalidateQueries({ queryKey: ['mcp-providers'] })
          void queryClient.invalidateQueries({ queryKey: PLUGIN_NEEDS_KEY })
        })
    },
    pending: (id) => runs[id]?.pending ?? false,
    error: (id) => runs[id]?.error ?? null
  }
}

/** The profile's sign-in as the steps ask for it; null while unread. */
export function githubSignInState(status: GithubStatusDto | undefined): GithubSignInState | null {
  return status ? status.account?.state ?? 'signed_out' : null
}
