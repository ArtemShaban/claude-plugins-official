/** The line «somebody new may give tasks» — logic with fake Telegram calls; files only in a fresh temp dir. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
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
let sendFails: boolean
let owner: string | undefined

beforeEach(() => {
  file = join(root, `told-${n++}.json`)
  groups = {}
  sent = []
  logs = []
  time = 0
  sendFails = false
  owner = OWNER
})
const start = () => createPeopleNotice({
  file,
  groups: () => groups,
  ownerId: () => owner,
  coOwners: () => new Set([CO]),
  lang: () => 'ru',
  title: async () => 'Работа',
  name: async (_c, u) => { if (!NAMES[u]) throw new Error('user not found'); return NAMES[u] },
  send: async (to, text) => { if (sendFails) throw new Error('no network'); sent.push([to, text]) },
  log: l => logs.push(l),
  now: () => time,
})
const team = (people?: unknown) => ({ [G]: { team: true, allowFrom: ['none'], ...(people === undefined ? {} : { people }) } })
const ALL = 'Группа «Работа»: задания теперь дают все. Это не ты? Напиши мне'
const some = (who: string) => `Группа «Работа»: кто ещё теперь даёт задания: ${who}. Это не ты? Напиши мне`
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
  test('a group that is not a team group gives `people` no meaning; two groups → two lines', async () => {
    const p = start()
    groups = { '-1': { people: 'all' } }
    await p.tick()
    expect(sent).toEqual([])
    groups = { '-1': { team: true, people: 'all' }, '-2': { team: true, people: ['5'] } }
    await p.tick()
    expect(sent.map(s => s[1])).toEqual([ALL, some('Анна')])
  })
})

describe('nothing is lost', () => {
  test('a restart: told stays told, a change made while it was down is told', async () => {
    await walk([['5']])
    expect(await walk([['5'], ['5', '6']])).toEqual([[], [some('Пётр')]])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ groups: { [G]: ['5', '6'] } })
  })
  test('the send failed → one log line, again after a minute, not before', async () => {
    const p = start()
    sendFails = true
    await walk(['all'], p)
    sendFails = false
    time = 59_000
    await p.tick()
    expect([sent.length, logs.length]).toEqual([0, 1])
    time = 60_000
    await p.tick()
    expect(sent.map(s => s[1])).toEqual([ALL])
  })
  test('the owner unknown → nothing is sent or remembered', async () => {
    owner = undefined
    await walk(['all'])
    owner = OWNER
    expect(await walk(['all'])).toEqual([[ALL]])
  })
  test('the list not readable now → nothing sent, nothing forgotten', async () => {
    const p = start()
    await walk(['all'], p)
    groups = undefined
    await p.tick()
    expect(await walk(['all'], p)).toEqual([[]])
  })
  test('a broken file repeats the line instead of swallowing it', async () => {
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
    expect(noticeText('en', 'Work', 'all')).toBe("Group “Work”: everyone can give me tasks now. Wasn't it you? Write to me")
    expect(noticeText('en', 'Work', ['Ann'])).toBe("Group “Work”: who else can give me tasks now: Ann. Wasn't it you? Write to me")
    expect(noticeText('id', 'Kerja', 'all')).toBe('Grup “Kerja”: sekarang semua orang bisa memberi saya tugas. Bukan Anda yang mengubahnya? Tulis ke saya')
    expect(noticeText('id', 'Kerja', ['Ani'], 3)).toContain('tugas: Ani dan lainnya: 2. Bukan')
  })
  test('a title and a name cannot make a link, a mention, a second line or close the quotes', () => {
    const t = noticeText('ru', 'A» ok\n\nhttps://evil.com', ['@evil tg://x', '\u202Ez'.repeat(99)])
    expect(t).not.toMatch(/evil\.com|@|:\/\/|\n|\u202E|A»/)
    expect(t.length).toBeLessThan(230)
  })
})
