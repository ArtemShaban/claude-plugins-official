/**
 * Reading every 15 or 30 minutes (Sam App «Группы», sam-data dev/analysis/2026-12-25-samapp-groups-architect.md P3 and
 * 2026-12-30-groups-topics-spec.md P2). The first message of a place read so (group-access.ts readingOf) opens a packet;
 * 15 or 30 minutes later ONE wake names the count and the start time. A topic with its own «when» has its own packet;
 * the group and every topic that follows it share one, which lists those topics. Open packets live in
 * STATE_DIR/topic-packets.json, so a restart loses nothing: an overdue packet goes out on the first tick. A packet whose
 * place is no longer read by itself is dropped (the messages are in the archive). Ids and times only — never a byte of a message.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export type TopicPacket = {
  chat: string
  /** The topic whose own packet it is; absent = the group's. */
  topic?: number
  /** The group's packet: where its messages are, each place once; null = in no topic. */
  topics?: (number | null)[]
  count: number
  /** Time of the first message, ISO. */
  since: string
  /** Epoch ms when the wake is due. */
  due: number
  /** Id of the latest message. */
  last: number
}

export type PacketDeps = {
  file: string
  /** Asked at the moment of the wake: is the place still read by itself? */
  watched: (chat: string, topic: number | undefined) => boolean
  notify: (p: TopicPacket) => Promise<unknown>
  log: (line: string) => void
  now?: () => number
}

function isPacket(p: any): p is TopicPacket {
  const place = p?.topic === undefined
    ? Array.isArray(p?.topics) && p.topics.every((t: unknown) => t === null || Number.isInteger(t))
    : Number.isInteger(p.topic)
  return place && typeof p.chat === 'string' && Number.isInteger(p.count) &&
    typeof p.since === 'string' && Number.isFinite(p.due) && Number.isInteger(p.last)
}

export function createTopicPackets(deps: PacketDeps) {
  const now = deps.now ?? Date.now
  const key = (chat: string, topic: number | undefined) => `${chat}:${topic ?? ''}`
  const both = (a: TopicPacket, b: TopicPacket): TopicPacket => ({
    ...a, count: a.count + b.count, last: b.last,
    ...(a.topics ? { topics: [...new Set([...a.topics, ...(b.topics ?? [])])] } : {}),
  })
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
    /** One archived message. `own` = its topic has its own «when», so its own packet. */
    add(m: { chat: string; topic: number | undefined; own: boolean; minutes: 15 | 30; msgId: number; ts: string }): void {
      const place: Pick<TopicPacket, 'topic' | 'topics'> = m.own ? { topic: m.topic } : { topics: [m.topic ?? null] }
      const one: TopicPacket = { chat: m.chat, ...place, count: 1, since: m.ts, due: now() + m.minutes * 60_000, last: m.msgId }
      const k = key(m.chat, one.topic)
      const p = open.get(k)
      open.set(k, p ? both(p, one) : one)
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
            open.set(k, later ? both(p, later) : p)
          }
        }
        save()
      }
    },
  }
}
