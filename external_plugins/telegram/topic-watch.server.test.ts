/**
 * Topic watch — server.ts end to end: the real server.ts against a fake Bot API (preload; no network, no real
 * token), driven over MCP stdio (`tools/call topic_watch`) while updates are fed batch by batch.
 * Spec: sam-data dev/analysis/2026-12-02-tg-topic-wake-plugin-spec.md AC-1..AC-6 (P2, P3).
 * The last block drives `create_topic` on the same server: sam-data dev/specs/2026-12-27-tg-create-topic-spec.md §3.
 *
 * STATE ISOLATION (dev-rules §1.2): HOME and TELEGRAM_STATE_DIR are under a fresh mkdtemp dir; the preload points
 * access-lock.ts's LOCK_DIR (and the co-owners file) at a missing path inside it (the team-group.server.test.ts
 * seam). The real home, the live archive, the live sam-data and /etc/sam-telegram-access are never read or written.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readTopics } from './tg-archive'

const OWNER = 111111111
const MEMBER = 444444444
const OTHER_BOT = 8000000001
const BOT_ID = 1
const BOT = 'test_bot'
const TEAM = -1001112223334
const PLAIN = -1005556667778 // a configured non-team group: requireMention, everyone allowed (archived, not woken)
const UNCONF = -1009998887776 // not in access.groups
const GATED = -1007778889990 // a configured group the tools may only read
const T = 18
const NOW_S = Math.floor(Date.now() / 1000)

let dir: string
let stateDir: string
let data: string
let archive: string
let watchesFile: string
let updatesFile: string
let callsLog: string
let createLog: string
let holdFile: string // while it exists, the fake API keeps the createForumTopic answer in flight
let accessBefore: string
let child: ReturnType<typeof Bun.spawn> | null = null
let stderr = ''
let stdoutBuf = ''
const notifications: { content: string; meta: Record<string, string>; archivedFirst?: boolean }[] = []
const responses = new Map<number, any>()
let nextId = 10

type From = { id: number; first_name: string; username?: string; is_bot?: boolean }
const owner: From = { id: OWNER, first_name: 'Владелец', username: 'owner_u' }
const member: From = { id: MEMBER, first_name: 'Наташа', username: 'member_u' }
const otherBot: From = { id: OTHER_BOT, first_name: 'Агент', username: 'agent_bot', is_bot: true }
const ourBot: From = { id: BOT_ID, first_name: 'bot', username: BOT, is_bot: true }
const at = (rest: string) => ({ text: `@${BOT}${rest}`, entities: [{ type: 'mention', offset: 0, length: BOT.length + 1 }] })

function msg(id: number, chat: number, from: From, extra: Record<string, unknown>, topic: number | null = T) {
  return {
    update_id: id,
    message: {
      message_id: id,
      date: NOW_S,
      chat: { id: chat, type: 'supergroup', title: 't', is_forum: true },
      from: { is_bot: false, ...from },
      ...(topic != null ? { message_thread_id: topic, is_topic_message: true } : {}),
      ...extra,
    },
  }
}

const linesOf = (chat: number): Record<string, unknown>[] => {
  const d = join(archive, String(chat))
  if (!existsSync(d)) return []
  return readdirSync(d)
    .filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n))
    .flatMap(n => readFileSync(join(d, n), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)))
}
const archived = (chat: number, id: number) => linesOf(chat).some(l => l.msg_id === id)
const topicWakes = () => notifications.filter(n => n.meta.event === 'topic')
const msgIdOf = (n: { content: string }) => Number(/msg (\d+)/.exec(n.content)?.[1])

async function rpc(method: string, params: unknown): Promise<any> {
  const id = nextId++
  child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  child!.stdin!.flush?.()
  const until = Date.now() + 15000
  while (!responses.has(id)) {
    if (Date.now() > until) throw new Error(`no response to ${method} #${id}; stderr: ${stderr.slice(-2000)}`)
    await new Promise(r => setTimeout(r, 25))
  }
  return responses.get(id)
}
async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = await rpc('tools/call', { name, arguments: args })
  const res = r.result ?? {}
  return { text: res.content?.[0]?.text ?? JSON.stringify(r), isError: res.isError === true }
}
const topicWatch = (args: Record<string, unknown>) => callTool('topic_watch', args)

/** Feed updates and wait until each one's archive line exists (or `expectArchived` says it must not), then settle. */
async function feed(updates: ReturnType<typeof msg>[], expectArchived: [number, number][]): Promise<void> {
  writeFileSync(updatesFile, JSON.stringify(updates))
  const until = Date.now() + 15000
  while (!expectArchived.every(([c, id]) => archived(c, id))) {
    if (Date.now() > until) throw new Error(`not archived: ${JSON.stringify(expectArchived)}; stderr: ${stderr.slice(-2000)}`)
    await new Promise(r => setTimeout(r, 50))
  }
  await new Promise(r => setTimeout(r, 700))
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-topic-watch-e2e-'))
  stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist',
    allowFrom: [String(OWNER)],
    ackReaction: '👀',
    groups: {
      [String(TEAM)]: { team: true, requireMention: true, allowFrom: ['none'] },
      [String(PLAIN)]: { requireMention: true, allowFrom: [] },
      [String(GATED)]: { requireMention: true, allowFrom: [], postPolicy: 'gated' },
    },
    pending: {},
  }))
  accessBefore = readFileSync(join(stateDir, 'access.json'), 'utf8')
  data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(join(data, 'state'), { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  archive = join(data, 'state', 'tg-archive')
  watchesFile = join(data, 'state', 'tg-topic-watches.json')
  updatesFile = join(dir, 'updates.json')
  writeFileSync(updatesFile, '[]')
  callsLog = join(dir, 'calls.log')
  writeFileSync(callsLog, '')
  createLog = join(dir, 'create.log')
  writeFileSync(createLog, '')
  holdFile = join(dir, 'hold-create')
  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { plugin } from 'bun'
plugin({
  name: 'test-lock-dir',
  setup(build) {
    build.onLoad({ filter: /access-lock\\.ts$/ }, async args => {
      const src = await Bun.file(args.path).text()
      const out = src.replace("'/etc/sam-telegram-access'", ${JSON.stringify(JSON.stringify(join(dir, 'no-lock')))})
      if (out === src) throw new Error('test preload: LOCK_DIR constant not found')
      return { contents: out, loader: 'ts' }
    })
  },
})
const LOG = ${JSON.stringify(callsLog)}
const UPDATES = ${JSON.stringify(updatesFile)}
const CREATED = ${JSON.stringify(createLog)}
const HOLD = ${JSON.stringify(holdFile)}
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  appendFileSync(LOG, method + (payload.message_id != null ? ' ' + payload.message_id : '') + '\\n')
  let result: unknown = true
  if (method === 'createForumTopic') {
    appendFileSync(CREATED, JSON.stringify(payload) + '\\n')
    const refuse = (code: number, description: string) =>
      new Response(JSON.stringify({ ok: false, error_code: code, description }), { status: code, headers: { 'content-type': 'application/json' } })
    if (payload.name === 'НЕТ ПРАВ') return refuse(400, 'Bad Request: not enough rights to create a topic')
    if (payload.name === 'ТАЙМАУТ') return refuse(504, 'Gateway Timeout')
    while (existsSync(HOLD)) await new Promise(r => setTimeout(r, 10))
    // Telegram's own version of the name differs from the asked one here: the answer and the store must carry it.
    // A number at the end of the name is the topic number; none → 4242.
    result = { message_thread_id: Number(/\\d+$/.exec(payload.name)?.[0] ?? 4242), name: payload.name.trim(), icon_color: 7322096 }
  } else if (method === 'getMe') result = ${JSON.stringify({ id: BOT_ID, is_bot: true, first_name: 'bot', username: BOT })}
  else if (method === 'getUpdates') {
    await new Promise(r => setTimeout(r, 100))
    let q: any[] = []
    try { q = JSON.parse(readFileSync(UPDATES, 'utf8')) } catch {}
    writeFileSync(UPDATES, '[]')
    result = q
  } else if (method.startsWith('send')) {
    result = { message_id: 900, date: ${NOW_S}, chat: { id: Number(payload.chat_id), type: 'supergroup' }, text: payload.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  ;(async () => {
    const dec = new TextDecoder()
    for await (const c of child!.stdout as ReadableStream<Uint8Array>) {
      stdoutBuf += dec.decode(c, { stream: true })
      let i: number
      while ((i = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, i)
        stdoutBuf = stdoutBuf.slice(i + 1)
        try {
          const m = JSON.parse(line)
          if (typeof m.id === 'number') responses.set(m.id, m)
          else if (m.method === 'notifications/claude/channel') {
            const n = m.params
            // AC-1: the archive line exists when the topic wake arrives.
            if (n.meta?.event === 'topic') n.archivedFirst = archived(TEAM, msgIdOf(n))
            notifications.push(n)
          }
        } catch {}
      }
    }
  })()
  ;(async () => {
    const dec = new TextDecoder()
    for await (const c of child!.stderr as ReadableStream<Uint8Array>) stderr += dec.decode(c, { stream: true })
  })()
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  // Wait for polling to start (botUserId is set in onStart).
  const until = Date.now() + 15000
  while (!stderr.includes('polling as')) {
    if (Date.now() > until) throw new Error('server did not start polling: ' + stderr.slice(-2000))
    await new Promise(r => setTimeout(r, 50))
  }
}, 60000)

afterAll(() => {
  child?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('topic watch — the real server (spec AC-1..AC-6)', () => {
  test('AC-5: no watches file → a member message in the topic is archived, no topic wake', async () => {
    await feed([msg(200, TEAM, member, { text: 'до подписки' })], [[TEAM, 200]])
    expect(existsSync(watchesFile)).toBe(false)
    expect(topicWakes()).toEqual([])
  }, 30000)

  test('AC-6: subscribe refusals — unconfigured chat, plain group, topic 0 / -1 / "x"; nothing written', async () => {
    for (const a of [
      { chat: String(UNCONF), topic: T, watch: true },
      { chat: String(PLAIN), topic: T, watch: true },
      { chat: String(TEAM), topic: 0, watch: true },
      { chat: String(TEAM), topic: -1, watch: true },
      { chat: String(TEAM), topic: 'x', watch: true },
    ]) {
      const r = await topicWatch(a)
      expect(r.isError, JSON.stringify(a) + ' → ' + r.text).toBe(true)
    }
    expect(existsSync(watchesFile)).toBe(false)
  }, 30000)

  test('AC-6: unsubscribe of an absent pair works and writes nothing', async () => {
    const r = await topicWatch({ chat: String(TEAM), topic: 77, watch: false })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toBe(`topic_watch: ${TEAM} topic 77 not watched`)
    expect(existsSync(watchesFile)).toBe(false)
  }, 30000)

  test('subscribe: the team group topic is stored', async () => {
    const r = await topicWatch({ chat: String(TEAM), topic: T, watch: true })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toMatch(new RegExp(`^topic_watch: ${TEAM} topic ${T} watched since `))
    expect(Object.keys(JSON.parse(readFileSync(watchesFile, 'utf8')).watches[String(TEAM)])).toEqual([String(T)])
  }, 30000)

  describe('while subscribed', () => {
    beforeAll(async () => {
      await feed([
        msg(201, TEAM, member, { text: 'СЕКРЕТНЫЙ-ТЕКСТ участника' }), // AC-1: a member's text
        msg(202, TEAM, otherBot, { text: 'ответ агента' }), // AC-2: another bot wakes
        msg(203, TEAM, ourBot, { text: 'наш бот' }), // AC-2: our own bot never wakes
        msg(204, TEAM, member, { text: 'в другой теме' }, 19), // AC-3: another topic
        msg(205, TEAM, member, { text: 'в General' }, null), // AC-3: General
        msg(206, PLAIN, member, { text: 'не командная' }), // AC-3: a non-team configured group, same topic number
        msg(207, TEAM, owner, at(' сделай')), // AC-4: his own @ → the team wake only
        msg(208, TEAM, owner, { text: 'просто пишу' }), // his own non-@ → his own words, no topic wake
        msg(209, TEAM, member, { dice: { emoji: '🎲', value: 3 } }), // a fallback kind (archive-only path) → a topic wake
      ], [[TEAM, 201], [TEAM, 202], [TEAM, 203], [TEAM, 204], [TEAM, 205], [PLAIN, 206], [TEAM, 207], [TEAM, 208], [TEAM, 209]])
    }, 30000)

    test('AC-1/2: exactly one topic wake each for 201 (member), 202 (other bot), 209 (dice); 208 (his non-@) is his own words now (2026-12-30-groups-topics R4)', () => {
      expect(topicWakes().map(msgIdOf).sort(), stderr.slice(-2000)).toEqual([201, 202, 209])
      expect(notifications.filter(n => n.meta.message_id === '208').map(n => [n.meta.group_mode, n.meta.no_mention])).toEqual([['team', '1']])
    })

    test('AC-1: meta keys exactly event + ts, event "topic", ts = the message time', () => {
      for (const n of topicWakes()) {
        expect(Object.keys(n.meta).sort()).toEqual(['event', 'ts'])
        expect(n.meta.event).toBe('topic')
        expect(n.meta.ts).toBe(new Date(NOW_S * 1000).toISOString())
      }
    })

    test('AC-1: content names the chat, topic and msg id — never the text or the sender', () => {
      const n = topicWakes().find(w => msgIdOf(w) === 201)!
      expect(n.content).toContain(String(TEAM))
      expect(n.content).toContain(`topic ${T}`)
      expect(n.content).toContain('msg 201')
      for (const bad of ['СЕКРЕТНЫЙ', 'Наташа', 'member_u', String(MEMBER)]) expect(n.content).not.toContain(bad)
    })

    test('AC-1: the archive line existed before each topic wake arrived', () => {
      for (const n of topicWakes()) expect(n.archivedFirst).toBe(true)
    })

    test('AC-2: our own bot (sender = botUserId) → no wake; AC-3: topic 19, General, non-team group → no wake', () => {
      const ids = topicWakes().map(msgIdOf)
      for (const id of [203, 204, 205, 206]) expect(ids).not.toContain(id)
    })

    test('AC-4: his own @ → exactly one wake, the existing team deliver (message_id meta), no topic wake', () => {
      expect(notifications.filter(n => n.meta.message_id === '207').length).toBe(1)
      expect(topicWakes().map(msgIdOf)).not.toContain(207)
    })

    test('no 👀 on any topic-woken message (the plugin acks only a deliver)', () => {
      const acks = readFileSync(callsLog, 'utf8').split('\n').filter(c => c.startsWith('setMessageReaction')).map(c => c.split(' ')[1])
      for (const id of ['201', '202', '208', '209']) expect(acks).not.toContain(id)
    })
  })

  test('AC-5: an invalid watches file → no wake, one stderr line, the archive line still written', async () => {
    const before = topicWakes().length
    const good = readFileSync(watchesFile, 'utf8')
    writeFileSync(watchesFile, '{broken')
    const errBefore = stderr.length
    await feed([msg(210, TEAM, member, { text: 'при битом файле' })], [[TEAM, 210]])
    expect(topicWakes().length).toBe(before)
    expect(stderr.slice(errBefore).split('\n').filter(l => l.includes('tg-topic-watches.json')).length).toBe(1)
    expect(archived(TEAM, 210)).toBe(true)
    writeFileSync(watchesFile, good)
  }, 30000)

  test('AC-6 risk (security S2): a non-team group in the store (hand edit / team flag removed later) → no wake, archived', async () => {
    const good = readFileSync(watchesFile, 'utf8')
    const w = JSON.parse(good)
    w.watches[String(PLAIN)] = { [String(T)]: { since: 'hand edit' } }
    writeFileSync(watchesFile, JSON.stringify(w))
    const before = topicWakes().length
    await feed([msg(212, PLAIN, member, { text: 'в обычной группе' })], [[PLAIN, 212]])
    expect(topicWakes().length, stderr.slice(-2000)).toBe(before)
    expect(topicWakes().map(msgIdOf)).not.toContain(212)
    expect(archived(PLAIN, 212)).toBe(true)
    writeFileSync(watchesFile, good)
  }, 30000)

  test('AC-3: after topic_watch watch=false → no wake', async () => {
    const r = await topicWatch({ chat: String(TEAM), topic: T, watch: false })
    expect(r.isError, r.text).toBe(false)
    const before = topicWakes().length
    await feed([msg(211, TEAM, member, { text: 'после отписки' })], [[TEAM, 211]])
    expect(topicWakes().length).toBe(before)
  }, 30000)

  test('AC-6: access.json byte-equal after the whole suite', () => {
    expect(readFileSync(join(stateDir, 'access.json'), 'utf8')).toBe(accessBefore)
  })
})

describe('create_topic — the real server (create-topic spec §3, criteria 1-5)', () => {
  const created = () => readFileSync(createLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const topicsOf = (chat: number) => readTopics(archive, String(chat), () => {})
  let watchesBefore: string

  beforeAll(() => {
    watchesBefore = readFileSync(watchesFile, 'utf8')
  })

  test('criterion 3: an unlisted group, the DM of the owner, a gated group → refused, no Bot API request', async () => {
    for (const [chat, reason] of [[UNCONF, 'not allowlisted'], [OWNER, 'not a configured group'], [GATED, 'read-only']] as const) {
      const r = await callTool('create_topic', { chat_id: String(chat), name: 'Рилсы' })
      expect(r.isError, `${chat} → ${r.text}`).toBe(true)
      expect(r.text).toContain(reason)
    }
    expect(created()).toEqual([])
  }, 30000)

  test('criterion 4: no rights → the reason of Telegram; 504 → an error after one request; no name is stored', async () => {
    const denied = await callTool('create_topic', { chat_id: String(TEAM), name: 'НЕТ ПРАВ' })
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('not enough rights to create a topic')
    const gateway = await callTool('create_topic', { chat_id: String(TEAM), name: 'ТАЙМАУТ' })
    expect(gateway.isError).toBe(true)
    expect(gateway.text).toContain('504')
    expect(created().map(c => c.name)).toEqual(['НЕТ ПРАВ', 'ТАЙМАУТ'])
    expect(topicsOf(TEAM)).toEqual({})
  }, 30000)

  test('criteria 1, 2: one request with this chat and name; the answer and topics.jsonl carry what Telegram returned', async () => {
    const before = created().length
    const r = await callTool('create_topic', { chat_id: String(TEAM), name: ' Рилсы ' })
    expect(r.isError, r.text).toBe(false)
    expect(created().slice(before)).toEqual([{ chat_id: String(TEAM), name: ' Рилсы ' }])
    expect(r.text).toBe(`create_topic: ${TEAM} topic 4242 «Рилсы» created`)
    expect(topicsOf(TEAM)['4242']?.name).toBe('Рилсы')
  }, 30000)

  const renamed = (id: number, topic: number, name: string, date: number) => {
    const u = msg(id, TEAM, member, { forum_topic_edited: { name } }, topic)
    u.message.date = date
    return u
  }

  test('review r1: a rename seen before the creation answer stays, for an answer in the same second and a later one', async () => {
    for (const [topic, sameSecond] of [[501, true], [502, false]] as const) {
      writeFileSync(holdFile, '')
      const asked = created().length
      const call = callTool('create_topic', { chat_id: String(TEAM), name: `Тема ${topic}` })
      const until = Date.now() + 10000
      while (created().length === asked && Date.now() < until) await new Promise(r => setTimeout(r, 20))
      const renameS = Math.floor(Date.now() / 1000) + (sameSecond ? 2 : -60)
      await feed([renamed(300 + topic, topic, 'Новое имя', renameS)], [])
      expect(topicsOf(TEAM)[String(topic)]?.name).toBe('Новое имя')
      if (sameSecond) await new Promise(r => setTimeout(r, Math.max(0, renameS * 1000 + 50 - Date.now())))
      rmSync(holdFile)
      const r = await call
      expect(r.isError, r.text).toBe(false)
      expect(r.text).toContain(`topic ${topic} «Тема ${topic}»`)
      expect(topicsOf(TEAM)[String(topic)]?.name, sameSecond ? 'same second' : 'later answer').toBe('Новое имя')
    }
  }, 30000)

  test('review r1: a rename seen after the creation answer wins', async () => {
    expect(topicsOf(TEAM)['4242']?.name).toBe('Рилсы')
    await feed([renamed(900, 4242, 'Рилсы завода', Math.floor(Date.now() / 1000))], [])
    expect(topicsOf(TEAM)['4242']?.name).toBe('Рилсы завода')
  }, 30000)

  test('criterion 5: access.json and the topic subscriptions are byte-equal', () => {
    expect(readFileSync(join(stateDir, 'access.json'), 'utf8')).toBe(accessBefore)
    expect(readFileSync(watchesFile, 'utf8')).toBe(watchesBefore)
  })
})
