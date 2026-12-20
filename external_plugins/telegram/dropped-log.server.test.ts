/**
 * D-1178 — dropped.log: every inbound message the plugin does not archive leaves one value-free line
 * {ts, msg_id, chat_class, chat_type, kind, reason}; an archived message leaves none. The real server.ts against
 * a fake Bot API (preload; no network, no real token), same harness as chat-store.server.test.ts.
 *
 * STATE ISOLATION: HOME and TELEGRAM_STATE_DIR are a fresh mkdtemp dir; nothing under the real
 * ~/.claude or ~/Workspace is read or written.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111111111
const STRANGER = 333333333
const GROUP = -100777
const NOW_S = Math.floor(Date.now() / 1000)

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

const UPDATES = [
  msg(20, OWNER, { text: 'archived hello' }),
  msg(21, STRANGER, { text: 'stranger secret words' }),
  msg(22, OWNER, { pinned_message: { message_id: 19, date: NOW_S, chat: { id: OWNER, type: 'private' }, text: 'pinned secret' } }),
  msg(23, OWNER, { dice: { emoji: '🎲', value: 4 } }),
  msg(24, STRANGER, { new_chat_members: [{ id: STRANGER, is_bot: false, first_name: 'u' }] }, { id: GROUP, type: 'group', title: 'grp secret' }),
  // N1: a forwarded text with the legacy forward_* fields before the content field → kind is still 'text'
  msg(25, STRANGER, {
    forward_origin: { type: 'user', sender_user: { id: STRANGER, is_bot: false, first_name: 'u' }, date: NOW_S },
    forward_from: { id: STRANGER, is_bot: false, first_name: 'u' },
    forward_date: NOW_S,
    text: 'forwarded secret words',
  }),
]

let dir: string
let archive: string
let stateDir: string
let stderr = ''
const notifications: any[] = []

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-dropped-log-e2e-'))
  stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist', allowFrom: [String(OWNER)], groups: {}, pending: {},
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  archive = join(data, 'state', 'tg-archive')

  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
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
  await new Promise(r => setTimeout(r, 4000))
  child.kill()
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  stderr = err
  for (const line of out.split('\n')) {
    try {
      const m = JSON.parse(line)
      if (m.method === 'notifications/claude/channel') notifications.push(m.params)
    } catch {}
  }
}, 30000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const logPath = () => join(stateDir, 'dropped.log')
const lines = () => readFileSync(logPath(), 'utf8').trim().split('\n').map(l => JSON.parse(l))

describe('D-1178 dropped.log', () => {
  test('the archived owner text is in the archive and NOT in dropped.log', () => {
    const d = join(archive, String(OWNER))
    const inbound = readdirSync(d).filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n))
    const stored = inbound.flatMap(n => readFileSync(join(d, n), 'utf8').trim().split('\n').map(l => JSON.parse(l)))
    expect(stored.map(r => r.msg_id), stderr).toEqual([20, 23])
    expect(lines().map(r => r.msg_id)).not.toContain(20)
  })

  // Spec 2026-12-20-tg-rich-message AC5: the owner's dice (a known kind the plugin cannot read) is archived as
  // `(dice)` and wakes with unsupported_kind — no longer a no-handler line.
  test('the owner\'s dice → archive line (dice), kind dice; NOT in dropped.log', () => {
    const d = join(archive, String(OWNER))
    const stored = readdirSync(d).filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n))
      .flatMap(n => readFileSync(join(d, n), 'utf8').trim().split('\n').map(l => JSON.parse(l)))
    expect(stored.filter(r => r.msg_id === 23).map(r => ({ kind: r.kind, text: r.text })), stderr).toEqual([{ kind: 'dice', text: '(dice)' }])
    expect(lines().map(r => r.msg_id)).not.toContain(23)
    const wake = notifications.filter(n => n.meta?.message_id === '23')
    expect(wake.map(n => ({ content: n.content, kind: n.meta.unsupported_kind }))).toEqual([{ content: '(dice)', kind: 'dice' }])
  })

  test('each unarchived message → exactly one line with chat_class, kind, reason', () => {
    expect(existsSync(logPath()), stderr).toBe(true)
    const got = lines().map(({ msg_id, chat_class, kind, reason }) => ({ msg_id, chat_class, kind, reason }))
    expect(got).toEqual([
      { msg_id: 21, chat_class: 'other-private', kind: 'text', reason: 'gate-drop' },
      { msg_id: 22, chat_class: 'owner', kind: 'pinned_message', reason: 'no-handler' },
      { msg_id: 24, chat_class: 'unconfigured-group', kind: 'new_chat_members', reason: 'no-handler' },
      { msg_id: 25, chat_class: 'other-private', kind: 'text', reason: 'gate-drop' },
    ])
  })

  test('store-completeness AC 9: every line names its chat_type (private | group | supergroup | channel)', () => {
    expect(lines().map(({ msg_id, chat_type }) => ({ msg_id, chat_type }))).toEqual([
      { msg_id: 21, chat_type: 'private' },
      { msg_id: 22, chat_type: 'private' },
      { msg_id: 24, chat_type: 'group' },
      { msg_id: 25, chat_type: 'private' },
    ])
  })

  test('value-free: only the six keys; no text, sender, chat id or title; file 0600', () => {
    for (const r of lines()) expect(Object.keys(r).sort()).toEqual(['chat_class', 'chat_type', 'kind', 'msg_id', 'reason', 'ts'])
    const raw = readFileSync(logPath(), 'utf8')
    for (const s of ['secret', 'hello', String(STRANGER), String(OWNER), String(GROUP), 'u3333']) expect(raw).not.toContain(s)
    expect(statSync(logPath()).mode & 0o777).toBe(0o600)
  })
})
