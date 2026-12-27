/**
 * The line «somebody new may give tasks» — the real server.ts against a fake Bot API, on the normal and on the host's
 * list: the list changes on disk while it runs. STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and the lock folder are a
 * fresh temp dir; no network, no real token.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const OWNER = '111111111'
const NEXT_OWNER = '222222222'
const ANNA = '444444444'
const TEAM = '-1001112223334'
const PLAIN = '-1005556667778'
const CHECK = 5500 // longer than one check of the list

const ALL = 'Группа «Работа»: задания теперь дают все. Это не ты? Напиши мне'
const SOME = 'Группа «Работа»: кто ещё теперь даёт задания: Анна К. Это не ты? Напиши мне'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function install(locked: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-people-notice-'))
  const lockDir = join(dir, locked ? 'lock' : 'no-lock-here')
  const stateDir = join(dir, 'state')
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  const callsLog = join(dir, 'calls.log')
  const mode = join(dir, 'mode.json') // what the fake Bot API does: {code?: number, nameMs?: number}
  mkdirSync(stateDir)
  mkdirSync(join(data, 'state'), { recursive: true })
  if (locked) {
    mkdirSync(lockDir)
    writeFileSync(join(stateDir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [OWNER], groups: {}, pending: {} }))
  }
  writeFileSync(callsLog, '')
  writeFileSync(mode, '{}')
  const file = join(locked ? lockDir : stateDir, 'access.json')
  const put = (path: string, text: string) => { writeFileSync(path + '.t', text); renameSync(path + '.t', path) }
  const preload = join(dir, 'preload.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync, readFileSync } from 'fs'
import { plugin } from 'bun'
Object.defineProperty(process, 'platform', { value: 'linux' })
plugin({ name: 'test-lock-dir', setup(build) {
  build.onLoad({ filter: /access-lock\\.ts$/ }, async args => {
    const src = await Bun.file(args.path).text()
    const out = src.replace("'/etc/sam-telegram-access'", ${JSON.stringify(JSON.stringify(lockDir))})
    if (out === src) throw new Error('test preload: LOCK_DIR constant not found')
    return { contents: out, loader: 'ts' }
  })
} })
let id = 50
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  const mode = JSON.parse(readFileSync(${JSON.stringify(mode)}, 'utf8'))
  let p: any = {}
  try { p = JSON.parse(init?.body ?? '{}') } catch {}
  appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, chat_id: p.chat_id, text: p.text }) + '\\n')
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') { await new Promise(r => setTimeout(r, 300)); result = [] }
  else if (method === 'getChat') result = { id: Number(p.chat_id), type: 'supergroup', title: 'Работа' }
  else if (method === 'getChatMember') {
    await new Promise(r => setTimeout(r, mode.nameMs ?? 0))
    result = { status: 'member', user: { id: p.user_id, is_bot: false, first_name: 'Анна', last_name: 'К' } }
  } else if (method.startsWith('send')) {
    if (mode.code) return new Response(JSON.stringify({ ok: false, error_code: mode.code, description: 'x' }), { status: mode.code, headers: { 'content-type': 'application/json' } })
    result = { message_id: id++, date: ${Math.floor(Date.now() / 1000)}, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  let child: ReturnType<typeof Bun.spawn> | null = null
  const calls = (): { method: string; chat_id?: unknown; text?: string }[] =>
    readFileSync(callsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const until = async (what: string, ok: () => boolean) => {
    const end = Date.now() + 20000
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timeout: ${what}; calls: ${readFileSync(callsLog, 'utf8').slice(-1500)}`)
      await sleep(50)
    }
  }
  const told = join(stateDir, 'people-told.json')
  return {
    calls, until, told, data, put, file,
    sent: () => calls().filter(c => c.method.startsWith('send')).map(c => [String(c.chat_id), c.text]),
    api: (m: { code?: number; nameMs?: number }) => put(mode, JSON.stringify(m)),
    /** The access list, and the owner in both places that name them. */
    list(groups: Record<string, unknown>, owner = OWNER) {
      put(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: owner, language: 'ru' } }))
      put(file, JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [OWNER, NEXT_OWNER], ownerChatId: owner, groups }))
    },
    /** Up when the first check of the list has left its file. */
    async start() {
      const polls = calls().filter(c => c.method === 'getUpdates').length
      child = Bun.spawn([process.execPath, '--preload', preload, join(import.meta.dir, 'server.ts')], {
        cwd: import.meta.dir,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
        stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
      })
      await until('the first poll', () => calls().filter(c => c.method === 'getUpdates').length > polls)
      await until('the first check', () => existsSync(told))
    },
    async stop() { child?.kill(); await child?.exited; child = null },
    clean() { rmSync(dir, { recursive: true, force: true }) },
  }
}

const team = (people?: unknown) => ({ team: true, requireMention: true, allowFrom: ['none'], ...(people ? { people } : {}) })
const plain = (allowFrom: string[]) => ({ requireMention: true, allowFrom })

for (const locked of [false, true]) {
  describe(locked ? "the host's list" : 'the normal list', () => {
    const it = install(locked)
    afterAll(async () => { await it.stop(); it.clean() })

    test('one line per new right, in both kinds of group; the same right in the other shape is silent', async () => {
      const open = '-1009990001112' // an ordinary group open to everyone since before the notice existed
      const rest = { [open]: plain([]) }
      it.list({ ...rest, [TEAM]: team(), [PLAIN]: plain([OWNER]) })
      await it.start()
      await sleep(CHECK)
      expect(it.sent()).toEqual([])

      it.list({ ...rest, [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER]) })
      await it.until('people', () => it.sent().length === 1)
      it.list({ ...rest, [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER, ANNA]) })
      await it.until('allowFrom', () => it.sent().length === 2)
      expect(it.sent()).toEqual([[OWNER, SOME], [OWNER, SOME]])

      // The other shape, a right taken away, a broken host list for a while.
      it.list({ ...rest, [TEAM]: team(), [PLAIN]: team([ANNA]) })
      await sleep(CHECK)
      if (locked) {
        it.put(it.file, '{')
        await sleep(CHECK)
        it.list({ ...rest, [TEAM]: team(), [PLAIN]: team([ANNA]) })
        await sleep(CHECK)
      }
      expect(it.sent().length).toBe(2)

      it.list({ ...rest, [TEAM]: team('all'), [PLAIN]: team([ANNA]) })
      await it.until('everyone', () => it.sent().length === 3)
      expect(it.sent()[2]).toEqual([OWNER, ALL])
      const store = join(it.data, 'state', 'tg-archive', OWNER)
      await it.until('his archive', () => existsSync(store) && readdirSync(store).some(f => f.endsWith('.jsonl') && readFileSync(join(store, f), 'utf8').includes(ALL)))
    }, 120000)

    test('504 on the send: one attempt, after a restart too', async () => {
      const before = it.sent().length
      it.api({ code: 504 })
      it.list({ [TEAM]: team('all'), [PLAIN]: plain([]) })
      await it.until('the attempt', () => it.sent().length === before + 1)
      it.api({})
      await it.stop()
      await it.start()
      await sleep(CHECK + 1000)
      expect(it.sent().length).toBe(before + 1)
    }, 60000)

    test('the owner changed while the name was asked: the new one gets the line, the old one nothing', async () => {
      const before = it.sent().length
      const asked = it.calls().filter(c => c.method === 'getChatMember').length
      it.api({ nameMs: 2000 })
      it.list({ [TEAM]: team(), [PLAIN]: team() })
      await sleep(CHECK)
      it.list({ [TEAM]: team([ANNA]), [PLAIN]: team() })
      await it.until('the name asked', () => it.calls().filter(c => c.method === 'getChatMember').length > asked)
      it.list({ [TEAM]: team([ANNA]), [PLAIN]: team() }, NEXT_OWNER)
      await it.until('the line', () => it.sent().length > before)
      await sleep(CHECK)
      expect(it.sent().slice(before)).toEqual([[NEXT_OWNER, SOME]])
    }, 60000)

    test('an owner id that is a group, or no owner → nothing is sent', async () => {
      const before = it.sent().length
      for (const owner of [TEAM, '']) {
        it.list({ [TEAM]: team('all'), [PLAIN]: team() }, owner)
        await sleep(CHECK * 2)
      }
      expect(it.sent().length).toBe(before)
    }, 60000)
  })
}
