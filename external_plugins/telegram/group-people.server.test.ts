/**
 * Sam App «Группы», plugin half (sam-data dev/analysis/2026-12-25-samapp-groups-architect.md P1–P3; A1, A2): the real
 * server.ts against a fake Bot API, on the normal access list and on the host's locked list.
 * MATRIX = every sender × message × who × when with its expected wake; group-people.cases.json = the case table shared
 * with core and the host.
 *
 * STATE ISOLATION (dev-rules §1.2): HOME, TELEGRAM_STATE_DIR and the lock folder are a fresh mkdtemp dir; the preload
 * points access-lock.ts's LOCK_DIR there and sets process.platform to 'linux' (production code has no seam).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import CASES from './group-people.cases.json'
import { MEMBER_BOUND, mayGiveTasks, type GroupGatePolicy } from './group-access'

const BOT = 'test_bot'
const NOW_S = Math.floor(Date.now() / 1000)
const ids = CASES.ids as Record<string, string>
const entries = CASES.entries as Record<string, Record<string, unknown>>
type Wake = 'team' | 'member' | 'woken without a mode' | null
type Note = { content: string; meta: Record<string, string> }

// One letter per message kind, in this order: t = team, m = member, . = archived only.
const KINDS = ['at', 'reply', 'plain', 'forwarded_at', 'inline_at'] as const
const MATRIX: Record<string, Record<string, string>> = {
  owner_called:     { owner: 't....', coowner: 't....', person: '.....', other: '.....', bot: '.....', anon_admin: '.....' },
  owner_every:      { owner: 'ttt..', coowner: 'ttt..', person: '.....', other: '.....', bot: '.....', anon_admin: '.....' },
  people_called:    { owner: 't....', coowner: 't....', person: 'm....', other: '.....', bot: '.....', anon_admin: '.....' },
  people_every:     { owner: 'ttt..', coowner: 'ttt..', person: 'mmm..', other: '.....', bot: '.....', anon_admin: '.....' },
  all_called:       { owner: 't....', coowner: 't....', person: 'm....', other: 'm....', bot: '.....', anon_admin: '.....' },
  all_every:        { owner: 'ttt..', coowner: 'ttt..', person: 'mmm..', other: 'mmm..', bot: '.....', anon_admin: '.....' },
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
const mention = [{ type: 'mention', offset: 0, length: BOT.length + 1 }]
const botUser = { id: 1, is_bot: true, first_name: 'bot', username: BOT }

function body(kind: string): Record<string, unknown> {
  const at = { text: `@${BOT} сделай`, entities: mention }
  switch (kind) {
    case 'at': return at
    case 'reply': return { text: 'ответ', reply_to_message: { message_id: 1, date: NOW_S, chat: { id: 1, type: 'supergroup' }, from: botUser, text: 'x' } }
    case 'plain': return { text: 'просто' }
    case 'forwarded_at': return { ...at, forward_origin: { type: 'user', date: 1, sender_user: { id: 5, is_bot: false, first_name: 'x' } } }
    case 'inline_at': return { ...at, via_bot: { id: 77, is_bot: true, first_name: 'gif', username: 'gif' } }
  }
  throw new Error('unknown message kind ' + kind)
}
let nextId = 1000
function message(chat: number, who: string, extra: Record<string, unknown>) {
  const id = nextId++
  return {
    update_id: id,
    message: {
      message_id: id, date: NOW_S,
      chat: { id: chat, type: 'supergroup', title: 'Группа' },
      from: { id: Number(ids[who] ?? who), is_bot: who === 'bot' || who === 'anon_admin', first_name: who, username: who },
      ...(who === 'anon_admin' ? { sender_chat: { id: chat, type: 'supergroup', title: 'Группа' } } : {}),
      ...extra,
    },
  }
}

const updates: any[] = []
const expected: { id: number; chat: number; wake: Wake; coowner: Wake; what: string }[] = []
function add(what: string, chat: number, who: string, extra: Record<string, unknown>, wake: Wake, noCoowners: Wake = wake) {
  const u = message(chat, who, extra)
  updates.push(u)
  expected.push({ id: u.update_id, chat, wake: noCoowners, coowner: wake, what })
}
const L: Record<string, Wake> = { t: 'team', m: 'member', '.': null }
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
add('a linked channel under «all»', chatOf.all_every, '777000', { ...body('plain'), sender_chat: { id: -1009, type: 'channel', title: 'c' } }, null)
// A typed permission answer in a group: old_list wants a mention, and a reply to the bot is one there.
const PERM = nextId
const YES = { text: 'yes abcde' }
add('a permission answer, all', chatOf.all_every, 'other', YES, 'member')
add('a permission answer, people', chatOf.people_every, 'person', YES, 'member')
add('a permission answer, old_everyone', chatOf.old_everyone, 'other', YES, 'woken without a mode')
add('a permission answer, old_everyone, the owner', chatOf.old_everyone, 'owner', YES, 'woken without a mode')
add('a permission answer, old_list', chatOf.old_list, 'person', { ...body('reply'), ...YES }, 'woken without a mode')
const PERM_END = nextId
add('a kind without a handler under «all» × every', chatOf.all_every, 'other', { dice: { emoji: '🎲', value: 3 } }, null)

const ADDED = -1004000000001
updates.push({ update_id: 5001, my_chat_member: {
  chat: { id: ADDED, type: 'supergroup', title: 'Новая', is_forum: true }, from: { id: Number(ids.owner), is_bot: false, first_name: 'o' }, date: NOW_S,
  old_chat_member: { status: 'left', user: botUser }, new_chat_member: { status: 'administrator', user: botUser },
} })
// The one that counts: from his DM. The link behind a word is not a part of the answer.
updates.push({ update_id: 8999, message: { message_id: 8999, date: NOW_S, chat: { id: Number(ids.owner), type: 'private' }, from: { id: Number(ids.owner), is_bot: false, first_name: 'o', username: 'o' }, text: 'yes fghij', entities: [{ type: 'text_link', offset: 4, length: 5, url: 'https://example.com/' }] } })
// Last: his DM. When it is archived, everything above went through (updates are handled in order).
updates.push({ update_id: 9000, message: { message_id: 9000, date: NOW_S, chat: { id: Number(ids.owner), type: 'private' }, from: { id: Number(ids.owner), is_bot: false, first_name: 'o', username: 'o' }, text: 'конец' } })

function preloadSource(lockDir: string, updatesFile: string, callsLog: string): string {
  return /* ts */ `
import { appendFileSync, existsSync, readFileSync, renameSync } from 'fs'
import { plugin } from 'bun'
Object.defineProperty(process, 'platform', { value: 'linux' })
plugin({
  name: 'test-lock-dir',
  setup(build) {
    build.onLoad({ filter: /access-lock\\.ts$/ }, async args => {
      const src = await Bun.file(args.path).text()
      const out = src.replace("'/etc/sam-telegram-access'", ${JSON.stringify(JSON.stringify(lockDir))})
      if (out === src) throw new Error('test preload: LOCK_DIR constant not found')
      return { contents: out, loader: 'ts' }
    })
  },
})
const FILE = ${JSON.stringify(updatesFile)}
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  appendFileSync(${JSON.stringify(callsLog)}, method + ' ' + JSON.stringify(payload) + '\\n')
  let result: unknown = true
  if (method === 'getMe') result = ${JSON.stringify(botUser)}
  else if (method === 'getUpdates') {
    await new Promise(r => setTimeout(r, 100))
    result = []
    if (existsSync(FILE)) { result = JSON.parse(readFileSync(FILE, 'utf8')); renameSync(FILE, FILE + '.done') }
  } else if (method.startsWith('send')) result = { message_id: 99, date: 0, chat: { id: 1, type: 'private' }, text: 'x' }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`
}

/** One install in a temp dir; start() may be called again after stop() — a restart on the same state. */
function install(locked: boolean, groups: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-people-'))
  const lockDir = join(dir, locked ? 'lock' : 'no-lock-here')
  const stateDir = join(dir, 'state')
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  const access = { dmPolicy: 'allowlist', allowFrom: [ids.owner], groups }
  mkdirSync(stateDir)
  mkdirSync(join(data, 'state'), { recursive: true })
  if (locked) {
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'access.json'), JSON.stringify({ ...access, ownerChatId: ids.owner }))
    writeFileSync(join(lockDir, 'co-owners'), `${ids.coowner}\n`)
  }
  // Locked: the home copy lists no group — what wakes there comes from the host's list alone.
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({ ...access, ...(locked ? { groups: {} } : {}), pending: {} }))
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: ids.owner } }))
  // These rights are already told (people-notice.ts has its own tests): no line into his DM here.
  writeFileSync(join(stateDir, 'people-told.json'), JSON.stringify({ groups: Object.fromEntries(Object.entries(groups).map(([g, e]) => [g, mayGiveTasks(e as GroupGatePolicy)])) }))
  const updatesFile = join(dir, 'updates.json')
  const preload = join(dir, 'preload.ts')
  const callsLog = join(dir, 'calls.log')
  writeFileSync(callsLog, '')
  writeFileSync(preload, preloadSource(lockDir, updatesFile, callsLog))
  const notes: Note[] = []
  const permissions: unknown[] = []
  let stderr = ''
  let child: ReturnType<typeof Bun.spawn> | null = null
  const until = async (what: string, ok: () => boolean, ms = 20000) => {
    const end = Date.now() + ms
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timeout: ${what}; stderr: ${stderr.slice(-2000)}`)
      await new Promise(r => setTimeout(r, 50))
    }
  }
  const archived = (chat: number | string): any[] => {
    const d = join(data, 'state', 'tg-archive', String(chat))
    if (!existsSync(d)) return []
    return readdirSync(d).filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n))
      .flatMap(n => readFileSync(join(d, n), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)))
  }
  return {
    notes, permissions, archived, until, stateDir, data,
    stderr: () => stderr,
    calls: () => readFileSync(callsLog, 'utf8').split('\n').filter(Boolean),
    feed(us: unknown[]) {
      writeFileSync(updatesFile + '.tmp', JSON.stringify(us))
      renameSync(updatesFile + '.tmp', updatesFile)
    },
    async start() {
      const c = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
        cwd: import.meta.dir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      })
      child = c
      let ready = false
      ;(async () => {
        const dec = new TextDecoder()
        let buf = ''
        for await (const x of c.stdout as ReadableStream<Uint8Array>) {
          buf += dec.decode(x, { stream: true })
          let i: number
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i)
            buf = buf.slice(i + 1)
            try {
              const m = JSON.parse(line)
              if (m.id === 1) ready = true
              if (m.method === 'notifications/claude/channel') notes.push(m.params)
              if (m.method === 'notifications/claude/channel/permission') permissions.push(m.params)
            } catch {}
          }
        }
      })()
      ;(async () => {
        const dec = new TextDecoder()
        for await (const x of c.stderr as ReadableStream<Uint8Array>) stderr += dec.decode(x, { stream: true })
      })()
      const init = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } }
      c.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init }) + '\n')
      c.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      c.stdin!.flush?.()
      await until('initialize', () => ready)
    },
    async stop() {
      child?.kill()
      await child?.exited
      child = null
    },
    clean() { rmSync(dir, { recursive: true, force: true }) },
  }
}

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
      const got = new Map(it.notes.filter(n => n.meta.message_id).map(n => [n.meta.message_id, n]))
      const mode = (id: number) => { const n = got.get(String(id)); return n ? n.meta.group_mode ?? 'woken without a mode' : null }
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
    expect(topicWakes()[0].content).toContain('a new message in subscribed topic 8')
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
    expect(w.content).toContain(`topic 7 of team group ${TEAM} since ${new Date(NOW_S * 1000).toISOString()}: 3,`)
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
