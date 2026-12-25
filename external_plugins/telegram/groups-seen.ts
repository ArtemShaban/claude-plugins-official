/**
 * The groups the bot is in (Sam App «Группы», sam-data dev/analysis/2026-12-25-samapp-groups-architect.md P2):
 * STATE_DIR/groups-seen.json = {groups: {"<chat>": SeenChat}}, 50 at most, atomic replace. Data for the screen, NEVER a
 * permission: nothing in this plugin reads it to decide anything. Sources: `my_chat_member` and any group message.
 *
 * `added_by` / `added_at` / `admin` are absent when unknown (the group was first seen by a message, e.g. before this
 * file existed). The bot left → the entry goes. The group changed its number → only the new one stays, with the old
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
  seen_at: string // ISO; refreshed at most once an hour
}
export type SeenChats = Record<string, SeenChat>

const MAX_GROUPS = 50
const SEEN_REFRESH_MS = 60 * 60 * 1000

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

/** The map after one update; the SAME object when nothing is worth a write. */
export function noteSeen(map: SeenChats, u: SeenUpdate, now: Date = new Date()): SeenChats {
  const src = u.my_chat_member ?? u.message
  if (!src || !isGroup(src.chat)) return map
  const id = String(src.chat.id)
  if (u.message?.migrate_to_chat_id != null) return moved(map, id, String(u.message.migrate_to_chat_id))
  const base = u.message?.migrate_from_chat_id != null ? moved(map, String(u.message.migrate_from_chat_id), id) : map
  const m = u.my_chat_member
  if (m && !isIn(m.new_chat_member)) {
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
  const same = prev != null && prev.title === next.title && prev.forum === next.forum && prev.admin === next.admin &&
    prev.added_by === next.added_by && prev.added_at === next.added_at &&
    now.getTime() - Date.parse(prev.seen_at) < SEEN_REFRESH_MS
  if (same) return base
  const out: SeenChats = { ...base, [id]: next }
  const extra = Object.keys(out).filter(k => k !== id).sort((a, b) => out[a].seen_at.localeCompare(out[b].seen_at))
  for (const k of extra.slice(0, Math.max(0, Object.keys(out).length - MAX_GROUPS))) delete out[k]
  return out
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

/** Never throws: a failed write is one log line and is tried again on the next change. */
export function createGroupsSeen(file: string, log: (line: string) => void): (u: SeenUpdate) => void {
  let map: SeenChats | undefined
  return u => {
    try {
      map ??= load(file, log)
      const next = noteSeen(map, u)
      if (next === map) return
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(`${file}.tmp`, JSON.stringify({ groups: next }, null, 2) + '\n', { mode: 0o600 })
      renameSync(`${file}.tmp`, file)
      map = next
    } catch (err) {
      log(`telegram channel: groups-seen.json not written: ${err}`)
    }
  }
}
