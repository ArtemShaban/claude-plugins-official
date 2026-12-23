/**
 * store-completeness U2 — a bot send whose outcome is unknown (HTTP 5xx, a network error, a timeout)
 * leaves ONE line in <chat>/YYYY-MM.unconfirmed.jsonl with its text; the error / response reaches the
 * caller unchanged. Spec: sam-data dev/analysis/2026-12-08-store-completeness-flap-architect.md §2, §3 AC 6, §5.
 * Owner (tg 39044): «надо хранить все входящие и исходящие!!!»; (tg 56945) «реально теряются … пофиксить».
 *
 * STATE ISOLATION: every test runs on a fresh mkdtemp HOME and a fake `prev`; no network, nothing under
 * the real ~/Workspace or ~/.claude is touched.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { GrammyError, HttpError } from 'grammy'
import { createOutStore, isUnknownOutcome, keptFilesDir, rememberPhotoSource, unconfirmedErrorClass, unconfirmedFilePath, unconfirmedPhotoName } from './chat-store'
import { archiveChatDir } from './tg-archive'
import { secretaryRoot } from './secretary'
import { samDataDir } from './voice-delivery'

const OWNER = '111111111'
const STRANGER = '333333333'
const CONN = 'conn-owner'
const START = new Date('2026-12-05T13:56:50.123Z')

let home: string
let archive: string
let business: string
let logs: string[]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'chat-store-unconf-test-'))
  mkdirSync(samDataDir(home), { recursive: true })
  archive = join(samDataDir(home), 'state', 'tg-archive')
  business = secretaryRoot(home)
  logs = []
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function unconfirmed(root: string, chat: string): any[] {
  const dir = archiveChatDir(root, chat)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(n => n.endsWith('.unconfirmed.jsonl'))
    .flatMap(n => readFileSync(join(dir, n), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)))
}

function store(opts: { allows?: (c: string) => boolean } = {}) {
  let t = START.getTime()
  return createOutStore({
    roots: { archive, business },
    log: l => logs.push(l),
    now: () => new Date(t++), // attempt start = the first now(); later calls are later
    ...(opts.allows ? { archiveAllows: opts.allows } : {}),
  })
}
const call = (s: ReturnType<typeof store>, prev: () => Promise<unknown>, method: string, payload: unknown) =>
  s.transformer(prev as any, method as any, payload as any, undefined as any) as Promise<any>

const httpError = (inner: unknown) => Object.assign(new Error("Network request for 'sendMessage' failed!"), { name: 'HttpError', error: inner })

describe('AC 6 — the transformer stores a send with an unknown outcome', () => {
  test('a thrown network error → one unconfirmed line, and the identical error is rethrown', async () => {
    const err = httpError(Object.assign(new TypeError('socket closed'), { code: 'ECONNRESET' }))
    const s = store()
    let caught: unknown
    try { await call(s, async () => { throw err }, 'sendMessage', { chat_id: OWNER, text: 'привет start=AbCdEfGhIjKlMnOpQrStUv' }) } catch (e) { caught = e }
    expect(caught).toBe(err)
    expect(unconfirmed(archive, OWNER)).toEqual([{
      ts: START.toISOString(), chat_id: OWNER, direction: 'out', via: 'bot', outcome: 'unknown',
      error_class: 'net_ECONNRESET', kind: 'text', text: 'привет start=<INVITE>',
    }])
    expect(logs).toEqual([])
  })

  test('ok:false 504 → one line (photo caption, kind photo, no file_id) and the same response object', async () => {
    const res = { ok: false, error_code: 504, description: 'Gateway Timeout' }
    const s = store()
    const got = await call(s, async () => res, 'sendPhoto', { chat_id: OWNER, photo: 'attach://x', caption: 'график' })
    expect(got).toBe(res)
    const l = unconfirmed(archive, OWNER)
    expect(l).toEqual([{
      ts: START.toISOString(), chat_id: OWNER, direction: 'out', via: 'bot', outcome: 'unknown',
      error_class: 'http_504', kind: 'photo', text: 'график',
    }])
    expect('msg_id' in l[0] || 'file_id' in l[0]).toBe(false)
  })

  test('a grammY timeout → error_class timeout', async () => {
    const err = httpError(new Error("Request to 'sendVoice' timed out after 500 seconds"))
    const s = store()
    await expect(call(s, async () => { throw err }, 'sendVoice', { chat_id: OWNER, voice: 'v' })).rejects.toBe(err)
    expect(unconfirmed(archive, OWNER).map(r => [r.error_class, r.kind, r.text])).toEqual([['timeout', 'voice', '(voice message)']])
  })

  for (const code of [400, 403, 429]) {
    test(`ok:false ${code} → no line`, async () => {
      const res = { ok: false, error_code: code, description: 'x' }
      expect(await call(store(), async () => res, 'sendMessage', { chat_id: OWNER, text: 'x' })).toBe(res)
      expect(unconfirmed(archive, OWNER)).toEqual([])
    })
  }

  test('could not connect (connection refused) → no line; the error is rethrown', async () => {
    const err = httpError(Object.assign(new TypeError('Unable to connect.'), { code: 'ConnectionRefused' }))
    await expect(call(store(), async () => { throw err }, 'sendMessage', { chat_id: OWNER, text: 'x' })).rejects.toBe(err)
    expect(unconfirmed(archive, OWNER)).toEqual([])
  })

  test('a non-member chat (D-520) → no line, no dir; a member chat → one line', async () => {
    const s = store({ allows: c => c === OWNER })
    const res = { ok: false, error_code: 502, description: 'Bad Gateway' }
    await call(s, async () => res, 'sendMessage', { chat_id: STRANGER, text: 'pairing code 123' })
    await call(s, async () => res, 'sendMessage', { chat_id: OWNER, text: 'x' })
    expect(existsSync(archiveChatDir(archive, STRANGER))).toBe(false)
    expect(unconfirmed(archive, OWNER).length).toBe(1)
  })

  test('a secretary send → the tg-business root, via secretary', async () => {
    await call(store(), async () => ({ ok: false, error_code: 500 }), 'sendMessage', { chat_id: STRANGER, text: 'ок', business_connection_id: CONN })
    expect(unconfirmed(business, STRANGER).map(r => [r.via, r.text])).toEqual([['secretary', 'ок']])
    expect(existsSync(archiveChatDir(archive, STRANGER))).toBe(false)
  })

  test('an edit or a non-out method → no line (an edit never creates a message id)', async () => {
    const res = { ok: false, error_code: 504 }
    await call(store(), async () => res, 'editMessageText', { chat_id: OWNER, message_id: 5, text: 'x' })
    await call(store(), async () => res, 'sendChatAction', { chat_id: OWNER, action: 'typing' })
    expect(unconfirmed(archive, OWNER)).toEqual([])
  })

  test('file: 0600 in a 0700 chat dir, named by the attempt month', async () => {
    await call(store(), async () => ({ ok: false, error_code: 504 }), 'sendMessage', { chat_id: OWNER, text: 'x' })
    const p = unconfirmedFilePath(archive, OWNER, START.toISOString())
    expect(p.endsWith('/2026-12.unconfirmed.jsonl')).toBe(true)
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(statSync(archiveChatDir(archive, OWNER)).mode & 0o777).toBe(0o700)
  })

  test('a write failure → the same error rethrown, one closed stderr line with no text', async () => {
    writeFileSync(join(samDataDir(home), 'state'), 'not a dir')
    const err = httpError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))
    await expect(call(store(), async () => { throw err }, 'sendMessage', { chat_id: OWNER, text: 'секретный текст' })).rejects.toBe(err)
    expect(logs.length).toBe(1)
    expect(Object.keys(JSON.parse(logs[0])).sort()).toEqual(['action_taken', 'component', 'error_class', 'ts'])
    expect(logs[0]).not.toContain('секретный')
  })

  test('error_class grammar is closed', () => {
    const re = /^(http_\d{3}|curl_\d+|net_[A-Za-z0-9_]{1,32}|timeout)$/
    const cases = [
      httpError(Object.assign(new Error('x'), { code: 'ECONNRESET' })),
      httpError(new SyntaxError('Unexpected token <')),
      httpError(new Error("Request to 'sendMessage' timed out after 500 seconds")),
      httpError(Object.assign(new Error('x'), { name: 'AbortError' })),
      new Error('bare'),
      'a string',
      null,
    ]
    for (const c of cases) expect(unconfirmedErrorClass(c)).toMatch(re)
    expect(unconfirmedErrorClass(httpError(new SyntaxError('x')))).toBe('net_SyntaxError')
    expect(unconfirmedErrorClass(httpError(Object.assign(new Error('x'), { name: 'TimeoutError' })))).toBe('timeout')
    expect(unconfirmedErrorClass(httpError(Object.assign(new Error('x'), { name: 'AbortError' })))).toBe('net_AbortError')
  })
})

// spec sam-data dev/analysis/2026-12-23-tg-504-resend-spec.md §3 criterion 2 (OB-01): one rule for the re-send and the line.
describe('isUnknownOutcome — the real grammY error shapes, and the transformer agrees', () => {
  const refused = (code: number) => ({ ok: false, error_code: code, description: 'x' })
  const net = (cause: unknown) => new HttpError("Network request for 'sendMessage' failed!", cause as Error)
  const coded = (code: string) => net(Object.assign(new TypeError('x'), { code }))
  // [name, what the API call ends with (a response or a thrown error), unknown?]
  const CASES: [string, unknown, boolean][] = [
    ['JSON 504', refused(504), true],
    ['non-JSON 502', net(new SyntaxError('Failed to parse JSON')), true],
    ['connection reset', coded('ECONNRESET'), true],
    ['grammY timeout', net(new Error("Request to 'sendMessage' timed out after 500 seconds")), true],
    ['400', refused(400), false],
    ['403', refused(403), false],
    ['429', refused(429), false],
    ['connection refused', coded('ConnectionRefused'), false],
    ['DNS failure', coded('ENOTFOUND'), false],
    ['a plain error of our own code', new TypeError('x is undefined'), false],
  ]
  for (const [name, end, unknown] of CASES) {
    test(`${name} → ${unknown ? 'unknown, one line' : 'not unknown, no line'}`, async () => {
      const thrown = end instanceof Error
      const err = thrown ? end : new GrammyError("Call to 'sendMessage' failed!", end as any, 'sendMessage', {})
      expect(isUnknownOutcome(err)).toBe(unknown)
      await call(store(), async () => { if (thrown) throw end; return end }, 'sendMessage', { chat_id: OWNER, text: 'x' }).catch(() => {})
      expect(unconfirmed(archive, OWNER).length).toBe(unknown ? 1 : 0)
    })
  }
  test('nothing thrown at all is not an unknown outcome', () => {
    for (const v of [undefined, null, 'x', {}]) expect(isUnknownOutcome(v)).toBe(false)
  })
})

describe('OB-04, OB-05: the photo of an unconfirmed send', () => {
  const gateway = { ok: false, error_code: 504, description: 'Gateway Timeout' }
  const send = (s: ReturnType<typeof store>, chat: string, extra: object = {}) => {
    const src = join(home, 'pic.jp-g')
    if (!existsSync(src)) writeFileSync(src, 'PHOTO')
    const photo = {}
    rememberPhotoSource(photo, src)
    return call(s, async () => gateway, 'sendPhoto', { chat_id: chat, photo, ...extra })
  }

  test('a chat outside the archive (D-520) → no line, no folder, no file; an allowed chat → both', async () => {
    const s = store({ allows: c => c === OWNER })
    expect(await send(s, STRANGER)).toBe(gateway)
    expect(existsSync(archiveChatDir(archive, STRANGER))).toBe(false)
    await send(s, OWNER)
    expect(readdirSync(keptFilesDir(archive, OWNER))).toEqual([unconfirmedPhotoName(unconfirmed(archive, OWNER)[0].ts, 'a.jpg')])
  })

  test('a photo nobody remembered (first talk) → the line only', async () => {
    await call(store(), async () => gateway, 'sendPhoto', { chat_id: OWNER, photo: {} })
    expect(unconfirmed(archive, OWNER).length).toBe(1)
    expect(existsSync(keptFilesDir(archive, OWNER))).toBe(false)
  })

  test('`files` is a link → nothing is written through it, the line stays, one closed stderr line', async () => {
    const outside = join(home, 'outside')
    mkdirSync(outside)
    mkdirSync(archiveChatDir(archive, OWNER), { recursive: true })
    symlinkSync(outside, keptFilesDir(archive, OWNER))
    expect(await send(store(), OWNER)).toBe(gateway)
    expect(readdirSync(outside)).toEqual([])
    expect(unconfirmed(archive, OWNER).length).toBe(1)
    expect(logs.map(l => JSON.parse(l).error_class)).toEqual(['unsafe_path'])
  })

  test('the name: digits of ts, the source extension as letters and digits, `bin` without one', () => {
    expect(unconfirmedPhotoName(START.toISOString(), '/a/b.PNG')).toBe('unconfirmed-20261205135650123.PNG')
    expect(unconfirmedPhotoName(START.toISOString(), '/a/b.jp-g')).toBe('unconfirmed-20261205135650123.jpg')
    expect(unconfirmedPhotoName(START.toISOString(), '/a/b')).toBe('unconfirmed-20261205135650123.bin')
  })
})
