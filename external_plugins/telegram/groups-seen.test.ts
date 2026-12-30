import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createGroupsSeen, NAME_RETRY_MS, noteSeen, type BotRights, type SeenChats, type SeenUpdate } from './groups-seen'

const T0 = new Date('2026-12-25T09:00:00.000Z')
const later = (min: number) => new Date(T0.getTime() + min * 60_000)
const chat = (id: number, over = {}) => ({ id, type: 'supergroup', title: 'Работа', ...over })
const member = (id: number, from: number, was: string, is: string, over = {}): SeenUpdate => ({
  my_chat_member: { chat: chat(id, over), from: { id: from }, date: T0.getTime() / 1000, old_chat_member: { status: was }, new_chat_member: { status: is } },
})
const msg = (id: number, over = {}, extra = {}): SeenUpdate => ({ message: { chat: chat(id, over), ...extra } })

describe('groups-seen', () => {
  test('the bot is added: title, topics, who and when, admin or not', () => {
    expect(noteSeen({}, member(-1, 5, 'left', 'administrator', { is_forum: true }), T0)).toEqual({
      '-1': { title: 'Работа', forum: true, admin: true, sees_all: true, sees_all_since: T0.toISOString(), added_by: '5', added_at: T0.toISOString(), seen_at: T0.toISOString() },
    })
  })
  test('someone else makes it admin later: the adder stays', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'member'), T0)
    expect(noteSeen(a, member(-1, 6, 'member', 'administrator'), T0)['-1']).toMatchObject({ added_by: '5', admin: true })
  })
  test('first seen by a message: who added and admin are absent, not guessed', () => {
    expect(noteSeen({}, msg(-1), T0)['-1']).toEqual({ title: 'Работа', forum: false, seen_at: T0.toISOString() })
  })
  test('the bot left or was removed → the entry goes; restricted but inside stays', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'member'), T0)
    expect(noteSeen(a, member(-1, 5, 'member', 'left'), T0)).toEqual({})
    expect(noteSeen(a, member(-1, 5, 'member', 'kicked'), T0)).toEqual({})
    const u = member(-1, 5, 'member', 'restricted')
    u.my_chat_member!.new_chat_member.is_member = true
    expect(Object.keys(noteSeen(a, u, T0))).toEqual(['-1'])
  })
  test('a change of number, both service messages in either order → only the new one, with the old adder', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'administrator', { type: 'group' }), T0)
    const to = msg(-1, { type: 'group' }, { migrate_to_chat_id: -100 })
    const from = msg(-100, {}, { migrate_from_chat_id: -1 })
    for (const order of [[to, from], [from, to], [msg(-100), from, to], [msg(-100), to, from]]) {
      const r = order.reduce<SeenChats>((m, u) => noteSeen(m, u, T0), a)
      expect(Object.keys(r)).toEqual(['-100'])
      expect(r['-100']).toMatchObject({ added_by: '5', added_at: T0.toISOString(), admin: true, title: 'Работа' })
    }
  })
  test('private chats, channels and other updates change nothing', () => {
    const m: SeenChats = {}
    for (const u of [msg(5, { type: 'private' }), msg(-9, { type: 'channel' }), {}]) expect(noteSeen(m, u, T0)).toBe(m)
  })
  test('the same again → no write (same object) for an hour; a new title or topics → a write', () => {
    const a = noteSeen({}, msg(-1), T0)
    expect(noteSeen(a, msg(-1), later(59))).toBe(a)
    expect(noteSeen(a, msg(-1), later(60))).not.toBe(a)
    expect(noteSeen(a, msg(-1, { title: 'Новое' }), later(1))['-1'].title).toBe('Новое')
    expect(noteSeen(a, msg(-1, { is_forum: true }), later(1))['-1'].forum).toBe(true)
  })
  test('50 at most: the longest unseen goes, never the current one', () => {
    let m: SeenChats = {}
    for (let i = 1; i <= 51; i++) m = noteSeen(m, msg(-i), later(i))
    expect(Object.keys(m).length).toBe(50)
    expect(m['-1']).toBeUndefined()
    expect(m['-51']).toBeDefined()
  })
  test('the file: survives a restart; a broken one → one log line and a new start, no title in the log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-seen-'))
    try {
      const file = join(dir, 'groups-seen.json')
      const logs: string[] = []
      const log = (l: string) => { logs.push(l) }
      createGroupsSeen(file, log)(member(-1, 5, 'left', 'member'))
      createGroupsSeen(file, log)(msg(-2))
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).groups).sort()).toEqual(['-1', '-2'])
      expect(logs).toEqual([])
      writeFileSync(file, '{broken')
      createGroupsSeen(file, log)(msg(-3))
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).groups)).toEqual(['-3'])
      expect(logs.length).toBe(1)
      expect(logs[0]).not.toContain('Работа')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('groups-seen sees_all (spec 2026-12-28 P1)', () => {
  const allAfter = (u: SeenUpdate, privacyOff?: boolean) => noteSeen({}, u, T0, privacyOff)['-1']?.sees_all

  test('administrator with privacy on → true; member with privacy off → true; member with privacy on → false', () => {
    expect(allAfter(member(-1, 5, 'left', 'administrator'), false)).toBe(true)
    expect(allAfter(member(-1, 5, 'left', 'member'), true)).toBe(true)
    expect(allAfter(member(-1, 5, 'left', 'member'), false)).toBe(false)
    expect(allAfter(member(-1, 5, 'left', 'member'), undefined)).toBeUndefined()
  })

  test('administrator removed by my_chat_member → false', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'administrator'), T0, false)
    expect(noteSeen(a, member(-1, 5, 'administrator', 'member'), T0, false)['-1'].sees_all).toBe(false)
  })

  const run = async (status: () => Promise<unknown>, updates: SeenUpdate[], privacyOff = false) => {
    const dir = mkdtempSync(join(tmpdir(), 'groups-seen-rights-'))
    const file = join(dir, 'groups-seen.json')
    const asked: string[] = []
    const logs: string[] = []
    const note = createGroupsSeen(file, l => logs.push(l), { privacyOff: () => privacyOff, status: c => { asked.push(c); return status() } })
    for (const u of updates) note(u)
    await new Promise(r => setTimeout(r, 20))
    for (const u of updates) note(u)
    await new Promise(r => setTimeout(r, 20))
    const entry = JSON.parse(readFileSync(file, 'utf8')).groups['-1']
    rmSync(dir, { recursive: true, force: true })
    return { entry, asked, logs }
  }

  test('a group first seen by a message is asked about once; the answer is stored', async () => {
    const r = await run(async () => 'administrator', [msg(-1), msg(-1)])
    expect(r.asked).toEqual(['-1'])
    expect(r.entry.sees_all).toBe(true)
  })

  test('a failed or unreadable answer leaves the value absent and is not asked again in this process', async () => {
    for (const status of [async () => { throw new Error('400: chat not found') }, async () => true]) {
      const r = await run(status, [msg(-1)])
      expect(r.asked).toEqual(['-1'])
      expect('sees_all' in r.entry).toBe(false)
      expect(r.logs.join()).not.toContain('Работа')
    }
  })
})

describe('groups-seen sees_all (spec 2026-12-28 P1)', () => {
  const allAfter = (u: SeenUpdate, privacyOff?: boolean) => noteSeen({}, u, T0, privacyOff)['-1']?.sees_all

  test('administrator with privacy on → true; member with privacy off → true; member with privacy on → false', () => {
    expect(allAfter(member(-1, 5, 'left', 'administrator'), false)).toBe(true)
    expect(allAfter(member(-1, 5, 'left', 'member'), true)).toBe(true)
    expect(allAfter(member(-1, 5, 'left', 'member'), false)).toBe(false)
    expect(allAfter(member(-1, 5, 'left', 'member'), undefined)).toBeUndefined()
  })

  test('administrator removed by my_chat_member → false', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'administrator'), T0, false)
    expect(noteSeen(a, member(-1, 5, 'administrator', 'member'), T0, false)['-1'].sees_all).toBe(false)
  })

  test('sees_all_since: the moment the bot began to see everything; kept while it does, gone when it does not', () => {
    const before = noteSeen({}, member(-1, 5, 'left', 'member'), T0, false)
    expect(before['-1'].sees_all_since).toBeUndefined()
    const promoted = member(-1, 5, 'member', 'administrator')
    promoted.my_chat_member!.date += 3600
    const a = noteSeen(before, promoted, later(60), false)
    expect(a['-1'].sees_all_since).toBe(later(60).toISOString())
    const rights = member(-1, 5, 'administrator', 'administrator') // other rights changed
    rights.my_chat_member!.date += 7200
    expect(noteSeen(a, rights, later(120), false)['-1'].sees_all_since).toBe(later(60).toISOString())
    expect(noteSeen(a, msg(-1), later(120), false)['-1'].sees_all_since).toBe(later(60).toISOString())
    const demoted = noteSeen(a, member(-1, 5, 'administrator', 'member'), later(180), false)['-1']
    expect('sees_all_since' in demoted).toBe(false)
  })

  const run = async (status: () => Promise<unknown>, updates: SeenUpdate[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'groups-seen-rights-'))
    const file = join(dir, 'groups-seen.json')
    const asked: string[] = []
    const logs: string[] = []
    const note = createGroupsSeen(file, l => logs.push(l), { privacyOff: () => false, status: c => { asked.push(c); return status() } })
    for (const u of updates) note(u)
    await new Promise(r => setTimeout(r, 20))
    for (const u of updates) note(u)
    await new Promise(r => setTimeout(r, 20))
    const entry = JSON.parse(readFileSync(file, 'utf8')).groups['-1']
    rmSync(dir, { recursive: true, force: true })
    return { entry, asked, logs }
  }

  test('a group first seen by a message is asked about once; the answer is stored', async () => {
    const r = await run(async () => 'administrator', [msg(-1), msg(-1)])
    expect(r.asked).toEqual(['-1'])
    expect(r.entry.sees_all).toBe(true)
  })

  test('a failed or unreadable answer leaves the value absent and is not asked again in this process', async () => {
    for (const status of [async () => { throw new Error('400: chat not found') }, async () => true]) {
      const r = await run(status, [msg(-1)])
      expect(r.asked).toEqual(['-1'])
      expect('sees_all' in r.entry).toBe(false)
      expect(r.logs.join()).not.toContain('Работа')
    }
  })
})

describe('groups-seen names (D-1565)', () => {
  const refusal = (code: number) => Object.assign(new Error('chat not found'), { name: 'GrammyError', error_code: code })
  const tick = () => new Promise(r => setTimeout(r, 10))
  function install(answer: (id: string) => Promise<unknown>, listed: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'groups-seen-names-'))
    const file = join(dir, 'groups-seen.json')
    const asked: string[] = []
    const logs: string[] = []
    let at = T0.getTime()
    const bot: BotRights = {
      privacyOff: () => false,
      status: async () => 'member',
      chat: id => { asked.push(id); return answer(id) },
      listed: id => listed.includes(id),
    }
    const seen = createGroupsSeen(file, l => logs.push(l), bot, () => at)
    const groups = (): SeenChats => { try { return JSON.parse(readFileSync(file, 'utf8')).groups } catch { return {} } }
    return { seen, asked, logs, groups, wait: (ms: number) => { at += ms }, clean: () => rmSync(dir, { recursive: true, force: true }) }
  }

  test('a listed group nobody writes in is named by one getChat: name and topics, nothing else', async () => {
    const it = install(async () => ({ title: 'Работа', is_forum: true }))
    for (let i = 0; i < 3; i++) { it.seen.nameGroups(['-1']); await tick() }
    expect(it.asked).toEqual(['-1'])
    expect(it.groups()).toEqual({ '-1': { title: 'Работа', forum: true, seen_at: T0.toISOString() } })
    it.clean()
  })

  test('a group with a name is never asked; one that joins the list later is', async () => {
    const it = install(async () => ({ title: 'Дом' }))
    it.seen(msg(-1))
    it.seen.nameGroups(['-1'])
    await tick()
    expect(it.asked).toEqual([])
    it.seen.nameGroups(['-1', '-2'])
    await tick()
    expect(it.asked).toEqual(['-2'])
    expect(it.groups()['-2']).toMatchObject({ title: 'Дом', forum: false })
    it.clean()
  })

  test('an answer that names no chat changes nothing and logs nothing', async () => {
    for (const answer of [true, null, {}, { title: '' }, { title: 5 }]) {
      const it = install(async () => answer)
      it.seen.nameGroups(['-1'])
      await tick()
      expect([it.asked.length, it.groups(), it.logs]).toEqual([1, {}, []])
      it.clean()
    }
  })

  test('refused (400, 403) → one try, no entry, one line without a throw', async () => {
    for (const code of [400, 403]) {
      const it = install(async () => { throw refusal(code) })
      it.seen.nameGroups(['-1'])
      await tick()
      it.wait(NAME_RETRY_MS * 5)
      it.seen.nameGroups(['-1'])
      await tick()
      expect(it.asked).toEqual(['-1'])
      expect(it.groups()).toEqual({})
      expect(it.logs.length).toBe(1)
      it.clean()
    }
  })

  test('no answer (network, 429, 502) → asked again after a minute, not sooner; one line in all', async () => {
    for (const err of [Object.assign(new Error('reset'), { name: 'HttpError' }), refusal(429), refusal(502)]) {
      let fail = true
      const it = install(async () => { if (fail) throw err; return { title: 'Работа' } })
      it.seen.nameGroups(['-1'])
      await tick()
      it.wait(NAME_RETRY_MS - 1)
      it.seen.nameGroups(['-1'])
      expect(it.asked.length).toBe(1)
      it.wait(1)
      it.seen.nameGroups(['-1'])
      await tick()
      it.wait(NAME_RETRY_MS)
      fail = false
      it.seen.nameGroups(['-1'])
      await tick()
      expect(it.asked.length).toBe(3)
      expect(it.groups()['-1'].title).toBe('Работа')
      expect(it.logs.length).toBe(1)
      it.clean()
    }
  })

  test('a name that came with a message during the question wins', async () => {
    let answer!: (v: { title: string }) => void
    const it = install(() => new Promise(r => { answer = r }))
    it.seen.nameGroups(['-1'])
    it.seen(msg(-1, { title: 'Новое' }))
    answer({ title: 'Старое' })
    await tick()
    expect(it.groups()['-1'].title).toBe('Новое')
    it.clean()
  })

  test('taken out of a listed group → name and topics stay, the other facts go; of an unlisted one → the entry goes', () => {
    const it = install(async () => ({}), ['-1'])
    for (const id of [-1, -2]) {
      it.seen(member(id, 5, 'left', 'administrator', { is_forum: true }))
      it.seen(member(id, 5, 'administrator', 'kicked', { is_forum: true }))
    }
    expect(Object.keys(it.groups())).toEqual(['-1'])
    expect(it.groups()['-1']).toEqual({ title: 'Работа', forum: true, seen_at: expect.any(String) })
    expect(it.logs.join()).not.toContain('Работа')
    it.clean()
  })

  test('no name in any log line', async () => {
    const it = install(async () => { throw refusal(403) })
    it.seen(msg(-1))
    it.seen.nameGroups(['-2'])
    await tick()
    expect(it.logs.join()).not.toContain('Работа')
    it.clean()
  })
})

describe('the mark «topics are obeyed» (spec 2026-12-30-groups-topics P8)', () => {
  const withFile = (run: (file: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-seen-mark-'))
    try { run(join(dir, 'groups-seen.json')) } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
  test('mark() writes it at once: no file, a file of an older plugin (its groups stay), a broken file', () => {
    const groups = { '-1': { title: 'Работа', forum: true, seen_at: '2026-12-30T00:00:00.000Z' } }
    for (const [before, after] of [[undefined, {}], [JSON.stringify({ groups }), groups], ['{broken', {}]] as const) {
      withFile(file => {
        if (before !== undefined) writeFileSync(file, before)
        createGroupsSeen(file, () => {}).mark()
        expect(read(file)).toEqual({ topics_obeyed: true, groups: after })
      })
    }
  })
  test('every later write carries it', () => withFile(file => {
    createGroupsSeen(file, () => {})({ message: { chat: { id: -2, type: 'supergroup', title: 'Чат' } } })
    expect(read(file).topics_obeyed).toBe(true)
    expect(Object.keys(read(file).groups)).toEqual(['-2'])
  }))
  test('a file that cannot be written → one log line, no throw', () => {
    const logs: string[] = []
    createGroupsSeen('/dev/null/x/groups-seen.json', l => logs.push(l)).mark()
    expect(logs.length).toBeGreaterThan(0)
  })
})
