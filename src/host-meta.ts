import { IDENTITY_KEYS_REL, PUPS_REL } from './discovery.js'
import { errorFromResponse, PupsError } from './errors.js'
import { pathFromPublicUrl, wellKnownEntryFor } from './paths.js'
import { PROFILE_LINKS_SCOPE, writeScopePaths } from './scopes.js'
import type { PupsSession } from './session.js'
import { controlChars, fetchWithTimeout, isSameHostOrWww, parseUrl } from './util.js'

/** A link in `host-meta.json` (RFC 6415, JSON form). */
export interface HostMetaLink {
  rel: string
  href?: string
  type?: string
  /** A language tag or `default` → a title (RFC 7033). */
  titles?: Record<string, string>
  properties?: Record<string, string | null>
  [field: string]: unknown
}

/** The link property that announces a feed's access level (Restricted Feeds "Announcing a feed"). */
export const ACCESS_PROPERTY = 'https://bigwide.net/ns/access'

/**
 * Who may read a feed (Restricted Feeds "Access levels"): `public` (everyone, no token), `restricted` (only domains on
 * the server's list), `personal` (every domain gets its own version, a token is required), `optional` (public, with a
 * personal version for subscribers who send a token).
 */
export type AccessLevel = 'public' | 'restricted' | 'personal' | 'optional'

/**
 * The access level a `host-meta.json` link announces in its property `https://bigwide.net/ns/access`: `public` without
 * it or with `public`, `restricted` for an unknown value. It only informs what a reader offers, e.g. *Subscribe as
 * @tim.example.com* and a lock for `restricted`; never fetch a feed with a token to find out whether the user has access.
 * Pages for visitors leave out `restricted` and `personal` feeds.
 */
export function accessLevel(link: Pick<HostMetaLink, 'properties'>): AccessLevel {
  const value = link.properties?.[ACCESS_PROPERTY]
  if (value == null || value == 'public') return 'public'
  return value == 'personal' || value == 'optional' ? value : 'restricted'
}

/** The relations of the profile's named links (Site Profiles "Links"): a web page, and the profile of another domain. */
export const WEB_LINK_REL = 'https://bigwide.net/ns/web-link'
export const PROFILE_LINK_REL = 'https://bigwide.net/ns/profile-link'

/** A named link of the profile. The `href` of a profile link is `https://<domain>/`. */
export interface NamedLink {
  rel: typeof WEB_LINK_REL | typeof PROFILE_LINK_REL
  href: string
  titles?: Record<string, string>
}

/** The web and profile links of a `host-meta.json`, in their order, as `setProfileLinks()` takes them. */
export const profileLinksOf = (document: HostMetaDocument): HostMetaLink[] =>
  (document.links ?? []).filter(l => l?.rel == WEB_LINK_REL || l?.rel == PROFILE_LINK_REL)

/** `host-meta.json` (RFC 6415, JSON form). */
export interface HostMetaDocument {
  subject?: string
  aliases?: string[]
  properties?: Record<string, string | null>
  links?: HostMetaLink[]
  [field: string]: unknown
}

/** Property URIs reserved for PUPS itself. */
const PUPS_PROPERTY_PREFIX = 'https://bigwide.net/ns/pups#'

/** The namespace of the properties apps may remove. */
const BIGWIDE_NS = 'https://bigwide.net/ns/'

/** Rels nobody may register through PUPS ("Links"). */
const reservedRels = new Set([PUPS_REL, IDENTITY_KEYS_REL, 'http://webfinger.net/rel/profile-page', 'me', 'authorization_endpoint', 'openid'])

const maxPropertyLength = 2048

/**
 * Edits `host-meta.json` through the server's `host_meta_endpoint` (PUPS "Editing host-meta.json").
 *
 * Apps may only add links to their own files, with the rels their scopes allow, and set the properties declared for
 * well-known paths they hold. Which rels are single-valued and which properties take URLs is known only to the
 * server, so those problems surface as `conflict`, `insufficient_scope` or `invalid_request` from the server.
 */
export class HostMetaEditor {
  readonly #session: PupsSession
  readonly #fetch: typeof fetch

  /** @internal */
  constructor(session: PupsSession, fetchFn: typeof fetch) {
    this.#session = session
    this.#fetch = fetchFn
  }

  /** Whether the server can edit `host-meta.json`. If not, the editing methods throw `unsupported`. */
  get available(): boolean {
    return !!this.#session.server.hostMetaEndpoint
  }

  /** Reads the public `/.well-known/host-meta.json` of the owner's domain, e.g. to show the current links. */
  async get(options: { signal?: AbortSignal } = {}): Promise<HostMetaDocument> {
    const url = `${this.#session.server.domain}.well-known/host-meta.json`
    const response = await fetchWithTimeout(this.#fetch, url, { credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' } }, 30_000, options.signal)
    if (response.status == 404) return { links: [] }
    if (!response.ok) throw await errorFromResponse(response, `GET ${url}`)
    return response.json()
  }

  /**
   * Whether the granted scopes allow a link with `rel` to the file `href` (a path or a public URL):
   * for a file under a well-known path, the `rels` declared for it; for a file in the app's own directory, URI rels
   * on the client host (with or without `www.`).
   */
  allowsRel(rel: string, href: string): boolean {
    let path: string
    try {
      path = this.#target(href).path
    } catch {
      return false
    }
    if (reservedRels.has(rel)) return false
    if (path.startsWith(this.#session.appDataPath)) {
      const url = parseUrl(rel)
      return !!url && (url.protocol == 'https:' || url.protocol == 'http:') && isSameHostOrWww(url.hostname, this.#session.clientHost)
    }
    return wellKnownEntryFor(path, this.#session.server.wellKnownPaths)?.rels.includes(rel) ?? false
  }

  /** The properties this session may set: those declared for the well-known paths whose scope was granted. */
  allowedProperties(): string[] {
    const granted = new Set(writeScopePaths(this.#session.scopes))
    const properties = this.#session.server.wellKnownPaths
      .filter(entry => granted.has(entry.path))
      .flatMap(entry => entry.properties)
      .filter(p => !p.startsWith(PUPS_PROPERTY_PREFIX))
    return [...new Set(properties)]
  }

  /** The link properties allowed for links to the file `href` (a path or a public URL): those declared for its well-known path. */
  allowedLinkProperties(href: string): string[] {
    try {
      return wellKnownEntryFor(this.#target(href).path, this.#session.server.wellKnownPaths)?.linkProperties ?? []
    } catch {
      return []
    }
  }

  /**
   * Adds a link to one of the app's files, or changes it if the app added it before: its `type`, `titles` and
   * `properties` are then replaced (omitted ones removed). `href` may be a path (relative paths are in the app's own
   * directory) or a public URL; it is sent as the public URL. `titles` maps language tags or `default` to titles;
   * `properties` may only hold the link properties declared for the file's well-known path.
   * @throws {PupsError} `insufficient_scope` if the file, rel or a property isn't allowed, `conflict` if a single-valued
   *   rel is taken or the link belongs to the owner or another app.
   */
  async addLink(link: { rel: string; href: string; type?: string; titles?: Record<string, string>; properties?: Record<string, string> },
    options: { signal?: AbortSignal } = {}): Promise<void> {
    const { url } = this.#target(link.href)
    if (!this.allowsRel(link.rel, link.href))
      throw new PupsError('insufficient_scope', `The granted scopes don't allow the rel "${link.rel}" for ${url} (PUPS, Links).`)
    const allowed = this.allowedLinkProperties(link.href)
    const bad = Object.keys(link.properties ?? {}).find(p => !allowed.includes(p))
    if (bad)
      throw new PupsError('insufficient_scope', `The link property "${bad}" isn't allowed for ${url}. Allowed: ${allowed.join(', ') || 'none'} (PUPS, Links).`)
    await this.#post({
      action: 'add', rel: link.rel, href: url, ...link.type ? { type: link.type } : {},
      ...link.titles ? { titles: link.titles } : {}, ...link.properties ? { properties: link.properties } : {},
    }, `Adding a ${link.rel} link`, options.signal)
  }

  /**
   * Puts the links of `rel` into the order of `hrefs` (public URLs, or paths of files in the scopes). It must list
   * every link of that rel in `host-meta.json` exactly once, the owner's and other apps' included; read them with
   * {@link get} first.
   * @throws {PupsError} `conflict` if `hrefs` doesn't match the current links, `insufficient_scope` if no granted
   *   scope allows the rel.
   */
  async orderLinks(rel: string, hrefs: string[], options: { signal?: AbortSignal } = {}): Promise<void> {
    const urls = hrefs.map(h => /^[a-z][a-z0-9+.-]*:/i.test(h) ? h : this.#target(h).url)
    await this.#post({ action: 'order', rel, hrefs: urls }, `Ordering the ${rel} links`, options.signal)
  }

  /**
   * Replaces the web and profile links of the owner's profile (PUPS "Profile links"), whoever added them: the only links
   * an app may point to other sites. All other links stay as they are. Needs the scope `profile-links`.
   * @param previous The links as read before ({@link profileLinksOf} of {@link get}): if they have changed since, the
   *   server refuses.
   * @throws {PupsError} `unsupported` if the server doesn't offer it (`server.profileLinks`), `insufficient_scope` without
   *   the scope, `conflict` if the links changed since `previous` was read.
   */
  async setProfileLinks(links: readonly NamedLink[], previous: readonly HostMetaLink[], options: { signal?: AbortSignal } = {}): Promise<void> {
    if (!this.#session.scopes.includes(PROFILE_LINKS_SCOPE)) {
      if (!this.#session.server.profileLinks)
        throw new PupsError('unsupported', `${new URL(this.#session.server.domain).host}'s server doesn't let apps edit the profile's links (PUPS, Profile links).`)
      throw new PupsError('insufficient_scope', `The session has no ${PROFILE_LINKS_SCOPE} scope. Log in again and ask for it.`)
    }
    const bad = links.find(l => l.rel != WEB_LINK_REL && l.rel != PROFILE_LINK_REL)
    if (bad) throw new PupsError('insufficient_scope', `"${bad.rel}" is no web or profile link: other links may only point to the app's own files (PUPS, Links).`)
    await this.#post({
      action: 'set-links', links: links.map(({ rel, href, titles }) => ({ rel, href, ...titles && { titles } })),
      previous: previous.map(l => l.href ?? null),
    }, "Changing the profile's links", options.signal)
  }

  /** Removes a link the app added. Links of the owner and of other apps are never touched by the server. */
  async removeLink(link: { rel: string; href: string }, options: { signal?: AbortSignal } = {}): Promise<void> {
    const { url } = this.#target(link.href)
    await this.#post({ action: 'remove', rel: link.rel, href: url }, `Removing a ${link.rel} link`, options.signal)
  }

  /**
   * Sets a shared top-level property. The last write wins. See {@link removeProperty} to remove one.
   * @throws {PupsError} `insufficient_scope` if the property isn't declared for a granted well-known path;
   *   `invalid_request` for an invalid value.
   */
  async setProperty(property: string, value: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    if (!this.allowedProperties().includes(property))
      throw new PupsError('insufficient_scope', `The granted scopes don't allow setting "${property}". Allowed: ${this.allowedProperties().join(', ') || 'none'} (PUPS, Properties).`)
    if (typeof value != 'string' || !value || value.length > maxPropertyLength || controlChars.test(value))
      throw new PupsError('invalid_request', `A property value must be a non-empty string of at most ${maxPropertyLength} characters without control characters (PUPS, Properties).`)
    await this.#post({ action: 'set-property', property, value }, `Setting ${property}`, options.signal)
  }

  /**
   * Removes a shared top-level property, whoever set it; one that isn't set is no error. Only properties this session may
   * also set ({@link allowedProperties}) and only those of `https://bigwide.net/ns/`. For a property with the URL of a
   * file (e.g. the banner), delete the file afterwards.
   * @throws {PupsError} `unsupported` if the server doesn't let apps remove properties (`server.propertyRemoval`);
   *   `insufficient_scope` for any other property.
   */
  async removeProperty(property: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    if (!this.allowedProperties().includes(property) || !property.startsWith(BIGWIDE_NS))
      throw new PupsError('insufficient_scope', `The granted scopes don't allow removing "${property}" (PUPS, Properties).`)
    if (!this.#session.server.propertyRemoval)
      throw new PupsError('unsupported', `${new URL(this.#session.server.domain).host}'s server doesn't let apps remove properties: its configuration has no "property_removal": true (PUPS, Properties).`)
    await this.#post({ action: 'remove-property', property }, `Removing ${property}`, options.signal)
  }

  /**
   * The path and public URL of a link target, which must be a public file inside the granted scopes.
   * @throws {PupsError} `insufficient_scope`
   */
  #target(href: string): { path: string; url: string } {
    const session = this.#session
    const path = /^[a-z][a-z0-9+.-]*:/i.test(href) ? pathFromPublicUrl(session.server, href) : session.resolve(href)
    if (!path || !session.canWrite(path))
      throw new PupsError('insufficient_scope', `"${href}" is not a file inside the scopes granted to this app. Links may only point to the app's own files (PUPS, Links).`)
    if (session.isPrivate(path))
      throw new PupsError('insufficient_scope', `"${href}" is private: it has no public URL and can't be linked (PUPS, Private areas).`)
    return { path, url: session.publicUrl(path) }
  }

  async #post(body: Record<string, unknown>, what: string, signal?: AbortSignal) {
    const endpoint = this.#session.server.hostMetaEndpoint
    if (!endpoint) throw new PupsError('unsupported', `${new URL(this.#session.server.domain).host}'s server can't edit host-meta.json.`)
    const response = await this.#session._authorized(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, signal)
    if (!response.ok) throw await errorFromResponse(response, what)
  }
}
