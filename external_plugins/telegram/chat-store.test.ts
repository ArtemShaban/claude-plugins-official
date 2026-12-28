/**
 * D-883 — the chat store keeps both sides and the files (chat-store.ts).
 * Spec: sam-data dev/analysis/2026-10-29-d883-store-timeline-door-spec.md §3 criteria 1, 2, 4.
 *
 * STATE ISOLATION: every test runs on a fresh mkdtemp HOME (its own sam-data folder) and a
 * fake Bot API; no network, nothing under the real ~/Workspace or ~/.claude is touched.
 */
import { describe, test, expect, beforeEach } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  appendOut,
  catchUp,
  createKeeper,
  createOutStore,
  isOutMethod,
  isOwnDeliveredMedia,
  keptFilePath,
  outLinesFor,
  storeErrorLine,
  type Download,
  type OutLine,
  retryMissing,
} from './chat-store'
import { appendArchive, archiveChatDir, outFilePath } from './tg-archive'
import { createSecretary, loadSecretaryState, saveSecretaryState, secretaryRoot, type SecretaryApi } from './secretary'
import { samDataDir } from './voice-delivery'

const OWNER = '111111111'
const MAXIM = '222222222'
const GROUP = '-1001234567890'
const CONN = 'conn-owner'
const DATE = 1_791_000_000 // 2026-10-04 UTC
const MONTH = new Date(DATE * 1000).toISOString().slice(0, 7)

let home: string
let archive: string
let business: string
let logs: string[]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'chat-store-test-'))
  mkdirSync(samDataDir(home), { recursive: true })
  archive = join(samDataDir(home), 'state', 'tg-archive')
  business = secretaryRoot(home)
  logs = []
})

function outLines(root: string, chat: string): OutLine[] {
  const dir = archiveChatDir(root, chat)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(n => n.endsWith('.out.jsonl'))
    .flatMap(n => readFileSync(join(dir, n), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)))
}

/** A fake Bot API behind the transformer: `call(method, payload)` → the ApiResponse the caller sees. */
function fakeBot(opts: { fail?: string[]; throwOn?: string[] } = {}) {
  let next = 500
  const raw: { method: string; payload: any }[] = []
  const store = createOutStore({
    roots: { archive, business },
    log: l => logs.push(l),
    onFile: (root, line) => files.push({ root, line }),
  })
  const files: { root: string; line: OutLine }[] = []
  const prev = async (method: string, payload: any) => {
    raw.push({ method, payload })
    if (opts.throwOn?.includes(method)) throw new Error('network down')
    if (opts.fail?.includes(method)) return { ok: false, error_code: 400, description: 'Bad Request' }
    const chat = { id: Number(payload.chat_id), type: 'private' }
    const base = { message_id: next++, date: DATE, chat }
    let result: unknown = true
    if (method === 'sendMessage') result = { ...base, text: payload.text }
    else if (method === 'sendDocument') result = { ...base, caption: payload.caption, document: { file_id: 'DOC1', file_name: 'a.pdf' } }
    else if (method === 'sendPhoto') result = { ...base, photo: [{ file_id: 'P-small' }, { file_id: 'P-big' }] }
    else if (method === 'sendVoice') result = { ...base, voice: { file_id: 'VOICE1' } }
    else if (method === 'sendMediaGroup') result = [{ ...base, photo: [{ file_id: 'G1' }] }, { ...base, message_id: next++, photo: [{ file_id: 'G2' }] }]
    else if (method === 'editMessageText') result = { message_id: payload.message_id, date: DATE, edit_date: DATE + 60, chat, text: payload.text }
    else if (method === 'getFile') result = { file_id: payload.file_id, file_path: 'x.oga' }
    return { ok: true, result }
  }
  const call = (method: string, payload: any) => store.transformer(prev as any, method as any, payload, undefined as any) as Promise<any>
  const secretaryApi: SecretaryApi = {
    getBusinessConnection: async () => ({ user: { id: Number(OWNER) }, is_enabled: true }),
    sendMessage: async (chatId, text, o) => (await call('sendMessage', { chat_id: chatId, text, ...o })).result,
  }
  return { call, raw, files, secretaryApi }
}

describe('D-883 criterion 1 — every send we make lands once in the right .out.jsonl (OB-01, OB-08)', () => {
  test('reply text to his DM → one out line in tg-archive, via bot', async () => {
    const b = fakeBot()
    const r = await b.call('sendMessage', { chat_id: OWNER, text: 'Готово.' })
    const lines = outLines(archive, OWNER)
    expect(lines).toEqual([
      { ts: new Date(DATE * 1000).toISOString(), chat_id: OWNER, msg_id: r.result.message_id, direction: 'out', via: 'bot', kind: 'text', text: 'Готово.' },
    ])
    expect(existsSync(outFilePath(archive, OWNER, `${MONTH}-01`))).toBe(true)
    expect(outLines(business, OWNER)).toEqual([])
  })

  test('checklist (a text message with buttons) → kind text', async () => {
    const b = fakeBot()
    await b.call('sendMessage', { chat_id: OWNER, text: 'Купить:\n☐ молоко', reply_markup: { inline_keyboard: [[{ text: '☐ молоко', callback_data: 'x' }]] } })
    expect(outLines(archive, OWNER).map(l => [l.kind, l.text])).toEqual([['text', 'Купить:\n☐ молоко']])
  })

  test('file, photo and voice bubble → kind + file_id, and the file is handed to keep', async () => {
    const b = fakeBot()
    await b.call('sendDocument', { chat_id: OWNER, document: '/tmp/x', caption: 'отчёт' })
    await b.call('sendPhoto', { chat_id: OWNER, photo: '/tmp/y' })
    await b.call('sendVoice', { chat_id: OWNER, voice: '/tmp/z' })
    const lines = outLines(archive, OWNER)
    expect(lines.map(l => [l.kind, l.text, l.file_id])).toEqual([
      ['document', 'отчёт', 'DOC1'],
      ['photo', '(photo)', 'P-big'],
      ['voice', '(voice message)', 'VOICE1'],
    ])
    expect(b.files.map(f => [f.root, f.line.file_id])).toEqual([[archive, 'DOC1'], [archive, 'P-big'], [archive, 'VOICE1']])
  })

  test('idea echo and a plugin report into a group topic → the group chat file', async () => {
    const b = fakeBot()
    await b.call('sendMessage', { chat_id: GROUP, text: '🎤 Транскрипт:\nидея', message_thread_id: 7 })
    await b.call('sendMessage', { chat_id: GROUP, text: '⚠️ идея НЕ сохранена (ошибка записи) — пришли ещё раз' })
    expect(outLines(archive, GROUP).map(l => l.text)).toEqual(['🎤 Транскрипт:\nидея', '⚠️ идея НЕ сохранена (ошибка записи) — пришли ещё раз'])
  })

  test('sendMediaGroup → one line per message', async () => {
    const b = fakeBot()
    await b.call('sendMediaGroup', { chat_id: OWNER, media: [] })
    expect(outLines(archive, OWNER).map(l => l.file_id)).toEqual(['G1', 'G2'])
  })

  test('editMessageText → one line with of_msg_id and the edit time', async () => {
    const b = fakeBot()
    await b.call('editMessageText', { chat_id: OWNER, message_id: 42, text: 'правка' })
    const [l] = outLines(archive, OWNER)
    expect(l).toMatchObject({ msg_id: 42, of_msg_id: 42, text: 'правка', ts: new Date((DATE + 60) * 1000).toISOString() })
  })

  test('secretary: preview to his DM, approval (business send + his report), D-876 direct send', async () => {
    const dir = samDataDir(home)
    const cfg = (preview: boolean) =>
      writeFileSync(join(dir, 'config.json'), JSON.stringify({
        user: { telegram_chat_id: OWNER },
        overrides: { 'telegram-secretary': true, 'telegram-secretary-preview': preview },
        telegram_secretary_chats: { [MAXIM]: 'Максим' },
      }))
    cfg(true)
    const b = fakeBot()
    const s = createSecretary({ home, ownerId: OWNER, allowFrom: () => [OWNER], api: b.secretaryApi, log: l => logs.push(l) })
    await s.onBusinessMessage({ business_connection_id: CONN, message_id: 1, date: DATE, chat: { id: Number(MAXIM) }, from: { id: Number(MAXIM) }, text: 'привет' })
    const previewId = await s.draft({ chat_id: OWNER, text: 'Завтра в 10 ок', as_owner_to: MAXIM })
    expect(outLines(archive, OWNER).map(l => l.msg_id)).toEqual([previewId])
    expect(outLines(archive, OWNER)[0].text).toContain('Завтра в 10 ок')
    await s.onReaction({ fromId: OWNER, chatId: OWNER, messageId: previewId, added: ['👍'] })
    const toMaxim = outLines(business, MAXIM)
    expect(toMaxim.map(l => [l.via, l.text])).toEqual([['secretary', 'Завтра в 10 ок']])
    expect(outLines(archive, OWNER).map(l => l.text)).toEqual([expect.stringContaining('Завтра в 10 ок'), 'Отправил: Максим.'])
    cfg(false)
    const directId = await s.draft({ chat_id: OWNER, text: 'Прямо', as_owner_to: MAXIM })
    expect(outLines(business, MAXIM).map(l => [l.msg_id, l.text])).toEqual([
      [toMaxim[0].msg_id, 'Завтра в 10 ок'],
      [directId, 'Прямо'],
    ])
    // the business line never goes to tg-archive, and the inbound month file is untouched by out lines
    expect(outLines(archive, MAXIM)).toEqual([])
    const inbound = readFileSync(join(archiveChatDir(business, MAXIM), `${MONTH}.jsonl`), 'utf8').trim().split('\n')
    expect(inbound.length).toBe(1)
  })

  test('invite payloads are redacted on out lines', async () => {
    const b = fakeBot()
    await b.call('sendMessage', { chat_id: MAXIM, text: 'Держи: https://t.me/samdoesbot?start=AbCdEfGhIjKlMnOpQrStUv', business_connection_id: CONN })
    expect(outLines(business, MAXIM)[0].text).toBe('Держи: https://t.me/samdoesbot?start=<INVITE>')
  })

  test('a failed send (ok:false) or a thrown send → no line; the throw reaches the caller unchanged', async () => {
    const b = fakeBot({ fail: ['sendMessage'], throwOn: ['sendVoice'] })
    const r = await b.call('sendMessage', { chat_id: OWNER, text: 'x' })
    expect(r.ok).toBe(false)
    await expect(b.call('sendVoice', { chat_id: OWNER, voice: 'v' })).rejects.toThrow('network down')
    expect(outLines(archive, OWNER)).toEqual([])
    expect(logs).toEqual([])
  })

  test('sendChatAction, getFile, setMessageReaction → no line', async () => {
    const b = fakeBot()
    await b.call('sendChatAction', { chat_id: OWNER, action: 'typing' })
    await b.call('getFile', { file_id: 'f' })
    await b.call('setMessageReaction', { chat_id: OWNER, message_id: 1 })
    expect(outLines(archive, OWNER)).toEqual([])
    expect(isOutMethod('sendChatAction')).toBe(false)
    expect(isOutMethod('editMessageCaption')).toBe(true)
    expect(isOutMethod('editMessageReplyMarkup')).toBe(false)
  })

  test('a throwing append → the tool result is the same object, one stderr line, no text in it', async () => {
    writeFileSync(join(samDataDir(home), 'state'), 'not a dir') // every mkdir under state/ now fails
    const result = { message_id: 9, date: DATE, chat: { id: Number(OWNER) }, text: 'секретный текст' }
    const response = { ok: true, result }
    const store = createOutStore({ roots: { archive, business }, log: l => logs.push(l) })
    const got = await store.transformer((async () => response) as any, 'sendMessage' as any, { chat_id: OWNER, text: 'x' } as any, undefined as any)
    expect(got).toBe(response)
    expect(JSON.stringify(got)).toBe(JSON.stringify({ ok: true, result: { message_id: 9, date: DATE, chat: { id: Number(OWNER) }, text: 'секретный текст' } }))
    expect(logs.length).toBe(1)
    const parsed = JSON.parse(logs[0])
    expect(Object.keys(parsed).sort()).toEqual(['action_taken', 'component', 'error_class', 'ts'])
    expect(parsed.component).toBe('tg-out-store')
    expect(logs[0]).not.toContain('секретный')
  })

  test('store root off (no sam-data) → nothing written, nothing logged', async () => {
    const store = createOutStore({ roots: {}, log: l => logs.push(l) })
    const res = { ok: true, result: { message_id: 1, date: DATE, chat: { id: 1 }, text: 'x' } }
    expect(await store.transformer((async () => res) as any, 'sendMessage' as any, {} as any, undefined as any)).toBe(res)
    expect(existsSync(archive)).toBe(false)
    expect(logs).toEqual([])
  })

  test('modes: root and chat dir 0700, out file 0600, root ignores itself in git', () => {
    appendOut(archive, { ts: '2026-10-04T00:00:00.000Z', chat_id: OWNER, msg_id: 1, direction: 'out', via: 'bot', kind: 'text', text: 'x' })
    expect(statSync(archive).mode & 0o777).toBe(0o700)
    expect(statSync(archiveChatDir(archive, OWNER)).mode & 0o777).toBe(0o700)
    expect(statSync(outFilePath(archive, OWNER, '2026-10')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(archive, '.gitignore'), 'utf8')).toBe('*\n')
  })

  test('archiveAllows: a bot send to a chat outside the allowlist writes nothing; business sends are not filtered', async () => {
    const store = createOutStore({ roots: { archive, business }, log: l => logs.push(l), archiveAllows: c => c === OWNER })
    const ok = (chat: string) => async () => ({ ok: true, result: { message_id: 1, date: DATE, chat: { id: Number(chat) }, text: 'x' } })
    await store.transformer(ok('555') as any, 'sendMessage' as any, { chat_id: '555' } as any, undefined as any)
    await store.transformer(ok(OWNER) as any, 'sendMessage' as any, { chat_id: OWNER } as any, undefined as any)
    await store.transformer(ok(MAXIM) as any, 'sendMessage' as any, { chat_id: MAXIM, business_connection_id: CONN } as any, undefined as any)
    expect(existsSync(archiveChatDir(archive, '555'))).toBe(false)
    expect(outLines(archive, OWNER).length).toBe(1)
    expect(outLines(business, MAXIM).length).toBe(1)
  })

  test('outLinesFor: a non-message result (true) → no line', () => {
    expect(outLinesFor('editMessageText', { inline_message_id: 'x' }, true, new Date())).toEqual([])
  })

  test('outLinesFor: thread_id = the sent message\'s message_thread_id; absent otherwise (team spec AC-06)', () => {
    const sent = { message_id: 9, date: 1_760_000_000, chat: { id: -100123, type: 'supergroup' }, text: 'ок', message_thread_id: 17, is_topic_message: true }
    const [inTopic] = outLinesFor('sendMessage', { chat_id: '-100123', message_thread_id: 17 }, sent, new Date())
    expect(inTopic!.line.thread_id).toBe(17)
    const { message_thread_id: _drop, ...general } = sent
    const [inGeneral] = outLinesFor('sendMessage', { chat_id: '-100123' }, general, new Date())
    expect('thread_id' in inGeneral!.line).toBe(false)
  })
})

// ── criterion 2 — keepFile ─────────────────────────────────────────────────

function fakeDownload(over: Partial<{ result: Awaited<ReturnType<Download>>; throws: Error; delayMs: number }> = {}) {
  const calls: string[] = []
  const download: Download = async fileId => {
    calls.push(fileId)
    if (over.delayMs) await new Promise(r => setTimeout(r, over.delayMs))
    if (over.throws) throw over.throws
    return 'result' in over ? over.result : { bytes: new TextEncoder().encode(`bytes of ${fileId}`), ext: 'oga' }
  }
  return { download, calls }
}

describe('D-883 criterion 2 — keepFile (OB-01)', () => {
  test('a stored line with file_id → files/<msg_id>.<ext>, 0600, dir 0700', async () => {
    const d = fakeDownload()
    const k = createKeeper({ download: d.download, log: l => logs.push(l) })
    const p = await k.keep(archive, MAXIM, 77, 'F77')
    expect(p).toBe(join(archiveChatDir(archive, MAXIM), 'files', '77.oga'))
    expect(readFileSync(p!, 'utf8')).toBe('bytes of F77')
    expect(statSync(p!).mode & 0o777).toBe(0o600)
    expect(statSync(join(archiveChatDir(archive, MAXIM), 'files')).mode & 0o777).toBe(0o700)
    expect(readdirSync(join(archiveChatDir(archive, MAXIM), 'files'))).toEqual(['77.oga']) // no tmp left
    expect(keptFilePath(archive, MAXIM, 77)).toBe(p)
  })

  test('second call → no second download; two concurrent calls → one download', async () => {
    const d = fakeDownload({ delayMs: 20 })
    const k = createKeeper({ download: d.download, log: l => logs.push(l) })
    const [a, b] = await Promise.all([k.keep(archive, MAXIM, 5, 'F5'), k.keep(archive, MAXIM, 5, 'F5')])
    expect(a).toBe(b)
    expect(await k.keep(archive, MAXIM, 5, 'F5')).toBe(a)
    expect(d.calls).toEqual(['F5'])
  })

  test('> 20 MB by size hint → no download, no file, one stderr line', async () => {
    const d = fakeDownload()
    const k = createKeeper({ download: d.download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 6, 'F6', 21 * 1024 * 1024)).toBeUndefined()
    expect(d.calls).toEqual([])
    expect(keptFilePath(archive, MAXIM, 6)).toBeUndefined()
    expect(logs.length).toBe(1)
    expect(JSON.parse(logs[0]).error_class).toBe('too_big')
  })

  test('> 20 MB found at download time (getFile size, or the bytes) → no file, one stderr line each', async () => {
    const k1 = createKeeper({ download: fakeDownload({ result: 'too_big' }).download, log: l => logs.push(l) })
    expect(await k1.keep(archive, MAXIM, 7, 'F7')).toBeUndefined()
    const k2 = createKeeper({ download: fakeDownload().download, log: l => logs.push(l), maxBytes: 3 })
    expect(await k2.keep(archive, MAXIM, 8, 'F8')).toBeUndefined()
    expect(keptFilePath(archive, MAXIM, 7)).toBeUndefined()
    expect(keptFilePath(archive, MAXIM, 8)).toBeUndefined()
    expect(logs.map(l => JSON.parse(l).error_class)).toEqual(['too_big', 'too_big'])
  })

  test('no file path (undefined) → no file, no line', async () => {
    const k = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 9, 'F9')).toBeUndefined()
    expect(logs).toEqual([])
  })

  test('a download error → undefined, never throws, the line names only the class (no URL, no token)', async () => {
    const err = Object.assign(new Error('fetch https://api.telegram.org/file/bot123:SECRET/x failed'), { code: 'HTTP_404' })
    const k = createKeeper({ download: fakeDownload({ throws: err }).download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 10, 'F10')).toBeUndefined()
    expect(logs.length).toBe(1)
    expect(logs[0]).not.toContain('SECRET')
    expect(JSON.parse(logs[0])).toMatchObject({ component: 'tg-keep-file', error_class: 'HTTP_404' })
  })

  test('an unlisted business chat stores nothing, so there is nothing to keep (onBusinessMessage returns undefined)', async () => {
    writeFileSync(join(samDataDir(home), 'config.json'), JSON.stringify({
      user: { telegram_chat_id: OWNER },
      overrides: { 'telegram-secretary': true },
      telegram_secretary_chats: { [MAXIM]: 'Максим' },
    }))
    const b = fakeBot()
    const s = createSecretary({ home, ownerId: OWNER, allowFrom: () => [OWNER], api: b.secretaryApi, log: l => logs.push(l) })
    const listed = await s.onBusinessMessage({ business_connection_id: CONN, message_id: 3, date: DATE, chat: { id: Number(MAXIM) }, from: { id: Number(MAXIM) }, voice: { file_id: 'V3' } })
    expect(listed).toMatchObject({ chat_id: MAXIM, msg_id: 3, kind: 'voice', file_id: 'V3' })
    const unlisted = await s.onBusinessMessage({ business_connection_id: CONN, message_id: 4, date: DATE, chat: { id: 555 }, from: { id: 555 }, voice: { file_id: 'V4' } })
    expect(unlisted).toBeUndefined()
  })

  test('his own voice / photo in his DM is delivery\'s (not kept); in a group, anyone else\'s, and his documents, are', () => {
    expect(isOwnDeliveredMedia('voice', OWNER, OWNER, OWNER)).toBe(true)
    expect(isOwnDeliveredMedia('photo', OWNER, OWNER, OWNER)).toBe(true)
    expect(isOwnDeliveredMedia('voice', OWNER, OWNER, GROUP)).toBe(false)
    expect(isOwnDeliveredMedia('photo', OWNER, OWNER, GROUP)).toBe(false)
    expect(isOwnDeliveredMedia('document', OWNER, OWNER, OWNER)).toBe(false)
    expect(isOwnDeliveredMedia('voice', MAXIM, OWNER, MAXIM)).toBe(false)
    expect(isOwnDeliveredMedia('voice', OWNER, undefined, OWNER)).toBe(false)
  })

  test('storeErrorLine: closed class only', () => {
    const l = JSON.parse(storeErrorLine('c', new Error('anything 123:ABC'), 'a', new Date(0)))
    expect(l).toEqual({ ts: '1970-01-01T00:00:00.000Z', component: 'c', error_class: 'Error', action_taken: 'a' })
  })
})

// ── criterion 4 — start-up catch-up ────────────────────────────────────────

describe('D-883 criterion 4 — start-up catch-up (OB-01)', () => {
  const NOW = new Date('2026-10-29T06:00:00Z')
  const line = (chat: string, msg: number, ts: string, kind = 'voice', sender = chat, file_id: string | null = `F${msg}`) => ({
    ts, chat_id: chat, msg_id: msg, sender_id: sender, senderName: sender, kind, text: '(voice message)', ...(file_id ? { file_id } : {}),
  })

  function seed() {
    appendArchive(archive, line(MAXIM, 1, '2026-10-27T08:00:00.000Z'))               // keep
    appendArchive(archive, line(MAXIM, 2, '2026-07-01T08:00:00.000Z'))               // > 90 days → no
    appendArchive(archive, line(MAXIM, 3, '2026-10-27T09:00:00.000Z', 'text', MAXIM, null)) // no file
    appendArchive(archive, line(OWNER, 4, '2026-10-27T10:00:00.000Z', 'voice', OWNER)) // his own voice in a bot chat → no
    appendArchive(archive, line(OWNER, 5, '2026-10-27T10:05:00.000Z', 'document', OWNER)) // his document → keep
    appendArchive(business, line(MAXIM, 6, '2026-10-27T11:00:00.000Z'))              // secretary line → keep
    appendArchive(business, line(MAXIM, 7, '2026-10-27T11:05:00.000Z', 'voice', OWNER)) // his voice in a business chat → keep (not delivered anywhere)
  }

  function drafts(n: number) {
    const st = loadSecretaryState(home)
    for (let i = 0; i < n; i++) {
      const key = i % 2 ? String(9000 + i) : `direct:${MAXIM}:${8000 + i}`
      st.drafts[key] = {
        chat_id: MAXIM, text: `отправка ${i} start=AbCdEfGhIjKlMnOpQrStUv`, created: `2026-10-2${i % 9}T00:00:00.000Z`, status: 'sent',
        approval: { kind: i % 2 ? '👍' : 'direct', at: `2026-10-2${i % 9}T00:01:00.000Z` }, sent_msg_id: 100 + i,
      }
    }
    st.drafts['9999'] = { chat_id: MAXIM, text: 'ждёт', created: '2026-10-28T00:00:00.000Z', status: 'pending' }
    st.drafts['9998'] = { chat_id: MAXIM, text: 'не ушло', created: '2026-10-28T00:00:00.000Z', status: 'failed', error: 'x' }
    saveSecretaryState(home, st)
  }

  const run = (keeper = createKeeper({ download: fakeDownload().download, log: l => logs.push(l) })) =>
    catchUp({ archiveRoot: archive, businessRoot: business, ownerId: OWNER, drafts: () => loadSecretaryState(home).drafts, keeper, log: l => logs.push(l), now: () => NOW })

  test('missing kept files for lines ≤ 90 days are fetched; his own bot-chat voice and old lines are not', async () => {
    seed()
    const d = fakeDownload()
    const r = await run(createKeeper({ download: d.download, log: l => logs.push(l) }))
    expect(d.calls.sort()).toEqual(['F1', 'F5', 'F6', 'F7'])
    expect(r.kept).toBe(4)
    expect(keptFilePath(archive, MAXIM, 1)).toBeDefined()
    expect(keptFilePath(archive, MAXIM, 2)).toBeUndefined()
    expect(keptFilePath(archive, OWNER, 4)).toBeUndefined()
    expect(keptFilePath(business, MAXIM, 6)).toBeDefined()
  })

  test('the 12 sent drafts appear once each with backfilled:true; pending/failed do not; a second start adds nothing', async () => {
    drafts(12)
    const r1 = await run()
    expect(r1.backfilled).toBe(12)
    const lines = outLines(business, MAXIM)
    expect(lines.length).toBe(12)
    expect(lines.every(l => l.backfilled === true && l.via === 'secretary' && l.direction === 'out')).toBe(true)
    expect(lines.map(l => l.msg_id).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => 100 + i))
    expect(lines.every(l => l.text.endsWith('start=<INVITE>'))).toBe(true)
    const d = fakeDownload()
    const r2 = await run(createKeeper({ download: d.download, log: l => logs.push(l) }))
    expect(r2).toEqual({ kept: 0, backfilled: 0 })
    expect(outLines(business, MAXIM).length).toBe(12)
    expect(d.calls).toEqual([])
    expect(logs).toEqual([])
  })

  test('a send already recorded live is not backfilled again', async () => {
    drafts(2)
    appendOut(business, { ts: '2026-10-20T00:01:00.000Z', chat_id: MAXIM, msg_id: 100, direction: 'out', via: 'secretary', kind: 'text', text: 'live' })
    const r = await run()
    expect(r.backfilled).toBe(1)
    expect(outLines(business, MAXIM).map(l => l.msg_id).sort()).toEqual([100, 101])
  })

  test('an unreadable state.json → one line, the file part still runs; never throws', async () => {
    seed()
    mkdirSync(business, { recursive: true })
    writeFileSync(join(business, 'state.json'), '{broken')
    const r = await run()
    expect(r.kept).toBe(4)
    expect(logs.length).toBe(1)
    expect(JSON.parse(logs[0]).component).toBe('tg-store-catch-up')
  })
})

// ── archive-store-fixes §2.C (owner tg 39044): a not-kept file leaves a durable named reason ──────────
describe('archive-store-fixes AC-5 — files/<msg_id>.missing', () => {
  const filesDir = () => join(archiveChatDir(archive, MAXIM), 'files')
  const reason = (msg: number) => JSON.parse(readFileSync(join(filesDir(), `${msg}.missing`), 'utf8'))

  test('regression (video 41167 class): download with no file path → `.missing` no_file_path (before: nothing at all)', async () => {
    const k = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 41, 'F41')).toBeUndefined()
    expect(reason(41).error_class).toBe('no_file_path')
    expect(typeof reason(41).ts).toBe('string')
    expect(statSync(join(filesDir(), '41.missing')).mode & 0o777).toBe(0o600)
    expect(keptFilePath(archive, MAXIM, 41)).toBeUndefined()
  })

  test('too big by size hint, too big by getFile, too big by bytes → `.missing` too_big each', async () => {
    const k0 = createKeeper({ download: fakeDownload().download, log: l => logs.push(l) })
    await k0.keep(archive, MAXIM, 42, 'F42', 21 * 1024 * 1024)
    const k1 = createKeeper({ download: fakeDownload({ result: 'too_big' }).download, log: l => logs.push(l) })
    await k1.keep(archive, MAXIM, 43, 'F43')
    const k2 = createKeeper({ download: fakeDownload().download, log: l => logs.push(l), maxBytes: 3 })
    await k2.keep(archive, MAXIM, 44, 'F44')
    expect([42, 43, 44].map(m => reason(m).error_class)).toEqual(['too_big', 'too_big', 'too_big'])
    expect([42, 43, 44].map(m => keptFilePath(archive, MAXIM, m))).toEqual([undefined, undefined, undefined])
  })

  test('a download error → `.missing` with the closed class only (no URL, no token)', async () => {
    const err = Object.assign(new Error('fetch https://api.telegram.org/file/bot123:SECRET/x failed'), { code: 'HTTP_404' })
    const k = createKeeper({ download: fakeDownload({ throws: err }).download, log: l => logs.push(l) })
    await k.keep(archive, MAXIM, 45, 'F45')
    expect(reason(45).error_class).toBe('HTTP_404')
    expect(readFileSync(join(filesDir(), '45.missing'), 'utf8')).not.toContain('SECRET')
  })

  test('catchUp retries a row that has only `.missing`; a later success leaves the bytes and no `.missing`', async () => {
    appendArchive(archive, { ts: '2026-10-27T08:00:00.000Z', chat_id: MAXIM, msg_id: 46, sender_id: MAXIM, senderName: MAXIM, kind: 'video', text: '(video)', file_id: 'F46' })
    const failing = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    const NOW = new Date('2026-10-29T06:00:00Z')
    const opts = { archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l), now: () => NOW }
    expect((await catchUp({ ...opts, keeper: failing })).kept).toBe(0)
    expect(reason(46).error_class).toBe('no_file_path')
    const d = fakeDownload()
    const r = await catchUp({ ...opts, keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })
    expect(d.calls).toEqual(['F46'])
    expect(r.kept).toBe(1)
    expect(readdirSync(filesDir()).sort()).toEqual(['46.oga'])
    expect(keptFilePath(archive, MAXIM, 46)).toBe(join(filesDir(), '46.oga'))
  })

  test('r1 f4: his archive-only team voice whose live keep failed (`.missing`) is retried by catchUp; the one in his DM stays skipped', async () => {
    const gdir = () => join(archiveChatDir(archive, GROUP), 'files')
    const row = (msg_id: number, file_id: string, archiveOnly = false, chat_id: string = GROUP) =>
      appendArchive(archive, { ts: '2026-10-27T08:00:00.000Z', chat_id, msg_id, sender_id: OWNER, senderName: 'owner', kind: 'voice', text: '(voice message)', file_id, thread_id: 7, ...(archiveOnly ? { archive_only: true as const } : {}) })
    row(47, 'F47', true) // archive-only (no @): the live keeper ran and failed
    row(48, 'F48', false, OWNER) // his DM: delivery keeps it
    const live = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    expect(await live.keep(archive, GROUP, 47, 'F47')).toBeUndefined()
    expect(existsSync(join(gdir(), '47.missing'))).toBe(true)
    const d = fakeDownload()
    const NOW = new Date('2026-10-29T06:00:00Z')
    const r = await catchUp({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l), now: () => NOW,
      keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })
    expect(d.calls).toEqual(['F47'])
    expect(r.kept).toBe(1)
    expect(readdirSync(gdir()).sort()).toEqual(['47.oga'])
  })

  test('rr2-2: the process dies while his archive-only voice is downloading → a fresh catchUp retries it once; the one in his DM stays skipped', async () => {
    const gdir = () => join(archiveChatDir(archive, GROUP), 'files')
    const row = (msg_id: number, file_id: string, archiveOnly = false, chat_id: string = GROUP) =>
      appendArchive(archive, { ts: '2026-10-27T08:00:00.000Z', chat_id, msg_id, sender_id: OWNER, senderName: 'owner', kind: 'voice', text: '(voice message)', file_id, thread_id: 7, ...(archiveOnly ? { archive_only: true as const } : {}) })
    row(49, 'F49', true) // archive-only (no @): the live keeper started, then the process ended mid-download
    row(50, 'F50', false, OWNER) // his DM: delivery keeps it
    const hung: string[] = []
    const live = createKeeper({ download: (id: string) => { hung.push(id); return new Promise(() => {}) }, log: l => logs.push(l) })
    void live.keep(archive, GROUP, 49, 'F49') // never settles = termination before completion
    expect(hung).toEqual(['F49'])
    expect(keptFilePath(archive, GROUP, 49)).toBeUndefined() // no bytes exist
    const d = fakeDownload()
    const NOW = new Date('2026-10-29T06:00:00Z')
    const r = await catchUp({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l), now: () => NOW,
      keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })
    expect(d.calls).toEqual(['F49'])
    expect(r.kept).toBe(1)
    expect(readdirSync(gdir()).sort()).toEqual(['49.oga'])
  })

  test('rr3-1: the store is unwritable when his archive-only voice arrives (no receipt, no bytes) → after it recovers a fresh catchUp downloads it once; the one in his DM stays skipped', async () => {
    const gdir = () => join(archiveChatDir(archive, GROUP), 'files')
    const row = (msg_id: number, file_id: string, archiveOnly = false, chat_id: string = GROUP) =>
      appendArchive(archive, { ts: '2026-10-27T08:00:00.000Z', chat_id, msg_id, sender_id: OWNER, senderName: 'owner', kind: 'voice', text: '(voice message)', file_id, thread_id: 7, ...(archiveOnly ? { archive_only: true as const } : {}) })
    row(52, 'F52', true) // archive-only (no @): the row is the production disposition
    row(53, 'F53', false, OWNER) // his DM: delivery keeps it
    writeFileSync(gdir(), 'not a dir') // `files` unusable: every receipt and byte write fails
    const live = createKeeper({ download: fakeDownload().download, log: l => logs.push(l) })
    expect(await live.keep(archive, GROUP, 52, 'F52')).toBeUndefined()
    rmSync(gdir()) // storage recovered
    expect(existsSync(gdir())).toBe(false) // no receipt and no bytes survived
    const d = fakeDownload()
    const NOW = new Date('2026-10-29T06:00:00Z')
    const r = await catchUp({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l), now: () => NOW,
      keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })
    expect(d.calls).toEqual(['F52'])
    expect(r.kept).toBe(1)
    expect(readdirSync(gdir()).sort()).toEqual(['52.oga'])
  })
})

// ── archive-store-fixes r1 (verdict 2026-11-09-archive-store-fixes-codex-r1) ──────────────────────────
describe('archive-store-fixes r1 f12 — kept bytes never sit next to a stale `.missing`', () => {
  const filesDir = () => join(archiveChatDir(archive, MAXIM), 'files')
  const seed = (msg: number) => {
    mkdirSync(filesDir(), { recursive: true, mode: 0o700 })
    writeFileSync(join(filesDir(), `${msg}.oga`), 'old bytes', { mode: 0o600 })
    writeFileSync(join(filesDir(), `${msg}.missing`), '{"ts":"2026-10-27T08:00:00.000Z","error_class":"too_big"}\n', { mode: 0o600 })
  }

  test('keep(): bytes + stale receipt → bytes stay, receipt gone, no download', async () => {
    seed(51)
    const d = fakeDownload()
    const k = createKeeper({ download: d.download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 51, 'F51')).toBe(join(filesDir(), '51.oga'))
    expect(d.calls).toEqual([])
    expect(readFileSync(join(filesDir(), '51.oga'), 'utf8')).toBe('old bytes')
    expect(existsSync(join(filesDir(), '51.missing'))).toBe(false)
  })

  test('catchUp(): bytes + stale receipt → receipt gone, no download, not counted as kept', async () => {
    seed(52)
    appendArchive(archive, { ts: '2026-10-27T08:00:00.000Z', chat_id: MAXIM, msg_id: 52, sender_id: MAXIM, senderName: MAXIM, kind: 'voice', text: '(voice message)', file_id: 'F52' })
    const d = fakeDownload()
    const NOW = new Date('2026-10-29T06:00:00Z')
    const r = await catchUp({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l), now: () => NOW,
      keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })
    expect(d.calls).toEqual([])
    expect(r.kept).toBe(0)
    expect(readdirSync(filesDir()).sort()).toEqual(['52.oga'])
  })

  test('a receipt that cannot be removed → one closed error line, the bytes stay', async () => {
    mkdirSync(join(filesDir(), '53.missing'), { recursive: true }) // unlink on a directory fails (EISDIR / EPERM)
    writeFileSync(join(filesDir(), '53.oga'), 'old bytes', { mode: 0o600 })
    const k = createKeeper({ download: fakeDownload().download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 53, 'F53')).toBe(join(filesDir(), '53.oga'))
    expect(readFileSync(join(filesDir(), '53.oga'), 'utf8')).toBe('old bytes')
    expect(logs.length).toBe(1)
    const e = JSON.parse(logs[0])
    expect(e.component).toBe('tg-keep-file')
    expect(['EISDIR', 'EPERM']).toContain(e.error_class)
  })
})

describe('archive-store-fixes r1 f14 — the reason file never leaves the store', () => {
  const chatDir = () => archiveChatDir(archive, MAXIM)
  const outcomes: [string, Parameters<typeof fakeDownload>[0], number | undefined][] = [
    ['no file path', { result: undefined }, undefined],
    ['too big by hint', {}, 21 * 1024 * 1024],
    ['too big by getFile', { result: 'too_big' }, undefined],
    ['a download error', { throws: Object.assign(new Error('x'), { code: 'HTTP_500' }) }, undefined],
  ]

  test('`files` is a symlink to an outside dir → nothing created outside, one closed error per outcome', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'r1-f14-outside-'))
    mkdirSync(chatDir(), { recursive: true, mode: 0o700 })
    symlinkSync(outside, join(chatDir(), 'files'))
    let msg = 60
    for (const [, over, hint] of outcomes) {
      logs.length = 0
      const k = createKeeper({ download: fakeDownload(over).download, log: l => logs.push(l) })
      expect(await k.keep(archive, MAXIM, msg, `F${msg}`, hint)).toBeUndefined()
      expect(readdirSync(outside)).toEqual([])
      const unsafe = logs.map(l => JSON.parse(l)).filter(e => e.error_class === 'unsafe_path')
      expect(unsafe.length).toBe(1)
      msg++
    }
  })

  test('the chat dir itself a symlink → nothing created outside', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'r1-f14-outside-'))
    mkdirSync(archive, { recursive: true, mode: 0o700 })
    symlinkSync(outside, chatDir())
    const k = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 70, 'F70')).toBeUndefined()
    expect(readdirSync(outside)).toEqual([])
    expect(logs.map(l => JSON.parse(l).error_class)).toContain('unsafe_path')
  })

  test('accepted existing dirs end at 0700, the receipt at 0600', async () => {
    mkdirSync(join(chatDir(), 'files'), { recursive: true, mode: 0o755 })
    chmodSync(chatDir(), 0o755)
    chmodSync(join(chatDir(), 'files'), 0o755)
    const k = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    await k.keep(archive, MAXIM, 71, 'F71')
    expect(statSync(chatDir()).mode & 0o777).toBe(0o700)
    expect(statSync(join(chatDir(), 'files')).mode & 0o777).toBe(0o700)
    expect(statSync(join(chatDir(), 'files', '71.missing')).mode & 0o777).toBe(0o600)
  })
})

describe('archive-store-fixes r2 f14 — the store root itself is never followed', () => {
  const outcomes: [string, Parameters<typeof fakeDownload>[0], number | undefined][] = [
    ['no file path', { result: undefined }, undefined],
    ['too big by hint', {}, 21 * 1024 * 1024],
    ['too big by getFile', { result: 'too_big' }, undefined],
    ['a download error', { throws: Object.assign(new Error('x'), { code: 'HTTP_500' }) }, undefined],
  ]

  test('the archive root a symlink to an outside dir → nothing created outside, one closed unsafe_path per outcome', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'r2-f14-outside-'))
    mkdirSync(join(samDataDir(home), 'state'), { recursive: true })
    symlinkSync(outside, archive)
    let msg = 80
    for (const [name, over, hint] of outcomes) {
      logs.length = 0
      const k = createKeeper({ download: fakeDownload(over).download, log: l => logs.push(l) })
      expect(await k.keep(archive, MAXIM, msg, `F${msg}`, hint)).toBeUndefined()
      expect([name, readdirSync(outside)]).toEqual([name, []])
      expect([name, logs.map(l => JSON.parse(l)).filter(e => e.error_class === 'unsafe_path').length]).toEqual([name, 1])
      msg++
    }
  })

  test('an accepted existing root, chat and files dir all end at 0700', async () => {
    mkdirSync(join(archiveChatDir(archive, MAXIM), 'files'), { recursive: true, mode: 0o755 })
    for (const d of [archive, archiveChatDir(archive, MAXIM), join(archiveChatDir(archive, MAXIM), 'files')]) chmodSync(d, 0o755)
    const k = createKeeper({ download: fakeDownload({ result: undefined }).download, log: l => logs.push(l) })
    await k.keep(archive, MAXIM, 85, 'F85')
    for (const d of [archive, archiveChatDir(archive, MAXIM), join(archiveChatDir(archive, MAXIM), 'files')]) {
      expect([d, statSync(d).mode & 0o777]).toEqual([d, 0o700])
    }
  })
})

describe('rr4-1 — a successful download into an unsafe store: exactly one closed unsafe_path record', () => {
  // Every caller converges on the one kind-agnostic keeper; the cases differ only in what reaches keep().
  const callers: [string, () => string, string, number, string][] = [
    ['owner archive-only voice', () => archive, GROUP, 120, 'oga'],
    ['owner archive-only photo', () => archive, GROUP, 121, 'jpg'],
    ['member media', () => archive, GROUP, 122, 'jpg'],
    ['other attachment kind (document)', () => archive, GROUP, 123, 'pdf'],
    ['other attachment kind (video)', () => archive, MAXIM, 124, 'mp4'],
    ['out-store media (archive)', () => archive, MAXIM, 125, 'jpg'],
    ['out-store media (business)', () => business, MAXIM, 126, 'pdf'],
  ]

  for (const [name, root, chat, msg, ext] of callers) {
    test(`${name}: \`files\` is a regular file → one unsafe_path record, no bytes, no receipt`, async () => {
      const chatDir = archiveChatDir(root(), chat)
      mkdirSync(chatDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(chatDir, 'files'), 'not a dir')
      const d = fakeDownload({ result: { bytes: new TextEncoder().encode(`bytes of F${msg}`), ext } })
      const k = createKeeper({ download: d.download, log: l => logs.push(l) })
      expect(await k.keep(root(), chat, msg, `F${msg}`)).toBeUndefined()
      expect(d.calls).toEqual([`F${msg}`])
      const records = logs.map(l => JSON.parse(l))
      expect([name, records.length, records.map(e => e.error_class)]).toEqual([name, 1, ['unsafe_path']])
      expect(readFileSync(join(chatDir, 'files'), 'utf8')).toBe('not a dir')
      expect(readdirSync(chatDir).filter(n => n !== '.gitignore').sort()).toEqual(['files'])
    })
  }
})

describe('archive-store-fixes r2 n2 — only a regular file is kept bytes', () => {
  const filesDir = () => join(archiveChatDir(archive, MAXIM), 'files')
  const RECEIPT = '{"ts":"2026-10-27T08:00:00.000Z","error_class":"no_file_path"}\n'
  const kinds: [string, (p: string, outsideFile: string) => void][] = [
    ['a symlink to an outside file', (p, o) => symlinkSync(o, p)],
    ['a FIFO', p => execFileSync('mkfifo', [p])],
    ['a directory', p => mkdirSync(p)],
  ]
  const seed = (msg: number, make: (p: string, o: string) => void) => {
    const outside = mkdtempSync(join(tmpdir(), 'r2-n2-outside-'))
    const outsideFile = join(outside, 'secret.oga')
    writeFileSync(outsideFile, 'OUTSIDE-BYTES')
    mkdirSync(filesDir(), { recursive: true, mode: 0o700 })
    make(join(filesDir(), `${msg}.oga`), outsideFile)
    writeFileSync(join(filesDir(), `${msg}.missing`), RECEIPT, { mode: 0o600 })
    return { outsideFile, before: statSync(outsideFile).mtimeMs }
  }
  const receiptOk = (msg: number) => {
    const r = JSON.parse(readFileSync(join(filesDir(), `${msg}.missing`), 'utf8'))
    return Object.keys(r).sort().join(',') === 'error_class,ts'
  }

  for (const [i, [name, make]] of kinds.entries()) {
    test(`keep(): <id>.oga ${name} beside .missing → not trusted: a real try, the reason stays, nothing outside read`, async () => {
      const msg = 90 + i
      const { outsideFile, before } = seed(msg, make)
      expect(keptFilePath(archive, MAXIM, msg)).toBeUndefined()
      const d = fakeDownload({ result: undefined })
      const k = createKeeper({ download: d.download, log: l => logs.push(l) })
      expect(await k.keep(archive, MAXIM, msg, `F${msg}`)).toBeUndefined()
      expect(d.calls).toEqual([`F${msg}`]) // not the fast path
      expect(receiptOk(msg)).toBe(true) // the missing outcome is not cleared
      expect(readFileSync(outsideFile, 'utf8')).toBe('OUTSIDE-BYTES')
      expect(statSync(outsideFile).mtimeMs).toBe(before)
    })

    test(`catchUp(): <id>.oga ${name} beside .missing → retried, the reason stays`, async () => {
      const msg = 95 + i
      const { outsideFile } = seed(msg, make)
      appendArchive(archive, { ts: '2026-10-27T08:00:00.000Z', chat_id: MAXIM, msg_id: msg, sender_id: MAXIM, senderName: MAXIM, kind: 'voice', text: '(voice message)', file_id: `F${msg}` })
      const d = fakeDownload({ result: undefined })
      const r = await catchUp({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l), now: () => new Date('2026-10-29T06:00:00Z'),
        keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })
      expect(d.calls).toEqual([`F${msg}`])
      expect(r.kept).toBe(0)
      expect(receiptOk(msg)).toBe(true)
      expect(readFileSync(outsideFile, 'utf8')).toBe('OUTSIDE-BYTES')
    })
  }

  test('a later real download over a symlink candidate → regular bytes inside the store, the outside file untouched', async () => {
    const { outsideFile } = seed(99, kinds[0][1])
    const k = createKeeper({ download: fakeDownload().download, log: l => logs.push(l) })
    const p = await k.keep(archive, MAXIM, 99, 'F99')
    expect(p).toBe(join(filesDir(), '99.oga'))
    expect(lstatSync(p!).isFile()).toBe(true)
    expect(readFileSync(p!, 'utf8')).toBe('bytes of F99')
    expect(existsSync(join(filesDir(), '99.missing'))).toBe(false)
    expect(readFileSync(outsideFile, 'utf8')).toBe('OUTSIDE-BYTES')
  })

  test('a regular file keeps the f12 fast path (no download, the stale reason removed)', async () => {
    mkdirSync(filesDir(), { recursive: true, mode: 0o700 })
    writeFileSync(join(filesDir(), '89.oga'), 'old bytes', { mode: 0o600 })
    writeFileSync(join(filesDir(), '89.missing'), RECEIPT, { mode: 0o600 })
    const d = fakeDownload()
    const k = createKeeper({ download: d.download, log: l => logs.push(l) })
    expect(await k.keep(archive, MAXIM, 89, 'F89')).toBe(join(filesDir(), '89.oga'))
    expect(d.calls).toEqual([])
    expect(existsSync(join(filesDir(), '89.missing'))).toBe(false)
  })
})

// ── group archive complete (spec sam-data dev/analysis/2026-12-28-group-archive-complete-spec.md P3; AC 10, 11) ──
describe('group files: the start-up pass and the hourly retry', () => {
  const NOW = new Date('2026-10-29T06:00:00Z')
  const files = (chat = GROUP) => join(archiveChatDir(archive, chat), 'files')
  const row = (msg_id: number, extra: Record<string, unknown> = {}, ts = '2026-10-29T05:00:00.000Z') =>
    appendArchive(archive, { ts, chat_id: GROUP, msg_id, sender_id: OWNER, senderName: 'o', kind: 'photo', text: '(photo)', file_id: `F${msg_id}`, ...extra })
  const receipt = (msg_id: number, cls: string) => {
    mkdirSync(files(), { recursive: true, mode: 0o700 })
    writeFileSync(join(files(), `${msg_id}.missing`), JSON.stringify({ ts: '2026-10-29T05:00:00.000Z', error_class: cls }) + '\n')
  }
  const deps = (d: ReturnType<typeof fakeDownload>) => ({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l),
    now: () => NOW, keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })

  test('start-up pass: an old row of his own group photo gets its file; an out line with a no_file_path receipt too; too_big is not asked', async () => {
    row(1, {}, '2026-10-01T05:00:00.000Z')
    appendOut(archive, { ts: '2026-10-28T05:00:00.000Z', chat_id: GROUP, msg_id: 2, direction: 'out', via: 'bot', kind: 'document', text: 'd', file_id: 'F2' })
    receipt(2, 'no_file_path')
    row(3, {}, '2026-10-28T06:00:00.000Z')
    receipt(3, 'too_big')
    const d = fakeDownload()
    const r = await catchUp(deps(d))
    expect([...d.calls].sort()).toEqual(['F1', 'F2'])
    expect(r.kept).toBe(2)
    expect(readdirSync(files()).sort()).toEqual(['1.oga', '2.oga', '3.missing'])
  })

  test('hourly: a failed file of the last 24 h is tried again and its receipt goes; older ones and too_big are left', async () => {
    row(4)
    receipt(4, 'getfile_http_502')
    row(5, {}, '2026-10-28T05:00:00.000Z') // 25 h old: the start-up pass's
    receipt(5, 'no_file_path')
    row(6)
    receipt(6, 'too_big')
    row(7) // no receipt: not this pass's
    const d = fakeDownload()
    const r = await retryMissing(deps(d))
    expect(d.calls).toEqual(['F4'])
    expect(r).toEqual({ kept: 1, failed: 0 })
    expect(readdirSync(files()).sort()).toEqual(['4.oga', '5.missing', '6.missing'])
    expect(logs.join('')).toContain('hourly file retry: kept 1, not kept 0')
  })

  test('hourly: with no receipt to retry no month file is read and nothing is logged', async () => {
    row(8)
    receipt(9, 'too_big')
    const month = join(archiveChatDir(archive, GROUP), '2026-10.jsonl')
    chmodSync(month, 0o000) // reading it would throw, and the pass logs what it throws
    try {
      const d = fakeDownload()
      expect(await retryMissing(deps(d))).toEqual({ kept: 0, failed: 0 })
      expect(d.calls).toEqual([])
      expect(logs).toEqual([])
    } finally {
      chmodSync(month, 0o600)
    }
  })
})

// ── group archive complete (spec sam-data dev/analysis/2026-12-28-group-archive-complete-spec.md P3; AC 10, 11) ──
describe('group files: the start-up pass and the hourly retry', () => {
  const NOW = new Date('2026-10-29T06:00:00Z')
  const files = () => join(archiveChatDir(archive, GROUP), 'files')
  const row = (msg_id: number, ts = '2026-10-29T05:00:00.000Z') =>
    appendArchive(archive, { ts, chat_id: GROUP, msg_id, sender_id: OWNER, senderName: 'o', kind: 'photo', text: '(photo)', file_id: `F${msg_id}` })
  const receipt = (msg_id: number, cls: string) => {
    mkdirSync(files(), { recursive: true, mode: 0o700 })
    writeFileSync(join(files(), `${msg_id}.missing`), JSON.stringify({ ts: '2026-10-29T05:00:00.000Z', error_class: cls }) + '\n')
  }
  const deps = (d: ReturnType<typeof fakeDownload>) => ({ archiveRoot: archive, ownerId: OWNER, drafts: () => ({}), log: (l: string) => logs.push(l),
    now: () => NOW, keeper: createKeeper({ download: d.download, log: l => logs.push(l) }) })

  test('start-up pass: an old row of his own group photo gets its file; an out line with a no_file_path receipt too; too_big is not asked', async () => {
    row(1, '2026-10-01T05:00:00.000Z')
    appendOut(archive, { ts: '2026-10-28T05:00:00.000Z', chat_id: GROUP, msg_id: 2, direction: 'out', via: 'bot', kind: 'document', text: 'd', file_id: 'F2' })
    receipt(2, 'no_file_path')
    row(3, '2026-10-28T06:00:00.000Z')
    receipt(3, 'too_big')
    const d = fakeDownload()
    const r = await catchUp(deps(d))
    expect([...d.calls].sort()).toEqual(['F1', 'F2'])
    expect(r.kept).toBe(2)
    expect(readdirSync(files()).sort()).toEqual(['1.oga', '2.oga', '3.missing'])
  })

  test('hourly: a failed file of the last 24 h is tried again and its receipt goes; older ones and too_big are left', async () => {
    row(4)
    receipt(4, 'getfile_http_502')
    row(5, '2026-10-28T05:00:00.000Z') // 25 h old: the start-up pass's
    receipt(5, 'no_file_path')
    row(6)
    receipt(6, 'too_big')
    row(7) // no receipt: not this pass's
    const d = fakeDownload()
    const r = await retryMissing(deps(d))
    expect(d.calls).toEqual(['F4'])
    expect(r).toEqual({ kept: 1, failed: 0 })
    expect(readdirSync(files()).sort()).toEqual(['4.oga', '5.missing', '6.missing'])
    expect(logs.join('')).toContain('hourly file retry: kept 1, not kept 0')
  })

  test('hourly: with no receipt to retry no month file is read and nothing is logged', async () => {
    row(8)
    receipt(9, 'too_big')
    const month = join(archiveChatDir(archive, GROUP), '2026-10.jsonl')
    chmodSync(month, 0o000) // reading it would throw, and the pass logs what it throws
    try {
      const d = fakeDownload()
      expect(await retryMissing(deps(d))).toEqual({ kept: 0, failed: 0 })
      expect(d.calls).toEqual([])
      expect(logs).toEqual([])
    } finally {
      chmodSync(month, 0o600)
    }
  })
})
