import { create } from 'zustand'
import { V1_SCREEN_KINDS, type ControllerOutput, type EventMessage, type MicStateMessage } from '../../../shared/externalController/protocol'
import { PLACEHOLDER_SESSION_STATE, type ControllerLink, type ControllerLinkMeta, type FreshSessionState } from './session'
import { Listeners } from './transports'

/**
 * Every controller link in connect order, and which one drives the UI: the
 * first link whose session went live (`ok`). A link with an unsupported
 * protocol stays listed, a closed one is removed.
 */
interface ExternalControllerState {
  links: ControllerLinkMeta[]
  primaryId: string | null
}

export const useExternalControllerStore = create<ExternalControllerState>(() => ({ links: [], primaryId: null }))

const registry = new Map<string, ControllerLink>()
const primaryEvents = new Listeners<[EventMessage]>()
const primaryScroll = new Listeners<[number]>()
const primaryMic = new Listeners<[MicStateMessage]>()
const primaryPcm = new Listeners<[Uint8Array]>()
const primaryChange = new Listeners<[ControllerLinkMeta | null]>()
let freshStateProvider: ((kinds: string[]) => FreshSessionState) | null = null

/**
 * The primary stays while its session is live, so a second controller that
 * finishes its handshake later never takes the UI over mid-gesture; when it
 * goes, the first live link in connect order takes over.
 */
function primaryOf(links: ControllerLinkMeta[], current: string | null): string | null {
  if (current && links.some((l) => l.linkId === current && l.status === 'ok')) return current
  return links.find((l) => l.status === 'ok')?.linkId ?? null
}

function commit(links: ControllerLinkMeta[]): void {
  const before = useExternalControllerStore.getState().primaryId
  const primaryId = primaryOf(links, before)
  useExternalControllerStore.setState({ links, primaryId })
  if (primaryId !== before) primaryChange.emit(links.find((l) => l.linkId === primaryId) ?? null)
}

function isPrimary(link: ControllerLink): boolean {
  return useExternalControllerStore.getState().primaryId === link.linkId
}

/** Add a link to the list; it leaves the list when it closes. */
export function registerControllerLink(link: ControllerLink): void {
  if (registry.has(link.linkId) || link.closed) return
  registry.set(link.linkId, link)
  commit([...useExternalControllerStore.getState().links, link.meta])
  link.onMeta((meta) => {
    if (meta.status === 'closed') return
    commit(useExternalControllerStore.getState().links.map((l) => (l.linkId === meta.linkId ? meta : l)))
  })
  link.onEvent((event) => {
    if (isPrimary(link)) primaryEvents.emit(event)
  })
  link.onScroll((v) => {
    if (isPrimary(link)) primaryScroll.emit(v)
  })
  link.onMic((message) => {
    if (isPrimary(link)) primaryMic.emit(message)
  })
  link.onAudio((pcm) => {
    if (isPrimary(link)) primaryPcm.emit(pcm)
  })
  link.onClosed(() => {
    registry.delete(link.linkId)
    commit(useExternalControllerStore.getState().links.filter((l) => l.linkId !== link.linkId))
  })
}

// ---------------------------------------------------------------- the API features use (router, publisher, voice bridge)

/** The link that drives the UI, or null. */
export function getPrimaryControllerLink(): ControllerLink | null {
  const id = useExternalControllerStore.getState().primaryId
  return id ? (registry.get(id) ?? null) : null
}

/** Finished input events of the primary link only (whichever link is primary when it fires). */
export function onPrimaryControllerEvent(listener: (event: EventMessage) => void): () => void {
  return primaryEvents.add(listener)
}

/** Streamed scroll speed (−1..1, positive = towards older messages) of the primary link only. */
export function onPrimaryControllerScroll(listener: (v: number) => void): () => void {
  return primaryScroll.add(listener)
}

/** Whether the primary link announced the scroll stream in its latest `hello`. */
export function primaryControllerCanScroll(): boolean {
  return getPrimaryControllerLink()?.meta.canScroll ?? false
}

/** The screen kinds the primary link's controller draws; the v1 four without one. */
export function primaryControllerKinds(state: ExternalControllerState): readonly string[] {
  return state.links.find((l) => l.linkId === state.primaryId)?.kinds ?? V1_SCREEN_KINDS
}

/** The primary link's microphone state: on, off, error. */
export function onPrimaryControllerMic(listener: (message: MicStateMessage) => void): () => void {
  return primaryMic.add(listener)
}

/**
 * PCM s16le mono 16 kHz from the primary link. Shaped as the voice bridge's
 * PCM source: `{ subscribe: subscribePrimaryControllerPcm }`.
 */
export function subscribePrimaryControllerPcm(onPcm: (s16le: Uint8Array) => void): () => void {
  return primaryPcm.add(onPcm)
}

/** The primary changed: a new one, or `null` when the last live link went (e.g. lost while recording). */
export function onPrimaryControllerChange(listener: (meta: ControllerLinkMeta | null) => void): () => void {
  return primaryChange.add(listener)
}

/** Send a mode, screen, mic command, sound cue or scroll switch to the primary link. Returns whether it went out. */
export function sendToPrimaryController(output: ControllerOutput): boolean {
  return getPrimaryControllerLink()?.send(output) ?? false
}

/**
 * Who supplies the mode and both screens of every fresh session (round B's
 * publisher). `null` restores the placeholder: idle and two text screens.
 */
export function setControllerFreshSessionState(provider: ((kinds: string[]) => FreshSessionState) | null): void {
  freshStateProvider = provider
}

/** What a fresh session sends after the handshake. */
export function controllerFreshSessionState(kinds: string[]): FreshSessionState {
  return freshStateProvider?.(kinds) ?? PLACEHOLDER_SESSION_STATE
}

/** Tests: forget every link and listener. */
export function resetExternalControllerStoreForTests(): void {
  registry.clear()
  primaryEvents.clear()
  primaryScroll.clear()
  primaryMic.clear()
  primaryPcm.clear()
  primaryChange.clear()
  freshStateProvider = null
  useExternalControllerStore.setState({ links: [], primaryId: null })
}
