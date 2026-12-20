/**
 * A Telegram rich message (Bot API 10.1 `rich_message`) and the known content kinds the plugin cannot read, in a
 * DM — the real server.ts against a fake Bot API (preload; no network, no real token), booted ONCE for every case.
 * Spec: sam-data dev/analysis/2026-12-20-tg-rich-message-architect.md §3 (AC1–AC7, AC9).
 *
 * STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and the access-lock dir are inside a fresh mkdtemp dir; nothing under
 * the real ~/.claude, ~/Workspace or /etc is read or written.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111111111
const STRANGER = 333333333
const MEMBER = 444444444
const TEAM = -1001112220001
const NOW_S = Math.floor(Date.now() / 1000)
const FWD_DATE = NOW_S - 86400

function msg(id: number, from: number, extra: Record<string, unknown>, chat: Record<string, unknown> = { id: from, type: 'private' }) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: from, is_bot: false, first_name: 'u', username: 'u' + from },
      chat,
      date: NOW_S,
      ...extra,
    },
  }
}

// AC1: heading «Plan», paragraph «hello», a table row «x»|«y», a list item «one», a photo captioned «cap».
const RICH = {
  blocks: [
    { type: 'heading', text: 'Plan', size: 1 },
    { type: 'paragraph', text: 'hello' },
    { type: 'table', cells: [[{ text: 'x', align: 'left', valign: 'top' }, { text: 'y', align: 'left', valign: 'top' }]] },
    { type: 'list', items: [{ label: '•', blocks: [{ type: 'paragraph', text: 'one' }] }] },
    { type: 'photo', photo: [{ file_id: 'PRICH', file_unique_id: 'uPRICH', width: 1, height: 1 }], caption: { text: 'cap' } },
  ],
}
const FWD = { type: 'user', sender_user: { id: 555555555, is_bot: false, first_name: 'Fwd', last_name: 'Author' }, date: FWD_DATE }
const TEAM_CHAT = { id: TEAM, type: 'supergroup', title: 'team' }

const UPDATES = [
  msg(30, OWNER, { rich_message: RICH }), // AC1
  msg(31, OWNER, { forward_origin: FWD, rich_message: { blocks: [{ type: 'paragraph', text: 'forwarded rich' }] } }), // AC2
  msg(32, OWNER, { forward_origin: FWD, text: 'forwarded text' }), // AC2 control: a forwarded text
  msg(33, STRANGER, { rich_message: { blocks: [{ type: 'paragraph', text: 'stranger rich secret' }] } }), // AC3
  msg(34, MEMBER, { rich_message: { blocks: [{ type: 'paragraph', text: 'member rich words' }] } }, TEAM_CHAT), // AC4
  msg(35, OWNER, { checklist: { title: 'checklist secret title', tasks: [{ id: 1, text: 'checklist secret task' }] } }), // AC5
  msg(36, OWNER, { rich_message: { blocks: [{ type: 'divider' }] } }), // AC6
  msg(37, OWNER, { pinned_message: { message_id: 19, date: NOW_S, chat: { id: OWNER, type: 'private' }, text: 'pinned secret' } }), // AC7
  msg(38, OWNER, { zz_future_kind: {} }), // AC7: a kind Telegram may add later
]

let dir: string
let archive: string
let stateDir: string
let stderr = ''
const notifications: any[] = []
let instructions: string | undefined

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-rich-message-e2e-'))
  stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist',
    allowFrom: [String(OWNER)],
    groups: { [String(TEAM)]: { team: true, requireMention: true, allowFrom: ['none'] } },
    pending: {},
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  archive = join(data, 'state', 'tg-archive')

  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { plugin } from 'bun'
// LOCK_DIR (and the co-owners file under it) → a path inside the test dir that does not exist.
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
const UPDATES = ${JSON.stringify(UPDATES)}
let served = false
let next = 900
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') {
    if (!served) { served = true; result = UPDATES }
    else { await new Promise(r => setTimeout(r, 300)); result = [] }
  } else if (method.startsWith('send')) {
    result = { message_id: next++, date: ${NOW_S}, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  const child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      TELEGRAM_STATE_DIR: stateDir,
      TELEGRAM_BOT_TOKEN: '1:test',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  // AC9: the MCP handshake returns the server's instructions.
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  }) + '\n')
  child.stdin.flush()
  await new Promise(r => setTimeout(r, 4500))
  child.kill()
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  stderr = err
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    try {
      const m = JSON.parse(line)
      if (m.method === 'notifications/claude/channel') notifications.push(m.params)
      if (m.id === 1 && m.result) instructions = m.result.instructions
    } catch {}
  }
}, 30000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const linesOf = (chat: number): Record<string, any>[] => {
  const d = join(archive, String(chat))
  if (!existsSync(d)) return []
  return readdirSync(d)
    .filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n))
    .flatMap(n => readFileSync(join(d, n), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)))
}
const archived = (chat: number, id: number) => linesOf(chat).filter(l => l.msg_id === id)
const wakes = (id: number) => notifications.filter(n => n.meta?.message_id === String(id))
const dropped = (): Record<string, any>[] => {
  const p = join(stateDir, 'dropped.log')
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
}
const droppedOf = (id: number) => dropped().filter(r => r.msg_id === id)
const forwardKeys = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k.startsWith('forward_')))

function inOrder(text: string, parts: string[]): boolean {
  let at = -1
  for (const p of parts) {
    const i = text.indexOf(p, at + 1)
    if (i <= at) return false
    at = i
  }
  return true
}

describe('AC1 — the owner\'s rich message reaches the archive and the agent as text', () => {
  test('exactly one archive line, kind rich_message, the text in order with a photo marker', () => {
    const got = archived(OWNER, 30)
    expect(got.length, stderr).toBe(1)
    expect(got[0].kind).toBe('rich_message')
    expect(inOrder(got[0].text, ['Plan', 'hello', 'x', 'y', 'one', 'cap'])).toBe(true)
    expect(got[0].text).toContain('[photo]')
  })
  test('exactly one wake with that same text', () => {
    const w = wakes(30)
    expect(w.length, stderr).toBe(1)
    expect(w[0].content).toBe(archived(OWNER, 30)[0]?.text)
    expect('unsupported_kind' in w[0].meta).toBe(false)
  })
  test('no dropped.log line', () => {
    expect(droppedOf(30)).toEqual([])
  })
})

describe('AC2 — a forwarded rich message keeps the forward attributes a forwarded text gets', () => {
  test('archive line and wake carry the same forward_* as the forwarded text', () => {
    const rich = archived(OWNER, 31)
    const text = archived(OWNER, 32)
    expect(rich.length, stderr).toBe(1)
    expect(text.length).toBe(1)
    expect(Object.keys(forwardKeys(text[0])).length).toBeGreaterThan(0)
    expect(forwardKeys(rich[0])).toEqual(forwardKeys(text[0]))
    expect(wakes(31).length).toBe(1)
    expect(forwardKeys(wakes(31)[0].meta)).toEqual(forwardKeys(wakes(32)[0].meta))
    expect(wakes(31)[0].content).toBe('forwarded rich')
  })
})

describe('AC3 — a stranger\'s rich message meets the same gate as text', () => {
  test('dropped.log gate-drop, other-private; no archive line, no wake', () => {
    expect(droppedOf(33).map(({ chat_class, kind, reason }) => ({ chat_class, kind, reason })), stderr)
      .toEqual([{ chat_class: 'other-private', kind: 'rich_message', reason: 'gate-drop' }])
    expect(archived(STRANGER, 33)).toEqual([])
    expect(wakes(33)).toEqual([])
  })
})

describe('AC4 — a team member\'s rich message is archived, never woken', () => {
  test('one archive line kind rich_message; no wake; no dropped.log line', () => {
    const got = archived(TEAM, 34)
    expect(got.length, stderr).toBe(1)
    expect(got[0].kind).toBe('rich_message')
    expect(got[0].text).toBe('member rich words')
    expect(wakes(34)).toEqual([])
    expect(droppedOf(34)).toEqual([])
  })
})

describe('AC5 — a known kind the plugin cannot read reaches the agent as a contentless notice', () => {
  test('owner checklist → archive (checklist), one wake with unsupported_kind, no dropped line', () => {
    const got = archived(OWNER, 35)
    expect(got.map(l => ({ kind: l.kind, text: l.text })), stderr).toEqual([{ kind: 'checklist', text: '(checklist)' }])
    const w = wakes(35)
    expect(w.length).toBe(1)
    expect(w[0].content).toBe('(checklist)')
    expect(w[0].meta.unsupported_kind).toBe('checklist')
    expect(droppedOf(35)).toEqual([])
  })
  test('the checklist content is never passed', () => {
    expect(JSON.stringify(notifications)).not.toContain('checklist secret')
    expect(JSON.stringify(linesOf(OWNER))).not.toContain('checklist secret')
  })
})

describe('AC6 — a rich message with no readable text is handled as AC5', () => {
  test('divider only → archive (rich_message), wake with unsupported_kind="rich_message"', () => {
    const got = archived(OWNER, 36)
    expect(got.map(l => ({ kind: l.kind, text: l.text })), stderr).toEqual([{ kind: 'rich_message', text: '(rich_message)' }])
    const w = wakes(36)
    expect(w.length).toBe(1)
    expect(w[0].content).toBe('(rich_message)')
    expect(w[0].meta.unsupported_kind).toBe('rich_message')
    expect(droppedOf(36)).toEqual([])
  })
})

describe('AC7 — service events and unknown kinds stay dropped and loud (decision pin)', () => {
  test('pinned_message and zz_future_kind → one no-handler line each; no archive, no wake', () => {
    expect(droppedOf(37).map(({ kind, reason }) => ({ kind, reason })), stderr).toEqual([{ kind: 'pinned_message', reason: 'no-handler' }])
    expect(droppedOf(38).map(({ kind, reason }) => ({ kind, reason }))).toEqual([{ kind: 'zz_future_kind', reason: 'no-handler' }])
    expect(archived(OWNER, 37)).toEqual([])
    expect(archived(OWNER, 38)).toEqual([])
    expect(wakes(37)).toEqual([])
    expect(wakes(38)).toEqual([])
  })
})

describe('AC9 — the MCP instructions tell the agent what unsupported_kind means', () => {
  test('instructions name unsupported_kind and ask the sender for text', () => {
    expect(instructions, stderr).toBeDefined()
    const s = instructions!.split('\n').find(l => l.includes('unsupported_kind'))
    expect(s).toBeDefined()
    expect(s!).toMatch(/as text/i)
  })
})
