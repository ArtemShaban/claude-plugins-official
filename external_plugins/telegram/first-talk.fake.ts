/**
 * A fake Telegram for the first talk (first-talk.ts): the module runs for real, in a throw-away HOME, against an
 * in-memory chat. Used by first-talk.test.ts and by the replay tool (first-talk.replay.ts). No network, no token.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { GrammyError, type Api } from 'grammy'
import { createFirstTalk, statePathOf, type TalkMessage, type TalkState } from './first-talk'

export const OWNER = '111111111'

export type Seen = { id: number; text: string; picture?: string; bold?: string; rows?: { text: string; data?: string; location?: boolean }[][]; field?: boolean; removesField?: boolean; at: number; deleted?: boolean }

export function refusal(code: number, description: string, parameters: Record<string, unknown> = {}): GrammyError {
  return new GrammyError(`Call failed (${code})`, { ok: false, error_code: code, description, parameters } as never, 'sendMessage', {})
}

export function fakeTelegram(firstName: string | undefined = 'Maya') {
  const seen: Seen[] = []
  const calls: string[] = []
  const f = {
    seen,
    calls,
    allowed: true,
    /** Errors to throw, one per send, before the sends succeed again. */
    failSends: [] as unknown[],
    failPhotos: [] as unknown[],
    nextId: 100,
    api: undefined as unknown as Api,
  }
  const put = (text: string, o: any, picture?: string) => {
    if (!f.allowed) throw refusal(403, "Forbidden: bot can't initiate conversation with a user")
    const err = f.failSends.shift()
    if (err) throw err
    const m = o?.reply_markup ?? {}
    const e = o?.entities?.[0]
    const row: Seen = {
      id: f.nextId++, text, at: Date.now(),
      ...(picture ? { picture } : {}),
      ...(e ? { bold: text.slice(e.offset, e.offset + e.length) } : {}),
      ...(m.inline_keyboard ? { rows: m.inline_keyboard.map((r: any[]) => r.map(b => ({ text: b.text, data: b.callback_data }))) } : {}),
      ...(m.keyboard ? { field: true, rows: m.keyboard.map((r: any[]) => r.map(b => ({ text: b.text, ...(b.request_location ? { location: true } : {}) }))) } : {}),
      ...(m.remove_keyboard ? { removesField: true } : {}),
    }
    seen.push(row)
    return { message_id: row.id }
  }
  f.api = {
    sendChatAction: async () => {
      calls.push('sendChatAction')
      if (!f.allowed) throw refusal(400, 'Bad Request: chat not found')
      return true
    },
    getChat: async () => {
      calls.push('getChat')
      return { id: Number(OWNER), type: 'private', first_name: firstName }
    },
    sendMessage: async (_c: string, text: string, o: any) => put(text, o),
    sendPhoto: async (_c: string, file: any, o: any) => {
      const err = f.failPhotos.shift()
      if (err) throw err
      return put(o.caption, o, String(file.filename ?? 'picture'))
    },
    deleteMessage: async (_c: string, id: number) => {
      const m = seen.find(x => x.id === id)
      if (m) m.deleted = true
      return true
    },
    editMessageReplyMarkup: async (_c: string, id: number, o: any) => {
      const m = seen.find(x => x.id === id)
      if (m) m.rows = o.reply_markup.inline_keyboard.map((r: any[]) => r.map(b => ({ text: b.text, data: b.callback_data })))
      return true
    },
  } as unknown as Api
  return f
}

/** A throw-away install: HOME with sam-data (config) and the skill folder's files under sam-core. */
export function fakeInstall(skillFiles: Record<string, string | Uint8Array>, lang = 'en', config: Record<string, unknown> = {}): { home: string; stateDir: string; data: string } {
  const home = mkdtempSync(join(tmpdir(), 'tg-first-talk-'))
  const base = join(home, 'Workspace', 'ClaudeProjects')
  const data = join(base, 'sam-data')
  const skill = join(base, 'sam-core', '.claude', 'skills', 'user-onboarding')
  const stateDir = join(home, 'state')
  for (const p of [data, join(skill, 'assets'), stateDir]) mkdirSync(p, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: OWNER, language: lang }, ...config }))
  for (const [n, body] of Object.entries(skillFiles)) writeFileSync(join(skill, n), body)
  return { home, stateDir, data }
}

export function runTalk(at: { home: string; stateDir: string }, tg: ReturnType<typeof fakeTelegram>, over: Record<string, unknown> = {}) {
  const events: { content: string; meta: Record<string, string> }[] = []
  const toasts: (string | undefined)[] = []
  const errors: string[] = []
  const talk = createFirstTalk({
    home: at.home, stateDir: at.stateDir, api: tg.api, ownerId: () => OWNER,
    notify: async (content, meta) => { events.push({ content, meta }) },
    log: l => { errors.push(l) },
    probeEveryMs: 10, probeSlowMs: 10, repeatAfterMs: 20, retryBaseMs: 1,
    ...over,
  })
  let msgId = 1000
  const say = (text: string, m: Partial<TalkMessage> = {}) =>
    talk.onMessage({ chatId: OWNER, fromId: OWNER, private: true, msgId: msgId++, kind: 'text', text, forwarded: false, firstName: 'Maya', ...m })
  const last = () => tg.seen.filter(m => !m.deleted && !m.removesField).at(-1)!
  const press = (key: string, p: { messageId?: number; fromId?: string; chatId?: string; chatType?: string; step?: string } = {}) => {
    const on = [...tg.seen].reverse().find(m => m.rows?.flat().some(b => b.data?.endsWith(`:${key}`) && (!p.step || b.data.startsWith(`ft:${p.step}:`))))
    const data = p.step ? `ft:${p.step}:${key}` : on?.rows!.flat().find(b => b.data?.endsWith(`:${key}`))!.data
    if (!data) throw new Error(`no button ${key} on screen`)
    return talk.onPress(
      { data, fromId: p.fromId ?? OWNER, chatId: p.chatId ?? p.fromId ?? OWNER, chatType: p.chatType ?? 'private', messageId: p.messageId ?? on?.id },
      async t => { toasts.push(t) },
    )
  }
  const state = (): TalkState => JSON.parse(readFileSync(statePathOf(at.home), 'utf8'))
  return { talk, events, toasts, errors, say, press, last, state }
}

export async function until(ok: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('waited too long')
    await new Promise(r => setTimeout(r, 5))
  }
}
