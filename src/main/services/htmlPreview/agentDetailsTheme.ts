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
 * Tags are found by `scanStartTags` (the browser's tokenizer rules). Nothing
 * else changes: text, comments, raw-text contents other than `<style>`'s,
 * everything after `<plaintext>` and every other attribute stay as written.
 */

import { applyEdits, attributeValue, scanStartTags, type HtmlAttribute, type HtmlEdit, type HtmlStartTag } from './htmlStartTags'

export type DetailsColorScheme = 'light' | 'dark'

const ALWAYS = '(min-width: 0px)'
const NEVER = '(max-width: 0px)'

const DARK_CAPABLE = /prefers-color-scheme|color-scheme|light-dark\(/i
const SCHEME_QUERY = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi
/** `color-scheme: <value>`, not `prefers-color-scheme` or a custom `--…-color-scheme`. */
const SCHEME_DECLARATION = /(^|[^-\w])(color-scheme\s*:\s*)([^;}{"'!<]*?)(\s*)(?=[;}"'!<]|$)/gi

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

/** A rewritten attribute value, quoted when a bare one now holds spaces (`(min-width: 0px)`). */
function attributeEdit(attribute: HtmlAttribute, next: string): HtmlEdit {
  if (attribute.quote !== '' || !/[\s"'=<>`]/.test(next)) return { start: attribute.valueStart, end: attribute.valueEnd, text: next }
  return { start: attribute.valueStart, end: attribute.valueEnd, text: `"${next}"` }
}

/** The `media` and `style` values of one tag rewritten; every other byte stays. */
function attributeEdits(tag: HtmlStartTag, effective: DetailsColorScheme): HtmlEdit[] {
  const edits: HtmlEdit[] = []
  for (const attribute of tag.attributes) {
    if (attribute.value === null || (attribute.name !== 'media' && attribute.name !== 'style')) continue
    const next = attribute.name === 'media' ? rewriteQueries(attribute.value, effective) : rewriteDeclarations(attribute.value, effective)
    if (next !== attribute.value) edits.push(attributeEdit(attribute, next))
  }
  return edits
}

const isColorSchemeMeta = (tag: HtmlStartTag): boolean => attributeValue(tag, 'name')?.trim().toLowerCase() === 'color-scheme'
const isCspMeta = (tag: HtmlStartTag): boolean => attributeValue(tag, 'http-equiv')?.trim().toLowerCase() === 'content-security-policy'

/**
 * `tag` as the first child of `<head>`: a `<head>` is made after `<html …>`,
 * else after a leading doctype, else at the start (C4's viewport placement).
 * Only real start tags count, not text inside a comment or a script.
 */
export function insertAtHeadStart(html: string, tag: string, tags: HtmlStartTag[] = scanStartTags(html)): string {
  const head = tags.find((t) => t.name === 'head')
  if (head) return html.slice(0, head.end) + tag + html.slice(head.end)
  const insert = `<head>${tag}</head>`
  const root = tags.find((t) => t.name === 'html')
  if (root) return html.slice(0, root.end) + insert + html.slice(root.end)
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
  const tags = scanStartTags(html)
  const edits: HtmlEdit[] = []
  let placed = false
  for (const tag of tags) {
    if (tag.name === 'meta') {
      if (isColorSchemeMeta(tag)) {
        edits.push({ start: tag.start, end: tag.end, text: '' })
        continue
      }
      if (!placed && isCspMeta(tag)) {
        placed = true
        edits.push({ start: tag.end, end: tag.end, text: meta })
      }
    }
    edits.push(...attributeEdits(tag, effective))
    if (tag.name === 'style' && tag.body) {
      const body = html.slice(tag.body.start, tag.body.end)
      const next = rewriteDeclarations(rewriteQueries(body, effective), effective)
      if (next !== body) edits.push({ start: tag.body.start, end: tag.body.end, text: next })
    }
  }
  const out = applyEdits(html, edits)
  return { html: placed ? out : insertAtHeadStart(out, meta), colorScheme: effective }
}
