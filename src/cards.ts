import { PupsError } from './errors.js'
import type { FeedItem } from './feed.js'
import { accountHost, visibleText } from './handles.js'
import { escapeHtml, isHttpUrl, isObject, withoutElements } from './util.js'

/**
 * The post that a card describes (Sharing and Linking "Fields"): what the app knows about the post the user shares,
 * quotes, links or replies to. All text is plain text. `sharedPostFromItem()` makes one from a JSON Feed item.
 */
export interface SharedPost {
  /** The web page of the shared post; for a feed item without a page, its item address. */
  url: string
  /** The item address: the feed's URL + `#` + the percent-encoded id (see `itemAddress()`). Left out for a page. */
  itemAddress?: string
  /** The feed's URL, to subscribe to. */
  feedUrl?: string
  title?: string
  /** A short description; `sharedPostFromItem()` shortens it to about 300 characters. */
  summary?: string
  /** The name of the site or feed. */
  siteName?: string
  /** The site's home page. */
  siteUrl?: string
  author?: {
    name?: string
    /** Their profile or domain. */
    url?: string
    /** Their socialspec account, e.g. `@mara.example.net`. */
    socialspec?: string
  }
  /** When it was published, RFC 3339. */
  published?: string
  /** Its image, preferably a resized copy on the user's host (Sharing and Linking "The image"). */
  image?: { url: string; width?: number; height?: number }
}

/** The kind of a card (Sharing and Linking "The three kinds"). */
export type CardKind = 'share' | 'quote' | 'link'

export interface CardOptions {
  /** Default `share`. */
  kind?: CardKind
  /**
   * The quoted passage of a quote card, as HTML (Feed HTML), e.g. `<p>…</p>`. It is inserted as it is, so it must be
   * sanitized HTML: escape plain text.
   */
  quote?: string
  /** The language of the date's text, a BCP 47 tag. Default `en`. */
  lang?: string
}

const CLASSES: Record<CardKind, string> = { share: 'sharing-card h-cite u-repost-of', quote: 'sharing-card h-cite u-quotation-of', link: 'sharing-card h-cite' }
/** The largest `width` of a card's image (Sharing and Linking "The patterns"). */
const MAX_WIDTH: Record<CardKind, number> = { share: Infinity, link: 240, quote: 120 }
const SUMMARY_LENGTH = 300

const isHttps = (value: unknown): value is string => isHttpUrl(value) && value.startsWith('https:')
const text = (value: unknown) => typeof value == 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : undefined
const attr = (name: string, value: string | number | undefined) => value ? ` ${name}="${escapeHtml(`${value}`)}"` : ''
const size = (n: unknown) => typeof n == 'number' && Number.isFinite(n) && n >= 1 ? Math.round(n) : undefined

/**
 * The item address of an item (Sharing and Linking "Links to feeds and feed items"): `feedUrl` without fragment, `#`,
 * and `id`, with every character percent-encoded except the unreserved ones and `/?:@!$&'()*+,;=`.
 */
export function itemAddress(feedUrl: string, id: string): string {
  return `${feedUrl.split('#')[0]}#${encodeURIComponent(id).replace(/%(2F|3F|3A|40|24|26|2B|2C|3B|3D)/g, decodeURIComponent)}`
}

/** The date of an RFC 3339 timestamp, for people (the day in the timestamp's own time zone); undefined if invalid. */
function dateText(published: string, lang: string): string | undefined {
  const m = /^(\d{4})-(\d\d)-(\d\d)[Tt ]/.exec(published)
  if (!m || Number.isNaN(Date.parse(published))) return
  const day = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)
  try {
    return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'UTC' }).format(day)
  } catch {
    return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(day)
  }
}

/** The `img` of a card: the full size in a share, at most 240 pixels wide in a link, 120 in a quote. */
function imageHtml(image: SharedPost['image'], kind: CardKind): string {
  if (!image || !isHttpUrl(image.url)) return ''
  const max = MAX_WIDTH[kind]
  let width = size(image.width)
  let height = width && size(image.height)
  if (width && width > max) {
    height &&= Math.max(1, Math.round(height * max / width))
    width = max
  }
  if (!width && max < Infinity) width = max
  return `<img class="u-photo" src="${escapeHtml(image.url)}" alt=""${attr('width', width)}${attr('height', height)}>`
}

/**
 * The HTML of a sharing card that describes `post`, in the pattern of its kind ("The patterns"): a `share` (the
 * default) for a post that passes `post` on, e.g. a reply in the user's own feed; a `quote` with the passage in
 * `options.quote`; or a `link`. Optional fields are left out with their separators; site and author are links if
 * their URLs are known. `data-feed-href` is written only for https item and feed addresses. A post with a share or
 * quote card in the user's own feed sets `_source.inReplyTo` to `post.itemAddress` (or `post.url` for a page), puts
 * the user's comment after the card, and has no `_source.markdown`, which can't carry a card (Sharing and Linking "In
 * RSS and Atom").
 * @throws {PupsError} `invalid_request` if `post.url` is no http(s) URL, or a quote has no `quote`.
 */
export function cardHtml(post: SharedPost, options: CardOptions = {}): string {
  const kind = options.kind ?? 'share'
  if (!isHttpUrl(post.url)) throw new PupsError('invalid_request', `A card needs the http(s) URL of the shared post, not "${post.url}" (Sharing and Linking).`)
  const quote = options.quote?.trim()
  if (kind == 'quote' && !quote) throw new PupsError('invalid_request', 'A quote card needs the quoted passage (Sharing and Linking).')
  // `linkExtra` only on an `a`, `extra` on both.
  const element = (cls: string, name: string | undefined, href: unknown, extra = '', linkExtra = '') => name && (isHttpUrl(href)
    ? `<a class="${cls}" href="${escapeHtml(href)}"${linkExtra}${extra}>${escapeHtml(name)}</a>`
    : `<span class="${cls.split(' ')[0]}"${extra}>${escapeHtml(name)}</span>`)
  const socialspec = accountHost(post.author?.socialspec)
  const date = post.published && dateText(post.published, options.lang ?? 'en')
  const source = [
    element('p-publication', text(post.siteName), post.siteUrl, '', attr('data-feed-href', isHttps(post.feedUrl) ? post.feedUrl : undefined)),
    element('p-author h-card', text(post.author?.name), post.author?.url, attr('data-socialspec', socialspec && `@${socialspec}`)),
    date && `<time class="dt-published" datetime="${escapeHtml(post.published!)}">${escapeHtml(date)}</time>`,
  ].filter(Boolean).join(' · ')
  const title = text(post.title)
  const link = `<a class="u-url${title ? ' p-name' : ''}" href="${escapeHtml(post.url)}"${attr('data-feed-href', isHttps(post.itemAddress) ? post.itemAddress : undefined)}>${escapeHtml(title ?? post.url)}</a>`
  const image = imageHtml(post.image, kind)
  const summary = text(post.summary)
  const body = kind == 'quote'
    ? `<div class="e-content">${quote}</div><p>${image && `${image} `}— ${link}${source && `, ${source}`}</p>`
    : `${image}${source && `<p>${source}</p>`}<p><strong>${link}</strong></p>${summary ? `<p class="p-summary">${escapeHtml(summary)}</p>` : ''}`
  return `<blockquote class="${CLASSES[kind]}" cite="${escapeHtml(post.url)}">${body}</blockquote>`
}

/** `text` shortened to about `max` characters at a word boundary, ending with "…". */
function shorten(text: string, max = SUMMARY_LENGTH): string {
  const chars = [...text]
  if (chars.length <= max) return text
  const cut = chars.slice(0, max).join('')
  const space = cut.lastIndexOf(' ')
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?…-]+$/, '')}…`
}

const socialspecOf = (o: unknown) => isObject(o) && isObject(o._source) && isObject(o._source.accounts) ? accountHost(o._source.accounts.socialspec) : undefined
const firstAuthor = (o: Record<string, unknown>) =>
  [...Array.isArray(o.authors) ? o.authors : [], o.author].find(a => isObject(a) && (text(a.name) || text(a.url))) as Record<string, unknown> | undefined

/**
 * The `SharedPost` of a JSON Feed item (Sharing and Linking "Where the data comes from"), for `cardHtml()`. `feed` is
 * the feed document that contains it, `options.url` the URL it was fetched from. The item address is `options.address`,
 * else the feed's `feed_url` (in a JSON Feed archive its own URL, the preferred one), else `options.url`, + `#` + the
 * id.
 * The summary is the item's `summary`, else the text of `content_html` without cards, or `content_text`, shortened to
 * about 300 characters. The author is the item's first, else the feed's; the account the item's
 * `_source.accounts.socialspec`, else the feed's if it has no `_submissions` (for an archive, pass the feed file's).
 * The image is not copied: store a resized copy (Sharing and Linking "The image") and replace `image` before calling
 * `cardHtml()`.
 * @throws {PupsError} `invalid_request` if the item has neither a web page nor an item address.
 */
export function sharedPostFromItem(item: FeedItem, feed: Record<string, unknown>, options: { url?: string; address?: string } = {}): SharedPost {
  const absolute = (value: unknown, base?: string) => {
    if (!text(value)) return
    try {
      const url = new URL(text(value)!, base)
      return url.protocol == 'https:' || url.protocol == 'http:' ? url.href : undefined
    } catch {
      return
    }
  }
  const fetched = absolute(options.url)
  const feedFile = absolute(feed.feed_url, fetched) ?? fetched
  const updates = isObject(feed._archive) ? absolute(feed._archive.updates_url, feedFile) : undefined
  const id = typeof item.id == 'string' || typeof item.id == 'number' ? `${item.id}` : undefined
  const address = options.address ?? (feedFile && id !== undefined ? itemAddress(feedFile, id) : undefined)
  const url = absolute(item.url, address ?? feedFile) ?? (isHttpUrl(address) ? address : undefined)
  if (!url) throw new PupsError('invalid_request', `The item "${id}" has no web page and no item address (Sharing and Linking).`)
  const content = text(item.summary)
    ?? (typeof item.content_html == 'string' ? text(visibleText(withoutElements(item.content_html, 'sharing-card'))) : undefined)
    ?? text(item.content_text)
  const author = firstAuthor(item) ?? firstAuthor(feed)
  const account = socialspecOf(item) ?? (feed._submissions ? undefined : socialspecOf(feed))
  const name = text(author?.name)
  const authorUrl = absolute(author?.url, url)
  const image = absolute(item.image ?? item.banner_image, url)
  const published = text(item.date_published) ?? text(item.date_modified)
  const title = text(item.title)
  const siteName = text(feed.title)
  const siteUrl = absolute(feed.home_page_url, feedFile)
  return {
    url,
    ...address ? { itemAddress: address } : {},
    ...updates ?? feedFile ? { feedUrl: updates ?? feedFile } : {},
    ...title ? { title } : {},
    ...content ? { summary: shorten(content) } : {},
    ...siteName ? { siteName } : {},
    ...siteUrl ? { siteUrl } : {},
    ...name || authorUrl || account ? { author: { ...name ? { name } : {}, ...authorUrl ? { url: authorUrl } : {}, ...account ? { socialspec: `@${account}` } : {} } } : {},
    ...published ? { published } : {},
    ...image ? { image: { url: image } } : {},
  }
}
