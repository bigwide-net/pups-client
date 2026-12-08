import { describe, expect, it } from 'vitest'
import { inReplyToFallback, inReplyToFallbackHref, stripFallbackHtml, stripInReplyToFallback, withInReplyToFallback } from '../src/util.js'

const p = (inner: string) => `<p class="without-extension-source-inreplyto">In reply to ${inner}</p>`

describe('the fallback HTML of inReplyTo (RFC-1, RFC-8)', () => {
  it('links the value, with the feed title or the URL as text', () => {
    expect(inReplyToFallback('https://rss.chat/?id=204')).toBe(p('<a href="https://rss.chat/?id=204">https://rss.chat/?id=204</a>'))
    expect(inReplyToFallback({ value: 'https://rss.chat/?id=204', feedTitle: 'Dave Winer' })).toBe(p('<a href="https://rss.chat/?id=204">Dave Winer</a>'))
    expect(inReplyToFallback({ value: 'https://x.example/feed.json#7', feedTitle: 'X' }, 'https://x.example/posts/7')).toBe(p('<a href="https://x.example/posts/7">X</a>'))
    expect(inReplyToFallback({ value: 'https://x.example/feed.json#7', feedTitle: '  ' })).toBe(p('<a href="https://x.example/feed.json#7">https://x.example/feed.json#7</a>'))
  })

  it('escapes text and attribute', () => {
    expect(inReplyToFallback({ value: 'https://x.example/?a=1&b="2"', feedTitle: '<Tom & "Jerry">' }))
      .toBe(p('<a href="https://x.example/?a=1&amp;b=&quot;2&quot;">&lt;Tom &amp; &quot;Jerry&quot;&gt;</a>'))
  })

  it('names an id without a link, and gives an id without title or an item without inReplyTo nothing', () => {
    expect(inReplyToFallback({ value: 'tag:x.example,2026:1', isPermaLink: false, feedTitle: 'X' })).toBe(p('X'))
    expect(inReplyToFallback({ value: 'https://x.example/1', isPermaLink: false, feedTitle: 'X' })).toBe(p('X'))
    expect(inReplyToFallback({ value: 'tag:x.example,2026:1', isPermaLink: false })).toBeUndefined()
    expect(inReplyToFallback('javascript:alert(1)')).toBeUndefined()
    expect(inReplyToFallback({ value: 'javascript:alert(1)', feedTitle: 'X' }, 'javascript:alert(2)')).toBe(p('X'))
    expect(inReplyToFallback(undefined)).toBeUndefined()
    expect(inReplyToFallback({ feedTitle: 'X' })).toBeUndefined()
  })

  it('is removed with its content, by exact class token', () => {
    expect(stripInReplyToFallback(`${p('<a href="https://x.example/">X</a>')}<p>Hi</p>`)).toBe('<p>Hi</p>')
    expect(stripInReplyToFallback('<p>a</p><div class="x  without-extension-source-inreplyto\ty"><p>in</p><div>deep</div></div><p>b</p>')).toBe('<p>a</p><p>b</p>')
    expect(stripInReplyToFallback('<P CLASS=without-extension-source-inreplyto>In reply to X</P>rest')).toBe('rest')
    expect(stripInReplyToFallback('<p class=\'without-extension-source-inreplyto\'>one</p>x<p class="without-extension-source-inreplyto">two</p>y')).toBe('xy')
    const kept = '<p class="without-extension-source-inreplyto-x">a</p><p class="Without-Extension-Source-InReplyTo">b</p><p title="class=without-extension-source-inreplyto">c</p><p data-class="without-extension-source-inreplyto">d</p>'
    expect(stripInReplyToFallback(kept)).toBe(kept)
    expect(stripFallbackHtml('<p>a</p><span class="without-extension-actions"><a href="https://x.example/">Like</a></span>', 'actions')).toBe('<p>a</p>')
  })

  it('ends an unclosed p where a block starts or its parent ends', () => {
    expect(stripInReplyToFallback('<p class="without-extension-source-inreplyto">In reply to X<p>Hi</p>')).toBe('<p>Hi</p>')
    expect(stripInReplyToFallback('<div><p class="without-extension-source-inreplyto">In reply to X</div><p>Hi</p>')).toBe('<div></div><p>Hi</p>')
    expect(stripInReplyToFallback('<p class="without-extension-source-inreplyto">In reply to <b>X</b>')).toBe('')
  })

  it('is replaced, not added twice, and removed once the item no longer replies', () => {
    const reply = { value: 'https://x.example/1', feedTitle: 'X' }
    const once = withInReplyToFallback('<p>Hi</p>', reply)
    expect(once).toBe(`${p('<a href="https://x.example/1">X</a>')}<p>Hi</p>`)
    expect(withInReplyToFallback(once, reply)).toBe(once)
    expect(withInReplyToFallback('<p class="without-extension-source-inreplyto">Antwort auf <a href="https://x.example/1">x</a></p>\n<p>Hi</p>', reply)).toBe(once)
    expect(withInReplyToFallback(once, undefined)).toBe('<p>Hi</p>')
    expect(withInReplyToFallback('<p>Hi</p>', undefined)).toBe('<p>Hi</p>')
  })

  it('tells the link of an existing fallback', () => {
    expect(inReplyToFallbackHref(`${p('<a href="https://x.example/?a=1&amp;b=2">X</a>')}<p><a href="https://other.example/">o</a></p>`)).toBe('https://x.example/?a=1&b=2')
    expect(inReplyToFallbackHref(`${p('X')}<p><a href="https://other.example/">o</a></p>`)).toBeUndefined()
    expect(inReplyToFallbackHref(p('<a href="javascript:x">X</a>'))).toBeUndefined()
    expect(inReplyToFallbackHref('<p><a href="https://other.example/">o</a></p>')).toBeUndefined()
    expect(inReplyToFallbackHref(undefined)).toBeUndefined()
  })
})
