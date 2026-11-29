import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Settings → Development → Testing: the experimental external controller API switch, off by default. */

let appSettings: Record<string, unknown> | undefined = {}
const setAppSetting = vi.fn()

vi.mock('../../hooks/useAppSettings', () => ({
  useAppSettings: () => ({ data: appSettings, isLoading: false }),
  useSetAppSetting: () => ({ mutate: setAppSetting, isPending: false })
}))

const { DevelopmentSettingsSection } = await import('./DevelopmentSettingsSection')

const toggle = (): HTMLElement => screen.getByRole('switch', { name: /Enable experimental API/ })

beforeEach(() => {
  appSettings = { experimentalControllerApi: false }
  setAppSetting.mockReset()
})

describe('DevelopmentSettingsSection', () => {
  it('shows the experimental API switch off by default, and turns it on', () => {
    render(<DevelopmentSettingsSection />)
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle())
    expect(setAppSetting).toHaveBeenCalledWith({ key: 'experimentalControllerApi', value: true })
  })

  it('turns it off again', () => {
    appSettings = { experimentalControllerApi: true }
    render(<DevelopmentSettingsSection />)
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle())
    expect(setAppSetting).toHaveBeenCalledWith({ key: 'experimentalControllerApi', value: false })
  })

  it('writes nothing before the settings are read', () => {
    appSettings = undefined
    render(<DevelopmentSettingsSection />)
    fireEvent.click(toggle())
    expect(setAppSetting).not.toHaveBeenCalled()
  })
})
