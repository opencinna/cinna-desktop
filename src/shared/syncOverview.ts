/**
 * What syncs on this computer, for the sidebar's Local development icon and
 * Settings → Local Development → Synced agents.
 *
 * Machine-wide rather than per profile: Mutagen sessions and running build
 * turns outlive a profile switch, so the overview lists every one of them,
 * grouped by the profile it belongs to (or "Unknown profile"). Main polls
 * `cinna sync sessions --json`; nothing here starts the Mutagen daemon.
 */

/** One running (not paused) Mutagen session. */
export interface SyncSessionRow {
  identifier: string
  /** `agent_name ?? name ?? identifier`. */
  label: string
  kind: 'cinna' | 'other'
  /** The cloud agent's id for a cinna session; null for any other. */
  agentId: string | null
  state: 'connected' | 'connecting' | 'error'
  /** `foreground` while `cinna dev` drives it. */
  mode: 'foreground' | 'background' | null
  /** Basename of the agent's workspace folder. */
  folder: string | null
  /** Host of the agent's platform URL. */
  server: string | null
  lastSyncAt: string | null
  conflictCount: number
}

/** A turn running in a local build session (a development agent's chat). */
export interface SyncBuildRow {
  chatId: string
  title: string | null
}

export interface SyncOverviewGroup {
  /** The profile id, or `unknown`. */
  key: string
  profileId: string | null
  /** `Ada Lovelace · cinna.example.com`, or `Unknown profile`. */
  label: string
  /** The signed-in profile's group. */
  active: boolean
  builds: SyncBuildRow[]
  sessions: SyncSessionRow[]
}

export interface SyncOverview {
  /** False with no managed `cinna`, or one too old for `sync sessions`. */
  available: boolean
  /** Any listed session is connected. */
  connected: boolean
  /** Anything is listed. */
  active: boolean
  groups: SyncOverviewGroup[]
}

export const EMPTY_SYNC_OVERVIEW: SyncOverview = { available: false, connected: false, active: false, groups: [] }

/** Main → renderer push whenever the overview changes. */
export const SYNC_OVERVIEW_CHANNEL = 'localdev:sync-overview'

export type SyncStopResult = { ok: true } | { ok: false; error: string }

/** One row of `cinna account synced-agents --json`. */
export interface SyncedAgentRow {
  agentId: string
  name: string
  workspacePath: string
  state: 'live' | 'paused' | 'not_syncing' | 'attention'
  detail: string | null
  lastSyncAt: string | null
  heldBack: { path: string; size: number }[]
  /** Null until asked for with sizes. `reclaimable` is an upper bound. */
  sizes: { workspace: number; reclaimable: number } | null
}

/**
 * `supported: false` is not ready (no ready workspace, or an old CLI): not an
 * error and not to be cached for long. `agents: null` is an error as data.
 */
export type SyncedAgentsResult =
  | { supported: false }
  | { supported: true; agents: SyncedAgentRow[]; error?: undefined }
  | { supported: true; agents: null; error: string }

/** `agent free-space` / `agent unsync --delete-files`, as data. */
export type SyncedAgentActionResult =
  | { ok: true; freedBytes?: number; kept: string[] }
  | { ok: false; code: string; error: string; files?: string[]; fileCount?: number }
