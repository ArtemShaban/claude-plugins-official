/**
 * A fake Telegram for the first talk (first-talk.ts): the module runs for real, in a throw-away HOME, against an
 * in-memory chat. Used by first-talk.test.ts and by the replay tool (first-talk.replay.ts). No network, no token.
 */
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { GrammyError, type Api } from 'grammy'
import { createFirstTalk, statePathOf, type TalkData, type TalkMessage, type TalkState } from './first-talk'

export const OWNER = '111111111'

export type Seen = { id: number; text: string; picture?: string; bold?: string; bolds?: string[]; rows?: { text: string; data?: string; location?: boolean }[][]; field?: boolean; removesField?: boolean; at: number; deleted?: boolean }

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
    /** What Telegram says to the probe while the bot may not write. */
    refuse: () => refusal(400, 'Bad Request: chat not found'),
    /** Slow Telegram: ms before a call lands; Infinity = it hangs until the caller gives up. */
    slow: {} as Record<string, number>,
    /** The bot's command list; undefined = none. */
    commands: undefined as unknown,
    failCommands: { set: undefined as unknown, delete: undefined as unknown },
    /** Errors to throw, one per send, before the sends succeed again. */
    failSends: [] as unknown[],
    failPhotos: [] as unknown[],
    /** What each picture was sent as: Telegram plays only an animation. Beside `seen`, which the replay prints. */
    media: [] as { type: string; file: string }[],
    nextId: 100,
    api: undefined as unknown as Api,
  }
  const lands = async (method: string, signal?: AbortSignal) => {
    const ms = f.slow[method]
    if (ms === Infinity) await new Promise((_, no) => signal?.addEventListener('abort', () => no(signal.reason)))
    else if (ms) await new Promise(r => setTimeout(r, ms))
  }
  const put = (text: string, o: any, picture?: string) => {
    if (!f.allowed) throw refusal(403, "Forbidden: bot can't initiate conversation with a user")
    const err = f.failSends.shift()
    if (err) throw err
    const m = o?.reply_markup ?? {}
    const [e, ...more] = o?.entities ?? []
    const row: Seen = {
      id: f.nextId++, text, at: Date.now(),
      ...(picture ? { picture } : {}),
      ...(e ? { bold: text.slice(e.offset, e.offset + e.length) } : {}),
      ...(more.length ? { bolds: [e, ...more].map(x => text.slice(x.offset, x.offset + x.length)) } : {}),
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
      if (!f.allowed) throw f.refuse()
      return true
    },
    getChat: async () => {
      calls.push('getChat')
      return { id: Number(OWNER), type: 'private', first_name: firstName }
    },
    sendMessage: async (_c: string, text: string, o: any) => {
      await lands('sendMessage')
      return put(text, o)
    },
    // The message becomes what this call says, buttons included, at the moment it lands.
    editMessageMedia: async (_c: string, id: number, media: any, o: any, signal?: AbortSignal) => {
      calls.push('editMessageMedia')
      f.media.push({ type: media.type, file: String(media.media.filename ?? 'picture') })
      await lands('editMessageMedia', signal)
      const err = f.failPhotos.shift()
      if (err) throw err
      const m = seen.find(x => x.id === id)!
      m.text = media.caption
      m.picture = String(media.media.filename ?? 'picture')
      // The caption's own bold: lost there, lost on screen.
      if (m.bolds) m.bolds = (media.caption_entities ?? []).map((x: any) => media.caption.slice(x.offset, x.offset + x.length))
      const rows = o?.reply_markup?.inline_keyboard
      if (rows) m.rows = rows.map((r: any[]) => r.map(b => ({ text: b.text, data: b.callback_data })))
      else delete m.rows
      return true
    },
    setMyCommands: async (list: unknown) => {
      calls.push('setMyCommands')
      if (f.failCommands.set) throw f.failCommands.set
      f.commands = list
      return true
    },
    deleteMyCommands: async () => {
      calls.push('deleteMyCommands')
      if (f.failCommands.delete) throw f.failCommands.delete
      f.commands = undefined
      return true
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

/** When the install was made, by what its core clone says (first-talk.ts madeWithFirstTalk):
 * with-it — cloned at the release that brought the skill files · with-it-moved — the same, then moved to a later release ·
 * before-it — cloned at an older release, the files came by an update (a place still waiting for its person too) ·
 * no-mark — no `sam.installTag` (every install made before the installer wrote it) · lost-tag — a tag git does not have ·
 * no-git — not a clone. */
export type Made = 'with-it' | 'with-it-moved' | 'before-it' | 'no-mark' | 'lost-tag' | 'no-git'

const GIT_ENV = {
  PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
}

function makeClone(core: string, made: Made, writeFiles: () => void): void {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', core, ...args], { env: GIT_ENV, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`)
  }
  const release = (tag: string) => {
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', tag)
    git('tag', '-a', '-m', tag, tag)
  }
  if (made === 'no-git') return writeFiles()
  git('init', '-q')
  release('v2026.12.22.3')
  writeFiles()
  release('v2026.12.23')
  if (made === 'with-it-moved') release('v2026.12.24')
  const mark = { 'with-it': 'v2026.12.23', 'with-it-moved': 'v2026.12.23', 'before-it': 'v2026.12.22.3', 'lost-tag': 'v2026.12.99', 'no-mark': '' }[made]
  if (mark) git('config', '--local', 'sam.installTag', mark)
}

/** A throw-away install: HOME with sam-data (config) and, as on a client's place, sam-core = a link to a clone. */
export function fakeInstall(skillFiles: Record<string, string | Uint8Array>, lang = 'en', config: Record<string, unknown> = {}, made: Made = 'with-it'): { home: string; stateDir: string; data: string } {
  const home = mkdtempSync(join(tmpdir(), 'tg-first-talk-'))
  const base = join(home, 'Workspace', 'ClaudeProjects')
  const data = join(base, 'sam-data')
  const clone = join(home, 'clone')
  const skill = join(clone, '.claude', 'skills', 'user-onboarding')
  const stateDir = join(home, 'state')
  for (const p of [data, clone, stateDir]) mkdirSync(p, { recursive: true })
  symlinkSync(clone, join(base, 'sam-core'))
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: OWNER, language: lang }, ...config }))
  makeClone(clone, made, () => {
    mkdirSync(join(skill, 'assets'), { recursive: true })
    for (const [n, body] of Object.entries(skillFiles)) writeFileSync(join(skill, n), body)
  })
  return { home, stateDir, data }
}

export function runTalk(at: { home: string }, tg: ReturnType<typeof fakeTelegram>, over: Record<string, unknown> = {}) {
  const events: { content: string; meta: Record<string, string> }[] = []
  const toasts: (string | undefined)[] = []
  const errors: string[] = []
  const talk = createFirstTalk({
    home: at.home, api: tg.api, ownerId: () => OWNER,
    notify: async (content, meta) => { events.push({ content, meta }) },
    log: l => { errors.push(l) },
    probeEveryMs: 10, probeSlowMs: 10, repeatAfterMs: 20, retryBaseMs: 1,
    ...over,
  })
  let msgId = 1000
  // As the server does: a message is seen when it comes in, and handed over when its photo or voice is here.
  const say = (text: string, m: Partial<TalkMessage> = {}) => {
    const msg = { chatId: OWNER, fromId: OWNER, private: true, msgId: msgId++, kind: 'text', text, forwarded: false, firstName: 'Maya', ...m }
    talk.onArrival(msg.chatId, msg.fromId, msg.msgId)
    return talk.onMessage(msg)
  }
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

/** The next question after `step` in the file's own order, for one who answered it (S4 not skipped, no WhatsApp task). */
export function nextQuestion(data: TalkData, step: string): string {
  return data.order.slice(data.order.indexOf(step) + 1).find(id => {
    const s = data.screens[id]
    return s.rows && (!s.when || s.when.not !== undefined)
  }) ?? 'done'
}

/** Answers question after question, whatever the order in the file, until `stop` is open or the script is over. A story is
 * answered by the session at once. */
export async function answerUntil(w: ReturnType<typeof runTalk>, answers: Record<string, string[]>, stop = 'done', before?: () => void | Promise<void>): Promise<void> {
  while (w.state().step !== stop && w.state().step !== 'done') {
    const step = w.state().step
    if (!answers[step]) throw new Error(`no answer for ${step}`)
    for (const a of answers[step]) {
      await before?.()
      let r: unknown
      if (a === 'location') r = await w.say('(location: -8.5, 115.2)', { kind: 'location' })
      else if (a.startsWith('say:')) r = await w.say(a.slice(4))
      else if (a.startsWith('voice:')) r = await w.say(a.slice(6), { kind: 'voice', transcribed: true })
      else await w.press(a, { step })
      if ((r as { meta?: Record<string, string> } | undefined)?.meta?.first_talk === 'story') {
        w.talk.onAgentReply(OWNER)
        await until(() => w.state().open || w.state().step === 'done')
      }
    }
    if (w.state().step === step) throw new Error(`${step} did not move on`)
  }
}
