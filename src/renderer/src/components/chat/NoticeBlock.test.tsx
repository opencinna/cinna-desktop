import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { NoticeBlock } from './NoticeBlock'

/**
 * A warning notice (a provider error, a turn gone silent) is one expanded row
 * in the warning colour with a triangle, live and persisted alike — never the
 * dot an info notice folds to in compact mode.
 */
describe('NoticeBlock tone', () => {
  it('draws a warning as a row, with no toggle', () => {
    const { container } = render(<NoticeBlock content="Gemini answered an error (503)." tone="warning" />)
    const row = container.querySelector('[data-notice-tone="warning"]') as HTMLElement
    expect(row).toBeTruthy()
    expect(row.textContent).toBe('Gemini answered an error (503).')
    expect(row.className).toContain('text-[var(--color-severity-warning-text)]')
    expect(row.className).not.toContain('text-muted')
    expect(row.querySelector('svg.lucide-triangle-alert, svg.lucide-alert-triangle')).toBeTruthy()
    expect(row.querySelector('svg.lucide-info')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('draws the live warning as the same row, adding the Stop hint only while the turn can be stopped', () => {
    // Mutation: drop the `stoppable &&` guard on the hint → the saved row still says "Stop ends the turn."
    const { container } = render(<NoticeBlock content="No reply yet." tone="warning" stoppable />)
    const row = container.querySelector('[data-notice-tone="warning"]') as HTMLElement
    expect(row.textContent).toBe('No reply yet. Stop ends the turn.')
    expect(row.getAttribute('role')).toBeNull()
    const persisted = render(<NoticeBlock content="No reply yet." tone="warning" />).container.querySelector('[data-notice-tone="warning"]') as HTMLElement
    expect(persisted.textContent).toBe('No reply yet.')
    // No jump between the live and the saved form.
    expect(persisted.className).toBe(row.className)
  })

  it('colours the triangle like the composer warning, the text with the severity text token', () => {
    const { container } = render(<NoticeBlock content="x" tone="warning" />)
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('text-[var(--color-warning)]')
  })

  it('draws an info notice as a muted row, never with the Stop hint', () => {
    const { container } = render(<NoticeBlock content="Starting up" stoppable />)
    expect(container.textContent).toBe('Starting up')
    expect(container.querySelector('svg.lucide-info')).toBeTruthy()
    expect(container.querySelector('[data-notice-tone]')).toBeNull()
  })
})
