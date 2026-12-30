// access-lock.ts — D-528(b): the Telegram access list of a CLIENT container comes from a
// read-only lock the host binds at /etc/sam-telegram-access (on the Mac:
// /Users/clients/host-state/tg-access/<id>/, on a share the VM mounts read-only), never from
// the home copy the client's agent can write (spec sam-data
// dev/analysis/2026-10-10-row25-d528-spec.md §2 C, OB-01 / OB-04; store moved by
// dev/analysis/2026-10-16-row25-tg-access-lock-container-spec.md A′/B′).
// The client's OWN GROUPS are the one exception (D-1565, sam-data
// dev/analysis/2026-12-30-groups-inside-architect.md): his word on each group lives in his
// sam-data, which his agent can write; core writes it after his own press, the plugin only reads.
//
// Locked mode is decided once, at start: the REAL platform is linux AND something exists at
// LOCK_DIR. detectLockMode() itself reads no environment variable and no setting — its two
// parameters exist for the unit tests only and server.ts calls it with none (scar B-1,
// sam-data dev/analysis/2026-10-10-container-passwd-2-security.md).
//
// KNOWN LIMIT (security review F1, sam-data dev/analysis/2026-10-10-row25-security.md): this
// is not airtight against bun itself. bun's own BUN_OPTIONS (--preload) or a bunfig.toml
// `preload` in the plugin's working directory — which sits in the writable plugin cache of
// a client container — can rewrite process.platform before this module loads and turn
// locked mode OFF. That needs an agent that deliberately plants a bun config or env to get
// around the gate: the same deliberate-bypass class as patching the plugin in its writable
// cache or running its own poller. It is accepted and not closed here; closing it means a
// host relay (spec §4 E).
//
// In locked mode:
//  * the list is the lock file, re-read on every call (the admin's change applies live);
//  * a missing, unreadable or invalid lock delivers NOTHING (deny-all access) and writes one
//    stderr line per new reason — never a fall-back to the home copy or to «pairing»
//    (dev-rules §6: fail closed, security class);
//  * dmPolicy is never «pairing» (pairing counts as allowlist), `pending` is always empty;
//  * the owner id is the lock's `ownerChatId`; ownerGate() drops every update while the
//    client's config.json `user.telegram_chat_id` differs (an edited number makes the
//    agent deaf, never makes a new owner);
//  * groups: sam-data `state/tg-groups.json` = {"groups": {"<id>": entry | null}}, re-read on
//    every call, goes over the lock's groups — an entry = that group, null = not connected, a
//    group it does not name = as the lock has it. Our groups (support, alerts: they wake
//    nobody) are always as the lock has them. DM people, policy, owner and text options come
//    from the lock only; any other key of the file is ignored. No file = the lock's list; a
//    broken one = only our groups, one stderr line per new reason.
// Off mode (not linux, or nothing at LOCK_DIR) = today's behaviour, unchanged.
//
// Pure apart from the reads it is asked to make (same style as group-access.ts).

import { lstatSync, readFileSync } from 'fs'
import { join } from 'path'
import { samDataDir } from './voice-delivery'

export const LOCK_DIR = '/etc/sam-telegram-access'
export const LOCK_FILE_NAME = 'access.json'

export type LockMode = { locked: false } | { locked: true; file: string }

/**
 * Locked when the platform is linux and ANYTHING exists at `dir` (a folder normally; a file
 * or an unreadable entry fails closed — the lock file under it then reads as missing).
 * Server.ts passes nothing: process.platform and LOCK_DIR.
 */
export function detectLockMode(platform: string = process.platform, dir: string = LOCK_DIR): LockMode {
  if (platform !== 'linux') return { locked: false }
  try {
    lstatSync(dir)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { locked: false }
    // EACCES and the like: something is there and we cannot tell what — fail closed.
  }
  return { locked: true, file: join(dir, LOCK_FILE_NAME) }
}

/** The plugin's Access shape (server.ts) — only the fields the lock may carry. */
export type LockedAccess = {
  dmPolicy: 'allowlist' | 'disabled'
  allowFrom: string[]
  groups: Record<string, Record<string, unknown>>
  pending: Record<string, never>
  mentionPatterns?: string[]
  ackReaction?: string
  replyToMode?: 'off' | 'first' | 'all'
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
}

export type LockRead =
  // groupsBroken: the client's groups file is unusable, so `access` has only our groups.
  | { ok: true; access: LockedAccess; ownerChatId: string; groupsBroken?: true }
  | { ok: false; reason: string }

type Group = Record<string, unknown>

const USER_ID = /^[0-9]{1,20}$/
const OWNER_ID = /^[0-9]{5,20}$/
const GROUP_ID = /^-[0-9]{1,20}$/
const NOBODY = 'none'

/** Deny-all: dmPolicy disabled, nobody in allowFrom, no group — every inbound and outbound path refuses. */
export function denyAll(): LockedAccess {
  return { dmPolicy: 'disabled', allowFrom: [], groups: {}, pending: {} }
}

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(x => typeof x === 'string')
}

function isIdList(v: unknown, re: RegExp): v is string[] {
  return isStringList(v) && v.every(x => re.test(x))
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v)
}

// ["none"] = no member (the seed's support group, kit `--people none`): it matches no sender id.
function isNobody(allowFrom: unknown): boolean {
  return Array.isArray(allowFrom) && allowFrom.length === 1 && allowFrom[0] === NOBODY
}

/** Why `pol` under the key `gid` is no group of a list; null = it is one. */
function groupError(gid: string, pol: unknown): string | null {
  if (!GROUP_ID.test(gid)) return `group id ${JSON.stringify(gid)} is not a group chat id`
  if (!isObject(pol)) return `group ${gid}: policy is not an object`
  if (pol.allowFrom !== undefined && !isNobody(pol.allowFrom) && !isIdList(pol.allowFrom, USER_ID)) {
    return `group ${gid}: allowFrom is not a list of user ids`
  }
  return null
}

/** Validate the lock's JSON text. Anything unexpected → { ok:false } (the caller denies all). */
export function parseLock(raw: string): LockRead {
  let j: unknown
  try {
    j = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'not JSON' }
  }
  if (j == null || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: 'not a JSON object' }
  const o = j as Record<string, unknown>
  if (typeof o.ownerChatId !== 'string' || !OWNER_ID.test(o.ownerChatId)) {
    return { ok: false, reason: 'ownerChatId missing or not a Telegram user id' }
  }
  if (!isIdList(o.allowFrom, USER_ID)) return { ok: false, reason: 'allowFrom is not a list of user ids' }
  const groupsIn = o.groups ?? {}
  if (groupsIn == null || typeof groupsIn !== 'object' || Array.isArray(groupsIn)) {
    return { ok: false, reason: 'groups is not an object' }
  }
  const groups: Record<string, Group> = {}
  for (const [gid, pol] of Object.entries(groupsIn as Record<string, unknown>)) {
    const bad = groupError(gid, pol)
    if (bad) return { ok: false, reason: bad }
    groups[gid] = { ...(pol as Group) }
  }
  const access: LockedAccess = {
    // «pairing» (or anything else) counts as allowlist; only an explicit «disabled» is kept.
    dmPolicy: o.dmPolicy === 'disabled' ? 'disabled' : 'allowlist',
    allowFrom: [...o.allowFrom],
    groups,
    pending: {},
  }
  if (isStringList(o.mentionPatterns)) access.mentionPatterns = [...o.mentionPatterns]
  if (typeof o.ackReaction === 'string') access.ackReaction = o.ackReaction
  if (o.replyToMode === 'off' || o.replyToMode === 'first' || o.replyToMode === 'all') access.replyToMode = o.replyToMode
  if (typeof o.textChunkLimit === 'number') access.textChunkLimit = o.textChunkLimit
  if (o.chunkMode === 'length' || o.chunkMode === 'newline') access.chunkMode = o.chunkMode
  return { ok: true, access, ownerChatId: o.ownerChatId }
}

const readText = (p: string): string => readFileSync(p, 'utf8')

/** The client's groups file (D-1565). Derived from HOME only: no variable and no setting moves it (scar B-1). */
export function clientGroupsFile(home: string): string {
  return join(samDataDir(home), 'state', 'tg-groups.json')
}

/** The client's word per group; null = he took the bot out of it. */
export type ClientGroups = { ok: true; groups: Record<string, Group | null> } | { ok: false; reason: string }

/** Read + validate the client's groups file; no file = no word on any group. Never throws. */
export function readClientGroups(file: string, read: (p: string) => string = readText): ClientGroups {
  let raw: string
  try {
    raw = read(file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? { ok: true, groups: {} } : { ok: false, reason: `unreadable (${code ?? 'error'})` }
  }
  let j: unknown
  try {
    j = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'not JSON' }
  }
  if (!isObject(j) || !isObject(j.groups)) return { ok: false, reason: '`groups` is not an object' }
  for (const [gid, pol] of Object.entries(j.groups)) {
    const bad = groupError(gid, pol === null ? {} : pol) // null is a word too; its key is checked all the same
    if (bad) return { ok: false, reason: bad }
  }
  return { ok: true, groups: j.groups as Record<string, Group | null> }
}

/** Our support and alerts groups: they wake nobody. The same test as `ours` of core tools/lib/tg_groups.py look(). */
function isOurs(p: Group): boolean {
  return p.team !== true && (p.wakeOnMention === false || isNobody(p.allowFrom))
}

/** The groups in force: the client's word over the lock's list, except on our groups. A broken file → only ours. */
export function groupsInForce(lock: Record<string, Group>, client: ClientGroups): Record<string, Group> {
  const ours = Object.fromEntries(Object.entries(lock).filter(([, p]) => isOurs(p)))
  if (!client.ok) return ours
  const out = { ...lock }
  for (const [gid, p] of Object.entries(client.groups)) {
    if (p === null) delete out[gid]
    else out[gid] = p
  }
  return { ...out, ...ours }
}

/** Read + validate the lock file. Never throws. */
export function readLock(file: string, read: (p: string) => string = readText): LockRead {
  let raw: string
  try {
    raw = read(file)
  } catch (err) {
    return { ok: false, reason: `unreadable (${(err as NodeJS.ErrnoException).code ?? 'error'})` }
  }
  return parseLock(raw)
}

/**
 * The access to use in locked mode: the lock's list with the client's word on its groups over it
 * (`groupsFile`), or deny-all. One stderr line per NEW reason (a broken file does not flood the
 * log on every update; a fixed one re-arms it).
 */
export function lockedAccessReader(
  file: string,
  log: (line: string) => void,
  read?: (p: string) => string,
  groupsFile?: string,
): () => LockRead & { access: LockedAccess } {
  let lastReason: string | null = null
  let lastGroupsReason: string | null = null
  return () => {
    const r = readLock(file, read)
    if (r.ok) {
      lastReason = null
      if (groupsFile === undefined) return r
      const client = readClientGroups(groupsFile, read)
      const reason = client.ok ? null : client.reason
      if (reason !== null && reason !== lastGroupsReason) {
        log(`telegram channel: client groups ${groupsFile} ${reason} — only our groups stay (D-1565)\n`)
      }
      lastGroupsReason = reason
      r.access.groups = groupsInForce(r.access.groups, client)
      return client.ok ? r : { ...r, groupsBroken: true }
    }
    if (r.reason !== lastReason) {
      log(`telegram channel: access lock ${file} ${r.reason} — delivering nothing (D-528)\n`)
      lastReason = r.reason
    }
    return { ...r, access: denyAll() }
  }
}

/**
 * Owner check on every inbound update in locked mode (OB-04): pass only when the lock is valid
 * and the client's config.json owner id equals the lock's ownerChatId.
 */
export function ownerGate(configChatId: string | undefined, lock: LockRead): { pass: true } | { pass: false; reason: string } {
  if (!lock.ok) return { pass: false, reason: `the access lock is invalid (${lock.reason})` }
  if (configChatId === undefined) return { pass: false, reason: 'config.json user.telegram_chat_id unreadable or unset' }
  if (configChatId !== lock.ownerChatId) {
    return { pass: false, reason: 'config.json user.telegram_chat_id differs from the owner the admin set' }
  }
  return { pass: true }
}

/**
 * The owner id in force (voice trust per call; the secretary once at start — AC-10). Off → the
 * config.json id. Locked → the lock's ownerChatId; a lock missing, unreadable or invalid →
 * undefined (no owner: voices are data, the secretary stays off) — never the config id.
 */
export function lockOwnerId(
  mode: LockMode,
  lockedRead: (() => LockRead) | null,
  configChatId: string | undefined,
): string | undefined {
  if (!mode.locked) return configChatId
  if (!lockedRead) return undefined
  const r = lockedRead()
  return r.ok ? r.ownerChatId : undefined
}

/**
 * The one place that picks the access source (server.ts loadAccess). Locked → the lock reader
 * ONLY (deny-all when it fails); the home reader is never called. Off → the home reader.
 */
export function chooseAccess<H>(
  mode: LockMode,
  lockedRead: (() => { access: LockedAccess }) | null,
  homeRead: () => H,
): LockedAccess | H {
  if (mode.locked) return lockedRead ? lockedRead().access : denyAll()
  return homeRead()
}
