/**
 * The first conversation of a NEW install, sent by the plugin itself (spec sam-data
 * dev/analysis/2026-12-22-onboarding-v5-live-fix-spec.md §2 A, owner tg 61683): screens S1–S6a from ONE data file of
 * core (`.claude/skills/user-onboarding/first-talk.json` — texts, labels, rows, order), at once, in a fixed order, with
 * real buttons. After it the session gets ONE hand-over and the agent goes on (skill user-onboarding).
 *
 * A second script file, first-talk-v6.json (spec 2026-12-27-onboarding-v6-spec.md §2 A, §5), is played instead of it to
 * the owners its `only_for` names, or to every new one when the file has no such line. In it the person tells his story
 * once: that message wakes the session, and the next question waits for the session's answer.
 *
 * Who gets it: only an install made with this script in its core whose owner has never talked to it (isNew below), or
 * one whose script is not finished yet. An install made before the script came never gets it, whatever it holds.
 * Everybody else: `active()` is false from the first line and nothing here runs.
 * Only the install owner, only in his private chat: anyone else's press, text or location changes nothing.
 *
 * State: sam-data state/onboarding/first-talk.json — step, chosen keys, message ids; never his texts (they are in the
 * chat archive under those ids). A restart goes on from it, a story still waiting for the session's answer included.
 * Test reset: write {"version":1,"step":"S1"} there.
 * The session may end the questions itself: it writes `step: done` there (by replacing the file), and nothing more is
 * sent; the plugin writes its file in place, so it never lands over that one.
 * Log: ~/.local/state/sam/first-talk.log (the folder the host's client-logs collects) — time, step, event, ms, error class; no texts, names or places.
 * Never throws into the channel: a broken data file or state = off + one log line, the agent leads as before.
 */
import { spawnSync } from 'child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, writeSync } from 'fs'
import { basename, dirname, join } from 'path'
import { GrammyError, InputFile, type Api } from 'grammy'
import type { InlineKeyboardMarkup, ReplyKeyboardMarkup } from 'grammy/types'
import { errorClassOf } from './chat-store'
import { createStateLineWriter } from './state-line'
import { archiveChatDir, archiveRoot, safeAttr } from './tg-archive'
import { clipUtf16 } from './text-clip'
import { uiLangOf, type UiLang } from './ui-lang'
import { samDataDir } from './voice-delivery'
import { coreDirOf } from './yes-no'

// ── the data file ────────────────────────────────────────────────────────

type Texts = Record<UiLang, string>
export type TalkButton = {
  /** 'telegram-name' = his name as the installer wrote it, else from Telegram; no name → the button is left out. */
  label: Texts | 'telegram-name'
  /** An emoji before the label; a tick or the mark of a press takes its place. */
  icon?: string
  /** The answer comes as his next message; this text is the toast of the press. */
  type?: Texts
  location?: true
  /** What the example task needs before it can start. */
  needs?: string
  /** Sent after the press; the script ends here. */
  closing?: Texts
  /** The first line of the next question after this press. */
  ack?: Texts
  /** Shown only when this holds; such buttons stand two in a row. */
  when?: TalkWhen
}
/** All given conditions together. */
export type TalkWhen = {
  screen?: string | string[]
  is?: string | string[] // one of the screens was answered with one of these
  not?: string | string[] // answered, and not with one of these; his own words count
  none?: string | string[] // asked, and none of the screens was answered with one of these
  has?: string | string[] // its ticks hold one of these
  untold?: true // no story yet
  nothing?: string[] // on none of these screens his own words, yes or sometimes
  told?: string[] // the opposite
  needs?: string
}
export type TalkScreen = {
  when?: TalkWhen
  progress?: number
  picture?: Texts
  messages: Texts[]
  /** The question alone, for a repeat; none → the last message. */
  again?: Texts
  /** What his own words are here; 'words' = the answer itself, read by the agent at the hand-over, unless they look like a
   * task or a question; 'any' = the answer whatever they are; 'story' = the session answers them, then the talk goes on. */
  typed?: 'name' | 'place' | 'task' | 'words' | 'any' | 'story'
  /** The first line of the next question after his own words. */
  ack?: Texts
  /** The same after a story the session did not answer in time. */
  late?: Texts
  keyboard?: 'under-the-field'
  tick?: { all: string; next: string }
  rows?: string[][]
  buttons?: Record<string, TalkButton>
}
export type TalkData = {
  version: number
  /** Owner ids; the script is played to nobody else. No such line → to every new owner. */
  only_for?: (string | number)[]
  order: string[]
  progress: { filled: string; empty: string; of: number; label: Texts }
  screens: Record<string, TalkScreen>
  words: { not_an_answer: string[]; bot_name: string[]; no_name: string[]; pause: string[]; lead_in: string[]; task_starts: string[] }
}

const LANGS: UiLang[] = ['en', 'ru', 'id']
export const SKILL_REL = join('.claude', 'skills', 'user-onboarding')
export const DATA_NAME = 'first-talk.json'
export const DATA_NAME_V6 = 'first-talk-v6.json'
const VERSIONS: Record<string, number> = { [DATA_NAME]: 1, [DATA_NAME_V6]: 2 }
const WHEN_KEYS = ['screen', 'is', 'not', 'none', 'has', 'untold', 'nothing', 'told', 'needs']

const listOf = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

/** Reads and checks the data file. Throws with a fixed reason — the caller turns the script off with one line. */
export function loadTalkData(file: string): TalkData {
  const d = JSON.parse(readFileSync(file, 'utf8')) as TalkData
  const texts = (t: unknown, where: string): void => {
    for (const l of LANGS) {
      const v = (t as Record<string, unknown> | null)?.[l]
      if (typeof v !== 'string' || !v) throw new Error(`no ${l} text: ${where}`)
    }
  }
  // A condition misspelt or on a screen that is not there would silently show or hide a question.
  const when = (w: TalkWhen | undefined, where: string): void => {
    if (!w) return
    for (const k of Object.keys(w)) if (!WHEN_KEYS.includes(k)) throw new Error(`unknown condition ${k}: ${where}`)
    for (const id of [...listOf(w.screen), ...(w.nothing ?? []), ...(w.told ?? [])]) if (!d.screens[id]) throw new Error(`no screen ${id}: ${where}`)
  }
  if (d.version !== VERSIONS[basename(file)]) throw new Error('unknown version')
  if (d.only_for !== undefined && !Array.isArray(d.only_for)) throw new Error('only_for is no list')
  if (!Array.isArray(d.order) || !d.order.length) throw new Error('no order')
  texts(d.progress?.label, 'progress')
  for (const id of d.order) {
    const s = d.screens?.[id]
    if (!s || !Array.isArray(s.messages) || !s.messages.length) throw new Error(`no screen ${id}`)
    s.messages.forEach((m, i) => texts(m, `${id} message ${i + 1}`))
    for (const opt of [s.again, s.picture, s.ack, s.late]) if (opt) texts(opt, id)
    when(s.when, id)
    for (const key of (s.rows ?? []).flat()) {
      const b = s.buttons?.[key]
      if (!b) throw new Error(`no button ${id}.${key}`)
      if (b.label !== 'telegram-name') texts(b.label, `${id}.${key}`)
      if (b.type) texts(b.type, `${id}.${key}`)
      if (b.closing) texts(b.closing, `${id}.${key}`)
      if (b.ack) texts(b.ack, `${id}.${key}`)
      when(b.when, `${id}.${key}`)
      if (Buffer.byteLength(pressData(id, key)) > 64) throw new Error(`press data too long: ${id}.${key}`)
    }
  }
  for (const k of ['not_an_answer', 'bot_name', 'no_name', 'pause', 'lead_in', 'task_starts'] as const) {
    if (!Array.isArray(d.words?.[k])) throw new Error(`no words.${k}`)
  }
  return d
}

// ── state ────────────────────────────────────────────────────────────────

export type TalkAnswer = { key?: string; keys?: string[]; msg?: number }
export type TalkState = {
  version: 1
  script?: string // the file it is played from: DATA_NAME or DATA_NAME_V6; none = begun before there were two
  created: string
  step: string // a screen id, or 'done'
  part: number // messages of this screen already sent
  open: boolean // its question waits for his answer
  asked_again: boolean // the one repeat after «привет» / «ok» is used up on this screen
  paused?: boolean // his last words were «пауза»: «продолжим» now asks the question again, it is no answer to it
  telling?: boolean // he pressed «another, I'll tell you»: his next words are the answer, whatever they are
  answers: Record<string, TalkAnswer>
  messages: Record<string, number[]>
  /** His story is with the session and the next question is not out yet. Kept here for a restart; never his words. */
  story?: TalkStory
  done_at?: string
}
export type TalkStory = {
  step: string // the screen it was told on
  at: number // when it began
  last: number // his latest message of it
  parts: number // messages the session has to answer before the talk goes on
  replies: number
  over?: true // the wait has ended; the next question is being sent
}

export function statePathOf(home: string): string {
  return join(samDataDir(home), 'state', 'onboarding', 'first-talk.json')
}

function freshState(now: Date): TalkState {
  return { version: 1, created: now.toISOString(), step: '', part: 0, open: false, asked_again: false, answers: {}, messages: {} }
}

/** Never talked before: no line of either side in his private chat's archive and no user-profile card. An unreadable
 * folder is «not new»: silence towards a new person is repaired by the agent, a second first talk is not. */
export function neverTalked(home: string, ownerId: string): boolean {
  const root = archiveRoot(home)
  if (!root) return false
  if (existsSync(join(samDataDir(home), 'memory', 'cards', 'user-profile.md'))) return false
  try {
    const dir = archiveChatDir(root, ownerId)
    return !readdirSync(dir).some(n => n.endsWith('.jsonl') && statSync(join(dir, n)).size > 0)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** Made with the first talk already in its core. The installer writes the release tag it cloned the core at into that
 * clone's own git config, once (`sam.installTag`; core's release-watch.sh reads it too); here that tag must hold the data
 * file. An install made before the first release with the file — one still waiting for its person too — has an older tag
 * or none, and no later release changes that: nothing to set, no date to compare. Any doubt (no git, no tag) → false. */
export function madeWithFirstTalk(coreDir: string): boolean {
  try {
    const core = realpathSync(coreDir) // a client's sam-core is a link to a clone another user owns
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', `safe.directory=${core}`, '-C', core, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
    const tag = git('config', '--local', '--get', 'sam.installTag').stdout?.trim()
    return !!tag && git('cat-file', '-e', `refs/tags/${tag}:${SKILL_REL}/${DATA_NAME}`).status === 0
  } catch {
    return false
  }
}

export function isNew(home: string, ownerId: string, coreDir: string = coreDirOf(home)): boolean {
  return neverTalked(home, ownerId) && madeWithFirstTalk(coreDir)
}

/** His name from the line «Person» of sam-data laws.md, which the installer writes before the bot exists. A placeholder
 * (the template's `<person's name>`, the installer's «Friend»), no line or no file → undefined, and Telegram is asked. */
export function personName(home: string): string | undefined {
  try {
    const n = readFileSync(join(samDataDir(home), 'laws.md'), 'utf8').match(/^- \*\*Person:\*\*[ \t]*(\S.*)$/m)?.[1].trim()
    return n && n !== 'Friend' && !/[<>]/.test(n) ? clipUtf16(n, 40) : undefined
  } catch {
    return undefined
  }
}

/** A linked WhatsApp account in his config.json. Unreadable → none. */
function whatsappLinked(home: string): boolean {
  try {
    const a = JSON.parse(readFileSync(join(samDataDir(home), 'config.json'), 'utf8')).whatsapp_accounts
    return a != null && (Array.isArray(a) ? a.length : Object.keys(a).length) > 0
  } catch {
    return false
  }
}

// ── reading his words ────────────────────────────────────────────────────

const PRESS = 'ft:'
export function pressData(screen: string, key: string): string {
  return `${PRESS}${screen}:${key}`
}

/** Lower case, no emoji / punctuation at the ends, one space. */
function norm(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е').replace(/[’`]/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/\s+/g, ' ')
}

const startsWithWords = (text: string, words: string): boolean => text === words || new RegExp(`^${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\p{L}\\p{N}]`, 'u').test(text)

const isOneOf = (text: string, list: string[]): boolean => list.some(w => norm(w) === norm(text))

const startsWithOneOf = (text: string, list: string[]): boolean => list.some(w => startsWithWords(norm(text), norm(w)))

/** The text without the longest of `list` it starts with; it starts with none → undefined. */
function without(text: string, list: string[]): string | undefined {
  const low = norm(text)
  const lead = list.map(norm).filter(w => startsWithWords(low, w)).sort((a, b) => b.length - a.length)[0]
  return lead && text.replace(/^[^\p{L}\p{N}]+/u, '').slice(lead.length)
}

/** One greeting (or «ok») less, with the bot's own name right after it: «Hi Sam, …» greets the bot. */
function withoutGreeting(text: string, words: TalkData['words']): string | undefined {
  const rest = without(text, words.not_an_answer)
  return rest === undefined ? undefined : (without(rest, words.bot_name) ?? rest)
}

/** Nothing but greetings: «привет», «Привет, Sam!», «ок, спасибо», an emoji. */
export function isNotAnAnswer(text: string, words: TalkData['words']): boolean {
  let rest: string | undefined = text
  while (rest !== undefined && norm(rest) !== '') rest = withoutGreeting(rest, words)
  return rest !== undefined
}

/** His name from a typed or spoken answer: greetings and a lead-in dropped, up to 3 words left, nothing after a comma.
 * null = he would rather not say; undefined = something else, for the agent. */
export function nameFrom(text: string, words: TalkData['words']): string | null | undefined {
  let rest = text
  // «tidak mau» starts with a «tidak» that is no answer by itself: the refusal is looked for first.
  while (!startsWithOneOf(rest, words.no_name)) {
    const less = withoutGreeting(rest, words) ?? without(rest, words.lead_in)
    if (less === undefined) break
    rest = less
  }
  const refused = startsWithOneOf(rest, words.no_name)
  rest = rest.replace(/^[^\p{L}\p{N}]+/u, '')
  const end = rest.search(refused ? /[,!.;\n]/ : /[,!]/)
  if (end >= 0) {
    if (!isNotAnAnswer(rest.slice(end), words)) return undefined
    rest = rest.slice(0, end)
  }
  rest = rest.replace(/[\s.…)]+$/u, '').replace(/\s+/g, ' ')
  if (refused) return rest.includes('?') || rest.split(' ').length > 5 ? undefined : null
  if (!rest || /[?@/\\<>{}\[\]:;\d\n]/.test(rest) || rest.split(' ').length > 3 || rest.length > 40) return undefined
  if (startsWithOneOf(rest, words.task_starts)) return undefined
  return rest[0].toUpperCase() + rest.slice(1)
}

const PLACE_MAX = 200

/** What a person can tell a story with; a sticker or a location is none. */
const STORY_KINDS = ['text', 'voice', 'photo', 'document', 'audio', 'video', 'video_note']

/** «ок» typed where the one button is «next» is that button (second script only). No other greeting is. */
const OK_WORDS = ['ок', 'ok', 'окей', 'okay', 'oke']

// ── the script ───────────────────────────────────────────────────────────

export type TalkMessage = {
  chatId: string
  fromId: string
  private: boolean
  msgId?: number
  kind: string // text · voice · location · photo · …
  text: string // the body; a voice — its transcript
  transcribed?: boolean // voice: `text` is what he said
  forwarded: boolean
  firstName?: string
}
export type TalkPress = { data: string; fromId: string; chatId?: string; chatType?: string; messageId?: number }
type Heard = { consumed: true } | { meta: Record<string, string> } | null

export type FirstTalkDeps = {
  home: string
  api: Api
  ownerId: () => string | undefined
  /** The one hand-over event of a script that ended with a button. */
  notify: (content: string, meta: Record<string, string>) => Promise<unknown>
  log: (line: string) => void // stderr
  coreDir?: string
  now?: () => number
  /** Test seams, ms. */
  probeEveryMs?: number
  probeSlowMs?: number
  repeatAfterMs?: number
  retryBaseMs?: number
  pictureLimitMs?: number
  storyWaitMs?: number
  /** Between reading the state file and writing it: where the session's own write can fall. */
  beforeStateWrite?: () => void
  /** Runs `job` after every message of the owner the channel has already received is handled: a photo or a voice may
   * still be on its way here when a wait ends. */
  behindHisMessages?: (job: () => Promise<void>) => Promise<unknown>
}

const PROBE_FAST_FOR_MS = 10 * 60_000
const PROBE_FOR_MS = 24 * 3600_000
const TICK = '✓ '
const PRESSED = '✅ '
/** Three times the longest answer of the session seen on a walk (15 s). */
const STORY_WAIT_MS = 45_000
const TYPING_EVERY_MS = 4000 // Telegram shows it for 5 s

type Entities = { type: 'bold'; offset: number; length: number }[]
type Body = { body: string; entities?: Entities }

/** `**bold**` → the text without the marks and where the bold stands; `from` = the length of what goes before it. */
function boldOf(text: string, from: number): { plain: string; entities: Entities } {
  const entities: Entities = []
  let plain = ''
  for (const [i, part] of text.split(/\*\*([^*]+)\*\*/).entries()) {
    if (i % 2) entities.push({ type: 'bold', offset: from + plain.length, length: part.length })
    plain += part
  }
  return { plain, entities }
}

export type FirstTalk = ReturnType<typeof createFirstTalk>

export const logPathOf = (home: string): string => join(home, '.local/state/sam/first-talk.log')

export function createFirstTalk(d: FirstTalkDeps) {
  const now = d.now ?? Date.now
  const statePath = statePathOf(d.home)
  const coreDir = d.coreDir ?? coreDirOf(d.home)
  const skillDir = join(coreDir, SKILL_REL)
  const logPath = logPathOf(d.home)
  const write = createStateLineWriter({ file: logPath, goesOn: 'the first talk continues', log: d.log })
  const line = (step: string, event: string, ms?: number, err?: unknown) => {
    try { mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 }) } catch {} // the writer says it once
    write(`${new Date(now()).toISOString()} pid=${process.pid} step=${step || '-'} event=${event} ms=${ms ?? '-'} err=${err === undefined ? '-' : errorClassOf(err)}\n`)
  }

  let data: TalkData
  let state: TalkState
  let on = false
  let started = false
  let telegramName: string | undefined
  let name: string | undefined
  const said = new Map<number, string>() // his answers' texts, this process only (hand-over; a voice has no other text)
  let repeatWanted = false
  let repeatTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let wakeProbe: (() => void) | undefined
  const pressedOn = new Map<number, string>() // message id → the button marked on it, this process only (joinPicture)
  let ack: string | undefined // the first line of the next question, this process only
  let askedAt = 0 // when a message of his last went to the session without a reply since; 0 = none
  let owed = false // the talk went on without the answer to a story: the next reply is that answer, late
  let storyTimer: ReturnType<typeof setTimeout> | undefined
  let typingTimer: ReturnType<typeof setInterval> | undefined

  // Everything that reads or moves the script runs one at a time, in order.
  let chain: Promise<unknown> = Promise.resolve()
  function inOrder<T>(job: () => Promise<T>): Promise<T> {
    const p = chain.then(job)
    chain = p.catch(() => {})
    return p
  }

  const lang = (): UiLang => uiLangOf(d.home)
  const screen = (): TalkScreen => data.screens[state.step]

  /** `done` that is not ours: the session's mark carries no `done_at` of ours. */
  const closedByOther = (s: Partial<TalkState>): boolean => s.step === 'done' && !(state.done_at && s.done_at === state.done_at)

  /** The session ends the questions by replacing the file, so a write of ours goes into the file that was read, in place:
   * one that raced the session lands in the replaced file, never over its mark. Padded to the old length — a reader sees
   * no tail. `over` = write into the session's finished file too. */
  function put(next: object, over = false): void {
    const text = Buffer.from(JSON.stringify(next, null, 1) + '\n')
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
    let fd: number
    try {
      fd = openSync(statePath, 'r+')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      writeFileSync(statePath, text, { mode: 0o600, flag: 'wx' })
      return
    }
    try {
      const old = readFileSync(fd)
      let found: Partial<TalkState> = {}
      try { found = JSON.parse(old.toString('utf8')) as Partial<TalkState> } catch {}
      d.beforeStateWrite?.()
      if (!over && closedByOther(found)) return
      const all = text.length < old.length ? Buffer.concat([text, Buffer.alloc(old.length - text.length, ' ')]) : text
      writeSync(fd, all, 0, all.length, 0)
    } finally {
      closeSync(fd)
    }
  }

  /** The session ended the questions: it wrote `step: done` into the state. Looked at before each thing done here. */
  function closedBySession(): boolean {
    if (!on) return true
    let found: Partial<TalkState>
    try {
      found = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<TalkState>
    } catch {
      return false
    }
    if (!closedByOther(found)) return false
    on = false
    endStory()
    clearTimeout(repeatTimer)
    clearTimeout(retryTimer)
    // The session wrote the file as it had read it: an answer taken since then goes back in.
    const answers = { ...found.answers, ...state.answers }
    if (JSON.stringify(answers) !== JSON.stringify(found.answers ?? {})) {
      try { put({ ...found, answers }, true) } catch (err) { line(state.step, 'state-write-failed', undefined, err) }
    }
    line(state.step, 'closed-by-session')
    return true
  }

  /** false → the session has ended the questions: nothing more is done here. */
  function save(): boolean {
    if (closedBySession()) return false
    try {
      put(state)
    } catch (err) {
      line(state.step, 'state-write-failed', undefined, err)
      return true
    }
    return !closedBySession()
  }

  /** The file of this talk. A begun one keeps its own; a new one takes the second script when it is for this owner. That
   * file broken → the first one, so a mistake in it takes the talk from nobody. */
  function scriptOf(old: Partial<TalkState> | undefined, owner: string): string {
    if (old?.script !== undefined && Object.hasOwn(VERSIONS, old.script)) return old.script
    if (Object.values(old?.messages ?? {}).some(m => m.length > 0)) return DATA_NAME
    const file = join(skillDir, DATA_NAME_V6)
    if (!existsSync(file)) return DATA_NAME
    try {
      const { only_for } = loadTalkData(file)
      return !only_for || only_for.some(id => String(id) === owner) ? DATA_NAME_V6 : DATA_NAME
    } catch (err) {
      line('-', 'v6-broken', undefined, err)
      d.log(`telegram channel: ${DATA_NAME_V6} not usable (${errorClassOf(err)}) — the first talk goes by ${DATA_NAME}\n`)
      return DATA_NAME
    }
  }

  // Decided once, at start, before this process archives anything.
  try {
    const owner = d.ownerId()
    let old: Partial<TalkState> | undefined
    if (existsSync(statePath)) old = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<TalkState>
    const candidate = existsSync(join(skillDir, DATA_NAME)) && old?.step !== 'done' && !!owner && (!!old || neverTalked(d.home, owner))
    if (candidate && !old && !madeWithFirstTalk(coreDir)) {
      line('-', 'made-before-first-talk') // the agent leads, as before
    } else if (candidate) {
      const script = scriptOf(old, owner)
      data = loadTalkData(join(skillDir, script))
      if (script !== DATA_NAME) line('-', `script:${script}`)
      const s = { ...freshState(new Date(now())), ...(old ?? {}), script } as TalkState
      if (!s.step) s.step = data.order[0]
      if (!data.screens[s.step]) throw new Error('unknown step in the state file')
      state = s
      on = true
      save() // from here the agent sees that the script leads (skill user-onboarding, «first-hello»)
    }
  } catch (err) {
    on = false
    line('-', 'off', undefined, err)
    d.log(`telegram channel: first talk off (${errorClassOf(err)}) — the agent leads it as before\n`)
  }

  // ── sending ──

  /** Retries a lost connection, a 5xx and a 429; every other refusal is thrown at once. Nothing is sent, the first try
   * or a retry, once the session has ended the questions. */
  async function send<T>(call: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      if (closedBySession()) throw new Error('closed by the session')
      try {
        return await call()
      } catch (err) {
        const code = err instanceof GrammyError ? err.error_code : undefined
        const retry = code === undefined || code === 429 || code >= 500
        if (!retry || i >= 3) throw err
        const after = err instanceof GrammyError ? err.parameters?.retry_after : undefined
        line(state.step, 'retry', undefined, err)
        await new Promise(r => setTimeout(r, after ? after * 1000 : (d.retryBaseMs ?? 500) * 2 ** i))
      }
    }
  }

  function withName(t: string): string {
    if (name) return t.replace('[name]', name).replace('[Name]', name)
    const bare = t.replace(', [name]', '').replace('[Name], ', '')
    return t.startsWith('[Name]') ? bare[0].toUpperCase() + bare.slice(1) : bare
  }

  function labelOf(key: string, s: TalkScreen): string | undefined {
    const l = s.buttons![key].label
    return l === 'telegram-name' ? telegramName : l[lang()]
  }

  /** Is this button shown to him? */
  const shown = (key: string, s: TalkScreen): boolean => holds(s.buttons![key].when) && labelOf(key, s) !== undefined

  /** The rows on screen. Buttons with a condition stand in pairs, wherever the hidden ones were. */
  function rowsOf(s: TalkScreen): string[][] {
    const picked = s.rows!.flat().filter(k => s.buttons![k].when && shown(k, s))
    const pairs = picked.flatMap((_, i) => (i % 2 ? [] : [picked.slice(i, i + 2)]))
    const rest = s.rows!.map(row => row.filter(k => !s.buttons![k].when && shown(k, s)))
    return [...pairs, ...rest].filter(row => row.length)
  }

  const iconOf = (key: string, s: TalkScreen): string => (s.buttons![key].icon ? `${s.buttons![key].icon} ` : '')

  /** The keys his ticks cover, «all of it» included when everything is ticked. */
  function ticked(s: TalkScreen, step: string): Set<string> {
    const picks = new Set(state.answers[step]?.keys ?? [])
    if (s.tick && tickKeys(s).every(k => picks.has(k))) picks.add(s.tick.all)
    return picks
  }
  const tickKeys = (s: TalkScreen): string[] => s.rows!.flat().filter(k => k !== s.tick!.all && k !== s.tick!.next)

  function inline(step: string, pressed?: string): InlineKeyboardMarkup {
    const s = data.screens[step]
    const ticks = s.tick ? ticked(s, step) : undefined
    return {
      inline_keyboard: rowsOf(s).map(row => row.map(key => ({
        text: `${key === pressed ? PRESSED : ticks?.has(key) ? TICK : iconOf(key, s)}${labelOf(key, s)}`,
        callback_data: pressData(step, key),
      }))),
    }
  }

  function underTheField(s: TalkScreen): ReplyKeyboardMarkup {
    return {
      keyboard: s.rows!.map(row => row.map(key => ({ text: `${iconOf(key, s)}${labelOf(key, s)!}`, ...(s.buttons![key].location ? { request_location: true as const } : {}) }))),
      resize_keyboard: true,
      one_time_keyboard: true,
    }
  }

  /** The bar, then `first` (the line about his last answer), then the text itself. */
  function bodyOf(s: TalkScreen, text: string, first?: string): Body {
    let bar = ''
    const entities: Entities = []
    if (s.progress) {
      const { filled, empty, of, label } = data.progress
      bar = `${filled.repeat(s.progress)}${empty.repeat(of - s.progress)} `
      entities.push({ type: 'bold', offset: bar.length, length: label[lang()].length })
      bar += `${label[lang()]}\n`
    }
    const t = boldOf(`${first ? `${first}\n` : ''}${withName(text)}`, bar.length)
    entities.push(...t.entities)
    return { body: bar + t.plain, ...(entities.length ? { entities } : {}) }
  }

  async function sendOne(owner: string, s: TalkScreen, { body, entities }: Body, withButtons: boolean): Promise<number> {
    const markup = !withButtons ? {} : { reply_markup: s.keyboard ? underTheField(s) : inline(state.step) }
    const m = await send(() => d.api.sendMessage(owner, body, { ...markup, ...(entities ? { entities } : {}) }))
    return m.message_id
  }

  function pictureOf(s: TalkScreen): string | undefined {
    if (!s.picture) return undefined
    const p = join(skillDir, s.picture[lang()])
    if (existsSync(p)) return p
    line(state.step, 'picture-missing')
    return undefined
  }

  /** The bot's commands belong to its info, whose version grows with each change: the phone reloads the bot at the next
   * message or edit and only then redraws the avatar in an open chat. One command set and deleted, nothing stays. */
  async function nudgeAvatar(step: string): Promise<void> {
    const t0 = now()
    let failed: unknown
    const limit = () => AbortSignal.timeout(5000) as never
    await d.api.setMyCommands([{ command: 'start', description: 'Sam' }], {}, limit()).catch(err => { failed = err })
    await d.api.deleteMyCommands({}, limit()).catch(err => { failed ??= err }) // after a failed set too: it may have landed
    line(step, 'avatar-nudge', now() - t0, failed)
  }

  /** The picture goes into a message already sent as text: same words, same buttons. Beside the talk, never awaited by it;
   * a failure leaves the text. */
  async function joinPicture(owner: string, step: string, id: number, picture: string, { body, entities }: Body, withButtons: boolean): Promise<void> {
    const t0 = now()
    const buttons = () => inline(step, pressedOn.get(id))
    const carried = withButtons ? buttons() : undefined
    let failed: unknown
    try {
      await d.api.editMessageMedia(
        owner, id,
        { type: 'photo', media: new InputFile(picture), caption: body, ...(entities ? { caption_entities: entities } : {}) },
        carried ? { reply_markup: carried } : {},
        AbortSignal.timeout(d.pictureLimitMs ?? 30_000) as never,
      )
    } catch (err) {
      failed = err
    }
    line(step, 'picture', now() - t0, failed)
    // Pressed or ticked while the picture was on its way: it carried the buttons without that mark.
    if (carried && JSON.stringify(buttons()) !== JSON.stringify(carried)) await mark(id, step, pressedOn.get(id))
  }

  // ── moving ──

  /** On one of these screens he gave work for Sam: his own words, «yes» or «sometimes». */
  const told = (steps: string[]): boolean => steps.some(id => {
    const a = state.answers[id]
    return a !== undefined && (a.msg != null || a.key === 'yes' || a.key === 'sometimes')
  })

  /** A condition of a screen or of a button; none → true. */
  function holds(w: TalkWhen | undefined): boolean {
    if (!w) return true
    if (w.needs && !(neededByTask() === w.needs && !(w.needs === 'whatsapp' && whatsappLinked(d.home)))) return false
    const given = listOf(w.screen).flatMap(id => state.answers[id] ?? [])
    const with1 = (keys: string | string[]) => given.some(a => a.key !== undefined && listOf(keys).includes(a.key))
    if (w.is !== undefined && !with1(w.is)) return false
    if (w.not !== undefined && !given.some(a => a.key === undefined || !listOf(w.not).includes(a.key))) return false
    if (w.none !== undefined && (!given.length || with1(w.none))) return false
    if (w.has !== undefined && !given.some(a => a.keys?.some(k => listOf(w.has).includes(k)))) return false
    if (w.untold && Object.entries(state.answers).some(([id, a]) => data.screens[id]?.typed === 'story' && a.msg != null)) return false
    if (w.nothing && told(w.nothing)) return false
    return !w.told || told(w.told)
  }

  function neededByTask(): string | undefined {
    for (const [step, a] of Object.entries(state.answers)) {
      const n = a.key ? data.screens[step]?.buttons?.[a.key]?.needs : undefined
      if (n) return n
    }
    return undefined
  }

  function next(): void {
    const i = data.order.indexOf(state.step)
    state.step = data.order[i + 1] ?? 'done'
    if (state.step === 'done') state.done_at = new Date(now()).toISOString() // our own `done`, not the session's
    state.part = 0
    state.open = false
    state.asked_again = false
    delete state.paused
    delete state.telling
    repeatWanted = false
    clearTimeout(repeatTimer)
  }

  /** Sends on until a question is open or the script is over. A failure keeps the place; the retry goes on from there. */
  async function run(): Promise<void> {
    const owner = d.ownerId()
    if (!on || !owner || state.open || (state.story && !state.story.over)) return
    clearTimeout(retryTimer)
    try {
      while (state.step !== 'done') {
        const s = screen()
        if (!holds(s.when)) {
          next()
          continue
        }
        while (state.part < s.messages.length) {
          if (closedBySession()) return
          const last = state.part === s.messages.length - 1
          const t0 = now()
          // A story nobody answered in time: the ready line says it was heard.
          const first = state.story?.replies === 0 ? data.screens[state.story.step].late?.[lang()] : ack
          const text = bodyOf(s, s.messages[state.part][lang()], s.rows ? first : undefined)
          const id = await sendOne(owner, s, text, last && s.rows != null)
          ack = undefined
          delete state.story // the next question is out: the wait is over for good
          ;(state.messages[state.step] ??= []).push(id)
          state.part += 1
          if (last && s.rows) state.open = true
          line(state.step, 'sent', now() - t0)
          if (!save()) return
          if (state.part === 1) {
            const step = state.step
            const picture = pictureOf(s)
            void (async () => {
              if (step === data.order[0]) await nudgeAvatar(step)
              if (picture) await joinPicture(owner, step, id, picture, text, last && s.rows != null && !s.keyboard)
            })().catch(err => line(step, 'picture', undefined, err))
          }
        }
        if (state.open) return
        next()
      }
      if (on) await finish()
    } catch (err) {
      if (!on) return
      line(state.step, 'send-failed', undefined, err)
      if (!save()) return
      if (!greeted()) throw err
      if (!notAllowedYet(err)) retryTimer = setTimeout(() => void inOrder(run).catch(() => {}), 30_000)
    }
  }

  const greeted = (): boolean => state.step !== data.order[0] || (state.messages[data.order[0]]?.length ?? 0) > 0

  /** The words for the hand-over: this process heard them, or the archive has them under their id. */
  function wordsOf(msg: number | undefined): string | undefined {
    if (msg == null) return undefined
    const heard = said.get(msg)
    if (heard) return heard
    try {
      const dir = archiveChatDir(archiveRoot(d.home)!, d.ownerId()!)
      for (const f of readdirSync(dir).filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort().reverse()) {
        for (const l of readFileSync(join(dir, f), 'utf8').split('\n').reverse()) {
          if (!l.includes(`"msg_id":${msg},`)) continue
          const row = JSON.parse(l) as { msg_id?: number; kind?: string; text?: string }
          if (row.msg_id === msg && row.kind !== 'voice') return row.text
        }
      }
    } catch {}
    return undefined
  }

  /** «S1: his own words «Аня» (msg 12) | … | S5: home, work | S6: cleaner «…», needs whatsapp» — the one format of the
   * hand-over. No `;`: it may ride in a meta value (safeName, text-clip.ts). */
  function answersLine(unsent?: string): string {
    const out: string[] = []
    const show = (msg?: number) => {
      const w = safeAttr(clipUtf16(wordsOf(msg), PLACE_MAX))
      return `${w ? `«${w}» ` : ''}(msg ${msg})`
    }
    for (const step of data.order) {
      const s = data.screens[step]
      if (!s.rows) continue
      const a = state.answers[step]
      if (!a) out.push(`${step}: not asked`)
      else if (a.key === 'tg') out.push(`${step}: name from Telegram${telegramName ? ` «${safeAttr(telegramName)}»` : ''}`)
      else if ((s.typed === 'task' || s.typed === 'story') && a.msg != null) out.push(`${step}: his ${s.typed === 'story' ? 'story' : 'own task'} (msg ${a.msg})${a.keys?.length ? `, ticked before: ${a.keys.join(', ')}` : ''}`)
      else if (a.msg != null) out.push(`${step}: his own words ${show(a.msg)}`)
      else if (a.keys) out.push(`${step}: ${a.keys.join(', ') || 'nothing ticked'}`)
      else {
        const b = a.key ? s.buttons?.[a.key] : undefined
        const label = b && b.label !== 'telegram-name' ? ` «${b.label[lang()]}»` : ''
        out.push(`${step}: ${a.key}${label}${b?.needs ? `, needs ${b.needs}` : ''}${step === unsent ? ', its closing did NOT reach him' : ''}`)
      }
    }
    return out.join(' | ')
  }

  /** false → the session ended the questions first: no hand-over of ours. */
  function close(): boolean {
    state.step = 'done'
    state.open = false
    state.done_at ??= new Date(now()).toISOString()
    delete state.story
    clearTimeout(repeatTimer)
    if (!save()) return false
    on = false
    line('done', 'done')
    return true
  }

  /** `unsent` = the screen whose closing words Telegram did not take. */
  async function finish(unsent?: string): Promise<void> {
    const answers = answersLine(unsent)
    if (!close()) return
    try {
      await d.notify(`First talk done. ${answers}. State: ${statePath}`, { event: 'first_talk', first_talk: 'done', ts: state.done_at! })
    } catch (err) {
      line('done', 'handover-failed', undefined, err)
    }
  }

  /** Telegram removes the keyboard under the field only with a message; it is deleted at once. */
  async function dropFieldKeyboard(owner: string): Promise<void> {
    try {
      const m = await d.api.sendMessage(owner, '👌', { reply_markup: { remove_keyboard: true } })
      void d.api.deleteMessage(owner, m.message_id).catch(err => line(state.step, 'keyboard-note-kept', undefined, err))
    } catch (err) {
      line(state.step, 'keyboard-not-dropped', undefined, err)
    }
  }

  // ── his story ──

  function endStory(): void {
    clearTimeout(storyTimer)
    clearInterval(typingTimer)
  }

  function typing(): void {
    if (closedBySession()) return
    void d.api.sendChatAction(d.ownerId()!, 'typing', undefined, AbortSignal.timeout(TYPING_EVERY_MS) as never).catch(() => {})
  }

  /** The wait of the story in the state: the next question comes 3 s after the session has answered every message of it,
   * or at STORY_WAIT_MS from the last one. Armed again after a restart. */
  function hold(): void {
    const s = state.story
    if (!s || s.over) return
    endStory()
    const answeredAll = s.replies >= s.parts
    if (!answeredAll) {
      typing()
      typingTimer = setInterval(typing, TYPING_EVERY_MS)
    }
    const parts = s.parts
    const wait = answeredAll ? (d.repeatAfterMs ?? 3000) : Math.max(0, s.last + (d.storyWaitMs ?? STORY_WAIT_MS) - now())
    storyTimer = setTimeout(() => {
      const behind = d.behindHisMessages ?? (job => job())
      void behind(() => inOrder(async () => {
        // More of the story came in meanwhile → it holds its own wait.
        if (state.story !== s || s.parts !== parts || s.over || closedBySession()) return
        if (!s.replies) {
          owed = true
          line(s.step, 'story-late', now() - s.at)
        }
        s.over = true
        endStory()
        if (save()) await run()
      })).catch(() => {})
    }, wait)
  }

  /** This message of his is a story, or more of one, for the session; the talk waits (hold). */
  function toldStory(msg?: number): { meta: Record<string, string> } {
    let s = state.story
    if (!s) {
      const step = state.step
      // A question of his the session still has: its next reply is that one's, not the story's.
      const busy = now() - askedAt < (d.storyWaitMs ?? STORY_WAIT_MS)
      s = { step, at: now(), last: now(), parts: busy ? 1 : 0, replies: 0 }
      askedAt = 0
      line(step, 'story')
      state.answers[step] = { ...(state.answers[step]?.keys ? { keys: state.answers[step].keys } : {}), msg }
      next()
      state.story = s
    }
    s.parts += 1
    s.last = now()
    delete s.over
    owed = false // one recap covers all he has not heard back yet
    clearTimeout(repeatTimer)
    if (save()) hold()
    return { meta: { first_talk_step: s.step, first_talk: 'story' } }
  }

  async function answered(a: TalkAnswer): Promise<void> {
    const s = screen()
    ack = (a.key !== undefined ? s.buttons?.[a.key]?.ack : a.msg !== undefined ? s.ack : s.buttons?.[s.tick?.next ?? '']?.ack)?.[lang()]
    state.answers[state.step] = { ...(state.answers[state.step]?.keys && a.msg != null ? { keys: state.answers[state.step].keys } : {}), ...a }
    const field = s.keyboard != null
    next()
    if (!save()) return
    if (field) await dropFieldKeyboard(d.ownerId()!)
    await run()
  }

  /** The open question once more; its earlier copies stay valid. */
  async function askAgain(): Promise<void> {
    const s = screen()
    const t = (s.again ?? s.messages[s.messages.length - 1])[lang()]
    try {
      state.messages[state.step].push(await sendOne(d.ownerId()!, s, bodyOf(s, t), true))
      save()
      line(state.step, 'repeat')
    } catch (err) {
      if (on) line(state.step, 'send-failed', undefined, err)
    }
  }

  function mark(messageId: number | undefined, step: string, pressed?: string): Promise<unknown> {
    if (messageId == null) return Promise.resolve()
    if (pressed) pressedOn.set(messageId, pressed)
    return d.api.editMessageReplyMarkup(d.ownerId()!, messageId, { reply_markup: inline(step, pressed) })
      .catch(err => {
        if (!(err instanceof GrammyError && /message is not modified/i.test(err.description))) line(step, 'mark-failed', undefined, err)
      })
  }

  /** One button of the open question, pressed or said in its own words. */
  async function choose(key: string, messageId?: number): Promise<void> {
    const step = state.step
    const s = screen()
    const b = s.buttons![key]
    messageId ??= state.messages[step]?.at(-1) // said in words → the last copy of the question
    line(step, 'answer')
    if (s.tick && key !== s.tick.next) {
      const all = tickKeys(s)
      const picks = state.answers[step]?.keys ?? []
      const has = ticked(s, step).has(key)
      const keys = key === s.tick.all ? (has ? [] : all) : has ? picks.filter(k => k !== key) : [...picks, key]
      state.answers[step] = { keys }
      save()
      await mark(messageId, step)
      return
    }
    if (!s.keyboard) void mark(messageId, step, key)
    if (b.type) {
      if (s.typed === 'words') { // his next message is the answer; on such a screen, whatever it looks like
        state.telling = true
        save()
      }
      return
    }
    if (s.tick) return answered({ keys: state.answers[step]?.keys ?? [] })
    if (step === data.order[0] && key === 'tg') name = telegramName
    if (b.closing) {
      state.answers[step] = { key }
      if (!save()) return // saved before the send: a session that ends the questions meanwhile reads it
      let unsent: string | undefined
      try {
        const { plain, entities } = boldOf(b.closing[lang()], 0)
        const m = await send(() => d.api.sendMessage(d.ownerId()!, plain, ...(entities.length ? [{ entities }] : [])))
        ;(state.messages[step] ??= []).push(m.message_id)
      } catch (err) {
        if (!on) return
        line(step, 'send-failed', undefined, err)
        unsent = step
      }
      return finish(unsent)
    }
    return answered({ key })
  }

  // ── the greeting: as soon as Telegram lets the bot write ──

  const notAllowedYet = (err: unknown): boolean => err instanceof GrammyError && (err.error_code === 403 || (err.error_code === 400 && /chat not found|PEER_ID_INVALID/i.test(err.description)))

  async function greet(): Promise<boolean> {
    if (!on) return false
    if (greeted()) {
      await run()
      return true
    }
    const owner = d.ownerId()
    if (!owner) return false
    await learnName(owner)
    try {
      await run()
      return true
    } catch {
      return false
    }
  }

  /** The name on the first button: the installer's line; else his message's; else Telegram is asked (1.7 s on 24.12). */
  async function learnName(owner: string): Promise<void> {
    telegramName = personName(d.home) ?? telegramName
    if (telegramName) return
    try {
      const c = await d.api.getChat(owner, AbortSignal.timeout(3000) as never)
      telegramName = clipUtf16(c.first_name?.trim(), 40) || undefined
    } catch (err) {
      line(state.step, 'no-telegram-name', undefined, err)
    }
  }

  async function probe(): Promise<void> {
    const t0 = now()
    line(state.step, 'probe-start')
    while (on && !greeted() && now() - Date.parse(state.created) < PROBE_FOR_MS) {
      let pause = now() - t0 < PROBE_FAST_FOR_MS ? (d.probeEveryMs ?? 1000) : (d.probeSlowMs ?? 10_000)
      const owner = d.ownerId()
      try {
        if (owner) {
          await d.api.sendChatAction(owner, 'typing', undefined, AbortSignal.timeout(8000) as never)
          line(state.step, 'allowed', now() - t0)
          if (await inOrder(greet)) return
        }
      } catch (err) {
        if (err instanceof GrammyError && err.parameters?.retry_after) pause = Math.max(pause, err.parameters.retry_after * 1000)
        else if (!notAllowedYet(err)) line(state.step, 'probe-error', undefined, err)
      }
      await new Promise<void>(r => {
        const t = setTimeout(r, pause)
        wakeProbe = () => { clearTimeout(t); r() }
      })
    }
  }

  const mine = (m: TalkMessage): boolean => on && m.private && m.fromId === d.ownerId() && m.chatId === m.fromId

  /** One message of his, in its turn (inOrder). */
  async function hear(m: TalkMessage): Promise<Heard> {
    const body = m.text.trim()
    // The second script reads a readable rich message as typed text.
    const kind = data.version === 2 && m.kind === 'rich_message' ? 'text' : m.kind
    const isStart = kind === 'text' && /^\/start(@\w+)?(\s|$)/i.test(body)
    const words = (kind === 'text' || (kind === 'voice' && m.transcribed === true)) && !m.forwarded
    if (isStart) line(state.step, 'start-command')
    if (!greeted()) {
      // He wrote first, so the bot may write now. What he wrote before the question is no answer to it.
      telegramName ??= clipUtf16(m.firstName?.trim(), 40) || undefined
      const ok = await greet()
      wakeProbe?.()
      if (ok && (isStart || (words && isNotAnAnswer(body, data.words)))) return { consumed: true as const }
      return toAgent()
    }
    if (isStart) return { consumed: true as const }
    if (state.story && !state.story.over) {
      const stop = words && isOneOf(body, data.words.pause)
      // «thanks» after the session's answer is no more of the story.
      if (!stop && state.story.replies > 0 && words && isNotAnAnswer(body, data.words)) return { consumed: true as const }
      const r = toldStory(m.msgId)
      if (stop) {
        endStory()
        owed = state.story!.replies === 0
        delete state.story
        state.paused = true
        save()
      }
      return r
    }
    if (!state.open) {
      const { paused } = state
      // «pause» again: the question stays put off.
      if (paused && words && isOneOf(body, data.words.pause)) {
        const r = toAgent()
        repeatWanted = false
        return r
      }
      delete state.paused
      await run()
      // After a pause in his story: «go on» asked for this very question; anything else was written before it.
      if (paused && on && state.open) return words && isNotAnAnswer(body, data.words) ? { consumed: true as const } : toAgent()
    }
    if (!on || !state.open) return on ? toAgent() : null

    const s = screen()
    if (kind === 'location' && !m.forwarded && s.typed === 'place') return own(m.msgId, body)
    const isStory = s.typed === 'story' && STORY_KINDS.includes(kind)
    if (!words) return isStory ? toldStory(m.msgId) : toAgent()
    const said1 = Object.keys(s.buttons ?? {}).find(k => shown(k, s) && norm(labelOf(k, s)!) === norm(body))
    // «Sometimes?» is a question, not the button «Sometimes» (second script).
    const question = data.version === 2 && said1 !== undefined && body.includes('?') && !labelOf(said1, s)!.includes('?')
    const noAnswer = isNotAnAnswer(body, data.words)
    // After «another, I'll tell you» his words are the answer, a button's label too.
    const telling = state.telling === true && (!noAnswer || question)
    if (said1 && !s.buttons![said1].location && !question && !telling) {
      await choose(said1)
      return { consumed: true as const }
    }
    const { paused } = state
    delete state.paused
    if (isOneOf(body, data.words.pause)) {
      // «pause» is no place and no task; the agent answers it and the question waits, not repeated at once.
      const r = toAgent()
      repeatWanted = false
      state.paused = true
      save()
      return r
    }
    // A task («закажи такси») is no place and no yes or no: the agent takes it, the question waits.
    const answer = !body.includes('?') && body.length <= PLACE_MAX && !startsWithOneOf(body, data.words.task_starts)
    if (telling || (s.typed === 'any' && (!noAnswer || question))) return own(m.msgId, body)
    if (question) return toAgent()
    if (!noAnswer && isStory) return toldStory(m.msgId)
    const only = s.typed ? [] : s.rows!.flat()
    if (data.version === 2 && only.length === 1 && isOneOf(body, OK_WORDS)) {
      await choose(only[0])
      return { consumed: true as const }
    }
    if (s.typed === 'words' && answer && !(paused && noAnswer)) return own(m.msgId, body)
    if (noAnswer) {
      if (!state.asked_again) {
        state.asked_again = true
        await askAgain()
        return { consumed: true as const }
      }
      if (s.typed !== 'name') return toAgent()
      await answered({ key: 'none' })
      return { consumed: true as const }
    }
    if (s.typed === 'name') {
      const n = nameFrom(body, data.words)
      if (n === null) {
        line(state.step, 'answer')
        await answered({ key: 'none' })
        return { consumed: true as const }
      }
      if (!n) return toAgent()
      name = n
      return own(m.msgId, n)
    }
    if (s.typed === 'place' && answer) return own(m.msgId, body)
    if (s.typed === 'task') {
      // His own task ends the script: this very message is the hand-over, with its full envelope.
      state.answers[state.step] = { ...(state.answers[state.step]?.keys ? { keys: state.answers[state.step].keys } : {}), msg: m.msgId }
      const step = state.step
      const answers = answersLine()
      line(step, 'own-task')
      if (!close()) return null
      return { meta: { first_talk: 'done', first_talk_answers: safeAttr(answers) ?? '', first_talk_state: statePath } }
    }
    return toAgent()

    async function own(msg: number | undefined, text: string): Promise<{ consumed: true }> {
      if (msg != null) said.set(msg, text)
      line(state.step, 'answer')
      await answered({ msg })
      return { consumed: true as const }
    }
    function toAgent(): { meta: Record<string, string> } {
      repeatWanted = true
      askedAt = now()
      line(state.step, 'to-agent')
      return { meta: { first_talk_step: state.step } }
    }
  }

  function inTurn(job: () => Promise<Heard>): Promise<Heard> {
    return inOrder(job).catch(err => {
      line(state.step, 'message-failed', undefined, err)
      return null
    })
  }

  return {
    /** The script leads (or will lead) this install's first talk. */
    active: (): boolean => on,
    note: (event: string, ms?: number) => line(on ? state.step : '-', event, ms),
    /** There is a token: greet when allowed, or go on from the saved place. Once per process. */
    begin(): void {
      if (!on || started) return
      started = true
      void (async () => {
        if (!greeted()) return probe()
        if (state.answers[data.order[0]]?.key === 'tg' || state.step === data.order[0]) await learnName(d.ownerId()!)
        await inOrder(async () => {
          const a = state.answers[data.order[0]]
          name = a?.key === 'tg' ? telegramName : a?.msg != null ? nameFrom(wordsOf(a.msg) ?? '', data.words) ?? undefined : undefined
          if (state.paused) return // paused in his story: the question waits for his next message
          await run()
          hold() // a story still waiting for the session's answer
        })
      })().catch(err => line(state.step, 'begin-failed', undefined, err))
    },
    /** A press of the script's own buttons → true (handled, whatever came of it). */
    async onPress(p: TalkPress, toast: (text?: string) => Promise<unknown>): Promise<boolean> {
      if (!p.data.startsWith(PRESS)) return false
      const [step, key] = p.data.slice(PRESS.length).split(':')
      const mine = on && p.fromId === d.ownerId() && p.chatId === p.fromId && p.chatType === 'private'
      const t = mine && step === state.step ? data.screens[step].buttons?.[key]?.type?.[lang()] : undefined
      void toast(t).catch(() => {})
      if (!mine) return true
      await inOrder(async () => {
        // A press of an answered question changes nothing.
        if (!closedBySession() && state.open && step === state.step && data.screens[step].buttons?.[key]) await choose(key, p.messageId)
      }).catch(err => line(step, 'press-failed', undefined, err))
      return true
    },
    /** His message while the script runs. `consumed` → the session is not woken; `meta` → it is, with these attributes. */
    onMessage(m: TalkMessage): Promise<Heard> {
      return mine(m) ? inTurn(async () => (closedBySession() ? null : hear(m))) : Promise.resolve(null)
    },
    /** The words of a voice that reached the session as a placeholder while `step` was open or told. They move the script
     * only while that very question is still open, or that story still waited for. */
    onLateVoice(m: TalkMessage, step: string): Promise<Heard> {
      return mine(m)
        ? inTurn(async () => {
          if (closedBySession()) return null
          const told = state.story?.step === step && !state.story.over
          return told || (state.open && state.step === step) ? hear(m) : null
        })
        : Promise.resolve(null)
    },
    /** The agent answered him while a question is open → that question once more, after the agent's last message; it
     * answered his story → the next question. */
    onAgentReply(chatId: string): void {
      if (!on || chatId !== d.ownerId()) return
      askedAt = 0
      if (owed) { // the answer to a story the talk did not wait for: it repeats nothing
        owed = false
        return
      }
      const s = state.story
      if (s && !s.over) {
        if (!s.replies) line(s.step, 'story-answered', now() - s.at)
        s.replies += 1
        if (save() && s.replies >= s.parts) hold()
        return
      }
      if (!repeatWanted) return
      clearTimeout(repeatTimer)
      repeatTimer = setTimeout(() => {
        void inOrder(async () => {
          if (closedBySession() || !repeatWanted || !state.open) return
          repeatWanted = false
          await askAgain()
        }).catch(() => {})
      }, d.repeatAfterMs ?? 3000)
    },
  }
}

/** The channel token, waited for: `read` every 250 ms; taken when two reads in a row agree (never a half-written one). */
export async function waitForToken(read: () => string | undefined, everyMs = 250): Promise<string> {
  let last: string | undefined
  for (;;) {
    const t = read()
    if (t && t === last) return t
    last = t
    await new Promise(r => setTimeout(r, everyMs))
  }
}
