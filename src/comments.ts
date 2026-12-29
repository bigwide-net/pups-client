import { isPupsError, PupsError } from './errors.js'
import type { FeedAttachment, FeedAuthor, FeedDocument, FeedItem } from './feed.js'
import { encryptFeed, isEncryptedFeed } from './encryption.js'
import type { FeedFetch, Submission, SubmissionTarget } from './mentions.js'
import { pathFromPublicUrl } from './paths.js'
import type { PupsSession } from './session.js'
import { type InReplyTo, isObject, parseUrl, randomString, replyTarget } from './util.js'

const JSON_FEED_SOURCE_URL = 'https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md'
const JSON_FEED = 'https://jsonfeed.org/version/1.1'

type Signal = { signal?: AbortSignal }

/** A comment, or a post to a discussion group: what a submission publishes. */
export interface CommentInput {
  /** The answered item, as feed URL plus `#<id>`; for a new post in a group, the group feed's URL. */
  target: string
  /**
   * The title for `_source.inReplyTo.feedTitle` (JSON Feed Source), which readers show as "In reply to …": for a post,
   * the title of its feed; for a comment, the comment's title, or `null` if it has none, so that the reader names it.
   * Pass it if the app has the target; otherwise `post()` reads the target.
   */
  inReplyToTitle?: string | null
  title?: string
  content_html?: string
  content_text?: string
  /** The text as Markdown, stored in `_source.markdown` (JSON Feed Source), and as `content_text` if neither content is given. */
  markdown?: string
  url?: string
  authors?: FeedAuthor[]
  language?: string
  attachments?: FeedAttachment[]
  [extension: `_${string}`]: unknown
}

/** Changes to a comment: a value sets the field, `null` removes it, `undefined` leaves it unchanged. */
export type CommentChanges = { [K in Exclude<keyof CommentInput, 'target' | 'inReplyToTitle'>]?: CommentInput[K] | null }

export interface CommentResult {
  /** The comment's `source`: the public URL of its comment feed plus `#<id>`. It never changes. */
  source: string
  /** The comment feed, below `/appdata/<client-host>/comments/`, or `/appdata/<client-host>/encrypted/` for an encrypted comment. */
  path: string
  /** The comment is published encrypted (Encrypted Submissions); the readable copy is in the app's private folder. */
  encrypted?: true
  /** The item as stored; for a deleted comment, as it was. */
  item: FeedItem
  /** The submission; missing with `submit: false`. */
  submission?: Submission
}

type SubmitOption = Signal & {
  /** Submit to the target after writing (default `true`). Show the target's terms of service before the first one. */
  submit?: boolean
  /**
   * Read the target with the owner's identity (`session.fetchFeedAsOwner()`), as a restricted feed needs it.
   * Only for a feed the user subscribed to as themselves. Needs the scope `identity-tokens`.
   */
  asOwner?: boolean
  /**
   * How the target takes comments, if the app knows it, e.g. from the feed it shows: the target isn't read for it then,
   * which its server may not allow a browser. Needs `submissions.url`. For a feed only some can read, set `restricted`.
   */
  known?: SubmissionTarget
}

type PostOption = SubmitOption & {
  /**
   * Whether to publish the comment encrypted, so that only the target's server can read it (Encrypted Submissions). By
   * default, it is if the target supports it and is restricted, or only delivers comments to its owner (`republish:
   * "no"`). A restricted target without support is refused with `unsupported`, before anything is published. After the
   * user agreed that everybody who finds the address can read the comment, pass `false`: it then gets a file with a
   * random name.
   */
  encrypt?: boolean
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return [...digest].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The comment feed for a comment on `target` published at `date`, relative to the comments directory, in the layout
 * PUPS Feeds recommends ("Comment feeds"): `<hash3>/<hash>.json`, where `<hash>` is the first 16 hex characters of the
 * SHA-256 of `<target host> <yyyymmddhh>`, with the hour in UTC, and `<hash3>` its last three characters.
 * @throws {PupsError} `invalid_request` if `target` is not an http(s) URL or `date` is invalid.
 */
export async function commentFeedPath(target: string, date: Date | string): Promise<string> {
  let host: string
  try {
    const url = new URL(target)
    if (url.protocol != 'https:' && url.protocol != 'http:') throw new Error()
    host = url.hostname
  } catch {
    throw new PupsError('invalid_request', `"${target}" is not an http(s) URL, so it can't be the target of a comment (Feed Submissions).`)
  }
  const time = new Date(date)
  if (isNaN(+time)) throw new PupsError('invalid_request', `"${date}" is not a valid date.`)
  const hour = time.toISOString().slice(0, 13).replace(/[-T]/g, '')
  const hash = (await sha256Hex(`${host} ${hour}`)).slice(0, 16)
  return `${hash.slice(-3)}/${hash}.json`
}

const isFeed = (doc: unknown): doc is FeedDocument =>
  isObject(doc) && typeof doc.version == 'string' && doc.version.startsWith('https://jsonfeed.org/version/') && Array.isArray(doc.items)

/** Stores Markdown in `_source.markdown` (JSON Feed Source), with `content_text` as the fallback JSON Feed requires. */
function setMarkdown(item: FeedItem, markdown: string | null) {
  const { markdown: _old, ...source } = isObject(item._source) ? item._source : {}
  item._source = markdown === null ? source : { about: JSON_FEED_SOURCE_URL, ...source, markdown }
  if (markdown !== null && item.content_html === undefined) item.content_text = markdown
}

function checkContent(item: FeedItem) {
  if (item.content_html === undefined && item.content_text === undefined)
    throw new PupsError('invalid_request', 'A comment needs content_html, content_text or markdown (JSON Feed requires content).')
}

/**
 * The owner's submissions (comments, and posts to discussion groups), kept in comment feeds in the app's own
 * directory, never in the owner's main feed (PUPS Feeds "Comment feeds"): one file per target site and hour,
 * `/appdata/<client-host>/comments/<hash3>/<hash>.json`. Needs the `appdata` scope. Use `session.comments`.
 *
 * ```ts
 * const { source, submission } = await session.comments.post({ target: 'https://rm.example.org/groups/twowaves/posts.json#a8Kd03XpQz', markdown: 'Agreed!' })
 * const status = await session.mentions.submissionStatus(submission!.statusUrl!)
 * ```
 */
export class PupsComments {
  readonly #session: PupsSession

  constructor(session: PupsSession) {
    this.#session = session
  }

  /** The path of the comment feed for a comment on `target` published at `date`. */
  async pathFor(target: string, date: Date | string): Promise<string> {
    return `${this.#session.appDataPath}comments/${await commentFeedPath(target, date)}`
  }

  /**
   * Publishes a comment: adds it at the top of its comment feed, which is created if needed, and submits it to the
   * target, once it is visible at its public URL. Its `_source.inReplyTo` is JSON Feed Source's object form: the
   * target, its feed, and a title as `inReplyToTitle` describes, given or read from the target (left out if it can't be
   * read).
   * @throws {PupsError} `invalid_request` for a bad target or missing content; `invalid_feed` if the file holds
   *   something else; the errors of writing.
   */
  async post(input: CommentInput, options: PostOption = {}): Promise<CommentResult> {
    const { target, inReplyToTitle, markdown, ...fields } = input
    const publicPath = await this.pathFor(target, now())
    const item: FeedItem = { id: randomString(12), ...fields, date_published: now() }
    if (markdown !== undefined) setMarkdown(item, markdown)
    checkContent(item)
    const info = await this.#target(target, options)
    const encrypt = this.#encrypts(target, info, options.encrypt)
    item._source = { about: JSON_FEED_SOURCE_URL, ...isObject(item._source) ? item._source : {}, inReplyTo: await this.#inReplyTo(target, inReplyToTitle, options) }
    if (encrypt) {
      const path = `${this.#encryptedPath}${randomString(16)}.json`
      const feedUrl = this.#session.publicUrl(path)
      await this.#session.create(this.#copyOf(path), { ...this.#newFeed(feedUrl), items: [item] }, { contentType: 'application/feed+json', signal: options.signal })
      return this.#result(feedUrl, path, item, options, false, info)
    }
    // On a restricted feed without encryption, an address that nobody can guess is better than nothing (Encrypted
    // Submissions).
    const path = info?.restricted ? `${this.#session.appDataPath}comments/unlisted/${randomString(16)}.json` : publicPath
    const feedUrl = this.#session.publicUrl(path)
    await this.#session.update(path, async file => {
      const doc = file ? await this.#feed(file.json(), path) : this.#newFeed(feedUrl)
      return { ...doc, items: [item, ...doc.items] }
    }, { contentType: 'application/feed+json', signal: options.signal })
    return this.#result(feedUrl, path, item, options, false, info)
  }

  /** A comment, given by its `source`; undefined if its feed or the item doesn't exist. */
  async get(source: string, options: Signal = {}): Promise<CommentResult | undefined> {
    const { path, file: stored, id, encrypted } = this.#parse(source)
    const file = await this.#session.get(stored, options)
    const item = file ? (await this.#feed(file.json(), stored)).items.find(i => i.id == id) : undefined
    return item && { source, path, item, ...encrypted ? { encrypted } : {} }
  }

  /**
   * Changes a comment in its comment feed, keeping `id`, `date_published` and the target, sets `date_modified`, and
   * submits it again with the same `source`. Feed Submissions servers apply it only if the target allows edits.
   * @throws {PupsError} `not_found` if the comment doesn't exist.
   */
  async edit(source: string, changes: CommentChanges | ((item: FeedItem) => FeedItem), options: SubmitOption = {}): Promise<CommentResult> {
    const { path, file: stored, id } = this.#parse(source)
    let changed: FeedItem | undefined
    await this.#session.update(stored, async file => {
      const doc = file ? await this.#feed(file.json(), stored) : undefined
      const current = doc?.items.find(i => i.id == id)
      if (!doc || !current) throw new PupsError('not_found', `There is no comment ${source}.`)
      changed = this.#change(structuredClone(current), changes)
      return { ...doc, items: doc.items.map(i => i.id == id ? changed! : i) }
    }, { contentType: 'application/feed+json', signal: options.signal })
    return this.#result(source.slice(0, source.indexOf('#')), path, changed!, options)
  }

  /**
   * Removes a comment from its comment feed and submits again with the same `source`, so that the Feed Submissions
   * server deletes the republished comment if the target allows it. A file whose last comment is removed stays, with no
   * items: Feed Submissions servers delete only when the feed is readable and no longer has the comment, never on a
   * 404.
   * @throws {PupsError} `not_found` if the comment doesn't exist.
   */
  async delete(source: string, options: SubmitOption = {}): Promise<CommentResult> {
    const { path, file: stored, id } = this.#parse(source)
    for (let attempt = 1; ; attempt++) {
      const file = await this.#session.get(stored, options)
      const doc = file ? await this.#feed(file.json(), stored) : undefined
      const item = doc?.items.find(i => i.id == id)
      if (!file || !doc || !item) throw new PupsError('not_found', `There is no comment ${source}.`)
      const items = doc.items.filter(i => i.id != id)
      try {
        await this.#session.replace(stored, { ...doc, items }, file.etag, { contentType: 'application/feed+json', signal: options.signal })
      } catch (e) {
        if (isPupsError(e, 'precondition_failed') && attempt < 5) continue
        throw e
      }
      return this.#result(source.slice(0, source.indexOf('#')), path, item, options, true)
    }
  }

  /**
   * Submits a comment to its target (Feed Submissions "Submitting"), e.g. again after a failure. Waits until its feed
   * shows the comment as it is now, or no longer shows it after a delete, so that the server doesn't fetch an older
   * copy. An encrypted comment is encrypted and published again from the private copy, with a new key.
   * @throws {PupsError} `unsupported` if the target takes no submissions, or no encrypted ones and the comment is encrypted.
   */
  submit(source: string, target: string, options: Signal & { deleted?: boolean; asOwner?: boolean; known?: SubmissionTarget } = {}): Promise<Submission> {
    return this.#submit(source, target, options, options.known)
  }

  /**
   * Deletes the public file of an encrypted comment (Encrypted Submissions "Cleaning up"): once `submissionStatus()`
   * says `success` or `deleted`, never while it is `waiting` or `pending`. The private copy stays, for `edit()` and
   * `delete()`, unless the comment was deleted. Does nothing for other comments, whose servers may read them again.
   */
  async cleanUp(source: string, options: Signal = {}): Promise<void> {
    const { path, file: stored, encrypted } = this.#parse(source)
    if (!encrypted) return
    const copy = await this.#session.get(stored, options)
    const remove = (p: string) => this.#session.delete(p, options).catch(e => {
      if (!isPupsError(e, 'not_found')) throw e
    })
    await remove(path)
    if (copy && !(await this.#feed(copy.json(), stored)).items.length) await remove(stored)
  }

  async #submit(source: string, target: string, options: Signal & { deleted?: boolean; asOwner?: boolean }, info?: SubmissionTarget): Promise<Submission> {
    const mentions = this.#session.mentions
    const { id, path, file: stored, encrypted } = this.#parse(source)
    const fetchFeed = this.#fetchFeed(options)
    if (encrypted) {
      const { submissions, encryption } = info ?? await mentions.submissionTarget(target, { fetchFeed, signal: options.signal })
      if (!encryption) throw this.#unsupported(target)
      const copy = await this.#session.get(stored, options)
      if (!copy) throw new PupsError('not_found', `There is no comment ${source}.`)
      const { encrypted: body, key } = await encryptFeed(await this.#feed(copy.json(), stored))
      await this.#session.put(path, { ...body }, { contentType: 'application/json', signal: options.signal })
      await mentions.waitForFile(source.slice(0, source.indexOf('#')), doc => isEncryptedFeed(doc) && doc.iv == body.iv, options)
      return mentions.submit(source, target, { endpoint: submissions!.url as string, sourceKey: key, signal: options.signal })
    }
    await mentions.waitForItem(source.slice(0, source.indexOf('#')), id, item => options.deleted ? !item : !!item, options)
    const endpoint = info?.submissions?.url
    return mentions.submit(source, target, { fetchFeed, signal: options.signal, ...typeof endpoint == 'string' && parseUrl(endpoint) ? { endpoint } : {} })
  }

  get #encryptedPath() {
    return `${this.#session.appDataPath}encrypted/`
  }

  /** The readable copy of an encrypted comment feed, in the app's private folder (Encrypted Submissions "The URL"). */
  #copyOf(path: string) {
    return `${this.#session.privatePath}encrypted/${path.slice(this.#encryptedPath.length)}`
  }

  #fetchFeed(options: { asOwner?: boolean }): FeedFetch | undefined {
    return options.asOwner ? (url, init) => this.#session.fetchFeedAsOwner(url, init) : undefined
  }

  #unsupported(target: string) {
    return new PupsError('unsupported', `The server of ${target.split('#')[0]} doesn't take encrypted comments (Encrypted Submissions). Unencrypted, everybody who finds the comment's address can read it.`)
  }

  /**
   * How the target takes comments. Undefined if it can't be read and nothing is submitted; otherwise that is an error,
   * before anything is published.
   */
  async #target(target: string, options: SubmitOption): Promise<SubmissionTarget | undefined> {
    if (options.known) return options.known
    try {
      return await this.#session.mentions.submissionTarget(target, { fetchFeed: this.#fetchFeed(options), signal: options.signal })
    } catch (e) {
      if (isPupsError(e) && (e.status == 401 || e.status == 403))
        throw new PupsError('insufficient_scope', `${target.split('#')[0]} is restricted: ${options.asOwner ? 'the owner may not read it' : 'read it with asOwner'} (Restricted Feeds).`, { status: e.status, cause: e })
      if ((options.submit ?? true) || isPupsError(e, 'aborted')) throw e
      return undefined
    }
  }

  /** Whether to encrypt a comment (Encrypted Submissions "What clients do"). Throws `unsupported` if it should be, and can't. */
  #encrypts(target: string, info: SubmissionTarget | undefined, wanted: boolean | undefined): boolean {
    // An abstract links to the full text, which must then be public.
    const possible = !!info?.encryption && info.submissions!.republish != 'summary'
    if (wanted ? !possible : wanted === undefined && info?.restricted && !possible) throw this.#unsupported(target)
    return wanted ?? (possible && (info!.restricted || info!.submissions!.republish == 'no'))
  }

  async #result(feedUrl: string, path: string, item: FeedItem, options: SubmitOption, deleted = false, info?: SubmissionTarget): Promise<CommentResult> {
    const source = `${feedUrl}#${encodeURIComponent(item.id)}`
    const target = replyTarget(item)
    const submission = options.submit ?? true
      ? target && await this.#submit(source, target, { signal: options.signal, asOwner: options.asOwner, deleted }, info ?? options.known)
      : undefined
    return { source, path, item, ...path.startsWith(this.#encryptedPath) ? { encrypted: true as const } : {}, ...submission ? { submission } : {} }
  }

  /**
   * JSON Feed Source's `inReplyTo` for a comment on `target`: with the feed of the answered item, and a title. Unless
   * given, the title is read from the target: a comment's own title, if any (an item that answers something is a
   * comment), else the feed's.
   */
  async #inReplyTo(target: string, title: string | null | undefined, options: SubmitOption): Promise<InReplyTo> {
    if (title === undefined) {
      const found = await this.#session.mentions.findItem(target, { signal: options.signal, fetchFeed: this.#fetchFeed(options) }).catch(e => {
        if (isPupsError(e, 'aborted')) throw e
        return undefined
      })
      title = found?.item && replyTarget(found.item) ? found.item.title : found?.feedTitle
    }
    return { value: target, feedUrl: target.split('#')[0]!, ...typeof title == 'string' && title ? { feedTitle: title } : {} }
  }

  #newFeed(feedUrl: string): FeedDocument {
    const host = new URL(this.#session.me).hostname
    return {
      version: JSON_FEED,
      title: `Comments by ${host}`,
      home_page_url: `https://${host}/`,
      feed_url: feedUrl,
      _source: { about: JSON_FEED_SOURCE_URL, accounts: { socialspec: `@${host}` } },
      items: [],
    }
  }

  async #feed(json: Promise<unknown>, path: string): Promise<FeedDocument> {
    const doc = await json.catch(() => undefined)
    if (!isFeed(doc)) throw new PupsError('invalid_feed', `${path} is not a JSON Feed.`)
    return doc
  }

  #change(item: FeedItem, changes: CommentChanges | ((item: FeedItem) => FeedItem)): FeedItem {
    const { id, date_published } = item
    const target = isObject(item._source) ? item._source.inReplyTo : undefined
    if (typeof changes == 'function') item = changes(item)
    else for (const [key, value] of Object.entries(changes)) {
      if (key == 'markdown') value !== undefined && setMarkdown(item, value as string | null)
      else if (value === null) delete (item as Record<string, unknown>)[key]
      else if (value !== undefined) (item as Record<string, unknown>)[key] = value
    }
    checkContent(item)
    // The comment stays the same submission: same id, date, target and therefore file.
    const source = isObject(item._source) ? item._source : {}
    return { ...item, id, date_published, _source: { ...source, inReplyTo: target }, date_modified: now() }
  }

  /** The comment's feed, and `file`, where it can be read: for an encrypted one, the private copy. */
  #parse(source: string): { path: string; file: string; id: string; encrypted?: true } {
    const at = source.indexOf('#')
    const path = at > 0 ? pathFromPublicUrl(this.#session.server, source.slice(0, at)) : undefined
    const encrypted = !!path?.startsWith(this.#encryptedPath)
    if (!path || !encrypted && !path.startsWith(`${this.#session.appDataPath}comments/`))
      throw new PupsError('invalid_request', `${source} is not a comment in this app's comment feeds.`)
    return { path, file: encrypted ? this.#copyOf(path) : path, id: decodeURIComponent(source.slice(at + 1)), ...encrypted ? { encrypted } : {} }
  }
}
