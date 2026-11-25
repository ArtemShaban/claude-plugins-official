/**
 * buttons-da-gotovo r1 f6 — the reply tool's `done_button` path, run for real: server.ts against a fake Bot API
 * (preload; no network, no real token), driven over MCP stdio with `tools/call reply`. Observed: the sendMessage
 * payloads and the tool results. Covers switch on (one `yn:d` button on the LAST chunk only, result «+done button»),
 * switch off (no markup, the off suffix) and every incompatible argument (an error, no send).
 *
 * STATE ISOLATION: HOME and TELEGRAM_STATE_DIR are a fresh mkdtemp dir; the switch is resolved by a tiny
 * `sam_data.py` fixture under that HOME's core path that implements only `config-get` (prints exactly true / false,
 * the contract `yesNoButtonsOn` reads) — self-contained: no neighbouring core checkout, never the live sam-data,
 * nothing skipped (buttons-da-gotovo r2 f4).
 * D-1161 adds the queue keyboard cases at the end (same harness; `queue-keyboard` absent unless a test sets it).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111111111
const OTHER = 222222222 // another allowlisted DM person — not the owner, not a co-owner
// D-1049 (spec sam-data dev/specs/2026-11-14-buttons-in-groups-spec.md AC-1 / AC-3): groups of the access list.
const G_OPEN = -1001000000001 // allowFrom empty → the owner's press counts
const G_OMIT = -1001000000002 // allowFrom names someone else only → it does not
const G_QUIET = -1001000000003 // wakeOnMention:false → it does not
const G_NONE = -1001000000009 // not in the access list
// `python3 sam_data.py config-get <key>` → the key's value from config-defaults.json beside it, as true / false.
// D-1161 fix r1: a file qk-mode beside it makes the queue-keyboard read misbehave on purpose (f3, f5, f7):
// exit3 (a nonzero exit), junk (other output), degraded (a plain false only because core ignored an override),
// hang (ignores SIGTERM and leaves a child holding its output). Absent → the normal answer.
const SAM_DATA_FIXTURE = `import json, os, signal, subprocess, sys, time
if len(sys.argv) != 3 or sys.argv[1] != "config-get":
    sys.exit(2)
here = os.path.dirname(os.path.abspath(__file__))
mode = ""
try:
    mode = open(os.path.join(here, "qk-mode")).read().strip()
except OSError:
    pass
if sys.argv[2] == "queue-keyboard" and mode:
    if mode == "exit3":
        print("boom", file=sys.stderr)
        sys.exit(3)
    if mode == "junk":
        print("maybe")
        sys.exit(0)
    if mode == "degraded":
        print("sam_data.py: settings: override 'queue-keyboard' ignored - wrong type str (must be true/false); the default applies", file=sys.stderr)
        print("false")
        sys.exit(0)
    if mode == "hang":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        subprocess.Popen(["sleep", "12"])
        time.sleep(12)
        sys.exit(0)
d = json.load(open(os.path.join(here, "config-defaults.json")))
v = d["defaults"][sys.argv[2]]["value"]
print("true" if v is True else "false")
`

let dir: string
let defaultsFile: string
let callsLog: string
let updatesFile: string
let stateDirG: string
let tmpX: string // the server's TMPDIR (r1 f4: removing it makes the settings reader throw synchronously)
let flipFile: string // r1 f8: while it exists, the fake Bot API turns queue-keyboard off on the next send
const notifications: any[] = []
let nextUpdate = 1
let child: ReturnType<typeof Bun.spawn> | null = null
let stdoutBuf = ''
let stderr = ''
const responses = new Map<number, any>()
let nextId = 10

// D-1161: `queue-keyboard` is absent from the fixture defaults unless a test sets it (absent → config-get exits 1 →
// off + one stderr line), so every older case here runs exactly as before.
let ynSwitch = true
let queueSwitch: boolean | 'absent' = 'absent'
function writeDefaults() {
  const defaults: Record<string, unknown> = { 'yes-no-buttons': { value: ynSwitch, what: 'w', why: 'w' } }
  if (queueSwitch !== 'absent') defaults['queue-keyboard'] = { value: queueSwitch, what: 'w', why: 'w' }
  writeFileSync(defaultsFile, JSON.stringify({ defaults, known_exceptions: [] }))
}
function setSwitch(on: boolean) {
  ynSwitch = on
  writeDefaults()
}
function setQueue(v: boolean | 'absent') {
  queueSwitch = v
  writeDefaults()
}

function sends(): any[] {
  return readFileSync(callsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
}

async function rpc(method: string, params: unknown): Promise<any> {
  const id = nextId++
  child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  child!.stdin!.flush?.()
  const until = Date.now() + 15000
  while (!responses.has(id)) {
    if (Date.now() > until) throw new Error(`no response to ${method} #${id}; stderr: ${stderr.slice(-2000)}`)
    await new Promise(r => setTimeout(r, 25))
  }
  return responses.get(id)
}

async function reply(args: Record<string, unknown>): Promise<{ text: string; isError: boolean; sent: any[] }> {
  const before = sends().length
  const r = await rpc('tools/call', { name: 'reply', arguments: { chat_id: String(OWNER), ...args } })
  const res = r.result ?? {}
  return { text: res.content?.[0]?.text ?? JSON.stringify(r), isError: res.isError === true, sent: sends().slice(before) }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-done-button-e2e-'))
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  // A small chunk limit, so one text becomes three chunks (last-chunk placement).
  stateDirG = stateDir
  tmpX = join(dir, 'tmpx')
  mkdirSync(tmpX, { recursive: true })
  flipFile = join(dir, 'flip-queue')
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist', allowFrom: [String(OWNER), String(OTHER)], pending: {}, textChunkLimit: 20, chunkMode: 'length',
    groups: {
      [String(G_OPEN)]: { requireMention: true, allowFrom: [] },
      [String(G_OMIT)]: { requireMention: true, allowFrom: [String(OTHER)] },
      [String(G_QUIET)]: { requireMention: true, allowFrom: [], wakeOnMention: false },
    },
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  const tools = join(dir, 'Workspace', 'ClaudeProjects', 'sam-core', 'tools')
  mkdirSync(tools, { recursive: true })
  writeFileSync(join(tools, 'sam_data.py'), SAM_DATA_FIXTURE)
  defaultsFile = join(tools, 'config-defaults.json')
  setSwitch(true)

  callsLog = join(dir, 'sends.log')
  writeFileSync(callsLog, '')
  updatesFile = join(dir, 'updates.json')
  writeFileSync(updatesFile, '[]')
  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync } from 'fs'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
const LOG = ${JSON.stringify(callsLog)}
const UPDATES = ${JSON.stringify(updatesFile)}
const FLIP = ${JSON.stringify(flipFile)}
const DEFAULTS = ${JSON.stringify(defaultsFile)}
let next = 700
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') {
    await new Promise(r => setTimeout(r, 100))
    let q: any[] = []
    try { q = JSON.parse(readFileSync(UPDATES, 'utf8')) } catch {}
    writeFileSync(UPDATES, '[]')
    result = q
  }
  else if (method === 'answerCallbackQuery' || method === 'editMessageReplyMarkup') {
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text ?? null, chat_id: payload.chat_id ?? null, reply_markup: payload.reply_markup ?? null }) + '\\n')
  }
  else if (method.startsWith('send')) {
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text, reply_markup: payload.reply_markup ?? null, parse_mode: payload.parse_mode ?? null, reply_parameters: payload.reply_parameters ?? null }) + '\\n')
    // r1 f8: the switch is turned off while this reply is in flight (after its first chunk went out).
    try { if (existsSync(FLIP)) { const d = JSON.parse(readFileSync(DEFAULTS, 'utf8')); d.defaults['queue-keyboard'].value = false; writeFileSync(DEFAULTS, JSON.stringify(d)); unlinkSync(FLIP) } } catch {}
    result = { message_id: next++, date: 1, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TMPDIR: tmpX, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  ;(async () => {
    const dec = new TextDecoder()
    for await (const c of child!.stdout as ReadableStream<Uint8Array>) {
      stdoutBuf += dec.decode(c, { stream: true })
      let i: number
      while ((i = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, i)
        stdoutBuf = stdoutBuf.slice(i + 1)
        try {
          const m = JSON.parse(line)
          if (typeof m.id === 'number') responses.set(m.id, m)
          else if (m.method === 'notifications/claude/channel') notifications.push(m.params)
        } catch {}
      }
    }
  })()
  ;(async () => {
    const dec = new TextDecoder()
    for await (const c of child!.stderr as ReadableStream<Uint8Array>) stderr += dec.decode(c, { stream: true })
  })()
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
}, 60000)

afterAll(() => {
  child?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const LONG = 'aaaaaaaaaa bbbbbbbbbb cccccccccc dddddddddd eeeeeeeeee' // > 2 × the 20-char chunk limit

describe('reply done_button — the real call path (r1 f6, self-contained r2 f4)', () => {
  test('switch on: one `yn:d` button with the label on the LAST chunk only; result «+done button»', async () => {
    setSwitch(true)
    const r = await reply({ text: LONG, done_button: 'Вошёл' })
    expect(r.isError, r.text + stderr.slice(-1000)).toBe(false)
    expect(r.text.startsWith('sent ')).toBe(true)
    expect(r.text.endsWith(' +done button')).toBe(true)
    expect(r.sent.length).toBeGreaterThanOrEqual(3)
    for (const s of r.sent.slice(0, -1)) expect(s.reply_markup).toBeNull()
    expect(r.sent[r.sent.length - 1].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Вошёл', callback_data: 'yn:d' }]] })
  })

  test('switch on, short text: the one message carries the button', async () => {
    setSwitch(true)
    const r = await reply({ text: 'зайди, скажи', done_button: 'Готово' })
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(1)
    expect(r.sent[0].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Готово', callback_data: 'yn:d' }]] })
  })

  test('switch off: no markup on any chunk; the result names it «button off, answer by text»', async () => {
    setSwitch(false)
    const r = await reply({ text: LONG, done_button: 'Готово' })
    expect(r.isError).toBe(false)
    expect(r.text.startsWith('sent ')).toBe(true)
    expect(r.text.endsWith(' — button off, answer by text')).toBe(true)
    expect(r.sent.length).toBeGreaterThanOrEqual(3)
    for (const s of r.sent) expect(s.reply_markup).toBeNull()
    setSwitch(true)
  })

  for (const [name, extra] of [
    ['yes_no', { yes_no: true }],
    ['checklist', { checklist: ['a', 'b'] }],
    ['files', { files: ['/nonexistent/x.png'] }],
    ['voice', { voice: true }],
    ['as_owner_to', { as_owner_to: '123456' }],
  ] as const) {
    test(`done_button with ${name}: an error, nothing sent`, async () => {
      const r = await reply({ text: 'сделай', done_button: 'Готово', ...extra })
      expect(r.isError).toBe(true)
      expect(r.text).toContain(name)
      expect(r.sent).toEqual([])
    })
  }

  for (const [name, label] of [['empty', ''], ['a newline', 'a\nb'], ['a form feed', 'a\u000cb'], ['33 characters', 'Г'.repeat(33)]] as const) {
    test(`done_button label ${name}: an error, nothing sent`, async () => {
      const r = await reply({ text: 'сделай', done_button: label })
      expect(r.isError).toBe(true)
      expect(r.sent).toEqual([])
    })
  }
})

// ── D-1049: buttons in an allowlisted group work exactly as in DM — the real server path ────────
describe('buttons in groups — send side (AC-3)', () => {
  for (const [kind, args, onSuffix, notHere] of [
    ['yes_no', { yes_no: true }, ' +yes/no buttons', ' — no yes/no buttons: a press would not count in this chat; the answer comes by 👍/👎 or text'],
    ['done_button', { done_button: 'Готово' }, ' +done button', ' — no button: a press would not count in this chat, answer by text'],
  ] as const) {
    for (const [name, chat, ok] of [
      ["the owner's DM", OWNER, true],
      ['an allowlisted group that lets him in', G_OPEN, true],
      ["another person's DM", OTHER, false],
      ['a wakeOnMention:false group', G_QUIET, false],
      ['an allowlisted group whose allowFrom omits him', G_OMIT, false],
    ] as const) {
      test(`${kind} into ${name} → ${ok ? 'keyboard' : 'plain + the not-here suffix'}`, async () => {
        setSwitch(true)
        const r = await reply({ chat_id: String(chat), text: 'вопрос?', ...args })
        expect(r.isError, r.text + stderr.slice(-1000)).toBe(false)
        expect(r.text.startsWith('sent ')).toBe(true)
        expect(r.sent.length).toBe(1)
        if (ok) {
          expect(r.text.endsWith(onSuffix)).toBe(true)
          expect(r.sent[0].reply_markup).not.toBeNull()
        } else {
          expect(r.text.endsWith(notHere)).toBe(true)
          expect(r.sent[0].reply_markup).toBeNull()
        }
      })
    }
  }
})

function logLines(): string[] {
  try { return readFileSync(join(stateDirG, 'buttons.log'), 'utf8').split('\n').filter(Boolean) } catch { return [] }
}
function calls(method: string): any[] {
  return sends().filter(s => s.method === method)
}

async function pressE2E(fromId: number, chat: { id: number; type: string }, data: string, keyboard: any[][]) {
  const before = { n: notifications.length, answers: calls('answerCallbackQuery').length, edits: calls('editMessageReplyMarkup').length, log: logLines().length }
  const id = nextUpdate++
  writeFileSync(updatesFile, JSON.stringify([{
    update_id: id,
    callback_query: {
      id: `q${id}`, chat_instance: 'ci', data,
      from: { id: fromId, is_bot: false, first_name: 'x', username: 'artem' },
      message: { message_id: 233, date: 1, chat, text: 'вопрос?', reply_markup: { inline_keyboard: keyboard } },
    },
  }]))
  const until = Date.now() + 10000
  while (calls('answerCallbackQuery').length === before.answers || logLines().length === before.log) {
    if (Date.now() > until) throw new Error(`press not handled; stderr: ${stderr.slice(-1500)}`)
    await new Promise(r => setTimeout(r, 25))
  }
  await new Promise(r => setTimeout(r, 50))
  return {
    notes: notifications.slice(before.n),
    answers: calls('answerCallbackQuery').slice(before.answers),
    edits: calls('editMessageReplyMarkup').slice(before.edits),
    log: logLines().slice(before.log),
  }
}

describe('buttons in groups — press through the real callback path (AC-1 yn:d, AC-4, AC-5)', () => {
  const DONE_KB = [[{ text: 'Готово', callback_data: 'yn:d' }]]
  const YN_KB = [[{ text: 'Да', callback_data: 'yn:y' }, { text: 'Нет', callback_data: 'yn:n' }]]
  const sg = (id: number) => ({ id, type: 'supergroup' })
  const dm = (id: number) => ({ id, type: 'private' })
  for (const [data, kb] of [['yn:d', DONE_KB], ['yn:y', YN_KB]] as const) {
    for (const [name, from, chat, outcome] of [
      ['owner in own DM', OWNER, dm(OWNER), 'accepted'],
      ['owner in an allowlisted group with empty allowFrom', OWNER, sg(G_OPEN), 'accepted'],
      ['another member in that group', OTHER, sg(G_OPEN), 'refused:not-owner'],
      ['owner in a group not in the access list', OWNER, sg(G_NONE), 'refused:not-here'],
      ['owner in an allowlisted group whose allowFrom omits him', OWNER, sg(G_OMIT), 'refused:not-here'],
      ['owner in a wakeOnMention:false group', OWNER, sg(G_QUIET), 'refused:not-here'],
      ["owner in another person's DM", OWNER, dm(OTHER), 'refused:not-here'],
    ] as const) {
      test(`${data}: ${name} → ${outcome}`, async () => {
        const r = await pressE2E(from, chat, data, kb as any)
        expect(r.log.length).toBe(1)
        expect(r.log[0]).toContain(` outcome=${outcome} `)
        expect(r.log[0]).not.toContain('artem')
        expect(r.answers.length).toBe(1)
        const press = r.notes.filter(n => n.meta?.via === 'button')
        if (outcome === 'accepted') {
          expect(press.length).toBe(1)
          expect(press[0].meta).toMatchObject({ event: 'reaction', chat_id: String(chat.id), message_id: '233', user_id: String(from), via: 'button' })
          expect(Object.keys(press[0].meta).sort()).toEqual(['chat_id', 'event', 'message_id', 'reaction_added', 'ts', 'user', 'user_id', 'via'])
          expect(r.edits.length).toBe(1)
          expect(r.log[0]).toContain(`chat_id=${chat.id} `)
        } else {
          expect(press).toEqual([])
          expect(r.edits).toEqual([])
          expect(r.answers[0].text).toBe('Not authorized.') // config has no user.language → en
          if (from === OTHER) expect(r.log[0]).not.toContain(String(OTHER))
        }
      })
    }
  }
})

// ── D-1161: the queue keyboard on every plain reply into the owner's DM — the real server path ──────────────
// Spec sam-data dev/analysis/2026-11-25-d1161-queue-keyboard-spec.md AC-1, AC-3, AC-4, AC-5, AC-6, AC-7.
// Fix round 1 (Codex verdict f3 f4 f5 f7 f8): the exact AC-1 matrix, degraded reads, a thrown read, a hard deadline,
// the done-button fallback and the in-flight behaviour.
describe('queue keyboard (D-1161) — plain reply into the owner DM', () => {
  const QKB = { keyboard: [[{ text: 'С нового' }, { text: 'Дальше' }]], resize_keyboard: true }
  const THREE = 'a'.repeat(50) // chunk limit 20, mode length → exactly 20 + 20 + 10
  const qkMode = () => join(dir, 'Workspace', 'ClaudeProjects', 'sam-core', 'tools', 'qk-mode')
  const setMode = (m: string | null) => (m == null ? rmSync(qkMode(), { force: true }) : writeFileSync(qkMode(), m))
  const restore = () => { setMode(null); rmSync(flipFile, { force: true }); setQueue('absent'); setSwitch(true) }
  // The stderr lines the server wrote since `from` (after a short settle: stderr arrives on its own stream).
  async function newLines(from: number): Promise<string[]> {
    await new Promise(res => setTimeout(res, 150))
    return stderr.slice(from).split('\n').filter(l => l.trim() !== '')
  }

  for (const format of ['auto', 'markdownv2'] as const) {
    for (const withReplyTo of [false, true]) {
      for (const [n, text] of [[1, 'короткий ответ'], [3, THREE]] as const) {
        test(`AC-1 switch on, format ${format}, exactly ${n} send(s)${withReplyTo ? ', reply_to' : ', no reply_to'} → the queue markup on the LAST send only`, async () => {
          setQueue(true)
          const r = await reply({ text, format, ...(withReplyTo ? { reply_to: '42' } : {}) })
          expect(r.isError, r.text + stderr.slice(-1000)).toBe(false)
          expect(r.text).toMatch(/^sent (\(id: [0-9]+\)|[0-9]+ parts \(ids: [0-9, ]+\))$/) // no suffix: the result text is unchanged (owner_log_outgoing_hook parses it)
          expect(r.sent.length).toBe(n)
          for (const s of r.sent.slice(0, -1)) expect(s.reply_markup).toBeNull()
          expect(r.sent[n - 1].reply_markup).toEqual(QKB)
          // reply_to travels on the first send only (replyToMode «first»); without it, on none.
          expect(r.sent.map(s => s.reply_parameters)).toEqual(
            withReplyTo ? r.sent.map((_, i) => (i === 0 ? { message_id: 42 } : null)) : r.sent.map(() => null),
          )
          if (format === 'markdownv2') for (const s of r.sent) expect(s.parse_mode).toBe('MarkdownV2')
          restore()
        })
      }
    }
  }

  test('AC-1 format text, 3 chunks → the queue markup on the LAST chunk only', async () => {
    setQueue(true)
    const r = await reply({ text: THREE, format: 'text' })
    expect(r.sent.length).toBe(3)
    for (const s of r.sent.slice(0, -1)) expect(s.reply_markup).toBeNull()
    expect(r.sent[2].reply_markup).toEqual(QKB)
    restore()
  })

  test('AC-3 yes_no on → only the inline Да/Нет markup', async () => {
    setQueue(true)
    const r = await reply({ text: 'вопрос?', yes_no: true })
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(1)
    expect(r.sent[0].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Yes', callback_data: 'yn:y' }, { text: 'No', callback_data: 'yn:n' }]] }) // no user.language → en
    restore()
  })

  test('AC-3 done_button on → only the inline «Готово» markup, on the last of 3 chunks; none on the others', async () => {
    setQueue(true)
    const r = await reply({ text: THREE, done_button: 'Готово' })
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(3)
    for (const s of r.sent.slice(0, -1)) expect(s.reply_markup).toBeNull()
    expect(r.sent[2].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Готово', callback_data: 'yn:d' }]] })
    restore()
  })

  test('AC-3 checklist → only its inline markup', async () => {
    setQueue(true)
    const r = await reply({ text: 'Купить', checklist: ['хлеб', 'молоко'] })
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(1)
    expect(Object.keys(r.sent[0].reply_markup)).toEqual(['inline_keyboard'])
    restore()
  })

  // Rule (b), r1 f7: the inline button asked for but the buttons switch is off → the message goes plain, so it gets the queue keyboard.
  for (const [kind, args] of [
    ['yes_no', { yes_no: true }],
    ['done_button', { done_button: 'Готово' }],
  ] as const) {
    test(`rule (b): ${kind} asked but the buttons switch is off → plain, with the queue keyboard (owner's DM)`, async () => {
      setSwitch(false)
      setQueue(true)
      const r = await reply({ text: 'вопрос?', ...args })
      expect(r.isError, r.text).toBe(false)
      expect(r.sent.length).toBe(1)
      expect(r.sent[0].reply_markup).toEqual(QKB)
      restore()
    })
  }

  for (const [name, chat] of [
    ['an allowlisted group', G_OPEN],
    ["another person's DM", OTHER],
  ] as const) {
    test(`AC-4 ${name} → no queue markup (switch on)`, async () => {
      setQueue(true)
      const r = await reply({ chat_id: String(chat), text: 'привет' })
      expect(r.isError, r.text).toBe(false)
      expect(r.sent.length).toBe(1)
      expect(r.sent[0].reply_markup).toBeNull()
      restore()
    })
  }

  test('AC-5 switch false → no queue markup, no stderr line (a valid false is not a failure)', async () => {
    setQueue(false)
    const from = stderr.length
    const r = await reply({ text: THREE })
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(3)
    for (const s of r.sent) expect(s.reply_markup).toBeNull()
    expect(await newLines(from)).toEqual([])
    restore()
  })

  // AC-6 / r1 f3 f4 f5: every way the switch read can fail → ONE delivery, no keyboard, exactly ONE stderr line.
  async function degradedRead(prepare: () => void, expectLine: string, maxMs = 3000) {
    try {
      await degradedReadBody(prepare, expectLine, maxMs)
    } finally {
      restore()
    }
  }
  async function degradedReadBody(prepare: () => void, expectLine: string, maxMs: number) {
    prepare()
    const from = stderr.length
    const t0 = Date.now()
    const r = await reply({ text: 'всё равно уходит' })
    const dt = Date.now() - t0
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toMatch(/^sent \(id: [0-9]+\)$/)
    expect(r.sent.length).toBe(1)
    expect(r.sent[0].reply_markup).toBeNull()
    const lines = await newLines(from)
    expect(lines.length, lines.join('\n')).toBe(1)
    expect(lines[0]).toContain('queue-keyboard unresolved')
    expect(lines[0]).toContain('no queue keyboard, message sent without it')
    expect(lines[0]).toContain(expectLine)
    expect(dt).toBeLessThan(maxMs)
  }
  test('AC-6 unknown key (config-get exits 1) → sent, no keyboard, one stderr line', () => degradedRead(() => setQueue('absent'), 'exit 1'))
  test('AC-6 a separate nonzero exit → sent, no keyboard, one stderr line', () => degradedRead(() => { setQueue(true); setMode('exit3') }, 'exit 3: boom'))
  test('AC-6 junk output → sent, no keyboard, one stderr line', () => degradedRead(() => { setQueue(true); setMode('junk') }, 'exit 0'))
  test('f3 an ignored override (a plain false only because core ignored it) → sent, no keyboard, one stderr line', () =>
    degradedRead(() => { setQueue(false); setMode('degraded') }, 'degraded read'))
  test('f4 a synchronous exception in the read (TMPDIR gone) → sent once, no keyboard, normal result, one stderr line', async () => {
    rmSync(tmpX, { recursive: true, force: true })
    try {
      await degradedRead(() => setQueue(true), 'tg-setting-')
    } finally {
      mkdirSync(tmpX, { recursive: true })
    }
  })
  test('f5 a reader that ignores SIGTERM and leaves a child holding its output → sent within the 5 s budget, one stderr line', () =>
    degradedRead(() => { setQueue(true); setMode('hang') }, 'ETIMEDOUT', 8000), 20000)

  // f8: the decision is made once, before the first chunk (documented). A reply in flight keeps it; the next one does not.
  test('f8 the switch turned off while a 3-chunk reply is in flight → that reply keeps its markup on the last chunk; the next reply has none', async () => {
    setQueue(true)
    writeFileSync(flipFile, '')
    const r = await reply({ text: THREE })
    expect(r.sent.length).toBe(3)
    expect(r.sent[2].reply_markup).toEqual(QKB)
    expect(existsSync(flipFile)).toBe(false) // the fake Bot API did flip it during the first chunk
    const next = await reply({ text: 'следующий' })
    expect(next.sent.length).toBe(1)
    expect(next.sent[0].reply_markup).toBeNull()
    restore()
  })
})
