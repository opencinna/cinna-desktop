import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyDetailsTheme, effectiveColorScheme, type DetailsColorScheme } from './agentDetailsTheme'

/**
 * C6 over the shared fixtures (the same files core web and mobile test; the
 * table of expected outcomes is `fixtures/agent-details-theme/README.md`).
 * Every expectation is the fixture with the README's edits applied by hand,
 * so the whole output is compared, and "nothing else changes" is checked too.
 */

const FIXTURES = join(__dirname, 'fixtures', 'agent-details-theme')
const fixture = (name: string): string => readFileSync(join(FIXTURES, `${name}.html`), 'utf8')

const TRUE = '(min-width: 0px)'
const FALSE = '(max-width: 0px)'
const CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`
const meta = (scheme: DetailsColorScheme): string => `<meta name="color-scheme" content="${scheme}">`

/** `input` with each [from, to] replaced exactly once, failing loudly when a `from` is missing. */
function edit(input: string, ...edits: Array<[string, string]>): string {
  let out = input
  for (const [from, to] of edits) {
    expect(out.split(from).length - 1, `expected exactly one ${JSON.stringify(from)}`).toBe(1)
    out = out.replace(from, () => to)
  }
  return out
}

const withMeta = (input: string, scheme: DetailsColorScheme): [string, string] => {
  expect(input.startsWith(`<!doctype html><html><head>${CSP_META}`)).toBe(true)
  return [CSP_META, CSP_META + meta(scheme)]
}

/** The CSP meta is still the first child of `<head>`, followed directly by the one color-scheme meta. */
function expectHeadOrder(html: string, scheme: DetailsColorScheme): void {
  expect(html.startsWith(`<!doctype html><html><head>${CSP_META}${meta(scheme)}`)).toBe(true)
  expect(html.match(/<meta name="color-scheme"/g)).toHaveLength(1)
}

describe('applyDetailsTheme over the C6 fixtures', () => {
  describe('A: prefers-color-scheme media queries', () => {
    const input = fixture('A-media-query')
    const expected = (theme: DetailsColorScheme): string =>
      edit(
        input,
        withMeta(input, theme),
        ['@media (prefers-color-scheme: dark) {', `@media ${theme === 'dark' ? TRUE : FALSE} {`],
        ['@media not (PREFERS-COLOR-SCHEME :  dark) {', `@media not ${theme === 'dark' ? TRUE : FALSE} {`],
        ['@media (prefers-color-scheme: light), print {', `@media ${theme === 'light' ? TRUE : FALSE}, print {`]
      )

    for (const theme of ['light', 'dark'] as const) {
      it(`theme=${theme}`, () => {
        const result = applyDetailsTheme(input, theme)
        expect(result.colorScheme).toBe(theme)
        expect(result.html).toBe(expected(theme))
        expectHeadOrder(result.html, theme)
      })
    }
  })

  describe('B: light-dark() under color-scheme: light dark', () => {
    const input = fixture('B-light-dark')
    for (const theme of ['light', 'dark'] as const) {
      it(`theme=${theme}`, () => {
        const result = applyDetailsTheme(input, theme)
        expect(result.colorScheme).toBe(theme)
        expect(result.html).toBe(edit(input, withMeta(input, theme), [':root { color-scheme: light dark; }', `:root { color-scheme: ${theme}; }`]))
        // light-dark() itself is left to the engine, which resolves it from the scheme.
        expect(result.html).toContain('background: light-dark(#ffffff, #111111)')
        expectHeadOrder(result.html, theme)
      })
    }
  })

  describe('C: no dark support stays light', () => {
    const input = fixture('C-no-dark')
    for (const theme of ['light', 'dark'] as const) {
      it(`theme=${theme}`, () => {
        const result = applyDetailsTheme(input, theme)
        expect(result.colorScheme).toBe('light')
        expect(result.html).toBe(edit(input, withMeta(input, 'light')))
        expectHeadOrder(result.html, 'light')
      })
    }

    it('is identical in both themes', () => {
      expect(applyDetailsTheme(input, 'dark')).toEqual(applyDetailsTheme(input, 'light'))
    })
  })

  describe('D: an existing meta, <style media>, only light, inline style and literal text', () => {
    const input = fixture('D-mixed')
    for (const theme of ['light', 'dark'] as const) {
      it(`theme=${theme}`, () => {
        const result = applyDetailsTheme(input, theme)
        expect(result.colorScheme).toBe(theme)
        expect(result.html).toBe(
          edit(
            input,
            [CSP_META + '<meta name="color-scheme" content="light dark">', CSP_META + meta(theme)],
            ['<style media="(prefers-color-scheme: dark)">', `<style media="${theme === 'dark' ? TRUE : FALSE}">`],
            ['<div style="color-scheme: dark light; padding: 8px">', `<div style="color-scheme: ${theme}; padding: 8px">`]
          )
        )
        expect(result.html).toContain(':root { color-scheme: only light; }')
        expect(result.html).toContain('<p>Literal text (prefers-color-scheme: dark) and color-scheme: light dark stay as written.</p>')
        expectHeadOrder(result.html, theme)
      })
    }
  })

  describe('E: a comment, a string and a comment-adjacent declaration', () => {
    const input = fixture('E-edge-cases')
    for (const theme of ['light', 'dark'] as const) {
      it(`theme=${theme}`, () => {
        const result = applyDetailsTheme(input, theme)
        expect(result.colorScheme).toBe(theme)
        expect(result.html).toBe(edit(input, withMeta(input, theme), [':root{/*both*/color-scheme:light dark}', `:root{/*both*/color-scheme:${theme}}`]))
        expect(result.html).toContain('body { /* color-scheme: light dark */ color: red; }\n.card { padding: 4px; }')
        expect(result.html).toContain('p::before { content: "color-scheme: light dark"; }')
        expectHeadOrder(result.html, theme)
      })
    }
  })

  describe('F: scheme words only in body text and an href', () => {
    const input = fixture('F-not-dark-capable')
    for (const theme of ['light', 'dark'] as const) {
      it(`theme=${theme} stays light`, () => {
        const result = applyDetailsTheme(input, theme)
        expect(result.colorScheme).toBe('light')
        expect(result.html).toBe(edit(input, withMeta(input, 'light')))
        expectHeadOrder(result.html, 'light')
      })
    }
  })
})

describe('applyDetailsTheme edges', () => {
  it('never rewrites a declaration inside a comment, which would leave it open and swallow the stylesheet', () => {
    const html = '<head></head><style>body { /* color-scheme: light dark */ color: red; } .card{padding:0} x{color-scheme : light  dark;}</style>'
    expect(applyDetailsTheme(html, 'dark').html).toBe(
      `<head>${meta('dark')}</head><style>body { /* color-scheme: light dark */ color: red; } .card{padding:0} x{color-scheme : dark;}</style>`
    )
  })

  it('reads a scheme word in a style or media attribute as dark support', () => {
    expect(effectiveColorScheme('<div style="background: light-dark(#fff, #000)">x</div>', 'dark')).toBe('dark')
    expect(effectiveColorScheme('<link rel=stylesheet media="(prefers-color-scheme: dark)">', 'dark')).toBe('dark')
    expect(effectiveColorScheme('<a href="https://x/color-scheme" title="light-dark(">x</a><!-- prefers-color-scheme -->', 'dark')).toBe('light')
  })

  it('reads the dark-capable test case-insensitively over the whole document', () => {
    expect(effectiveColorScheme('<p>no styles</p>', 'dark')).toBe('light')
    expect(effectiveColorScheme('<style>a{color:LIGHT-DARK(red, blue)}</style>', 'dark')).toBe('dark')
    expect(effectiveColorScheme('<META NAME="Color-Scheme" content="dark">', 'dark')).toBe('dark')
  })

  it('leaves the bare boolean (prefers-color-scheme) and a single-scheme value alone', () => {
    const html = '<head></head><style>@media (prefers-color-scheme) { a { color-scheme: dark } } b { color-scheme: only dark }</style>'
    expect(applyDetailsTheme(html, 'light').html).toBe(
      `<head>${meta('light')}</head><style>@media (prefers-color-scheme) { a { color-scheme: dark } } b { color-scheme: only dark }</style>`
    )
  })

  it('rewrites both-scheme values in any order, keeps !important, and ignores custom properties', () => {
    const html = '<style>a{color-scheme:dark light!important} b{ --my-color-scheme: light dark } c{color-scheme: only light dark}</style>'
    expect(applyDetailsTheme(html, 'dark').html).toBe(
      `<head>${meta('dark')}</head><style>a{color-scheme:dark!important} b{ --my-color-scheme: light dark } c{color-scheme: dark}</style>`
    )
  })

  it('rewrites media on any element, quoting a bare value that gains spaces', () => {
    const html = '<head><link rel=stylesheet media=(prefers-color-scheme:dark) href=x.css><source media=\'(prefers-color-scheme: light)\'></head>'
    expect(applyDetailsTheme(html, 'dark').html).toBe(
      `<head>${meta('dark')}<link rel=stylesheet media="${TRUE}" href=x.css><source media='${FALSE}'></head>`
    )
  })

  it('counts no scheme word outside styles: text, a comment, a title or another attribute leave the page light', () => {
    const html =
      '<head><title>(prefers-color-scheme: dark)</title></head><!-- <style>@media (prefers-color-scheme: dark){}</style> -->' +
      '<p data-x="(prefers-color-scheme: dark)">color-scheme: light dark</p>'
    expect(applyDetailsTheme(html, 'dark')).toEqual({ html: html.replace('<head>', `<head>${meta('light')}`), colorScheme: 'light' })
  })

  it('removes every color-scheme meta and, without a CSP meta, puts its own first in <head>', () => {
    const html = '<html><head><meta name="viewport" content="x"><meta name=COLOR-SCHEME content=dark></head><body><meta name="color-scheme" content="light"></body></html>'
    expect(applyDetailsTheme(html, 'dark').html).toBe(`<html><head>${meta('dark')}<meta name="viewport" content="x"></head><body></body></html>`)
  })

  it('rewrites inside <noscript>, which renders in a frame with no scripts, and nothing after <plaintext>', () => {
    const html = '<head></head><noscript><style>@media (prefers-color-scheme: dark){a{}}</style></noscript><plaintext><style>@media (prefers-color-scheme: dark){}</style>'
    expect(applyDetailsTheme(html, 'dark').html).toBe(
      `<head>${meta('dark')}</head><noscript><style>@media ${TRUE}{a{}}</style></noscript><plaintext><style>@media (prefers-color-scheme: dark){}</style>`
    )
  })

  it('finds a <style> after a quote in a bare value', () => {
    const html = `<head></head><p title=it's><style>@media (prefers-color-scheme: dark){a{}}</style><i title='>`
    expect(applyDetailsTheme(html, 'light').html).toBe(`<head>${meta('light')}</head><p title=it's><style>@media ${FALSE}{a{}}</style><i title='>`)
  })

  it('stays linear on tags that never close (no catastrophic backtracking in main)', () => {
    const pages = ['<p ' + 'a=b/'.repeat(40_000), '<style '.repeat(40_000), 'x <b '.repeat(40_000), '<p a=b'.repeat(40_000), '<p a="x'.repeat(40_000)]
    const started = performance.now()
    for (const page of pages) applyDetailsTheme(page + ' color-scheme', 'dark')
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('makes a <head> when the page has none', () => {
    expect(applyDetailsTheme('<!doctype html><p>x</p>', 'dark').html).toBe(`<!doctype html><head>${meta('light')}</head><p>x</p>`)
  })
})
