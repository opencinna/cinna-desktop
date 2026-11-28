import { describe, expect, it, vi } from 'vitest'
import type { DetectedDesktopApp } from '../../../shared/desktopApps'
import type { EngineBinaryState, EngineLoginId } from '../../../shared/engine'
import type { DetectedTool } from '../../../shared/localTools'

/**
 * **Which AI sources the Welcome cards label "Detected".** Cheap facts only —
 * a desktop app bundle, a binary on disk, a CLI on PATH, an Ollama with
 * models that has no credential yet — and a fact that fails reads as absent.
 */

vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('./desktopAppsService', () => ({ desktopAppsService: {} }))
vi.mock('./toolDetectionService', () => ({ toolDetectionService: {} }))
vi.mock('../../engine/engineBinaryService', () => ({ claudeBinaryService: {}, codexBinaryService: {}, antigravityBinaryService: {} }))
vi.mock('../ollamaService', () => ({ ollamaService: {} }))

const { createAiSourceDetection, isLoopbackHost } = await import('./aiSourceDetectionService')

const tool = (id: string, available: boolean): DetectedTool =>
  ({ id, kind: 'cli-assistant', label: id, path: null, available, source: null, version: null }) as DetectedTool

const ready: EngineBinaryState = { state: 'ready', path: '/x', source: 'managed', version: '1' } as EngineBinaryState

interface Machine {
  apps?: DetectedDesktopApp[]
  tools?: DetectedTool[]
  binaries?: Partial<Record<EngineLoginId, EngineBinaryState>>
  ollama?: { running: boolean; models: { id: string; parameterSize: string | null }[]; alreadyConfigured: boolean }
  /** The Ollama hosts in the order main would try them; the loopback default when absent. */
  ollamaHosts?: string[]
  fail?: Partial<Record<'apps' | 'tools' | 'peek' | 'ollama', boolean>>
}

function detector(machine: Machine = {}) {
  const calls = { peek: [] as string[], ollama: 0, ollamaHosts: [] as string[], tools: 0, apps: 0 }
  const subject = createAiSourceDetection({
    desktopApps: async () => {
      calls.apps++
      if (machine.fail?.apps) throw new Error('scan failed')
      return machine.apps ?? []
    },
    tools: async () => {
      calls.tools++
      if (machine.fail?.tools) throw new Error('shell failed')
      return machine.tools ?? []
    },
    peek: async (engine) => {
      calls.peek.push(engine)
      if (machine.fail?.peek) throw new Error('peek failed')
      return machine.binaries?.[engine] ?? { state: 'unresolved' }
    },
    ollamaHosts: () => machine.ollamaHosts ?? ['http://127.0.0.1:11434'],
    ollama: async (host) => {
      calls.ollama++
      calls.ollamaHosts.push(host)
      if (machine.fail?.ollama) throw new Error('socket')
      const o = machine.ollama ?? { running: false, models: [], alreadyConfigured: false }
      return { host, version: o.running ? '0.9' : null, ...o }
    }
  })
  return { subject, calls }
}

const NONE = {
  engines: { claude: { detected: false }, codex: { detected: false }, antigravity: { detected: false } },
  ollama: { detected: false, host: null, model: null }
}

describe('AI source detection', () => {
  it('detects nothing on a bare machine', async () => {
    expect(await detector().subject.detect()).toEqual(NONE)
  })

  it('counts a vendor desktop app for its engine', async () => {
    const { subject } = detector({ apps: [{ id: 'chatgpt', label: 'ChatGPT', engine: 'codex' }] })
    expect((await subject.detect()).engines).toEqual({
      claude: { detected: false },
      codex: { detected: true },
      antigravity: { detected: false }
    })
  })

  it('counts a binary on disk, Antigravity included', async () => {
    const { subject } = detector({ binaries: { antigravity: ready } })
    expect((await subject.detect()).engines.antigravity).toEqual({ detected: true })
  })

  it('counts a CLI on PATH for claude and codex, and never an unavailable one', async () => {
    const { subject } = detector({ tools: [tool('claude', true), tool('codex', false)] })
    const { engines } = await subject.detect()
    expect(engines.claude.detected).toBe(true)
    expect(engines.codex.detected).toBe(false)
  })

  it('does not count the Antigravity IDE or any other tool as the Antigravity runtime', async () => {
    const { subject } = detector({ tools: [tool('antigravity-ide', true), tool('antigravity', true)] })
    expect((await subject.detect()).engines.antigravity.detected).toBe(false)
  })

  it('offers Ollama only when it runs with a model and has no credential yet', async () => {
    const model = { id: 'llama3', parameterSize: '8B' }
    expect((await detector({ ollama: { running: true, models: [model], alreadyConfigured: false } }).subject.detect()).ollama)
      .toEqual({ detected: true, host: 'http://127.0.0.1:11434', model: 'llama3' })
    expect((await detector({ ollama: { running: true, models: [], alreadyConfigured: false } }).subject.detect()).ollama)
      .toEqual({ detected: false, host: null, model: null })
    expect((await detector({ ollama: { running: true, models: [model], alreadyConfigured: true } }).subject.detect()).ollama)
      .toEqual({ detected: false, host: null, model: null })
    expect((await detector({ ollama: { running: false, models: [model], alreadyConfigured: false } }).subject.detect()).ollama)
      .toEqual({ detected: false, host: null, model: null })
  })

  it('never probes an Ollama host off this machine, which could raise the Local Network prompt', async () => {
    const model = { id: 'llama3', parameterSize: '8B' }
    const ollama = { running: true, models: [model], alreadyConfigured: false }
    const lan = detector({ ollama, ollamaHosts: ['http://192.168.1.20:11434'] })
    expect((await lan.subject.detect()).ollama).toEqual({ detected: false, host: null, model: null })
    expect(lan.calls.ollama).toBe(0)

    // A LAN OLLAMA_HOST is skipped; the loopback default after it is still asked.
    const both = detector({ ollama, ollamaHosts: ['http://ollama.lan:11434', 'http://127.0.0.1:11434'] })
    expect((await both.subject.detect()).ollama.host).toBe('http://127.0.0.1:11434')
    expect(both.calls.ollamaHosts).toEqual(['http://127.0.0.1:11434'])

    const local = detector({ ollama, ollamaHosts: ['http://localhost:11500'] })
    expect((await local.subject.detect()).ollama).toEqual({ detected: true, host: 'http://localhost:11500', model: 'llama3' })
  })

  it('tells loopback hosts from network ones', () => {
    for (const host of ['http://127.0.0.1:11434', 'http://127.1.2.3:1', 'http://localhost:11434', 'http://[::1]:11434'])
      expect(isLoopbackHost(host)).toBe(true)
    for (const host of ['http://192.168.1.2:11434', 'http://10.0.0.1', 'http://ollama.lan', 'http://0.0.0.0:11434', 'not a url'])
      expect(isLoopbackHost(host)).toBe(false)
  })

  it('reads every failed fact as absent and never rejects', async () => {
    const { subject } = detector({
      apps: [{ id: 'claude-desktop', label: 'Claude Desktop', engine: 'claude' }],
      fail: { apps: true, tools: true, peek: true, ollama: true }
    })
    expect(await subject.detect()).toEqual(NONE)
  })

  it('keeps the facts that answered when one fails', async () => {
    const { subject } = detector({ tools: [tool('codex', true)], fail: { apps: true, peek: true } })
    expect((await subject.detect()).engines.codex.detected).toBe(true)
  })

  it('primes the runtime facts without probing Ollama', async () => {
    const { subject, calls } = detector()
    subject.prime()
    await vi.waitFor(() => expect(calls.peek).toEqual(['claude', 'codex', 'antigravity']))
    expect(calls.apps).toBe(1)
    expect(calls.tools).toBe(1)
    expect(calls.ollama).toBe(0)
  })
})
