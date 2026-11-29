// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { credentialsLockKey } from '../../../hooks/useCredentialsLock'
import { useFinishSetupStore } from '../../../stores/finishSetup.store'
import { useEditCredentials } from './useEditCredentials'

describe('useEditCredentials.backstop', () => {
  it('drops the cached lock status and requests Edit credentials on the focus', () => {
    const client = new QueryClient()
    client.setQueryData(credentialsLockKey('a1'), { enabled: false })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const requestEdit = vi.fn()
    useFinishSetupStore.setState({ requestEdit } as never)
    const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element =>
      createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useEditCredentials({ id: 'a1', vault: false } as never), { wrapper })
    act(() => result.current.backstop('SLOT'))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: credentialsLockKey('a1') })
    expect(requestEdit).toHaveBeenCalledWith('a1', 'SLOT')
  })
})
