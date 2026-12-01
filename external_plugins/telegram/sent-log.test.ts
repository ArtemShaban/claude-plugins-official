/**
 * D-1191 Unit A1 — sent-YYYY-MM.log: every send/edit call that goes through the out-store transformer
 * leaves one value-free line per resulting message (or one msg_id:null line for a failed call):
 * {ts, pid, method, msg_id, chat_class, outcome}. Spec: sam-data
 * dev/analysis/2026-12-01-logs-voice-autolang-spec.md §2 A1, AC-A1..A5.
 *
 * STATE ISOLATION: every path is under a fresh mkdtemp dir; nothing under the real ~/.claude is touched.
 */
import { describe, test, expect, beforeEach } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createOutStore, sentLogPath, type SentChatClass } from './chat-store'

const OWNER = '111111111'
const FRIEND = '222222222'
const GROUP = '-1001234567890'
const CONN = 'conn-owner'
const DATE = 1_791_000_000
const NOW = new Date('2026-12-01T10:00:00.000Z')

let dir: string
let archive: string
let business: string
let stateDir: string
let logs: string[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sent-log-test-'))
  archive = join(dir, 'sam-data', 'state', 'tg-archive')
  business = join(dir, 'sam-data', 'state', 'tg-business')
  mkdirSync(join(dir, 'sam-data', 'state'), { recursive: true })
  stateDir = join(dir, 'channel-state')
  mkdirSync(stateDir, { recursive: true })
  logs = []
})

/** A tiny classifier standing in for server.ts's (owner / allowed / group by the access list). */
const classify = (chatId: string, type: string | undefined): SentChatClass =>
  chatId === OWNER ? 'owner'
    : chatId === FRIEND ? 'allowed'
      : (type === 'supergroup' || type === 'group' || chatId.startsWith('-')) ? 'configured-group'
        : 'other-private'

function store(over: Partial<Parameters<typeof createOutStore>[0]> = {}) {
  return createOutStore({
    roots: { archive, business },
    log: l => logs.push(l),
    now: () => NOW,
    sentLog: { dir: stateDir, chatClass: classify },
    ...over,
  })
}

let next = 700
function messageFor(method: string, payload: any) {
  const chat = { id: Number(payload.chat_id), type: payload.chat_id.startsWith('-') ? 'supergroup' : 'private' }
  const base = { message_id: next++, date: DATE, chat }
  switch (method) {
    case 'sendMessage': return { ...base, text: payload.text }
    case 'sendPhoto': return { ...base, caption: payload.caption, photo: [{ file_id: 'P1' }] }
    case 'sendDocument': return { ...base, caption: payload.caption, document: { file_id: 'D1', file_name: payload.file_name ?? 'a.pdf' } }
    case 'sendVoice': return { ...base, voice: { file_id: 'V1' } }
    case 'sendAudio': return { ...base, audio: { file_id: 'A1' } }
    case 'sendMediaGroup': return [{ ...base, photo: [{ file_id: 'G1' }] }, { ...base, message_id: next++, photo: [{ file_id: 'G2' }] }]
    case 'editMessageText': return { message_id: payload.message_id, date: DATE, edit_date: DATE + 5, chat, text: payload.text }
    case 'editMessageCaption': return { message_id: payload.message_id, date: DATE, edit_date: DATE + 5, chat, caption: payload.caption, photo: [{ file_id: 'P9' }] }
  }
  return true
}

const okPrev = async (method: string, payload: any) => ({ ok: true, result: messageFor(method, payload) })

function call(s: ReturnType<typeof createOutStore>, method: string, payload: any, prev: any = okPrev) {
  return s.transformer(prev, method as any, payload, undefined as any) as Promise<any>
}

const sentLines = () => {
  const p = sentLogPath(stateDir, NOW)
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
}

const FIELDS = ['chat_class', 'method', 'msg_id', 'outcome', 'pid', 'ts']

describe('AC-A1 — one archived line per resulting message, every out path', () => {
  for (const method of ['sendMessage', 'sendPhoto', 'sendDocument', 'sendVoice', 'sendAudio', 'editMessageText', 'editMessageCaption']) {
    test(method, async () => {
      const s = store()
      const r = await call(s, method, { chat_id: OWNER, text: 'x', caption: 'c', message_id: 42 })
      const got = sentLines()
      expect(got).toEqual([{ ts: NOW.toISOString(), pid: process.pid, method, msg_id: r.result.message_id, chat_class: 'owner', outcome: 'archived' }])
    })
  }

  test('sendMediaGroup → one line per message', async () => {
    const s = store()
    const r = await call(s, 'sendMediaGroup', { chat_id: GROUP, media: [] })
    expect(sentLines().map(l => [l.method, l.msg_id, l.chat_class, l.outcome])).toEqual([
      ['sendMediaGroup', r.result[0].message_id, 'configured-group', 'archived'],
      ['sendMediaGroup', r.result[1].message_id, 'configured-group', 'archived'],
    ])
  })

  test('a business (secretary) send → chat_class secretary, archived in the business store', async () => {
    const s = store()
    const r = await call(s, 'sendMessage', { chat_id: FRIEND, text: 'x', business_connection_id: CONN })
    expect(sentLines()).toEqual([expect.objectContaining({ msg_id: r.result.message_id, chat_class: 'secretary', outcome: 'archived' })])
  })

  test('sendChatAction / getFile / setMessageReaction → no line', async () => {
    const s = store()
    await call(s, 'sendChatAction', { chat_id: OWNER, action: 'typing' })
    await call(s, 'getFile', { chat_id: OWNER, file_id: 'f' })
    await call(s, 'setMessageReaction', { chat_id: OWNER, message_id: 1 })
    expect(sentLines()).toEqual([])
  })
})

describe('AC-A2 — each not-archived and failed outcome by name', () => {
  test('not-archived:not-allowed — chat off the access list', async () => {
    const s = store({ archiveAllows: c => c === OWNER })
    const r = await call(s, 'sendMessage', { chat_id: '555', text: 'pairing' })
    expect(sentLines()).toEqual([expect.objectContaining({ msg_id: r.result.message_id, chat_class: 'other-private', outcome: 'not-archived:not-allowed' })])
  })

  test('not-archived:store-off — no archive root', async () => {
    const s = store({ roots: {} })
    const r = await call(s, 'sendMessage', { chat_id: OWNER, text: 'x' })
    expect(sentLines()).toEqual([expect.objectContaining({ msg_id: r.result.message_id, outcome: 'not-archived:store-off' })])
  })

  test('not-archived:write-error:<class> — the archive append throws', async () => {
    writeFileSync(join(dir, 'sam-data', 'state', 'tg-archive'), 'not a dir')
    const s = store()
    const r = await call(s, 'sendMessage', { chat_id: OWNER, text: 'x' })
    const [l] = sentLines()
    expect(l.msg_id).toBe(r.result.message_id)
    expect(l.outcome).toMatch(/^not-archived:write-error:[A-Za-z0-9_]{1,32}$/)
    expect(l.outcome).not.toBe('not-archived:write-error:unknown')
  })

  test('call-failed:<class> — prev throws; the same error is rethrown; msg_id null', async () => {
    const s = store()
    const boom = Object.assign(new Error('network down secret'), { code: 'ECONNRESET' })
    let caught: unknown
    try { await call(s, 'sendVoice', { chat_id: OWNER, voice: 'v' }, async () => { throw boom }) } catch (e) { caught = e }
    expect(caught).toBe(boom)
    expect(sentLines()).toEqual([{ ts: NOW.toISOString(), pid: process.pid, method: 'sendVoice', msg_id: null, chat_class: 'owner', outcome: 'call-failed:ECONNRESET' }])
  })

  test('not-ok:<code> — ok:false; the result is returned unchanged', async () => {
    const s = store()
    const res = { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }
    const got = await call(s, 'sendMessage', { chat_id: FRIEND, text: 'x' }, async () => res)
    expect(got).toBe(res)
    expect(sentLines()).toEqual([expect.objectContaining({ method: 'sendMessage', msg_id: null, chat_class: 'allowed', outcome: 'not-ok:403' })])
  })

  test('a non-out method that fails → no line', async () => {
    const s = store()
    await call(s, 'getFile', { file_id: 'x' }, async () => ({ ok: false, error_code: 400 }))
    expect(sentLines()).toEqual([])
  })
})

describe('AC-A3 — value-free: no text, caption, file name or chat id', () => {
  test('sentinels never reach the sent log; exactly the §2 A1 fields', async () => {
    const SECRET_CHAT = '987654321'
    const s = store({ archiveAllows: () => true })
    await call(s, 'sendMessage', { chat_id: SECRET_CHAT, text: 'TEXT-SENTINEL-1' })
    await call(s, 'sendDocument', { chat_id: SECRET_CHAT, caption: 'CAPTION-SENTINEL-2', file_name: 'FILENAME-SENTINEL-3.pdf' })
    await call(s, 'sendMessage', { chat_id: SECRET_CHAT, text: 'TEXT-SENTINEL-4' }, async () => ({ ok: false, error_code: 400, description: 'DESC-SENTINEL-5' }))
    const raw = readFileSync(sentLogPath(stateDir, NOW), 'utf8')
    for (const s of ['SENTINEL', SECRET_CHAT, 'a.pdf']) expect(raw).not.toContain(s)
    const lines = sentLines()
    expect(lines.length).toBe(3)
    for (const l of lines) expect(Object.keys(l).sort()).toEqual(FIELDS)
  })
})

describe('AC-A4 — fail-open: a sent-log failure never alters a send', () => {
  test('unwritable sent-log dir → the send returns its result, one stderr line, archive still written', async () => {
    const badDir = join(dir, 'a-file')
    writeFileSync(badDir, 'x')
    const s = store({ sentLog: { dir: badDir, chatClass: classify } })
    const res = { ok: true, result: messageFor('sendMessage', { chat_id: OWNER, text: 'x' }) }
    const got = await call(s, 'sendMessage', { chat_id: OWNER, text: 'x' }, async () => res)
    expect(got).toBe(res)
    await call(s, 'sendMessage', { chat_id: OWNER, text: 'y' })
    expect(logs.length).toBe(1)
    expect(logs[0]).toContain('sent-2026-12.log')
    expect(existsSync(join(archive, OWNER))).toBe(true)
  })

  test('a throwing classifier → the send still returns its result; outcome still logged with chat_class other', async () => {
    const s = store({ sentLog: { dir: stateDir, chatClass: () => { throw new Error('access.json broken') } } })
    const r = await call(s, 'sendMessage', { chat_id: OWNER, text: 'x' })
    expect(r.ok).toBe(true)
    expect(sentLines()).toEqual([expect.objectContaining({ chat_class: 'other', outcome: 'archived' })])
  })

  test('a call-failed line whose log write fails still rethrows the original error', async () => {
    const badDir = join(dir, 'a-file')
    writeFileSync(badDir, 'x')
    const s = store({ sentLog: { dir: badDir, chatClass: classify } })
    const boom = new Error('down')
    await expect(call(s, 'sendMessage', { chat_id: OWNER, text: 'x' }, async () => { throw boom })).rejects.toBe(boom)
  })
})

describe('AC-A5 — monthly file by UTC month, 0600', () => {
  test('sent-YYYY-MM.log by UTC, not local, month', () => {
    expect(sentLogPath('/s', new Date('2026-12-31T23:30:00.000Z'))).toBe('/s/sent-2026-12.log')
    expect(sentLogPath('/s', new Date('2027-01-01T00:10:00.000Z'))).toBe('/s/sent-2027-01.log')
  })

  test('the file is 0600 and append-only (two sends → two lines)', async () => {
    const s = store()
    await call(s, 'sendMessage', { chat_id: OWNER, text: 'a' })
    await call(s, 'sendMessage', { chat_id: OWNER, text: 'b' })
    expect(statSync(sentLogPath(stateDir, NOW)).mode & 0o777).toBe(0o600)
    expect(sentLines().length).toBe(2)
  })

  test('no sentLog dep → nothing written (existing callers unchanged)', async () => {
    const s = createOutStore({ roots: { archive, business }, log: l => logs.push(l), now: () => NOW })
    await call(s, 'sendMessage', { chat_id: OWNER, text: 'a' })
    expect(existsSync(sentLogPath(stateDir, NOW))).toBe(false)
  })
})
