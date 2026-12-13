import { create } from 'zustand'
import type { SettingsMenu } from './ui.store'

/** A link under the message that opens a Settings tab. */
export interface ToastLink {
  label: string
  settingsMenu: SettingsMenu
}

/** The link every toast carried before links became optional: agent visibility lives there. */
export const PROFILE_AGENTS_LINK: ToastLink = { label: 'Settings → Profile → Agents', settingsMenu: 'profile-agents' }

/** Omitted: the plain toast every caller had before kinds. */
export type ToastKind = 'info' | 'success' | 'warning' | 'error'

/**
 * A button on the toast (Undo). The toast stays while `run` is in flight and
 * closes when it resolves; a rejection is shown as an error toast instead.
 */
export interface ToastAction {
  label: string
  run: () => Promise<void>
  /** What the error toast says when `run` rejects. */
  failure?: string
}

export interface ToastOptions {
  /** Omitted: the Profile → Agents link. `null`: no link. */
  link?: ToastLink | null
  kind?: ToastKind
  action?: ToastAction
  /** How long it stays, paused while the pointer is on it. Omitted: 10 s. */
  durationMs?: number
}

/** An undo toast stays at least this long, so the button can be reached. */
export const UNDO_TOAST_MS = 8000

export interface ToastItem {
  id: number
  message: string
  link: ToastLink | null
  kind?: ToastKind
  action?: ToastAction
  durationMs?: number
}

interface ToastState {
  toast: ToastItem | null
  /** Returns the toast's id, so a caller can later dismiss only its own toast. */
  show: (message: string, options?: ToastOptions) => number
  dismiss: () => void
}
// Unique even for two toasts in one millisecond, so dismissing by id never
// takes another caller's toast.
let lastId = 0
export const useToastStore = create<ToastState>((set) => ({
  toast: null,
  show: (message, options) => {
    const id = Math.max(Date.now(), lastId + 1)
    lastId = id
    set({ toast: { id, message, link: options?.link === undefined ? PROFILE_AGENTS_LINK : options.link, kind: options?.kind, action: options?.action, durationMs: options?.durationMs } })
    return id
  },
  dismiss: () => set({ toast: null })
}))

/** "Archived." with an Undo button, for a step that can be taken back. */
export function showUndoToast(message: string, undo: () => Promise<void>, failure = 'That couldn’t be undone; try again.'): number {
  return useToastStore.getState().show(message, {
    link: null,
    action: { label: 'Undo', run: undo, failure },
    durationMs: UNDO_TOAST_MS
  })
}
