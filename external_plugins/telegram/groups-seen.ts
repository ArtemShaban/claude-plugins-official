/**
 * The groups the bot is in (Sam App «Группы», sam-data dev/analysis/2026-12-25-samapp-groups-architect.md P2):
 * STATE_DIR/groups-seen.json = {topics_obeyed: true, groups: {"<chat>": SeenChat}}, 50 at most, atomic replace. Data for
 * the screen and for core tools/store_completeness.py (`sees_all`), NEVER a permission: nothing in this plugin reads it
 * to decide anything. `topics_obeyed` is the one thing core decides by (sam-data
 * dev/analysis/2026-12-30-groups-topics-spec.md P8): this plugin obeys the settings of a topic (group-access.ts
 * placeInForce). An older plugin writes the file without it, and core then lets nobody change a group. It is written
 * when the bot starts polling and with every write. Sources: `my_chat_member`, any group message, one getChatMember per group whose `sees_all` is unknown,
 * and one getChat per group of the access list that has no name here (D-1565: a quiet group never sends an update).
 *
 * `added_by` / `added_at` / `admin` are absent when unknown (the group was first seen by a message, e.g. before this
 * file existed, or only its name was asked). The bot left → the entry goes, unless the group is still on the access
 * list: then its name and topics stay and the other facts go. The group changed its number → only the new one stays, with the old
 * entry's adder. Titles are the members' text: data, never written to a log.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export type SeenChat = {
  title: string
  /** The group has topics. */
  forum: boolean
  added_by?: string
  added_at?: string // ISO
  admin?: boolean
  /** The bot gets every message there (it is an administrator, or its privacy mode is off); absent = not known. */
  sees_all?: boolean
  /** ISO: when a `my_chat_member` update turned `sees_all` true; kept while it stays true. Earlier messages the bot
   *  never got are not a loss (store_completeness.py). */
  sees_all_since?: string
  seen_at: string // ISO; refreshed at most once an hour
}
export type SeenChats = Record<string, SeenChat>

const MAX_GROUPS = 50
const SEEN_REFRESH_MS = 60 * 60 * 1000
/** A getChat that got no answer is asked again after this pause, not sooner. */
export const NAME_RETRY_MS = 60_000

type Chat = { id: number; type: string; title?: string; is_forum?: boolean }
type Member = { status: string; is_member?: boolean }
/** The slices of a Telegram update read here. */
export type SeenUpdate = {
  message?: { chat: Chat; migrate_to_chat_id?: number; migrate_from_chat_id?: number }
  my_chat_member?: { chat: Chat; from: { id: number }; date: number; old_chat_member: Member; new_chat_member: Member }
}

const isGroup = (c: Chat) => c.type === 'group' || c.type === 'supergroup'
const isIn = (m: Member) =>
  m.status === 'member' || m.status === 'administrator' || m.status === 'creator' || (m.status === 'restricted' && m.is_member === true)

function moved(map: SeenChats, from: string, to: string): SeenChats {
  const { [from]: old, ...rest } = map
  if (!old) return map
  const { added_by, added_at, ...oldRest } = old
  // The new number's own facts win, except who added the bot: the change of number is not an adding.
  return { ...rest, [to]: { ...oldRest, ...rest[to], ...(added_by != null ? { added_by, added_at } : {}) } }
}

/** `sees_all` from the bot's own member status; `privacyOff` = getMe's can_read_all_group_messages. */
function seesAll(status: unknown, privacyOff: boolean | undefined): boolean | undefined {
  if (status === 'administrator' || status === 'creator') return true
  return status === 'member' || status === 'restricted' ? privacyOff : undefined
}

/** `map` with at most MAX_GROUPS entries: the longest unseen go, never `id`. */
function capped(map: SeenChats, id: string): SeenChats {
  const extra = Object.keys(map).filter(k => k !== id).sort((a, b) => map[a].seen_at.localeCompare(map[b].seen_at))
  for (const k of extra.slice(0, Math.max(0, Object.keys(map).length - MAX_GROUPS))) delete map[k]
  return map
}

/** The map after one update; the SAME object when nothing is worth a write. `keep` = the group is on the access list. */
export function noteSeen(
  map: SeenChats, u: SeenUpdate, now: Date = new Date(), privacyOff?: boolean, keep?: (chat: string) => boolean,
): SeenChats {
  const src = u.my_chat_member ?? u.message
  if (!src || !isGroup(src.chat)) return map
  const id = String(src.chat.id)
  if (u.message?.migrate_to_chat_id != null) return moved(map, id, String(u.message.migrate_to_chat_id))
  const base = u.message?.migrate_from_chat_id != null ? moved(map, String(u.message.migrate_from_chat_id), id) : map
  const m = u.my_chat_member
  if (m && !isIn(m.new_chat_member)) {
    const title = (src.chat.title ?? base[id]?.title ?? '').slice(0, 255)
    if (title && keep?.(id)) {
      const forum = base[id]?.forum ?? src.chat.is_forum === true
      return capped({ ...base, [id]: { title, forum, seen_at: now.toISOString() } }, id)
    }
    if (!base[id]) return base
    const { [id]: _gone, ...rest } = base
    return rest
  }
  const prev = base[id]
  const next: SeenChat = {
    ...prev,
    title: (src.chat.title ?? prev?.title ?? '').slice(0, 255),
    forum: src.chat.is_forum === true,
    ...(m ? { admin: m.new_chat_member.status === 'administrator' } : {}),
    ...(m && !isIn(m.old_chat_member)
      ? { added_by: String(m.from.id), added_at: new Date(m.date * 1000).toISOString() }
      : {}),
    seen_at: now.toISOString(),
  }
  if (m) {
    const all = seesAll(m.new_chat_member.status, privacyOff)
    if (all === undefined) delete next.sees_all
    else next.sees_all = all
    if (all !== true) delete next.sees_all_since
    else if (seesAll(m.old_chat_member.status, privacyOff) !== true) next.sees_all_since = new Date(m.date * 1000).toISOString()
  }
  const same = prev != null && prev.title === next.title && prev.forum === next.forum && prev.admin === next.admin &&
    prev.sees_all === next.sees_all && prev.sees_all_since === next.sees_all_since &&
    prev.added_by === next.added_by && prev.added_at === next.added_at &&
    now.getTime() - Date.parse(prev.seen_at) < SEEN_REFRESH_MS
  if (same) return base
  return capped({ ...base, [id]: next }, id)
}

function load(file: string, log: (line: string) => void): SeenChats {
  try {
    const g = (JSON.parse(readFileSync(file, 'utf8')) as { groups?: unknown }).groups
    if (g == null || typeof g !== 'object' || Array.isArray(g)) throw new Error('`groups` is not an object')
    return Object.fromEntries(Object.entries(g as SeenChats).filter(([, v]) => v != null && typeof v?.seen_at === 'string'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log(`telegram channel: groups-seen.json unreadable, started anew: ${err}`)
    return {}
  }
}

export type BotRights = {
  /** getMe's can_read_all_group_messages: the bot's privacy mode is off. */
  privacyOff: () => boolean | undefined
  /** The bot's own member status in a chat (getChatMember). */
  status: (chat: string) => Promise<unknown>
  /** getChat's answer: `title` and `is_forum` are read from it. */
  chat?: (chat: string) => Promise<unknown>
  /** The group is on the access list in force (or that cannot be told right now). */
  listed?: (chat: string) => boolean
}

/** Telegram answered that it will not tell: a repeat brings the same. */
function isRefusal(err: unknown): boolean {
  const e = err as { name?: unknown; error_code?: unknown } | null | undefined
  return e?.name === 'GrammyError' && (e.error_code === 400 || e.error_code === 403)
}

export type GroupsSeen = {
  /** One update of Telegram. */
  (u: SeenUpdate): void
  /** This process has begun to obey the groups: write the mark now, not with the next change. */
  mark: () => void
  /** Ask Telegram how those of `chats` (the groups of the access list) are called that have no name here. */
  nameGroups: (chats: string[]) => void
}

/**
 * Never throws: a failed write is one log line and is tried again on the next change. A group whose `sees_all` is
 * unknown is asked about once per process; a failed question leaves the value absent. A group without a name is asked
 * about once per process too, unless the question got no answer: then again after NAME_RETRY_MS.
 */
export function createGroupsSeen(file: string, log: (line: string) => void, bot?: BotRights, now: () => number = Date.now): GroupsSeen {
  let map: SeenChats | undefined
  const asked = new Set<string>()
  const write = (next: SeenChats) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(`${file}.tmp`, JSON.stringify({ topics_obeyed: true, groups: next }, null, 2) + '\n', { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
    map = next
  }
  const ask = (id: string) => {
    if (!bot || asked.has(id) || !map?.[id] || map[id].sees_all !== undefined) return
    asked.add(id)
    void (async () => {
      const all = seesAll(await bot.status(id), bot.privacyOff())
      const entry = map?.[id]
      // A my_chat_member update that came meanwhile wins over this answer.
      if (all === undefined || !entry || entry.sees_all !== undefined) return
      write({ ...map, [id]: { ...entry, sees_all: all } })
    })().catch(() => log("telegram channel: groups-seen: the bot's rights in a group were not read or written"))
  }
  const named = new Set<string>() // asked: in flight, answered or refused
  const retryAt = new Map<string, number>()
  async function askName(id: string): Promise<void> {
    try {
      const got = (await bot!.chat!(id) ?? {}) as { title?: unknown; is_forum?: unknown }
      const prev = map![id]
      // A name that came with a message meanwhile wins.
      if (prev?.title || typeof got.title !== 'string' || !got.title) return
      const entry = { ...prev, title: got.title.slice(0, 255), forum: got.is_forum === true, seen_at: prev?.seen_at ?? new Date(now()).toISOString() }
      write(capped({ ...map, [id]: entry }, id))
    } catch (err) {
      if (isRefusal(err)) return log(`telegram channel: groups-seen: Telegram does not tell how group ${id} is called: ${err}`)
      if (!retryAt.has(id)) log(`telegram channel: groups-seen: the name of group ${id} not read or written, asked again later: ${err}`)
      retryAt.set(id, now() + NAME_RETRY_MS)
      named.delete(id)
    }
  }
  const note = (u: SeenUpdate) => {
    try {
      map ??= load(file, log)
      const next = noteSeen(map, u, new Date(), bot?.privacyOff(), bot?.listed)
      if (next !== map) write(next)
      const chat = u.my_chat_member?.chat ?? u.message?.chat
      const left = u.my_chat_member != null && !isIn(u.my_chat_member.new_chat_member)
      if (chat && !left) ask(String(u.message?.migrate_to_chat_id ?? chat.id))
    } catch (err) {
      log(`telegram channel: groups-seen.json not written: ${err}`)
    }
  }
  const nameGroups = (chats: string[]) => {
    if (!bot?.chat) return
    map ??= load(file, log)
    for (const id of chats) {
      if (map[id]?.title || named.has(id) || now() < (retryAt.get(id) ?? 0)) continue
      named.add(id)
      void askName(id)
    }
  }
  const mark = () => {
    try {
      map ??= load(file, log)
      write(map)
    } catch (err) {
      log(`telegram channel: groups-seen.json not written: ${err}`)
    }
  }
  return Object.assign(note, { mark, nameGroups })
}
