/**
 * The group archive is complete (spec sam-data dev/analysis/2026-12-28-group-archive-complete-spec.md P1–P3; AC 6, 8,
 * 9, 11): the real server.ts against a fake Bot API (preload; no network, no real token). STATE ISOLATION (dev-rules
 * §1.2): HOME and TELEGRAM_STATE_DIR under a fresh mkdtemp dir, LOCK_DIR pointed at a path inside it that does not
 * exist, as in team-group.server.test.ts. The preload also runs the one-hour timer every 200 ms.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const OWNER = 111111111
const MEMBER = 444444444
const BOT = 'test_bot'
const TEAM = -1001112223334
const PLAIN = -1005556667778 // a group with an allowFrom list the member is not on
const BASIC = -5009990001
const UNLISTED = -1001112225555
const NOW_S = Math.floor(Date.now() / 1000)
const MONTH = new Date(NOW_S * 1000).toISOString().slice(0, 7)

let dir: string
let archive: string
let stateDir: string
let notifications: { content: string; meta: Record<string, string> }[] = []
let stderr = ''

const from = (id: number) => ({ id, is_bot: false, first_name: 'n', username: `u${id}` })
const at = { entities: [{ type: 'mention', offset: 0, length: BOT.length + 1 }] }
const caption = { caption: `@${BOT} x`, caption_entities: at.entities }
function msg(id: number, chat: number, sender: number, extra: Record<string, unknown>) {
  const type = chat > 0 ? 'private' : chat === BASIC ? 'group' : 'supergroup'
  return { update_id: id, message: { message_id: id, date: NOW_S, chat: { id: chat, type, title: 't' }, from: from(sender), ...extra } }
}
const photo = (id: string) => ({ photo: [{ file_id: id, file_unique_id: 'u' + id, width: 9, height: 9, file_size: 5 }] })
const voice = (id: string) => ({ voice: { file_id: id, file_unique_id: 'u' + id, duration: 2, file_size: 5 } })

const UPDATES = [
  msg(1, PLAIN, MEMBER, { text: `@${BOT} чужой текст`, ...at }),
  msg(2, PLAIN, MEMBER, photo('P2')),
  msg(3, PLAIN, MEMBER, { dice: { emoji: '🎲', value: 1 } }),
  msg(4, UNLISTED, MEMBER, { text: 'не в списке' }),
  msg(5, UNLISTED, MEMBER, { dice: { emoji: '🎲', value: 1 } }),
  ...[TEAM, PLAIN, BASIC].flatMap((chat, i) => [
    msg(10 + i * 2, chat, OWNER, { ...photo(`P${10 + i * 2}`), ...caption }),
    msg(11 + i * 2, chat, OWNER, voice(`V${11 + i * 2}`)),
  ]),
  msg(20, OWNER, OWNER, photo('P20')),
  msg(21, OWNER, OWNER, voice('V21')),
  msg(30, TEAM, MEMBER, { document: { file_id: 'RETRY', file_unique_id: 'uR', file_name: 'a.pdf', file_size: 5 } }),
]

const chatDir = (chat: number) => join(archive, String(chat))
const rows = (chat: number): { msg_id: number; kind: string }[] =>
  existsSync(join(chatDir(chat), `${MONTH}.jsonl`))
    ? readFileSync(join(chatDir(chat), `${MONTH}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    : []
const kept = (chat: number) => (existsSync(join(chatDir(chat), 'files')) ? readdirSync(join(chatDir(chat), 'files')).sort() : [])

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-group-archive-e2e-'))
  stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist', allowFrom: [String(OWNER)],
    groups: {
      [String(TEAM)]: { team: true, requireMention: true, allowFrom: ['none'] },
      [String(PLAIN)]: { requireMention: true, allowFrom: [String(OWNER)], contextBuffer: true },
      [String(BASIC)]: { requireMention: true, allowFrom: [] },
    },
    pending: {},
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  archive = join(data, 'state', 'tg-archive')

  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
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
// The hourly file retry, every 200 ms.
const every = globalThis.setInterval
globalThis.setInterval = ((fn: any, ms?: number, ...a: any[]) => every(fn, ms === 3_600_000 ? 200 : ms, ...a)) as any
const UPDATES = ${JSON.stringify(UPDATES)}
let served = false
let refused = false
const fake = async (url: any, init?: any) => {
  const u = String(url)
  if (u.includes('/file/bot')) return new Response('BYTES')
  const method = u.split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: '${BOT}', can_read_all_group_messages: false }
  else if (method === 'getUpdates') {
    if (!served) { served = true; result = UPDATES }
    else { await new Promise(r => setTimeout(r, 300)); result = [] }
  } else if (method === 'getChatMember') {
    result = { status: String(payload.chat_id) === '${TEAM}' ? 'administrator' : 'member', user: { id: 1 } }
  } else if (method === 'getFile') {
    if (payload.file_id === 'RETRY' && !refused) {
      refused = true
      return new Response(JSON.stringify({ ok: false, error_code: 502, description: 'Bad Gateway' }), { status: 502 })
    }
    result = { file_id: payload.file_id, file_unique_id: 'u', file_size: 5, file_path: 'files/x.' + (payload.file_id[0] === 'P' ? 'jpg' : 'oga') }
  } else if (method.startsWith('send')) {
    result = { message_id: 900, date: ${NOW_S}, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)

  const proc = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test',
      SAM_TRANSCRIBE_CMD: 'echo transcribed', IDEA_INBOX_DIR: join(dir, 'ideas'),
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  const send = (m: unknown) => { proc.stdin.write(JSON.stringify(m) + '\n'); proc.stdin.flush() }
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const out = (async () => {
    let buf = ''
    for await (const chunk of proc.stdout) {
      buf += new TextDecoder().decode(chunk)
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        try {
          const m = JSON.parse(line)
          if (m.method === 'notifications/claude/channel') notifications.push(m.params)
        } catch {}
      }
    }
  })()
  const err = (async () => { for await (const c of proc.stderr) stderr += new TextDecoder().decode(c) })()
  const end = Date.now() + 20_000
  while (Date.now() < end && !(kept(TEAM).includes('30.oga') && notifications.length >= 5)) await Bun.sleep(100)
  await Bun.sleep(600) // the media keeps still in flight
  proc.kill()
  await Promise.all([out, err, proc.exited])
}, 40_000)

afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

describe('a configured group archives every member (AC 8)', () => {
  test('a text, a photo and a dice from a member outside allowFrom: three rows, the bytes, no wake, no buffer', () => {
    expect(rows(PLAIN).filter(r => r.msg_id <= 3).map(r => `${r.msg_id}:${r.kind}`).sort()).toEqual(['1:text', '2:photo', '3:dice'])
    expect(kept(PLAIN)).toContain('2.jpg')
    expect(notifications.filter(n => ['1', '2', '3'].includes(n.meta.message_id))).toEqual([])
    const buffer = join(stateDir, 'group-buffer', `${PLAIN}.jsonl`) // may hold the owner's own unaddressed voice
    expect(existsSync(buffer) ? readFileSync(buffer, 'utf8') : '').not.toContain(`u${MEMBER}`)
  })

  test('an unlisted group leaves no row, as before', () => {
    expect(existsSync(chatDir(UNLISTED))).toBe(false)
  })
})

describe('his group photo and voice are kept (AC 9)', () => {
  test('team, plain and basic group: bytes in files/; delivery unchanged (the @ photo wakes with its image_path)', () => {
    expect(kept(TEAM)).toEqual(expect.arrayContaining(['10.jpg', '11.oga']))
    expect(kept(PLAIN)).toEqual(expect.arrayContaining(['12.jpg', '13.oga']))
    expect(kept(BASIC)).toEqual(expect.arrayContaining(['14.jpg', '15.oga']))
    for (const id of ['10', '12', '14']) {
      expect(notifications.find(n => n.meta.message_id === id)?.meta.image_path, stderr).toContain('/inbox/')
    }
  })

  test('his DM: delivered, nothing in files/', () => {
    expect(rows(OWNER).map(r => r.msg_id).sort()).toEqual([20, 21])
    expect(kept(OWNER)).toEqual([])
  })
})

describe('the hourly retry runs inside the plugin (AC 11)', () => {
  test('a refused download leaves a receipt; the next pass keeps the bytes and removes it', () => {
    expect(kept(TEAM)).toContain('30.oga')
    expect(kept(TEAM)).not.toContain('30.missing')
    expect(stderr).toContain('hourly file retry: kept 1, not kept 0')
  })
})

describe('groups-seen records what the bot can see (AC 6)', () => {
  test('administrator → sees_all true; member with privacy on → false', () => {
    const seen = JSON.parse(readFileSync(join(stateDir, 'groups-seen.json'), 'utf8')).groups
    expect(seen[String(TEAM)].sees_all).toBe(true)
    expect(seen[String(PLAIN)].sees_all).toBe(false)
  })
})
