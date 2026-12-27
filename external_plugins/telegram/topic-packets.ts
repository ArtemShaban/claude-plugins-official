/**
 * Topic watch every 15 minutes (Sam App «Группы», sam-data dev/analysis/2026-12-25-samapp-groups-architect.md P3).
 * A subscription with `every: 15` (topic-watch.ts) opens a packet at its first message; 15 minutes later ONE wake names
 * the count and the start time. Open packets live in STATE_DIR/topic-packets.json, so a restart loses nothing: an
 * overdue packet goes out on the first tick. A packet whose subscription is gone by then is dropped (the messages are
 * in the archive). Ids and times only — never a byte of a message.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export type TopicPacket = {
  chat: string
  topic: number
  count: number
  /** Time of the first message, ISO. */
  since: string
  /** Epoch ms when the wake is due. */
  due: number
  /** Id of the latest message. */
  last: number
}

export const PACKET_MS = 15 * 60 * 1000

export type PacketDeps = {
  file: string
  /** Read at the moment of the wake: is the topic still subscribed in a team group? */
  watched: (chat: string, topic: number) => boolean
  notify: (p: TopicPacket) => Promise<unknown>
  log: (line: string) => void
  now?: () => number
}

function isPacket(p: any): p is TopicPacket {
  return p != null && typeof p.chat === 'string' && Number.isInteger(p.topic) && Number.isInteger(p.count) &&
    typeof p.since === 'string' && Number.isFinite(p.due) && Number.isInteger(p.last)
}

export function createTopicPackets(deps: PacketDeps) {
  const now = deps.now ?? Date.now
  const key = (chat: string, topic: number) => `${chat}:${topic}`
  const open = new Map<string, TopicPacket>()
  try {
    const list = (JSON.parse(readFileSync(deps.file, 'utf8')) as { packets?: unknown }).packets
    if (!Array.isArray(list)) throw new Error('`packets` is not a list')
    for (const p of list) if (isPacket(p)) open.set(key(p.chat, p.topic), p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') deps.log(`telegram channel: topic-packets.json unreadable, started anew: ${err}`)
  }

  function save(): void {
    try {
      mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 })
      writeFileSync(`${deps.file}.tmp`, JSON.stringify({ packets: [...open.values()] }, null, 2) + '\n', { mode: 0o600 })
      renameSync(`${deps.file}.tmp`, deps.file)
    } catch (err) {
      deps.log(`telegram channel: topic-packets.json not written (a restart now would lose the open packets): ${err}`)
    }
  }

  return {
    /** One archived message of a topic subscribed with `every: 15`. */
    add(m: { chat: string; topic: number; msgId: number; ts: string }): void {
      const k = key(m.chat, m.topic)
      const p = open.get(k)
      open.set(k, p
        ? { ...p, count: p.count + 1, last: m.msgId }
        : { chat: m.chat, topic: m.topic, count: 1, since: m.ts, due: now() + PACKET_MS, last: m.msgId })
      save()
    },
    /** Send every due packet. A failed wake stays open, with what came meanwhile, and goes out on the next tick. */
    async tick(): Promise<void> {
      for (const [k, p] of [...open]) {
        if (p.due > now()) continue
        open.delete(k)
        if (deps.watched(p.chat, p.topic)) {
          try {
            await deps.notify(p)
          } catch (err) {
            deps.log(`telegram channel: topic packet wake not delivered, will be tried again: ${err}`)
            const later = open.get(k)
            open.set(k, later ? { ...p, count: p.count + later.count, last: later.last } : p)
          }
        }
        save()
      }
    },
  }
}
