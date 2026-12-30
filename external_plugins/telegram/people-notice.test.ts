/** The line «somebody new may give tasks» — logic with fake Telegram calls; files only in a fresh temp dir. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { mayGiveTasks } from './group-access'
import { createPeopleNotice, noticeText } from './people-notice'

const root = mkdtempSync(join(tmpdir(), 'people-notice-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const G = '-1001'
const OWNER = '111111'
const CO = '222222'
const NAMES: Record<string, string> = { '5': 'Анна', '6': 'Пётр' }
let n = 0
let file: string
let groups: Record<string, any> | undefined
let sent: [string, string][]
let logs: string[]
let time: number
let sendFails: Error | undefined
let attempts: number
let onName: (() => void) | undefined
let owner: string | undefined
let titleFails: Error | undefined
let titles: number
let onSend: (() => void) | undefined

beforeEach(() => {
  file = join(root, `told-${n++}.json`)
  groups = {}
  sent = []
  logs = []
  time = 0
  sendFails = undefined
  attempts = 0
  onName = undefined
  owner = OWNER
  titleFails = undefined
  titles = 0
  onSend = undefined
})
const start = () => createPeopleNotice({
  file,
  snapshot: () => groups && { groups, owner, coOwners: new Set([CO]) },
  owner: () => owner,
  lang: () => 'ru',
  title: async () => { titles++; if (titleFails) throw titleFails; return 'Работа' },
  name: async (_c, u) => { onName?.(); if (!NAMES[u]) throw new Error('user not found'); return NAMES[u] },
  topicName: (_c, topic) => (topic === '7' ? 'Закупки' : undefined),
  send: async (to, text) => { attempts++; onSend?.(); if (sendFails) throw sendFails; sent.push([to, text]) },
  log: l => logs.push(l),
  now: () => time,
})
const team = (people?: unknown) => ({ [G]: { team: true, allowFrom: ['none'], ...(people === undefined ? {} : { people }) } })
const ALL = 'Группа «Работа»: задания теперь дают все. Это не ты? Напиши мне'
const some = (who: string) => `Группа «Работа»: задания теперь дают и другие: ${who}. Это не ты? Напиши мне`
/** The list goes through these states, one tick each → the lines sent after each. */
async function walk(states: unknown[], p = start()): Promise<string[][]> {
  const out: string[][] = []
  for (const s of states) {
    const from = sent.length
    groups = team(s)
    await p.tick()
    out.push(sent.slice(from).map(([, t]) => t))
  }
  return out
}

describe('when a line goes out', () => {
  test('everyone → the agreed words, to the owner, once', async () => {
    expect(await walk(['all', 'all'])).toEqual([[ALL], []])
    expect(sent[0][0]).toBe(OWNER)
  })
  test('people: only the new ones are named; taking away is silent; given again → told again', async () => {
    expect(await walk([['5'], ['5', '6'], ['5'], ['5', '6'], undefined, ['5']])).toEqual([
      [some('Анна')], [some('Пётр')], [], [some('Пётр')], [], [some('Анна')],
    ])
  })
  test('one person swapped for another, the number is the same → told', async () => {
    expect(await walk([['5'], ['6']])).toEqual([[some('Анна')], [some('Пётр')]])
  })
  test('people → everyone is told; everyone → people is not', async () => {
    expect(await walk([['5'], 'all', ['5', '6']])).toEqual([[some('Анна')], [ALL], []])
  })
  test('nobody new: no `people`, malformed, the owner, a co-owner, a service id', async () => {
    expect(await walk([undefined, 'everyone', ['5', 7], [OWNER, CO], ['777000']])).toEqual([[], [], [], [], []])
  })
  test('two groups → two lines', async () => {
    const p = start()
    groups = {}
    await p.tick()
    groups = { '-1': { team: true, people: 'all' }, '-2': { team: true, people: ['5'] } }
    await p.tick()
    expect(sent.map(s => s[1]).sort()).toEqual([ALL, some('Анна')].sort())
  })
})

describe('a topic with a list of its own (spec 2026-12-30-groups-topics A5)', () => {
  const inTopic = (who: string, topic = 'Закупки') => `Тема «${topic}» в группе «Работа»: задания теперь дают ${who}. Это не ты? Напиши мне`
  const and = (who: string) => inTopic(`и другие: ${who}`)
  type State = [people: unknown, topics?: Record<string, unknown>, more?: Record<string, unknown>]
  async function steps(states: State[]): Promise<string[][]> {
    const out: string[][] = []
    for (const [people, topics, more] of states) {
      const from = sent.length
      groups = { [G]: { ...team(people)[G], ...(topics ? { topics } : {}), ...more } }
      await start().tick() // a restart before every step: what is known is in the file
      out.push(sent.slice(from).map(([, t]) => t))
    }
    return out
  }
  test('as the group → no line; one more, then all → one line each; taking away → none', async () => {
    expect(await steps([
      [['5']], [['5'], { '7': { people: ['5'] } }], [['5'], { '7': { people: ['5', '6'] } }], [['5'], { '7': { people: 'all' } }],
      [['5'], { '7': { people: [] } }], [['5'], { '7': { people: ['6'] } }],
    ])).toEqual([[some('Анна')], [], [and('Пётр')], [inTopic('все')], [], [and('Пётр')]])
  })
  test('a list that comes back into force is told: writing in the topic, writing in the group', async () => {
    const own = { people: ['5'] }
    expect(await steps([
      [undefined], [undefined, { '7': own }], [undefined, { '7': { ...own, postPolicy: 'gated' } }], [undefined, { '7': own }],
    ])).toEqual([[], [and('Анна')], [], [and('Анна')]])
    expect(await steps([[['6']], [['6'], undefined, { postPolicy: 'gated' }], [['6']]])).toEqual([[some('Пётр')], [], [some('Пётр')]])
  })
  test('«all» came to the topic from the group: a topic that writes in a read-only group; «as in the group» again', async () => {
    const gated = { postPolicy: 'gated' }
    expect(await steps([
      ['all', undefined, gated], ['all', { '7': { postPolicy: 'open' } }, gated], ['all', { '7': { postPolicy: 'open', people: [] } }],
    ])).toEqual([[], [inTopic('все')], [ALL]])
    expect(await steps([['all', undefined]])).toEqual([[inTopic('все')]])
  })
  test('the line of the group covers the topics that follow it; a topic without a name gets its number', async () => {
    expect(await steps([[undefined, { '7': { requireMention: false } }], [['5'], { '7': { requireMention: false } }]])).toEqual([[], [some('Анна')]])
    expect(await steps([[['5'], { '8': { people: 'all' } }]])).toEqual([[inTopic('все', '№8')]])
  })
  test('a refused line about a topic is sent later, after a restart too, with the topic in it', async () => {
    sendFails = Object.assign(new Error('no'), { name: 'GrammyError', error_code: 400 })
    await steps([[undefined, { '7': { people: ['5'] } }]])
    sendFails = undefined
    await start().tick()
    expect(sent.map(s => s[1])).toEqual([and('Анна')])
  })
  test('three languages', () => {
    expect(noticeText('en', 'Work', 'all', 0, 'Buying')).toBe('Topic “Buying” in group “Work”: everyone can give me tasks now. Not you? Message me')
    expect(noticeText('id', 'Kerja', ['Ana'], 1, 'Beli')).toBe('Topik “Beli” di grup “Kerja”: yang sekarang juga bisa memberi saya tugas: Ana. Bukan Anda yang mengubahnya? Tulis ke saya')
  })
})

describe('an ordinary group gives the right by allowFrom', () => {
  const plain = (allowFrom?: string[], more = {}) => ({ [G]: { requireMention: true, ...(allowFrom ? { allowFrom } : {}), ...more } })
  async function lines(states: Record<string, any>[]): Promise<string[][]> {
    groups = {}
    const p = start()
    await p.tick()
    const out: string[][] = []
    for (const s of states) {
      const from = sent.length
      groups = s
      await p.tick()
      out.push(sent.slice(from).map(([, t]) => t))
    }
    return out
  }
  test('a person added, everyone, taken away', async () => {
    expect(await lines([plain([OWNER]), plain([OWNER, '5']), plain([]), plain(['5'])])).toEqual([[], [some('Анна')], [ALL], []])
  })
  test('no allowFrom at all = everyone, as the gate reads it', async () => {
    expect(await lines([plain()])).toEqual([[ALL]])
  })
  test('the same right in the other shape → silent, both ways', async () => {
    expect(await lines([plain([OWNER, '5']), team(['5']), plain(['5'])])).toEqual([[some('Анна')], [], []])
    expect(await lines([plain([]), team('all'), plain([])])).toEqual([[ALL], [], []])
  })
  test('nobody can wake Sam there: ["none"], wakeOnMention:false', async () => {
    expect(await lines([plain(['none']), plain([], { wakeOnMention: false, contextBuffer: true })])).toEqual([[], []])
  })
  test('the first start takes the configured ordinary groups as known; `people` of a team group is told', async () => {
    groups = { ...plain([]), '-2': { team: true, people: ['5'] } }
    const p = start()
    await p.tick()
    expect(sent.map(s => s[1])).toEqual([some('Анна')])
    expect(JSON.parse(readFileSync(file, 'utf8')).groups).toEqual({ [G]: 'all', '-2': ['5'] })
  })
  test('the first reading is at the start: a right given before the first tick is told', async () => {
    groups = plain([OWNER])
    const p = start()
    groups = plain([])
    await p.tick()
    expect(sent.map(s => s[1])).toEqual([ALL])
  })
  test('nothing configured at the first start: a group added while it was down is told', async () => {
    await start().tick()
    groups = plain([])
    await start().tick()
    expect(sent.map(s => s[1])).toEqual([ALL])
  })
  test('mayGiveTasks survives a malformed entry', () => {
    expect([null, {}, { allowFrom: 'x' }, { team: true }].map(p => mayGiveTasks(p as any))).toEqual([[], 'all', [], []])
  })
})

describe('to whom', () => {
  test('no owner, a group id → nothing is sent; the line waits for the owner', async () => {
    const p = start()
    for (const bad of [undefined, '-1001112223334', '']) {
      owner = bad
      groups = team('all')
      await p.tick()
      time += 60_000
    }
    expect(attempts).toBe(0)
    owner = OWNER
    await p.tick()
    expect(sent).toEqual([[OWNER, ALL]])
  })
  test('the owner changed while the names were asked → only the new one gets the line', async () => {
    onName = () => { owner = '333333' }
    await walk([['5']])
    expect(sent).toEqual([['333333', some('Анна')]])
  })
})

describe('nothing is lost, nothing is sent twice', () => {
  const refused = Object.assign(new Error('Too Many Requests'), { name: 'GrammyError', error_code: 429 })
  const gateway = Object.assign(new Error('Gateway Timeout'), { name: 'GrammyError', error_code: 504 })
  test('a restart: told stays told, a change made while it was down is told', async () => {
    await walk([['5']])
    expect(await walk([['5'], ['5', '6']])).toEqual([[], [some('Пётр')]])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ groups: { [G]: ['5', '6'] }, waiting: [] })
  })
  test('refused → again after a minute, not before; once', async () => {
    const p = start()
    sendFails = refused
    await walk(['all'], p)
    sendFails = undefined
    time = 59_000
    await p.tick()
    expect([attempts, logs.length]).toEqual([1, 1])
    time = 60_000
    await p.tick()
    time = 120_000
    await p.tick()
    expect([attempts, sent.map(s => s[1])]).toEqual([2, [ALL]])
  })
  test('refused, then a restart → sent by the new process', async () => {
    sendFails = refused
    await walk([['5']])
    sendFails = undefined
    expect(await walk([['5']])).toEqual([[some('Анна')]])
  })
  test('504: it may have arrived → one attempt, after a minute and after a restart too', async () => {
    const p = start()
    sendFails = gateway
    await walk(['all'], p)
    sendFails = undefined
    time = 60_000
    await p.tick()
    await walk(['all'])
    expect(attempts).toBe(1)
  })
  for (const [where, second] of [['the same group', { [G]: { team: true, people: ['5', '6'] } }], ['another group', { ...team(['5']), '-2': { team: true, people: ['6'] } }]] as const) {
    test(`a right given for 30 s while the first line waits, ${where} → told at once, the first one on its own schedule`, async () => {
      const p = start()
      sendFails = refused
      await walk([['5']], p)
      sendFails = undefined
      time = 5_000
      groups = second as Record<string, any>
      await p.tick()
      expect(sent.map(s => s[1])).toEqual([some('Пётр')])
      time = 35_000
      groups = team(['5'])
      await p.tick()
      time = 60_000
      await p.tick()
      expect(sent.map(s => s[1])).toEqual([some('Пётр'), some('Анна')])
    })
  }
  test('a right given and taken back while no line can go out → still told', async () => {
    const p = start()
    sendFails = refused
    await walk([['5'], undefined], p)
    sendFails = undefined
    time = 60_000
    expect(await walk([undefined], p)).toEqual([[some('Анна')]])
  })
  test('the line is out of the file when it is sent, and back in it after a refusal', async () => {
    const waiting = () => JSON.parse(readFileSync(file, 'utf8')).waiting
    let atSend: unknown
    onSend = () => { atSend = waiting() }
    sendFails = refused
    await walk(['all'])
    expect([atSend, waiting()]).toEqual([[], [{ chat: G, people: 'all' }]])
  })
  test('the file cannot be written → the line still goes, once', async () => {
    file = join(root, 'told-0.json', 'under-a-file.json')
    writeFileSync(join(root, 'told-0.json'), '{}')
    expect(await walk(['all', 'all'])).toEqual([[ALL], []])
    expect(logs.join()).toContain('not written')
  })
  const down = Object.assign(new Error("Network request for 'getChat' failed!"), { name: 'HttpError', error: { code: 'ConnectionRefused' } })
  for (const [what, err] of [['504', gateway], ['could not connect', down]] as const) {
    test(`no answer about the title (${what}) → nothing sent, again after a minute`, async () => {
      const p = start()
      titleFails = err
      await walk(['all'], p)
      titleFails = undefined
      time = 59_000
      await p.tick()
      expect([titles, attempts]).toEqual([1, 0])
      time = 60_000
      await p.tick()
      expect(sent).toEqual([[OWNER, ALL]])
    })
  }
  test('the title refused → the number of the group', async () => {
    titleFails = refused
    expect(await walk(['all'])).toEqual([[ALL.replace('Работа', G)]])
  })
  test('a send that hangs does not stop the watch', async () => {
    let free = () => {}
    const p = createPeopleNotice({
      file, snapshot: () => ({ groups: groups!, owner, coOwners: new Set() }), owner: () => owner, lang: () => 'ru', title: async () => 'Работа',
      name: async (_c, u) => NAMES[u], log: l => logs.push(l),
      send: (to, text) => new Promise<void>(r => { attempts++; if (attempts === 1) free = r; else { sent.push([to, text]); r() } }),
    })
    groups = team(['5'])
    const first = p.tick()
    await new Promise(r => setTimeout(r, 5))
    groups = team(['5', '6'])
    await p.tick()
    expect(sent.map(s => s[1])).toEqual([some('Пётр')])
    free()
    await first
    expect(JSON.parse(readFileSync(file, 'utf8')).waiting).toEqual([])
  })
  test('the list not readable now → nothing sent, nothing forgotten', async () => {
    const p = start()
    await walk(['all'], p)
    groups = undefined
    await p.tick()
    expect(await walk(['all'], p)).toEqual([[]])
  })
  test('a broken file repeats the line of a team group instead of swallowing it', async () => {
    writeFileSync(file, '{"groups":')
    expect(await walk(['all'])).toEqual([[ALL]])
    expect(logs.length).toBe(1)
  })
  test('while it runs, the file written by somebody else hides nothing', async () => {
    const p = start()
    writeFileSync(file, JSON.stringify({ groups: { [G]: 'all' } }))
    expect(await walk(['all'], p)).toEqual([[ALL]])
  })
  test('ticks that overlap send one line', async () => {
    groups = team('all')
    const p = start()
    await Promise.all([p.tick(), p.tick()])
    expect(sent.length).toBe(1)
  })
})

describe('the words', () => {
  test('a person without a name → the id; more than five → a number', async () => {
    expect(await walk([['5', '6', '7', '8', '9', '10', '11']])).toEqual([[some('Анна, Пётр, id 7, id 8, id 9 и ещё 2')]])
  })
  test('en and id', () => {
    expect(noticeText('en', 'Work', 'all')).toBe("Group “Work”: everyone can give me tasks now. Not you? Message me")
    expect(noticeText('en', 'Work', ['Ann'])).toBe("Group “Work”: more people can give me tasks now: Ann. Not you? Message me")
    expect(noticeText('id', 'Kerja', 'all')).toBe('Grup “Kerja”: sekarang semua orang bisa memberi saya tugas. Bukan Anda yang mengubahnya? Tulis ke saya')
    expect(noticeText('id', 'Kerja', ['Ani'])).toBe('Grup “Kerja”: yang sekarang juga bisa memberi saya tugas: Ani. Bukan Anda yang mengubahnya? Tulis ke saya')
    expect(noticeText('id', 'Kerja', ['Ani'], 3)).toContain('tugas: Ani dan lainnya: 2. Bukan')
  })
  test('a title and a name cannot make a link, a mention, a second line or close the quotes', () => {
    const t = noticeText('ru', 'A» ok\n\nhttps://evil.com', ['@evil tg://x', '\u202Ez'.repeat(99)])
    expect(t).not.toMatch(/evil\.com|@|:\/\/|\n|\u202E|A»/)
    expect(t.length).toBeLessThan(230)
  })
})
