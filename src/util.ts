import { PupsError } from './errors.js'

/** Whether `value` is a plain object, not an array or null. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value == 'object' && !Array.isArray(value)

/** Base64url without padding (RFC 4648 §5), as PKCE requires. */
export function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** `length` bytes from the cryptographically secure generator, base64url-encoded. */
export const randomString = (length: number) => base64url(crypto.getRandomValues(new Uint8Array(length)))

export async function sha256Base64url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return base64url(new Uint8Array(digest))
}

/** Resolves after `ms` milliseconds, or rejects with `aborted` when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export const abortError = () => new PupsError('aborted', 'The operation was aborted.')

/**
 * `fetch` with a timeout and an optional caller signal. Network failures become `network` errors,
 * the caller's abort becomes `aborted`. HTTP error statuses are returned, not thrown.
 */
export async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) throw abortError()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await fetchFn(url, { ...init, signal: controller.signal })
  } catch (e) {
    if (signal?.aborted) throw abortError()
    const host = new URL(url).host
    throw new PupsError('network', timedOut
      ? `No response from ${host} within ${timeoutMs / 1000} seconds.`
      : `Could not reach ${host}: ${networkProblem(e)}`,
    { cause: e })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

const networkProblems: Record<string, string> = {
  ENOTFOUND: 'the domain name doesn\'t exist. Check the spelling.',
  EAI_AGAIN: 'the domain name can\'t be looked up right now. Check the connection and the spelling.',
  ECONNREFUSED: 'the server refused the connection. Is it running, and does it accept HTTPS on port 443?',
  ECONNRESET: 'the connection was reset.',
  ETIMEDOUT: 'the connection timed out.',
  EHOSTUNREACH: 'the host is unreachable.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its TLS certificate is self-signed and not trusted.',
  SELF_SIGNED_CERT_IN_CHAIN: 'its TLS certificate chain contains an untrusted self-signed certificate.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its TLS certificate can\'t be verified.',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'the issuer of its TLS certificate is not trusted.',
  CERT_HAS_EXPIRED: 'its TLS certificate has expired.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'its TLS certificate is for another domain.',
}

/**
 * Explains a failed `fetch`. Node puts the reason (`ENOTFOUND`, certificate errors, …) in `cause.code`; browsers
 * hide it, and there a missing CORS header is a common cause.
 */
function networkProblem(e: unknown): string {
  const cause = (e as { cause?: { code?: string; message?: string } })?.cause
  const known = cause?.code && networkProblems[cause.code]
  if (known) return known
  if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ''}.`
  return typeof window == 'undefined'
    ? `${(e as Error)?.message ?? 'the request failed'}.`
    : 'check the connection and the spelling of the domain, and that the server sends CORS headers.'
}

/** Parses `value` as a URL, or returns undefined. */
export function parseUrl(value: unknown): URL | undefined {
  if (typeof value != 'string') return
  try {
    return new URL(value)
  } catch {
    return
  }
}

/** Whether `host` is `clientHost`, optionally with or without a leading `www.` (RFC-6 "Client identity"). */
export const isSameHostOrWww = (host: string, clientHost: string) =>
  host == clientHost || host == `www.${clientHost}` || `www.${host}` == clientHost

/** The loopback hosts RFC-6 accepts in redirect URIs. `localhost` is deliberately not one of them. */
export const isLoopbackHost = (hostname: string) => hostname == '127.0.0.1' || hostname == '[::1]'

/** Control characters: C0, DEL and C1. */
export const controlChars = /[\u0000-\u001f\u007f-\u009f]/

/** RFC-1's `_source.inReplyTo` in the object form, as the source namespace's `<source:inReplyTo feedUrl feedTitle>`. */
export interface InReplyTo {
  /** What the item answers: a permalink, or a feed URL plus `#<id>`. */
  value: string
  isPermaLink?: boolean
  /** The feed that contains the answered item. */
  feedUrl?: string
  /** That feed's title, which readers show as "In reply to …". */
  feedTitle?: string
}

/** What an item answers: its `_source.inReplyTo` (RFC-1), the string or the `value` of the object form. */
export function replyTarget(item: unknown): string | undefined {
  const v = isObject(item) && isObject(item._source) ? item._source.inReplyTo : undefined
  const value = isObject(v) ? v.value : v
  return typeof value == 'string' ? value : undefined
}

/** The class of the fallback HTML of `inReplyTo` (RFC-1 "Fallback HTML"): RFC-8's `without-extension-<name>` for `source-inreplyto`. */
export const INREPLYTO_FALLBACK_CLASS = 'without-extension-source-inreplyto'

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => HTML_ESCAPES[c]!)
const isHttpUrl = (value: unknown): value is string => ['https:', 'http:'].includes(parseUrl(value)?.protocol ?? '')

/**
 * The fallback HTML of a reply (RFC-1 "Fallback HTML", RFC-8): `<p class="without-extension-source-inreplyto">In reply
 * to <a href="…">…</a></p>`, for readers that don't know `inReplyTo`. `inReplyTo` is the item's `_source.inReplyTo`,
 * as string or object. The link goes to `href`, if given (a web page of the answered post, e.g. its `url`), else to
 * the value; its text is `feedTitle`, or the URL. For an id (`isPermaLink: false`, or a value that is no http(s) URL),
 * the line names `feedTitle` without a link.
 * @returns undefined if the item answers nothing, or an id without `feedTitle`.
 */
export function inReplyToFallback(inReplyTo: unknown, href?: string): string | undefined {
  const value = isObject(inReplyTo) ? inReplyTo.value : inReplyTo
  if (typeof value != 'string' || !value) return
  const title = isObject(inReplyTo) && typeof inReplyTo.feedTitle == 'string' && inReplyTo.feedTitle.trim() ? inReplyTo.feedTitle : undefined
  const link = isObject(inReplyTo) && inReplyTo.isPermaLink === false ? undefined : isHttpUrl(href) ? href : isHttpUrl(value) ? value : undefined
  const p = (html: string) => `<p class="${INREPLYTO_FALLBACK_CLASS}">In reply to ${html}</p>`
  if (link) return p(`<a href="${escapeHtml(link)}">${escapeHtml(title ?? link)}</a>`)
  return title && p(escapeHtml(title))
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
/** Start tags that end an open `p` (HTML "optional tags"). */
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'div', 'dl', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul'])
/** End tags that end an open `p` inside them: those of its possible ancestors. */
const ENDS_P = new Set([...CLOSES_P, 'body', 'dd', 'dt', 'html', 'li', 'td', 'th', 'tr'])
const TAG_RE = /<!--[\s\S]*?(?:-->|$)|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g
const ATTRIBUTE_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

/** The value of the attribute `name` in the attributes of a start tag, without decoding entities. */
function attribute(attributes: string, name: string): string | undefined {
  for (const [, key, ...values] of attributes.matchAll(ATTRIBUTE_RE))
    if (key!.toLowerCase() == name) return values.find(v => v !== undefined) ?? ''
  return
}

/** Whether the attributes of a start tag have `className` among the tokens of their `class` (exact, case-sensitive). */
const hasClass = (attributes: string, className: string) =>
  !!attribute(attributes, 'class')?.split(/[ \t\n\f\r]+/).includes(className)

/** Where the elements with the class `className` are in `html`: their start and end, each with its content. */
function elementRanges(html: string, className: string): [number, number][] {
  const ranges: [number, number][] = []
  if (!html.includes(className)) return ranges
  const re = new RegExp(TAG_RE.source, 'g')
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const [token, rawTag, attributes = ''] = m
    if (!rawTag || token[1] == '/' || !hasClass(attributes, className)) continue
    const tag = rawTag.toLowerCase()
    let end = re.lastIndex
    if (!VOID_ELEMENTS.has(tag)) {
      // Up to the matching end tag; a `p` also ends where a block starts or an ancestor ends. Without an end, up to
      // the end.
      end = html.length
      let depth = 1
      for (let n = re.exec(html); n; n = re.exec(html)) {
        const inner = n[1]?.toLowerCase()
        if (!inner) continue
        const closing = n[0][1] == '/'
        if (tag == 'p' && (closing ? inner != 'p' && ENDS_P.has(inner) : CLOSES_P.has(inner))) {
          end = n.index
          break
        }
        if (inner != tag) continue
        depth += closing ? -1 : 1
        if (!depth) {
          end = re.lastIndex
          break
        }
      }
    }
    ranges.push([m.index, end])
    re.lastIndex = end
    if (end == html.length) break
  }
  return ranges
}

/**
 * Removes the fallback HTML of an extension (RFC-8): every element with the class `without-extension-<extension>`,
 * with its content. A small tokenizer, so that it works without a DOM.
 */
export function stripFallbackHtml(html: string, extension: string): string {
  let out = ''
  let pos = 0
  for (const [start, end] of elementRanges(html, `without-extension-${extension}`)) {
    out += html.slice(pos, start)
    pos = end
  }
  return out + html.slice(pos)
}

/** Removes the `inReplyTo` fallback (`without-extension-source-inreplyto` elements) from HTML. */
export const stripInReplyToFallback = (html: string) => stripFallbackHtml(html, 'source-inreplyto')

/**
 * The HTML of a reply with exactly one fresh `inReplyTo` fallback at its start (see `inReplyToFallback()`), and
 * without one if `inReplyTo` is undefined: removes any existing fallback first, so that it can be applied again
 * after every edit, and replaces fallbacks that others wrote.
 */
export function withInReplyToFallback(html: string, inReplyTo: unknown, href?: string): string {
  const body = stripInReplyToFallback(html)
  const fallback = inReplyToFallback(inReplyTo, href)
  return fallback ? fallback + body.trimStart() : body
}

/** The link of the first `inReplyTo` fallback in `html`, e.g. to keep it when the body is written again; undefined if none. */
export function inReplyToFallbackHref(html: unknown): string | undefined {
  const range = typeof html == 'string' ? elementRanges(html, INREPLYTO_FALLBACK_CLASS)[0] : undefined
  if (!range) return
  const fallback = (html as string).slice(...range)
  for (const [token, rawTag, attributes = ''] of fallback.matchAll(new RegExp(TAG_RE.source, 'g'))) {
    if (rawTag?.toLowerCase() != 'a' || token[1] == '/') continue
    const href = attribute(attributes, 'href')
    const value = href && decodeEntities(href.trim())
    return isHttpUrl(value) ? value : undefined
  }
  return
}

const decodeEntities = (text: string) => text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name: string) => {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' }
  if (name[0] != '#') return named[name.toLowerCase()] ?? entity
  const code = name[1] == 'x' || name[1] == 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
})
