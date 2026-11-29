import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { RendererReadiness } from './rendererReadiness'

describe('RendererReadiness', () => {
  it('is not ready until the renderer says so, and follows its unsubscribe', () => {
    const r = new RendererReadiness()
    expect(r.isReady()).toBe(false)
    r.set(true)
    expect(r.isReady()).toBe(true)
    r.set(false)
    expect(r.isReady()).toBe(false)
  })

  it('resets on a main-frame navigation, not on a subframe or same-document one', () => {
    const r = new RendererReadiness()
    const wc = new EventEmitter()
    r.watch(wc)
    r.set(true)
    wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(r.isReady()).toBe(true)
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(r.isReady()).toBe(false)
  })

  it('resets when the renderer process is gone', () => {
    const r = new RendererReadiness()
    const wc = new EventEmitter()
    r.watch(wc)
    r.set(true)
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(r.isReady()).toBe(false)
  })
})
