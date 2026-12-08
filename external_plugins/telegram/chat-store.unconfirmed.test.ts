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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createOutStore, unconfirmedErrorClass, unconfirmedFilePath } from './chat-store'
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
