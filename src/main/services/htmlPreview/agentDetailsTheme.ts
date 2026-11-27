/**
 * The C6 theme transform for a publisher's HTML Details page: the page is
 * shown in the app's resolved theme rather than the OS preference a frame's
 * `prefers-color-scheme` reports. A pure text transform, the same algorithm
 * core web and mobile run over the same fixtures.
 *
 * 1. A page that names neither `prefers-color-scheme`, `color-scheme` nor
 *    `light-dark(` is not dark-capable and stays light (`effective = light`).
 * 2. In `<style>` contents and `media` attribute values, each
 *    `(prefers-color-scheme: X)` becomes `(min-width: 0px)` when X is the
 *    effective scheme and `(max-width: 0px)` otherwise.
 * 3. In `<style>` contents and `style` attributes, a `color-scheme` value
 *    naming both schemes becomes the effective one.
 * 4. Every `<meta name="color-scheme">` goes; one naming the effective scheme
 *    goes in directly after the CSP meta (first in `<head>` without one).
 *
 * Nothing else changes: text, comments, `<script>`/`<textarea>`/`<title>`/`<xmp>`
 * contents, everything after `<plaintext>` and every other attribute stay as written.
 */

export type DetailsColorScheme = 'light' | 'dark'

const ALWAYS = '(min-width: 0px)'
const NEVER = '(max-width: 0px)'

const DARK_CAPABLE = /prefers-color-scheme|color-scheme|light-dark\(/i
const SCHEME_QUERY = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi
/** `color-scheme: <value>`, not `prefers-color-scheme` or a custom `--…-color-scheme`. */
const SCHEME_DECLARATION = /(^|[^-\w])(color-scheme\s*:\s*)([^;}{"'!<]*?)(\s*)(?=[;}"'!<]|$)/gi

/**
 * A start tag's attribute text, unambiguous so a tag that never closes fails
 * in linear time: each character is a quoted run or one character that is
 * not a quote, `<` or `>`. (A pattern where `/` is both a separator and part
 * of a bare value backtracks exponentially: `<p a=b/a=b/…` with no `>`.) The
 * `<` stop also ends a failed attempt at the next tag instead of the end of
 * the page.
 */
export const TAG_ATTRIBUTES = String.raw`(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*`
/**
 * The same, but a bare `<` is an attribute character, as the HTML parser reads
 * it: for the security belts (`stripMetaRefresh`, `retargetWebLinks`), which
 * must not miss a tag over it. Still never exponential; a run of unclosed tags
 * costs what it did before.
 */
export const TAG_ATTRIBUTES_ANY = String.raw`(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*`
const ATTRIBUTE = /([^\s"'>/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
/**
 * Comments, raw-text elements whose contents are not markup, `<style>` blocks,
 * and any other start tag. `<noscript>` is markup here: the frame runs no
 * script, so its contents render. Everything after `<plaintext>` is text.
 */
const TOKEN = new RegExp(
  String.raw`<!--[\s\S]*?(?:-->|$)` +
    String.raw`|<plaintext(?=[\s/>])[\s\S]*$` +
    String.raw`|<(script|textarea|title|xmp)(?=[\s/>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)` +
    String.raw`|<style(${TAG_ATTRIBUTES})>([\s\S]*?)(<\/style\s*>|$)` +
    String.raw`|<([a-zA-Z][^\s/<>"']*)(${TAG_ATTRIBUTES})>`,
  'gi'
)

/** Whether the page has any dark support (C6 step 1). */
export function isDarkCapable(html: string): boolean {
  return DARK_CAPABLE.test(html)
}

/** The scheme the page is shown in: the app's, unless the page has no dark support. */
export function effectiveColorScheme(html: string, theme: DetailsColorScheme): DetailsColorScheme {
  return isDarkCapable(html) ? theme : 'light'
}

function rewriteQueries(text: string, effective: DetailsColorScheme): string {
  return text.replace(SCHEME_QUERY, (_m, scheme: string) => (scheme.toLowerCase() === effective ? ALWAYS : NEVER))
}

function rewriteDeclarations(text: string, effective: DetailsColorScheme): string {
  return text.replace(SCHEME_DECLARATION, (match, before: string, property: string, value: string, trailing: string) =>
    /\blight\b/i.test(value) && /\bdark\b/i.test(value) ? `${before}${property}${effective}${trailing}` : match
  )
}

function decodeAttribute(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
}

function attributeValue(attributes: string, name: string): string | null {
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    if (match[1].toLowerCase() === name) return decodeAttribute(match[3] ?? match[4] ?? match[5] ?? '')
  }
  return null
}

/** The `media` and `style` attribute values rewritten; every other attribute byte for byte. */
function rewriteAttributes(attributes: string, effective: DetailsColorScheme): string {
  return attributes.replace(ATTRIBUTE, (whole, rawName: string, eq: string | undefined, dq?: string, sq?: string, bare?: string) => {
    const name = rawName.toLowerCase()
    if (eq === undefined || (name !== 'media' && name !== 'style')) return whole
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
    const value = dq ?? sq ?? bare ?? ''
    const next = name === 'media' ? rewriteQueries(value, effective) : rewriteDeclarations(value, effective)
    if (next === value) return whole
    // A bare value that now holds spaces (`(min-width: 0px)`) needs quotes to stay one attribute.
    const q = quote === '' && /[\s"'=<>`]/.test(next) ? '"' : quote
    return `${rawName}${eq}${q}${next}${q}`
  })
}

const isColorSchemeMeta = (attributes: string): boolean => attributeValue(attributes, 'name')?.trim().toLowerCase() === 'color-scheme'
const isCspMeta = (attributes: string): boolean =>
  attributeValue(attributes, 'http-equiv')?.trim().toLowerCase() === 'content-security-policy'

/**
 * `tag` as the first child of `<head>`: a `<head>` is made after `<html …>`,
 * else after a leading doctype, else at the start (C4's viewport placement).
 */
export function insertAtHeadStart(html: string, tag: string): string {
  const head = /<head(?=[\s/>])[^>]*>/i.exec(html)
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
  const insert = `<head>${tag}</head>`
  const root = /<html(?=[\s/>])[^>]*>/i.exec(html)
  if (root) return html.slice(0, root.index + root[0].length) + insert + html.slice(root.index + root[0].length)
  const prolog = /^(?:﻿)?\s*(?:<!doctype[^>]*>)?/i.exec(html)
  const at = prolog ? prolog[0].length : 0
  return html.slice(0, at) + insert + html.slice(at)
}

export function colorSchemeMeta(scheme: DetailsColorScheme): string {
  return `<meta name="color-scheme" content="${scheme}">`
}

/** The page for `theme`, and the scheme it ended up in (which paints the frame's background). */
export function applyDetailsTheme(html: string, theme: DetailsColorScheme): { html: string; colorScheme: DetailsColorScheme } {
  const effective = effectiveColorScheme(html, theme)
  const meta = colorSchemeMeta(effective)
  let placed = false
  const out = html.replace(
    TOKEN,
    (
      whole: string,
      _raw: string | undefined,
      styleAttributes: string | undefined,
      styleBody: string | undefined,
      styleClose: string | undefined,
      tagName: string | undefined,
      tagAttributes: string | undefined
    ) => {
      if (styleBody !== undefined) {
        const body = rewriteDeclarations(rewriteQueries(styleBody, effective), effective)
        return `<style${rewriteAttributes(styleAttributes ?? '', effective)}>${body}${styleClose ?? ''}`
      }
      if (tagName === undefined) return whole
      const attributes = tagAttributes ?? ''
      if (tagName.toLowerCase() === 'meta') {
        if (isColorSchemeMeta(attributes)) return ''
        if (!placed && isCspMeta(attributes)) {
          placed = true
          return whole + meta
        }
      }
      const rewritten = rewriteAttributes(attributes, effective)
      return rewritten === attributes ? whole : `<${tagName}${rewritten}>`
    }
  )
  return { html: placed ? out : insertAtHeadStart(out, meta), colorScheme: effective }
}
