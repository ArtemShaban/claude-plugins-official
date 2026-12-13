/**
 * D-1323 group connect in one message (spec sam-data dev/specs/2026-12-13-client-access-door-spec.md §2 C1, §3 A1):
 * in a group with no access entry, the install owner's (or a co-owner's) own, not-forwarded, not-via-bot explicit
 * @<bot> → exactly ONE wake with group_unlisted="1" and group_title; every other message there → nothing. Nothing is
 * archived; in locked mode no file is written; in normal mode seenGroups is recorded as before. reply / react /
 * edit_message to that chat stay refused. The real server.ts against a fake Bot API, driven over MCP stdio.
 *
 * STATE ISOLATION (dev-rules §1.2): HOME, TELEGRAM_STATE_DIR and the lock folder are a fresh mkdtemp dir; the preload
 * points access-lock.ts's LOCK_DIR (and so the co-owners file) at a temp path — the lock folder in locked mode, a path
 * that does not exist in normal mode — and sets process.platform to 'linux' (production code has no seam).
 * Normal mode has no co-owners by construction (the co-owners file lives under LOCK_DIR, whose presence IS locked mode).
 */
import { describe, test, expect } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111222333
const COOWNER = 222333444
const MEMBER = 777000111
const BOT = 'test_bot'
const G = -1009876543210 // not in the access list
const LISTED = -1001234567 // in the list (control)

type Note = { content: string; meta: Record<string, string> }

const at = (rest: string) => ({ text: `@${BOT}${rest}`, entities: [{ type: 'mention', offset: 0, length: BOT.length + 1 }] })

function groupMsg(updateId: number, from: number, extra: Record<string, unknown>, opts: { chat?: number; isBot?: boolean } = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: 10 + updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: opts.chat ?? G, type: 'supergroup', title: 'Аня "работа" <x>\nрабочая группа номер один для всех нас и ещё длиннее' },
      from: { id: from, is_bot: opts.isBot === true, first_name: 'u', username: 'u' + from },
      ...extra,
    },
  }
}

const UPDATES = [
  groupMsg(1, OWNER, at(' подключи эту группу')), // → the one wake
  groupMsg(2, MEMBER, at(' подключи эту группу')), // another member
  groupMsg(3, OWNER, { ...at(' переслал'), forward_origin: { type: 'user', date: 1, sender_user: { id: 5, is_bot: false, first_name: 'x' } } }),
  groupMsg(4, OWNER, { ...at(' инлайн'), via_bot: { id: 77, is_bot: true, first_name: 'gif', username: 'gif' } }),
  groupMsg(5, OWNER, { text: 'подключи эту группу' }), // no explicit mention
  groupMsg(6, OWNER, at(' бот пишет'), { isBot: true }), // a bot sender (with the owner's id — never a real case)
  groupMsg(7, COOWNER, at(' connect this group')), // the co-owner → a wake in locked mode only
  groupMsg(8, OWNER, at(' в списке'), { chat: LISTED }), // control: a listed group, owner allowed → a normal wake
]

function preloadSource(lockDir: string, callsLog: string): string {
  return /* ts */ `
import { appendFileSync } from 'fs'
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
const CALLS_LOG = ${JSON.stringify(callsLog)}
let served = false
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  appendFileSync(CALLS_LOG, method + '\\n')
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: '${BOT}' }
  else if (method === 'getUpdates') {
    if (!served) { served = true; result = ${JSON.stringify(UPDATES)} }
    else { await new Promise(r => setTimeout(r, 200)); result = [] }
  } else if (method.startsWith('send') || method === 'editMessageText') result = { message_id: 99, date: 0, chat: { id: 1, type: 'private' }, text: 'x' }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`
}

async function run(locked: boolean): Promise<{
  notes: Note[]
  tools: { name: string; isError: boolean; text: string }[]
  calls: string[]
  homeBefore: string
  homeAfter: string
  lockFilesBefore: string[]
  lockFilesAfter: string[]
  archiveFiles: string[]
  stderr: string
}> {
  const dir = mkdtempSync(join(tmpdir(), 'tg-connect-'))
  let child: ReturnType<typeof Bun.spawn> | null = null
  try {
    const lockDir = join(dir, locked ? 'lock' : 'no-lock-here')
    const access = {
      dmPolicy: 'allowlist',
      allowFrom: [String(OWNER)],
      groups: { [String(LISTED)]: { requireMention: false, allowFrom: [String(OWNER)] } },
    }
    if (locked) {
      mkdirSync(lockDir)
      writeFileSync(join(lockDir, 'access.json'), JSON.stringify({ ...access, ownerChatId: String(OWNER) }))
      writeFileSync(join(lockDir, 'co-owners'), `${COOWNER}\n`)
    }
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir)
    const home = JSON.stringify({ ...access, pending: {} })
    writeFileSync(join(stateDir, 'access.json'), home)
    const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
    const callsLog = join(dir, 'calls.log')
    writeFileSync(callsLog, '')
    const preload = join(dir, 'preload.ts')
    writeFileSync(preload, preloadSource(lockDir, callsLog))
    const lockFilesBefore = locked ? readdirSync(lockDir).sort() : []
    child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const notes: Note[] = []
    const responses = new Map<number, any>()
    let stderr = ''
    ;(async () => {
      const dec = new TextDecoder()
      let buf = ''
      for await (const c of child!.stdout as ReadableStream<Uint8Array>) {
        buf += dec.decode(c, { stream: true })
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          try {
            const m = JSON.parse(line)
            if (typeof m.id === 'number') responses.set(m.id, m)
            else if (m.method === 'notifications/claude/channel') notes.push(m.params)
          } catch {}
        }
      }
    })()
    ;(async () => {
      const dec = new TextDecoder()
      for await (const c of child!.stderr as ReadableStream<Uint8Array>) stderr += dec.decode(c, { stream: true })
    })()
    let nextId = 10
    const rpc = async (method: string, params: unknown): Promise<any> => {
      const id = nextId++
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      child!.stdin!.flush?.()
      const until = Date.now() + 15000
      while (!responses.has(id)) {
        if (Date.now() > until) throw new Error(`no response to ${method}; stderr: ${stderr.slice(-2000)}`)
        await new Promise(r => setTimeout(r, 25))
      }
      return responses.get(id)
    }
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    await new Promise(r => setTimeout(r, 2500))
    const tools: { name: string; isError: boolean; text: string }[] = []
    for (const [name, args] of [
      ['reply', { chat_id: String(G), text: 'привет' }],
      ['react', { chat_id: String(G), message_id: '11', emoji: '👍' }],
      ['edit_message', { chat_id: String(G), message_id: '11', text: 'x' }],
    ] as [string, Record<string, unknown>][]) {
      const r = await rpc('tools/call', { name, arguments: args })
      const res = r.result ?? {}
      tools.push({ name, isError: res.isError === true, text: res.content?.[0]?.text ?? JSON.stringify(r) })
    }
    const archiveRoot = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data', 'state', 'tg-archive')
    const archiveFiles: string[] = []
    const walk = (p: string) => {
      if (!existsSync(p)) return
      for (const n of readdirSync(p, { withFileTypes: true })) {
        const q = join(p, n.name)
        if (n.isDirectory()) walk(q)
        else archiveFiles.push(q.slice(archiveRoot.length + 1))
      }
    }
    walk(archiveRoot)
    return {
      notes,
      tools,
      calls: readFileSync(callsLog, 'utf8').split('\n').filter(Boolean),
      homeBefore: home,
      homeAfter: readFileSync(join(stateDir, 'access.json'), 'utf8'),
      lockFilesBefore,
      lockFilesAfter: locked ? readdirSync(lockDir).sort() : [],
      archiveFiles,
      stderr,
    }
  } finally {
    child?.kill()
    rmSync(dir, { recursive: true, force: true })
  }
}

function connectWakes(notes: Note[]): Note[] {
  return notes.filter(n => n.meta.group_unlisted === '1')
}

function checkCommon(r: Awaited<ReturnType<typeof run>>, expectedConnect: string[]) {
  const wakes = connectWakes(r.notes)
  expect(wakes.map(n => n.meta.user_id)).toEqual(expectedConnect)
  for (const n of wakes) {
    expect(n.meta.chat_id).toBe(String(G))
    // the title is data: no quote, newline or angle bracket reaches the attribute; ≤ 64 UTF-16 units
    expect(n.meta.group_title.length).toBeLessThanOrEqual(64)
    expect(n.meta.group_title).not.toMatch(/["<>\n\r]/)
    expect(n.meta.group_title.startsWith('Аня _работа_ _x_')).toBe(true)
    expect(n.meta.group_mode).toBeUndefined()
  }
  expect(wakes[0]!.content).toBe(`@${BOT} подключи эту группу`)
  // nothing else from G woke the session; the listed group's owner message did (control)
  expect(r.notes.filter(n => n.meta.chat_id === String(G)).length).toBe(expectedConnect.length)
  expect(r.notes.filter(n => n.meta.chat_id === String(LISTED)).length).toBe(1)
  // no ack reaction, no buttons, nothing posted into G for these messages
  expect(r.calls.filter(c => c === 'setMessageReaction').length).toBe(0)
  // reply / react / edit_message to the unlisted group: each refused, no send
  for (const t of r.tools) {
    expect(t.isError).toBe(true)
    expect(t.text).toContain('not allowlisted')
  }
  expect(r.calls.filter(c => c.startsWith('send') || c === 'editMessageText').length).toBe(0)
  // nothing archived for G (the listed group's line may exist)
  expect(r.archiveFiles.filter(f => f.includes(String(-G)))).toEqual([])
  expect(r.archiveFiles.some(f => f.includes(String(-LISTED)))).toBe(true) // the archive works (control)
}

describe('group connect wake (D-1323, spec A1)', () => {
  test('locked mode: the owner and a co-owner each wake once; others dropped; no file written', async () => {
    const r = await run(true)
    expect(r.stderr).toContain('access locked by the host')
    checkCommon(r, [String(OWNER), String(COOWNER)])
    expect(r.homeAfter).toBe(r.homeBefore) // no seenGroups / prune write
    expect(r.lockFilesAfter).toEqual(r.lockFilesBefore)
  }, 30000)

  test('normal mode: the owner wakes once; others dropped; seenGroups recorded as before', async () => {
    const r = await run(false)
    expect(r.stderr).not.toContain('access locked by the host')
    checkCommon(r, [String(OWNER)])
    const home = JSON.parse(r.homeAfter)
    expect(Object.keys(home.seenGroups ?? {})).toContain(String(G))
  }, 30000)
})
