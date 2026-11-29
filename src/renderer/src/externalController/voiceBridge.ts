import { create } from 'zustand'
import type { PcmSource } from '../components/chat/voice/useVoiceRecorder'
import { Listeners } from './transports'

/**
 * The composer a controller dictates into: the main chat view's composer for
 * the open session, registered by its voice control while it is mounted.
 * One at a time; the last one registered wins, and unregistering hands the
 * slot back to the one before it.
 */
export interface ControllerVoiceTarget {
  /** The session this composer belongs to. */
  chatId: string
  draftKey: string
  /** Voice input is shown here and not blocked (no permission, no engine). */
  available(): boolean
  /** Start a dictation from the controller's PCM; whether it started. */
  start(source: PcmSource): boolean
  /**
   * Stop, wait for the last words, send once (the headphone double click).
   * Resolves whether the send went out; false when nothing was recording,
   * nothing was heard or the dictation failed.
   */
  send(): Promise<boolean>
  /**
   * Cancel and take this dictation's text out of the draft: nothing is sent.
   * With a message, it is shown through the voice error path.
   */
  discard(error?: string): void
}

const targets: ControllerVoiceTarget[] = []
const targetChange = new Listeners<[ControllerVoiceTarget | null]>()
const sessionEnded = new Listeners<[ControllerVoiceTarget]>()

export function registerControllerVoiceTarget(target: ControllerVoiceTarget): () => void {
  targets.push(target)
  targetChange.emit(target)
  return () => {
    const index = targets.lastIndexOf(target)
    if (index < 0) return
    const wasTop = index === targets.length - 1
    targets.splice(index, 1)
    if (wasTop) targetChange.emit(currentControllerVoiceTarget())
  }
}

export function currentControllerVoiceTarget(): ControllerVoiceTarget | null {
  return targets[targets.length - 1] ?? null
}

export function onControllerVoiceTargetChange(listener: (target: ControllerVoiceTarget | null) => void): () => void {
  return targetChange.add(listener)
}

/**
 * The target for `chatId`, waiting up to `timeoutMs` for it to register (a
 * session just opened from Quick Navigation mounts its composer a moment later).
 */
export function waitForControllerVoiceTarget(chatId: string, timeoutMs: number): Promise<ControllerVoiceTarget | null> {
  const now = currentControllerVoiceTarget()
  if (now?.chatId === chatId) return Promise.resolve(now)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off()
      resolve(null)
    }, timeoutMs)
    const off = targetChange.add((target) => {
      if (target?.chatId !== chatId) return
      clearTimeout(timer)
      off()
      resolve(target)
    })
  })
}

/** A controller-started dictation ended on its own (an engine error, the composer's own stop, a keystroke). */
export function notifyControllerDictationEnded(target: ControllerVoiceTarget): void {
  sessionEnded.emit(target)
}

export function onControllerDictationEnded(listener: (target: ControllerVoiceTarget) => void): () => void {
  return sessionEnded.add(listener)
}

// ---------------------------------------------------------------- what the controller's voice is doing

/** `starting`: waiting for the session's composer to register before recording. */
export type ControllerVoicePhase = 'idle' | 'starting' | 'recording' | 'sending'

interface ControllerVoiceState {
  phase: ControllerVoicePhase
  /** The session being dictated into. */
  chatId: string | null
  /** Whole seconds recorded and the last second's level (0–1), updated at most once a second. */
  secs: number
  level: number
  /**
   * A short word for the second screen after an answer ("Sent", "Voice
   * unavailable"); cleared by the next controller event.
   */
  notice: string | null
}

export const useControllerVoiceStore = create<ControllerVoiceState>(() => ({
  phase: 'idle',
  chatId: null,
  secs: 0,
  level: 0,
  notice: null
}))

/** RMS of s16le PCM, 0–1. */
export function pcmRms(s16le: Uint8Array): number {
  const count = s16le.byteLength >> 1
  if (count === 0) return 0
  const view = new DataView(s16le.buffer, s16le.byteOffset, count * 2)
  let sum = 0
  for (let i = 0; i < count; i++) {
    const v = view.getInt16(i * 2, true) / 0x8000
    sum += v * v
  }
  return Math.sqrt(sum / count)
}

/** Speech sits around 0.05–0.25 RMS; scaled so a normal voice fills most of the meter. */
export function levelFromRms(rms: number): number {
  return Math.round(Math.min(1, rms * 4) * 100) / 100
}

/**
 * While recording: count seconds and the level from `subscribe`'s PCM into
 * the store, at most once a second. Returns a stop.
 */
export function startRecordingMeter(subscribe: PcmSource['subscribe'], now: () => number = Date.now): () => void {
  const startedAt = now()
  let sum = 0
  let samples = 0
  const off = subscribe((pcm) => {
    const count = pcm.byteLength >> 1
    const rms = pcmRms(pcm)
    sum += rms * rms * count
    samples += count
  })
  useControllerVoiceStore.setState({ secs: 0, level: 0 })
  const timer = setInterval(() => {
    const level = samples ? levelFromRms(Math.sqrt(sum / samples)) : 0
    sum = 0
    samples = 0
    useControllerVoiceStore.setState({ secs: Math.floor((now() - startedAt) / 1000), level })
  }, 1000)
  return () => {
    off()
    clearInterval(timer)
  }
}

/** Tests: forget every target and listener, back to idle. */
export function resetControllerVoiceForTests(): void {
  targets.length = 0
  targetChange.clear()
  sessionEnded.clear()
  useControllerVoiceStore.setState({ phase: 'idle', chatId: null, secs: 0, level: 0, notice: null })
}
