import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createTopicPackets, type TopicPacket } from './topic-packets'

const PACKET_MS = 15 * 60_000

const CHAT = '-1001'
let dir: string
let file: string
let t: number
let sent: TopicPacket[]
let logs: string[]
let fail: boolean
let subscribed: boolean
const make = () => createTopicPackets({
  file,
  watched: () => subscribed,
  notify: async p => { if (fail) throw new Error('pipe'); sent.push(p) },
  log: l => { logs.push(l) },
  now: () => t,
})
const m = (msgId: number, topic: number | undefined = 7, own = true, minutes: 15 | 30 = 15) => ({ chat: CHAT, topic, own, minutes, msgId, ts: `2026-12-25T09:00:0${msgId % 10}.000Z` })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-packets-'))
  file = join(dir, 'topic-packets.json')
  t = 1_000_000; sent = []; logs = []; fail = false; subscribed = true
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('topic packets', () => {
  test('A2: three messages → nothing before 15 minutes, then one wake with count 3 and the first time', async () => {
    const p = make()
    p.add(m(1)); t += 60_000; p.add(m(2)); p.add(m(3))
    t = 1_000_000 + PACKET_MS - 1
    await p.tick()
    expect(sent).toEqual([])
    t += 1
    await p.tick(); await p.tick()
    expect(sent.map(s => [s.count, s.since, s.last])).toEqual([[3, m(1).ts, 3]])
    p.add(m(4)) // the next message opens a new packet with its own 15 minutes
    await p.tick()
    expect(sent.length).toBe(1)
  })

  test('A2: a restart inside the 15 minutes loses nothing and does not move the time', async () => {
    const a = make(); a.add(m(1)); a.add(m(2))
    t += 5 * 60_000
    const b = make(); b.add(m(3))
    t = 1_000_000 + PACKET_MS
    await b.tick()
    expect(sent.map(s => s.count)).toEqual([3])
    const c = make(); await c.tick()
    expect(sent.length).toBe(1) // sent once, also across the next restart
  })

  test('two topics are two packets', async () => {
    const p = make(); p.add(m(1, 7)); p.add(m(2, 8)); p.add(m(3, 8))
    t += PACKET_MS
    await p.tick()
    expect(sent.map(s => [s.topic, s.count])).toEqual([[7, 1], [8, 2]])
  })

  test('a failed wake is sent on the next tick, with nothing lost', async () => {
    const p = make(); p.add(m(1)); t += PACKET_MS; fail = true
    await p.tick()
    expect(logs.length).toBe(1)
    fail = false; p.add(m(2))
    await p.tick()
    expect(sent.map(s => s.count)).toEqual([2])
  })

  test('unsubscribed meanwhile → no wake, the packet is gone', async () => {
    const p = make(); p.add(m(1)); subscribed = false; t += PACKET_MS
    await p.tick()
    expect(sent).toEqual([])
    expect(JSON.parse(readFileSync(file, 'utf8')).packets).toEqual([])
  })

  test('30 minutes: nothing at 15, one wake at 30; beside it a packet of 15', async () => {
    const p = make(); p.add(m(1, 7, true, 30)); p.add(m(2, 8))
    t += PACKET_MS; await p.tick()
    expect(sent.map(s => s.topic)).toEqual([8])
    t += PACKET_MS - 1; await p.tick()
    expect(sent.length).toBe(1)
    t += 1; await p.tick()
    expect(sent.map(s => s.topic)).toEqual([8, 7])
  })

  test('topics that follow the group share its packet, which names each place once; a restart and a failed wake keep them', async () => {
    const a = make(); a.add(m(1, 7, false)); a.add(m(2, 8, false)); a.add(m(3, 7, false)); a.add(m(4, 9))
    const b = make(); b.add({ ...m(5, undefined, false), topic: undefined })
    t += PACKET_MS; fail = true
    await b.tick()
    b.add(m(6, 10, false))
    fail = false; await b.tick()
    expect(sent.map(s => [s.topic, s.topics, s.count, s.last])).toEqual([[undefined, [7, 8, null, 10], 5, 6], [9, undefined, 1, 4]])
  })

  test('a broken file → one log line, a clean start', async () => {
    writeFileSync(file, '{broken')
    const p = make(); p.add(m(1)); t += PACKET_MS
    await p.tick()
    expect(logs.length).toBe(1)
    expect(sent.length).toBe(1)
  })
})
