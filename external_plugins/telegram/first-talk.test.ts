/**
 * The first talk of a new install (first-talk.ts) — spec sam-data dev/analysis/2026-12-22-onboarding-v5-live-fix-spec.md
 * §3 AC2–AC8. The module runs for real against first-talk.fake.ts in a throw-away HOME; its words here are short stand-ins
 * (the real texts live in core's first-talk.json, printed by first-talk.replay.ts).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { DATA_NAME, isNew, logPathOf, nameFrom, personName, statePathOf, waitForToken } from './first-talk'
import { OWNER, answerUntil, fakeInstall, fakeTelegram, refusal, runTalk, until, type Made } from './first-talk.fake'

const t = (s: string) => ({ en: s, ru: `ру ${s}`, id: `id ${s}` })
const DATA = {
  version: 1,
  order: ['S1', 'S2', 'S1b', 'S4', 'S4a', 'S4b', 'S5', 'S6', 'S6a'],
  progress: { filled: '#', empty: '-', of: 3, label: t('About') },
  screens: {
    S1: {
      picture: { en: 'assets/p.png', ru: 'assets/none.png', id: 'assets/p.png' }, messages: [t('Hi. Name?')], again: t('Name?'), typed: 'name', rows: [['tg', 'other', 'skip']],
      buttons: { tg: { label: 'telegram-name' }, other: { label: t('Another'), type: t('Write it') }, skip: { label: t('Skip') } },
    },
    S2: { messages: [t('Nice, [name]!')] },
    S1b: { messages: [t('tip 1'), t('tip 2')] },
    S4: {
      progress: 1, messages: [t('Where?')], typed: 'place', keyboard: 'under-the-field', rows: [['location', 'skip']],
      buttons: { location: { icon: '📍', label: t('Send location'), location: true }, skip: { label: t('Skip') } },
    },
    S4a: { when: { screen: 'S4', not: 'skip' }, progress: 2, messages: [t('Live here?')], typed: 'words', rows: [['live', 'trip']], buttons: { live: { label: t('Live') }, trip: { label: t('Trip') } } },
    S4b: { when: { screen: 'S4a', is: 'trip' }, progress: 3, messages: [t('Until?')], typed: 'words', rows: [['week']], buttons: { week: { label: t('Week') } } },
    S5: {
      messages: [t('Areas?')], typed: 'task', tick: { all: 'all', next: 'next' }, rows: [['home', 'work'], ['all'], ['next']],
      buttons: { home: { icon: '🏠', label: t('Home') }, work: { label: t('Work') }, all: { icon: '✨', label: t('All') }, next: { label: t('Next') } },
    },
    S6: {
      messages: [t('[Name], pick.')], typed: 'task', rows: [['cleaner'], ['rent'], ['own', 'skip']],
      buttons: { cleaner: { icon: '🏠', label: t('Cleaner'), needs: 'whatsapp' }, rent: { label: t('Rent') }, own: { label: t('Own'), type: t('Say it') }, skip: { label: t('Skip'), closing: t('Any time') } },
    },
    S6a: { when: { needs: 'whatsapp' }, messages: [t('WhatsApp?')], typed: 'words', rows: [['connect'], ['skip']], buttons: { connect: { label: t('Connect') }, skip: { label: t('Skip') } } },
  },
  words: { not_an_answer: ['привет', 'ок', 'hi', 'ok', 'да', 'продолжим'], bot_name: ['sam'], no_name: ['не хочу', "i'd rather not"], pause: ['пауза', 'не сейчас'], lead_in: ['меня зовут', 'я', "i'm", 'my name is'], task_starts: ['найди', 'find'] },
}

const homes: string[] = []
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }) })

function setup(o: { lang?: string; config?: Record<string, unknown>; data?: unknown; made?: Made; before?: (at: ReturnType<typeof fakeInstall>) => void; over?: Record<string, unknown>; name?: string } = {}) {
  const at = fakeInstall({ [DATA_NAME]: typeof o.data === 'string' ? o.data : JSON.stringify(o.data ?? DATA), 'assets/p.png': 'png' }, o.lang, o.config, o.made)
  homes.push(at.home)
  o.before?.(at)
  const tg = fakeTelegram(o.name)
  return { at, tg, ...runTalk(at, tg, o.over) }
}
async function greeted(o: Parameters<typeof setup>[0] = {}) {
  const w = setup(o)
  w.talk.begin()
  await until(() => w.tg.seen.some(m => m.rows != null))
  return w
}
const texts = (tg: ReturnType<typeof fakeTelegram>) => tg.seen.filter(m => !m.removesField).map(m => m.text)
const labels = (m: { rows?: { text: string }[][] }) => m.rows!.map(r => r.map(b => b.text))
const logLines = (w: { at: { home: string } }) => readFileSync(logPathOf(w.at.home), 'utf8').trim().split('\n')
const events = (w: { at: { home: string } }) => logLines(w).map(l => l.match(/event=(\S+)/)![1])
const archiveLine = (at: { data: string }, row: Record<string, unknown>) => {
  const dir = join(at.data, 'state', 'tg-archive', OWNER)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '2026-12.jsonl'), JSON.stringify(row) + '\n', { flag: 'a' })
}

describe('who gets it (AC6)', () => {
  test('a new install: active, and the state file is there before anything is sent', () => {
    const w = setup()
    expect(w.talk.active()).toBe(true)
    expect(existsSync(statePathOf(w.at.home))).toBe(true)
    expect(w.tg.seen).toEqual([])
  })
  test.each([
    ['a line of his in the archive', (at: any) => archiveLine(at, { msg_id: 1, kind: 'text', text: 'x' })],
    ['a line of ours in the archive', (at: any) => {
      mkdirSync(join(at.data, 'state', 'tg-archive', OWNER), { recursive: true })
      writeFileSync(join(at.data, 'state', 'tg-archive', OWNER, '2026-12.out.jsonl'), '{}\n')
    }],
    ['a user-profile card', (at: any) => {
      mkdirSync(join(at.data, 'memory', 'cards'), { recursive: true })
      writeFileSync(join(at.data, 'memory', 'cards', 'user-profile.md'), 'x')
    }],
    ['a finished script', (at: any) => {
      mkdirSync(join(at.data, 'state', 'onboarding'), { recursive: true })
      writeFileSync(statePathOf(at.home), JSON.stringify({ version: 1, step: 'done' }))
    }],
  ])('%s → silent for good, nothing written, his message untouched', async (_n, before) => {
    const w = setup({ before })
    expect(w.talk.active()).toBe(false)
    const had = existsSync(statePathOf(w.at.home)) ? readFileSync(statePathOf(w.at.home), 'utf8') : null
    w.talk.begin()
    expect(await w.say('hi')).toBeNull()
    await new Promise(r => setTimeout(r, 40))
    expect(w.tg.seen).toEqual([])
    expect(w.tg.calls).toEqual([])
    expect(existsSync(statePathOf(w.at.home)) ? readFileSync(statePathOf(w.at.home), 'utf8') : null).toBe(had)
    expect(existsSync(logPathOf(w.at.home))).toBe(false)
  })
  test.each(['before-it', 'no-mark', 'lost-tag', 'no-git'] as Made[])('made before the first talk (%s), archive empty, no card → silent for good, one log line', async made => {
    const w = setup({ made })
    expect(w.talk.active()).toBe(false)
    expect(isNew(w.at.home, OWNER)).toBe(false)
    w.talk.begin()
    expect(await w.say('/start')).toBeNull()
    expect(await w.say('hi')).toBeNull()
    await new Promise(r => setTimeout(r, 40))
    expect([w.tg.seen, w.tg.calls, w.errors]).toEqual([[], [], []])
    expect(existsSync(statePathOf(w.at.home))).toBe(false) // no file → the agent leads (skill user-onboarding)
    expect(readFileSync(logPathOf(w.at.home), 'utf8').trim().split('\n').map(l => l.match(/event=(\S+)/)![1])).toEqual(['made-before-first-talk'])
  })
  test('made with it, then moved to a later release before its person came → still new', () => {
    expect(setup({ made: 'with-it-moved' }).talk.active()).toBe(true)
  })
  test("a client's clone belongs to another user: git still answers", () => {
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1' // git's own switch for its «dubious ownership» refusal
    try {
      expect(setup().talk.active()).toBe(true)
    } finally {
      delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER
    }
  })
  test('no data file → off without a word; a broken one → off with one line', () => {
    const none = setup({ before: at => rmSync(join(at.home, 'Workspace/ClaudeProjects/sam-core/.claude/skills/user-onboarding', DATA_NAME)) })
    expect([none.talk.active(), none.errors.length]).toEqual([false, 0])
    for (const data of ['{', JSON.stringify({ ...DATA, order: ['S1', 'nope'] }), JSON.stringify({ ...DATA, words: {} })]) {
      const w = setup({ data })
      expect([w.talk.active(), w.errors.length]).toEqual([false, 1])
    }
  })
  test('an archive that cannot be read is «not new»', () => {
    const w = setup({ before: at => {
      mkdirSync(join(at.data, 'state', 'tg-archive'), { recursive: true })
      writeFileSync(join(at.data, 'state', 'tg-archive', OWNER), 'a file where the folder should be')
    } })
    expect(isNew(w.at.home, OWNER)).toBe(false)
    expect(w.talk.active()).toBe(false)
  })
})

describe('the greeting (AC2, AC3)', () => {
  test('comes by itself when Telegram first allows it, one row of buttons, in one message with its picture', async () => {
    const w = setup()
    w.tg.allowed = false
    w.talk.begin()
    await until(() => w.tg.calls.filter(c => c === 'sendChatAction').length > 3)
    expect(w.tg.seen).toEqual([])
    w.tg.allowed = true
    const t0 = Date.now()
    await until(() => w.tg.seen.length > 0)
    expect(Date.now() - t0).toBeLessThan(500)
    expect(w.tg.seen).toHaveLength(1)
    expect(w.tg.seen[0]).toMatchObject({ text: 'Hi. Name?', picture: 'p.png' })
    expect(labels(w.tg.seen[0])).toEqual([['Maya', 'Another', 'Skip']])
  })
  test('/start late, twice, or together with the probe → still one greeting, and it is no answer', async () => {
    const w = setup()
    w.tg.allowed = false
    w.talk.begin()
    w.tg.allowed = true
    const r = await Promise.all([w.say('/start'), w.say('/start abc'), w.say('/start')])
    await new Promise(x => setTimeout(x, 50))
    expect(await w.say('/start')).toEqual({ consumed: true })
    expect(r).toEqual([{ consumed: true }, { consumed: true }, { consumed: true }])
    expect(texts(w.tg)).toEqual(['Hi. Name?'])
    expect(w.state().step).toBe('S1')
  })
  test('the call passes but the greeting is refused → the probe goes on until it lands', async () => {
    const w = setup()
    w.tg.failSends = [refusal(403, 'Forbidden: bot was blocked by the user'), refusal(403, 'Forbidden: bot was blocked by the user')]
    w.talk.begin()
    await until(() => w.tg.seen.length > 0)
    expect(texts(w.tg)).toEqual(['Hi. Name?'])
  })
  test('no picture file, or a refused picture → the same words and buttons without it', async () => {
    const missing = await greeted({ lang: 'ru' })
    await until(() => events(missing).includes('avatar-nudge'))
    expect(missing.tg.seen[0].text).toBe('ру Hi. Name?')
    expect(events(missing).filter(e => e.startsWith('picture'))).toEqual(['picture-missing'])
    const refused = setup()
    refused.tg.failPhotos = [refusal(400, 'Bad Request: PHOTO_INVALID_DIMENSIONS')]
    const hanging = setup({ over: { pictureLimitMs: 150 } })
    hanging.tg.slow.sendPhoto = Infinity
    for (const w of [refused, hanging]) {
      w.talk.begin()
      await until(() => w.tg.seen.length > 0)
      expect(labels(w.tg.seen[0])).toEqual([['Maya', 'Another', 'Skip']])
      await w.press('tg')
      expect(w.last().text).toContain('Where?') // the talk went on
      expect(texts(w.tg).filter(x => x === 'Hi. Name?')).toHaveLength(1)
    }
    for (const w of [missing, refused, hanging]) expect(w.tg.seen[0].picture).toBeUndefined()
    for (const w of [refused, hanging]) {
      expect(labels(w.tg.seen[0])).toEqual([['✅ Maya', 'Another', 'Skip']])
      expect(logLines(w).filter(l => l.includes('event=picture'))).toEqual([expect.stringMatching(/event=picture ms=\d+ err=(?!-)\S+/)])
    }
  })
  test('no name in Telegram → no name button', async () => {
    const w = await greeted({ name: '' })
    expect(labels(w.tg.seen[0])).toEqual([['Another', 'Skip']])
  })
  test('a task written before the greeting → greeting first, then the agent gets the message with the open step', async () => {
    const w = setup()
    w.tg.allowed = false
    w.talk.begin()
    w.tg.allowed = true
    expect(await w.say('найди мне стоматолога на завтра')).toEqual({ meta: { first_talk_step: 'S1' } })
    expect(texts(w.tg)).toEqual(['Hi. Name?'])
  })
})

// Spec sam-data dev/analysis/2026-12-24-onboarding-walk-fixes-spec.md §3, P.
describe('a fast greeting with his face', () => {
  const law = (person: string) => (at: { data: string }) => writeFileSync(join(at.data, 'laws.md'), `# Personal laws\n\n- **Person:** ${person}\n- **Your name:** Sam.\n`)

  test('AC-P2: the name comes from laws.md, Telegram is not asked, his /start does not change it', async () => {
    const w = await greeted({ before: law('Mary Ann') })
    expect(labels(w.tg.seen[0])[0][0]).toBe('Mary Ann')
    expect(w.tg.calls).not.toContain('getChat')
    const first = setup({ before: law('Mary Ann') })
    await first.say('/start')
    expect(labels(first.tg.seen[0])[0][0]).toBe('Mary Ann')
    expect(readFileSync(logPathOf(w.at.home), 'utf8')).not.toContain('Mary')
  })
  test.each([
    ['missing file', () => {}],
    ['no line', (at: any) => writeFileSync(join(at.data, 'laws.md'), '# Personal laws\n')],
    ['empty line', law('')],
    ['a folder in its place', (at: any) => mkdirSync(join(at.data, 'laws.md'))],
    ['Friend', law('Friend')],
    ['the template', law("<person's name>")],
  ])('AC-P2: %s → Telegram is asked as before', async (_n, before) => {
    const w = await greeted({ before })
    expect(personName(w.at.home)).toBeUndefined()
    expect(w.tg.calls.filter(c => c === 'getChat')).toHaveLength(1)
    expect(labels(w.tg.seen[0])[0][0]).toBe('Maya')
  })

  test.each([[400, 'Bad Request: chat not found'], [403, "Forbidden: bot can't initiate conversation with a user"]])('AC-P3: refused with %s, then allowed → greeted, no line per refusal', async (code, why) => {
    const w = setup({ over: { probeEveryMs: undefined } }) // the real pause
    w.tg.allowed = false
    w.tg.refuse = () => refusal(code, why)
    w.talk.begin()
    await until(() => w.tg.calls.filter(c => c === 'sendChatAction').length >= 2)
    w.tg.allowed = true
    const t0 = Date.now()
    await until(() => w.tg.seen.length > 0)
    expect(Date.now() - t0).toBeLessThan(1500)
    await until(() => events(w).includes('sent'))
    expect(events(w)).toEqual(['probe-start', 'allowed', 'avatar-nudge', 'picture', 'sent'])
  })

  test.each(['en', 'ru', 'id'])('AC-P6, owner tg 66271 (%s): the commands set and deleted, then ONE message with picture, words and buttons; never edited after', async lang => {
    const w = setup({ lang, data: { ...DATA, screens: { ...DATA.screens, S1: { ...DATA.screens.S1, picture: { en: 'assets/p.png', ru: 'assets/p.png', id: 'assets/p.png' } } } } })
    w.tg.slow.sendPhoto = 100
    w.talk.begin()
    await until(() => w.tg.calls.includes('sendPhoto'))
    expect(w.tg.seen).toEqual([]) // no text ahead of its picture
    await until(() => w.tg.seen.length > 0)
    const first = structuredClone(w.tg.seen[0])
    expect(first).toMatchObject({ text: DATA.screens.S1.messages[0][lang as 'en'], picture: 'p.png', rows: expect.any(Array) })
    await new Promise(r => setTimeout(r, 60))
    expect(w.tg.seen).toEqual([first])
    expect(w.tg.calls.filter(c => /Commands|Photo/.test(c))).toEqual(['setMyCommands', 'deleteMyCommands', 'sendPhoto'])
    expect(w.tg.commands).toBeUndefined()
    expect(logLines(w).filter(l => /event=(avatar-nudge|picture) ms=\d+ err=-$/.test(l))).toHaveLength(2)
  })
  test.each(['set', 'delete'] as const)('AC-P6: %s of the command refused → one line, the greeting and the talk go on', async which => {
    const w = setup()
    w.tg.failCommands[which] = refusal(400, 'Bad Request')
    w.talk.begin()
    await until(() => w.tg.seen[0]?.picture != null)
    expect(w.tg.calls.filter(c => /Commands/.test(c))).toEqual(['setMyCommands', 'deleteMyCommands'])
    expect(logLines(w).filter(l => l.includes('event=avatar-nudge'))).toEqual([expect.stringMatching(/err=(?!-)\S+/)])
    await w.press('tg')
    expect(w.last().text).toContain('Where?')
  })

  test('the name he gave stands in the state with its time, typed or spoken; the Telegram name or none → no such line; a restart greets by it', async () => {
    const t0 = Date.now()
    for (const [kind, over] of [['text', {}], ['voice', { kind: 'voice', transcribed: true }]] as const) {
      const w = await greeted()
      await w.press('other')
      await w.say('меня зовут Артём', over)
      expect(w.state().name).toEqual({ text: 'Артём', at: expect.any(String) })
      expect(Date.parse(w.state().name!.at)).toBeGreaterThanOrEqual(t0)
      const tg = fakeTelegram()
      const again = runTalk(w.at, tg)
      again.talk.begin()
      await new Promise(r => setTimeout(r, 30))
      await answerUntil(again, { S4: ['say:Skip'], S5: ['next'] }, 'S6')
      expect([kind, tg.seen.at(-1)!.text]).toEqual([kind, 'Артём, pick.'])
    }
    for (const key of ['tg', 'skip']) {
      const w = await greeted()
      await w.press(key)
      expect(w.state().name).toBeUndefined()
    }
  })
  test('AC-P7: a restart in the middle makes none of the new calls', async () => {
    const w = await greeted()
    await until(() => w.tg.seen[0].picture != null)
    await w.press('tg')
    const tg = fakeTelegram()
    const again = runTalk(w.at, tg)
    again.talk.begin()
    await again.say('Skip')
    expect(tg.calls.filter(c => /Commands|Photo/.test(c))).toEqual([])
  })
})

describe('buttons (AC4)', () => {
  test('the whole way: order, marks, the location keyboard goes, one event with every answer', async () => {
    const w = await greeted()
    await w.press('tg')
    expect(labels(w.tg.seen[0])).toEqual([['✅ Maya', 'Another', 'Skip']])
    expect(texts(w.tg).slice(1)).toEqual(['Nice, Maya!', 'tip 1', 'tip 2', '#-- About\nWhere?'])
    expect(w.last()).toMatchObject({ field: true, bold: 'About', rows: [[{ text: '📍 Send location', location: true }, { text: 'Skip' }]] })
    await w.say('(location: 1, 2)', { kind: 'location', msgId: 7 })
    expect(w.tg.seen.filter(m => m.removesField).map(m => m.deleted)).toEqual([true])
    expect(w.last().text).toBe('##- About\nLive here?')
    await w.press('trip')
    expect(w.last().text).toBe('### About\nUntil?')
    await w.press('week')
    await w.press('home')
    expect(labels(w.last())).toEqual([['✓ Home', 'Work'], ['✨ All'], ['Next']]) // a tick stands in place of the icon
    await w.press('home')
    expect(labels(w.last())).toEqual([['🏠 Home', 'Work'], ['✨ All'], ['Next']])
    await w.press('all')
    expect(labels(w.last())).toEqual([['✓ Home', '✓ Work'], ['✓ All'], ['Next']])
    await w.press('home')
    expect(labels(w.last())).toEqual([['🏠 Home', '✓ Work'], ['✨ All'], ['Next']])
    const areas = w.last()
    await w.press('next')
    expect(labels(areas)).toEqual([['🏠 Home', '✓ Work'], ['✨ All'], ['✅ Next']])
    expect(w.last().text).toBe('Maya, pick.')
    await w.press('cleaner')
    expect(w.last().text).toBe('WhatsApp?')
    expect(w.events).toEqual([])
    await w.press('connect')
    expect(w.events.length).toBe(1)
    expect(w.events[0].meta).toEqual({ event: 'first_talk', first_talk: 'done', ts: w.state().done_at! })
    for (const part of ['name from Telegram «Maya»', '(msg 7)', 'S4a: trip', 'S4b: week', 'S5: work |', 'S6: cleaner', 'needs whatsapp', 'S6a: connect', statePathOf(w.at.home)]) expect(w.events[0].content).toContain(part)
    expect(w.talk.active()).toBe(false)
    expect(await w.say('hi')).toBeNull()
  })
  test('«Next» with nothing ticked goes on; WhatsApp linked → its screen is not shown', async () => {
    const w = await greeted({ config: { whatsapp_accounts: [{ id: 'x' }] } })
    await w.press('skip')
    expect(texts(w.tg)[1]).toBe('Nice!')
    await w.say('Skip')
    expect(w.last().text).toBe('Areas?') // Skip at «where» → neither «live here» nor «until when»
    await w.press('next')
    expect(w.last().text).toBe('Pick.')
    await w.press('cleaner')
    expect(w.events.length).toBe(1)
    expect(w.events[0].content).toContain('S5: nothing ticked')
    expect(w.events[0].content).toContain('S6a: not asked')
  })
  test('Skip on the first task → the closing words, then the event', async () => {
    const w = await greeted()
    for (const k of ['skip']) await w.press(k)
    await w.say('skip')
    await w.press('next')
    await w.press('skip', { step: 'S6' })
    expect(w.last().text).toBe('Any time')
    expect(w.events.length).toBe(1)
  })
  test('«another name»: its words as a message, the question stays open for his next message', async () => {
    const w = await greeted()
    await w.press('other')
    expect([w.toasts, w.last().text, w.last().rows]).toEqual([[undefined], 'Write it', undefined])
    expect(w.state().step).toBe('S1')
    await w.say('Bob')
    expect(texts(w.tg)[2]).toBe('Nice, Bob!')
  })
  test('a press of an answered question, a double press, a foreign key change nothing', async () => {
    const w = await greeted()
    await Promise.all([w.press('tg'), w.press('tg')])
    const n = w.tg.seen.length
    await w.press('skip', { step: 'S1' })
    await w.press('nope', { step: 'S4' })
    expect(w.tg.seen.length).toBe(n)
    expect(w.state().answers).toEqual({ S1: { key: 'tg' } })
    expect(await w.talk.onPress({ data: 'yn:y', fromId: OWNER }, async () => {})).toBe(false)
  })
})

describe('typed and spoken answers (AC5)', () => {
  test.each([
    ['Аня', 'Аня'], ['меня зовут аня', 'Аня'], ['Привет! Я Аня.', 'Аня'], ["Hi, I'm Mary Ann", 'Mary Ann'], ['Arr', 'Arr'], ['Яна', 'Яна'],
    ['найди уборщицу', undefined], ['это безопасно?', undefined], ['я живу на Бали уже год', undefined], ['Я', undefined], ['привет', undefined], ['call +62 812', undefined],
    ['Sam', 'Sam'], ["Hi Sam, I'm Bob", 'Bob'], ['Bob, hi Sam!', 'Bob'], ['Mr. Smith', 'Mr. Smith'], ['Bob, find a cleaner', undefined],
    ['Не хочу', null], ["ok, I'd rather not say", null], ['не хочу, привет', null], ['Не хочу. Найди такси', undefined], ['не хочу?', undefined],
  ])('name from «%s» → %s', (said, want) => {
    expect(nameFrom(said, { ...DATA.words, lead_in: [...DATA.words.lead_in, 'это'] })).toBe(want as never)
  })
  test('name by text and by voice; the first question comes within the same turn', async () => {
    const w = await greeted()
    expect(await w.say('Аня')).toEqual({ consumed: true })
    expect(texts(w.tg)[1]).toBe('Nice, Аня!')
    expect(w.last().text).toContain('Where?')
    const v = await greeted()
    expect(await v.say('меня зовут Аня', { kind: 'voice', transcribed: true })).toEqual({ consumed: true })
    expect(texts(v.tg)[1]).toBe('Nice, Аня!')
    const lost = await greeted()
    expect(await lost.say('(voice message)', { kind: 'voice' })).toEqual({ meta: { first_talk_step: 'S1' } })
  })
  test('«привет» at the name → asked once more, then on without a name', async () => {
    const w = await greeted()
    expect(await w.say('Привет!')).toEqual({ consumed: true })
    expect(w.last()).toMatchObject({ text: 'Name?' })
    expect(labels(w.last())).toEqual([['Maya', 'Another', 'Skip']])
    await w.say('ок')
    expect(texts(w.tg)[2]).toBe('Nice!')
  })
  test('an address at «where» is the place; a question there → the agent, then the question once more', async () => {
    const w = await greeted()
    await w.press('skip')
    expect(await w.say('а зачем тебе это?')).toEqual({ meta: { first_talk_step: 'S4' } })
    const n = w.tg.seen.length
    await new Promise(r => setTimeout(r, 60))
    expect(w.tg.seen.length).toBe(n) // not before the agent has answered
    w.talk.onAgentReply('999')
    w.talk.onAgentReply(OWNER)
    w.talk.onAgentReply(OWNER)
    await until(() => w.tg.seen.length > n)
    await new Promise(r => setTimeout(r, 60))
    expect(w.tg.seen.length).toBe(n + 1)
    expect(w.last()).toMatchObject({ text: '#-- About\nWhere?', field: true })
    w.talk.onAgentReply(OWNER)
    await new Promise(r => setTimeout(r, 60))
    expect(w.tg.seen.length).toBe(n + 1)
    expect(await w.say('Jl. Raya Ubud 5')).toEqual({ consumed: true })
    expect(w.last().text).toContain('Live here?')
  })
  test.each([['S5', 0], ['S6', 1]])('his own task at %s ends the script: his message itself carries the hand-over, no second event', async (step, more) => {
    const w = await greeted()
    await w.say('Аня')
    await w.say('Skip')
    await w.press('home')
    if (more) await w.press('next')
    if (more) await w.press('own')
    const r = await w.say('Можешь найти врача?', { msgId: 77 })
    expect(r).toMatchObject({ meta: { first_talk: 'done', first_talk_state: statePathOf(w.at.home) } })
    const a = (r as { meta: Record<string, string> }).meta.first_talk_answers
    expect(a).toContain('«Аня»')
    expect(a).toContain('home')
    expect(a).toContain(`${step}: his own task (msg 77)`)
    expect(a).not.toContain(';')
    expect(w.events).toEqual([])
    expect(w.state().step).toBe('done')
  })
  test('«пауза» is no name, place or task: the agent, and no repeat until he says «продолжим»', async () => {
    const w = await greeted()
    expect(await w.say('Пауза')).toEqual({ meta: { first_talk_step: 'S1' } })
    w.talk.onAgentReply(OWNER)
    await new Promise(r => setTimeout(r, 60))
    expect(w.tg.seen.length).toBe(1)
    expect(await w.say('продолжим')).toEqual({ consumed: true })
    expect(w.last().text).toBe('Name?')
  })
  test('a photo or a forward goes to the agent with the open step', async () => {
    const w = await greeted()
    expect(await w.say('(photo)', { kind: 'photo' })).toEqual({ meta: { first_talk_step: 'S1' } })
    expect(await w.say('Аня', { forwarded: true })).toEqual({ meta: { first_talk_step: 'S1' } })
  })
})

describe('restart and failures', () => {
  test('a restart in the middle: same question, the name from the archive, old buttons valid, no second greeting', async () => {
    const w = await greeted()
    await w.say('меня зовут аня', { msgId: 5 })
    archiveLine(w.at, { ts: 'x', msg_id: 5, kind: 'text', text: 'меня зовут аня' })
    await w.say('Skip')
    const tg = fakeTelegram()
    tg.nextId = 900
    const again = runTalk(w.at, tg)
    again.talk.begin()
    await new Promise(r => setTimeout(r, 40))
    expect(tg.seen).toEqual([]) // the question is open already
    await again.press('next', { step: 'S5' })
    expect(tg.seen.map(m => m.text)).toEqual(['Аня, pick.'])
  })
  test('a restart between two messages goes on from the next one', async () => {
    const w = await greeted({ before: at => {
      mkdirSync(join(at.data, 'state', 'onboarding'), { recursive: true })
      writeFileSync(statePathOf(at.home), JSON.stringify({ version: 1, step: 'S1b', part: 1, answers: { S1: { key: 'tg' } }, messages: { S1: [1] } }))
    } })
    await until(() => w.last()?.field === true)
    expect(texts(w.tg)).toEqual(['tip 2', '#-- About\nWhere?'])
  })
  test('a reset state file ({"version":1,"step":"S1"}) plays it again on an install that already has an archive', async () => {
    const w = await greeted({ before: at => {
      archiveLine(at, { msg_id: 1 })
      mkdirSync(join(at.data, 'state', 'onboarding'), { recursive: true })
      writeFileSync(statePathOf(at.home), '{"version":1,"step":"S1"}')
    } })
    expect(texts(w.tg)).toEqual(['Hi. Name?'])
  })
  test('429, 500 and a lost connection are retried in place; nothing is lost or sent twice', async () => {
    const w = await greeted()
    w.tg.failSends = [refusal(500, 'Internal'), Object.assign(new Error('reset'), { code: 'ECONNRESET' })]
    await w.press('tg')
    expect(texts(w.tg)).toEqual(['Hi. Name?', 'Nice, Maya!', 'tip 1', 'tip 2', '#-- About\nWhere?'])
  })
  test('he blocked the bot in the middle → the place is kept, his next message brings it on', async () => {
    const w = await greeted()
    w.tg.failSends = [refusal(403, 'Forbidden: bot was blocked by the user')]
    await w.press('tg')
    expect(w.state()).toMatchObject({ step: 'S2', open: false })
    expect(await w.say('ну что там?')).toEqual({ meta: { first_talk_step: 'S4' } })
    expect(w.last().text).toContain('Where?')
  })
})

describe('strangers (AC7)', () => {
  test("another person's press, text and location, a co-owner's, and a group: nothing moves", async () => {
    const w = await greeted()
    const before = JSON.stringify(w.state())
    for (const p of [{ fromId: '222' }, { chatId: '-100', chatType: 'supergroup' }, { fromId: '222', chatId: OWNER }]) expect(await w.press('tg', p)).toBe(true)
    expect(await w.say('Боб', { fromId: '222', chatId: '222' })).toBeNull()
    expect(await w.say('(location: 1, 2)', { fromId: '222', chatId: '222', kind: 'location' })).toBeNull()
    expect(await w.say('Боб', { chatId: '-100', private: false })).toBeNull()
    expect(JSON.stringify(w.state())).toBe(before)
    expect(w.tg.seen.length).toBe(1)
  })
})

describe('what is kept', () => {
  test('the state holds the name he gave and nothing else of his words, the log nothing at all', async () => {
    const w = await greeted()
    await w.say('Аня')
    await w.say('Jl. Raya Ubud 5')
    const { name, ...rest } = w.state()
    expect(name?.text).toBe('Аня')
    const log = readFileSync(logPathOf(w.at.home), 'utf8')
    for (const s of ['Аня', 'Ubud', 'Maya']) expect(JSON.stringify(rest) + log).not.toContain(s)
    expect(log).toMatch(/step=S1 event=sent ms=\d+ err=-/)
  })
})

test('waitForToken: a half-written value is not taken', async () => {
  const reads = [undefined, '1:ab', '1:abcdef', '1:abcdef']
  expect(await waitForToken(() => reads.shift(), 1)).toBe('1:abcdef')
})
