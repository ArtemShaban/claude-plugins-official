// chat-store.ts — D-883: the chat store keeps BOTH sides and the files.
// Spec: sam-data dev/analysis/2026-10-29-d883-store-timeline-door-spec.md §2.A, §5.
// Owner (tg 39044): «надо хранить все входящие и исходящие».
//
// 1. Our sends. One grammY transformer on bot.api (ctx.api inherits it): after a
//    SUCCESSFUL send*/edit call whose result is a message, one out line goes to
//    <root>/<chat>/<YYYY-MM>.out.jsonl — root = state/tg-business when the payload
//    has business_connection_id (the secretary), else state/tg-archive. A sibling
//    file: every reader of the exact `YYYY-MM.jsonl` names sees no change. The
//    result is returned unchanged; a write failure is one stderr line (his
//    channel: fail-open, dev-rules §6). Text passes redactInvites (the secretary
//    store's own redactor). Every out call, archived or not, also leaves one
//    value-free line in the sent log (§1b, D-1191).
//    A send* whose outcome is UNKNOWN (HTTP 5xx, a network error, a timeout: Telegram often creates the
//    message anyway) leaves one line in the sibling <chat>/<YYYY-MM>.unconfirmed.jsonl (§1c; an album: one
//    line per picture), and the reply tool's photo is copied beside it, into <chat>/files/unconfirmed-<ts digits>.<ext>.
// 2. Kept files. keep() saves a Telegram file to <root>/<chat>/files/<msg_id>.<ext>
//    (idempotent, ≤ 20 MB, tmp + rename, 0600). Never throws.
// 3. Start-up catch-up: kept files for stored lines (in and out) of the last 90 days, and one
//    `backfilled` out line per secretary draft that was sent before this module.
//    Hourly (retryMissing): the failed files of the last 24 h.
//
// Pure fs + injected effects (the Bot API download is server.ts's), so it is unit-testable.

import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { basename, extname, join } from 'path'
import { randomBytes } from 'crypto'
import type { Transformer } from 'grammy'
import { archiveChatDir, ensureChatDir, outFilePath, type ArchiveLine } from './tg-archive'
import { labelOf, redactInvites, type BusinessMessage, type Draft } from './secretary'
import { createStateLineWriter } from './state-line'
import type { ChatClass } from './dropped-log'

export const KEEP_MAX_BYTES = 20 * 1024 * 1024
export const CATCH_UP_DAYS = 90

/** One message we sent (spec §5). */
export type OutLine = {
  ts: string
  chat_id: string
  msg_id: number
  direction: 'out'
  via: 'secretary' | 'bot'
  kind: string
  text: string
  file_id?: string
  /** Set on an edit: the message that was edited. */
  of_msg_id?: number
  backfilled?: true
  /** Forum topic of the sent message (its message_thread_id), so a topic read includes our replies (team spec §2.6). */
  thread_id?: number
}

/** `{ts, component, error_class, action_taken}` (dev-rules §5). Only a closed class — never the error text (it can hold the token's URL). */
export function storeErrorLine(component: string, err: unknown, action: string, now: Date = new Date()): string {
  return JSON.stringify({ ts: now.toISOString(), component, error_class: errorClassOf(err), action_taken: action }) + '\n'
}

/** The closed error class of storeErrorLine: a short code, else a short name, else 'unknown'. */
export function errorClassOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  const name = (err as { name?: unknown } | null)?.name
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)
    ? code
    : typeof name === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(name)
      ? name
      : 'unknown'
}

// ── 1. our sends ─────────────────────────────────────────────────────────

/** send* (not sendChatAction) and the two text edits. */
export function isOutMethod(method: string): boolean {
  return (method.startsWith('send') && method !== 'sendChatAction') || method === 'editMessageText' || method === 'editMessageCaption'
}

type Msg = BusinessMessage & { edit_date?: number; message_thread_id?: number }

function isMessage(r: unknown): r is Msg {
  const m = r as Msg | null
  return m != null && typeof m === 'object' && typeof m.message_id === 'number' && m.chat != null && typeof m.date === 'number'
}

/**
 * A rich message (sendRichMessage, or editMessageText with `rich_message`; Bot API 10.1) comes back with
 * `rich_message` blocks and no text, which labelOf calls «(unsupported message)». Its archive text is what the agent wrote (remembered below), else the html we sent
 * (tables spec 2026-12-09 §2 item 5): the label of the rich call, or undefined for every other call.
 */
function richSendLabel(method: string, payload: unknown): { kind: string; text: string } | undefined {
  if (method !== 'sendRichMessage' && method !== 'editMessageText') return undefined
  const rich = (payload as { rich_message?: { html?: unknown } } | null)?.rich_message
  const html = rich?.html
  if (typeof html !== 'string') return undefined
  return { kind: 'text', text: richOriginal.get(rich as object) ?? html }
}

/**
 * The reply tool sends OUR html (markdownToTelegramHtml rich mode); the archive keeps what the agent wrote.
 * Keyed by the very `rich_message` object handed to the API call (grammY passes it through to this transformer).
 */
const richOriginal = new WeakMap<object, string>()
export function rememberRichOriginal(richMessage: object, original: string): void {
  richOriginal.set(richMessage, original)
}

/** The out lines of one successful call (several for sendMediaGroup, none for a non-message result). */
export function outLinesFor(method: string, payload: unknown, result: unknown, now: Date): { business: boolean; line: OutLine; chatType?: string }[] {
  if (!isOutMethod(method)) return []
  const business = (payload as { business_connection_id?: unknown } | null)?.business_connection_id != null
  const edit = method.startsWith('edit')
  const msgs = (Array.isArray(result) ? result : [result]).filter(isMessage)
  const rich = richSendLabel(method, payload)
  return msgs.map(m => {
    const label = rich ?? labelOf(m)
    const secs = edit ? m.edit_date : m.date
    const line: OutLine = {
      ts: typeof secs === 'number' && secs > 0 ? new Date(secs * 1000).toISOString() : now.toISOString(),
      chat_id: String(m.chat.id),
      msg_id: m.message_id,
      direction: 'out',
      via: business ? 'secretary' : 'bot',
      kind: label.kind,
      text: redactInvites(label.text),
      ...(label.file_id ? { file_id: label.file_id } : {}),
      ...(edit ? { of_msg_id: m.message_id } : {}),
      ...(Number.isInteger(m.message_thread_id) ? { thread_id: m.message_thread_id } : {}),
    }
    const chatType = (m.chat as { type?: unknown }).type
    return { business, line, ...(typeof chatType === 'string' ? { chatType } : {}) }
  })
}

/** Append one line to a chat's store file (0700 dirs, 0600 file). Throws on a real fs failure. */
function appendChatLine(root: string, chatId: string, file: string, line: object): void {
  ensureChatDir(root, chatId)
  appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 })
}

/** Append one out line. Throws on a real fs failure. */
export function appendOut(root: string, line: OutLine): void {
  appendChatLine(root, line.chat_id, outFilePath(root, line.chat_id, line.ts), line)
}

// ── 1b. the sent log (D-1191 A1) ─────────────────────────────────────────
// One value-free line per message an out call produced (or one msg_id:null line when the call threw or
// returned ok:false), archived or not: <TELEGRAM_STATE_DIR>/sent-YYYY-MM.log (UTC month), JSONL, 0600,
// append-only, next to D-1178's dropped.log. Purpose: the next tg-id-gap hole tells «the plugin sent it,
// and why it is not in the archive» apart from «not the plugin». Never text, never a chat id; `pid` ties
// a line to one plugin instance (holes fell at restart moments). Fail-open: a write error is one stderr
// line per failure streak (state-line.ts), the send is never affected (dev-rules §6).

export type SentChatClass = ChatClass | 'secretary'
export type SentLine = { ts: string; pid: number; method: string; msg_id: number | null; chat_class: SentChatClass; outcome: string }

export function sentLogPath(stateDir: string, now: Date): string {
  return join(stateDir, `sent-${now.toISOString().slice(0, 7)}.log`)
}

export type SentLogDeps = {
  dir: string
  /** chat id + chat type (undefined when the call failed: only the payload's chat_id is known). */
  chatClass: (chatId: string, chatType: string | undefined) => SentChatClass
}

function createSentLog(deps: SentLogDeps, log: (line: string) => void): (rec: Omit<SentLine, 'ts' | 'pid' | 'chat_class'> & { now: Date; chatId: string; chatType?: string; business: boolean }) => void {
  let writer: { path: string; write: (text: string) => void } | undefined
  return rec => {
    try {
      let chatClass: SentChatClass = 'other'
      if (rec.business) chatClass = 'secretary'
      else {
        try { chatClass = deps.chatClass(rec.chatId, rec.chatType) } catch {}
      }
      const path = sentLogPath(deps.dir, rec.now)
      if (writer?.path !== path) writer = { path, write: createStateLineWriter({ file: path, goesOn: 'the send is unaffected', log }) }
      const line: SentLine = { ts: rec.now.toISOString(), pid: process.pid, method: rec.method, msg_id: rec.msg_id, chat_class: chatClass, outcome: rec.outcome }
      writer.write(JSON.stringify(line) + '\n')
    } catch {}
  }
}

// ── 1c. unconfirmed sends (store-completeness, 08.12) ────────────────────
// Spec: sam-data dev/analysis/2026-12-08-store-completeness-flap-architect.md §2, §5. Owner (tg 39044):
// «надо хранить все входящие и исходящие!!!»; (tg 56945) «реально теряются … пофиксить так чтобы не терялись».
// A send* answered by HTTP 5xx, or ending in a network error or a timeout, may still have created the
// message. One line goes to <root>/<chat>/<YYYY-MM>.unconfirmed.jsonl (month of the attempt start): the
// out line's label builder, membership (D-520), redaction, dirs and 0600 — minus msg_id / file_id (not
// known), plus outcome:"unknown" and error_class. 4xx (incl. 429), could-not-connect and edits (an edit
// never creates a message id) write nothing. The caller still gets the same error / response.

export type UnconfirmedLine = {
  ts: string
  chat_id: string
  direction: 'out'
  via: 'secretary' | 'bot'
  outcome: 'unknown'
  /** Closed: http_<3 digits> | net_<Name≤32> | timeout (spec §5; curl_<n> is the core senders'). */
  error_class: string
  kind: string
  text: string
}

export function unconfirmedFilePath(root: string, chatId: string, ts: string): string {
  return join(archiveChatDir(root, chatId), `${ts.slice(0, 7)}.unconfirmed.jsonl`)
}

// The request never left this host (curl rc 6/7 in the core senders): Telegram cannot have created anything.
const CONNECT_FAILED = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND'])

/** grammY wraps a fetch failure in HttpError(.error = the cause); its timeout is a plain Error «Request to 'm' timed out after N seconds». */
function causeOf(err: unknown): unknown {
  const inner = (err as { error?: unknown } | null)?.error
  return inner ?? err
}

const isServerError = (code: unknown): boolean => Number.isInteger(code) && (code as number) >= 500 && (code as number) <= 599

/**
 * THE rule (spec sam-data dev/analysis/2026-12-23-tg-504-resend-spec.md §2.1): may Telegram have carried this failed
 * call out all the same? Yes for HTTP 5xx, a network error, a timeout; no for any 4xx (429 too), «could not connect»
 * and an error of our own code, which is thrown before the request. The transformer below writes an unconfirmed line,
 * and the reply tool does not send a second time, exactly when this is true. Reads grammY's two error shapes by name.
 */
export function isUnknownOutcome(err: unknown): boolean {
  const e = err as { name?: unknown; error_code?: unknown } | null | undefined
  if (e?.name === 'GrammyError') return isServerError(e.error_code)
  return e?.name === 'HttpError' && !CONNECT_FAILED.has(errorClassOf(causeOf(err)))
}

export function unconfirmedErrorClass(err: unknown): string {
  const cause = causeOf(err) as { name?: unknown; message?: unknown } | null
  if (cause?.name === 'TimeoutError') return 'timeout'
  if (typeof cause?.message === 'string' && /^Request to '\w+' timed out after /.test(cause.message)) return 'timeout'
  return `net_${errorClassOf(cause)}`
}

// send<Method> → the message field it would have created, so labelOf (the out line's builder) labels it.
const SEND_FIELD: Record<string, string> = {
  sendPhoto: 'photo', sendDocument: 'document', sendVoice: 'voice', sendAudio: 'audio',
  sendVideo: 'video', sendVideoNote: 'video_note', sendSticker: 'sticker',
  sendAnimation: 'document', // an animation comes back with `document` beside it
}

/** The unconfirmed line of a failed send; undefined when the payload names no chat. */
export function unconfirmedLineFor(method: string, payload: unknown, start: Date, errorClass: string): { business: boolean; line: UnconfirmedLine } | undefined {
  const p = (payload ?? {}) as { chat_id?: unknown; business_connection_id?: unknown; text?: unknown; caption?: unknown }
  if (p.chat_id == null) return undefined
  const caption = typeof p.caption === 'string' ? p.caption : undefined
  const field = SEND_FIELD[method]
  const asMessage = (method === 'sendMessage'
    ? { text: typeof p.text === 'string' ? p.text : '' }
    : field === 'photo' ? { photo: [{}], caption }
    : field ? { [field]: {}, caption }
    : {}) as unknown as BusinessMessage
  const label = richSendLabel(method, payload) ?? labelOf(asMessage)
  const business = p.business_connection_id != null
  return {
    business,
    line: {
      ts: start.toISOString(),
      chat_id: String(p.chat_id),
      direction: 'out',
      via: business ? 'secretary' : 'bot',
      outcome: 'unknown',
      error_class: errorClass,
      kind: label.kind,
      text: redactInvites(label.text),
    },
  }
}

/**
 * The local file of a photo the reply tool is about to send, keyed by the very InputFile handed to sendPhoto or
 * sendMediaGroup (as richOriginal above), so the photo of an unconfirmed send can be kept: Telegram gave no file_id to download it by.
 * Owner (tg 59829): «2 -ок» to «сохраняю и фото. Для архива, не для дублей».
 */
const photoSource = new WeakMap<object, string>()
export function rememberPhotoSource(photo: object, path: string): void {
  photoSource.set(photo, path)
}

/** Never starts with a message id, so the readers of `<msg_id>.<ext>` do not take it for a confirmed file. */
export function unconfirmedPhotoName(ts: string, source: string): string {
  return `unconfirmed-${ts.replace(/\D/g, '')}.${safeExt(extname(source))}`
}

/**
 * The sends one failed call stands for: an album (the reply tool sends albums of photos only) = one sendPhoto per
 * picture, since each would have its own message id; the start of picture N is N ms later, so that the kept files,
 * named by their line's ts, stay apart. Any other call = itself.
 */
function singleSends(method: string, payload: unknown, start: Date): { method: string; payload: unknown; start: Date }[] {
  const media = method === 'sendMediaGroup' ? (payload as { media?: unknown } | null)?.media : undefined
  if (!Array.isArray(media)) return [{ method, payload, start }]
  return media.map((item: { media?: unknown; caption?: unknown }, i) => ({
    method: 'sendPhoto',
    payload: { ...(payload as object), photo: item?.media, caption: item?.caption },
    start: new Date(start.getTime() + i),
  }))
}

export type OutStoreDeps = {
  /** undefined → that store is off (no sam-data folder). */
  roots: { archive?: string; business?: string }
  /** D-1191 A1: absent → no sent log. */
  sentLog?: SentLogDeps
  log: (line: string) => void
  now?: () => Date
  /** An out line that carries a file (our photo / document / voice bubble). Must not throw. */
  onFile?: (root: string, line: OutLine) => void
  /**
   * tg-archive keeps only allowed people and groups (D-520, the ONE allowlist in server.ts):
   * a send to any other chat (the pairing reply to a stranger) writes nothing. Absent → all.
   */
  archiveAllows?: (chatId: string) => boolean
}

export function createOutStore(deps: OutStoreDeps): { transformer: Transformer } {
  const now = deps.now ?? (() => new Date())
  const storeError = (err: unknown, what: string) => {
    try { deps.log(storeErrorLine('tg-out-store', err, `${what}; the send itself is unaffected`, now())) } catch {}
  }
  const sent = deps.sentLog ? createSentLog(deps.sentLog, deps.log) : undefined
  // A failed call: only the payload is known (its chat_id; a business send by business_connection_id).
  const sentFailed = (method: string, payload: unknown, outcome: string) => {
    if (!sent) return
    const p = payload as { chat_id?: unknown; business_connection_id?: unknown } | null
    sent({ now: now(), method, msg_id: null, outcome, chatId: String(p?.chat_id ?? ''), business: p?.business_connection_id != null })
  }
  // §1c: one unconfirmed line for a send* with an unknown outcome, one per picture of an album. Never throws (his
  // channel: fail-open).
  const storeUnconfirmed = (method: string, payload: unknown, start: Date, errorClass: string) => {
    for (const s of singleSends(method, payload, start)) storeUnconfirmedOne(s.method, s.payload, s.start, errorClass)
  }
  const storeUnconfirmedOne = (method: string, payload: unknown, start: Date, errorClass: string) => {
    try {
      if (!method.startsWith('send')) return
      const u = unconfirmedLineFor(method, payload, start, errorClass)
      if (!u) return
      const root = u.business ? deps.roots.business : deps.roots.archive
      if (!root) return
      if (!u.business && deps.archiveAllows && !deps.archiveAllows(u.line.chat_id)) return
      appendChatLine(root, u.line.chat_id, unconfirmedFilePath(root, u.line.chat_id, u.line.ts), u.line)
      const photo = method === 'sendPhoto' ? (payload as { photo?: unknown } | null)?.photo : undefined
      const source = typeof photo === 'object' && photo !== null ? photoSource.get(photo) : undefined
      if (source === undefined) return
      try {
        writeKept(privateFilesDir(root, u.line.chat_id), unconfirmedPhotoName(u.line.ts, source), readFileSync(source))
      } catch (err) {
        storeError(err, 'photo of an unconfirmed send not kept, its line is')
      }
    } catch (err) {
      storeError(err, `unconfirmed line not written (${method})`)
    }
  }
  const transformer: Transformer = async (prev, method, payload, signal) => {
    const out = isOutMethod(method)
    const start = out ? now() : undefined
    let res: Awaited<ReturnType<typeof prev>>
    try {
      res = await prev(method, payload, signal)
    } catch (err) {
      if (out) {
        sentFailed(method, payload, `call-failed:${errorClassOf(err)}`)
        if (isUnknownOutcome(err)) storeUnconfirmed(method, payload, start!, unconfirmedErrorClass(err))
      }
      throw err
    }
    if (!out) return res
    if (!(res as { ok?: unknown })?.ok) {
      const code = (res as { error_code?: unknown })?.error_code
      sentFailed(method, payload, `not-ok:${Number.isInteger(code) ? code : 'unknown'}`)
      if (isServerError(code)) storeUnconfirmed(method, payload, start!, `http_${code}`)
      return res
    }
    let lines: ReturnType<typeof outLinesFor> = []
    try {
      lines = outLinesFor(method, payload, (res as { result?: unknown }).result, now())
    } catch (err) {
      storeError(err, `out line not written (${method})`)
    }
    for (const { business, line, chatType } of lines) {
      let outcome = 'archived'
      const root = business ? deps.roots.business : deps.roots.archive
      try {
        if (!root) outcome = 'not-archived:store-off'
        else if (!business && deps.archiveAllows && !deps.archiveAllows(line.chat_id)) outcome = 'not-archived:not-allowed'
        else appendOut(root, line)
      } catch (err) {
        outcome = `not-archived:write-error:${errorClassOf(err)}`
        storeError(err, `out line not written (${method})`)
      }
      if (outcome === 'archived' && line.file_id) {
        try { deps.onFile?.(root!, line) } catch (err) { storeError(err, `file of an out line not kept (${method})`) }
      }
      sent?.({ now: now(), method, msg_id: line.msg_id, outcome, chatId: line.chat_id, chatType, business })
    }
    return res
  }
  return { transformer }
}

// ── 2. kept files ────────────────────────────────────────────────────────

export type FetchedFile = { bytes: Uint8Array; ext: string }
/** What the Bot API download returns: the bytes, 'too_big' (> 20 MB), or undefined (no file path). */
export type Download = (fileId: string) => Promise<FetchedFile | 'too_big' | undefined>

export function keptFilesDir(root: string, chatId: string): string {
  return join(archiveChatDir(root, chatId), 'files')
}

/**
 * The kept file of this message, if any (`<msg_id>.<ext>`): a regular file (never a link, FIFO or directory, r2 n2) in
 * real store directories. Never the `<msg_id>.missing` reason file. An unsafe store path = not kept.
 */
export function keptFilePath(root: string, chatId: string, msgId: number): string | undefined {
  const dir = keptFilesDir(root, chatId)
  let names: string[]
  try {
    for (const d of [root, archiveChatDir(root, chatId), dir]) realDir(d)
    names = readdirSync(dir).sort()
  } catch {
    return undefined // absent, or not a real directory: nothing kept there that can be trusted
  }
  for (const n of names) {
    if (!n.startsWith(`${msgId}.`) || n === missingFileName(msgId)) continue
    const p = join(dir, n)
    if (lstatSync(p).isFile()) return p
  }
  return undefined
}

/**
 * archive-store-fixes §2.C (owner tg 39044): a file that was not kept leaves a durable named reason,
 * `files/<msg_id>.missing` = one JSON line `{ts, error_class}` — `too_big`, `no_file_path`, or the
 * closed class of storeErrorLine. stderr alone was persisted nowhere (video 41167). keptFilePath never
 * returns it, so catch-up still retries the row; a later success removes it.
 */
export function missingFileName(msgId: number): string {
  return `${msgId}.missing`
}


/**
 * The store's one safe-path rule (= core tools/lib/store_paths.py `real_dir`; r1 f14, r2 f14/n2): `path` is a real
 * directory — lstat, so never a link or a file. create → mkdir 0700 when absent (a concurrent EEXIST is fine);
 * priv → chmod 0700. Anything else throws `unsafe_path` (a closed class for storeErrorLine).
 */
export function realDir(path: string, opts: { create?: boolean; priv?: boolean } = {}): string {
  if (opts.create) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
    }
  }
  if (!lstatSync(path).isDirectory()) throw Object.assign(new Error('unsafe store path'), { code: 'unsafe_path' })
  if (opts.priv) chmodSync(path, 0o700)
  return path
}

/**
 * The `files` dir every kept file and reason file is written to: the store root (r2 f14: the root itself too),
 * the chat dir and `files` — each a real directory, forced to 0700, before anything is created inside. Anything
 * else throws `unsafe_path`: nothing is created outside the store.
 */
export function privateFilesDir(root: string, chatId: string): string {
  if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 })
  realDir(root, { priv: true })
  realDir(archiveChatDir(root, chatId), { create: true, priv: true })
  const files = realDir(keptFilesDir(root, chatId), { create: true, priv: true })
  ensureChatDir(root, chatId) // the root's .gitignore, as every store writer
  return files
}

/** A file extension (with or without its dot) as letters and digits only. */
function safeExt(ext: string): string {
  return ext.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'bin'
}

/** Bytes → <dir>/<name>, 0600, tmp + rename. `dir` = privateFilesDir's result. Throws on a real fs failure. */
function writeKept(dir: string, name: string, bytes: Uint8Array): string {
  const final = join(dir, name)
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, final)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
  return final
}

/** His own voice and photo in his DM with the bot: delivery already keeps them (inbox + owner-log-media, D-197). In a
 *  group they are kept like everybody's (tg 65768). */
export function isOwnDeliveredMedia(kind: string, senderId: string, ownerId: string | undefined, chatId: string): boolean {
  return ownerId != null && senderId === ownerId && chatId === ownerId && (kind === 'voice' || kind === 'photo')
}

export type Keeper = {
  /** Path of the kept file, or undefined (too big / no file / failure — one stderr line). Never throws. */
  keep(root: string, chatId: string, msgId: number, fileId: string, sizeHint?: number): Promise<string | undefined>
}

export function createKeeper(deps: { download: Download; log: (line: string) => void; maxBytes?: number; now?: () => Date }): Keeper {
  const max = deps.maxBytes ?? KEEP_MAX_BYTES
  const now = deps.now ?? (() => new Date())
  const inFlight = new Map<string, Promise<string | undefined>>()
  const fail = (err: unknown, action: string) => {
    try { deps.log(storeErrorLine('tg-keep-file', err, action, now())) } catch {}
  }
  /** The durable reason (§2.C). Never throws: a failure here is one more stderr line. */
  const markMissing = (root: string, chatId: string, msgId: number, errorClass: string): boolean => {
    try {
      const dir = privateFilesDir(root, chatId)
      const tmp = join(dir, `.${msgId}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
      writeFileSync(tmp, JSON.stringify({ ts: now().toISOString(), error_class: errorClass }) + '\n', { mode: 0o600, flag: 'wx' })
      renameSync(tmp, join(dir, missingFileName(msgId)))
      return true
    } catch (err) {
      fail(err, `file of msg ${msgId} not kept; reason file not written`)
      return false
    }
  }

  /** r1 f12: bytes are kept → no reason file may stay. A failed removal is loud; the bytes stay either way. */
  const clearMissing = (root: string, chatId: string, msgId: number) => {
    try {
      unlinkSync(join(keptFilesDir(root, chatId), missingFileName(msgId)))
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') fail(err, `stale reason file of msg ${msgId} not removed; the kept file stays`)
    }
  }

  async function run(root: string, chatId: string, msgId: number, fileId: string, sizeHint?: number): Promise<string | undefined> {
    try {
      const have = keptFilePath(root, chatId, msgId)
      if (have) {
        clearMissing(root, chatId, msgId)
        return have
      }
      const tooBig = { code: 'too_big' }
      if (sizeHint != null && sizeHint > max) {
        fail(tooBig, `file of msg ${msgId} not kept (> 20 MB)`)
        markMissing(root, chatId, msgId, 'too_big')
        return undefined
      }
      const got = await deps.download(fileId)
      if (got === undefined) {
        markMissing(root, chatId, msgId, 'no_file_path')
        return undefined
      }
      if (got === 'too_big' || got.bytes.length > max) {
        fail(tooBig, `file of msg ${msgId} not kept (> 20 MB)`)
        markMissing(root, chatId, msgId, 'too_big')
        return undefined
      }
      const dir = privateFilesDir(root, chatId) // r2 f14/n2: bytes only into real store dirs
      const final = writeKept(dir, `${msgId}.${safeExt(got.ext)}`, got.bytes)
      clearMissing(root, chatId, msgId) // a later success: bytes, no reason left
      return final
    } catch (err) {
      // rr4-1: one closed record per keep attempt — a failed receipt write has already logged its own.
      if (markMissing(root, chatId, msgId, errorClassOf(err))) fail(err, `file of msg ${msgId} not kept; delivery unaffected`)
      return undefined
    }
  }

  function keep(root: string, chatId: string, msgId: number, fileId: string, sizeHint?: number): Promise<string | undefined> {
    const key = `${root}\u0000${chatId}\u0000${msgId}`
    const running = inFlight.get(key)
    if (running) return running
    const p = run(root, chatId, msgId, fileId, sizeHint).finally(() => inFlight.delete(key))
    inFlight.set(key, p)
    return p
  }

  return { keep }
}

// ── 3. start-up catch-up ─────────────────────────────────────────────────

function readJsonLines<T>(path: string): T[] {
  const out: T[] = []
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (!raw.trim()) continue
    try {
      out.push(JSON.parse(raw) as T)
    } catch {}
  }
  return out
}

function chatDirs(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(root, d.name))
}

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/
const OUT_FILE = /^\d{4}-\d{2}\.out\.jsonl$/

export type CatchUpDeps = {
  archiveRoot?: string
  businessRoot?: string
  ownerId: string | undefined
  /** The secretary's drafts (state.json); may throw — logged, the file part still runs. */
  drafts: () => Record<string, Draft>
  keeper: Keeper
  log: (line: string) => void
  now?: () => Date
  days?: number
}

/** One chat's files/ folder, listed once per pass: the msg ids that have bytes and those with a reason file. */
function filesIndex(root: string, chatId: string): { bytes: Set<number>; missing: Set<number> } {
  const bytes = new Set<number>()
  const missing = new Set<number>()
  try {
    const dir = keptFilesDir(root, chatId)
    for (const d of [root, archiveChatDir(root, chatId), dir]) realDir(d)
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const m = /^(\d+)\.(.+)$/.exec(e.name) // a tmp file starts with a dot
      if (m && e.isFile()) (m[2] === 'missing' ? missing : bytes).add(Number(m[1]))
    }
  } catch {} // absent, or not a real directory: nothing there
  return { bytes, missing }
}

/** `too_big` never changes: Telegram will not give that file, so no pass asks again. */
function isFinal(root: string, chatId: string, msgId: number): boolean {
  try {
    const path = join(keptFilesDir(root, chatId), missingFileName(msgId))
    return (JSON.parse(readFileSync(path, 'utf8')) as { error_class?: unknown }).error_class === 'too_big'
  } catch {
    return false
  }
}

/** The rows of a chat's month files (in and out) that name a file, not older than `cutoff`. */
function* fileRows(dir: string, cutoff: string): Generator<ArchiveLine> {
  const firstMonth = cutoff.slice(0, 7)
  for (const name of readdirSync(dir).filter(n => (MONTH_FILE.test(n) || OUT_FILE.test(n)) && n.slice(0, 7) >= firstMonth).sort()) {
    for (const l of readJsonLines<ArchiveLine>(join(dir, name))) {
      if (l.file_id && l.msg_id != null && typeof l.ts === 'string' && l.ts >= cutoff) yield l
    }
  }
}

export const RETRY_HOURS = 24

/**
 * Hourly, inside the plugin (tg 65780 «бот попробует ещё раз»): the files that failed, of messages younger than 24 h.
 * Only a chat with a reason file that is not final has its month files read. Older ones wait for the start-up pass.
 * Never throws.
 */
export async function retryMissing(
  deps: Pick<CatchUpDeps, 'archiveRoot' | 'businessRoot' | 'ownerId' | 'keeper' | 'log' | 'now'>,
): Promise<{ kept: number; failed: number }> {
  const now = deps.now ?? (() => new Date())
  const cutoff = new Date(now().getTime() - RETRY_HOURS * 3_600_000).toISOString()
  let kept = 0
  let failed = 0
  for (const [root, isArchive] of [[deps.archiveRoot, true], [deps.businessRoot, false]] as const) {
    if (!root) continue
    try {
      for (const dir of chatDirs(root)) {
        const chat = basename(dir)
        const wanted = new Set([...filesIndex(root, chat).missing].filter(id => !isFinal(root, chat, id)))
        if (!wanted.size) continue
        for (const l of fileRows(dir, cutoff)) {
          if (!wanted.has(l.msg_id!) || (isArchive && isOwnDeliveredMedia(l.kind, l.sender_id, deps.ownerId, l.chat_id))) continue
          wanted.delete(l.msg_id!)
          if (await deps.keeper.keep(root, l.chat_id, l.msg_id!, l.file_id!)) kept++
          else failed++
        }
      }
    } catch (err) {
      try { deps.log(storeErrorLine('tg-file-retry', err, 'hourly file retry stopped for this store', now())) } catch {}
    }
  }
  if (kept || failed) {
    try { deps.log(`telegram channel: hourly file retry: kept ${kept}, not kept ${failed}\n`) } catch {}
  }
  return { kept, failed }
}

/** One pass per plugin start; idempotent. Serial downloads. Never throws. */
export async function catchUp(deps: CatchUpDeps): Promise<{ kept: number; backfilled: number }> {
  const now = deps.now ?? (() => new Date())
  const cutoff = new Date(now().getTime() - (deps.days ?? CATCH_UP_DAYS) * 86_400_000).toISOString()
  let kept = 0
  let backfilled = 0
  const log = (err: unknown, action: string) => {
    try { deps.log(storeErrorLine('tg-store-catch-up', err, action, now())) } catch {}
  }

  for (const [root, isArchive] of [[deps.archiveRoot, true], [deps.businessRoot, false]] as const) {
    if (!root) continue
    try {
      // Each files/ folder is listed once, not once per row: a listing per row would freeze the channel for seconds.
      const index = new Map<string, ReturnType<typeof filesIndex>>()
      for (const dir of chatDirs(root)) {
        for (const l of fileRows(dir, cutoff)) {
          if (isArchive && isOwnDeliveredMedia(l.kind, l.sender_id, deps.ownerId, l.chat_id)) continue
          let files = index.get(l.chat_id)
          if (!files) index.set(l.chat_id, (files = filesIndex(root, l.chat_id)))
          const id = l.msg_id!
          if (files.bytes.has(id)) {
            // r1 f12: bytes next to a stale reason file → keep()'s fast path removes it (no download, not counted)
            if (files.missing.delete(id)) await deps.keeper.keep(root, l.chat_id, id, l.file_id!)
            continue
          }
          if (files.missing.has(id) && isFinal(root, l.chat_id, id)) continue
          if (await deps.keeper.keep(root, l.chat_id, id, l.file_id!)) {
            kept++
            files.bytes.add(id)
            files.missing.delete(id)
          }
        }
      }
    } catch (err) {
      log(err, 'kept-file catch-up stopped for this store')
    }
  }

  if (deps.businessRoot) {
    try {
      const drafts = deps.drafts()
      const seen = new Map<string, Set<number>>()
      const sentIds = (chat: string): Set<number> => {
        let s = seen.get(chat)
        if (s) return s
        s = new Set()
        const dir = archiveChatDir(deps.businessRoot!, chat)
        if (existsSync(dir)) {
          for (const n of readdirSync(dir).filter(n => OUT_FILE.test(n))) {
            for (const l of readJsonLines<OutLine>(join(dir, n))) if (typeof l.msg_id === 'number') s.add(l.msg_id)
          }
        }
        seen.set(chat, s)
        return s
      }
      for (const d of Object.values(drafts)) {
        if (d?.status !== 'sent' || typeof d.sent_msg_id !== 'number' || !d.chat_id) continue
        const ts = d.approval?.at ?? d.created
        if (typeof ts !== 'string' || !/^\d{4}-\d{2}/.test(ts)) continue
        const ids = sentIds(String(d.chat_id))
        if (ids.has(d.sent_msg_id)) continue
        appendOut(deps.businessRoot, {
          ts,
          chat_id: String(d.chat_id),
          msg_id: d.sent_msg_id,
          direction: 'out',
          via: 'secretary',
          kind: 'text',
          text: redactInvites(d.text ?? ''),
          backfilled: true,
        })
        ids.add(d.sent_msg_id)
        backfilled++
      }
    } catch (err) {
      log(err, 'secretary sends not backfilled')
    }
  }
  return { kept, backfilled }
}
