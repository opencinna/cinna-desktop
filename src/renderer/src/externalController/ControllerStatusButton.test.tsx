import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ControllerStatusButton } from './ControllerStatusButton'
import type { ControllerLinkMeta } from './session'
import { resetExternalControllerStoreForTests, useExternalControllerStore } from './store'

const link = (linkId: string, over: Partial<ControllerLinkMeta> = {}): ControllerLinkMeta => ({
  linkId, transport: 'ws', label: `Loopback ${linkId}`, status: 'ok', dev: 'kind', fw: '0.1.0', id: `id-${linkId}`, proto: 1, canScroll: false, kinds: [], ...over
})

afterEach(() => resetExternalControllerStoreForTests())

describe('ControllerStatusButton', () => {
  it('shows only once a link has said hello', () => {
    useExternalControllerStore.setState({ links: [link('a', { status: 'handshake', dev: null, fw: null, id: null, proto: null })], primaryId: null })
    const view = render(<ControllerStatusButton />)
    expect(screen.queryByRole('button', { name: 'Controller Active' })).toBeNull()
    act(() => useExternalControllerStore.setState({ links: [link('a', { status: 'unsupported', proto: 2 })], primaryId: null }))
    expect(screen.getByRole('button', { name: 'Controller Active' }).getAttribute('title')).toBe('Controller Active')
    act(() => useExternalControllerStore.setState({ links: [], primaryId: null }))
    expect(view.container.innerHTML).toBe('')
  })

  it('lists every link with its facts, status and which one drives Cinna', () => {
    useExternalControllerStore.setState({
      links: [link('a'), link('b', { status: 'unsupported', proto: 2, transport: 'serial', label: '1a86:55d3' }), link('c', { status: 'handshake' })],
      primaryId: 'a'
    })
    render(<ControllerStatusButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Controller Active' }))
    const dialog = screen.getByRole('dialog', { name: 'External controllers' })
    const rows = within(dialog).getAllByTestId('controller-link')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('Connected')).toBeTruthy()
    expect(within(rows[0]).getByText('Drives Cinna')).toBeTruthy()
    expect(within(rows[0]).getByText('0.1.0')).toBeTruthy()
    expect(within(rows[0]).getByText('id-a')).toBeTruthy()
    expect(within(rows[0]).getByText('Loopback a')).toBeTruthy()
    expect(within(rows[1]).getByText('Unsupported protocol')).toBeTruthy()
    expect(within(rows[1]).queryByText('Drives Cinna')).toBeNull()
    expect(within(rows[1]).getByText('2')).toBeTruthy()
    expect(within(rows[1]).getByText('1a86:55d3')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
