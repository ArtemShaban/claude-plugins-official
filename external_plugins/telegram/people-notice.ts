/**
 * One line into the owner's DM when somebody new may give tasks in a group (D-1533, owner «Да» on tg 64028): the owner
 * notices a group that was changed without them. Read from the access list in force, so it does not depend on who
 * changed the list or how. Nothing to press.
 *
 * Two steps, so that a send that failed never hides the next change: observe() compares the rights with the known ones
 * at the start of the process and on every tick, and queues a line per change; each line then goes on its own schedule.
 *
 * A topic with settings of its own (group-access.ts, a piece of the entry) is compared like a group: before its first
 * settings it had what its group had, after its last ones it has it again. What the line about the group says in the same
 * moment is not said once more about its topics.
 *
 * STATE_DIR/people-told.json = {groups: {"<chat>" | "<chat>:<topic>": "all" | ["<id>", …]}, waiting: [{chat, topic?,
 * people}]}: the rights already seen and the lines not yet handed to Telegram. Read once, at start. No file or a broken one = the first start: the
 * rights ordinary groups have at that moment are taken as known, `people` of a team group are told.
 *
 * A line leaves the file right before its send, so a restart never repeats it; a refused one is put back. It is sent
 * only after Telegram has answered about the group's title: with no connection it waits instead of being lost.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { isUnknownOutcome } from './chat-store'
import { isTeamGroup, mayGiveTasks, topicsWithPiece, type GroupGatePolicy, type People } from './group-access'
import { clipUtf16 } from './text-clip'
import type { UiLang } from './ui-lang'

export const CHECK_MS = 5000
const RETRY_MS = 60_000
/** Names in one line; the rest is a number. */
const MAX_NAMES = 5

const TEXTS: Record<UiLang, { group: (g: string) => string; topic: (t: string, g: string) => string; all: string; some: (who: string) => string; more: string }> = {
  ru: {
    group: g => `Группа «${g}»`,
    topic: (t, g) => `Тема «${t}» в группе «${g}»`,
    all: 'задания теперь дают все. Это не ты? Напиши мне',
    some: who => `задания теперь дают и другие: ${who}. Это не ты? Напиши мне`,
    more: 'и ещё',
  },
  en: {
    group: g => `Group “${g}”`,
    topic: (t, g) => `Topic “${t}” in group “${g}”`,
    all: 'everyone can give me tasks now. Not you? Message me',
    some: who => `more people can give me tasks now: ${who}. Not you? Message me`,
    more: 'and more:',
  },
  id: {
    group: g => `Grup “${g}”`,
    topic: (t, g) => `Topik “${t}” di grup “${g}”`,
    all: 'sekarang semua orang bisa memberi saya tugas. Bukan Anda yang mengubahnya? Tulis ke saya',
    some: who => `yang sekarang juga bisa memberi saya tugas: ${who}. Bukan Anda yang mengubahnya? Tulis ke saya`,
    more: 'dan lainnya:',
  },
}

/** A title or a name is somebody else's text: one short line, no quotes of ours, nothing Telegram turns into a link. */
function plain(s: string, max: number): string {
  const one = s.replace(/[\p{C}\s]+/gu, ' ').replace(/[«»“”"]/g, '').replace(/\./g, '․').replace(/@/g, '＠').replace(/:/g, '：').trim()
  return clipUtf16(one, max)!
}

/** `topic` = the topic's name when the line is about one topic. */
export function noticeText(lang: UiLang, title: string, who: 'all' | string[], total = who.length, topic?: string): string {
  const t = TEXTS[lang]
  const g = plain(title, 64)
  const place = topic === undefined ? t.group(g) : t.topic(plain(topic, 64), g)
  if (who === 'all') return `${place}: ${t.all}`
  const names = who.map(n => plain(n, 40)).join(', ')
  return `${place}: ${t.some(total > who.length ? `${names} ${t.more} ${total - who.length}` : names)}`
}

/** The access list at one moment, everything from one read. */
export type AccessSnapshot = {
  groups: Record<string, GroupGatePolicy>
  owner: string | undefined
  coOwners: ReadonlySet<string>
}

export type PeopleNoticeDeps = {
  file: string
  /** undefined = the list is not readable now, nothing is concluded from it. */
  snapshot: () => AccessSnapshot | undefined
  /** The owner in force at this moment, asked right before a send; undefined = nobody may get the line now. */
  owner: () => string | undefined
  lang: () => UiLang
  /** From Telegram itself, never from a file; may reject. */
  title: (chat: string) => Promise<string | undefined>
  name: (chat: string, user: string) => Promise<string | undefined>
  /** The topic's name from the archive (Telegram has no question for it); undefined = not known. */
  topicName: (chat: string, topic: string) => string | undefined
  send: (owner: string, text: string) => Promise<unknown>
  log: (line: string) => void
  now?: () => number
}

/** A person's id, i.e. their private chat with the bot; a group's id is negative. */
const PRIVATE_CHAT = /^[1-9][0-9]{4,19}$/

type Waiting = { chat: string; topic?: string; people: People; retryAt: number; preparing?: true }

export function createPeopleNotice(deps: PeopleNoticeDeps): { tick: () => Promise<void> } {
  const now = deps.now ?? Date.now
  const known = new Map<string, People>()
  let waiting: Waiting[] = []
  let firstStart = false
  const rights = (v: unknown): People => (v === 'all' ? v : Array.isArray(v) ? v.filter(x => typeof x === 'string') : [])
  try {
    const j = JSON.parse(readFileSync(deps.file, 'utf8')) as { groups?: unknown; waiting?: unknown }
    if (j.groups == null || typeof j.groups !== 'object') throw new Error('`groups` is not an object')
    for (const [chat, people] of Object.entries(j.groups)) known.set(chat, rights(people))
    for (const w of Array.isArray(j.waiting) ? j.waiting : []) {
      if (typeof w?.chat === 'string' && rights(w.people).length) waiting.push({ chat: w.chat, ...(typeof w.topic === 'string' ? { topic: w.topic } : {}), people: rights(w.people), retryAt: 0 })
    }
  } catch (err) {
    firstStart = true
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') deps.log(`telegram channel: people-told.json unreadable, started anew: ${err}`)
  }

  function save(): void {
    try {
      mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 })
      const state = { groups: Object.fromEntries(known), waiting: waiting.map(({ chat, topic, people }) => ({ chat, topic, people })) }
      writeFileSync(`${deps.file}.tmp`, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
      renameSync(`${deps.file}.tmp`, deps.file)
    } catch (err) {
      deps.log(`telegram channel: people-told.json not written (a restart now may repeat or lose a line): ${err}`)
    }
  }

  function observe(): void {
    const s = deps.snapshot()
    if (!s) return
    let changed = firstStart
    const same = (a: People | undefined, b: People | undefined) => a !== undefined && b !== undefined && String(a) === String(b)
    /** Who of `people` is new to a place where `before` could; undefined = nobody. */
    const newIn = (people: People, before: People): People | undefined => {
      if (before === 'all') return undefined
      const fresh = people === 'all' ? people : people.filter(id => !before.includes(id) && id !== s.owner && !s.coOwners.has(id))
      return fresh.length ? fresh : undefined
    }
    const told = [...known.keys()].map(k => k.split(':'))
    for (const chat of new Set([...told.map(([c]) => c), ...Object.keys(s.groups)])) {
      const policy = s.groups[chat]
      const people = mayGiveTasks(policy)
      const before = known.get(chat) ?? []
      let fresh: People | undefined
      if (!same(people, before)) {
        changed = true
        if (people.length) known.set(chat, people)
        else known.delete(chat)
        fresh = firstStart && !isTeamGroup(policy) ? undefined : newIn(people, before)
        if (fresh) waiting.push({ chat, people: fresh, retryAt: 0 })
      }
      const pieces = topicsWithPiece(policy)
      for (const topic of new Set([...told.filter(([c, t]) => c === chat && t !== undefined).map(([, t]) => t), ...pieces])) {
        const key = `${chat}:${topic}`
        const here = mayGiveTasks(policy, topic)
        const was = known.get(key)
        // An empty list stays written while the topic has a piece: people who come back into force are new again.
        if (!pieces.includes(topic)) changed = known.delete(key) || changed
        else if (!same(here, was)) { known.set(key, here); changed = true }
        const newHere = newIn(here, was ?? before)
        const rest = newHere && fresh ? newIn(newHere, fresh) : newHere
        if (rest) waiting.push({ chat, topic, people: rest, retryAt: 0 })
      }
    }
    firstStart = false
    if (changed) save()
  }

  /** The group's title, or its number when Telegram refuses to name it (4xx). No answer at all → throws. */
  async function titleOf(chat: string): Promise<string> {
    try {
      return (await deps.title(chat)) || chat
    } catch (err) {
      if ((err as Error)?.name === 'GrammyError' && !isUnknownOutcome(err)) return chat
      throw err
    }
  }

  function later(w: Waiting, err: unknown): void {
    w.retryAt = now() + RETRY_MS
    deps.log(`telegram channel: a group's new people are not told to the owner yet, next try in a minute: ${err}`)
  }

  async function deliver(w: Waiting): Promise<void> {
    let owner: string | undefined
    let text: string
    w.preparing = true
    try {
      const title = await titleOf(w.chat)
      const who = w.people === 'all'
        ? w.people
        : await Promise.all(w.people.slice(0, MAX_NAMES).map(async id => (await deps.name(w.chat, id).catch(() => undefined)) || `id ${id}`))
      text = noticeText(deps.lang(), title, who, w.people.length, w.topic === undefined ? undefined : deps.topicName(w.chat, w.topic) || `№${w.topic}`)
      // From here to the send nothing is awaited: it goes to whoever is the owner now, in their own private chat.
      owner = deps.owner()
      if (!owner || !PRIVATE_CHAT.test(owner)) throw new Error('the owner has no known private chat')
    } catch (err) {
      return later(w, err)
    } finally {
      w.preparing = undefined
    }
    waiting = waiting.filter(x => x !== w)
    save()
    try {
      await deps.send(owner, text)
    } catch (err) {
      // Telegram may have delivered it all the same: never sent a second time (README, «A send whose outcome is unknown»).
      if (isUnknownOutcome(err)) {
        deps.log(`telegram channel: a group's new people: the line may or may not have reached the owner, not sent again: ${err}`)
        return
      }
      later(w, err)
      waiting.push(w)
      save()
    }
  }

  function check(): void {
    try {
      observe()
    } catch (err) {
      deps.log(`telegram channel: the groups' people not checked: ${err}`)
    }
  }
  check()

  return {
    /** Never throws. Resolves when the lines due now are sent or put off. */
    async tick(): Promise<void> {
      check()
      await Promise.all(waiting.filter(w => !w.preparing && w.retryAt <= now()).map(deliver))
    },
  }
}
