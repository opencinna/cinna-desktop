import { describe, expect, it } from 'vitest'
import { applyEdits, attributeValue, scanStartTags } from './htmlStartTags'

/** The tokenizer rules the Details rewrites stand on. */

const names = (html: string, rawText = true) => scanStartTags(html, { rawText }).map((t) => t.name)

describe('scanStartTags', () => {
  it('reads a quote inside a bare value as a value character, not a quoted run', () => {
    const tags = scanStartTags(`<meta name=description content=Publisher's><meta http-equiv=refresh content="0"><span title='x'>'</span>`)
    expect(tags.map((t) => t.name)).toEqual(['meta', 'meta', 'span'])
    expect(attributeValue(tags[0], 'content')).toBe("Publisher's")
    expect(attributeValue(tags[1], 'http-equiv')).toBe('refresh')
  })

  it('keeps `/` in a bare value and marks only a real `/>` self-closing', () => {
    const [a, b, c] = scanStartTags('<a href=https://e.example/docs/><br/><img src=x />')
    expect(attributeValue(a, 'href')).toBe('https://e.example/docs/')
    expect(a.selfClosing).toBe(false)
    expect(b.selfClosing).toBe(true)
    expect(c.selfClosing).toBe(true)
  })

  it('reads `/` as a separator between attributes, `>` inside quotes as a value character, and the first duplicate', () => {
    const [meta] = scanStartTags(`<meta/http-equiv="refresh"/content='a>b' http-equiv=x>`)
    expect(attributeValue(meta, 'http-equiv')).toBe('refresh')
    expect(attributeValue(meta, 'content')).toBe('a>b')
    // After a bare value `/` is a value character, as for the parser: this is no refresh.
    const [bare] = scanStartTags('<meta/http-equiv=refresh/content=0>')
    expect(attributeValue(bare, 'http-equiv')).toBe('refresh/content=0')
  })

  it('skips comments, bogus comments, end tags and raw-text contents; a cut-off tag is no tag', () => {
    expect(names('<!-- <a> --><!doctype html><?x <b>?></p><script><i></script><title><u></title><style><s></style><em')).toEqual([
      'script',
      'title',
      'style'
    ])
    expect(names('<!--><a><!---><b>')).toEqual(['a', 'b'])
    expect(names('<svg><title><meta></title></svg>', false)).toEqual(['svg', 'title', 'meta'])
    expect(names('<p>x<plaintext><a>')).toEqual(['p', 'plaintext'])
    expect(names('a < b <3 <>')).toEqual([])
  })

  it('reports a raw-text body, to the end tag or the end of the document', () => {
    const html = '<style>a{}</STYLE ><style>b{}'
    const [one, two] = scanStartTags(html)
    expect(html.slice(one.body!.start, one.body!.end)).toBe('a{}')
    expect(html.slice(two.body!.start, two.body!.end)).toBe('b{}')
  })

  it('is linear on tags and quotes that never close', () => {
    const pages = ['<p ' + 'a=b/'.repeat(100_000), '<style '.repeat(100_000), '<p a="x'.repeat(100_000), "<p a='".repeat(100_000), '<!--'.repeat(100_000)]
    const started = performance.now()
    for (const page of pages) scanStartTags(page, { rawText: false })
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('applies edits in any order', () => {
    expect(applyEdits('abcdef', [{ start: 4, end: 5, text: 'E' }, { start: 0, end: 1, text: '' }, { start: 2, end: 2, text: '+' }])).toBe('b+cdEf')
  })
})
