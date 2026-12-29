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

/** Whether `host` is `clientHost`, optionally with or without a leading `www.` (PUPS "Client identity"). */
export const isSameHostOrWww = (host: string, clientHost: string) =>
  host == clientHost || host == `www.${clientHost}` || `www.${host}` == clientHost

/** The loopback hosts PUPS accepts in redirect URIs. `localhost` is deliberately not one of them. */
export const isLoopbackHost = (hostname: string) => hostname == '127.0.0.1' || hostname == '[::1]'

/** Control characters: C0, DEL and C1. */
export const controlChars = /[\u0000-\u001f\u007f-\u009f]/

/** JSON Feed Source's `_source.inReplyTo` in the object form, as the source namespace's `<source:inReplyTo feedUrl feedTitle>`. */
export interface InReplyTo {
  /** What the item answers: a permalink, or a feed URL plus `#<id>`. */
  value: string
  isPermaLink?: boolean
  /** The feed that contains the answered item. */
  feedUrl?: string
  /** That feed's title, which readers show as "In reply to …". */
  feedTitle?: string
}

/** What an item answers: its `_source.inReplyTo` (JSON Feed Source), the string or the `value` of the object form. */
export function replyTarget(item: unknown): string | undefined {
  const v = isObject(item) && isObject(item._source) ? item._source.inReplyTo : undefined
  const value = isObject(v) ? v.value : v
  return typeof value == 'string' ? value : undefined
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }
/** Escapes text for HTML content and quoted attribute values. */
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => HTML_ESCAPES[c]!)
/** Whether `value` is an absolute http(s) URL. */
export const isHttpUrl = (value: unknown): value is string => ['https:', 'http:'].includes(parseUrl(value)?.protocol ?? '')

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

/** `html` without the elements that have the class `className`, and their content. Without a DOM. */
export function withoutElements(html: string, className: string): string {
  let out = ''
  let pos = 0
  for (const [start, end] of elementRanges(html, className)) {
    out += html.slice(pos, start)
    pos = end
  }
  return out + html.slice(pos)
}
