/**
 * The second script, first-talk-v6.json (spec sam-data dev/analysis/2026-12-27-onboarding-v6-spec.md §2 A, §5; A1–A3).
 * Every test runs on the stand-in below; with FIRST_TALK_SKILL=<core>/.claude/skills/user-onboarding the same tests run on
 * core's real file too, texts, rows and word lists included.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { env } from 'process'
import { DATA_NAME, DATA_NAME_V6, logPathOf, statePathOf, type TalkButton, type TalkData } from './first-talk'
import { OWNER, answerUntil, fakeInstall, fakeTelegram, refusal, runTalk, until, type Seen } from './first-talk.fake'

type Lang = 'en' | 'ru' | 'id'
const t = (s: string) => ({ en: s, ru: `ру ${s}`, id: `id ${s}` })
const l = (en: string, ru: string, id: string) => ({ en, ru, id })
const SKIP: TalkButton = { label: l('Skip', 'Пропустить', 'Lewati'), ack: t('Skipped.') }
const NEXT = l('Next →', 'Дальше →', 'Lanjut →')
const yesNo = (yes?: string): Record<string, TalkButton> => ({
  yes: { label: l('Yes', 'Да', 'Ya'), ...(yes ? { ack: t(yes) } : {}) },
  no: { label: l('No', 'Нет', 'Tidak'), ...(yes ? { ack: t('Okay.') } : {}) },
  sometimes: { label: l('Sometimes', 'Бывает', 'Kadang'), ...(yes ? { ack: t('Noted.') } : {}) },
  skip: SKIP,
})
const OTHER: TalkButton = { label: l('Something else', 'Другое, расскажу', 'Hal lain'), type: t('Listening.') }
const LATE = t('Noted. Then I start.')
const P = l('assets/p.jpg', 'assets/p.jpg', 'assets/p.jpg')
const ASKS = [1, 2, 3, 4, 5, 6].map(n => `ask${n}`)
const CARDS = ['contractors', 'cleaning', 'reports', 'paperwork', 'social', 'chores']
const YES = ['yes', 'sometimes']
const SECOND = ['surf', 'sport', 'travel', 'cook']
const ABOUT = ['S5', 'work', 'eat', 'listen', ...ASKS, 'most', 'none', 'home', 'fun', ...SECOND]
const second = (id: string) => ({
  when: { screen: 'fun', is: id }, progress: 3, picture: P, messages: [t(`**${id}?**`)], typed: 'words' as const, ack: t('Noted.'),
  rows: [['yes', 'no', 'sometimes'], ['other', 'skip']], buttons: { ...yesNo(`${id} is on me.`), other: OTHER },
})
const STAND_IN: TalkData = {
  version: 2,
  only_for: ['999'],
  order: ['S1', 'S1b', 'S2-data', ...ABOUT, 'S4', 'S4b', 'S6t', 'S6', 'end'],
  progress: { filled: '#', empty: '-', of: 4, label: t('About') },
  screens: {
    S1: { picture: P, messages: [t('Hi. Name?')], typed: 'name', rows: [['tg', 'skip']], buttons: { tg: { label: 'telegram-name' }, skip: { label: SKIP.label } } },
    S1b: { picture: P, messages: [t('Nice, [name]! I can.')], rows: [['next']], buttons: { next: { label: NEXT } } },
    'S2-data': { picture: P, messages: [t('Safe.')], rows: [['next']], buttons: { next: { label: NEXT } } },
    S5: {
      progress: 1, picture: P, messages: [t('Areas?')], typed: 'story', late: LATE, tick: { all: 'all', next: 'next' }, rows: [['work', 'projects'], ['home', 'all'], ['next']],
      buttons: { work: { icon: '💼', label: t('Work') }, projects: { label: t('Projects') }, home: { label: t('Home') }, all: { label: t('All') }, next: { label: NEXT, ack: t('Got it.') } },
    },
    work: { when: { screen: 'S5', has: ['work', 'projects'], untold: true }, progress: 1, picture: P, messages: [t('**Your work?** Two words.')], typed: 'any', ack: t('Noted.'), rows: [['skip']], buttons: { skip: SKIP } },
    eat: {
      when: { untold: true }, progress: 1, picture: P, messages: [t('**What ate your time?**\nTell me.')], typed: 'story', late: LATE, rows: [['tell', 'dunno'], ['skip']],
      buttons: { tell: { icon: '🎤', label: t('Tell') }, dunno: { label: t('No idea') }, skip: SKIP },
    },
    listen: { when: { screen: 'eat', is: 'tell' }, progress: 1, picture: P, messages: [t('Listening.')], typed: 'story', late: LATE, rows: [['skip']], buttons: { skip: SKIP } },
    ...Object.fromEntries(ASKS.map((id, i) => [id, { when: { screen: 'eat', is: 'dunno' }, messages: [t(`${i + 1} of 6\n**${id}?**`)], typed: 'words' as const, rows: [['yes', 'no', 'sometimes'], ['skip']], buttons: yesNo() }])),
    most: {
      when: { screen: ASKS, is: YES }, picture: P, messages: [t('**Which most?**')], typed: 'story', late: LATE, rows: [CARDS.slice(0, 2), CARDS.slice(2, 4), CARDS.slice(4), ['skip']],
      buttons: { ...Object.fromEntries(CARDS.map((c, i) => [c, { when: { screen: ASKS[i], is: YES }, label: t(c), ack: LATE }])), skip: SKIP },
    },
    none: { when: { screen: ASKS, none: YES }, messages: [t('Fine. **What annoys you?**')], typed: 'story', late: LATE, rows: [['skip']], buttons: { skip: SKIP } },
    home: { progress: 2, picture: P, messages: [t('Now home. **What to cook?**')], typed: 'words', ack: t('Noted.'), rows: [['yes', 'no', 'sometimes'], ['other', 'skip']], buttons: { ...yesNo('Dinners noted.'), other: OTHER } },
    fun: {
      progress: 3, picture: P, messages: [t('**For fun?** Tell.')], typed: 'any', ack: t('Noted.'), rows: [['surf', 'sport'], ['travel', 'cook'], ['other', 'skip']],
      buttons: { ...Object.fromEntries(SECOND.map(id => [id, { label: t(`f-${id}`), ack: t(`${id}, great.`) }])), other: OTHER, skip: SKIP },
    },
    ...Object.fromEntries(SECOND.map(id => [id, second(id)])),
    S4: {
      progress: 4, messages: [t('**Where?** Near you.')], typed: 'place', ack: t('Place noted.'), keyboard: 'under-the-field', rows: [['location', 'skip']],
      buttons: { location: { icon: '📍', label: t('Send'), location: true }, skip: SKIP },
    },
    S4b: {
      when: { screen: 'S4', not: 'skip' }, progress: 4, messages: [t('**How long?**')], typed: 'words', rows: [['live'], ['week', 'skip']],
      buttons: { live: { label: t('Live here') }, week: { label: t('A week') }, skip: SKIP },
    },
    S6t: {
      when: { nothing: ABOUT, screen: 'S4b', not: ['live', 'skip'] }, messages: [t('[Name], on a trip.')], typed: 'task', rows: [['ticket'], ['own', 'skip']],
      buttons: { ticket: { label: t('Find a ticket home, a label far longer than the 32 of reply'), closing: t('Mine. **Have it?**') }, own: { label: t('Own'), type: t('Say it') }, skip: { label: SKIP.label, closing: t('Any time.') } },
    },
    S6: { when: { nothing: ABOUT }, messages: [t('[Name], pick.')], typed: 'task', rows: [['rent'], ['skip']], buttons: { rent: { label: t('Rent') }, skip: { label: SKIP.label, closing: t('Any time.') } } },
    end: { when: { told: ABOUT }, messages: [t('All noted.')] },
  },
  words: {
    not_an_answer: ['привет', 'ок', 'да', 'нет', 'спасибо', 'продолжим', 'hi', 'ok', 'yes', 'thanks', 'halo', 'oke'], bot_name: ['sam'], no_name: ['не хочу'], pause: ['пауза', 'pause', 'jeda'], lead_in: ['я'],
    task_starts: ['надо', 'мне', 'хочу', 'найди', 'make', 'write', 'buy', 'buat', 'beli'],
  },
}
const LIVE = {
  version: 1, order: ['S1', 'S4a'], progress: { filled: '#', empty: '-', of: 3, label: t('About') }, words: STAND_IN.words,
  screens: {
    S1: { messages: [t('old **name**?')], typed: 'name', rows: [['tg']], buttons: { tg: { label: 'telegram-name' } } },
    S4a: { messages: [t('Old: live here?')], typed: 'words', rows: [['live']], buttons: { live: { label: t('Live') } } },
  },
}

const homes: string[] = []
const running: { end(): void }[] = []
afterEach(() => {
  for (const r of running.splice(0)) r.end()
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
/** The state file, written from outside, as the session does. */
function writeState(home: string, s: unknown): void {
  mkdirSync(dirname(statePathOf(home)), { recursive: true })
  writeFileSync(statePathOf(home), JSON.stringify(s))
}

type Opt = { lang?: Lang; v6?: unknown; live?: unknown; state?: unknown; over?: Record<string, unknown>; mine?: boolean }
function setup(data: TalkData, o: Opt = {}) {
  const v6 = o.v6 === undefined ? { ...data, only_for: o.mine === false ? ['999'] : [OWNER] } : o.v6
  const files: Record<string, string> = { [DATA_NAME]: JSON.stringify(o.live ?? LIVE), 'assets/p.jpg': 'jpg' }
  if (v6 !== null) files[DATA_NAME_V6] = typeof v6 === 'string' ? v6 : JSON.stringify(v6)
  for (const p of data.order.flatMap(id => Object.values(data.screens[id].picture ?? {}))) files[p] = 'jpg'
  const at = fakeInstall(files, o.lang ?? 'en')
  homes.push(at.home)
  if (o.state) writeState(at.home, o.state)
  const tg = fakeTelegram('Maya')
  const w = { at, tg, ...runTalk(at, tg, { storyWaitMs: 60_000, ...o.over }) }
  running.push({ end: () => { if (w.talk.active()) { writeState(at.home, { ...w.state(), step: 'done' }); void w.say('x') } } })
  return w
}
type W = ReturnType<typeof setup>
async function greeted(data: TalkData, o: Opt = {}) {
  const w = setup(data, o)
  w.talk.begin()
  await until(() => w.tg.seen.some(m => m.rows != null))
  return w
}
const START = { S1: ['tg'], S1b: ['next'], 'S2-data': ['next'] }
const PLACE = { S4: ['location'], S4b: ['live'] }
const NOTHING = { ...START, S5: ['work', 'next'], work: ['skip'], eat: ['skip'], home: ['skip'], fun: ['skip'] }
const cards = (yes: number[], as = 'yes') => Object.fromEntries(ASKS.map((id, i) => [id, [yes.includes(i + 1) ? as : 'no']]))
/** At the open question of `step`. */
async function at(data: TalkData, step: string, o: Opt = {}, answers: Record<string, string[]> = {}) {
  const w = await greeted(data, o)
  await answerUntil(w, { ...NOTHING, ...PLACE, ...(SECOND.includes(step) ? { fun: [step] } : {}), ...(step === 'listen' ? { eat: ['tell'] } : {}), ...answers }, step)
  expect(w.state()).toMatchObject({ step, open: true })
  return w
}
const shown = (w: { tg: W['tg'] }): Seen[] => w.tg.seen.filter(m => !m.removesField)
const events = (w: { at: { home: string } }) => readFileSync(logPathOf(w.at.home), 'utf8').trim().split('\n').map(x => x.match(/step=(\S+) event=(\S+)/)!.slice(1).join(' '))
const wait = (ms = 80) => new Promise(r => setTimeout(r, ms))
const plain = (s: string) => s.replaceAll('**', '').replace(/\[name\]/i, 'Maya')

/** The text of a question as the file says it: the bar, the line about the last answer, the question. */
function want(data: TalkData, id: string, lang: Lang, first?: string): string {
  const s = data.screens[id]
  const p = data.progress
  return (s.progress ? `${p.filled.repeat(s.progress)}${p.empty.repeat(p.of - s.progress)} ${p.label[lang]}\n` : '') + (first ? `${first}\n` : '') + plain(s.messages[0][lang])
}
const ackOf = (data: TalkData, id: string, key: string, lang: Lang) => data.screens[id].buttons![key].ack?.[lang]

const real = env.FIRST_TALK_SKILL ? join(env.FIRST_TALK_SKILL, DATA_NAME_V6) : ''
const FILES: [string, TalkData][] = [['stand-in', STAND_IN]]
if (real && existsSync(real)) FILES.push(['core file', JSON.parse(readFileSync(real, 'utf8'))])

describe('which script (A2)', () => {
  const first = async (o: Opt) => { const w = await greeted(STAND_IN, o); return [w.tg.seen[0].text, w.state().script] }
  const OLD = ['old name?', DATA_NAME]
  const NEW = ['Hi. Name?', DATA_NAME_V6]
  test('a new talk: the owner is named in only_for, as text or number, or there is no such line → the second script', async () => {
    expect(await first({})).toEqual(NEW)
    expect(await first({ v6: { ...STAND_IN, only_for: [Number(OWNER)] } })).toEqual(NEW)
    expect(await first({ v6: { ...STAND_IN, only_for: undefined } })).toEqual(NEW)
  })
  test('named are others or nobody, the file is missing, broken or misspelt → the live one, one line only when broken', async () => {
    expect(await first({ mine: false })).toEqual(OLD)
    expect(await first({ v6: { ...STAND_IN, only_for: [] } })).toEqual(OLD)
    expect(await first({ v6: null })).toEqual(OLD)
    const misspelt = { ...STAND_IN, only_for: ['999'], screens: { ...STAND_IN.screens, eat: { ...STAND_IN.screens.eat, when: { untolld: true } } } }
    const nowhere = { ...STAND_IN, screens: { ...STAND_IN.screens, eat: { ...STAND_IN.screens.eat, when: { screen: 'S55', is: 'x' } } } }
    for (const v6 of ['{', misspelt, nowhere, { ...STAND_IN, version: 1 }, { ...STAND_IN, only_for: OWNER }]) {
      const w = await greeted(STAND_IN, { v6 })
      expect([w.tg.seen[0].text, w.errors.length]).toEqual(['old name?', 1])
    }
  })
  test('an unfinished talk goes on with its own file, whatever only_for says now', async () => {
    const go = async (state: Record<string, unknown>, o: Opt = {}) => {
      const w = setup(STAND_IN, { ...o, state: { version: 1, answers: {}, ...state } })
      expect(w.errors).toEqual([])
      w.talk.begin()
      await until(() => w.tg.seen.length > 0)
      return w.tg.seen[0].text
    }
    expect(await go({ step: 'S4a', messages: { S1: [5] } })).toBe('Old: live here?') // begun before there were two
    expect(await go({ step: 'S4a', script: DATA_NAME, messages: { S1: [5] } })).toBe('Old: live here?')
    expect(await go({ step: 'home', script: DATA_NAME_V6, messages: { S1: [5] } }, { mine: false })).toContain('What to cook?')
    expect(await go({ step: 'S4a', script: '../../x.json', messages: { S1: [5] } })).toBe('Old: live here?')
    expect(await go({ step: 'S1' })).toBe('Hi. Name?') // the test reset is a new talk
  })
  test('version 2 in the live file is refused', () => {
    expect(setup(STAND_IN, { v6: null, live: { ...LIVE, version: 2 } }).talk.active()).toBe(false)
  })
})

describe.each(FILES)('%s', (_file, data) => {
  const L = (v: { en: string; ru: string; id: string } | undefined, lang: Lang) => v![lang]

  describe.each(['en', 'ru', 'id'] as Lang[])('the walks (A1), %s', lang => {
    /** Walks it and returns what was asked, each question compared with the file: text, line about the answer, rows, bold. */
    async function walk(answers: Record<string, string[]>) {
      const w = await greeted(data, { lang })
      const asked: string[] = []
      let first: string | undefined
      let id = w.state().step
      while (w.state().step !== 'done') {
        id = w.state().step
        const s = data.screens[id]
        const m = structuredClone(w.last())
        asked.push(id)
        expect(m.text).toBe(want(data, id, lang, first))
        const bold = [...`${first ?? ''}${s.messages[0][lang]}`.matchAll(/\*\*([^*]+)\*\*/g)]
        expect(m.bolds ?? (m.bold ? [m.bold] : [])).toEqual([...(s.progress ? [data.progress.label[lang]] : []), ...bold.map(b => b[1])])
        if (id !== 'most') {
          const labels = s.rows!.map(r => r.map(k => { const b = s.buttons![k]; return b.label === 'telegram-name' ? 'Maya' : `${b.icon ? `${b.icon} ` : ''}${b.label[lang]}` }))
          expect(m.rows!.map(r => r.map(b => b.text))).toEqual(labels)
        }
        const a = answers[id]
        if (!a) throw new Error(`no answer for ${id}`)
        await answerUntil(w, { [id]: a }, 'done', undefined).catch(e => { if (!/no answer for/.test(String(e))) throw e })
        const words = /^(say|voice|location)/.test(a.at(-1)!)
        first = words ? (s.typed === 'story' ? undefined : s.ack?.[lang]) : ackOf(data, id, a.at(-1)!, lang)
      }
      return { w, asked, after: shown(w).at(-1)!.text, handover: w.events[0]?.content }
    }
    const end = () => plain(data.screens.end.messages[0][lang])

    test('a story by voice', async () => {
      const r = await walk({ ...START, S5: ['work', 'next'], work: ['say:сдаю байки'], eat: ['tell'], listen: ['voice:отчёт каждый понедельник'], home: ['yes'], fun: ['surf'], surf: ['yes'], ...PLACE })
      expect(r.asked).toEqual(['S1', 'S1b', 'S2-data', 'S5', 'work', 'eat', 'listen', 'home', 'fun', 'surf', 'S4', 'S4b'])
      expect(r.after).toBe(end())
      expect(r.handover).toMatch(/S5: work \| work: his own words «сдаю байки» \(msg \d+\) \| eat: tell .*\| listen: his story \(msg \d+\) \| ask1: not asked/)
      expect(r.handover).not.toContain('понедельник')
    })
    test('a story on S5: neither «work» nor «eat»', async () => {
      const r = await walk({ ...START, S5: ['work', 'say:строю дом'], home: ['other', 'say:надо кормить детей'], fun: ['say:шахматы'], ...PLACE })
      expect(r.asked).toEqual(['S1', 'S1b', 'S2-data', 'S5', 'home', 'fun', 'S4', 'S4b'])
      expect(r.after).toBe(end())
      expect(r.handover).toMatch(/S5: his story \(msg \d+\), ticked before: work \| work: not asked/)
    })
    test('«I don\'t know», three cards: they stand in pairs on the last question', async () => {
      const w = await at(data, 'most', { lang }, { eat: ['dunno'], ...cards([1, 3, 5]) })
      const label = (k: string) => L(data.screens.most.buttons![k].label as never, lang)
      const keys = [1, 3, 5].map(n => Object.keys(data.screens.most.buttons!).find(k => data.screens.most.buttons![k].when?.screen === `ask${n}`)!)
      expect(w.last().rows!.map(r => r.map(b => b.text))).toEqual([[label(keys[0]), label(keys[1])], [label(keys[2])], [label('skip')]])
      const hidden = Object.keys(data.screens.most.buttons!).find(k => data.screens.most.buttons![k].when?.screen === 'ask2')!
      await w.press(keys[1])
      expect(w.last().text).toBe(want(data, 'home', lang, ackOf(data, 'most', keys[1], lang)))
      expect(w.state().answers.most).toEqual({ key: keys[1] })
      const typed = await at(data, 'most', { lang }, { eat: ['dunno'], ...cards([1], 'sometimes') })
      expect(typed.last().rows).toHaveLength(2)
      expect(await typed.say(label(hidden))).toMatchObject({ meta: { first_talk: 'story' } }) // not on the screen → his own words
    })
    test('«I don\'t know», no card', async () => {
      const r = await walk({ ...START, S5: ['work', 'next'], work: ['skip'], eat: ['dunno'], ...cards([]), none: ['say:очереди'], home: ['no'], fun: ['cook'], cook: ['sometimes'], ...PLACE })
      expect(r.asked).toEqual(['S1', 'S1b', 'S2-data', 'S5', 'work', 'eat', ...ASKS, 'none', 'home', 'fun', 'cook', 'S4', 'S4b'])
      expect(r.after).toBe(end())
    })
    test('everything skipped, lives here → S6; nothing told', async () => {
      const r = await walk({ ...NOTHING, ...PLACE, S6: ['skip'] })
      expect(r.asked.slice(-3)).toEqual(['S4', 'S4b', 'S6'])
      expect(r.after).toBe(plain(L(data.screens.S6.buttons!.skip.closing, lang)))
      expect(shown(r.w).some(m => m.text === end())).toBe(false)
    })
    test('everything skipped, on a trip → S6t, its question at once', async () => {
      const r = await walk({ ...NOTHING, S4: ['location'], S4b: ['week'], S6t: ['ticket'] })
      expect(r.asked.slice(-3)).toEqual(['S4', 'S4b', 'S6t'])
      expect(r.after).toBe(plain(L(data.screens.S6t.buttons!.ticket.closing, lang)))
      expect(shown(r.w).some(m => m.text === end())).toBe(false)
      expect(r.handover).toContain('S6t: ticket')
    })
    test('neither work nor projects ticked; a hobby alone is no job', async () => {
      const r = await walk({ ...START, S5: ['home', 'next'], eat: ['skip'], home: ['no'], fun: ['sport'], sport: ['no'], ...PLACE, S6: ['skip'] })
      expect(r.asked).not.toContain('work')
      expect(r.asked.at(-1)).toBe('S6')
    })
  })

  test('«ten days» in his own words is a trip; place or time skipped → not', async () => {
    expect((await at(data, 'S6t', {}, { S4b: ['say:10 days'] })).state().step).toBe('S6t')
    expect((await at(data, 'S6', {}, { S4b: ['skip'] })).state().step).toBe('S6')
    const w = await at(data, 'S4')
    await w.say((data.screens.S4.buttons!.skip.label as { en: string }).en)
    expect(w.state().step).toBe('S6')
  })
  // ── fix round 1 (sam-data dev/reviews/2026-12-27-onboarding-v6-plugin-review.json) ──

  describe('the session ends the questions while the plugin is busy (session-done-overwritten)', () => {
    /** As the session writes it (script-v6.md B8): the file as read, `step: done`, put in place by a rename. */
    const sessionEnds = (home: string, read: object) => {
      writeFileSync(`${statePathOf(home)}.session`, JSON.stringify({ ...read, step: 'done' }))
      renameSync(`${statePathOf(home)}.session`, statePathOf(home))
    }
    const quiet = async (w: W, sends: number) => {
      await wait(150)
      expect([w.tg.seen.length, w.events, w.talk.active(), w.state().step]).toEqual([sends, [], false, 'done'])
      expect(w.state().done_at).toBeUndefined() // the session's mark, not ours
    }
    test('during the closing words on S6t: the answer stays, no hand-over', async () => {
      const w = await at(data, 'S6t', {}, { S4b: ['week'] })
      const stale = w.state() // read by the session before he pressed
      w.tg.slow.sendMessage = 60
      const n = w.tg.seen.length
      const p = w.press('ticket')
      await wait(20)
      sessionEnds(w.at.home, stale)
      await p
      await quiet(w, n + 1) // the closing was on its way already
      expect(w.state().answers.S6t).toEqual({ key: 'ticket' })
    })
    test('between two tries of a send: no further try, no hand-over', async () => {
      const w = await at(data, 'home', { over: { retryBaseMs: 80 } })
      w.tg.failSends = [new Error('network down')]
      const n = w.tg.seen.length
      const p = w.press('no')
      await wait(30)
      sessionEnds(w.at.home, w.state())
      await p
      await quiet(w, n)
      expect(w.state().answers.home).toEqual({ key: 'no' })
    })
    // S6 «Skip» writes twice: the answer, then, its closing words out, the end of the talk.
    test.each([['a question', 'home', 'no', 1, 0], ['the answer on the last screen', 'S6', 'skip', 1, 0], ['the end of the talk', 'S6', 'skip', 2, 1]] as const)('between our read of the file and our write (%s): its mark stays', async (_n, step, key, write, sent) => {
      let left = 0
      let end: (() => void) | undefined
      const w = await at(data, step, { over: { beforeStateWrite: () => { if (--left === 0) end!() } } })
      const read = w.state()
      const n = w.tg.seen.length
      end = () => sessionEnds(w.at.home, read)
      left = write
      await w.press(key)
      expect(left).toBeLessThanOrEqual(0)
      expect(w.state().answers[step]).toEqual({ key })
      await quiet(w, n + sent)
    })
  })

  test('the session ends the questions as his own task comes in: no hand-over attributes on it', async () => {
    let end: (() => void) | undefined
    const w = await at(data, 'S6', { over: { beforeStateWrite: () => end?.() } })
    const read = w.state()
    end = () => {
      end = undefined
      writeFileSync(`${statePathOf(w.at.home)}.session`, JSON.stringify({ ...read, step: 'done' }))
      renameSync(`${statePathOf(w.at.home)}.session`, statePathOf(w.at.home))
    }
    expect(await w.say('find me a dentist')).toBeNull()
    expect([w.events, w.state().step, w.talk.active()]).toEqual([[], 'done', false])
  })

  describe('a reply is matched to what the session had (reply-attribution)', () => {
    test('a question nobody answered long ago does not count for a later story', async () => {
      const w = await at(data, 'S2-data', { over: { storyWaitMs: 60 } })
      await w.say('is that so?')
      await wait(90)
      await w.press('next')
      await w.say('I build a house')
      expect(w.state().story).toMatchObject({ parts: 1 })
    })
    test('two messages of the story before the first answer: it opens nothing, the second one does', async () => {
      const w = await at(data, 'listen')
      const n = shown(w).length
      await w.say('one')
      await w.say('two')
      w.talk.onAgentReply(OWNER)
      await wait(80)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply(OWNER)
      await until(() => w.state().open)
      expect(shown(w)).toHaveLength(n + 1)
    })
    test('one answer for both: the question comes at the deadline, without the ready line', async () => {
      const w = await at(data, 'listen', { over: { storyWaitMs: 150 } })
      await w.say('one')
      await w.say('two')
      w.talk.onAgentReply(OWNER)
      await until(() => w.state().open)
      expect(w.last().text).toBe(want(data, 'home', 'en'))
    })
    test('a question the session still has: its answer is not the answer to the story told after it', async () => {
      const w = await at(data, 'S2-data')
      expect(await w.say('is that so?')).toEqual({ meta: { first_talk_step: 'S2-data' } })
      await w.press('next')
      const n = shown(w).length
      await w.say('I build a house')
      w.talk.onAgentReply(OWNER)
      await wait(80)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply(OWNER)
      await until(() => w.state().open)
      expect(shown(w)).toHaveLength(n + 1)
    })
    test('the recap comes after the time ran out, then the answer to his question: one repeat, after the answer', async () => {
      const w = await at(data, 'listen', { over: { storyWaitMs: 40 } })
      await w.say('reports')
      await until(() => w.state().open)
      expect(await w.say('what is this for?')).toEqual({ meta: { first_talk_step: 'home' } })
      const n = shown(w).length
      w.talk.onAgentReply(OWNER) // the late recap
      await wait(80)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply(OWNER) // the answer
      await until(() => shown(w).length === n + 1)
      await wait(60)
      expect(shown(w)).toHaveLength(n + 1)
      expect(w.last().text).toBe(want(data, 'home', 'en'))
    })
    test('a message still on its way here when the wait ends goes first', async () => {
      let chain: Promise<unknown> = Promise.resolve()
      const behind = (job: () => Promise<void>) => (chain = chain.then(job))
      const w = await at(data, 'listen', { over: { behindHisMessages: behind } })
      const n = shown(w).length
      await w.say('one')
      let arrived!: () => void
      chain = new Promise<void>(r => { arrived = r }).then(() => w.say('two', { kind: 'photo' }))
      w.talk.onAgentReply(OWNER)
      await wait(80)
      expect(shown(w)).toHaveLength(n)
      arrived()
      await wait(80)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply(OWNER)
      await until(() => w.state().open)
      expect(shown(w)).toHaveLength(n + 1)
    })
  })

  describe('«pause» twice (pause-reopens-on-pause)', () => {
    test.each([false, true])('a story and two «пауза», restart between them: %p → no question until «продолжим», then once', async restarted => {
      const first = await at(data, 'listen', { lang: 'ru' })
      let w: Pick<W, 'tg' | 'say' | 'talk'> = first
      await w.say('отчёты')
      await w.say('Пауза')
      if (restarted) {
        const tg = fakeTelegram('Maya')
        const again = runTalk(first.at, tg)
        again.talk.begin()
        await wait(40)
        w = { tg, ...again }
      }
      const n = w.tg.seen.length
      expect(await w.say('Пауза')).toEqual({ meta: { first_talk_step: first.state().step } })
      w.talk.onAgentReply(OWNER)
      await wait(60)
      expect(w.tg.seen).toHaveLength(n)
      expect(first.state()).toMatchObject({ open: false, paused: true })
      expect(await w.say('Продолжим')).toEqual({ consumed: true })
      expect(w.tg.seen.slice(n).map(m => m.text)).toEqual([want(data, 'home', 'ru')])
    })
  })

  describe('a greeting presses nothing (greetings-advance)', () => {
    test.each(['S1b', 'S2-data'])('%s: greeting, thanks and an emoji keep the screen; «ок», the label and the press go on', async step => {
      for (const text of ['hi', 'Привет!', 'thanks', 'спасибо', '👍']) {
        const w = await at(data, step)
        await w.say(text)
        expect([text, w.state().step]).toEqual([text, step])
      }
      for (const text of ['ok', 'Ок!', (data.screens[step].buttons!.next.label as { en: string }).en]) {
        const w = await at(data, step)
        expect(await w.say(text)).toEqual({ consumed: true })
        expect([text, w.state().step !== step]).toEqual([text, true])
      }
      const w = await at(data, step)
      await w.press('next')
      expect(w.state().step).not.toBe(step)
    })
  })

  describe('what Telegram hands over (v6-input-routing)', () => {
    test.each(['work', 'home', 'fun'])('%s: a rich message is his typed words', async step => {
      const w = await at(data, step)
      if (step === 'home') await w.press('other')
      expect(await w.say('I rent out bikes', { kind: 'rich_message', msgId: 90 })).toEqual({ consumed: true })
      expect(w.state().answers[step]).toEqual({ msg: 90 })
    })
    test('a rich message on S5 is a story, a forwarded one on «listen» too; unreadable ones are neither', async () => {
      const s5 = await at(data, 'S5')
      expect(await s5.say('I build a house', { kind: 'rich_message' })).toMatchObject({ meta: { first_talk: 'story' } })
      const listen = await at(data, 'listen')
      expect(await listen.say('(rich_message)', { kind: 'unreadable' })).toEqual({ meta: { first_talk_step: 'listen' } })
      expect(await listen.say('forwarded report', { kind: 'rich_message', forwarded: true })).toMatchObject({ meta: { first_talk: 'story' } })
    })
    const late = (w: W, step: string, text = 'I rent out bikes') =>
      w.talk.onLateVoice({ chatId: OWNER, fromId: OWNER, private: true, msgId: 91, kind: 'voice', text, transcribed: true, forwarded: false }, step)
    test.each(['work', 'fun', 'home', 'surf'])('%s: the words of a late transcript answer the question they were said to, once', async step => {
      const w = await at(data, step)
      if (step === 'home' || step === 'surf') await w.press('other')
      expect(await w.say('(voice message)', { kind: 'voice', msgId: 91 })).toEqual({ meta: { first_talk_step: step } })
      expect(await late(w, step)).toEqual({ consumed: true })
      expect(w.state().answers[step]).toEqual({ msg: 91 })
      const after = w.state()
      expect(await late(w, step)).toBeNull()
      expect(w.state()).toEqual(after)
    })
    test('a late transcript of a closed question answers nothing', async () => {
      const w = await at(data, 'work')
      await w.say('(voice message)', { kind: 'voice' })
      await w.press('skip')
      const before = w.state()
      expect(await late(w, 'work')).toBeNull()
      expect(w.state()).toEqual(before)
    })
    test('a late transcript of a story still waited for is part of it', async () => {
      const w = await at(data, 'listen')
      await w.say('(voice message)', { kind: 'voice' })
      const n = shown(w).length
      w.talk.onAgentReply(OWNER) // «got it, I will write it down»
      expect(await late(w, 'listen', 'reports every Monday')).toEqual({ meta: { first_talk_step: 'listen', first_talk: 'story' } })
      await wait(80)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply(OWNER)
      await until(() => w.state().open)
      expect(shown(w)).toHaveLength(n + 1)
    })
  })

  describe('a question that reads like a button (free-text-button-collision)', () => {
    const label = (step: string, key: string) => (data.screens[step].buttons![key].label as { en: string }).en
    test.each(['home', 'surf', 'sport', 'travel', 'cook'])('%s: a question before «another, I will tell», the answer after it; a press keeps its key', async step => {
      for (const text of [`${label(step, 'sometimes')}?`, `${label(step, 'yes')}?`]) {
        const w = await at(data, step)
        expect(await w.say(text, { msgId: 80 })).toEqual({ meta: { first_talk_step: step } })
        expect(w.state().answers[step]).toBeUndefined()
        await w.press('other')
        expect(await w.say(text, { msgId: 81 })).toEqual({ consumed: true })
        expect(w.state().answers[step]).toEqual({ msg: 81 })
      }
      const w = await at(data, step)
      await w.press('other')
      await w.press('sometimes')
      expect(w.state().answers[step]).toEqual({ key: 'sometimes' })
    })
    test('on «fun» a question is his answer at once; the label alone is the button', async () => {
      const w = await at(data, 'fun')
      expect(await w.say(`${label('fun', 'surf')}?`, { msgId: 82 })).toEqual({ consumed: true })
      expect(w.state().answers.fun).toEqual({ msg: 82 })
      const b = await at(data, 'fun')
      await b.say(label('fun', 'surf'))
      expect(b.state().answers.fun).toEqual({ key: 'surf' })
    })
  })

  describe('the closing words Telegram did not take (closing-send-discarded)', () => {
    test.each([['taken', false], ['refused', true]])('S6t, %s', async (_n, refused) => {
      const w = await at(data, 'S6t', {}, { S4b: ['week'] })
      if (refused) w.tg.failSends = [refusal(403, 'Forbidden: bot was blocked by the user')]
      const n = shown(w).length
      await w.press('ticket')
      const closing = plain((data.screens.S6t.buttons!.ticket.closing as { en: string }).en)
      expect(shown(w).slice(n).map(m => m.text)).toEqual(refused ? [] : [closing])
      expect(w.events).toHaveLength(1)
      expect(w.events[0].content).toContain('S6t: ticket')
      expect(w.events[0].content.includes('its closing did NOT reach him')).toBe(refused)
      expect(w.state().answers.S6t).toEqual({ key: 'ticket' })
    })
  })

  test('«ok» on a screen with one button is that button; a question there goes to the session', async () => {
    const w = await at(data, 'S1b')
    expect(await w.say('ok')).toEqual({ consumed: true })
    expect(w.state().step).toBe('S2-data')
    expect(await w.say('is that so?')).toEqual({ meta: { first_talk_step: 'S2-data' } })
    expect(await w.say('Ok')).toEqual({ consumed: true })
    expect(w.state().step).toBe('S5')
  })

  // The inputs of the review's probe own-words.ts, each refused by the live S4a.
  const LONG = 'ну вот смотри, у меня двое детей, и каждый вечер одно и то же: забрать из школы, накормить, сделать уроки, а потом ещё посуда, стирка, и я всё время забываю, что кончилось из продуктов, и еду в магазин по второму разу за день'
  describe('his words are the answer, whatever they are (A1a)', () => {
    const SAID: [Lang, string, boolean?][] = [
      ['ru', 'сдаю байки'], ['ru', 'надо каждый день закупать продукты'], ['ru', 'мне детей возить в школу'], ['ru', 'хочу меньше убираться'], ['ru', LONG, true], ['ru', 'продаю, а что?'],
      ['en', 'make furniture'], ['en', 'write code'], ['en', 'I rent out bikes'], ['en', 'buy and sell bikes'], ['id', 'buat kue'], ['id', 'beli jual motor'],
    ]
    test.each(['work', 'home', 'fun', 'surf'].flatMap(step => SAID.map(([lang, text, voice]) => [step, lang, text, voice] as const)))('%s (%s): «%s»', async (step, lang, text, voice) => {
      const w = await at(data, step, { lang })
      if (step === 'home' || step === 'surf') {
        await w.press('other')
        expect(w.state().telling).toBe(true)
      }
      expect(await w.say(text, { msgId: 77, ...(voice ? { kind: 'voice', transcribed: true } : {}) })).toEqual({ consumed: true })
      expect(w.state().answers[step]).toEqual({ msg: 77 })
      expect(w.state().telling).toBeUndefined()
      expect(w.last().text).toBe(want(data, w.state().step, lang, data.screens[step].ack![lang]))
      w.talk.onAgentReply(OWNER)
      await wait(40)
      expect(shown(w).filter(m => m.text.endsWith(plain(data.screens[step].messages[0][lang])))).toHaveLength(1)
      await answerUntil(w, { eat: ['skip'], home: ['skip'], fun: ['skip'], ...PLACE })
      expect(w.events[0].content).toMatch(new RegExp(`${step}: his own words «.*» \\(msg 77\\)`))
    })
    test.each(['work', 'home', 'fun', 'surf'])('%s: «пауза» still pauses, «продолжим» asks again, his words then are the answer', async step => {
      const w = await at(data, step, { lang: 'ru' })
      if (step === 'home' || step === 'surf') await w.press('other')
      expect(await w.say('пауза')).toEqual({ meta: { first_talk_step: step } })
      const n = shown(w).length
      w.talk.onAgentReply(OWNER)
      await wait(40)
      expect(shown(w)).toHaveLength(n)
      expect(await w.say('продолжим')).toEqual({ consumed: true })
      expect(w.state().step).toBe(step)
      expect(shown(w)).toHaveLength(n + 1)
      expect(await w.say('надо подумать')).toEqual({ consumed: true })
      expect(w.state().step).not.toBe(step)
    })
    test('without that press a task on «home» or a card goes to the session and the question comes once more', async () => {
      for (const [step, answers] of [['home', {}], ['ask2', { eat: ['dunno'], ...cards([]) }]] as [string, Record<string, string[]>][]) {
        const w = await at(data, step, { lang: 'ru' }, answers)
        expect(await w.say('найди уборку')).toEqual({ meta: { first_talk_step: step } })
        const n = shown(w).length
        w.talk.onAgentReply(OWNER)
        await until(() => shown(w).length === n + 1)
        expect(w.last().text).toBe(want(data, step, 'ru'))
      }
    })
  })

  describe('his story (A3)', () => {
    const LATE1 = () => data.screens.listen.late!.en
    test.each([
      ['S5', 'text', {}], ['eat', 'text', {}], ['listen', 'voice', { kind: 'voice', transcribed: true }], ['listen', 'a voice nobody could read', { kind: 'voice' }],
      ['listen', 'a photo', { kind: 'photo' }], ['listen', 'a forward', { forwarded: true }], ['most', 'text', {}], ['none', 'text', {}],
    ] as const)('%s, %s: the session gets it, typing is shown, the next question comes once, after the answer', async (step, _what, m) => {
      const w = await at(data, step, {}, step === 'most' || step === 'none' ? { eat: ['dunno'], ...cards(step === 'most' ? [2] : []) } : {})
      const n = shown(w).length
      const typed = w.tg.calls.filter(c => c === 'sendChatAction').length
      expect(await w.say('Every Monday the zebra report', { msgId: 70, ...m })).toEqual({ meta: { first_talk_step: step, first_talk: 'story' } })
      expect(w.tg.calls.filter(c => c === 'sendChatAction').length).toBe(typed + 1)
      expect(await w.say('and the zebra again', { msgId: 71 })).toEqual({ meta: { first_talk_step: step, first_talk: 'story' } })
      await w.press('skip', { step }) // an old button under it
      await wait(60)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply('999')
      await wait(40)
      expect(shown(w)).toHaveLength(n)
      w.talk.onAgentReply(OWNER)
      w.talk.onAgentReply(OWNER)
      await until(() => w.state().open)
      expect(w.last().text).toBe(want(data, 'home', 'en'))
      w.talk.onAgentReply(OWNER)
      await wait(60)
      expect(shown(w)).toHaveLength(n + 1)
      expect(w.state().answers[step].msg).toBe(70)
      expect(events(w).filter(e => /story/.test(e))).toEqual([`${step} story`, `${step} story-answered`])
      expect(readFileSync(statePathOf(w.at.home), 'utf8') + readFileSync(logPathOf(w.at.home), 'utf8')).not.toContain('zebra')
    })
    test('no answer in time → the ready line opens the next question; a late answer brings no second one', async () => {
      const w = await at(data, 'listen', { over: { storyWaitMs: 60 } })
      const n = shown(w).length
      await w.say('Every Monday the report')
      await until(() => w.state().open)
      expect(w.last().text).toBe(want(data, 'home', 'en', LATE1()))
      w.talk.onAgentReply(OWNER)
      await wait(60)
      expect(shown(w)).toHaveLength(n + 1)
      expect(events(w).filter(e => /story/.test(e))).toEqual(['listen story', 'listen story-late'])
    })
    test('more of it after an answer → that is answered first; «thanks» is not more of it', async () => {
      const w = await at(data, 'listen', { over: { repeatAfterMs: 80 } })
      await w.say('one')
      w.talk.onAgentReply(OWNER)
      expect(await w.say('two')).toMatchObject({ meta: { first_talk: 'story' } })
      await wait(160)
      expect(w.state().open).toBe(false)
      w.talk.onAgentReply(OWNER)
      expect(await w.say('ok')).toEqual({ consumed: true })
      await until(() => w.state().open)
      expect(w.state().step).toBe('home')
    })
    test('«пауза» in the story: no question after the answer or a restart; «продолжим» brings it, once', async () => {
      const w = await at(data, 'listen', { lang: 'ru' })
      await w.say('отчёты')
      expect(await w.say('пауза')).toEqual({ meta: { first_talk_step: 'listen', first_talk: 'story' } })
      const n = shown(w).length
      w.talk.onAgentReply(OWNER)
      await wait(60)
      expect(shown(w)).toHaveLength(n)
      const tg = fakeTelegram('Maya')
      const again = runTalk(w.at, tg)
      again.talk.begin()
      await wait(40)
      expect(tg.seen).toEqual([])
      expect(await again.say('продолжим')).toEqual({ consumed: true })
      expect(tg.seen.map(m => m.text)).toEqual([want(data, 'home', 'ru')])
    })
    /** A second process on the same install, as after a restart. The first one's timers are set long enough to stay quiet. */
    const restart = (w: W, over: Record<string, unknown> = {}) => {
      const tg = fakeTelegram('Maya')
      const again = runTalk(w.at, tg, { storyWaitMs: 60_000, ...over })
      again.talk.begin()
      return { tg, again }
    }
    const asked = (tg: W['tg']) => tg.seen.map(m => m.text)

    test('a restart before the answer: the talk still waits; the answer then opens the question, once', async () => {
      const w = await at(data, 'listen')
      await w.say('Every Monday the zebra report')
      const { tg, again } = restart(w)
      await wait(80)
      expect(asked(tg)).toEqual([])
      again.talk.onAgentReply(OWNER)
      await until(() => tg.seen.length > 0)
      await wait(60)
      expect(asked(tg)).toEqual([want(data, 'home', 'en')])
      expect(readFileSync(statePathOf(w.at.home), 'utf8')).not.toContain('zebra')
      expect(again.state().story).toBeUndefined()
    })
    test('a restart between the answer and the question: it comes after the delay, once, with no ready line', async () => {
      const w = await at(data, 'listen', { over: { repeatAfterMs: 60_000 } })
      await w.say('reports')
      w.talk.onAgentReply(OWNER)
      const { tg } = restart(w, { repeatAfterMs: 120 })
      await wait(40)
      expect(asked(tg)).toEqual([])
      await until(() => tg.seen.length > 0)
      await wait(150)
      expect(asked(tg)).toEqual([want(data, 'home', 'en')])
    })
    test('a restart after the time ran out, the question not yet out: it comes once, with the ready line', async () => {
      const w = await at(data, 'listen')
      await w.say('reports')
      writeState(w.at.home, { ...w.state(), story: { ...w.state().story!, last: Date.now() - 120_000 } })
      const { tg } = restart(w)
      await until(() => tg.seen.length > 0)
      await wait(60)
      expect(asked(tg)).toEqual([want(data, 'home', 'en', data.screens.listen.late!.en)])
    })
    test('the time ran out, Telegram took nothing, then a restart: still the ready line, once', async () => {
      const w = await at(data, 'listen', { over: { storyWaitMs: 40 } })
      w.tg.allowed = false
      await w.say('reports')
      await until(() => events(w).some(e => e === 'home send-failed'))
      expect(w.state().story).toMatchObject({ over: true })
      const { tg } = restart(w)
      await until(() => tg.seen.length > 0)
      await wait(60)
      expect(asked(tg)).toEqual([want(data, 'home', 'en', data.screens.listen.late!.en)])
    })
    test('«привет» is no story: the question once more', async () => {
      const w = await at(data, 'eat', { lang: 'ru' })
      expect(await w.say('Привет!')).toEqual({ consumed: true })
      expect(w.state().answers.eat).toBeUndefined()
      expect(w.last().text).toContain(plain(data.screens.eat.again?.ru ?? data.screens.eat.messages[0].ru))
    })
  })

  describe('ticks and the end by the session (A1b)', () => {
    test('a tick while the picture is on its way stays on the screen and in the state', async () => {
      const w = await at(data, 'S2-data')
      await until(() => w.last().picture != null)
      w.tg.slow.editMessageMedia = 120
      await w.press('next')
      const s5 = w.last()
      await w.press('work', { step: 'S5' })
      const ticks = () => s5.rows!.flat().filter(b => b.text.startsWith('✓')).map(b => b.data)
      expect(ticks()).toEqual(['ft:S5:work'])
      await until(() => s5.picture != null)
      await wait(20)
      expect(ticks()).toEqual(['ft:S5:work'])
      expect(w.state().answers.S5).toEqual({ keys: ['work'] })
    })
    test('`step: done` while «home» is open → his words, presses and the session\'s answer bring nothing of ours', async () => {
      const w = await at(data, 'home', { lang: 'ru' })
      const closed = { ...w.state(), step: 'done' }
      expect(await w.say('найди уборку')).toEqual({ meta: { first_talk_step: 'home' } })
      writeState(w.at.home, closed)
      const n = w.tg.seen.length
      w.talk.onAgentReply(OWNER)
      await wait(60)
      expect(await w.press('yes')).toBe(true)
      expect(await w.say('меню')).toBeNull()
      expect([w.tg.seen.length, w.events, w.talk.active()]).toEqual([n, [], false])
      expect(w.state()).toEqual(closed) // his answers stay
      expect(events(w).at(-1)).toBe('home closed-by-session')
    })
    test('`step: done` in his story, or while a question is being sent: never written over', async () => {
      const w = await at(data, 'listen', { over: { storyWaitMs: 60 } })
      await w.say('reports')
      const n = w.tg.seen.length
      writeState(w.at.home, { ...w.state(), step: 'done' })
      await wait(120)
      expect([w.tg.seen.length, w.state().step]).toEqual([n, 'done'])
      const s = await at(data, 'home')
      s.tg.slow.sendMessage = 60
      const p = s.press('no')
      await wait(20)
      writeState(s.at.home, { ...s.state(), step: 'done' })
      await p
      expect([s.state().step, s.talk.active()]).toEqual(['done', false])
    })
  })

  test('the log names the script', async () => {
    const w = await at(data, 'S1b')
    expect(events(w)[0]).toBe(`- script:${DATA_NAME_V6}`)
  })
})
