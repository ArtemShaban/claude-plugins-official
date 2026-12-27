/**
 * One line into the owner's DM when somebody new may give tasks in a team group (D-1533, owner «Да» on tg 64028):
 * the owner notices a group that was changed without them. Read from the access list in force, so it does not depend on
 * who changed the list or how. Nothing to press.
 *
 * STATE_DIR/people-told.json = {groups: {"<chat>": "all" | ["<id>", …]}}: the rights already known. Read once, at start;
 * no file or an unreadable one = nothing known, so a lost file repeats a line and never swallows one. A right is
 * remembered only after its line was sent; a right taken away is forgotten, so giving it again is told again.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { isTeamGroup, peopleList, type GroupGatePolicy, type People } from './group-access'
import { clipUtf16 } from './text-clip'
import type { UiLang } from './ui-lang'

export const CHECK_MS = 5000
const RETRY_MS = 60_000
/** Names in one line; the rest is a number. */
const MAX_NAMES = 5

const TEXTS: Record<UiLang, { all: (group: string) => string; some: (group: string, who: string) => string; more: string }> = {
  ru: {
    all: g => `Группа «${g}»: задания теперь дают все. Это не ты? Напиши мне`,
    some: (g, who) => `Группа «${g}»: кто ещё теперь даёт задания: ${who}. Это не ты? Напиши мне`,
    more: 'и ещё',
  },
  en: {
    all: g => `Group “${g}”: everyone can give me tasks now. Wasn't it you? Write to me`,
    some: (g, who) => `Group “${g}”: who else can give me tasks now: ${who}. Wasn't it you? Write to me`,
    more: 'and more:',
  },
  id: {
    all: g => `Grup “${g}”: sekarang semua orang bisa memberi saya tugas. Bukan Anda yang mengubahnya? Tulis ke saya`,
    some: (g, who) => `Grup “${g}”: yang sekarang juga bisa memberi saya tugas: ${who}. Bukan Anda yang mengubahnya? Tulis ke saya`,
    more: 'dan lainnya:',
  },
}

/** A title or a name is somebody else's text: one short line, no quotes of ours, nothing Telegram turns into a link. */
function plain(s: string, max: number): string {
  const one = s.replace(/[\p{C}\s]+/gu, ' ').replace(/[«»“”"]/g, '').replace(/\./g, '․').replace(/@/g, '＠').replace(/:/g, '：').trim()
  return clipUtf16(one, max)!
}

export function noticeText(lang: UiLang, title: string, who: 'all' | string[], total = who.length): string {
  const t = TEXTS[lang]
  const g = plain(title, 64)
  if (who === 'all') return t.all(g)
  const names = who.map(n => plain(n, 40)).join(', ')
  return t.some(g, total > who.length ? `${names} ${t.more} ${total - who.length}` : names)
}

export type PeopleNoticeDeps = {
  file: string
  /** The groups of the access list in force; undefined = not readable now, nothing is concluded from it. */
  groups: () => Record<string, GroupGatePolicy> | undefined
  ownerId: () => string | undefined
  coOwners: () => ReadonlySet<string>
  lang: () => UiLang
  /** From Telegram itself, never from a file; may reject. */
  title: (chat: string) => Promise<string | undefined>
  name: (chat: string, user: string) => Promise<string | undefined>
  send: (owner: string, text: string) => Promise<unknown>
  log: (line: string) => void
  now?: () => number
}

export function createPeopleNotice(deps: PeopleNoticeDeps): { tick: () => Promise<void> } {
  const now = deps.now ?? Date.now
  const known = new Map<string, People>()
  let busy = false
  let retryAt = 0
  try {
    const g = (JSON.parse(readFileSync(deps.file, 'utf8')) as { groups?: unknown }).groups
    if (g == null || typeof g !== 'object') throw new Error('`groups` is not an object')
    for (const [chat, people] of Object.entries(g)) known.set(chat, peopleList(people))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') deps.log(`telegram channel: people-told.json unreadable, started anew: ${err}`)
  }

  function remember(chat: string, people: People): void {
    if (people.length) known.set(chat, people)
    else known.delete(chat)
    try {
      mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 })
      writeFileSync(`${deps.file}.tmp`, JSON.stringify({ groups: Object.fromEntries(known) }, null, 2) + '\n', { mode: 0o600 })
      renameSync(`${deps.file}.tmp`, deps.file)
    } catch (err) {
      deps.log(`telegram channel: people-told.json not written (a restart now would repeat the line): ${err}`)
    }
  }

  const ask = (p: Promise<string | undefined>) => p.catch(() => undefined)

  async function tell(chat: string, fresh: People): Promise<void> {
    const owner = deps.ownerId()
    if (!owner) throw new Error('the owner is unknown')
    const who = fresh === 'all'
      ? fresh
      : await Promise.all(fresh.slice(0, MAX_NAMES).map(async id => (await ask(deps.name(chat, id))) || `id ${id}`))
    const title = (await ask(deps.title(chat))) || chat
    await deps.send(owner, noticeText(deps.lang(), title, who, fresh.length))
  }

  return {
    /** Compare the list with what is known. A failed line is tried again in a minute. Never throws. */
    async tick(): Promise<void> {
      if (busy || now() < retryAt) return
      busy = true
      try {
        const groups = deps.groups()
        if (!groups) return
        for (const chat of new Set([...known.keys(), ...Object.keys(groups)])) {
          const policy = groups[chat]
          const people = isTeamGroup(policy) ? peopleList(policy.people) : []
          const before = known.get(chat) ?? []
          if (String(people) === String(before)) continue
          const had = (id: string) => before === 'all' || before.includes(id) || id === deps.ownerId() || deps.coOwners().has(id)
          const fresh = people === 'all' ? (before === 'all' ? [] : people) : people.filter(id => !had(id))
          if (fresh.length) await tell(chat, fresh)
          remember(chat, people)
        }
      } catch (err) {
        retryAt = now() + RETRY_MS
        deps.log(`telegram channel: a group's new people are not told to the owner yet, next try in a minute: ${err}`)
      } finally {
        busy = false
      }
    },
  }
}
