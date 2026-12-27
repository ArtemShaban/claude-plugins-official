/**
 * The first talk: a button that waits for typing («Another name», «My own task», «Another, I'll tell you»). The press is
 * answered in the chat, and after «Another name» his next words are the name. Every case runs on both scripts: short
 * stand-ins, and core's real files when FIRST_TALK_SKILL is given (see first-talk.real.test.ts).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { env } from 'process'
import { DATA_NAME, DATA_NAME_V6, logPathOf, type TalkData } from './first-talk'
import { OWNER, answerUntil, fakeInstall, fakeTelegram, refusal, runTalk, until } from './first-talk.fake'

type Lang = 'en' | 'ru' | 'id'
const LANGS: Lang[] = ['en', 'ru', 'id']
const t = (s: string) => ({ en: s, ru: `ру ${s}`, id: `id ${s}` })
const SKIP = { label: { en: 'Skip', ru: 'Пропустить', id: 'Lewati' } }
const WORDS = {
  not_an_answer: ['привет', 'ок', 'продолжим', 'тест', 'test', 'go', 'hai'], bot_name: ['sam'], no_name: ['не скажу'], pause: ['пауза'],
  lead_in: ['меня зовут'], task_starts: ['найди', 'зачем'],
}
const TELL = { label: t('Another'), type: t('Go on.') }
const standIn = (version: number, steps: Record<string, unknown>): TalkData => ({
  version, order: ['S1', 'S2', ...Object.keys(steps), 'S6'], progress: { filled: '#', empty: '-', of: 3, label: t('About') },
  screens: {
    S1: { messages: [t('Hi. Name?')], again: t('Name?'), typed: 'name', rows: [['tg', 'other', 'skip']], buttons: { tg: { label: 'telegram-name' }, other: { label: t('Another name'), type: t('Call you?') }, skip: SKIP } },
    S2: { messages: [t('Nice, [name]!')] },
    ...steps,
    S6: { messages: [t('[Name], pick.')], typed: 'task', rows: [['own', 'skip']], buttons: { own: { label: t('Own'), type: t('Say it.') }, skip: { ...SKIP, closing: t('Any time') } } },
  },
  words: WORDS,
}) as unknown as TalkData

type Script = { title: string; name: string; data: TalkData }
const SCRIPTS: Script[] = [
  { title: 'live, stand-in', name: DATA_NAME, data: standIn(1, {}) },
  { title: 'v6, stand-in', name: DATA_NAME_V6, data: standIn(2, { home: { messages: [t('Home?')], typed: 'words', rows: [['other', 'skip']], buttons: { other: TELL, skip: SKIP } } }) },
]
for (const name of [DATA_NAME, DATA_NAME_V6]) {
  const file = join(env.FIRST_TALK_SKILL ?? '/nonexistent', name)
  if (existsSync(file)) SCRIPTS.push({ title: `core's ${name}`, name, data: JSON.parse(readFileSync(file, 'utf8')) })
}

const homes: string[] = []
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }) })

const wait = (ms = 60) => new Promise(r => setTimeout(r, ms))
const plain = (s: string) => s.replaceAll('**', '')
const SECOND = ['surf', 'sport', 'travel', 'cook']
/** The shortest way to S6, or to S6t with `trip`, past everything else. */
const way = (to: string): Record<string, string[]> => ({
  S1: ['tg'], S1b: ['next'], 'S2-data': ['next'], S5: ['next'], work: ['skip'], eat: ['skip'], home: ['skip'],
  fun: [SECOND.includes(to) ? to : 'skip'], S4: ['location'], S4a: ['live'], S4b: [to === 'S6t' ? 'week' : 'live'],
})

function setup({ name, data }: Script, lang: Lang) {
  const files: Record<string, string> = { [DATA_NAME]: JSON.stringify(name === DATA_NAME ? data : standIn(1, {})) }
  if (name === DATA_NAME_V6) files[name] = JSON.stringify({ ...data, only_for: [OWNER] })
  const at = fakeInstall(files, lang)
  homes.push(at.home)
  const tg = fakeTelegram('Maya')
  return { at, tg, ...runTalk(at, tg) }
}
/** At the open question of `step`. */
async function at(script: Script, step: string, lang: Lang = 'ru') {
  const w = setup(script, lang)
  w.talk.begin()
  await until(() => w.tg.seen.some(m => m.rows != null))
  await answerUntil(w, way(step), step)
  expect(w.state()).toMatchObject({ step, open: true })
  expect(w.state().script).toBe(script.name)
  return w
}
type W = Awaited<ReturnType<typeof at>>
const marked = (w: W, id: number) => w.tg.seen.find(m => m.id === id)!.rows!.flat().filter(b => b.text.startsWith('✅')).map(b => b.data)
const failed = (w: W) => readFileSync(logPathOf(w.at.home), 'utf8').split('\n').filter(l => l.includes('event=send-failed')).length
const typing = ({ data }: Script) => data.order.flatMap(step => Object.entries(data.screens[step].buttons ?? {}).filter(([, b]) => b.type).map(([key]) => [step, key] as const))

test.skipIf(SCRIPTS.length < 4)("core's files have the buttons this file is about", () => {
  expect(typing(SCRIPTS[2]).map(b => b.join(' '))).toEqual(['S1 other', 'S6 own'])
  expect(typing(SCRIPTS[3]).map(b => b.join(' ')).sort()).toEqual(['S1 other', 'S6 own', 'S6t own', 'cook other', 'fun other', 'home other', 'sport other', 'surf other', 'travel other'])
})

describe.each(SCRIPTS.map(s => [s.title, s] as const))('%s', (_title, script) => {
  const label = (step: string, key: string, lang: Lang = 'ru') => (script.data.screens[step].buttons![key].label as Record<Lang, string>)[lang]
  const question = (lang: Lang = 'ru') => plain((script.data.screens.S1.again ?? script.data.screens.S1.messages.at(-1)!)[lang])
  const asks = (w: W) => w.tg.seen.filter(m => m.rows?.flat().some(b => b.data === 'ft:S1:other')).length

  describe.each(LANGS)('%s', lang => {
    test.each(typing(script))('%s %s: one message with its words and no buttons, the mark on the question, no notice', async (step, key) => {
      const w = await at(script, step, lang)
      const [q, n, notices] = [w.last(), w.tg.seen.length, w.toasts.length]
      await w.press(key, { step })
      await wait(10)
      const more = w.tg.seen.slice(n)
      expect(more.map(m => m.text)).toEqual([plain(script.data.screens[step].buttons![key].type![lang])])
      expect(more[0].rows).toBeUndefined()
      expect(marked(w, q.id)).toEqual([`ft:${step}:${key}`])
      expect(w.toasts.slice(notices)).toEqual([undefined])
      expect(w.state()).toMatchObject({ step, open: true })
    })
    test.each([['Тест', {}], ['Test', {}], ['Go', {}], ['Hai', {}], ['Тест', { kind: 'voice', transcribed: true }]])('after «another name» «%s» %o is the name the first time, up to S6', async (said, m) => {
      const w = await at(script, 'S1', lang)
      await w.press('other')
      const n = w.tg.seen.length
      expect(await w.say(said, { msgId: 7000, ...m })).toEqual({ consumed: true })
      expect(w.tg.seen[n].text).toContain(said)
      expect(w.state().answers.S1).toEqual({ msg: 7000 })
      await answerUntil(w, way('S6'), 'S6')
      expect(w.last().text).toContain(`${said}, `)
    })
    test.each(['Тест', 'Test', 'Go', 'Hai'])('«%s»: a restart between the press and the name, and one between the name and S6', async said => {
      const w = await at(script, 'S1', lang)
      await w.press('other')
      const second = { at: w.at, tg: w.tg, ...runTalk(w.at, w.tg) }
      second.talk.begin()
      await wait(20)
      expect(await second.say(said, { msgId: 7000 })).toEqual({ consumed: true })
      expect(second.state().answers.S1).toEqual({ msg: 7000 })
      const dir = join(w.at.data, 'state', 'tg-archive', OWNER)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '2026-12.jsonl'), JSON.stringify({ ts: 'x', msg_id: 7000, kind: 'text', text: said }) + '\n')
      const third = { at: w.at, tg: w.tg, ...runTalk(w.at, w.tg) }
      third.talk.begin()
      await wait(20)
      await answerUntil(third, way('S6'), 'S6')
      expect(third.last().text).toContain(`${said}, `)
    })
  })

  describe('after «another name», as before', () => {
    const pressed = async () => {
      const w = await at(script, 'S1')
      await w.press('other')
      return w
    }
    test.each([['skip', 'skip'], ['tg', 'tg']])('%s, typed and pressed', async key => {
      const typed = await pressed()
      expect(await typed.say(key === 'tg' ? 'Maya' : label('S1', 'skip'))).toEqual({ consumed: true })
      expect(typed.state().answers.S1).toEqual({ key })
      const again = await pressed()
      await again.press(key, { step: 'S1' })
      expect(again.state().answers.S1).toEqual({ key })
    })
    test('«не скажу» → on without a name; «Аня» → Аня', async () => {
      const w = await pressed()
      expect(await w.say('не скажу')).toEqual({ consumed: true })
      expect(w.state().answers.S1).toEqual({ key: 'none' })
      const a = await pressed()
      const n = a.tg.seen.length
      await a.say('Меня зовут Аня')
      expect(a.tg.seen[n].text).toContain('Аня')
    })
    test.each([
      ['зачем тебе?', {}], ['найди мне уборщицу', {}], ['Привет найди такси', {}], ['(photo)', { kind: 'photo' }], ['(voice message)', { kind: 'voice' }],
    ])('«%s» %o → the agent, then the question once more; «Тест» then is the name', async (said, m) => {
      const w = await pressed()
      expect(await w.say(said, m)).toEqual({ meta: { first_talk_step: 'S1' } })
      expect(w.state()).toMatchObject({ step: 'S1', open: true })
      w.talk.onAgentReply(OWNER)
      await until(() => asks(w) === 2)
      await w.say('Тест', { msgId: 7000 })
      expect(w.state().answers.S1).toEqual({ msg: 7000 })
    })
    test('«пауза» → the agent, no repeat; «продолжим» → the question once more, no name; «Тест» then is the name', async () => {
      const w = await pressed()
      expect(await w.say('пауза')).toEqual({ meta: { first_talk_step: 'S1' } })
      w.talk.onAgentReply(OWNER)
      await wait()
      expect(asks(w)).toBe(1)
      expect(await w.say('продолжим')).toEqual({ consumed: true })
      expect(w.state().step).toBe('S1')
      expect([asks(w), w.last().text]).toEqual([2, question()])
      await w.say('Тест', { msgId: 7000 })
      expect(w.state().answers.S1).toEqual({ msg: 7000 })
    })
    test('an emoji is no name: the question once more', async () => {
      const w = await pressed()
      expect(await w.say('👍')).toEqual({ consumed: true })
      expect([w.state().step, asks(w)]).toEqual(['S1', 2])
    })
  })

  test.each(['Тест', 'ок', 'привет'])('without the press «%s» gets the question once more, then the talk goes on without a name', async said => {
    const w = await at(script, 'S1')
    expect(await w.say(said)).toEqual({ consumed: true })
    expect([w.state().step, asks(w), w.last().text]).toEqual(['S1', 2, question()])
    await w.say(said)
    expect(w.state().answers.S1).toEqual({ key: 'none' })
  })
  test('«another name» typed in words is the press', async () => {
    const w = await at(script, 'S1')
    expect(await w.say(label('S1', 'other'))).toEqual({ consumed: true })
    expect(w.last().text).toBe(plain(script.data.screens.S1.buttons!.other.type!.ru))
    await w.say('Тест', { msgId: 7000 })
    expect(w.state().answers.S1).toEqual({ msg: 7000 })
  })
  test('«own task» on S6, then «Skip» typed: the mark goes to the question, the new message stays without buttons', async () => {
    const w = await at(script, 'S6')
    const q = w.last()
    await w.press('own', { step: 'S6' })
    const answer = w.last()
    expect(answer.id).not.toBe(q.id)
    expect(await w.say(label('S6', 'skip'))).toEqual({ consumed: true })
    await wait(10)
    expect(marked(w, q.id)).toEqual(['ft:S6:skip'])
    expect(w.tg.seen.find(m => m.id === answer.id)!.rows).toBeUndefined()
  })
  test('Telegram does not take the new message: one line, the question stays open, his next words are the name', async () => {
    const w = await at(script, 'S1')
    const n = w.tg.seen.length
    w.tg.failSends = [refusal(400, 'Bad Request')]
    await w.press('other')
    expect([w.tg.seen.length, failed(w)]).toEqual([n, 1])
    expect(w.state()).toMatchObject({ step: 'S1', open: true })
    expect(await w.say('Тест', { msgId: 7000 })).toEqual({ consumed: true })
    expect(w.state().answers.S1).toEqual({ msg: 7000 })
  })
})
