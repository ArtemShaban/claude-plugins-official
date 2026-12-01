/**
 * D-1191 A2 (owner tg 54696 «авто определения языка»): every transcription the plugin starts passes
 * `auto` — the owner's own voice, a co-owner's, someone else's (forwarded), and a voice idea — even when
 * config.json names a language (that language stays for TTS only). The real server.ts against a fake
 * Bot API (preload; no network, no real token); SAM_TRANSCRIBE_CMD is a stub that records its arguments.
 * Also D-1191 A1 end to end: the plugin's sends land in STATE_DIR/sent-YYYY-MM.log.
 *
 * STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and IDEA_INBOX_DIR are a fresh mkdtemp dir; nothing under
 * the real ~/.claude or ~/Workspace is read or written.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111111111
const COOWNER = 222222222
const STRANGER = 333333333
const GROUP = -1005551234
const IDEAS_THREAD = 5
const NOW_S = Math.floor(Date.now() / 1000)

const voice = (id: string) => ({ voice: { file_id: id, file_unique_id: 'u' + id, duration: 2, file_size: 5 } })
function msg(id: number, from: number, extra: Record<string, unknown>, chat: Record<string, unknown> = { id: from, type: 'private' }) {
  return {
    update_id: id,
    message: { message_id: id, date: NOW_S, chat, from: { id: from, is_bot: false, first_name: 'u', username: 'u' + from }, ...extra },
  }
}

const UPDATES = [
  msg(30, OWNER, voice('V30')), // his own voice
  msg(31, COOWNER, voice('V31')), // a co-owner (allowed person)
  msg(32, OWNER, { ...voice('V32'), forward_origin: { type: 'user', sender_user: { id: STRANGER, is_bot: false, first_name: 's' }, date: NOW_S } }), // someone else's, forwarded
  msg(33, OWNER, { ...voice('V33'), message_thread_id: IDEAS_THREAD, is_topic_message: true }, { id: GROUP, type: 'supergroup', title: 'g', is_forum: true }), // voice idea
]

let dir: string
let stateDir: string
let argsLog: string
let stderr = ''

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-voice-lang-e2e-'))
  stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist',
    allowFrom: [String(OWNER), String(COOWNER)],
    groups: { [String(GROUP)]: { requireMention: false, allowFrom: [], asyncThreads: [String(IDEAS_THREAD)] } },
    pending: {},
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  // The install names a language: before D-1191 his own voice and the idea path were sent with it.
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER), language: 'ru' } }))
  const ideaDir = join(dir, 'ideas')
  mkdirSync(ideaDir, { recursive: true })

  argsLog = join(dir, 'transcribe-args.log')
  const stub = join(dir, 'transcribe-stub.sh')
  writeFileSync(stub, `#!/bin/sh\nprintf '%s %s\\n' "$1" "$2" >> '${argsLog}'\necho transcribed\n`)
  chmodSync(stub, 0o755)

  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
const UPDATES = ${JSON.stringify(UPDATES)}
let served = false
let next = 900
const fake = async (url: any, init?: any) => {
  const u = String(url)
  if (u.includes('/file/bot')) return new Response('BYTES ' + u.split('/').pop())
  const method = u.split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') {
    if (!served) { served = true; result = UPDATES }
    else { await new Promise(r => setTimeout(r, 300)); result = [] }
  } else if (method === 'getFile') {
    result = { file_id: payload.file_id, file_unique_id: 'u' + payload.file_id, file_size: 5, file_path: 'files/' + payload.file_id + '.oga' }
  } else if (method.startsWith('send')) {
    const id = Number(payload.chat_id)
    result = { message_id: next++, date: ${NOW_S}, chat: { id, type: id < 0 ? 'supergroup' : 'private' }, text: payload.text }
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
      SAM_TRANSCRIBE_CMD: stub,
      IDEA_INBOX_DIR: ideaDir,
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  await new Promise(r => setTimeout(r, 5000))
  child.kill()
  stderr = await new Response(child.stderr).text()
}, 30000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const calls = () => (existsSync(argsLog) ? readFileSync(argsLog, 'utf8').trim().split('\n').filter(Boolean).map(l => l.split(' ')) : [])

describe('D-1191 A2 — every plugin-started transcription uses auto', () => {
  test('owner, co-owner, forwarded and idea voices were all transcribed', () => {
    const paths = calls().map(c => c[0])
    expect(paths.length, stderr).toBeGreaterThanOrEqual(4)
    expect(paths.some(p => p.includes(join(dir, 'ideas'))), JSON.stringify(paths)).toBe(true)
  })

  test('every transcribe call got the language `auto` (config language ru is not used)', () => {
    const langs = calls().map(c => c[1])
    expect(langs.length, stderr).toBeGreaterThanOrEqual(4)
    expect([...new Set(langs)], JSON.stringify(calls())).toEqual(['auto'])
  })
})

describe('D-1191 A1 — server wiring of the sent log', () => {
  test('the idea transcript echo (a plugin send) is in sent-YYYY-MM.log with chat_class and outcome, no chat id', () => {
    const p = join(stateDir, `sent-${new Date().toISOString().slice(0, 7)}.log`)
    expect(existsSync(p), stderr).toBe(true)
    const raw = readFileSync(p, 'utf8')
    expect(raw).not.toContain(String(GROUP))
    expect(raw).not.toContain('transcribed')
    const lines = raw.trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toContainEqual(expect.objectContaining({ method: 'sendMessage', chat_class: 'configured-group', outcome: 'archived' }))
  })
})
