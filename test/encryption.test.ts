import { createDecipheriv } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { PupsClient } from '../src/client.js'
import { encryptFeed, isEncryptedFeed, takesEncrypted, type EncryptedFeed } from '../src/encryption.js'
import { isPupsError } from '../src/errors.js'
import { Mentions } from '../src/mentions.js'
import { MemoryTokenStore } from '../src/store/memory-store.js'
import { createMockServer } from './mock-server.js'

const origin = 'https://tim.example.com'
const site = 'https://alice.example.org'
const family = `${site}/feed/family.json`
const endpoint = `${site}/pups/comments`
const clients: PupsClient[] = []
afterEach(() => {
  for (const client of clients.splice(0)) client.close()
})

/** Decrypts with Node's crypto, not with the WebCrypto that encrypted it. */
function decrypt(jwe: EncryptedFeed, key: string): string {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), Buffer.from(jwe.iv, 'base64url'), { authTagLength: 16 })
  decipher.setAAD(Buffer.from(jwe.protected, 'ascii')).setAuthTag(Buffer.from(jwe.tag, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(jwe.ciphertext, 'base64url')), decipher.final()]).toString()
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const feed = (extra: object) => ({ version: 'https://jsonfeed.org/version/1.1', title: 'Family', items: [{ id: 'p-1', content_text: 'Hi' }], ...extra })
const submissions = (extra: object = {}) => ({ _submissions: { url: endpoint, republish: 'full', encryption: ['A256GCM'], ...extra } })
const restricted = { _access: { level: 'restricted' } }

/**
 * A session, and a site with the feed `family`. It records the webmentions, with the author feed as the site can
 * read it at that moment. `needsToken`: the feed answers 401 without an identity token.
 */
async function connect(familyFeed: object, options: { needsToken?: boolean; files?: Record<string, object> } = {}) {
  const mock = createMockServer({ maxUploadBytes: 10_000 })
  const received: { params: Record<string, string>; redirect: string; body?: any; text?: string }[] = []
  let answer = () => json({ status: 'waiting', guid: 'g' }, 201)
  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = request.url.replace(/#.*/, '')
    if (url.startsWith(origin)) return mock.fetch(input, init)
    if (url == endpoint) {
      const params = Object.fromEntries(new URLSearchParams(await request.text()))
      const file = await mock.fetch(params.source!.split('#')[0]!)
      const body = file.ok ? await file.json() : undefined
      received.push({ params, redirect: request.redirect, body, ...params.source_key ? { text: decrypt(body, params.source_key) } : {} })
      return answer()
    }
    if (options.needsToken && !request.headers.has('Authorization')) return json({}, 401)
    const file = { [family]: familyFeed, ...options.files }[url]
    return file ? json(file) : json({}, 404)
  }
  const client = new PupsClient({ clientId: 'https://app.example/oauth/client.json', redirectUri: 'https://app.example/callback', store: new MemoryTokenStore(), fetch: fetchFn })
  clients.push(client)
  const pending = await client.createAuthorization('tim.example.com', { scopes: ['identify', 'appdata', 'identity-tokens'] })
  const { session } = await client.completeAuthorization(mock.authorize(pending.url), pending)
  const paths = () => [...mock.state.files.keys()].filter(p => p.startsWith('/appdata/'))
  const read = (path: string) => JSON.parse(new TextDecoder().decode(mock.state.files.get(path)!.body))
  return { mock, session: session!, received, paths, read, answerWith: (f: () => Response) => { answer = f } }
}

const target = `${family}#p-1`
const secret = 'The surprise party is on Friday'
const isUnsupported = (e: unknown) => isPupsError(e, 'unsupported')

describe('encryptFeed', () => {
  it('writes a JWE with exactly the members and the header of Encrypted Submissions, padded, with a new key and iv each time', async () => {
    const doc = { version: 'https://jsonfeed.org/version/1.1', items: [{ id: '1', content_text: '👍' }] }
    const [a, b] = [await encryptFeed(doc), await encryptFeed(doc)]
    expect(Object.keys(a.encrypted)).toEqual(['protected', 'iv', 'ciphertext', 'tag'])
    // The header of the RFC's test vector.
    expect(a.encrypted.protected).toBe('eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIiwiY3R5IjoiYXBwbGljYXRpb24vZmVlZCtqc29uIn0')
    expect(a.key).toMatch(/^[\w-]{43}$/)
    expect([a.key, a.encrypted.iv]).not.toEqual([b.key, b.encrypted.iv])
    expect(a.key).not.toBe(b.key)
    expect(a.encrypted.iv).not.toBe(b.encrypted.iv)
    const text = decrypt(a.encrypted, a.key)
    expect(JSON.parse(text)).toEqual(doc)
    expect(Buffer.byteLength(text)).toBe(2048)
    expect(isEncryptedFeed(a.encrypted)).toBe(true)
    expect(isEncryptedFeed(doc)).toBe(false)
  })

  it('pads to the next multiple of 2048 bytes, counted in UTF-8', async () => {
    const size = async (content_text: string) => {
      const { encrypted, key } = await encryptFeed({ content_text })
      return Buffer.byteLength(decrypt(encrypted, key))
    }
    const rest = 2048 - Buffer.byteLength('{"content_text":""}')
    expect([await size('a'.repeat(rest)), await size('a'.repeat(rest + 1)), await size('ü'.repeat(1100))]).toEqual([2048, 4096, 4096])
  })
})

describe('takesEncrypted', () => {
  it('needs a known algorithm in a list, and an https endpoint', () => {
    expect(takesEncrypted({ url: endpoint, encryption: ['X', 'A256GCM'] })).toBe(true)
    for (const s of [undefined, {}, { url: endpoint }, { url: endpoint, encryption: 'A256GCM' }, { url: endpoint, encryption: ['X'] },
      { url: endpoint.replace('https', 'http'), encryption: ['A256GCM'] }, { encryption: ['A256GCM'] }])
      expect(takesEncrypted(s)).toBe(false)
  })
})

describe('comments on a restricted feed', () => {
  it('are published encrypted, with the key in the webmention only, and a readable copy in the private folder', async () => {
    const { session, received, paths, read } = await connect(feed({ ...restricted, ...submissions() }))
    const result = await session.comments.post({ target, content_text: secret })
    expect(result.encrypted).toBe(true)
    expect(result.path).toMatch(/^\/appdata\/app\.example\/encrypted\/[\w-]{22}\.json$/)
    const copy = result.path.replace('/encrypted/', '/private/encrypted/')
    expect(paths().sort()).toEqual([result.path, copy].sort())
    expect(read(copy).items).toEqual([result.item])
    expect(received).toHaveLength(1)
    const [{ params, redirect, text, body }] = received as [typeof received[0]]
    expect(params).toEqual({ source: result.source, target, source_key: expect.stringMatching(/^[\w-]{43}$/) })
    expect(redirect).toBe('manual')
    expect(JSON.parse(text!)).toEqual(read(copy))
    expect(JSON.stringify(body)).not.toContain('surprise')
    expect(JSON.stringify([read(copy), result])).not.toContain(params.source_key)
    expect((await session.comments.get(result.source))).toMatchObject({ item: result.item, encrypted: true, path: result.path })
  })

  it('are edited and deleted at the same URL with new keys, also after the cleanup', async () => {
    const { session, received, paths } = await connect(feed({ ...restricted, ...submissions() }))
    const { source, path } = await session.comments.post({ target, content_text: secret })
    const copy = path.replace('/encrypted/', '/private/encrypted/')
    await session.comments.cleanUp(source)
    expect(paths()).toEqual([copy])
    await session.comments.cleanUp(source)
    const edited = await session.comments.edit(source, { content_text: 'Saturday' })
    expect(edited).toMatchObject({ source, encrypted: true })
    expect(JSON.parse(received[1]!.text!).items).toEqual([edited.item])
    await session.comments.delete(source)
    expect(JSON.parse(received[2]!.text!).items).toEqual([])
    expect(new Set(received.map(r => r.params.source_key)).size).toBe(3)
    expect(new Set(received.map(r => r.body.iv)).size).toBe(3)
    expect(new Set(received.map(r => r.params.source))).toEqual(new Set([source]))
    await session.comments.cleanUp(source)
    expect(paths()).toEqual([])
  })

  it('are refused before anything is written if the server has no encryption; after a confirmation, the address is random', async () => {
    for (const s of [submissions({ encryption: undefined }), submissions({ republish: 'summary' })]) {
      const { session, received, paths } = await connect(feed({ ...restricted, ...s }))
      expect(isUnsupported(await session.comments.post({ target, content_text: secret }).catch(e => e))).toBe(true)
      expect(isUnsupported(await session.comments.post({ target, content_text: secret }, { encrypt: true }).catch(e => e))).toBe(true)
      expect(isUnsupported(await session.comments.post({ target, content_text: secret }, { submit: false }).catch(e => e))).toBe(true)
      expect([paths(), received]).toEqual([[], []])
      const posted = await session.comments.post({ target, content_text: secret }, { encrypt: false })
      expect(posted.path).toMatch(/^\/appdata\/app\.example\/comments\/unlisted\/[\w-]{22}\.json$/)
      expect(posted.encrypted).toBeUndefined()
      expect(received[0]!.params).toEqual({ source: posted.source, target })
      await session.comments.edit(posted.source, { content_text: 'Changed' })
      expect(received[1]!.body.items[0].content_text).toBe('Changed')
    }
  })

  it('an encrypted comment is never sent in the clear when the server stops supporting encryption', async () => {
    const doc = feed({ ...restricted, ...submissions() }) as any
    const { session, received, read } = await connect(doc)
    const { source, path } = await session.comments.post({ target, content_text: secret })
    delete doc._submissions.encryption
    expect(isUnsupported(await session.comments.edit(source, { content_text: 'Saturday' }).catch(e => e))).toBe(true)
    expect(received).toHaveLength(1)
    expect(isEncryptedFeed(read(path))).toBe(true)
  })

  it('need the owner\'s identity if the feed answers 401', async () => {
    const { mock, session, received, paths } = await connect(feed({ ...restricted, ...submissions() }), { needsToken: true })
    const refused = await session.comments.post({ target, content_text: secret }).catch(e => e)
    expect(isPupsError(refused, 'insufficient_scope') && refused.status).toBe(401)
    expect([paths(), mock.state.identityTokens]).toEqual([[], []])
    const result = await session.comments.post({ target, content_text: secret }, { asOwner: true })
    expect(result.encrypted).toBe(true)
    expect(result.item._source).toMatchObject({ inReplyTo: { value: target, feedTitle: 'Family' } })
    await session.comments.edit(result.source, { content_text: 'Saturday' }, { asOwner: true })
    expect(received).toHaveLength(2)
    expect(mock.state.identityTokens.map(t => [t.aud, t.scope])).toEqual([[site, 'read']])
  })

  it('don\'t read a target the app knows, and use its endpoint', async () => {
    const { session, received } = await connect({}, { needsToken: true })
    const known = { submissions: { url: endpoint }, restricted: true, encryption: true }
    const input = { target, inReplyToTitle: null, content_text: secret }
    const { source } = await session.comments.post(input, { known, submit: false })
    expect(received).toEqual([])
    expect((await session.comments.submit(source, target, { known })).status).toBe('accepted')
    expect(received[0]!.params.source_key).toBeDefined()
    const plain = await session.comments.post(input, { known: { ...known, encryption: false }, encrypt: false })
    expect(plain.path).toContain('/unlisted/')
    expect(received[1]!.params).toEqual({ source: plain.source, target })
  })

  it('as replies to comments and to posts in archives, use the submissions of the feed file', async () => {
    const thread = `${site}/feed/family/comments/0.json`
    const deeper = `${site}/feed/family/comments/0/c1.json`
    const archive = `${site}/feed/family/feed.000000.json`
    const reply = (inReplyTo: string) => feed({ ...restricted, items: [{ id: 'c1', content_text: 'x', _source: { inReplyTo } }], _pups: { inReplyTo } })
    const { session, received } = await connect(feed({ ...restricted, ...submissions() }), { files: {
      [archive]: feed({ ...restricted, _archive: { updates_url: family } }), [thread]: reply(`${archive}#p-1`), [deeper]: reply(`${thread}#c1`) } })
    for (const url of [archive, thread, deeper])
      expect((await session.comments.post({ target: `${url}#c1`, content_text: secret })).encrypted).toBe(true)
    expect(received).toHaveLength(3)
  })
})

describe('comments on a public feed', () => {
  it('are encrypted by default only if they are delivered to the owner alone', async () => {
    for (const [republish, options, encrypted] of [['full', {}, undefined], ['no', {}, true], ['full', { encrypt: true }, true], ['no', { encrypt: false }, undefined]] as const) {
      const { session, received } = await connect(feed(submissions({ republish })))
      const result = await session.comments.post({ target, content_text: 'Hi' }, options)
      expect(result.encrypted).toBe(encrypted)
      expect('source_key' in received[0]!.params).toBe(!!encrypted)
      if (!encrypted) expect(result.path).toBe(await session.comments.pathFor(target, result.item.date_published!))
    }
  })

  it('without encryption are submitted as before, also with republish "no"', async () => {
    const { session, received } = await connect(feed(submissions({ republish: 'no', encryption: undefined })))
    expect((await session.comments.post({ target, content_text: 'Hi' })).encrypted).toBeUndefined()
    expect(received[0]!.params.source_key).toBeUndefined()
  })
})

describe('Mentions.submit with a key', () => {
  it('refuses http endpoints and feeds without encryption', async () => {
    const fetchFn: typeof fetch = async () => json(feed(submissions({ encryption: undefined })))
    const mentions = new Mentions({ fetch: fetchFn })
    const key = 'A'.repeat(43)
    expect(isUnsupported(await mentions.submit(`${origin}/x.json#1`, target, { sourceKey: key }).catch(e => e))).toBe(true)
    expect(isUnsupported(await mentions.submit(`${origin}/x.json#1`, target, { sourceKey: key, endpoint: 'http://alice.example.org/c' }).catch(e => e))).toBe(true)
  })

  it('never sends the key again without CORS, nor to where the endpoint redirects', async () => {
    const calls: Request[] = []
    let respond: () => Response = () => { throw new TypeError('Failed to fetch') }
    const mentions = new Mentions({ fetch: async (input, init) => {
      calls.push(new Request(input, init))
      return respond()
    } })
    const options = { sourceKey: 'A'.repeat(43), endpoint }
    expect((await mentions.submit(`${origin}/x.json#1`, target, options)).status).toBe('failed')
    expect(calls).toHaveLength(1)
    respond = () => new Response(null, { status: 307, headers: { Location: 'https://evil.example/' } })
    expect((await mentions.submit(`${origin}/x.json#1`, target, options)).status).not.toBe('accepted')
    expect(calls.map(c => [c.url, c.redirect])).toEqual([[endpoint, 'manual'], [endpoint, 'manual']])
  })
})
