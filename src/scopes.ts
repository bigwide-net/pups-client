import { PupsError } from './errors.js'
import type { PupsServer } from './discovery.js'
import { IDENTITY_SCOPE } from './identity.js'
import { isPrivate, scopeCovers } from './paths.js'

/**
 * A scope an app can request (PUPS "Scopes"):
 * - `'identify'`: sign-in only; the session can't write.
 * - `'appdata'`: shorthand for `write:/appdata/<client-host>/`, the app's own directory, including its private
 *   folder `private/`.
 * - `` `write:/${string}` ``: a well-known path declared by the server, or a file or directory inside a declared directory.
 *   In `/pups/private/`, it also allows reading.
 * - `` `read:/${string}` ``: reading a private path in `/pups/private/` that the server declares, without writing it.
 *   Public files need no read scope.
 * - `'identity-tokens'`: getting identity tokens, which prove to other servers that the owner acts through the app
 *   (Identity Tokens). Only if `server.identityTokens`; the owner confirms it separately (step-up).
 * - `'profile-links'`: replacing the web and profile links of the owner's profile, see `hostMeta.setProfileLinks()`. Only if
 *   `server.profileLinks`; the owner confirms it separately (step-up).
 */
export type Scope = 'identify' | 'appdata' | 'profile-links' | 'identity-tokens' | `write:/${string}` | `read:/${string}`

/** The scope of `hostMeta.setProfileLinks()` (PUPS "Profile links"). */
export const PROFILE_LINKS_SCOPE = 'profile-links'

/** The host of the `client_id`, which names the app's own directory. */
export const clientHostOf = (clientId: string) => new URL(clientId).hostname

/** The app's own directory, `/appdata/<client-host>/`. */
export const appDataPathOf = (clientId: string) => `/appdata/${clientHostOf(clientId)}/`

/** Expands `'appdata'` and removes duplicates. */
export function expandScopes(scopes: readonly Scope[], clientId: string): string[] {
  const expanded = scopes.map(s => s == 'appdata' ? `write:${appDataPathOf(clientId)}` : s)
  return [...new Set(expanded)]
}

const scopePathSyntax = /^\/(?:[A-Za-z0-9\-._~/]|%[0-9A-Fa-f]{2})*$/

/** The decoded path of a `<kind>:` scope, or undefined for other scopes and malformed ones. */
function scopePath(scope: string, kind: 'write' | 'read'): string | undefined {
  if (!scope.startsWith(`${kind}:`)) return
  const encoded = scope.slice(kind.length + 1)
  if (!scopePathSyntax.test(encoded)) return
  try {
    return decodeURIComponent(encoded)
  } catch {
    return
  }
}

/** The decoded path of a `write:` scope, or undefined for other scopes and malformed ones. */
export const writeScopePath = (scope: string) => scopePath(scope, 'write')

/** The decoded path of a `read:` scope, or undefined for other scopes and malformed ones. */
export const readScopePath = (scope: string) => scopePath(scope, 'read')

/** The decoded paths of all `write:` scopes in a granted scope list. */
export const writeScopePaths = (scopes: readonly string[]) =>
  scopes.map(writeScopePath).filter((p): p is string => p !== undefined)

/** The decoded paths of the scopes that allow reading private files: every `write:` and every `read:` scope. */
export const readScopePaths = (scopes: readonly string[]) =>
  [...writeScopePaths(scopes), ...scopes.map(readScopePath).filter((p): p is string => p !== undefined)]

/**
 * Checks requested scopes against the server before the redirect, so that problems surface immediately instead of
 * as an OAuth error after a round trip. Only two kinds of write scope exist: the app's own directory, and declared
 * well-known paths (or paths inside declared directories). Read scopes exist only for declared paths in
 * `/pups/private/`.
 * @throws {PupsError} `invalid_scope`
 */
export function validateScopes(scopes: readonly string[], server: PupsServer, clientId: string): void {
  if (!scopes.length) throw new PupsError('invalid_scope', 'Request at least one scope.')
  const appDataPath = appDataPathOf(clientId)
  for (const scope of scopes) {
    if (scope == 'identify') continue
    if (scope == IDENTITY_SCOPE) {
      if (server.identityTokens) continue
      throw new PupsError('invalid_scope', `"${scope}": ${new URL(server.domain).host} doesn't issue identity tokens (${IDENTITY_SCOPE} is missing from scopes_supported). Check server.identityTokens before asking (Identity Tokens).`)
    }
    if (scope == PROFILE_LINKS_SCOPE) {
      if (server.profileLinks) continue
      throw new PupsError('invalid_scope', `"${scope}": ${new URL(server.domain).host} doesn't let apps edit the profile's links (${PROFILE_LINKS_SCOPE} is missing from scopes_supported). Check server.profileLinks before asking (PUPS, Profile links).`)
    }
    const read = readScopePath(scope)
    if (read !== undefined && !read.startsWith('/pups/private/'))
      throw new PupsError('invalid_scope', `"${scope}": read scopes exist only for private paths in /pups/private/. Public files need no read scope, and an app's own private folder is covered by 'appdata' (PUPS, Scopes).`)
    const path = read ?? writeScopePath(scope)
    if (path === undefined)
      throw new PupsError('invalid_scope', `"${scope}" is not a PUPS scope. Use 'identify', 'appdata', 'profile-links', 'identity-tokens', 'write:/<path>' or 'read:/pups/private/<path>' (PUPS, Scopes).`)
    if (path == appDataPath && read === undefined) continue
    if (path.startsWith('/appdata/'))
      throw new PupsError('invalid_scope', `"${scope}": an app may only ask for its own directory, ${appDataPath}. Use the 'appdata' shorthand (PUPS, Scopes).`)
    const declared = server.wellKnownPaths.some(w => w.path == path || (w.path.endsWith('/') && path.startsWith(w.path)))
    if (!declared)
      throw new PupsError('invalid_scope', `"${scope}": ${path} is not a well-known path declared by ${new URL(server.domain).host}. Check server.wellKnownPaths before asking (PUPS, Well-known paths).`)
  }
}

/** Whether the granted scopes allow writing the absolute path `path`. */
export const scopesCoverPath = (scopes: readonly string[], path: string) =>
  writeScopePaths(scopes).some(scopePath => scopeCovers(scopePath, path))

/** Whether the granted scopes allow reading the absolute path `path`: always for public files, by scope for private ones. */
export const scopesAllowReading = (scopes: readonly string[], path: string) =>
  !isPrivate(path) || readScopePaths(scopes).some(scopePath => scopeCovers(scopePath, path))
