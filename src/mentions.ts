import { type SharedPost, sharedPostFromItem } from './cards.js'
import type { FeedItem } from './feed.js'
import { accountHost, asciiHost, itemHandles, type HandleSource } from './handles.js'
import { isPupsError, PupsError } from './errors.js'
import { takesEncrypted } from './encryption.js'
import { fetchWithTimeout, isObject, replyTarget, sleep } from './util.js'

/** The link relation of the mention endpoint in `host-meta.json` (Mentions "Discovery"). A placeholder in the Mentions RFC. */
export const MENTION_REL = 'https://bigwide.net/ns/mention'

/** The Mentions RFC: senders should notify at most this many accounts per post. */
const MAX_ACCOUNTS = 20
/** From a comment feed up to the feed file: the deepest reply, an archive, the feed file. */
const MAX_FEED_HOPS = 13
/** Feed Submissions "Archived items": servers follow at least 10 pages; so does the sender looking for an item. */
const MAX_PAGES = 10
const DAY_MS = 24 * 3600_000
const HOUR_MS = 3600_000
const MAX_FEED_BYTES = 2_000_000

export interface MentionsOptions {
  fetch?: typeof fetch
  /**
   * The waits before the retries of a webmention after a network error, a `5xx` or a `429` (Mentions "When").
   * A longer `Retry-After` is respected, up to 10 minutes. Default: 10 seconds, 1 minute, 5 minutes.
   */
  retryDelays?: number[]
  /**
   * The waits between the checks whether a new or changed post is visible at its public URL, before the mentions
   * are sent (Mentions "When"). Default: 1, 2, 4, 8 and 15 seconds, so about half a minute.
   */
  visibilityDelays?: number[]
  /** Timeout of each request, in milliseconds. Default 15 seconds. */
  timeoutMs?: number
  /** The publisher's identity, e.g. `https://tim.example.com/`: never notified. `session.mentions` sets it. */
  me?: string
}

/**
 * The result of sending a webmention:
 * - `accepted`: the endpoint answered `2xx`.
 * - `unknown`: sent, but the endpoint doesn't allow a browser to read its answer (no CORS headers).
 * - `rejected`: the endpoint answered `4xx` (other than `429`); not retried.
 * - `failed`: a network error, `5xx` or `429`, also after the retries.
 */
export type DeliveryStatus = 'accepted' | 'unknown' | 'rejected' | 'failed'

export interface Delivery {
  status: DeliveryStatus
  /** The HTTP status, if there was a readable answer. */
  httpStatus?: number
  /** The `message` of a JSON error body, or what went wrong. */
  message?: string
  /** The `error` of a JSON error body, e.g. a Feed Submissions failure code such as `comments-disabled`. */
  code?: string
  /** The `Location` header of the answer, e.g. a Feed Submissions status page. */
  location?: string
}

/** An account a post would notify, from `plan()`: e.g. to ask the author before anything is sent. */
export interface PlannedMention {
  /** The account, e.g. `@tim.example.com`. */
  account: string
  /** `reply` if the post answers an item of the account, `mention` if it names it. */
  kind: 'mention' | 'reply'
  /** The webmention's target: the domain's root URL, or the answered item. */
  target: string
  /**
   * The mention endpoint: for a reply, the answered item's feed's `_mentions.url`, if it declares one (Mentions "In the
   * feed"); otherwise set by `plan()` with `discover`, and on reports of accounts that have one.
   */
  endpoint?: string
}

/** One account notified by `notifyAll()` or `sendPlanned()`, or skipped because its domain doesn't accept mentions. */
export interface MentionReport extends PlannedMention {
  /** `no-endpoint` if the domain doesn't accept mentions (no link in `host-meta.json`, or it can't be read). */
  status: DeliveryStatus | 'no-endpoint'
  httpStatus?: number
  message?: string
}

/** The answer to a submission. */
export interface Submission extends Delivery {
  /** The endpoint from the target feed's `_submissions.url`. */
  endpoint: string
  /** The status page (Feed Submissions "Response and status"), from `Location`; poll it with `submissionStatus()`. */
  statusUrl?: string
  /** The guid the item will have when it is republished. */
  guid?: string
}

/** A Feed Submissions status page. */
export type SubmissionStatus =
  | { status: 'waiting' }
  /** Accepted, and waiting for the owner or a moderator. Stop polling. */
  | { status: 'pending' }
  | { status: 'success'; pubDate?: string; pubUrl?: string }
  | { status: 'deleted' }
  | { status: 'failure'; code?: string; text?: string }

/** An item found in a feed, with what decides about mentions and submissions. */
export interface FoundItem {
  /** The URL of the feed or archive that was fetched first. */
  feedUrl: string
  /** Its title. */
  feedTitle?: string
  /** That feed or archive, as JSON. */
  feed?: Record<string, unknown>
  /** The Feed Submissions `_submissions` that apply: the feed's, or for a PUPS Feeds archive, those of its feed file. */
  submissions?: Record<string, unknown>
  /**
   * The mention endpoint the feed declares for its items (Mentions "In the feed"): `_mentions.url` of the feed, or for
   * a JSON Feed archive of its feed file, if it is an https URL other than `_submissions.url`.
   */
  mentionEndpoint?: string
  /** The item, if it was found. */
  item?: FeedItem
  /**
   * The host of the item's author (Mentions "Replies"): its own socialspec account, else the feed's if the feed has no
   * `_submissions` or declares a `mentionEndpoint`.
   */
  author?: string
  /** False if the item's author declined reply mentions, with Feed Submissions `_commenting.notifyReplies: false` (Mentions "Opting out"). */
  notifyReplies?: boolean
}

/** Reads a feed instead of the anonymous `fetch`, e.g. `session.fetchFeedAsOwner` for a restricted feed. */
export type FeedFetch = (url: string, init: { headers?: HeadersInit; signal?: AbortSignal }) => Promise<Response>

/** How a feed takes submissions, from `submissionTarget()`. */
export interface SubmissionTarget {
  /** The feed's Feed Submissions `_submissions`; undefined if it takes none. */
  submissions?: Record<string, unknown>
  /** Whether only some can read the feed (Restricted Feeds `_access`, or it was read with `fetchFeed`). */
  restricted: boolean
  /** Whether the receiver decrypts submissions (Encrypted Submissions). */
  encryption: boolean
}

interface Feed {
  url: string
  doc: Record<string, unknown>
}

/** What decides about the mentions of a post: its title, content and `_source.inReplyTo`. A `FeedItem` or a `PostInput`. */
export type MentionSource = HandleSource & { _source?: unknown }

/** The input of `plan()`: a post to be added (`item`), changed (`item` and `previous`) or deleted (`previous`). */
export interface PostChange {
  /** The post as it will be published; undefined for a delete. */
  item?: MentionSource
  /** The post before an edit or delete. */
  previous?: MentionSource
  /** The publisher's identity; never notified. Default: the `me` of the options. */
  me?: string
}

/** The input of `notifyAll()`: a post that was added, changed or deleted, and its `source`. */
export interface PostMentions extends PostChange {
  /** The post's `source`: its feed or archive URL plus `#<id>`. */
  source: string
}

const protocolOf = (url: unknown) => {
  try {
    return typeof url == 'string' ? new URL(url).protocol : undefined
  } catch {
    return undefined
  }
}
const isHttps = (url: unknown): url is string => protocolOf(url) == 'https:'
const isHttpUrl = (url: unknown): url is string => isHttps(url) || protocolOf(url) == 'http:'

const notifyReplies = (item: FeedItem) => !(isObject(item._commenting) && item._commenting.notifyReplies === false)
const socialspec = (o: unknown) => isObject(o) && isObject(o._source) && isObject(o._source.accounts) ? o._source.accounts.socialspec : undefined
const retryable = (status: number) => status == 429 || status >= 500

/** Splits `https://x.example/feed.json#p-1` into the feed URL and the decoded id. */
function splitRef(ref: string): [string, string | undefined] {
  const at = ref.indexOf('#')
  if (at < 0) return [ref, undefined]
  let id = ref.slice(at + 1)
  try {
    id = decodeURIComponent(id)
  } catch { /* keep it as it is */ }
  return [ref.slice(0, at), id]
}

/**
 * The reply mention for the answered item `found` (Mentions "Replies"): to the feed's `mentionEndpoint` if it declares
 * one, else to the author's account. Undefined if there is no one to notify, the item says `notifyReplies: false`, it
 * is a submission (a feed with `_submissions` and no `_mentions`), or it would notify the publisher `own`.
 */
function replyMention(found: FoundItem | undefined, target: string, own?: string): PlannedMention | undefined {
  const endpoint = found?.mentionEndpoint
  if (!found?.item || !found.notifyReplies || found.submissions && !endpoint) return undefined
  const feedHost = asciiHost(new URL(found.feedUrl).hostname)
  const host = found.author ?? (endpoint && feedHost)
  if (!host || own && (host == own || endpoint && feedHost == own)) return undefined
  return { account: `@${host}`, kind: 'reply', target, ...endpoint ? { endpoint } : {} }
}

/** A field of a feed's JSON Feed Archives `_archive`. */
const archiveField = (doc: Record<string, unknown>, key: string): unknown => isObject(doc._archive) ? doc._archive[key] : undefined

/**
 * Sends webmentions: mentions to the domains a post names or answers, found through their `host-meta.json`
 * (replies go to the endpoint the answered item's feed declares in `_mentions`, if it does), and submissions to the
 * endpoint a target feed names in `_submissions`. Plain Webmention, form-encoded.
 *
 * Use `session.mentions`, which shares the discovery cache of the session, or create one for use without a session.
 * In a browser, it can only read feeds and `host-meta.json` files that allow CORS, as Feed Submissions and PUPS
 * require; domains whose `host-meta.json` doesn't count as having no endpoint (Mentions "CORS").
 */
export class Mentions {
  readonly #fetch: typeof fetch
  readonly #retryDelays: number[]
  readonly #visibilityDelays: number[]
  readonly #timeoutMs: number
  readonly #endpoints = new Map<string, { endpoint?: string; until: number }>()
  readonly #me?: string

  constructor(options: MentionsOptions = {}) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.#retryDelays = options.retryDelays ?? [10_000, 60_000, 300_000]
    this.#visibilityDelays = options.visibilityDelays ?? [1000, 2000, 4000, 8000, 15_000]
    this.#timeoutMs = options.timeoutMs ?? 15_000
    this.#me = options.me
  }

  /**
   * The mention endpoint of a domain (Mentions "Discovery"): the first link with the relation `MENTION_REL` in its
   * `host-meta.json`, if it is an https URL. Undefined if the domain has none, or its `host-meta.json` can't be
   * read. Cached for 24 hours (less if the file's `max-age` says so), failures for an hour.
   * @param domain `tim.example.com`, `@tim.example.com` or `https://tim.example.com/`.
   */
  async discover(domain: string, options: { signal?: AbortSignal } = {}): Promise<string | undefined> {
    const host = asciiHost(domain.replace(/^@/, '').replace(/^https:\/\//i, '').replace(/\/$/, ''))
    if (!host) return undefined
    const cached = this.#endpoints.get(host)
    if (cached && cached.until > Date.now()) return cached.endpoint
    const url = `https://${host}/.well-known/host-meta.json`
    let endpoint: string | undefined
    let maxAge = DAY_MS
    try {
      const response = await fetchWithTimeout(this.#fetch, url, { credentials: 'omit', headers: { Accept: 'application/json' } }, this.#timeoutMs, options.signal)
      // Only host-meta.json on the domain itself counts (Mentions "Discovery").
      if (response.ok && (!response.url || new URL(response.url).host == host)) {
        const doc: unknown = await response.json()
        const link = isObject(doc) && Array.isArray(doc.links) ? doc.links.find(l => isObject(l) && l.rel == MENTION_REL) : undefined
        endpoint = isHttps(link?.href) ? link.href : undefined
        const age = /max-age=(\d+)/.exec(response.headers.get('Cache-Control') ?? '')
        if (age) maxAge = Math.min(maxAge, Number(age[1]) * 1000)
      }
    } catch (e) {
      if (isPupsError(e, 'aborted')) throw e
    }
    this.#endpoints.set(host, { endpoint, until: Date.now() + (endpoint ? maxAge : Math.max(maxAge, HOUR_MS)) })
    return endpoint
  }

  /**
   * Sends a webmention: a form-encoded `POST` with `source` and `target`. Retries after network errors, `5xx` and
   * `429` with the `retryDelays` (unless `retry` is false), never after other answers. Never throws, except
   * `aborted`.
   */
  async send(endpoint: string, source: string, target: string, options: { signal?: AbortSignal; retry?: boolean } = {}): Promise<Delivery> {
    return (await this.#sendWithBody(endpoint, source, target, options)).delivery
  }

  async #sendWithBody(endpoint: string, source: string, target: string, options: { signal?: AbortSignal; retry?: boolean; sourceKey?: string }) {
    const delays = options.retry === false ? [] : this.#retryDelays
    for (let attempt = 0; ; attempt++) {
      const answer = await this.#post(endpoint, source, target, options.signal, options.sourceKey)
      if (answer.delivery.status != 'failed' || attempt >= delays.length) return answer
      await sleep(Math.max(delays[attempt]!, Math.min(answer.retryAfterMs, 600_000)), options.signal)
    }
  }

  async #post(endpoint: string, source: string, target: string, signal?: AbortSignal, sourceKey?: string): Promise<{ delivery: Delivery; json?: unknown; retryAfterMs: number }> {
    const body = () => new URLSearchParams({ source, target, ...sourceKey ? { source_key: sourceKey } : {} })
    let response: Response
    try {
      response = await fetchWithTimeout(this.#fetch, endpoint, { method: 'POST', body: body(), credentials: 'omit',
        // The key is for this endpoint only (Encrypted Submissions).
        ...sourceKey ? { redirect: 'manual' } : {} }, this.#timeoutMs, signal)
    } catch (e) {
      if (isPupsError(e, 'aborted')) throw e
      if (sourceKey) return { delivery: { status: 'failed', message: e instanceof Error ? e.message : String(e) }, retryAfterMs: 0 }
      // A browser hides the answer of an endpoint without CORS headers, but a form-encoded POST is a simple request
      // and reaches it anyway: send it without reading the answer.
      try {
        await fetchWithTimeout(this.#fetch, endpoint, { method: 'POST', body: body(), credentials: 'omit', mode: 'no-cors' }, this.#timeoutMs, signal)
        return { delivery: { status: 'unknown', message: 'Sent, but the endpoint doesn\'t let a browser read its answer.' }, retryAfterMs: 0 }
      } catch (again) {
        if (isPupsError(again, 'aborted')) throw again
        return { delivery: { status: 'failed', message: e instanceof Error ? e.message : String(e) }, retryAfterMs: 0 }
      }
    }
    const location = response.headers.get('Location')
    const json: unknown = await response.json().catch(() => undefined)
    const delivery: Delivery = {
      status: response.ok ? 'accepted' : retryable(response.status) ? 'failed' : 'rejected',
      httpStatus: response.status,
      ...location ? { location: new URL(location, endpoint).href } : {},
      ...!response.ok && isObject(json) && typeof json.message == 'string' ? { message: json.message } : {},
      ...!response.ok && isObject(json) && typeof json.error == 'string' ? { code: json.error } : {},
    }
    return { delivery, json, retryAfterMs: (Number(response.headers.get('Retry-After')) || 0) * 1000 }
  }

  /**
   * Tells a domain that `source` names it (Mentions "Mentions by name"), or answers its item `target`. Discovers
   * the endpoint and sends the webmention.
   * @param account `@tim.example.com` (or the bare host).
   * @param target Default: the domain's root URL, `https://tim.example.com/`.
   */
  async notify(source: string, account: string, options: { target?: string; signal?: AbortSignal; retry?: boolean } = {}): Promise<MentionReport> {
    const host = asciiHost(account.replace(/^@/, '')) ?? account.replace(/^@/, '')
    const planned: PlannedMention = { account: `@${host}`, kind: options.target ? 'reply' : 'mention', target: options.target ?? `https://${host}/` }
    return (await this.sendPlanned(source, [planned], options))[0]!
  }

  /**
   * Tells the author of the item `target` (a feed URL plus `#<id>`) that `source` answers it (Mentions "Replies"), at
   * the endpoint its feed declares in `_mentions`, else at the author's account's.
   * @returns undefined if the item has no author to notify (or says `notifyReplies: false`), can't be read, or its feed
   *   takes submissions and declares no `_mentions`: then the answer is a submission, and the Feed Submissions server
   *   sends the mentions.
   */
  async reply(source: string, target: string, options: { signal?: AbortSignal; retry?: boolean } = {}): Promise<MentionReport | undefined> {
    const found = await this.findItem(target, options).catch(e => {
      if (isPupsError(e, 'aborted')) throw e
      return undefined
    })
    const planned = replyMention(found, target, this.#me ? asciiHost(new URL(this.#me).hostname) : undefined)
    return planned && (await this.sendPlanned(source, [planned], options))[0]
  }

  /**
   * Submits a comment or post to a Feed Submissions feed (Feed Submissions "Submitting"): `source` is the item in the
   * author feed, `target` the answered item (feed URL plus `#<id>`), or the group feed for a new post. The endpoint is
   * the target feed's `_submissions.url`, unless given. The app must have shown the target's terms of service and what
   * `republish` means before the first submission (Feed Submissions "Republishing"). `sourceKey` is the key of an
   * encrypted source (Encrypted Submissions), only for an https endpoint of a feed that announces `encryption`;
   * `session.comments` does all that.
   * @throws {PupsError} `unsupported` if the target feed takes no submissions, or no encrypted ones.
   */
  async submit(source: string, target: string, options: { endpoint?: string; sourceKey?: string; fetchFeed?: FeedFetch; signal?: AbortSignal } = {}): Promise<Submission> {
    let endpoint = options.endpoint
    if (!endpoint) {
      const { submissions, encryption } = await this.submissionTarget(target, options)
      if (!isHttpUrl(submissions?.url))
        throw new PupsError('unsupported', `${splitRef(target)[0]} takes no submissions: it has no _submissions with a url (Feed Submissions).`)
      if (options.sourceKey && !encryption) throw new PupsError('unsupported', `${splitRef(target)[0]} takes no encrypted submissions.`)
      endpoint = submissions!.url as string
    }
    if (options.sourceKey && !isHttps(endpoint)) throw new PupsError('unsupported', `A key is only sent to an https endpoint, not to ${endpoint} (Encrypted Submissions).`)
    const { delivery, json } = await this.#sendWithBody(endpoint, source, target, { signal: options.signal, retry: false, sourceKey: options.sourceKey })
    const statusUrl = delivery.location ?? (isObject(json) && typeof json.statusUrl == 'string' ? json.statusUrl : undefined)
    const guid = isObject(json) && typeof json.guid == 'string' ? json.guid : undefined
    return { ...delivery, endpoint, ...statusUrl ? { statusUrl } : {}, ...guid ? { guid } : {} }
  }

  /**
   * How the feed of `target` takes submissions. An archive and a PUPS Feeds comment feed carry no `_submissions`: those
   * of the feed file they belong to apply, found through `_archive.updates_url` and `_pups.inReplyTo` on the same host.
   * @throws {PupsError} those of `findItem()`, if the feed can't be read; with `status` 401 or 403 if it is restricted.
   */
  async submissionTarget(target: string, options: { fetchFeed?: FeedFetch; signal?: AbortSignal } = {}): Promise<SubmissionTarget> {
    let feed = await this.#readFeed(splitRef(target)[0], options.signal, options.fetchFeed)
    const { host } = new URL(feed.url)
    const seen = new Set<string>()
    let restricted = !!options.fetchFeed
    for (;;) {
      seen.add(feed.url)
      const { _access: access, _submissions: submissions, _pups: pups } = feed.doc
      restricted ||= access !== undefined && !(isObject(access) && access.level == 'public')
      const next = archiveField(feed.doc, 'updates_url') ?? (!isObject(submissions) && isObject(pups) ? pups.inReplyTo : undefined)
      if (typeof next != 'string')
        return { ...isObject(submissions) ? { submissions } : {}, restricted, encryption: takesEncrypted(isObject(submissions) ? submissions : undefined) }
      const url = splitRef(new URL(next, feed.url).href)[0]
      if (new URL(url).host != host || seen.has(url) || seen.size >= MAX_FEED_HOPS) return { restricted, encryption: false }
      feed = await this.#readFeed(url, options.signal, options.fetchFeed)
    }
  }

  /** Reads a Feed Submissions status page. */
  async submissionStatus(statusUrl: string, options: { signal?: AbortSignal } = {}): Promise<SubmissionStatus> {
    const response = await fetchWithTimeout(this.#fetch, statusUrl, { credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' } }, this.#timeoutMs, options.signal)
    const json: unknown = await response.json().catch(() => undefined)
    if (!isObject(json) || typeof json.status != 'string')
      throw new PupsError('invalid_request', `${statusUrl} is not a Feed Submissions status page (HTTP ${response.status}).`)
    return json as SubmissionStatus
  }

  /**
   * The accounts a post that is added, changed or deleted would notify (Mentions "Who is mentioned"), without sending
   * anything, e.g. to list them in a confirmation dialog before posting: every domain its title and text name
   * (Mentions "Handles"), and the author of the item it answers, with a reply, unless the item says `notifyReplies:
   * false` (Feed Submissions `_commenting`; mentions by name still go out). After an edit or delete, every account
   * the old or the new version mentions. Each account once, replies first, never `me`, at most 20.
   *
   * Empty if the post answers an item of a feed with Feed Submissions `_submissions` and no `_mentions`: such a post is
   * a submission, and the Feed Submissions server sends the mentions once it republishes it (Mentions "Who sends").
   *
   * Finding the author of an answered item reads its feed. A reply goes to the endpoint the feed declares in
   * `_mentions`, if it does (Mentions "In the feed"); the account is then the author's, else the feed's host. Mentions
   * by name always go to the endpoint in the domain's `host-meta.json`. With `discover`, it also looks up the
   * endpoints that aren't known yet, and leaves out the domains that don't accept mentions; that tells them that a post names them, before the post
   * is published (Mentions "Privacy considerations").
   */
  async plan(post: PostChange, options: { signal?: AbortSignal; discover?: boolean } = {}): Promise<PlannedMention[]> {
    const me = post.me ?? this.#me
    const own = me ? asciiHost(new URL(me).hostname) : undefined
    const replies = new Map<string, PlannedMention>()
    for (const target of new Set([replyTarget(post.item), replyTarget(post.previous)].filter((t): t is string => !!t?.includes('#')))) {
      const found = await this.findItem(target, options).catch(e => {
        if (isPupsError(e, 'aborted')) throw e
        return undefined
      })
      if (found?.submissions && !found.mentionEndpoint) return []
      const reply = replyMention(found, target, own)
      if (reply && !replies.has(reply.account)) replies.set(reply.account, reply)
    }
    const names = [...new Set([...post.item ? itemHandles(post.item) : [], ...post.previous ? itemHandles(post.previous) : []])]
      .filter(host => host != own && !replies.has(`@${host}`))
    const planned: PlannedMention[] = [
      ...replies.values(),
      ...names.map(host => ({ account: `@${host}`, kind: 'mention' as const, target: `https://${host}/` })),
    ].slice(0, MAX_ACCOUNTS)
    if (!options.discover) return planned
    const endpoints = await Promise.all(planned.map(p => p.endpoint ?? this.discover(p.account, options)))
    return planned.flatMap((p, i) => endpoints[i] ? [{ ...p, endpoint: endpoints[i] }] : [])
  }

  /**
   * Sends mentions as `plan()` returned them, e.g. those the author confirmed, with `source` as the post: the
   * post's feed or archive URL plus `#<id>`, once it is published.
   */
  sendPlanned(source: string, planned: PlannedMention[], options: { signal?: AbortSignal; retry?: boolean } = {}): Promise<MentionReport[]> {
    return Promise.all(planned.map(async p => {
      const endpoint = p.endpoint ?? await this.discover(p.account, options)
      if (!endpoint) return { ...p, status: 'no-endpoint' as const }
      const { status, httpStatus, message } = await this.send(endpoint, source, p.target, options)
      return { ...p, endpoint, status, ...httpStatus ? { httpStatus } : {}, ...message ? { message } : {} }
    }))
  }

  /** `plan()` and `sendPlanned()` in one: sends the mentions of a post that was added, changed or deleted. */
  async notifyAll(post: PostMentions, options: { signal?: AbortSignal } = {}): Promise<MentionReport[]> {
    return this.sendPlanned(post.source, await this.plan(post, options), options)
  }

  /**
   * Finds an item, given as feed URL plus `#<id>`, as Feed Submissions does: in the feed, then along `next_url` (or
   * JSON Feed Archives' `_archive.archive_url`) on the same host, at most 10 pages. JSON Feed only.
   * @throws {PupsError} `network`, `not_found` or `invalid_feed` if the first feed can't be read.
   */
  async findItem(ref: string, options: { signal?: AbortSignal; item?: boolean; fetchFeed?: FeedFetch } = {}): Promise<FoundItem> {
    const [url, id] = splitRef(ref)
    const first = await this.#readFeed(url, options.signal, options.fetchFeed)
    // A JSON Feed archive takes its _submissions and _mentions from its feed file (PUPS Feeds "Receiving comments",
    // Mentions "In the feed").
    let owner = first
    const updates = archiveField(first.doc, 'updates_url')
    if (typeof updates == 'string') {
      const feedUrl = new URL(updates, first.url)
      owner = feedUrl.host == new URL(first.url).host ? await this.#readFeed(feedUrl.href, options.signal, options.fetchFeed).catch(() => ({ url: feedUrl.href, doc: {} })) : { url: feedUrl.href, doc: {} }
    }
    const submissions = isObject(owner.doc._submissions) ? owner.doc._submissions : undefined
    const declared = isObject(owner.doc._mentions) ? owner.doc._mentions.url : undefined
    const mentionEndpoint = isHttps(declared) && declared != submissions?.url ? declared : undefined
    const title = typeof first.doc.title == 'string' && first.doc.title ? first.doc.title : undefined
    const result: FoundItem = { feedUrl: first.url, feed: first.doc, ...title ? { feedTitle: title } : {}, ...submissions ? { submissions } : {}, ...mentionEndpoint ? { mentionEndpoint } : {} }
    if (options.item === false || id === undefined) return result
    const seen = new Set<string>()
    let feed: Feed | undefined = first
    for (let page = 0; feed && page < MAX_PAGES; page++) {
      seen.add(feed.url)
      const items: unknown[] = Array.isArray(feed.doc.items) ? feed.doc.items : []
      const item = items.find((i): i is FeedItem => isObject(i) && i.id == id)
      if (item) {
        const author = accountHost(socialspec(item)) ?? (submissions && !mentionEndpoint ? undefined : accountHost(socialspec(owner.doc)))
        return { ...result, item, ...author ? { author } : {}, notifyReplies: notifyReplies(item) }
      }
      const next: unknown = feed.doc.next_url ?? archiveField(feed.doc, 'archive_url')
      if (typeof next != 'string') break
      const nextUrl: URL = new URL(next, feed.url)
      if (nextUrl.host != new URL(url).host || seen.has(nextUrl.href)) break
      feed = await this.#readFeed(nextUrl.href, options.signal, options.fetchFeed).catch(e => {
        if (isPupsError(e, 'aborted')) throw e
        return undefined
      })
    }
    return result
  }

  /**
   * The `SharedPost` of the item at `ref` (feed URL plus `#<id>`), for a sharing card (`cardHtml()`), e.g. of the
   * post the user replies to when the app has only its address: finds it with `findItem()` and maps it with
   * `sharedPostFromItem()`, with `ref` as its item address.
   * @throws {PupsError} `not_found` if the feed has no such item; the errors of `findItem()`.
   */
  async sharedPost(ref: string, options: { signal?: AbortSignal } = {}): Promise<SharedPost> {
    const found = await this.findItem(ref, options)
    if (!found.item) throw new PupsError('not_found', `There is no item ${ref} (Feed Submissions).`)
    const { _submissions: _own, ...doc } = found.feed ?? {}
    return sharedPostFromItem(found.item, { ...doc, ...found.submissions ? { _submissions: found.submissions } : {} }, { url: found.feedUrl, address: ref })
  }

  async #readFeed(url: string, signal?: AbortSignal, fetchFeed?: FeedFetch): Promise<Feed> {
    const headers = { Accept: 'application/feed+json, application/json' }
    const response = fetchFeed ? await fetchFeed(url, { headers, signal })
      : await fetchWithTimeout(this.#fetch, url, { credentials: 'omit', headers }, this.#timeoutMs, signal)
    if (!response.ok) throw new PupsError('not_found', `${url} answered HTTP ${response.status}.`, { status: response.status })
    const text = await response.text()
    if (text.length > MAX_FEED_BYTES) throw new PupsError('invalid_feed', `${url} is too large.`)
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      doc = undefined
    }
    if (!isObject(doc) || typeof doc.version != 'string' || !doc.version.startsWith('https://jsonfeed.org/version/'))
      throw new PupsError('invalid_feed', `${url} is not a JSON Feed.`)
    return { url, doc }
  }

  /**
   * Waits until the item `id` at the public URL `feedUrl` is in the state `ready` wants, e.g. present after a post,
   * so that a receiver that fetches it right away doesn't get an older copy from a cache (Mentions "When"). Gives up
   * after the `visibilityDelays`, or at once if the feed can't be read.
   */
  waitForItem(feedUrl: string, id: string, ready: (item: FeedItem | undefined) => boolean, options: { signal?: AbortSignal } = {}): Promise<boolean> {
    return this.waitForFile(feedUrl, doc => {
      const items: unknown[] = isObject(doc) && Array.isArray(doc.items) ? doc.items : []
      return ready(items.find((i): i is FeedItem => isObject(i) && i.id == id))
    }, options)
  }

  /** `waitForItem()` for any JSON file: waits until `ready` accepts the document at the public URL `url`. */
  async waitForFile(url: string, ready: (doc: unknown) => boolean, options: { signal?: AbortSignal } = {}): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      let doc: unknown
      try {
        const response = await fetchWithTimeout(this.#fetch, url, { credentials: 'omit', cache: 'no-store' }, this.#timeoutMs, options.signal)
        if (!response.ok) return false
        doc = await response.json()
      } catch (e) {
        if (isPupsError(e, 'aborted')) throw e
        return false
      }
      if (ready(doc)) return true
      if (attempt >= this.#visibilityDelays.length) return false
      await sleep(this.#visibilityDelays[attempt]!, options.signal)
    }
  }
}
