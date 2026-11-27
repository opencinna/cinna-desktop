/**
 * The start tags of an HTML document as the browser's tokenizer finds them,
 * in one linear pass: for the Details frame's rewrites (`stripMetaRefresh`,
 * `retargetWebLinks`, `ensureViewportMeta`, the C6 theme transform).
 *
 * Why not a regular expression: a tag pattern either backtracks
 * exponentially on a tag that never closes (`/` is both a separator and a
 * bare-value character: `<a a=b/a=b/…`), or reads a quote inside a bare value
 * (`content=it's`) as the start of a quoted run and swallows the tags after
 * it — letting a `<meta http-equiv=refresh>` through, or deleting the page.
 * The tokenizer rules have neither ambiguity.
 *
 * Followed from the WHATWG tokenizer, simplified where nothing here depends on
 * it: comments, `<!…>` / `<?…>` and end tags are skipped; the contents of
 * raw-text and RCDATA elements (`script`, `style`, `textarea`, `title`,
 * `xmp`, `iframe`, `noembed`, `noframes`) are not markup and are reported as
 * the element's `body`; everything after `<plaintext>` is text; a tag cut off
 * by the end of the document is no tag (the browser drops it). `<noscript>` is
 * markup: the Details frame runs no script. Character references are left to
 * the caller.
 */

export interface HtmlAttribute {
  /** As written. */
  rawName: string
  /** Lower-cased. */
  name: string
  /** The value as written, without quotes; null for an attribute with no `=`. */
  value: string | null
  quote: '"' | "'" | ''
  /** The attribute's span in the document, name through closing quote. */
  start: number
  end: number
  /** The value's span, inside any quotes (equal to `end` for no value). */
  valueStart: number
  valueEnd: number
}

export interface HtmlStartTag {
  rawName: string
  /** Lower-cased. */
  name: string
  /** `<` through `>`. */
  start: number
  end: number
  attributes: HtmlAttribute[]
  /** The tag ends `/>` (a `/` that is not part of a value). */
  selfClosing: boolean
  /** Raw-text / RCDATA contents, up to the end tag (or the end of the document). */
  body?: { start: number; end: number }
}

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r'
const isAlpha = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')

/** A start or end tag whose name starts at `nameFrom`: its attributes, and the index after its `>`; null when the document ends first. */
function readTag(html: string, nameFrom: number, limit = html.length): Omit<HtmlStartTag, 'start'> | null {
  const n = limit
  let i = nameFrom
  while (i < n && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>') i++
  const rawName = html.slice(nameFrom, i)
  const attributes: HtmlAttribute[] = []
  let selfClosing = false
  for (;;) {
    // Before an attribute name: whitespace and `/` (a `/` right before `>` closes the tag self-closing).
    while (i < n && (isSpace(html[i]) || html[i] === '/')) {
      selfClosing = html[i] === '/' && html[i + 1] === '>'
      i++
    }
    if (i >= n) return null
    if (html[i] === '>') return { rawName, name: rawName.toLowerCase(), end: i + 1, attributes, selfClosing }
    selfClosing = false
    const start = i
    // The first character may be `=`; after it a name runs to whitespace, `/`, `>` or `=`.
    i++
    while (i < n && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i++
    const attrRawName = html.slice(start, i)
    let j = i
    while (j < n && isSpace(html[j])) j++
    if (j >= n) return null
    if (html[j] !== '=') {
      attributes.push({ rawName: attrRawName, name: attrRawName.toLowerCase(), value: null, quote: '', start, end: i, valueStart: i, valueEnd: i })
      i = j
      continue
    }
    j++
    while (j < n && isSpace(html[j])) j++
    if (j >= n) return null
    const q = html[j]
    if (q === '"' || q === "'") {
      const close = html.indexOf(q, j + 1)
      if (close < 0 || close >= n) return null
      attributes.push({ rawName: attrRawName, name: attrRawName.toLowerCase(), value: html.slice(j + 1, close), quote: q, start, end: close + 1, valueStart: j + 1, valueEnd: close })
      i = close + 1
      continue
    }
    // Unquoted: to whitespace or `>` (quotes, `=`, `<`, `/` and backticks are value characters).
    let k = j
    while (k < n && !isSpace(html[k]) && html[k] !== '>') k++
    attributes.push({ rawName: attrRawName, name: attrRawName.toLowerCase(), value: html.slice(j, k), quote: '', start, end: k, valueStart: j, valueEnd: k })
    i = k
  }
}

/** `html` with ASCII letters lower-cased only, so every index still lines up (`'İ'.toLowerCase()` is two code units). */
export function asciiLower(html: string): string {
  return html.replace(/[A-Z]+/g, (run) => run.toLowerCase())
}

/**
 * `indexOf` that remembers, per needle, the last hit (or that there is none
 * after a point), so repeated searches from a growing position stay linear.
 */
function finder(text: string): (needle: string, from: number) => number {
  const last = new Map<string, number>()
  return (needle, from) => {
    const known = last.get(needle)
    if (known !== undefined && (known === -1 || known >= from)) return known
    const at = text.indexOf(needle, from)
    last.set(needle, at)
    return at
  }
}

const isTagDelimiter = (c: string | undefined): boolean => c === undefined || isSpace(c) || c === '/' || c === '>'

/** Where `</name` (followed by whitespace, `/` or `>`) starts, from `from`; -1 when absent. */
function findEndTag(find: (needle: string, from: number) => number, lower: string, name: string, from: number): number {
  const needle = `</${name}`
  for (let at = find(needle, from); at >= 0; at = find(needle, at + 1)) {
    if (isTagDelimiter(lower[at + needle.length])) return at
  }
  return -1
}

/**
 * The end of a script's contents with the tokenizer's escape states: inside
 * `<!--`, a `<script` opens a "double-escaped" run in which `</script>` does
 * not end the element (it ends the inner one), until `-->`.
 */
function findScriptEnd(find: (needle: string, from: number) => number, lower: string, from: number): number {
  const next = (needle: string, at: number): number => {
    for (let hit = find(needle, at); hit >= 0; hit = find(needle, hit + 1)) {
      if (!needle.endsWith('script') || isTagDelimiter(lower[hit + needle.length])) return hit
    }
    return -1
  }
  const first = (...hits: number[]): number => Math.min(...hits.map((h) => (h < 0 ? Infinity : h)))
  let state: 'data' | 'escaped' | 'double' = 'data'
  let at = from
  for (;;) {
    const end = next('</script', at)
    if (state === 'data') {
      const open = next('<!--', at)
      if (end >= 0 && first(end, open) === end) return end
      if (open < 0) return -1
      state = 'escaped'
      at = open + 4
      continue
    }
    const close = next('-->', at)
    if (state === 'escaped') {
      const inner = next('<script', at)
      const hit = first(end, close, inner)
      if (hit === Infinity) return -1
      if (hit === end) return end
      if (hit === close) {
        state = 'data'
        at = close + 3
      } else {
        state = 'double'
        at = inner + 7
      }
      continue
    }
    const hit = first(end, close)
    if (hit === Infinity) return -1
    if (hit === close) {
      state = 'data'
      at = close + 3
    } else {
      state = 'escaped'
      at = end + 8
    }
  }
}

/**
 * Every start tag in document order. Linear in the length of `html`.
 * `rawText: false` reads raw-text contents as markup too — what the browser
 * does for those names inside `<svg>` / `<math>`, where `title` and `style`
 * are ordinary elements, `<plaintext>` ends nothing and `<![CDATA[` runs to
 * `]]>` — for a caller that must not miss a tag either way; it also reads on
 * past a comment that never closes, which inside raw text is no comment.
 */
export function scanStartTags(html: string, options: { rawText?: boolean } = {}): HtmlStartTag[] {
  const rawText = options.rawText ?? true
  const tags: HtmlStartTag[] = []
  const n = html.length
  const lower = asciiLower(html)
  const find = finder(lower)
  let i = 0
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    const c = html[lt + 1] ?? ''
    if (html.startsWith('<!--', lt)) {
      // `<!-->` and `<!--->` close at once; otherwise `-->` or `--!>`.
      if (html[lt + 4] === '>') i = lt + 5
      else if (html.startsWith('->', lt + 4)) i = lt + 6
      else {
        const close = Math.min(...[find('-->', lt + 4), find('--!>', lt + 4)].map((h) => (h < 0 ? Infinity : h)))
        if (close === Infinity) {
          if (rawText) break
          i = lt + 4
          continue
        }
        i = close + (html.startsWith('-->', close) ? 3 : 4)
      }
      continue
    }
    if (!rawText && lower.startsWith('<![cdata[', lt)) {
      const close = find(']]>', lt + 9)
      if (close >= 0) {
        i = close + 3
        continue
      }
    }
    // Bogus comments: `<!…>`, `<?…>`, and `</` + a non-letter (`</>` is nothing at all).
    if (c === '!' || c === '?' || (c === '/' && !isAlpha(html[lt + 2] ?? ''))) {
      if (c === '/' && html[lt + 2] === '>') {
        i = lt + 3
        continue
      }
      const close = html.indexOf('>', lt + 2)
      if (close < 0) break
      i = close + 1
      continue
    }
    if (c === '/') {
      const end = readTag(html, lt + 2)
      if (!end) break
      i = end.end
      continue
    }
    if (!isAlpha(c)) {
      i = lt + 1
      continue
    }
    const read = readTag(html, lt + 1)
    if (!read) break
    const tag: HtmlStartTag = { ...read, start: lt }
    tags.push(tag)
    i = tag.end
    if (!rawText) continue
    if (tag.name === 'plaintext') break
    if (RAW_TEXT.has(tag.name)) {
      const close = tag.name === 'script' ? findScriptEnd(find, lower, i) : findEndTag(find, lower, tag.name, i)
      tag.body = { start: i, end: close < 0 ? n : close }
      if (close < 0) break
      i = close
    }
  }
  return tags
}

/**
 * The start tag opening at `lt` (a `<` before a letter), read on its own
 * whatever the context, its attributes ending before `limit`; null when it does
 * not close first. For a belt that must find a tag the context scan missed.
 */
export function readStartTagAt(html: string, lt: number, limit = html.length): HtmlStartTag | null {
  const read = readTag(html, lt + 1, limit)
  return read ? { ...read, start: lt } : null
}

export interface HtmlEdit {
  start: number
  end: number
  text: string
}

/** `html` with non-overlapping edits applied (given in any order). */
export function applyEdits(html: string, edits: HtmlEdit[]): string {
  if (edits.length === 0) return html
  const sorted = [...edits].sort((a, b) => a.start - b.start)
  let out = ''
  let at = 0
  for (const edit of sorted) {
    out += html.slice(at, edit.start) + edit.text
    at = edit.end
  }
  return out + html.slice(at)
}

/** An attribute value as the parser reads it: numeric character references decoded. */
export function decodeAttribute(value: string): string {
  // Out of range or a surrogate is U+FFFD, as for the parser (and never a RangeError).
  const char = (code: number): string => (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || code === 0 ? '\ufffd' : String.fromCodePoint(code))
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => char(hex.length > 8 ? Infinity : parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_m, dec: string) => char(dec.length > 9 ? Infinity : parseInt(dec, 10)))
}

/** The first `name` attribute's decoded value (the parser ignores later duplicates); null when absent. */
export function attributeValue(tag: HtmlStartTag, name: string): string | null {
  const attribute = tag.attributes.find((a) => a.name === name)
  return attribute ? decodeAttribute(attribute.value ?? '') : null
}
