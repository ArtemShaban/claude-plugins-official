/**
 * The first talk on the REAL texts and word lists of core (first-talk.json), not on the stand-ins of first-talk.test.ts.
 * Core is another repository, so the folder is given:
 *
 *   FIRST_TALK_SKILL=<core>/.claude/skills/user-onboarding bun test first-talk
 *
 * Without it these tests are shown as skipped. Run them, like first-talk.replay.ts, before a change of that file goes out.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { env } from 'process'
import { DATA_NAME, type TalkData } from './first-talk'
import { OWNER, fakeInstall, fakeTelegram, runTalk, until } from './first-talk.fake'

const dir = env.FIRST_TALK_SKILL
const file = dir ? readFileSync(join(dir, DATA_NAME), 'utf8') : ''
const homes: string[] = []
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }) })

/** At the open question of `step`, in `lang`. */
async function at(step: string, lang = 'ru') {
  const data = JSON.parse(file) as TalkData
  const place = fakeInstall({ [DATA_NAME]: file }, lang)
  homes.push(place.home)
  const tg = fakeTelegram('Maya')
  const w = runTalk(place, tg)
  w.talk.begin()
  await until(() => tg.seen.some(m => m.rows != null))
  for (const s of ['tg', 'location', step === 'S4b' ? 'trip' : 'live', 'next', 'cleaner']) {
    if (w.state().step === step) break
    if (s === 'location') await w.say('(location: -8.5, 115.2)', { kind: 'location' })
    else await w.press(s)
  }
  expect(w.state()).toMatchObject({ step, open: true })
  const question = (id: string) => (data.screens[id].again ?? data.screens[id].messages.at(-1)!)[lang as 'ru']
  const asked = (id: string) => tg.seen.filter(m => m.text.endsWith(question(id))).length
  const sent = (text: string) => tg.seen.some(m => m.text === text)
  return { ...w, tg, asked, sent }
}

describe.skipIf(!dir)('the real first-talk.json', () => {
  test.each([
    ['ru', 'Закажи мне такси на завтра в 8 утра'],
    ['en', 'Find me a dentist for tomorrow, it is urgent'],
  ])('S4 (%s): «%s» is a task, no place → the agent, the step stays', async (lang, said) => {
    const w = await at('S4', lang)
    expect(await w.say(said)).toEqual({ meta: { first_talk_step: 'S4' } })
    expect(w.state()).toMatchObject({ step: 'S4', open: true })
  })
  test.each(['Убуд', 'Jl. Raya Ubud 5'])('S4: «%s» is the place', async said => {
    const w = await at('S4')
    expect(await w.say(said)).toEqual({ consumed: true })
    expect(w.state().step).toBe('S4a')
  })

  test.each([
    ['S4a', 'ru', 'Да'], ['S4a', 'ru', 'Нет'], ['S4a', 'ru', 'да, живу'], ['S4a', 'ru', 'живу здесь уже год'],
    ['S4a', 'en', 'Yes'], ['S4a', 'en', 'Yes I do'], ['S4a', 'id', 'Ya'],
    ['S4b', 'ru', 'на две недели'], ['S4b', 'ru', 'до пятницы'],
  ])('%s (%s): «%s» is the answer → S5, asked once', async (step, lang, said) => {
    const w = await at(step, lang)
    expect(await w.say(said)).toEqual({ consumed: true })
    expect(w.state().step).toBe('S5')
    expect([w.asked(step), w.asked('S5')]).toEqual([1, 1])
  })
  test('S6a: «Ок» → one hand-over with those words, nobody woken before it', async () => {
    const w = await at('S6a')
    expect(await w.say('Ок', { msgId: 55 })).toEqual({ consumed: true })
    expect(w.asked('S6a')).toBe(1)
    expect(w.events.length).toBe(1)
    expect(w.events[0].content).toContain('S6a: his own words «Ок» (msg 55)')
  })
  test('S4a: a question → the agent, then the question once more', async () => {
    const w = await at('S4a')
    expect(await w.say('а зачем тебе?')).toEqual({ meta: { first_talk_step: 'S4a' } })
    w.talk.onAgentReply(OWNER)
    await until(() => w.asked('S4a') === 2)
    expect(w.state().step).toBe('S4a')
  })
  test('S4a: a task → the agent, the step stays', async () => {
    const w = await at('S4a')
    expect(await w.say('Закажи воду')).toEqual({ meta: { first_talk_step: 'S4a' } })
    expect(w.state().step).toBe('S4a')
  })
  test.each(['S4a', 'S4b', 'S6a'])('%s: «пауза» → the agent, no repeat; «продолжим» → the question once more, no answer to it', async step => {
    const w = await at(step)
    expect(await w.say('пауза')).toEqual({ meta: { first_talk_step: step } })
    w.talk.onAgentReply(OWNER)
    await new Promise(r => setTimeout(r, 60))
    expect(w.asked(step)).toBe(1)
    expect(await w.say('продолжим')).toEqual({ consumed: true })
    expect(w.state().step).toBe(step)
    expect(w.asked(step)).toBe(2)
    await w.say('да')
    expect(w.state().step).toBe(step === 'S6a' ? 'done' : 'S5')
  })

  test.each([
    ['ru', 'Привет, Sam!'], ['ru', 'Привет, Сэм'], ['en', 'Hi Sam!'], ['id', 'Halo Sam'],
  ])('S1 (%s): «%s» is a greeting → the question once more, then on without a name', async (lang, said) => {
    const w = await at('S1', lang)
    expect(await w.say(said)).toEqual({ consumed: true })
    expect(w.state().step).toBe('S1')
    expect(w.asked('S1')).toBe(2)
    await w.say(said)
    expect(w.state().answers.S1).toEqual({ key: 'none' })
  })
  test.each([
    ['ru', 'Sam', 'Приятно познакомиться, Sam!'],
    ['ru', 'Меня зовут Sam', 'Приятно познакомиться, Sam!'],
    ['ru', 'Олег, привет!', 'Приятно познакомиться, Олег!'],
    ['ru', 'Привет, Sam! Я Аня', 'Приятно познакомиться, Аня!'],
    ['ru', 'Не хочу', 'Приятно познакомиться!'],
    ['ru', 'не скажу', 'Приятно познакомиться!'],
    ['ru', 'Нет, не хочу говорить', 'Приятно познакомиться!'],
    ['en', 'I’d rather not say', 'Nice to meet you!'],
    ['id', 'Tidak mau', 'Senang kenalan!'],
  ])('S1 (%s): «%s» → «%s»', async (lang, said, hello) => {
    const w = await at('S1', lang)
    expect(await w.say(said)).toEqual({ consumed: true })
    expect(w.sent(hello)).toBe(true)
    expect(w.state().step).toBe('S4')
  })
  test.each(['Аня, найди уборщицу', 'Не хочу, закажи такси'])('S1: «%s» → the agent, the step stays', async said => {
    const w = await at('S1')
    expect(await w.say(said)).toEqual({ meta: { first_talk_step: 'S1' } })
    expect(w.state().step).toBe('S1')
  })
})
