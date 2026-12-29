import { describe, expect, it } from 'vitest'
import { cardHtml, itemAddress, type SharedPost, sharedPostFromItem } from '../src/cards.js'
import { isPupsError } from '../src/errors.js'
import type { FeedItem } from '../src/feed.js'
import { Mentions } from '../src/mentions.js'

const JSON_FEED_SOURCE = 'https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md'
const page = 'https://slowweb.example.org/2026/12/rss-moment'
const mara: SharedPost = {
  url: page,
  itemAddress: 'https://slowweb.example.org/feed.json#rss-moment',
  feedUrl: 'https://slowweb.example.org/feed.json',
  title: 'Why RSS readers are having a moment',
  summary: 'Algorithmic feeds are losing trust.',
  siteName: 'The Slow Web Journal',
  siteUrl: 'https://slowweb.example.org/',
  author: { name: 'Mara Lindqvist', url: 'https://mara.example.net/', socialspec: '@mara.example.net' },
  published: '2026-12-09T08:00:00Z',
  image: { url: 'https://tim.example.com/cards/rss-moment-1200.jpg', width: 1200, height: 630 },
}
const errorCode = (f: () => unknown) => {
  try {
    f()
  } catch (e) {
    return isPupsError(e) ? e.code : e
  }
  return undefined
}

describe('cards (Sharing and Linking)', () => {
  it('writes a share in the pattern of the RFC', () => {
    expect(cardHtml(mara)).toBe('<blockquote class="sharing-card h-cite u-repost-of" cite="https://slowweb.example.org/2026/12/rss-moment">'
      + '<img class="u-photo" src="https://tim.example.com/cards/rss-moment-1200.jpg" alt="" width="1200" height="630">'
      + '<p><a class="p-publication" href="https://slowweb.example.org/" data-feed-href="https://slowweb.example.org/feed.json">The Slow Web Journal</a>'
      + ' · <a class="p-author h-card" href="https://mara.example.net/" data-socialspec="@mara.example.net">Mara Lindqvist</a>'
      + ' · <time class="dt-published" datetime="2026-12-09T08:00:00Z">Dec 9, 2026</time></p>'
      + '<p><strong><a class="u-url p-name" href="https://slowweb.example.org/2026/12/rss-moment" data-feed-href="https://slowweb.example.org/feed.json#rss-moment">Why RSS readers are having a moment</a></strong></p>'
      + '<p class="p-summary">Algorithmic feeds are losing trust.</p></blockquote>')
  })

  it('writes a quote and a link, with their image sizes', () => {
    expect(cardHtml({ ...mara, siteUrl: undefined, author: { name: 'Mara Lindqvist' } }, { kind: 'quote', quote: '<p>Nobody missed the algorithm.</p>' }))
      .toBe('<blockquote class="sharing-card h-cite u-quotation-of" cite="https://slowweb.example.org/2026/12/rss-moment">'
        + '<div class="e-content"><p>Nobody missed the algorithm.</p></div>'
        + '<p><img class="u-photo" src="https://tim.example.com/cards/rss-moment-1200.jpg" alt="" width="120" height="63">'
        + ' — <a class="u-url p-name" href="https://slowweb.example.org/2026/12/rss-moment" data-feed-href="https://slowweb.example.org/feed.json#rss-moment">Why RSS readers are having a moment</a>,'
        + ' <span class="p-publication">The Slow Web Journal</span> · <span class="p-author">Mara Lindqvist</span>'
        + ' · <time class="dt-published" datetime="2026-12-09T08:00:00Z">Dec 9, 2026</time></p></blockquote>')
    const link = cardHtml(mara, { kind: 'link' })
    expect(link).toMatch(/^<blockquote class="sharing-card h-cite" cite=/)
    expect(link).toContain('width="240" height="126"')
    expect(link).toContain('<p class="p-summary">')
    // Smaller images keep their size; without a known size, links and quotes get the largest width only.
    expect(cardHtml({ ...mara, image: { url: mara.image!.url, width: 100, height: 50 } }, { kind: 'link' })).toContain('width="100" height="50"')
    expect(cardHtml({ ...mara, image: { url: mara.image!.url } }, { kind: 'quote', quote: 'x' })).toContain('alt="" width="120">')
    expect(cardHtml({ ...mara, image: { url: mara.image!.url } })).toContain('alt="">')
    expect(errorCode(() => cardHtml(mara, { kind: 'quote' }))).toBe('invalid_request')
  })

  it('leaves out optional fields with their separators', () => {
    expect(cardHtml({ url: page, summary: 'Just a note.' })).toBe(`<blockquote class="sharing-card h-cite u-repost-of" cite="${page}">`
      + `<p><strong><a class="u-url" href="${page}">${page}</a></strong></p><p class="p-summary">Just a note.</p></blockquote>`)
    const noAuthor = cardHtml({ ...mara, author: undefined, image: undefined })
    expect(noAuthor).toContain('<p><a class="p-publication" href="https://slowweb.example.org/" data-feed-href="https://slowweb.example.org/feed.json">The Slow Web Journal</a> · <time')
    expect(noAuthor).not.toContain('<img')
    expect(cardHtml({ url: page, title: 'T', published: 'yesterday', itemAddress: 'http://x.example/feed.json#1' }))
      .toBe(`<blockquote class="sharing-card h-cite u-repost-of" cite="${page}"><p><strong><a class="u-url p-name" href="${page}">T</a></strong></p></blockquote>`)
    expect(cardHtml({ url: page, title: 'T' }, { kind: 'quote', quote: '<p>q</p>' })).toContain('<p>— <a class="u-url p-name"')
    expect(cardHtml({ ...mara, published: '2026-12-09T23:30:00-05:00' }, { lang: 'de' })).toContain('>09.12.2026</time>')
    expect(errorCode(() => cardHtml({ url: 'javascript:alert(1)' }))).toBe('invalid_request')
  })

  it('escapes text and attributes', () => {
    const html = cardHtml({ url: 'https://x.example/?a=1&b="2"', title: '<b>Tom</b> & "Jerry"', siteName: 'It\'s <me>', author: { name: 'A&B', socialspec: 'nonsense"' },
      image: { url: 'https://x.example/i.jpg?"onerror="x' } })
    expect(html).toContain('cite="https://x.example/?a=1&amp;b=&quot;2&quot;"')
    expect(html).toContain('>&lt;b&gt;Tom&lt;/b&gt; &amp; &quot;Jerry&quot;</a>')
    expect(html).toContain('<span class="p-publication">It&#39;s &lt;me&gt;</span> · <span class="p-author">A&amp;B</span>')
    expect(html).toContain('src="https://x.example/i.jpg?&quot;onerror=&quot;x"')
    expect(html).not.toContain('data-socialspec')
  })

  it('percent-encodes the id of an item address', () => {
    expect(itemAddress('https://example.com/feed.xml', 'https://example.com/?p=42')).toBe('https://example.com/feed.xml#https://example.com/?p=42')
    expect(itemAddress('https://example.com/feed.json#old', 'post 42')).toBe('https://example.com/feed.json#post%2042')
    expect(itemAddress('https://x.example/f.json', 'a%b#c€!*\'();=&+,$@~')).toBe('https://x.example/f.json#a%25b%23c%E2%82%AC!*\'();=&+,$@~')
  })
})

describe('sharedPostFromItem', () => {
  const feed = {
    version: 'https://jsonfeed.org/version/1.1', title: 'The Slow Web Journal', home_page_url: 'https://slowweb.example.org/',
    feed_url: 'https://slowweb.example.org/feed.json', authors: [{ name: 'Editors' }], _source: { about: JSON_FEED_SOURCE, accounts: { socialspec: '@slowweb.example.org' } },
  }

  it('maps an item and its feed', () => {
    const item: FeedItem = {
      id: 'rss moment', url: '/2026/12/rss-moment', title: 'Why RSS readers are having a moment', date_published: '2026-12-09T08:00:00Z', image: 'img/a.jpg',
      authors: [{ name: 'Mara Lindqvist', url: 'https://mara.example.net/' }], _source: { about: JSON_FEED_SOURCE, accounts: { socialspec: '@mara.example.net' } },
      content_html: `<blockquote class="sharing-card h-cite u-repost-of" cite="https://x.example/"><p>Other post</p></blockquote><p>${'word '.repeat(100)}</p>`,
    }
    expect(sharedPostFromItem(item, feed, { url: 'https://slowweb.example.org/feed.json?x' })).toEqual({
      url: page,
      itemAddress: 'https://slowweb.example.org/feed.json#rss%20moment',
      feedUrl: 'https://slowweb.example.org/feed.json',
      title: 'Why RSS readers are having a moment',
      summary: `${'word '.repeat(59)}word…`,
      siteName: 'The Slow Web Journal',
      siteUrl: 'https://slowweb.example.org/',
      author: { name: 'Mara Lindqvist', url: 'https://mara.example.net/', socialspec: '@mara.example.net' },
      published: '2026-12-09T08:00:00Z',
      image: { url: 'https://slowweb.example.org/2026/12/img/a.jpg' },
    })
  })

  it('takes the summary, author and account of the feed where the item has none', () => {
    const item: FeedItem = { id: '1', summary: '  Short  one. ', content_text: 'Long text', date_modified: '2026-12-10T00:00:00Z' }
    const post = sharedPostFromItem(item, feed)
    expect(post).toMatchObject({ url: 'https://slowweb.example.org/feed.json#1', itemAddress: 'https://slowweb.example.org/feed.json#1', summary: 'Short one.',
      author: { name: 'Editors', socialspec: '@slowweb.example.org' }, published: '2026-12-10T00:00:00Z' })
    expect(sharedPostFromItem({ id: '1', content_text: 'Text' }, { ...feed, _submissions: { url: 'https://x.example/s' } }).author).toEqual({ name: 'Editors' })
    expect(sharedPostFromItem({ id: '1', content_text: 'Text' }, feed).summary).toBe('Text')
    expect(errorCode(() => sharedPostFromItem({ id: '1' }, { title: 'No URL' }))).toBe('invalid_request')
  })

  it('uses the URL of a JSON Feed archive as item address, and its feed file to subscribe to', () => {
    const archive = { ...feed, feed_url: 'https://slowweb.example.org/feed/feed.000003.json', _archive: { updates_url: 'https://slowweb.example.org/feed.json', number: 3 } }
    expect(sharedPostFromItem({ id: 'a', url: page }, archive)).toMatchObject({ itemAddress: 'https://slowweb.example.org/feed/feed.000003.json#a', feedUrl: 'https://slowweb.example.org/feed.json' })
  })

  it('is read from the address of an item by Mentions.sharedPost()', async () => {
    const fetchFn: typeof fetch = async input => {
      const url = new Request(input).url
      if (url != 'https://slowweb.example.org/feed.json') return new Response(null, { status: 404 })
      return new Response(JSON.stringify({ ...feed, _submissions: { url: 'https://slowweb.example.org/submit' }, items: [{ id: 'rss moment', url: page, content_text: 'Hi' }] }))
    }
    const mentions = new Mentions({ fetch: fetchFn })
    const post = await mentions.sharedPost('https://slowweb.example.org/feed.json#rss%20moment')
    expect(post).toEqual({ url: page, itemAddress: 'https://slowweb.example.org/feed.json#rss%20moment', feedUrl: 'https://slowweb.example.org/feed.json', summary: 'Hi',
      siteName: 'The Slow Web Journal', siteUrl: 'https://slowweb.example.org/', author: { name: 'Editors' } })
    await expect(mentions.sharedPost('https://slowweb.example.org/feed.json#nope')).rejects.toMatchObject({ code: 'not_found' })
  })
})
