/**
 * The line «somebody new may give tasks» — the real server.ts against a fake Bot API: the list changes on disk while it
 * runs. STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and the lock folder are a fresh temp dir; no network, no real token.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const OWNER = '111111111'
const G = '-1001112223334'

for (const locked of [false, true]) {
  describe(locked ? "the host's list" : 'the normal list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-people-notice-'))
    const lockDir = join(dir, locked ? 'lock' : 'no-lock-here')
    const stateDir = join(dir, 'state')
    const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
    const sentLog = join(dir, 'sent.log')
    let child: ReturnType<typeof Bun.spawn> | null = null
    afterAll(async () => { child?.kill(); await child?.exited; rmSync(dir, { recursive: true, force: true }) })

    const file = join(locked ? lockDir : stateDir, 'access.json')
    const write = (text: string) => { writeFileSync(file + '.t', text); renameSync(file + '.t', file) }
    const list = (people?: unknown) => write(JSON.stringify({
      dmPolicy: 'allowlist', allowFrom: [OWNER], ownerChatId: OWNER,
      groups: { [G]: { team: true, requireMention: true, allowFrom: ['none'], ...(people ? { people } : {}) } },
    }))
    const sent = () => readFileSync(sentLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    async function until(ok: () => boolean) {
      const end = Date.now() + 20000
      while (!ok()) {
        if (Date.now() > end) throw new Error(`timeout; sent: ${readFileSync(sentLog, 'utf8')}`)
        await new Promise(r => setTimeout(r, 100))
      }
    }

    test('one line per new right, into his DM and its archive', async () => {
      mkdirSync(stateDir)
      mkdirSync(join(data, 'state'), { recursive: true })
      if (locked) {
        mkdirSync(lockDir)
        writeFileSync(join(stateDir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [OWNER], groups: {}, pending: {} }))
      }
      list()
      writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: OWNER, language: 'ru' } }))
      writeFileSync(sentLog, '')
      const preload = join(dir, 'preload.ts')
      writeFileSync(preload, /* ts */ `
import { appendFileSync } from 'fs'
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
  let p: any = {}
  try { p = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') { await new Promise(r => setTimeout(r, 100)); result = [] }
  else if (method === 'getChat') result = { id: Number(p.chat_id), type: 'supergroup', title: 'Работа' }
  else if (method === 'getChatMember') result = { status: 'member', user: { id: p.user_id, is_bot: false, first_name: 'Анна', last_name: 'К' } }
  else if (method.startsWith('send')) {
    appendFileSync(${JSON.stringify(sentLog)}, JSON.stringify({ method, ...p }) + '\\n')
    result = { message_id: id++, date: ${Math.floor(Date.now() / 1000)}, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
      child = Bun.spawn([process.execPath, '--preload', preload, join(import.meta.dir, 'server.ts')], {
        cwd: import.meta.dir,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
        stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
      })
      await new Promise(r => setTimeout(r, 6500)) // a check passed: nobody new
      expect(sent()).toEqual([])

      const some = { method: 'sendMessage', chat_id: OWNER, text: 'Группа «Работа»: кто ещё теперь даёт задания: Анна К. Это не ты? Напиши мне' }
      list(['444444444'])
      await until(() => sent().length > 0)
      expect(sent()).toEqual([some])

      if (locked) { // a broken lock for a while: not «everybody is gone», so no second line after it
        write('{')
        await new Promise(r => setTimeout(r, 5500))
        list(['444444444'])
        await new Promise(r => setTimeout(r, 5500))
        expect(sent().length).toBe(1)
      }

      list('all')
      await until(() => sent().length > 1)
      const all = 'Группа «Работа»: задания теперь дают все. Это не ты? Напиши мне'
      expect(sent()).toEqual([some, { method: 'sendMessage', chat_id: OWNER, text: all }])
      const store = join(data, 'state', 'tg-archive', OWNER)
      await until(() => existsSync(store) && readdirSync(store).some(f => f.endsWith('.jsonl') && readFileSync(join(store, f), 'utf8').includes(all)))
      expect(JSON.parse(readFileSync(join(stateDir, 'people-told.json'), 'utf8'))).toEqual({ groups: { [G]: 'all' } })
    }, 90000)
  })
}
