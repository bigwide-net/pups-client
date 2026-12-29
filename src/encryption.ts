import { base64url, isObject, parseUrl } from './util.js'

/** The content encryption algorithm of Encrypted Submissions, by its JWE name. */
export const SUBMISSION_ENCRYPTION = 'A256GCM'

/** The length of an encrypted feed says little about the comment: it is padded with spaces to a multiple of this. */
const PADDING = 2048

/** A JWE in the flattened JSON serialization (RFC 7516), as Encrypted Submissions publishes a comment. */
export interface EncryptedFeed {
  protected: string
  iv: string
  ciphertext: string
  tag: string
}

/** Whether a feed's `_submissions` (Feed Submissions) say that its receiver decrypts submissions (Encrypted Submissions). The key needs HTTPS. */
export const takesEncrypted = (submissions: Record<string, unknown> | undefined): boolean =>
  parseUrl(submissions?.url)?.protocol == 'https:' && Array.isArray(submissions!.encryption) && submissions!.encryption.includes(SUBMISSION_ENCRYPTION)

export const isEncryptedFeed = (doc: unknown): doc is EncryptedFeed =>
  isObject(doc) && typeof doc.protected == 'string' && typeof doc.ciphertext == 'string' && !('version' in doc)

/**
 * Encrypts an author feed (Encrypted Submissions) with a new key: AES-256-GCM, as a JWE with `alg: dir`. Returns the
 * document to publish, and the key for the webmention's `source_key`. Never use or store the key again.
 */
export async function encryptFeed(feed: object): Promise<{ encrypted: EncryptedFeed; key: string }> {
  const text = new TextEncoder().encode(JSON.stringify(feed))
  const plain = new Uint8Array(Math.ceil(text.length / PADDING) * PADDING).fill(0x20)
  plain.set(text)
  const rawKey = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: 'dir', enc: SUBMISSION_ENCRYPTION, cty: 'application/feed+json' })))
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt'])
  // WebCrypto appends the tag to the ciphertext.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(header), tagLength: 128 }, key, plain))
  return {
    encrypted: { protected: header, iv: base64url(iv), ciphertext: base64url(sealed.subarray(0, -16)), tag: base64url(sealed.subarray(-16)) },
    key: base64url(rawKey),
  }
}
