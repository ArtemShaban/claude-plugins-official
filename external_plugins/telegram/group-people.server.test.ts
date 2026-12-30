/**
 * Sam App «Группы», plugin half (sam-data dev/analysis/2026-12-25-samapp-groups-architect.md P1–P3; A1, A2): the real
 * server.ts against a fake Bot API, on the normal access list and on the host's locked list.
 * MATRIX = every sender × message × who × when with its expected wake; group-people.cases.json = the case table shared
 * with core and the host.
 *
 * «every message» reads what gives no task too (2026-12-30-groups-topics-spec.md R2): an ids-only wake.
 * STATE ISOLATION: group-server.fake.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import CASES from './group-people.cases.json'
import { MEMBER_BOUND } from './group-access'
import { NOW_S, body, botUser, ids, install, message, upcomingId, type Note } from './group-server.fake'

const entries = CASES.entries as Record<string, Record<string, unknown>>
type Wake = 'team' | 'member' | 'read' | 'woken without a mode' | null

// One letter per message kind, in this order: t = team, m = member, r = read (ids only), . = archived only.
const KINDS = ['at', 'reply', 'plain', 'forwarded_at', 'inline_at'] as const
const MATRIX: Record<string, Record<string, string>> = {
  owner_called:     { owner: 't....', coowner: 't....', person: '.....', other: '.....', bot: '.....', anon_admin: '.....' },
  owner_every:      { owner: 'tttrr', coowner: 'tttrr', person: 'rrrrr', other: 'rrrrr', bot: 'rrrrr', anon_admin: 'rrrrr' },
  people_called:    { owner: 't....', coowner: 't....', person: 'm....', other: '.....', bot: '.....', anon_admin: '.....' },
  people_every:     { owner: 'tttrr', coowner: 'tttrr', person: 'mmmrr', other: 'rrrrr', bot: 'rrrrr', anon_admin: 'rrrrr' },
  all_called:       { owner: 't....', coowner: 't....', person: 'm....', other: 'm....', bot: '.....', anon_admin: '.....' },
  all_every:        { owner: 'tttrr', coowner: 'tttrr', person: 'mmmrr', other: 'mmmrr', bot: 'rrrrr', anon_admin: 'rrrrr' },
  malformed_people: { owner: 't....', coowner: 't....', person: '.....', other: '.....', bot: '.....', anon_admin: '.....' },
  read_only:        { owner: 't....', coowner: 't....', person: '.....', other: '.....', bot: '.....', anon_admin: '.....' },
}
// `people` values that must let nobody extra in; each gets its own group, the sender is `person`.
const MALFORMED: unknown[] = [
  'ALL', 'everyone', true, 1, {}, null, [], [Number(ids.person)], [ids.person, '@masha'], [ids.person, null],
  [ids.person, ...Array.from({ length: 50 }, (_, i) => String(900000000 + i))],
]

const chatOf: Record<string, number> = Object.fromEntries(Object.keys(entries).map((e, i) => [e, -1001000000001 - i]))
const malformedChat = (i: number) => -1002000000001 - i
const SERVICE_CHAT = -1003000000001 // people = the service ids themselves
const updates: any[] = []
const expected: { id: number; chat: number; wake: Wake; coowner: Wake; what: string }[] = []
function add(what: string, chat: number, who: string, extra: Record<string, unknown>, wake: Wake, noCoowners: Wake = wake) {
  const u = message(chat, who, extra)
  updates.push(u)
  expected.push({ id: u.update_id, chat, wake: noCoowners, coowner: wake, what })
}
const L: Record<string, Wake> = { t: 'team', m: 'member', r: 'read', '.': null }
for (const [entry, rows] of Object.entries(MATRIX)) {
  for (const [who, row] of Object.entries(rows)) {
    KINDS.forEach((kind, i) =>
      // The normal list has no co-owners (their file is the host's): there a co-owner is any other member.
      add(`${entry} × ${who} × ${kind}`, chatOf[entry], who, body(kind), L[row[i]], L[(who === 'coowner' ? rows.other : row)[i]]))
  }
}
for (const c of CASES.wakes) {
  const wake = c.wake as Wake
  add(`${c.id} ${c.entry} × ${c.from} × ${c.message}`, chatOf[c.entry], c.from, body(c.message), wake, c.from === 'coowner' ? null : wake)
}
MALFORMED.forEach((v, i) => add(`people = ${JSON.stringify(v).slice(0, 60)}`, malformedChat(i), 'person', body('at'), null))
for (const s of ['777000', '1087968824', '136817688']) add(`service id ${s} in people`, SERVICE_CHAT, s, body('at'), null)
add('a linked channel under «all»', chatOf.all_every, '777000', { ...body('plain'), sender_chat: { id: -1009, type: 'channel', title: 'c' } }, 'read')
// A typed permission answer in a group: old_list wants a mention, and a reply to the bot is one there.
const PERM = upcomingId()
const YES = { text: 'yes abcde' }
add('a permission answer, all', chatOf.all_every, 'other', YES, 'member')
add('a permission answer, people', chatOf.people_every, 'person', YES, 'member')
add('a permission answer, old_everyone', chatOf.old_everyone, 'other', YES, 'woken without a mode')
add('a permission answer, old_everyone, the owner', chatOf.old_everyone, 'owner', YES, 'woken without a mode')
add('a permission answer, old_list', chatOf.old_list, 'person', { ...body('reply'), ...YES }, 'woken without a mode')
const PERM_END = upcomingId()
add('a kind without a handler under «all» × every', chatOf.all_every, 'other', { dice: { emoji: '🎲', value: 3 } }, 'read')

const ADDED = -1004000000001
updates.push({ update_id: 5001, my_chat_member: {
  chat: { id: ADDED, type: 'supergroup', title: 'Новая', is_forum: true }, from: { id: Number(ids.owner), is_bot: false, first_name: 'o' }, date: NOW_S,
  old_chat_member: { status: 'left', user: botUser }, new_chat_member: { status: 'administrator', user: botUser },
} })
// The one that counts: from his DM. The link behind a word is not a part of the answer.
updates.push({ update_id: 8999, message: { message_id: 8999, date: NOW_S, chat: { id: Number(ids.owner), type: 'private' }, from: { id: Number(ids.owner), is_bot: false, first_name: 'o', username: 'o' }, text: 'yes fghij', entities: [{ type: 'text_link', offset: 4, length: 5, url: 'https://example.com/' }] } })
// Last: his DM. When it is archived, everything above went through (updates are handled in order).
updates.push({ update_id: 9000, message: { message_id: 9000, date: NOW_S, chat: { id: Number(ids.owner), type: 'private' }, from: { id: Number(ids.owner), is_bot: false, first_name: 'o', username: 'o' }, text: 'конец' } })

const groups: Record<string, unknown> = {
  ...Object.fromEntries(Object.entries(entries).map(([e, v]) => [String(chatOf[e]), v])),
  ...Object.fromEntries(MALFORMED.map((v, i) => [String(malformedChat(i)), { ...entries.owner_called, people: v }])),
  [String(SERVICE_CHAT)]: { ...entries.owner_called, people: ['777000', '1087968824', '136817688'] },
}

for (const locked of [false, true]) {
  describe(`who wakes and when — ${locked ? "the host's list" : 'the normal list'}`, () => {
    const it = install(locked, groups)
    beforeAll(async () => {
      await it.start()
      it.feed(updates)
      await it.until('the last update', () => it.archived(ids.owner).some(l => l.msg_id === 9000))
      await new Promise(r => setTimeout(r, 1000))
    }, 60000)
    afterAll(async () => { await it.stop(); it.clean() })

    test('A1: every cell has its expected wake and mode', () => {
      const idOf = (n: Note) => n.meta.message_id ?? /msg (\d+)/.exec(n.content)![1]
      const got = new Map(it.notes.map(n => [idOf(n), n]))
      const mode = (id: number) => { const n = got.get(String(id)); return n ? n.meta.event === 'topic' ? 'read' : n.meta.group_mode ?? 'woken without a mode' : null }
      const wrong = expected.filter(e => mode(e.id) !== (locked ? e.coowner : e.wake))
      expect(wrong.map(e => `${e.what}: ${mode(e.id)}`), it.stderr().slice(-1000)).toEqual([])
      const want = expected.filter(e => (locked ? e.coowner : e.wake) != null).length
      expect(it.notes.filter(n => n.meta.message_id !== '9000').length).toBe(want) // each once, nothing else
    })
    test('A1: the bound is in every member wake and in no other', () => {
      expect(it.notes.filter(n => n.meta.group_mode === 'member').length).toBeGreaterThan(0)
      for (const n of it.notes) expect(n.meta.member_bound ?? null).toBe(n.meta.group_mode === 'member' ? MEMBER_BOUND : null)
      expect(MEMBER_BOUND).not.toMatch(/["<>\n]/)
    })
    test('every message is archived, woken or not', () => {
      const lost = expected.filter(e => !it.archived(e.chat).some(l => l.msg_id === e.id))
      expect(lost.map(e => e.what)).toEqual([])
    })
    test('«yes xxxxx» answers a permission request only from the DM; in any group it is a plain wake', () => {
      expect(it.permissions).toEqual([{ request_id: 'fghij', behavior: 'allow' }])
      for (let id = PERM; id < PERM_END; id++) {
        expect(it.notes.filter(n => n.meta.message_id === String(id)).map(n => n.content)).toEqual(['yes abcde'])
      }
    })
    test('groups-seen.json: the group he added, with who and topics; a listed one by its message', () => {
      const g = JSON.parse(readFileSync(join(it.stateDir, 'groups-seen.json'), 'utf8')).groups
      expect(g[String(ADDED)]).toMatchObject({ title: 'Новая', forum: true, admin: true, added_by: ids.owner })
      expect(g[String(chatOf.all_every)]).toMatchObject({ title: 'Группа', forum: false })
      expect(it.archived(ADDED)).toEqual([])
    })
    test('nothing was posted anywhere', () => {
      expect(it.calls().filter(c => c.startsWith('send'))).toEqual([])
    })
  })
}

describe('A2: a topic every 15 minutes, with a restart inside', () => {
  const TEAM = chatOf.owner_called
  const ALL = chatOf.all_every
  const it = install(false, { [String(TEAM)]: entries.owner_called, [String(ALL)]: entries.all_every })
  const inTopic = (topic: number) => message(TEAM, 'other', { text: 'СЕКРЕТ', message_thread_id: topic, is_topic_message: true })
  const topicWakes = () => it.notes.filter(n => n.meta.event === 'topic')
  afterAll(async () => { await it.stop(); it.clean() })

  test('three messages → no wake at once; after the restart, when due → one wake with count 3; without `every` as before', async () => {
    writeFileSync(join(it.data, 'state', 'tg-topic-watches.json'), JSON.stringify({ watches: { [String(TEAM)]: { '7': { since: 'x', every: 15 }, '8': { since: 'x' } } } }))
    await it.start()
    it.feed([inTopic(7), inTopic(7), inTopic(8)])
    await it.until('three archived', () => it.archived(TEAM).length === 3)
    await it.until('the wake of topic 8', () => topicWakes().length === 1)
    expect(topicWakes()[0].content).toContain('a new message in topic 8 of group')
    await it.stop()

    await it.start()
    it.feed([inTopic(7)])
    await it.until('four archived', () => it.archived(TEAM).length === 4)
    await new Promise(r => setTimeout(r, 5500)) // a tick passes: not due yet
    expect(topicWakes().length).toBe(1)
    await it.stop()

    const file = join(it.stateDir, 'topic-packets.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.packets.map((p: any) => [p.topic, p.count])).toEqual([[7, 3]])
    expect(saved.packets[0].due - Date.now()).toBeGreaterThan(14 * 60_000)
    saved.packets[0].due = Date.now() - 1 // the 15 minutes passed while it was down
    writeFileSync(file, JSON.stringify(saved))

    await it.start()
    await it.until('the packet wake', () => topicWakes().length === 2)
    const w = topicWakes()[1]
    expect(w.content).toContain(`topic 7 of group ${TEAM} since ${new Date(NOW_S * 1000).toISOString()}: 3,`)
    expect(w.content).not.toContain('СЕКРЕТ')
    expect(Object.keys(w.meta).sort()).toEqual(['event', 'ts'])
    await new Promise(r => setTimeout(r, 5500))
    expect(topicWakes().length).toBe(2)
  }, 90000)

  test('«all» × every in a subscribed topic: a text wakes once as a member; a dice, which wakes nobody itself, sends the topic wake', async () => {
    const before = topicWakes().length
    writeFileSync(join(it.data, 'state', 'tg-topic-watches.json'), JSON.stringify({ watches: { [String(ALL)]: { '8': { since: 'x' } } } }))
    const topic = { message_thread_id: 8, is_topic_message: true }
    const text = message(ALL, 'other', { text: 'просто', ...topic })
    const dice = message(ALL, 'other', { dice: { emoji: '🎲', value: 3 }, ...topic })
    it.feed([text, dice])
    await it.until('both archived', () => it.archived(ALL).length === 2)
    await new Promise(r => setTimeout(r, 700))
    expect(it.notes.filter(n => n.meta.message_id === String(text.update_id)).map(n => n.meta.group_mode)).toEqual(['member'])
    expect(topicWakes().slice(before).map(n => /msg (\d+)/.exec(n.content)![1])).toEqual([String(dice.update_id)])
  }, 30000)
})
