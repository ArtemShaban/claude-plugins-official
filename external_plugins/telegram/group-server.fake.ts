/**
 * The real server.ts against a fake Bot API, for the tests of groups (group-people.server.test.ts,
 * group-places.server.test.ts): updates go in by feed(), wakes come out in `notes`, tools are called by call().
 *
 * STATE ISOLATION (dev-rules §1.2): HOME, TELEGRAM_STATE_DIR and the lock folder are a fresh mkdtemp dir; the preload
 * points access-lock.ts's LOCK_DIR there and sets process.platform to 'linux' (production code has no seam).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import PEOPLE from './group-people.cases.json'
import PLACES from './group-places.cases.json'
import { mayGiveTasks, topicsWithPiece, type GroupGatePolicy } from './group-access'

export const BOT = 'test_bot'
export const NOW_S = Math.floor(Date.now() / 1000)
export const ids: Record<string, string> = { ...PEOPLE.ids, ...PLACES.ids }
export type Note = { content: string; meta: Record<string, string> }

const mention = [{ type: 'mention', offset: 0, length: BOT.length + 1 }]
export const botUser = { id: 1, is_bot: true, first_name: 'bot', username: BOT }

export function body(kind: string): Record<string, unknown> {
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
/** The id the next message() gets. */
export const upcomingId = () => nextId
export function message(chat: number, who: string, extra: Record<string, unknown>) {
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
  if (init?.body != null && typeof init.body !== 'string') { // a file: a multipart stream; its plain fields are the payload
    const parts: Uint8Array[] = []
    for await (const c of init.body) parts.push(typeof c === 'string' ? Buffer.from(c) : c)
    for (const [, k, v] of Buffer.concat(parts).toString('latin1').matchAll(/name="([^"]+)"\\r\\n\\r\\n([^\\r]*)\\r\\n/g)) payload[k] = v
  } else try { payload = JSON.parse(init?.body ?? '{}') } catch {}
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
export function install(locked: boolean, groups: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-people-'))
  const lockDir = join(dir, locked ? 'lock' : 'no-lock-here')
  const stateDir = join(dir, 'state')
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  const access = { dmPolicy: 'allowlist', allowFrom: [ids.owner], ackReaction: '👀', groups }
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
  writeFileSync(join(stateDir, 'people-told.json'), JSON.stringify({ groups: Object.fromEntries(Object.entries(groups as Record<string, GroupGatePolicy>)
    .flatMap(([g, e]) => [[g, mayGiveTasks(e)], ...topicsWithPiece(e).map(t => [`${g}:${t}`, mayGiveTasks(e, t)])])) }))
  const updatesFile = join(dir, 'updates.json')
  const preload = join(dir, 'preload.ts')
  const callsLog = join(dir, 'calls.log')
  const tts = join(dir, 'tts.sh') // text, output file, language
  writeFileSync(tts, 'printf ogg > "$2"\n')
  writeFileSync(callsLog, '')
  writeFileSync(preload, preloadSource(lockDir, updatesFile, callsLog))
  const notes: Note[] = []
  const permissions: unknown[] = []
  let stderr = ''
  let child: ReturnType<typeof Bun.spawn> | null = null
  const answers = new Map<number, any>()
  let nextCall = 10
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
    /** Another list of groups, while the server runs. */
    list(next: Record<string, unknown>, options: Record<string, unknown> = {}) {
      const file = locked ? join(lockDir, 'access.json') : join(stateDir, 'access.json')
      writeFileSync(file + '.new', JSON.stringify({ ...access, ...options, groups: next, ...(locked ? { ownerChatId: ids.owner } : { pending: {} }) }))
      renameSync(file + '.new', file)
    },
    feed(us: unknown[]) {
      writeFileSync(updatesFile + '.tmp', JSON.stringify(us))
      renameSync(updatesFile + '.tmp', updatesFile)
    },
    async start() {
      const c = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
        cwd: import.meta.dir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test', SAM_TTS_CMD: `sh ${tts}` },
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
              if (typeof m.id === 'number') answers.set(m.id, m)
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
    /** One tool call; `error` = it was refused or failed. */
    async call(name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
      const id = nextCall++
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n')
      child!.stdin!.flush?.()
      await until(`the answer of ${name}`, () => answers.has(id))
      const r = answers.get(id).result
      return { text: r?.content?.[0]?.text ?? JSON.stringify(answers.get(id)), error: r?.isError === true }
    },
    async stop() {
      child?.kill()
      await child?.exited
      child = null
    },
    clean() { rmSync(dir, { recursive: true, force: true }) },
  }
}
