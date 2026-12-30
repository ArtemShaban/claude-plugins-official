/**
 * The line «somebody new may give tasks» — the real server.ts against a fake Bot API, on the normal and on the host's
 * list: the list changes on disk while it runs. The two pauses of people-notice.ts are shortened inside the process.
 * Silence counts only when the server has checked the list after it (quiet()): a dead one is silent too.
 * STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and the lock folder are a fresh temp dir; no network, no real token.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const OWNER = '111111111'
const NEXT_OWNER = '222222222'
const ANNA = '444444444'
const TEAM = '-1001112223334'
const PLAIN = '-1005556667778'
const CO_OWNER = '333333333'
const MARK = '-1009999999999' // see checked()
const RETRY = 1500 // the pause before a second try, in the process under test

const ALL = 'Группа «Работа»: задания теперь дают все. Это не ты? Напиши мне'
const SOME = 'Группа «Работа»: задания теперь дают и другие: Анна К. Это не ты? Напиши мне'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

type Mode = {
  /** The send is refused with this code / answered after so long. */
  code?: number; sendMs?: number
  /** getChat: refused with this code / the connection breaks / other titles by chat. */
  titleCode?: number; titleBreaks?: true; titles?: Record<string, string>
  nameMs?: number; meMs?: number
}

function install(locked: boolean, checkMs = 200) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-people-notice-'))
  const lockDir = join(dir, locked ? 'lock' : 'no-lock-here')
  const stateDir = join(dir, 'state')
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  const callsLog = join(dir, 'calls.log')
  const mode = join(dir, 'mode.json') // what the fake Bot API does: Mode
  const errors = join(dir, 'stderr.log')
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
plugin({ name: 'fast-notice', setup(build) {
  build.onLoad({ filter: /people-notice\\.ts$/ }, async args => {
    const src = await Bun.file(args.path).text()
    const out = src.replace('CHECK_MS = 5000', 'CHECK_MS = ${checkMs}').replace('RETRY_MS = 60_000', 'RETRY_MS = ${RETRY}')
    if (out === src) throw new Error('constants not found')
    return { contents: out, loader: 'ts' }
  })
} })
let id = 50
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  const mode: any = JSON.parse(readFileSync(${JSON.stringify(mode)}, 'utf8'))
  let p: any = {}
  try { p = JSON.parse(init?.body ?? '{}') } catch {}
  appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, chat_id: p.chat_id, text: p.text, at: Date.now() }) + '\\n')
  let result: unknown = true
  if (method === 'getMe') { await new Promise(r => setTimeout(r, mode.meMs ?? 0)); result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' } }
  else if (method === 'getUpdates') { await new Promise(r => setTimeout(r, 300)); result = [] }
  else if (method === 'getChat' && mode.titleBreaks) throw Object.assign(new Error('The socket connection was closed unexpectedly'), { code: 'ECONNRESET' })
  else if (method === 'getChat' && mode.titleCode) return new Response(JSON.stringify({ ok: false, error_code: mode.titleCode, description: 'x' }), { status: mode.titleCode, headers: { 'content-type': 'application/json' } })
  else if (method === 'getChat') result = { id: Number(p.chat_id), type: 'supergroup', title: mode.titles?.[p.chat_id] ?? 'Работа' }
  else if (method === 'getChatMember') {
    await new Promise(r => setTimeout(r, mode.nameMs ?? 0))
    result = { status: 'member', user: { id: p.user_id, is_bot: false, first_name: 'Анна', last_name: 'К' } }
  } else if (method.startsWith('send')) {
    if (mode.sendMs) await new Promise(r => setTimeout(r, mode.sendMs))
    if (mode.code) return new Response(JSON.stringify({ ok: false, error_code: mode.code, description: 'x' }), { status: mode.code, headers: { 'content-type': 'application/json' } })
    result = { message_id: id++, date: ${Math.floor(Date.now() / 1000)}, chat: { id: Number(p.chat_id), type: 'private' }, text: p.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  let child: ReturnType<typeof Bun.spawn> | null = null
  const calls = (): { method: string; chat_id?: unknown; text?: string; at: number }[] =>
    readFileSync(callsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const until = async (what: string, ok: () => boolean) => {
    const end = Date.now() + 30000
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timeout: ${what}; calls: ${readFileSync(callsLog, 'utf8').slice(-1500)}`)
      await sleep(50)
    }
  }
  const told = join(stateDir, 'people-told.json')
  const state = (): { groups: Record<string, string[]>; waiting: unknown[] } => JSON.parse(readFileSync(told, 'utf8'))
  let left = 90
  let last: [Record<string, unknown>, string?, { config?: string; allow?: string[] }?] = [{}]
  /** The access list, and the owner in both places that name them. */
  function list(groups: Record<string, unknown>, owner = OWNER, { config = owner, allow = [OWNER, NEXT_OWNER] }: { config?: string; allow?: string[] } = {}) {
    last = [groups, owner, { config, allow }]
    const mark = plain(Array.from({ length: left-- }, (_, i) => String(900000 + i)))
    put(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: config, language: 'ru' } }))
    put(file, JSON.stringify({ dmPolicy: 'allowlist', allowFrom: allow, ownerChatId: owner, groups: { ...groups, [MARK]: mark } }))
  }
  /** The same list with one person less in the group MARK: silent, but seen in the file once the server has checked it. */
  async function checked() {
    list(...last)
    await until('the list checked', () => state().groups[MARK]?.length === left + 1)
  }
  return {
    calls, until, checked, list, state, data, put, file, lockDir, stateDir,
    sent: () => calls().filter(c => c.method.startsWith('send')).map(c => [String(c.chat_id), c.text]),
    count: (method: string) => calls().filter(c => c.method === method).length,
    stderr: () => (existsSync(errors) ? readFileSync(errors, 'utf8') : ''),
    api: (m: Mode) => put(mode, JSON.stringify(m)),
    async quiet(ms: number) { await sleep(ms); await checked() },
    async start(ready: 'checked' | 'polls' | 'spawned' = 'checked') {
      const polls = calls().filter(c => c.method === 'getUpdates').length
      child = Bun.spawn([process.execPath, '--preload', preload, join(import.meta.dir, 'server.ts')], {
        cwd: import.meta.dir,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
        stdin: 'pipe', stdout: 'ignore', stderr: Bun.file(errors),
      })
      if (ready !== 'spawned') await until('the first poll', () => calls().filter(c => c.method === 'getUpdates').length > polls)
      if (ready === 'checked') await checked()
    },
    async stop(sig: NodeJS.Signals = 'SIGTERM') { child?.kill(sig); await child?.exited; child = null },
    /** After every scenario: the file is the owner's alone; no title or name in it or in an error line. */
    private() {
      expect(statSync(told).mode & 0o777).toBe(0o600)
      expect(readFileSync(told, 'utf8') + this.stderr()).not.toMatch(/Работа|Анна|Открытая/)
    },
    clean() { rmSync(dir, { recursive: true, force: true }) },
  }
}

const team = (people?: unknown) => ({ team: true, requireMention: true, allowFrom: ['none'], ...(people ? { people } : {}) })
const plain = (allowFrom: string[]) => ({ requireMention: true, allowFrom })

for (const locked of [false, true]) describe(locked ? "the host's list" : 'the normal list', () => {
  const each = (name: string, f: (it: ReturnType<typeof install>) => Promise<void>, checkMs?: number) =>
    test.concurrent(name, async () => {
      const it = install(locked, checkMs)
      try {
        await f(it)
        it.private()
      } finally {
        await it.stop()
        it.clean()
      }
    }, 150000)

  each('a listed group nobody writes in is named by one getChat, one connected later too (groups-seen.ts)', async it => {
    const seen = (): Record<string, { title: string }> => { try { return JSON.parse(readFileSync(join(it.stateDir, 'groups-seen.json'), 'utf8')).groups } catch { return {} } }
    const asked = (chat: string) => it.calls().filter(c => c.method === 'getChat' && String(c.chat_id) === chat).length
    it.api({ titles: { [TEAM]: 'Открытая' } })
    it.list({ [TEAM]: team() })
    await it.start()
    await it.until('the name', () => seen()[TEAM]?.title === 'Открытая')
    it.api({ titleCode: 403 })
    it.list({ [TEAM]: team(), [PLAIN]: plain([OWNER]) })
    await it.until('the new group asked', () => asked(PLAIN) === 1)
    await it.quiet(1000)
    expect([asked(TEAM), asked(PLAIN), seen()[PLAIN]]).toEqual([1, 1, undefined])
    expect(it.stderr()).toContain(`does not tell how group ${PLAIN} is called`)
  })

  each('one line per new right, in both kinds of group; the same right in the other shape, a co-owner, a withdrawal are silent', async it => {
    if (locked) writeFileSync(join(it.lockDir, 'co-owners'), CO_OWNER + '\n')
    const co = locked ? [CO_OWNER] : []
    it.list({ [TEAM]: team(), [PLAIN]: plain([OWNER]) })
    await it.start()
    it.list({ [TEAM]: team([OWNER, ...co]), [PLAIN]: plain([OWNER, ...co]) })
    await it.quiet(RETRY)
    expect(it.sent()).toEqual([])
    if (locked) expect(it.state().groups).toMatchObject({ [TEAM]: [OWNER, CO_OWNER], [PLAIN]: [OWNER, CO_OWNER] })

    it.list({ [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER]) })
    await it.until('people', () => it.sent().length === 1)
    it.list({ [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER, ANNA]) })
    await it.until('allowFrom', () => it.sent().length === 2)
    expect(it.sent()).toEqual([[OWNER, SOME], [OWNER, SOME]])

    it.list({ [TEAM]: plain([ANNA]), [PLAIN]: team([ANNA]) }) // both ways
    await it.checked()
    it.list({ [TEAM]: team(), [PLAIN]: team([ANNA]) })
    await it.checked()
    if (locked) {
      it.put(it.file, '{')
      await it.until('the broken list read', () => it.stderr().includes('not JSON'))
      await sleep(RETRY)
      it.list({ [TEAM]: team(), [PLAIN]: team([ANNA]) })
    }
    await it.quiet(RETRY)
    expect(it.sent().length).toBe(2)

    it.list({ [TEAM]: team('all'), [PLAIN]: team([ANNA]) })
    await it.until('everyone', () => it.sent().length === 3)
    expect(it.sent()[2]).toEqual([OWNER, ALL])
    const store = join(it.data, 'state', 'tg-archive', OWNER)
    await it.until('his archive', () => existsSync(store) && readdirSync(store).some(f => f.endsWith('.jsonl') && readFileSync(join(store, f), 'utf8').includes(ALL)))
  })

  if (locked) each('the client\'s own file (D-1565): a person and everyone are one line each; the same rights carried over and a broken file give none', async it => {
    const file = (groups: Record<string, unknown> | string) => it.put(join(it.data, 'state', 'tg-groups.json'), typeof groups === 'string' ? groups : JSON.stringify({ groups }))
    it.list({ [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER]) })
    await it.start()
    await it.until('the line for the right the host gave', () => it.sent().length === 1)
    file({ [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER]) }) // carried over
    await it.quiet(RETRY)
    expect(it.sent().length).toBe(1)
    file({ [TEAM]: team([ANNA]), [PLAIN]: plain([OWNER, ANNA]) })
    await it.until('one person', () => it.sent().length === 2)
    file({ [TEAM]: team('all'), [PLAIN]: plain([OWNER, ANNA]) })
    await it.until('everyone', () => it.sent().length === 3)
    file('{')
    await it.until('the broken file read', () => it.stderr().includes('not JSON'))
    await sleep(RETRY)
    file({ [TEAM]: team('all'), [PLAIN]: plain([OWNER, ANNA]) })
    await it.quiet(RETRY)
    expect(it.sent()).toEqual([[OWNER, SOME], [OWNER, SOME], [OWNER, ALL]])
    // Connected by the client, never heard from: it gets its name (groups-seen.ts).
    const added = '-1007778889990'
    file({ [added]: team() })
    await it.until('the added group named', () => it.calls().some(c => c.method === 'getChat' && String(c.chat_id) === added))
  })

  if (!locked) for (const when of ['before the title is asked', 'while the names are asked']) for (const end of ['set back', 'kept and restarted']) {
    each(`config.json names another allowed person ${when} → nobody gets the line; ${end} → one line`, async it => {
      it.list({ [TEAM]: team() })
      await it.start()
      const asked = it.count('getChat')
      const other = () => it.list({ [TEAM]: team([ANNA]) }, OWNER, { config: NEXT_OWNER })
      if (when.startsWith('before')) other()
      else {
        it.api({ nameMs: 1000 })
        it.list({ [TEAM]: team([ANNA]) })
        await it.until('the name asked', () => it.count('getChatMember') > 0)
        other()
      }
      // Counted from here: the groups' names are asked at the start too (groups-seen.ts).
      await it.until('two more tries', () => it.count('getChat') >= asked + 3)
      await it.quiet(1500) // the third try is over
      expect(it.sent()).toEqual([])
      expect(it.state().waiting).toEqual([{ chat: TEAM, people: [ANNA] }])
      const to = end === 'set back' ? OWNER : NEXT_OWNER
      if (to === OWNER) it.list({ [TEAM]: team([ANNA]) })
      else { await it.stop(); await it.start() }
      await it.until('the line', () => it.sent().length > 0)
      await it.quiet(RETRY * 2)
      expect(it.sent()).toEqual([[to, SOME]])
    })
  }

  if (locked) for (const [what, owner, config] of [['ownerChatId changes', NEXT_OWNER, NEXT_OWNER], ['only config.json changes', OWNER, NEXT_OWNER]]) {
    each(`${what} while the names are asked → one line, to the host's owner`, async it => {
      it.api({ nameMs: 1000 })
      it.list({ [TEAM]: team() })
      await it.start()
      it.list({ [TEAM]: team([ANNA]) })
      await it.until('the name asked', () => it.count('getChatMember') > 0)
      it.list({ [TEAM]: team([ANNA]) }, owner, { config })
      await it.until('the line', () => it.sent().length > 0)
      await it.quiet(RETRY * 2)
      expect(it.sent()).toEqual([[owner, SOME]])
    })
  }

  for (const [what, owner, allow] of [['a group', TEAM], ['absent', ''], ...(locked ? [] : [['not in allowFrom', OWNER, [NEXT_OWNER]]])] as [string, string, string[]?][]) {
    each(`the owner id is ${what} → nothing is sent, after a restart too; the owner is back → one line`, async it => {
      it.list({ [TEAM]: team() })
      await it.start()
      // The host's list with such an owner is refused as a whole; on the normal one the line is tried and waits.
      const held = async (tries: number) => {
        if (locked) { await it.until('the list refused', () => it.stderr().includes('ownerChatId missing')); await sleep(RETRY * 2) }
        else { await it.until('tries', () => it.count('getChat') >= tries); await it.quiet(RETRY) }
        expect(it.sent()).toEqual([])
      }
      const asked = it.count('getChat') // the groups' names are asked at the start too (groups-seen.ts)
      it.list({ [TEAM]: team('all') }, owner, { allow })
      await held(asked + 2)
      await it.stop()
      await it.start('polls')
      await held(it.count('getChat') + 2)
      if (!locked) await it.stop()
      it.list({ [TEAM]: team('all') })
      if (!locked) await it.start()
      await it.until('the line', () => it.sent().length > 0)
      await it.quiet(RETRY * 2)
      expect(it.sent()).toEqual([[OWNER, ALL]])
    })
  }

  each('killed after Telegram took the send and before it answered → one attempt', async it => {
    it.list({ [TEAM]: team() })
    await it.start()
    it.api({ sendMs: 20000 })
    it.list({ [TEAM]: team('all') })
    await it.until('the send taken', () => it.sent().length === 1)
    await it.stop('SIGKILL')
    it.api({})
    await it.start()
    await it.quiet(RETRY * 2)
    expect(it.sent().length).toBe(1)
  })

  each('504 on the send → one attempt, after a restart too', async it => {
    it.list({ [TEAM]: team() })
    await it.start()
    it.api({ code: 504 })
    it.list({ [TEAM]: team('all') })
    await it.until('the attempt', () => it.sent().length === 1)
    it.api({})
    await it.quiet(RETRY * 2)
    await it.stop()
    await it.start()
    await it.quiet(RETRY * 2)
    expect(it.sent().length).toBe(1)
  })

  for (const restart of [false, true]) each(`429 on the send → ${restart ? 'the process after a restart delivers it' : 'again after the pause, not before'}, once`, async it => {
    it.list({ [TEAM]: team() })
    await it.start()
    it.api({ code: 429 })
    it.list({ [TEAM]: team('all') })
    await it.until('the refusal', () => it.sent().length === 1)
    await it.until('the line back in the file', () => it.state().waiting.length === 1)
    if (restart) await it.stop()
    it.api({})
    if (restart) await it.start()
    await it.until('the second attempt', () => it.sent().length === 2)
    await it.quiet(RETRY * 2)
    expect(it.sent()).toEqual([[OWNER, ALL], [OWNER, ALL]]) // the first one was refused
    const at = it.calls().filter(c => c.method.startsWith('send')).map(c => c.at)
    if (!restart) expect(at[1] - at[0]).toBeGreaterThanOrEqual(RETRY)
  })

  for (const [what, fault] of [['502', { titleCode: 502 }], ['a broken connection', { titleBreaks: true }]] as [string, Mode][]) {
    each(`no answer about the title (${what}) → the line waits, over a restart too; an answer → one line`, async it => {
      it.list({ [TEAM]: team() })
      await it.start()
      const asked = it.count('getChat') // the groups' names are asked at the start too (groups-seen.ts)
      it.api(fault)
      it.list({ [TEAM]: team('all') })
      await it.until('two tries', () => it.count('getChat') >= asked + 2)
      await it.stop()
      await it.start()
      const before = it.count('getChat')
      await it.until('one more try', () => it.count('getChat') > before)
      await it.quiet(0)
      expect(it.sent()).toEqual([])
      expect(it.state().waiting).toEqual([{ chat: TEAM, people: 'all' }])
      it.api({})
      await it.until('the line', () => it.sent().length > 0)
      await it.quiet(RETRY * 2)
      expect(it.sent()).toEqual([[OWNER, ALL]])
    })
  }

  each('Telegram refuses the title (400) → one line with the number', async it => {
    it.list({ [TEAM]: team() })
    await it.start()
    it.api({ titleCode: 400 })
    it.list({ [TEAM]: team('all') })
    await it.until('the line', () => it.sent().length > 0)
    await it.quiet(RETRY * 2)
    expect(it.sent()).toEqual([[OWNER, ALL.replace('Работа', TEAM)]])
  })

  each('no history file: grants between the start of the process and the first poll are told, an old open group is not', async it => {
    const old = '-1009990001112', opened = '-1009990001113'
    it.api({ meMs: 2500, titles: { [old]: 'Старая', [opened]: 'Открытая' } })
    it.list({ [old]: plain([]), [PLAIN]: plain([OWNER]), [opened]: plain([OWNER]), [TEAM]: team([ANNA]) })
    await it.start('spawned')
    await it.until('getMe', () => it.count('getMe') > 0)
    it.list({ [old]: plain([]), [PLAIN]: plain([OWNER, ANNA]), [opened]: plain([]), [TEAM]: team([ANNA]) })
    expect(it.count('getUpdates')).toBe(0)
    await it.until('three lines', () => it.sent().length >= 3)
    await it.quiet(RETRY)
    expect(it.sent().sort()).toEqual([[OWNER, SOME], [OWNER, SOME], [OWNER, ALL.replace('Работа', 'Открытая')]].sort())
  }, 3000) // the first check on the timer comes later than the grants
})
