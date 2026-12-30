/**
 * Groups and their topics on the real server (sam-data dev/analysis/2026-12-30-groups-topics-spec.md A1–A4, A6): who
 * wakes Sam where and with what, packets, writing, entries of the old shape. The table is shared with core:
 * group-places.cases.json. STATE ISOLATION: group-server.fake.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import CASES from './group-places.cases.json'
import { MEMBER_BOUND, TOPIC_MEMBER_BOUND } from './group-access'
import { body, ids, install, message, type Note } from './group-server.fake'

const inTopic = (topic: string | number | null) => (topic === null ? {} : { message_thread_id: Number(topic), is_topic_message: true })
const say = (chat: number, who: string, kind: string, topic: string | number | null = null) => message(chat, who, { ...body(kind), ...inTopic(topic) })
const idOf = (n: Note) => Number(n.meta.message_id ?? /msg (\d+)/.exec(n.content)?.[1])
const TEAM = { team: true, requireMention: true, allowFrom: ['none'] }
const packetsOf = (it: { stateDir: string }): any[] => {
  const f = join(it.stateDir, 'topic-packets.json')
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).packets : []
}
const settle = () => new Promise(r => setTimeout(r, 700))
type Install = ReturnType<typeof install>
/** Feed, wait for the archive, then what each message woke: the attributes that matter, or null. */
async function woken(it: Install, chat: number, us: { update_id: number }[]) {
  it.feed(us)
  await it.until('all archived', () => us.every(u => it.archived(chat).some(l => l.msg_id === u.update_id)))
  await settle()
  return us.map(u => {
    const n = it.notes.filter(x => idOf(x) === u.update_id)
    if (n.length > 1) return 'twice'
    if (n.length === 0) return null
    const { event, group_mode, member_bound, no_mention, read_only } = n[0].meta
    return [event === 'topic' ? 'read' : group_mode ?? 'no mode', member_bound === TOPIC_MEMBER_BOUND && 'topic bound', member_bound === MEMBER_BOUND && 'group bound',
      no_mention && 'no_mention', read_only && 'read_only'].filter(Boolean).join(' ')
  })
}

describe('A1: who wakes Sam in a group and in a topic', () => {
  const entries = [...new Set(CASES.wakes.map(c => JSON.stringify(c.entry)))]
  const chatOf = (c: { entry: unknown }) => -1005000000001 - entries.indexOf(JSON.stringify(c.entry))
  const it = install(true, Object.fromEntries(CASES.wakes.map(c => [String(chatOf(c)), c.entry])))
  const rows = CASES.wakes.map(c => ({ ...c, u: say(chatOf(c), c.from, c.message, c.topic) }))
  beforeAll(async () => {
    await it.start()
    it.feed(rows.map(r => r.u))
    const last = rows.at(-1)!
    await it.until('the last one', () => it.archived(chatOf(last)).some(l => l.msg_id === last.u.update_id))
    await settle()
  }, 60000)
  afterAll(async () => { await it.stop(); it.clean() })

  test(`${rows.length} rows of the shared table: the wake, the bound, no_mention, read_only`, () => {
    const got = new Map(it.notes.map(n => [idOf(n), n]))
    const wrong = rows.flatMap(r => {
      const m = got.get(r.u.update_id)?.meta
      const wake = !m ? null : m.event === 'topic' ? 'read' : m.group_mode === 'member' && m.member_bound === TOPIC_MEMBER_BOUND ? 'member_topic' : m.group_mode
      const want = r.wake === 'packet' ? null : r.wake
      const ok = wake === want && (m?.no_mention === '1') === r.no_mention && (m?.read_only === '1') === r.read_only
      return ok ? [] : [`${r.id} ${r.from} ${r.message}: ${wake} ${JSON.stringify(m)}`]
    })
    expect(wrong).toEqual([])
    expect(it.notes.length).toBe(rows.filter(r => r.wake && r.wake !== 'packet').length)
  })
  test('what goes into a packet is counted there, nothing else', () => {
    const want: Record<string, number> = {}
    for (const r of rows) if (r.wake === 'packet') want[chatOf(r)] = (want[chatOf(r)] ?? 0) + 1
    expect(Object.fromEntries(packetsOf(it).map(p => [p.chat, p.count]))).toEqual(want)
  })
  test("the plugin's own 👀: only where he was called and may write", () => {
    const acked = it.calls().filter(c => c.startsWith('setMessageReaction')).map(c => JSON.parse(c.slice(19)).message_id)
    const want = rows.filter(r => ['team', 'member', 'member_topic'].includes(r.wake!) && !r.no_mention && !r.read_only).map(r => r.u.update_id)
    expect(acked.sort()).toEqual(want.sort())
  })
})

describe('A2, A6: one live install', () => {
  const G = -1006000000001
  const OLD = -1006000000002 // the shape of an old group: its members wake Sam, no mode
  const OLD_PACKET = -1006000000003
  const BROKEN = -1006000000004
  const old = { requireMention: false, allowFrom: [ids.owner, ids.person] }
  const groups = {
    [G]: { ...TEAM, topics: { '7': { requireMention: false, people: [ids.topic_person] }, '9': { requireMention: true } } },
    [OLD]: { ...old, topics: { '7': { requireMention: true, postPolicy: 'gated', people: [] } } },
    [OLD_PACKET]: { ...old, requireMention: true, every: 15 },
    [BROKEN]: { ...TEAM, requireMention: false, people: 'all', topics: { '7': { every: 'СЕКРЕТ' } } },
  }
  const it = install(false, groups)
  const watches = join(it.data, 'state', 'tg-topic-watches.json')
  const lines = JSON.stringify({ watches: { [G]: { '5': { since: 'x' }, '7': { since: 'x', every: 15 }, '9': { since: 'x' } }, [OLD]: { '7': { since: 'x' } } } })
  beforeAll(async () => { writeFileSync(watches, lines); await it.start() }, 60000)
  afterAll(async () => { await it.stop(); it.clean() })

  test('P8: the mark stands in groups-seen.json from the start, before any update', async () => {
    const f = join(it.stateDir, 'groups-seen.json')
    await it.until('the mark', () => existsSync(f))
    expect(JSON.parse(readFileSync(f, 'utf8')).topics_obeyed).toBe(true)
  })
  test('A2: Masha of topic 7 only: her plain words wake there with the bound of the topic, in topic 8 and General they are kept', async () => {
    expect(await woken(it, G, [say(G, 'topic_person', 'plain', 7), say(G, 'topic_person', 'at', 8), say(G, 'topic_person', 'plain'), say(G, 'other', 'plain', 7)]))
      .toEqual(['member topic bound no_mention', null, null, 'read'])
  })
  test('R4: a topic subscribed before: his plain words are his, the others are read; the own «when» of a topic wins over the line', async () => {
    expect(await woken(it, G, [say(G, 'owner', 'plain', 5), say(G, 'other', 'at', 5), say(G, 'owner', 'plain', 9), say(G, 'owner', 'at', 9)]))
      .toEqual(['team no_mention', 'read', null, 'team'])
  })
  test('P7: topic_watch is refused both ways where he has set «when» himself, and works in another topic', async () => {
    for (const watch of [true, false]) {
      expect(await it.call('topic_watch', { chat: String(G), topic: 9, watch })).toMatchObject({ error: true, text: expect.stringContaining('set by its owner') })
    }
    expect(readFileSync(watches, 'utf8')).toBe(lines)
    expect((await it.call('topic_watch', { chat: String(G), topic: 11, watch: false })).error).toBe(false)
  })
  test('A6: an old entry wakes as before, its topics and lines count for nothing; the packet is the only new thing', async () => {
    expect(await woken(it, OLD, [say(OLD, 'person', 'plain'), say(OLD, 'person', 'plain', 7), say(OLD, 'other', 'at'), say(OLD, 'owner', 'forwarded_at')]))
      .toEqual(['no mode', 'no mode', null, 'no mode'])
    expect((await it.call('reply', { chat_id: String(OLD), text: 'да', message_thread_id: 7 })).error).toBe(false)
    expect(await woken(it, OLD_PACKET, [say(OLD_PACKET, 'person', 'at'), say(OLD_PACKET, 'person', 'plain'), say(OLD_PACKET, 'other', 'at')])).toEqual(['no mode', null, null])
    expect(packetsOf(it).map(p => [p.chat, p.topics, p.count])).toEqual([[String(OLD_PACKET), [null], 2]])
  })
  test('R5: a piece that cannot be read: only an @ of the owner wakes, nothing is written; one stderr line without its value', async () => {
    expect(await woken(it, BROKEN, [say(BROKEN, 'other', 'at', 7), say(BROKEN, 'owner', 'plain', 7), say(BROKEN, 'owner', 'at', 7), say(BROKEN, 'other', 'plain', 8)]))
      .toEqual([null, null, 'team read_only', 'member group bound no_mention'])
    const said = it.stderr().split('\n').filter(l => l.includes('cannot be read'))
    expect(said.length).toBe(1)
    expect(said[0]).toContain(`topic 7 of group ${BROKEN}`)
    expect(said[0]).not.toContain('СЕКРЕТ')
  })
  test('A6: nothing here wrote the list or the subscriptions', () => {
    expect(readFileSync(watches, 'utf8')).toBe(lines)
    expect(JSON.parse(readFileSync(join(it.stateDir, 'access.json'), 'utf8')).groups).toEqual(JSON.parse(JSON.stringify(groups)))
  })
  // The last one: it changes the list.
  test('A2: an entry changed while the server runs counts from the next message', async () => {
    it.list({ ...groups, [G]: { ...TEAM, topics: { '7': { requireMention: true, people: [ids.topic_person] } } } })
    expect(await woken(it, G, [say(G, 'topic_person', 'plain', 7), say(G, 'topic_person', 'at', 7), say(G, 'owner', 'plain', 9)]))
      .toEqual([null, 'member topic bound', 'team no_mention'])
  })
})

describe('A3: packets of a group and of a topic', () => {
  const G = -1007000000001
  const PLAIN = -1007000000002 // a group without topics
  const group = { ...TEAM, every: 15, topics: { '7': { requireMention: true, every: 30 } } }
  const it = install(false, { [G]: group, [PLAIN]: { ...TEAM, every: 30 } })
  const file = join(it.stateDir, 'topic-packets.json')
  const reads = () => it.notes.filter(n => n.meta.event === 'topic').map(n => n.content)
  /** Restart with every open packet moved so many minutes back, on an own clock. */
  async function later(minutes: number) {
    await it.stop()
    writeFileSync(file, JSON.stringify({ packets: packetsOf(it).map(p => ({ ...p, due: p.due - minutes * 60_000 })) }))
    await it.start()
    await new Promise(r => setTimeout(r, 6500)) // one tick
  }
  beforeAll(() => it.start(), 60000)
  afterAll(async () => { await it.stop(); it.clean() })

  test('two following topics and General → one wake at 15 minutes that names all three; the own topic → at 30; an @ wakes at once; a restart loses nothing', async () => {
    const thread = message(PLAIN, 'other', { ...body('plain'), message_thread_id: 55 })
    expect(await woken(it, G, [say(G, 'other', 'plain', 8), say(G, 'owner', 'plain', 9), say(G, 'bot', 'plain'), say(G, 'other', 'plain', 7), say(G, 'owner', 'at', 8)]))
      .toEqual([null, null, null, null, 'team'])
    expect(await woken(it, PLAIN, [thread])).toEqual([null])
    await later(14)
    expect(reads()).toEqual([])
    await later(1)
    expect(reads().length).toBe(1)
    expect(reads()[0]).toContain(`group ${G} (topics 8, 9 and General) since`)
    expect(reads()[0]).toContain(': 3, last msg')
    await later(15)
    expect(reads().slice(1).map(l => /in ((?:topic \d+ of )?group .*?) since/.exec(l)![1]).sort()).toEqual([`group ${PLAIN}`, `topic 7 of group ${G}`].sort())
  }, 60000)

  test('at its time the place waits for an @ again → no wake', async () => {
    const before = reads().length
    await woken(it, G, [say(G, 'other', 'plain', 8), say(G, 'other', 'plain', 7)])
    it.list({ [G]: { ...TEAM, topics: { '7': { requireMention: true } } } })
    await later(30)
    expect(reads().length).toBe(before)
    expect(packetsOf(it)).toEqual([])
  }, 60000)
})

describe('A4: writing by place', () => {
  const WRITES = -1008000000001 // its topic 7 is read-only
  const READS = -1008000000002 // its topic 7 may be written to
  const groups = {
    [WRITES]: { ...TEAM, topics: { '7': { postPolicy: 'gated' } } },
    [READS]: { ...TEAM, postPolicy: 'gated', topics: { '7': { postPolicy: 'open' } } },
  }
  const it = install(false, groups)
  const at: Record<string, { topic: number; general: number }> = {}
  let doc: string
  beforeAll(async () => {
    doc = join(it.data, 'note.txt')
    writeFileSync(doc, 'x')
    await it.start()
    for (const g of [WRITES, READS]) {
      const us = [say(g, 'other', 'plain', 7), say(g, 'other', 'plain')]
      await woken(it, g, us)
      at[g] = { topic: us[0].update_id, general: us[1].update_id }
    }
  }, 60000)
  afterAll(async () => { await it.stop(); it.clean() })
  const posts = () => it.calls().filter(c => /^(send|setMessageReaction|editMessage)/.test(c)).length
  type Ways = Record<string, [string, Record<string, unknown>]>
  const ways = (msg: number, topic?: number): Ways => ({
    'only reply_to': ['reply', { text: 'x', reply_to: String(msg) }],
    'a file': ['reply', { text: 'x', reply_to: String(msg), files: [doc] }],
    'a voice': ['reply', { text: 'x', reply_to: String(msg), voice: true }],
    'a checklist': ['reply', { text: 'x', reply_to: String(msg), checklist: ['a'] }],
    react: ['react', { message_id: String(msg), emoji: '👍' }],
    edit: ['edit_message', { message_id: String(msg), text: 'y' }],
    ...(topic === undefined ? { 'no place named': ['reply', { text: 'x' }] } : { topic: ['reply', { text: 'x', message_thread_id: String(topic) }] }) as Ways,
  })
  async function run(chat: number, w: Ways) {
    const out: Record<string, string> = {}
    for (const [name, [tool, args]] of Object.entries(w)) {
      const before = posts()
      const r = await it.call(tool, { chat_id: String(chat), ...args })
      const sent = posts() > before
      out[name] = !r.error && sent ? 'went' : r.error && !sent ? r.text : `?? ${r.text}`
    }
    return out
  }
  const all = (r: Record<string, string>, ok: (s: string) => boolean) => Object.entries(r).filter(([, s]) => !ok(s))

  test('a read-only topic of a writing group: refused every way, nothing sent; its General goes', async () => {
    expect(all(await run(WRITES, ways(at[WRITES].topic, 7)), s => s.includes(`topic 7 of group ${WRITES} is read-only`) && s.includes("the owner's private chat"))).toEqual([])
    expect(all(await run(WRITES, ways(at[WRITES].general)), s => s === 'went')).toEqual([])
  })
  test('a writing topic of a read-only group: goes every way; its General is refused', async () => {
    expect(all(await run(READS, ways(at[READS].topic, 7)), s => s === 'went')).toEqual([])
    expect(all(await run(READS, ways(at[READS].general)), s => s.includes(`group ${READS} is read-only`))).toEqual([])
  })
  test('a call that names two places needs both', async () => {
    const both = (chat: number, msg: number, topic: number) => run(chat, { x: ['reply', { text: 'x', reply_to: String(msg), message_thread_id: String(topic) }] })
    expect((await both(WRITES, at[WRITES].topic, 8)).x).toContain('topic 7')
    expect((await both(READS, at[READS].general, 7)).x).toContain('read-only')
  })
  test('a message the archive does not know is refused in both', async () => {
    for (const chat of [WRITES, READS]) {
      const { 'no place named': _, ...unknown } = ways(987654)
      expect(all(await run(chat, unknown), s => s.includes('not known'))).toEqual([])
    }
  })
  test('only reply_to in a writing topic of a read-only group: every part, file and voice carries the topic, so nothing lands in General', async () => {
    const long = 'слово '.repeat(1500) // 9000 characters, three parts
    const calls: [string, Record<string, unknown>, string[]][] = [
      ['long', { text: long }, ['sendMessage', 'sendMessage', 'sendMessage']],
      ['short', { text: 'x' }, ['sendMessage']],
      ['table', { text: '| a | b |\n|---|---|\n| 1 | 2 |' }, ['sendRichMessage']],
      ['long and a file', { text: long, files: [doc] }, ['sendMessage', 'sendMessage', 'sendMessage', 'sendDocument']],
      ['voice with the text in it', { text: 'x', voice: true }, ['sendVoice']],
      ['long and a voice', { text: long, voice: true }, ['sendMessage', 'sendMessage', 'sendMessage', 'sendVoice']],
    ]
    for (const options of [{}, { replyToMode: 'off' }]) {
      it.list(groups, options)
      for (const [name, args, methods] of calls) {
        const from = it.calls().length
        const r = await it.call('reply', { chat_id: String(READS), reply_to: String(at[READS].topic), ...args })
        expect(r.error, r.text).toBe(false)
        const sent = it.calls().slice(from).filter(c => c.startsWith('send')).map(c => {
          const i = c.indexOf(' ')
          return [c.slice(0, i), Number(JSON.parse(c.slice(i + 1)).message_thread_id)]
        })
        expect(sent, `${name}, ${JSON.stringify(options)}`).toEqual(methods.map(m => [m, 7]))
      }
    }
    // A writing group: a reply to a message in no topic gets none added.
    const from = it.calls().length
    await it.call('reply', { chat_id: String(WRITES), reply_to: String(at[WRITES].general), text: 'x' })
    expect(it.calls().slice(from).find(c => c.startsWith('sendMessage'))).not.toContain('message_thread_id')
  }, 30000)
})
