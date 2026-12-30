/**
 * The first talk in the real server.ts (spec sam-data dev/analysis/2026-12-22-onboarding-v5-live-fix-spec.md §3 AC2,
 * AC3, AC5–AC8): the server process against a fake Bot API (preload; no network, no real token), started WITHOUT a token.
 *
 * STATE ISOLATION: HOME and TELEGRAM_STATE_DIR are fresh mkdtemp dirs; the token file is written there only.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { DATA_NAME, DATA_NAME_V6, logPathOf } from './first-talk'
import { OWNER, fakeInstall, until, type Made } from './first-talk.fake'
import { coreDirOf } from './yes-no'

const t = (s: string) => ({ en: s, ru: s, id: s })
const DATA = {
  version: 1,
  order: ['S1', 'S2', 'S4', 'S6'],
  progress: { filled: '#', empty: '-', of: 3, label: t('About') },
  screens: {
    S1: { messages: [t('Hi. Name?')], typed: 'name', rows: [['tg', 'skip']], buttons: { tg: { label: 'telegram-name' }, skip: { label: t('Skip') } } },
    S2: { messages: [t('Nice, [name]!')] },
    S4: { messages: [t('Where?')], typed: 'place', keyboard: 'under-the-field', rows: [['location', 'skip']], buttons: { location: { label: t('Send'), location: true }, skip: { label: t('Skip') } } },
    S6: { messages: [t('Pick.')], typed: 'task', rows: [['rent']], buttons: { rent: { label: t('Rent') } } },
  },
  words: { not_an_answer: ['hi'], bot_name: [], no_name: [], pause: [], lead_in: [], task_starts: [] },
}
const FRIEND = 222222222
const cleanup: (() => void)[] = []
afterAll(() => { for (const c of cleanup.splice(0)) c() })

/** `voice`: every transcription says these words; Telegram hands a `late…` file over on the second ask, the plugin's
 * first re-fetch (2 min) comes after 2.5 s, and a `slow…` file takes 5 s. */
function start(o: { token?: boolean; old?: boolean; data?: boolean; made?: Made; slowStartMs?: number; picture?: boolean; v6?: unknown; voice?: string } = {}) {
  const data = o.picture ? { ...DATA, screens: { ...DATA.screens, S1: { ...DATA.screens.S1, picture: t('assets/p.png') } } } : DATA
  const at = fakeInstall(o.data === false ? {} : { [DATA_NAME]: JSON.stringify(data), ...(o.v6 ? { [DATA_NAME_V6]: JSON.stringify(o.v6) } : {}), 'assets/p.png': 'png' }, 'en', {}, o.made)
  const updates = join(at.home, 'updates.jsonl')
  const callsLog = join(at.home, 'calls.jsonl')
  const allowed = join(at.home, 'allowed')
  writeFileSync(updates, '')
  writeFileSync(callsLog, '')
  writeFileSync(join(at.stateDir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [OWNER, String(FRIEND)], groups: {}, pending: {} }))
  if (o.old) {
    const dir = join(at.data, 'state', 'tg-archive', OWNER)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '2026-11.jsonl'), '{"msg_id":1}\n')
  }
  const envFile = join(at.stateDir, '.env')
  const giveToken = () => writeFileSync(envFile, 'TELEGRAM_BOT_TOKEN=1:test\n')
  if (o.token) giveToken()
  const stub = join(at.home, 'transcribe.sh')
  if (o.voice) writeFileSync(stub, `#!/bin/sh\necho '${o.voice}'\n`, { mode: 0o755 })
  const preload = join(at.home, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync, existsSync, readFileSync } from 'fs'
let next = 900, served = 0
const asked = new Set<string>()
if (${!!o.voice}) {
  const real = globalThis.setTimeout
  globalThis.setTimeout = ((fn: any, ms?: number, ...a: any[]) => real(fn, ms != null && ms > 110_000 && ms <= 120_000 ? 2500 : ms, ...a)) as any
}
const fake = async (url: any, init?: any) => {
  const u = String(url), method = u.split('/').pop()!
  if (u.includes('/file/bot')) return new Response('BYTES')
  let p: any = {}
  if (typeof (init?.body ?? '') === 'string') try { p = JSON.parse(init?.body ?? '{}') } catch {}
  else { // a file goes up as a form
    let form = ''
    for await (const c of init.body) form += Buffer.from(c).toString('utf8')
    for (const m of form.matchAll(/name="(\\w+)"\\r\\n\\r\\n([^]*?)\\r\\n--/g)) p[m[1]] = m[2]
  }
  if (method !== 'getUpdates') appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ at: Date.now(), url: u, method, ...p }) + '\\n')
  const no = (error_code: number, description: string) => new Response(JSON.stringify({ ok: false, error_code, description }), { status: error_code })
  if (!u.includes('/bot1:test/')) return no(404, 'Not Found')
  if (method === 'getMe' || method === 'deleteWebhook') await new Promise(r => setTimeout(r, ${o.slowStartMs ?? 0}))
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getFile') {
    if (p.file_id.startsWith('late') && !asked.has(p.file_id)) { asked.add(p.file_id); return no(504, 'Gateway Timeout') }
    if (p.file_id.startsWith('slow')) await new Promise(r => setTimeout(r, 5000))
    result = { file_id: p.file_id, file_unique_id: 'u' + p.file_id, file_size: 5, file_path: 'files/' + p.file_id }
  }
  else if (method === 'getUpdates') {
    for (let i = 0; i < 20; i++) {
      const all = readFileSync(${JSON.stringify(updates)}, 'utf8').split('\\n').filter(Boolean)
      if (all.length > served) { result = all.slice(served).map(l => JSON.parse(l)); served = all.length; break }
      result = []
      await new Promise(r => setTimeout(r, 15))
    }
  } else if (method === 'getChat') result = { id: Number(p.chat_id), type: 'private', first_name: 'Maya' }
  else if (method === 'sendChatAction' || method.startsWith('send')) {
    if (!existsSync(${JSON.stringify(allowed)})) return no(400, 'Bad Request: chat not found')
    if (method !== 'sendChatAction') result = { message_id: next++, date: 1, chat: { id: Number(p.chat_id), type: 'private' }, ...(p.caption ? { caption: p.caption, photo: [{ file_id: 'pic', file_unique_id: 'pic' }] } : { text: p.text }) }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  const child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: at.home, TELEGRAM_STATE_DIR: at.stateDir, ...(o.voice ? { SAM_TRANSCRIBE_CMD: stub } : {}) },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  const out: any[] = []
  void (async () => {
    let buf = ''
    const dec = new TextDecoder()
    for await (const c of child.stdout as any) {
      buf += dec.decode(c, { stream: true })
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        try { out.push(JSON.parse(buf.slice(0, i))) } catch {}
        buf = buf.slice(i + 1)
      }
    }
  })()
  cleanup.push(() => { child.kill(); rmSync(at.home, { recursive: true, force: true }) })
  let id = 10
  const rpc = async (method: string, params: unknown) => {
    const n = 5000 + id++
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
    child.stdin.flush()
    await until(() => out.some(m => m.id === n), 5000)
    return out.find(m => m.id === n)
  }
  return {
    ...at, child, giveToken, rpc,
    allow: () => writeFileSync(allowed, ''),
    say: (extra: Record<string, unknown>, from: number = Number(OWNER)) => {
      const n = id++ + (o.v6 ? 5000 : 0) // Telegram's ids grow over both sides: his message under a question has a higher one
      appendFileSync(updates, JSON.stringify({ update_id: n, message: { message_id: n, date: Math.floor(Date.now() / 1000), chat: { id: from, type: 'private' }, from: { id: from, is_bot: false, first_name: 'Maya' }, ...extra } }) + '\n')
      return String(n)
    },
    press: (data: string, messageId: number, from: number = Number(OWNER), reply_markup?: unknown) =>
      appendFileSync(updates, JSON.stringify({ update_id: id++, callback_query: { id: 'c', chat_instance: 'i', data, from: { id: from, is_bot: false, first_name: 'x' }, message: { message_id: messageId, date: 1, chat: { id: from, type: 'private' }, text: 'q', reply_markup } } }) + '\n'),
    calls: () => readFileSync(callsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)),
    sent: () => readFileSync(callsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(c => c.method === 'sendMessage' && !c.reply_markup?.remove_keyboard && existsSync(allowed)),
    wakes: () => out.filter(m => m.method === 'notifications/claude/channel').map(m => m.params),
    log: () => readFileSync(logPathOf(at.home), 'utf8'),
  }
}

const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }

describe('a new install without a token', () => {
  test('the handshake is answered, the pid file is there, no poll.json; then token → working, allowed → greeting, answers, hand-over', async () => {
    const s = start()
    expect((await s.rpc('initialize', INIT)).result.serverInfo.name).toBe('telegram')
    expect(readFileSync(join(s.stateDir, 'bot.pid'), 'utf8')).toBe(String(s.child.pid))
    expect(existsSync(join(s.stateDir, 'poll.json'))).toBe(false) // else the core watchdog reads «never fetched» in 150 s
    await new Promise(r => setTimeout(r, 600))
    expect(s.child.exitCode).toBeNull()
    expect(s.calls()).toEqual([])
    const refused = await s.rpc('tools/call', { name: 'react', arguments: { chat_id: OWNER, message_id: '1', emoji: '👍' } })
    expect(refused.result.isError).toBe(true)

    s.giveToken()
    const t0 = Date.now()
    await until(() => s.calls().some(c => c.method === 'getMe'))
    expect(Date.now() - t0).toBeLessThan(1000)
    await until(() => s.calls().filter(c => c.method === 'sendChatAction').length >= 1)
    expect(existsSync(join(s.stateDir, 'poll.json'))).toBe(true)
    expect(s.sent()).toEqual([])

    s.allow()
    const t1 = Date.now()
    await until(() => s.sent().length === 1)
    expect(Date.now() - t1).toBeLessThan(2000)
    expect(s.sent()[0]).toMatchObject({ chat_id: OWNER, text: 'Hi. Name?', reply_markup: { inline_keyboard: [[{ text: 'Maya', callback_data: 'ft:S1:tg' }, { text: 'Skip', callback_data: 'ft:S1:skip' }]] } })

    s.say({ text: '/start' })
    s.press('ft:S1:tg', 900, FRIEND) // another allowed person's press
    s.say({ text: 'Bob' }, FRIEND) // … and his text: his own wake, as always
    await until(() => s.wakes().length === 1)
    expect(s.wakes()[0].meta.user_id).toBe(String(FRIEND))
    expect(s.wakes()[0].meta.first_talk_step).toBeUndefined()
    expect(s.sent().length).toBe(1)

    const t2 = Date.now()
    s.press('ft:S1:tg', 900)
    await until(() => s.sent().length === 3)
    expect(Date.now() - t2).toBeLessThan(1000)
    expect(s.sent().map(c => c.text)).toEqual(['Hi. Name?', 'Nice, Maya!', 'Where?'])
    expect(s.sent()[2].reply_markup.keyboard[0][0]).toEqual({ text: 'Send', request_location: true })
    expect(s.calls().find(c => c.method === 'editMessageReplyMarkup').reply_markup.inline_keyboard[0][0].text).toBe('✅ Maya')

    // A question at the place: the agent is woken with the open step; its reply brings the question back.
    const q = s.say({ text: 'why do you ask?' })
    await until(() => s.wakes().length === 2)
    expect(s.wakes()[1]).toMatchObject({ content: 'why do you ask?', meta: { chat_id: OWNER, message_id: q, first_talk_step: 'S4' } })
    await s.rpc('tools/call', { name: 'reply', arguments: { chat_id: OWNER, text: 'To find places near you.' } })
    await until(() => s.sent().length === 5, 5000)
    expect(s.sent().map(c => c.text).slice(3)).toEqual(['To find places near you.', 'Where?'])

    s.say({ location: { latitude: 1, longitude: 2 } })
    await until(() => s.sent().length === 6)
    s.press('ft:S6:rent', 905)
    await until(() => s.wakes().length === 3)
    expect(s.wakes()[2].meta).toMatchObject({ event: 'first_talk', first_talk: 'done' })
    expect(Object.keys(s.wakes()[2].meta).sort()).toEqual(['event', 'first_talk', 'ts'])
    expect(s.wakes()[2].content).toContain('(location: 1, 2)')

    // Over: his next message is an ordinary wake.
    s.say({ text: 'hi' })
    await until(() => s.wakes().length === 4)
    expect(s.wakes()[3].meta.first_talk_step).toBeUndefined()
    expect(s.log()).toMatch(/event=token-wait-start[\s\S]*event=token-wait-end ms=\d+/)
    // Both sides are in his archive (P4).
    const archive = join(s.data, 'state', 'tg-archive', OWNER)
    expect(readFileSync(join(archive, `${new Date().toISOString().slice(0, 7)}.jsonl`), 'utf8')).toContain('(location: 1, 2)')
  }, 30000)

  test('AC-P1, AC-P8: Telegram slow with getMe and deleteWebhook → greeted within 1 s of the token, once, kept once', async () => {
    const s = start({ slowStartMs: 3000, picture: true })
    await s.rpc('initialize', INIT)
    s.allow()
    s.giveToken()
    const t0 = Date.now()
    await until(() => s.calls().some(c => c.method === 'sendPhoto'), 8000)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(s.calls().map(c => c.method).filter(m => !['getMe', 'deleteWebhook', 'getChat', 'getFile'].includes(m))).toEqual(['sendChatAction', 'setMyCommands', 'deleteMyCommands', 'sendPhoto'])
    for (let i = 0; i < 3; i++) s.say({ text: '/start' })
    s.press('ft:S1:tg', 900) // taken only once polling is up, after both slow calls
    await until(() => s.sent().length === 2, 12000)
    expect(s.sent().map(c => c.text)).toEqual(['Nice, Maya!', 'Where?'])
    const dir = join(s.data, 'state', 'tg-archive', OWNER)
    const kept = readdirSync(dir).filter(n => n.endsWith('.out.jsonl')).map(n => readFileSync(join(dir, n), 'utf8')).join('').trim().split('\n').map(l => JSON.parse(l))
    expect(kept.filter(l => l.msg_id === 900)).toEqual([expect.objectContaining({ chat_id: OWNER, direction: 'out', via: 'bot', kind: 'photo', text: 'Hi. Name?' })])
  }, 30000)

  test('his own task: one wake, his message with the hand-over on it', async () => {
    const s = start({ token: true })
    s.allow()
    await until(() => s.sent().length === 1, 5000)
    s.press('ft:S1:skip', 900)
    await until(() => s.sent().length === 3)
    s.say({ text: 'Skip' })
    await until(() => s.sent().length === 4)
    const id = s.say({ text: 'find me a dentist' })
    await until(() => s.wakes().length === 1)
    expect(s.wakes()[0]).toMatchObject({ content: 'find me a dentist', meta: { message_id: id, user_id: OWNER, first_talk: 'done' } })
    expect(s.wakes()[0].meta.first_talk_answers).toContain(`S6: his own task (msg ${id})`)
    await new Promise(r => setTimeout(r, 200))
    expect(s.wakes().length).toBe(1)
  }, 20000)

  test("the agent's own `buttons` inside the script: each press goes to its own reader, the open question stays", async () => {
    const s = start({ token: true })
    s.allow()
    await until(() => s.sent().length === 1, 5000)
    s.press('ft:S1:skip', 900)
    await until(() => s.sent().length === 3)
    s.say({ text: 'why do you ask?' })
    await until(() => s.wakes().length === 1)
    mkdirSync(join(coreDirOf(s.home), 'tools'), { recursive: true })
    writeFileSync(join(coreDirOf(s.home), 'tools', 'sam_data.py'), "print('true')\n") // the switch `yes-no-buttons` is on
    const r = await s.rpc('tools/call', { name: 'reply', arguments: { chat_id: OWNER, text: 'Which one?', buttons: ['Alpha', 'Beta'] } })
    expect(r.result.content[0].text).toContain('+buttons')
    await until(() => s.sent().length === 5, 5000) // his buttons, then the plugin's question again
    const mine = s.sent()[3]
    expect(mine.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Alpha', callback_data: 'yn:1' }], [{ text: 'Beta', callback_data: 'yn:2' }]] })
    expect(s.sent()[4].text).toBe('Where?')

    s.press('yn:2', 903, Number(OWNER), mine.reply_markup)
    await until(() => s.wakes().length === 2)
    expect(s.wakes()[1].meta).toMatchObject({ event: 'reaction', reaction_added: '✅', via: 'button', reaction_label: 'Beta' })
    expect(s.sent().length).toBe(5) // the press moved nothing in the script

    s.say({ location: { latitude: 1, longitude: 2 } })
    await until(() => s.sent().length === 6)
    s.press('ft:S6:rent', 905)
    await until(() => s.wakes().length === 3)
    expect(s.wakes()[2].meta).toMatchObject({ event: 'first_talk', first_talk: 'done' })
  }, 20000)

  test('the second script: his story wakes the session with first_talk="story"; its reply, two buttons in a row, brings the next question', async () => {
    const v6 = {
      ...DATA, version: 2, only_for: [OWNER], order: ['S1', 'eat', 'S6'],
      screens: { ...DATA.screens, eat: { messages: [t('What ate your time?')], typed: 'story', late: t('Noted.'), rows: [['skip']], buttons: { skip: { label: t('Skip') } } } },
    }
    const s = start({ token: true, v6 })
    s.allow()
    await until(() => s.sent().length === 1, 5000)
    s.press('ft:S1:skip', 900)
    await until(() => s.sent().length === 2)
    const id = s.say({ photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }], caption: 'reports' })
    await until(() => s.wakes().length === 1, 8000)
    expect(s.wakes()[0]).toMatchObject({ content: 'reports', meta: { message_id: id, first_talk_step: 'eat', first_talk: 'story' } })
    mkdirSync(join(coreDirOf(s.home), 'tools'), { recursive: true })
    writeFileSync(join(coreDirOf(s.home), 'tools', 'sam_data.py'), "print('true')\n")
    const alone = await s.rpc('tools/call', { name: 'reply', arguments: { chat_id: OWNER, text: 'x', columns: 2 } })
    expect([alone.result.isError, s.sent().length]).toEqual([true, 2])
    await s.rpc('tools/call', { name: 'reply', arguments: { chat_id: OWNER, text: 'Noted: reports.', buttons: ['A', 'B', 'C'], columns: 2 } })
    await until(() => s.sent().length === 4, 6000)
    expect(s.sent().map(c => c.text).slice(2)).toEqual(['Noted: reports.', 'Pick.'])
    expect(s.sent()[2].reply_markup.inline_keyboard.map((r: { text: string }[]) => r.map(b => b.text))).toEqual([['A', 'B'], ['C']])
  }, 30000)

  /** The second script with these screens between the name and the last one, at its first question. */
  async function walk(screens: Record<string, unknown>, o: { voice?: string } = {}) {
    const v6 = { ...DATA, version: 2, only_for: [OWNER], order: ['S1', ...Object.keys(screens), 'S6'], screens: { ...DATA.screens, ...screens } }
    const s = start({ token: true, v6, ...o })
    await s.rpc('initialize', INIT)
    s.allow()
    await until(() => s.sent().length === 1, 5000)
    s.press('ft:S1:skip', 900)
    await until(() => s.sent().length === 2)
    const state = () => JSON.parse(readFileSync(join(s.data, 'state', 'onboarding', 'first-talk.json'), 'utf8'))
    return { ...s, state, reply: (reply_to?: string) => s.rpc('tools/call', { name: 'reply', arguments: { chat_id: OWNER, text: 'Noted.', ...(reply_to ? { reply_to } : {}) } }) }
  }
  const skip = { rows: [['skip']], buttons: { skip: { label: t('Skip') } } }
  const own = { messages: [t('Yours?')], typed: 'any', ...skip }
  const other = { messages: [t('Sometimes?')], typed: 'words', rows: [['other', 'skip']], buttons: { other: { label: t('Another'), type: t('Say') }, skip: { label: t('Skip') } } }
  const story = { messages: [t('Tell.')], typed: 'story', ...skip }

  test('v6, a voice Telegram hands over late is the answer at once on work, fun, «home» and «surf» after «another»; the session gets its words later', async () => {
    const s = await walk({ work: own, fun: own, home: other, surf: other }, { voice: 'I rent out bikes' })
    let messageId = 901
    for (const [i, step] of ['work', 'fun', 'home', 'surf'].entries()) {
      await until(() => s.state().step === step && s.state().open, 8000)
      if (step === 'home' || step === 'surf') {
        s.press(`ft:${step}:other`, messageId)
        await until(() => s.state().telling === true)
      }
      const id = s.say({ voice: { file_id: `late${i}`, file_unique_id: `u${i}`, duration: 1 } })
      await until(() => s.wakes().length === 2 * i + 1, 8000)
      expect(s.wakes().at(-1).meta).toMatchObject({ message_id: id, voice_pending: '1', first_talk_step: step })
      expect(s.state().answers[step]).toEqual({ msg: Number(id) })
      const after = s.state().step
      expect(after).not.toBe(step)
      await until(() => s.wakes().length === 2 * i + 2, 10000)
      expect(s.wakes().at(-1)).toMatchObject({ content: 'I rent out bikes', meta: { message_id: id, voice_late_s: expect.any(String) } })
      expect(s.state().step).toBe(after)
      messageId += 1
    }
    await until(() => s.sent().length === 8)
    expect(s.sent().map(c => c.text).slice(1)).toEqual(['Yours?', 'Yours?', 'Sometimes?', 'Say', 'Sometimes?', 'Say', 'Pick.'])
  }, 60000)

  test('v6, rich messages and a slow photo: a story on S5, answers on work and fun; the next question waits for the photo', async () => {
    const rich = (text: string) => ({ rich_message: { blocks: [{ type: 'paragraph', text }] } })
    const s = await walk({ S5: story, work: own, fun: own, listen: story })
    s.say(rich('I build a house'))
    await until(() => s.wakes().length === 1, 8000)
    expect(s.wakes()[0].meta).toMatchObject({ first_talk_step: 'S5', first_talk: 'story' })
    await s.reply()
    await until(() => s.state().step === 'work' && s.state().open, 8000)
    s.say({ rich_message: { blocks: [] } }) // nothing to read in it: no answer
    await until(() => s.wakes().length === 2, 8000)
    expect(s.wakes()[1].meta).toMatchObject({ unsupported_kind: 'rich_message', first_talk_step: 'work' })
    expect(s.state().answers.work).toBeUndefined()
    const work = s.say(rich('I rent out bikes'))
    await until(() => s.state().answers.work?.msg === Number(work) && s.state().step === 'fun' && s.state().open)
    const fun = s.say(rich('chess'))
    await until(() => s.state().answers.fun?.msg === Number(fun) && s.state().step === 'listen' && s.state().open)
    expect(s.wakes().length).toBe(2) // answers on work and fun wake nobody
    const report = s.say({ forward_origin: { type: 'hidden_user', sender_user_name: 'x', date: 1 }, ...rich('a report') })
    await until(() => s.wakes().length === 3, 8000)
    expect(s.wakes()[2].meta).toMatchObject({ first_talk_step: 'listen', first_talk: 'story', forward_origin: 'forward_hidden_user' })
    const questions = () => s.sent().filter(c => c.text === 'Pick.').length
    const photo = s.say({ photo: [{ file_id: 'slow1', file_unique_id: 's1', width: 1, height: 1 }], caption: 'the second half' })
    await new Promise(r => setTimeout(r, 300))
    await s.reply(report) // the answer to the first half, the photo still being fetched
    await until(() => s.wakes().length === 4, 10000)
    await s.reply(report) // the first half again, the photo is here now
    await new Promise(r => setTimeout(r, 3500))
    expect(questions()).toBe(0)
    await s.reply(photo)
    await until(() => questions() === 1, 8000)
  }, 60000)

  test('stdin closed while waiting → a clean exit', async () => {
    const s = start()
    await s.rpc('initialize', INIT)
    s.child.stdin.end()
    expect(await s.child.exited).toBe(0)
  }, 10000)
})

describe('an install that already talks (AC6)', () => {
  test.each([['with an archive', { old: true }], ['with a core that has no data file', { data: false }], ['with an empty archive, made before the first talk', { made: 'before-it' as const }]])('%s, no token → exits as before, with the startup-error line', async (_n, o) => {
    const s = start(o)
    expect(await s.child.exited).toBe(1)
    expect(readFileSync(join(s.stateDir, 'shutdown.log'), 'utf8')).toContain('startup-error: TELEGRAM_BOT_TOKEN not set')
    expect(existsSync(join(s.stateDir, 'bot.pid'))).toBe(false)
    expect(existsSync(join(s.data, 'state', 'onboarding'))).toBe(false)
  }, 10000)
  test.each([['with an archive', { old: true }], ['with an empty archive, made before the first talk', { made: 'before-it' as const }]])('%s, with a token: nothing is sent, his /start and «hi» wake the session as before', async (_n, o) => {
    const s = start({ token: true, ...o })
    s.allow()
    s.say({ text: '/start' })
    s.say({ text: 'hi' })
    await until(() => s.wakes().length === 2, 5000)
    expect(s.wakes().map(w => w.content)).toEqual(['/start', 'hi'])
    expect(s.wakes().some(w => Object.keys(w.meta).some(k => k.startsWith('first_talk')))).toBe(false)
    await new Promise(r => setTimeout(r, 1200))
    expect([...new Set(s.calls().map(c => c.method))].sort()).toEqual(['deleteWebhook', 'getMe']) // grammY's own start, no more
    expect(existsSync(join(s.data, 'state', 'onboarding'))).toBe(false)
  }, 15000)
})
