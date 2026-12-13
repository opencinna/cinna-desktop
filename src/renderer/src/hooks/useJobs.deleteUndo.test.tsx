import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useToastStore } from '../stores/toast.store'
import { useUIStore } from '../stores/ui.store'
import { useChatStore } from '../stores/chat.store'

/**
 * Deleting a job or moving a chat to Trash acts at once and puts Undo on the
 * toast: both are only marked deleted, so Undo clears the mark, and the page
 * that was open opens again if the user is still where deleting left them.
 */

const api = {
  jobs: { delete: vi.fn(async () => ({ success: true })), restore: vi.fn(async () => ({ success: true })) },
  chat: { delete: vi.fn(async () => ({ success: true })), restore: vi.fn(async () => ({ success: true })) }
}
;(window as unknown as { api: unknown }).api = api

const { useDeleteJob } = await import('./useJobs')
const { useDeleteChat } = await import('./useChat')

let client: QueryClient
const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  vi.clearAllMocks()
  useToastStore.setState({ toast: null })
  useUIStore.setState({ activeJobId: 'job-1', activeView: 'job-detail' } as never)
  useChatStore.setState({ activeChatId: null } as never)
})

describe('deleting a job', () => {
  it('leaves its page, offers Undo, and Undo brings it back and reopens it', async () => {
    const { result } = renderHook(() => useDeleteJob(), { wrapper })
    act(() => result.current.mutate({ id: 'job-1', title: 'Nightly check' }))
    await waitFor(() => expect(useToastStore.getState().toast?.message).toBe('Deleted “Nightly check”.'))
    expect(api.jobs.delete).toHaveBeenCalledWith('job-1')
    expect(useUIStore.getState().activeJobId).toBeNull()
    await act(async () => { await useToastStore.getState().toast!.action!.run() })
    expect(api.jobs.restore).toHaveBeenCalledWith('job-1')
    expect(useUIStore.getState().activeJobId).toBe('job-1')
    expect(useUIStore.getState().activeView).toBe('job-detail')
  })

  it('does not pull the user back once they have moved on', async () => {
    const { result } = renderHook(() => useDeleteJob(), { wrapper })
    act(() => result.current.mutate({ id: 'job-1', title: 'Nightly check' }))
    await waitFor(() => expect(useToastStore.getState().toast?.action).toBeTruthy())
    useChatStore.setState({ activeChatId: 'chat-9' } as never)
    await act(async () => { await useToastStore.getState().toast!.action!.run() })
    expect(api.jobs.restore).toHaveBeenCalledWith('job-1')
    expect(useUIStore.getState().activeJobId).toBeNull()
  })

  it('says why on an error toast when main refuses', async () => {
    api.jobs.delete.mockRejectedValueOnce(new Error("Error invoking remote method 'job:delete': JobError: Job not found"))
    const { result } = renderHook(() => useDeleteJob(), { wrapper })
    act(() => result.current.mutate({ id: 'job-1', title: 'Nightly check' }))
    await waitFor(() => expect(useToastStore.getState().toast?.kind).toBe('error'))
    expect(useToastStore.getState().toast?.message).toBe('Job not found')
  })
})

describe('moving a chat to Trash', () => {
  it('offers Undo with its title, and Undo restores and reselects it', async () => {
    useChatStore.setState({ activeChatId: 'c1' } as never)
    client.setQueryData(['chats'], [{ id: 'c1', title: 'Release notes' }])
    const { result } = renderHook(() => useDeleteChat(), { wrapper })
    act(() => result.current.mutate('c1'))
    await waitFor(() => expect(useToastStore.getState().toast?.message).toBe('Moved “Release notes” to Trash.'))
    expect(useChatStore.getState().activeChatId).toBeNull()
    await act(async () => { await useToastStore.getState().toast!.action!.run() })
    expect(api.chat.restore).toHaveBeenCalledWith('c1')
    expect(useChatStore.getState().activeChatId).toBe('c1')
  })
})
