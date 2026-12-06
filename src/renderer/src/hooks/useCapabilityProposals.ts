import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { unwrapIpcError } from '../utils/ipcError'
import type {
  CapabilityActionResult,
  CapabilityCardAction,
  CapabilityProposalDto,
  CapabilityTrustedSourceDto
} from '../../../shared/capabilityDiscovery'

/** `['capability-proposals', chatId]`: the chat's proposals, oldest first. */
export const capabilityProposalsKey = (chatId: string): readonly unknown[] => ['capability-proposals', chatId]
/** `['capability-building', chatId]`: whether the chat is in building mode. */
export const capabilityBuildingKey = (chatId: string): readonly unknown[] => ['capability-building', chatId]
export const TRUSTED_SOURCES_KEY = ['capability-trusted-sources'] as const

/**
 * One write on a proposal; `signin:<slot>` names the slot being signed in.
 * `install-agent` / `install-user` are Install plus "Always install from…"
 * (this agent / all my agents); `connect`, `open`, `use_in_chat`, `delegate`
 * and `install_agent` are the card's actions by name (`capabilities.act`).
 */
export type CapabilityActionKind =
  | 'install'
  | 'install-agent'
  | 'install-user'
  | Exclude<CapabilityCardAction, 'install'>
  | 'dismiss'
  | 'retry'
  | 'skip'
  | 'undo'
  | `signin:${string}`

/** The action named by the card; Install keeps its own channel. */
const BY_NAME: ReadonlySet<CapabilityActionKind> = new Set<CapabilityActionKind>(['connect', 'open', 'use_in_chat', 'delegate', 'install_agent'])

/** A changed proposal into the chat's list: replaced by id, or appended. */
export function mergeProposal(list: CapabilityProposalDto[] | undefined, proposal: CapabilityProposalDto): CapabilityProposalDto[] | undefined {
  if (!list) return list
  const at = list.findIndex((entry) => entry.id === proposal.id)
  if (at === -1) return [...list, proposal]
  // An older push arriving after a newer answer does not undo it.
  if (list[at].updatedAt > proposal.updatedAt) return list
  const next = list.slice()
  next[at] = proposal
  return next
}

export interface CapabilityProposalsValue {
  chatId: string
  proposals: CapabilityProposalDto[] | undefined
  /** The list has been read (successfully) at least once. */
  loaded: boolean
  failed: boolean
  refetch: () => void
  /** The action running on a proposal, or null. One at a time per proposal. */
  pendingOf: (proposalId: string) => CapabilityActionKind | null
  /** The last failed action's sentence, shown under the card's action row. */
  errorOf: (proposalId: string) => string | null
  /** Slots whose sign-in was started and is waiting on the browser. */
  signinWaiting: (proposalId: string, slot: string) => boolean
  run: (proposal: CapabilityProposalDto, action: CapabilityActionKind) => void
  building: boolean
  buildingPending: boolean
  buildingError: string | null
  switchToBuilding: () => void
}

export const CapabilityProposalsContext = createContext<CapabilityProposalsValue | null>(null)

export function useCapabilityProposalsContext(): CapabilityProposalsValue | null {
  return useContext(CapabilityProposalsContext)
}

const CHANGED_ELSEWHERE = 'This proposal changed elsewhere.'
const NOT_AVAILABLE = 'This action is no longer available.'

/**
 * The chat's proposals, their pushes and every write on them, owned by the
 * transcript rather than by a card: a card remounts when the transcript
 * regroups or a live block turns into a saved row, and a mutation callback
 * of an unmounted caller never runs. See {@link CapabilityProposalsSource}.
 */
export function useCapabilityProposalsOwner(chatId: string, enabled: boolean): CapabilityProposalsValue {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: capabilityProposalsKey(chatId),
    queryFn: () => window.api.capabilities.list(chatId),
    enabled
  })
  const buildingQuery = useQuery({
    queryKey: capabilityBuildingKey(chatId),
    queryFn: () => window.api.capabilities.buildingMode(chatId),
    enabled
  })

  useEffect(() => {
    if (!enabled) return
    const offUpdated = window.api.capabilities.onUpdated((proposal) => {
      queryClient.setQueryData<CapabilityProposalDto[]>(capabilityProposalsKey(proposal.chatId), (list) => mergeProposal(list, proposal))
    })
    const offBuilding = window.api.capabilities.onBuildingChanged((event) => {
      queryClient.setQueryData<boolean>(capabilityBuildingKey(event.chatId), event.building)
    })
    return () => {
      offUpdated()
      offBuilding()
    }
  }, [enabled, queryClient])

  // The ref is the truth a second click reads at once; the state copy re-renders the cards.
  const pendingRef = useRef<Record<string, CapabilityActionKind>>({})
  const [pending, setPending] = useState<Record<string, CapabilityActionKind>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [waiting, setWaiting] = useState<Record<string, true>>({})
  const buildingPendingRef = useRef(false)
  const [buildingPending, setBuildingPending] = useState(false)
  const [buildingError, setBuildingError] = useState<string | null>(null)
  // The chip's answer belongs to its chat; the transcript is not remounted on a chat switch.
  useEffect(() => {
    setBuildingError(null)
  }, [chatId])

  const run = useCallback((proposal: CapabilityProposalDto, action: CapabilityActionKind): void => {
    const id = proposal.id
    // One write at a time per proposal: a second click while one runs does nothing.
    if (pendingRef.current[id]) return
    // Open changes nothing on the proposal: it holds no other action and greys nothing out.
    const holds = action !== 'open'
    if (holds) {
      pendingRef.current = { ...pendingRef.current, [id]: action }
      setPending(pendingRef.current)
    }
    setErrors((current) => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
    const api = window.api.capabilities
    const slot = action.startsWith('signin:') ? action.slice('signin:'.length) : null
    const call = (): Promise<CapabilityActionResult> => {
      if (slot !== null) return api.signin(id, slot)
      if (BY_NAME.has(action)) return api.act(id, action as CapabilityCardAction)
      switch (action) {
        case 'install': return api.install(id)
        case 'install-agent': return api.install(id, 'agent')
        case 'install-user': return api.install(id, 'user')
        case 'dismiss': return api.dismiss(id)
        case 'retry': return api.retry(id)
        case 'skip': return api.skipSignin(id)
        default: return api.undo(id)
      }
    }
    void (async () => {
      let failure: string | null = null
      try {
        const result = await call()
        if (result.ok) {
          queryClient.setQueryData<CapabilityProposalDto[]>(capabilityProposalsKey(result.proposal.chatId), (list) => mergeProposal(list, result.proposal))
          if (slot !== null) setWaiting((current) => ({ ...current, [`${id}\u0000${slot}`]: true }))
        } else {
          failure = result.code === 'invalid_transition'
            ? CHANGED_ELSEWHERE
            : result.code === 'action_not_available' ? result.message || NOT_AVAILABLE : result.message
          // The proposal moved on, or no longer offers that action: read what it offers now.
          if (result.code === 'invalid_transition' || result.code === 'action_not_available') {
            void queryClient.invalidateQueries({ queryKey: capabilityProposalsKey(proposal.chatId) })
          }
        }
      } catch (err) {
        failure = unwrapIpcError(err, 'Could not reach the app. Try again.')
      }
      if (holds) {
        const next = { ...pendingRef.current }
        delete next[id]
        pendingRef.current = next
        setPending(next)
      }
      if (failure !== null) setErrors((current) => ({ ...current, [id]: failure as string }))
    })()
  }, [queryClient])

  const switchToBuilding = useCallback((): void => {
    if (buildingPendingRef.current) return
    buildingPendingRef.current = true
    setBuildingPending(true)
    setBuildingError(null)
    void (async () => {
      try {
        const result = await window.api.capabilities.switchToBuilding(chatId)
        if (result.ok) queryClient.setQueryData<boolean>(capabilityBuildingKey(chatId), true)
        else setBuildingError(result.message)
      } catch (err) {
        setBuildingError(unwrapIpcError(err, 'Could not switch to building mode.'))
      } finally {
        buildingPendingRef.current = false
        setBuildingPending(false)
      }
    })()
  }, [chatId, queryClient])

  const proposals = query.data
  const refetch = query.refetch
  return useMemo(() => ({
    chatId,
    proposals,
    loaded: query.isSuccess,
    failed: query.isError,
    refetch: () => { void refetch() },
    pendingOf: (id: string) => pending[id] ?? null,
    errorOf: (id: string) => errors[id] ?? null,
    signinWaiting: (id: string, slot: string) =>
      !!waiting[`${id}\u0000${slot}`] || !!proposals?.find((proposal) => proposal.id === id)?.signin.find((entry) => entry.slot === slot)?.startedAt,
    run,
    building: buildingQuery.data === true,
    buildingPending,
    buildingError,
    switchToBuilding
  }), [chatId, proposals, query.isSuccess, query.isError, refetch, pending, errors, waiting, run, buildingQuery.data, buildingPending, buildingError, switchToBuilding])
}

/**
 * Mounted by the transcript only while it holds a `capabilities_*` call (and
 * keyed by chat), as `ArtifactCardsSource` is: a chat without one asks main
 * nothing, and the transcript itself never needs a query client to render.
 */
export function CapabilityProposalsSource({ chatId, onChange }: { chatId: string; onChange: (value: CapabilityProposalsValue | null) => void }): null {
  const value = useCapabilityProposalsOwner(chatId, true)
  useEffect(() => {
    onChange(value)
  }, [value, onChange])
  useEffect(() => () => onChange(null), [onChange])
  return null
}

/** Settings → the trusted auto-install sources, newest first. */
export function useTrustedSources(): ReturnType<typeof useQuery<CapabilityTrustedSourceDto[]>> {
  return useQuery({
    queryKey: TRUSTED_SOURCES_KEY,
    queryFn: async () => {
      const list = await window.api.capabilities.trustedSources()
      return [...list].sort((a, b) => b.createdAt - a.createdAt)
    }
  })
}
