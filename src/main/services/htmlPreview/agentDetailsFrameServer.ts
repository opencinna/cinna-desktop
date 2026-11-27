import { randomBytes } from 'node:crypto'
import { AGENT_DETAILS_CSP, AGENT_DETAILS_FRAME_HOST_PREFIX } from '../../../shared/agentDetails'
import { HTML_PREVIEW_SCHEME } from './htmlPreviewServer'
import { applyDetailsTheme, insertAtHeadStart, type DetailsColorScheme } from './agentDetailsTheme'
import { applyEdits, asciiLower, attributeValue, readStartTagAt, scanStartTags, type HtmlEdit, type HtmlStartTag } from './htmlStartTags'

/** Open details frames at once; the oldest is dropped past it. */
export const MAX_AGENT_DETAILS_FRAME_TOKENS = 16

interface Entry {
  html: Buffer
  /** The profile that asked; the token serves nothing to another. */
  userId: string
}

export interface AgentDetailsFrameServerDeps {
  /** The active profile, read on every request. */
  currentUserId: () => string
  maxTokens?: number
  newToken?: () => string
}

function securityHeaders(): Record<string, string> {
  return {
    'Content-Security-Policy': AGENT_DETAILS_CSP,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
  }
}

function status(code: number, text: string): Response {
  return new Response(text, { status: code, headers: { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' } })
}

const notFound = (): Response => status(404, 'Not found')

const isRefresh = (tag: HtmlStartTag): boolean => tag.name === 'meta' && attributeValue(tag, 'http-equiv')?.trim().toLowerCase() === 'refresh'

/**
 * Every literal `<meta` read as a tag on its own, twice: up to the next
 * `<meta` (a tag whose value holds another `<meta` fails there), and
 * unbounded but never overlapping (a read that succeeds is skipped past; the
 * first that runs into the end of the page ends this read). Both stay linear.
 */
function contextFreeMetaTags(html: string): HtmlStartTag[] {
  const lower = asciiLower(html)
  const starts: number[] = []
  for (let at = lower.indexOf('<meta'); at >= 0; at = lower.indexOf('<meta', at + 5)) {
    const next = html[at + 5]
    if (next === undefined || /[\s/>]/.test(next)) starts.push(at)
  }
  const tags: HtmlStartTag[] = []
  let covered = 0
  let unbounded = true
  starts.forEach((start, k) => {
    const bounded = readStartTagAt(html, start, starts[k + 1] ?? html.length)
    if (bounded) tags.push(bounded)
    if (!unbounded || start < covered) return
    const whole = readStartTagAt(html, start)
    if (!whole) unbounded = false
    else {
      tags.push(whole)
      covered = whole.end
    }
  })
  return tags
}

/**
 * The page without its `<meta http-equiv="refresh">` tags (any case, quoting
 * or attribute order; the first `http-equiv` counts, as for the parser).
 * Belt and braces beside the sandbox (no automatic features) and the
 * navigation guard: a page shown here must never send the window, or the
 * browser, anywhere on its own. Three passes, and what any of them finds
 * goes: the tokenizer scan with raw-text elements as the HTML parser reads
 * them, the same with their contents as markup (`<svg><title><meta …>` is a
 * live meta), and every literal `<meta` read on its own ({@link contextFreeMetaTags}),
 * for any context the scan gets wrong. A removed tag becomes `<!---->`, so the text either side
 * cannot join into a new one (`<<meta …>meta http-equiv=refresh …>`).
 */
export function stripMetaRefresh(html: string): string {
  const spans = new Map<number, number>()
  const found = [...scanStartTags(html), ...scanStartTags(html, { rawText: false }), ...contextFreeMetaTags(html)]
  for (const tag of found) if (isRefresh(tag)) spans.set(tag.start, Math.max(spans.get(tag.start) ?? 0, tag.end))
  // Where the passes disagree about a span, the overlapping ones go together.
  const edits: HtmlEdit[] = []
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = edits[edits.length - 1]
    if (last && start < last.end) last.end = Math.max(last.end, end)
    else edits.push({ start, end, text: '<!---->' })
  }
  return applyEdits(html, edits)
}

/**
 * Every `https:` link sent to `target="_top"`, its own target replaced. The
 * app window's CSP refuses an `https:` load in a subframe before main's
 * navigation guard sees it, so a plain link would turn the frame into an
 * error page; a `_top` navigation inside a click (the sandbox's
 * `allow-top-navigation-by-user-activation`) reaches the guard, which sends it
 * to the browser. Fragment links stay in the frame. A link this misses only
 * goes dead: the enforcement is the sandbox and the guard, not this.
 */
export function retargetWebLinks(html: string): string {
  const edits: HtmlEdit[] = []
  for (const tag of scanStartTags(html)) {
    if (tag.name !== 'a' && tag.name !== 'area') continue
    const href = attributeValue(tag, 'href')
    if (href === null || !/^\s*https:/i.test(href)) continue
    const kept = tag.attributes.filter((a) => a.name !== 'target').map((a) => ` ${html.slice(a.start, a.end)}`)
    edits.push({ start: tag.start, end: tag.end, text: `<${tag.rawName}${kept.join('')} target="_top"${tag.selfClosing ? ' /' : ''}>` })
  }
  return applyEdits(html, edits)
}

/** C4's viewport tag, word for word. */
export const AGENT_DETAILS_VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">'

/**
 * C4's viewport rule for a page core never normalised (a folder agent's own
 * file): the tag goes in as the first child of `<head>` — a `<head>` is made
 * after `<html …>`, else after a leading doctype, else at the start — and only
 * when the page has no viewport tag. Nothing else changes.
 */
export function ensureViewportMeta(html: string): string {
  const tags = scanStartTags(html)
  if (tags.some((tag) => tag.name === 'meta' && attributeValue(tag, 'name')?.trim().toLowerCase() === 'viewport')) return html
  return insertAtHeadStart(html, AGENT_DETAILS_VIEWPORT_META, tags)
}

/**
 * An agent's Details page in the app: `cinna-preview://det-<token>/` serves one
 * HTML document main already holds (core's answer or a folder agent's file),
 * and nothing else — every other path is a 404, so the page can load nothing.
 * The C4 policy is sent as a header beside core's meta tag; the bytes are
 * served as received except for any `<meta http-equiv="refresh">`, the
 * target of `https:` links ({@link retargetWebLinks}) and the C6 theme
 * transform for the app's theme ({@link applyDetailsTheme}), with no link helper (no script could run it: the frame
 * has no `allow-scripts` and the policy has no `script-src`).
 */
export function createAgentDetailsFrameServer(deps: AgentDetailsFrameServerDeps) {
  const maxTokens = deps.maxTokens ?? MAX_AGENT_DETAILS_FRAME_TOKENS
  const newToken = deps.newToken ?? (() => `${AGENT_DETAILS_FRAME_HOST_PREFIX}${randomBytes(24).toString('hex')}`)
  const entries = new Map<string, Entry>()

  return {
    /** Whether a `cinna-preview:` host is a details frame's. */
    owns(host: string): boolean {
      return host.startsWith(AGENT_DETAILS_FRAME_HOST_PREFIX)
    },

    /**
     * A token for one document, served to `userId` (the active profile when omitted).
     * `addViewport`: a folder agent's own file, which core's C4 normalisation never saw.
     * `theme`: the app's resolved theme; the page gets C6 ({@link applyDetailsTheme}) last,
     * and `colorScheme` is the scheme it ended up in (light for a page with no dark support).
     * Without a theme the page is served untransformed and `colorScheme` is light.
     */
    register(
      html: string,
      userId: string = deps.currentUserId(),
      options: { addViewport?: boolean; theme?: DetailsColorScheme } = {}
    ): { token: string; url: string; colorScheme: DetailsColorScheme } {
      const token = newToken()
      let page = retargetWebLinks(stripMetaRefresh(html))
      if (options.addViewport) page = ensureViewportMeta(page)
      let colorScheme: DetailsColorScheme = 'light'
      if (options.theme) {
        ;({ html: page, colorScheme } = applyDetailsTheme(page, options.theme))
        // Removing a color-scheme meta can join the text either side into a refresh tag: strip again.
        page = stripMetaRefresh(page)
      }
      entries.set(token, { html: Buffer.from(page, 'utf8'), userId })
      while (entries.size > maxTokens) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return { token, url: `${HTML_PREVIEW_SCHEME}://${token}/`, colorScheme }
    },

    release(token: unknown): boolean {
      return typeof token === 'string' && entries.delete(token)
    },

    size(): number {
      return entries.size
    },

    async handle(request: { url: string; method: string }): Promise<Response> {
      if (request.method !== 'GET' && request.method !== 'HEAD') return status(405, 'Method not allowed')
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return notFound()
      }
      if (url.protocol !== `${HTML_PREVIEW_SCHEME}:`) return notFound()
      const entry = entries.get(url.hostname)
      if (!entry) return notFound()
      if (entry.userId !== deps.currentUserId()) {
        entries.delete(url.hostname)
        return notFound()
      }
      if (url.pathname !== '/') return notFound()
      const headers = {
        ...securityHeaders(),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(entry.html.length)
      }
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
      return new Response(new Uint8Array(entry.html), { status: 200, headers })
    }
  }
}

export type AgentDetailsFrameServer = ReturnType<typeof createAgentDetailsFrameServer>
