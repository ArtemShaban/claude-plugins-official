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
import { SUFFIX_BUTTONS_NOT_HERE } from './yes-no'

const OWNER = 111111111
const OTHER = 222222222 // another allowlisted DM person — not the owner, not a co-owner
// D-1049 (spec sam-data dev/specs/2026-11-14-buttons-in-groups-spec.md AC-1 / AC-3): groups of the access list.
const G_OPEN = -1001000000001 // allowFrom empty → the owner's press counts
const G_OMIT = -1001000000002 // allowFrom names someone else only → it does not
const G_QUIET = -1001000000003 // wakeOnMention:false → it does not
const G_NONE = -1001000000009 // not in the access list
// `python3 sam_data.py config-get [--strict] <key>` → the key's value from config-defaults.json beside it, as
// true / false; every call appends its argv (joined by '|') to argv.log beside it (AC-6 a). `--strict` on a key
// absent from the defaults → exit 1, empty stdout, one stderr reason line (core's setting_on_strict contract, AC-10).
// D-1161 r2: a file qk-mode beside it makes the STRICT queue-keyboard read misbehave on purpose (AC-6 d, f):
// exit3 · junk · big (over maxBuffer) · sleep (past 5 s) · stubborn (ignores SIGTERM, past 5 s) · orphan (a descendant
// keeps stdout open, no value) · leak (token / private-text / control-character markers on stdout and stderr, exit 1).
// Absent → the normal answer.
const SAM_DATA_FIXTURE = `import json, os, signal, subprocess, sys, time
here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, "argv.log"), "a") as f:
    f.write("|".join(sys.argv[1:]) + "\\n")
args = sys.argv[1:]
strict = len(args) == 3 and args[:2] == ["config-get", "--strict"]
if not strict and not (len(args) == 2 and args[0] == "config-get"):
    sys.exit(2)
key = args[-1]
mode = ""
try:
    mode = open(os.path.join(here, "qk-mode")).read().strip()
except OSError:
    pass
if strict and key == "queue-keyboard" and mode:
    if mode == "exit3":
        sys.exit(3)
    if mode == "junk":
        print("maybe")
        sys.exit(0)
    if mode == "big":
        sys.stdout.write("x" * 100000)
        sys.exit(0)
    if mode == "sleep":
        time.sleep(12)
        sys.exit(0)
    if mode == "stubborn":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(12)
        sys.exit(0)
    if mode == "orphan":
        subprocess.Popen(["sleep", "12"])
        sys.exit(0)
    if mode == "leak":
        m = "TOKEN=" + os.environ.get("TELEGRAM_BOT_TOKEN", "") + " PRIVMARK_7731 \\x1b[31m\\x07"
        print(m)
        print(m, file=sys.stderr)
        sys.exit(1)
d = json.load(open(os.path.join(here, "config-defaults.json")))
if key not in d["defaults"]:
    print("sam_data.py: settings: unknown settings key " + repr(key), file=sys.stderr)
    sys.exit(1)
v = d["defaults"][key]["value"]
print("true" if v is True else "false")
`

let dir: string
let defaultsFile: string
let callsLog: string
let updatesFile: string
let stateDirG: string
let tmpX: string // the server's TMPDIR (r1 f4: removing it makes the settings reader throw synchronously)
let flipFile: string // r1 f8: while it exists, the fake Bot API turns queue-keyboard off on the next send
let editParseFailFile: string // tg-edit-buttons: while it exists, a formatted editMessageText is refused (parse error)
let editDropKbFile: string // tg-edit-buttons: while it exists, editMessageText returns the Message without a keyboard
const notifications: any[] = []
let nextUpdate = 1
let child: ReturnType<typeof Bun.spawn> | null = null
let stdoutBuf = ''
let stdoutAll = '' // every byte the server wrote to stdout (AC-6 f)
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
  editParseFailFile = join(dir, 'edit-parse-fail')
  editDropKbFile = join(dir, 'edit-drop-kb')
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
const EDIT_PARSE_FAIL = ${JSON.stringify(editParseFailFile)}
const EDIT_DROP_KB = ${JSON.stringify(editDropKbFile)}
let next = 700
const inline = (p: any) => (p?.reply_markup?.inline_keyboard ? { reply_markup: { inline_keyboard: p.reply_markup.inline_keyboard } } : {})
const fake =async (url: any, init?: any) => {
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
  else if (method === 'answerCallbackQuery') {
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text ?? null, chat_id: payload.chat_id ?? null, reply_markup: payload.reply_markup ?? null }) + '\\n')
  }
  else if (method === 'editMessageReplyMarkup') {
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text ?? null, chat_id: payload.chat_id ?? null, reply_markup: payload.reply_markup ?? null }) + '\\n')
    // tg-edit-buttons AC-8: like Telegram, the edited Message comes back, with its inline keyboard.
    result = { message_id: Number(payload.message_id), date: 1, edit_date: 2, chat: { id: Number(payload.chat_id), type: 'private' }, text: 'вопрос?', ...inline(payload) }
  }
  else if (method === 'editMessageText') {
    // tg-edit-buttons AC-8: every edit payload is logged; the edited Message comes back with the inline keyboard
    // that was sent. EDIT_PARSE_FAIL → a formatted (parse_mode) attempt is refused like Telegram's parse error;
    // EDIT_DROP_KB → the Message comes back without a keyboard (AC-7).
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text, chat_id: payload.chat_id ?? null, message_id: payload.message_id ?? null, reply_markup: payload.reply_markup ?? null, parse_mode: payload.parse_mode ?? null }) + '\\n')
    if (existsSync(EDIT_PARSE_FAIL) && payload.parse_mode) {
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: test" }), { headers: { 'content-type': 'application/json' } })
    }
    result = { message_id: Number(payload.message_id), date: 1, edit_date: 2, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text, ...(existsSync(EDIT_DROP_KB) ? {} : inline(payload)) }
  }
  else if (method.startsWith('send')) {
    const id = next++ // tg-edit-buttons fix1: chat_id + message_id logged, so a test can find one recipient's message
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text, reply_markup: payload.reply_markup ?? null, parse_mode: payload.parse_mode ?? null, reply_parameters: payload.reply_parameters ?? null, chat_id: payload.chat_id ?? null, message_id: id }) + '\\n')
    // r1 f8: the switch is turned off while this reply is in flight (after its first chunk went out).
    try { if (existsSync(FLIP)) { const d = JSON.parse(readFileSync(DEFAULTS, 'utf8')); d.defaults['queue-keyboard'].value = false; writeFileSync(DEFAULTS, JSON.stringify(d)); unlinkSync(FLIP) } } catch {}
    // tg-edit-buttons AC-8: Telegram's Message carries an INLINE keyboard (Message.reply_markup), never a reply keyboard.
    result = { message_id: id, date: 1, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text, ...inline(payload) }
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
      const piece = dec.decode(c, { stream: true })
      stdoutAll += piece
      stdoutBuf += piece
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

// `buttons` (spec sam-data dev/analysis/2026-12-22-buttons-everywhere-spec.md К1, К2) — the same real call path.
describe('reply buttons — the real call path', () => {
  const THREE_KB = { inline_keyboard: [[{ text: 'Утром', callback_data: 'yn:1' }], [{ text: 'Вечером', callback_data: 'yn:2' }], [{ text: 'Не надо', callback_data: 'yn:3' }]] }
  test('switch on: three buttons on the LAST chunk only; result «+buttons»', async () => {
    setSwitch(true)
    const r = await reply({ text: LONG, buttons: ['Утром', 'Вечером', 'Не надо'] })
    expect(r.isError, r.text + stderr.slice(-1000)).toBe(false)
    expect(r.text.endsWith(' +buttons')).toBe(true)
    expect(r.sent.length).toBeGreaterThanOrEqual(3)
    for (const s of r.sent.slice(0, -1)) expect(s.reply_markup).toBeNull()
    expect(r.sent[r.sent.length - 1].reply_markup).toEqual(THREE_KB)
  })
  test('switch off: the text goes, no markup, the result says so', async () => {
    setSwitch(false)
    const r = await reply({ text: 'когда?', buttons: ['Утром', 'Вечером'] })
    setSwitch(true)
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(1)
    expect(r.sent[0].reply_markup).toBeNull()
    expect(r.text).toContain(' — buttons off, answer by text')
  })
  for (const [name, args] of [
    ['0 labels', { buttons: [] }],
    ['9 labels', { buttons: [...'123456789'] }],
    ['an empty label', { buttons: ['a', ''] }],
    ['33 characters', { buttons: ['Г'.repeat(33)] }],
    ['a newline in a label', { buttons: ['a\nb'] }],
    ['two equal labels', { buttons: ['a', 'a'] }],
    ['yes_no', { buttons: ['a'], yes_no: true }],
    ['done_button', { buttons: ['a'], done_button: 'Готово' }],
    ['checklist', { buttons: ['a'], checklist: ['a', 'b'] }],
    ['files', { buttons: ['a'], files: ['/nonexistent/x.png'] }],
    ['voice', { buttons: ['a'], voice: true }],
    ['as_owner_to', { buttons: ['a'], as_owner_to: '123456' }],
  ] as const) {
    test(`buttons — ${name}: an error, nothing sent`, async () => {
      const r = await reply({ text: 'вопрос?', ...args })
      expect(r.isError).toBe(true)
      expect(r.text).toContain('buttons')
      expect(r.sent).toEqual([])
    })
  }
})

// ── D-1049: buttons in an allowlisted group work exactly as in DM — the real server path ────────
describe('buttons in groups — send side (AC-3)', () => {
  for (const [kind, args, onSuffix, notHere] of [
    ['yes_no', { yes_no: true }, ' +yes/no buttons', ' — no yes/no buttons: a press would not count in this chat; the answer comes by 👍/👎 or text'],
    ['done_button', { done_button: 'Готово' }, ' +done button', ' — no button: a press would not count in this chat, answer by text'],
    ['buttons', { buttons: ['A', 'B'] }, ' +buttons', SUFFIX_BUTTONS_NOT_HERE],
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

async function pressE2E(fromId: number, chat: { id: number; type: string }, data: string, keyboard: any[][], msgId = 233) {
  const before = { n: notifications.length, answers: calls('answerCallbackQuery').length, edits: calls('editMessageReplyMarkup').length, log: logLines().length }
  const id = nextUpdate++
  writeFileSync(updatesFile, JSON.stringify([{
    update_id: id,
    callback_query: {
      id: `q${id}`, chat_instance: 'ci', data,
      from: { id: fromId, is_bot: false, first_name: 'x', username: 'artem' },
      message: { message_id: msgId, date: 1, chat, text: 'вопрос?', reply_markup: { inline_keyboard: keyboard } },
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
  const CHOICE_KB = [[{ text: 'A', callback_data: 'yn:1' }], [{ text: 'B', callback_data: 'yn:2' }]]
  const YN_KB = [[{ text: 'Да', callback_data: 'yn:y' }, { text: 'Нет', callback_data: 'yn:n' }]]
  const sg = (id: number) => ({ id, type: 'supergroup' })
  const dm = (id: number) => ({ id, type: 'private' })
  for (const [data, kb, label] of [['yn:d', DONE_KB, 'Готово'], ['yn:y', YN_KB, undefined], ['yn:2', CHOICE_KB, 'B']] as const) {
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
          expect(Object.keys(press[0].meta).sort()).toEqual(['chat_id', 'event', 'message_id', 'reaction_added', ...(label ? ['reaction_label'] : []), 'ts', 'user', 'user_id', 'via'])
          expect(press[0].meta.reaction_label).toBe(label)
          expect(r.log[0]).toContain(` data=${data} `)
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
// r2 (architect dev/analysis/2026-11-25-d1161-architect.md): the strict read, its argv, the fixed class line, the
// leak markers and the TMPDIR independence (AC-3, AC-6).
describe('queue keyboard (D-1161) — plain reply into the owner DM', () => {
  const QKB = { keyboard: [[{ text: 'С нового' }, { text: 'Дальше' }]], resize_keyboard: true }
  const THREE = 'a'.repeat(50) // chunk limit 20, mode length → exactly 20 + 20 + 10
  const qkMode = () => join(dir, 'Workspace', 'ClaudeProjects', 'sam-core', 'tools', 'qk-mode')
  const setMode = (m: string | null) => (m == null ? rmSync(qkMode(), { force: true }) : writeFileSync(qkMode(), m))
  const restore = () => { setMode(null); rmSync(flipFile, { force: true }); setQueue('absent'); setSwitch(true) }
  const argvLog = () => join(dir, 'Workspace', 'ClaudeProjects', 'sam-core', 'tools', 'argv.log')
  // The exact stderr bytes the server wrote since `from` (r2, v2 f7): wait until at least `expected` has arrived
  // (stderr is its own stream), then a settle so a second line or a blank line would land inside the delta too.
  async function stderrDelta(from: number, expected: string): Promise<string> {
    const until = Date.now() + 3000
    while (stderr.length - from < expected.length && Date.now() < until) await new Promise(res => setTimeout(res, 25))
    await new Promise(res => setTimeout(res, 400))
    return stderr.slice(from)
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

  test('buttons on → only their inline markup, never the queue keyboard', async () => {
    setQueue(true)
    const r = await reply({ text: 'когда?', buttons: ['Утром'] })
    expect(r.sent.map(s => s.reply_markup)).toEqual([{ inline_keyboard: [[{ text: 'Утром', callback_data: 'yn:1' }]] }])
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
    ['buttons', { buttons: ['A', 'B'] }],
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

  test('AC-5 / AC-6e switch false → no queue markup, a byte-empty stderr delta (a valid false is not a failure)', async () => {
    setQueue(false)
    const from = stderr.length
    const r = await reply({ text: THREE })
    expect(r.isError).toBe(false)
    expect(r.sent.length).toBe(3)
    for (const s of r.sent) expect(s.reply_markup).toBeNull()
    expect(await stderrDelta(from, '')).toBe('')
    restore()
  })

  // AC-6 a: the argv of each read is pinned (the fixture logs every call).
  test('AC-6a a plain reply reads exactly `config-get --strict queue-keyboard`; a yes_no reply reads `config-get yes-no-buttons`', async () => {
    setQueue(true)
    writeFileSync(argvLog(), '')
    const r = await reply({ text: 'обычный' })
    expect(r.sent[0].reply_markup).toEqual(QKB)
    expect(readFileSync(argvLog(), 'utf8')).toBe('config-get|--strict|queue-keyboard\n')
    writeFileSync(argvLog(), '')
    const q = await reply({ text: 'вопрос?', yes_no: true })
    expect(q.sent[0].reply_markup.inline_keyboard).toBeDefined()
    expect(readFileSync(argvLog(), 'utf8')).toBe('config-get|yes-no-buttons\n')
    restore()
  })

  // AC-6 b/d/g: every way the switch read can fail → exactly ONE Bot API request, no keyboard, the normal result, and a
  // stderr delta byte-equal to the one fixed line (an extra blank line, a second line or a second request fails).
  const LINE = (cls: string) => `telegram channel: queue-keyboard unresolved (${cls}) — no queue keyboard, message sent without it\n`
  async function failureCase(prepare: () => void, cls: string, maxMs = 3000) {
    try {
      prepare()
      const from = stderr.length
      const fromOut = stdoutAll.length
      const t0 = Date.now()
      const r = await reply({ text: 'всё равно уходит' })
      const dt = Date.now() - t0
      expect(r.isError, r.text).toBe(false)
      expect(r.text).toMatch(/^sent \(id: [0-9]+\)$/)
      expect(r.sent.length).toBe(1)
      expect(r.sent[0].reply_markup).toBeNull()
      const delta = await stderrDelta(from, LINE(cls))
      expect(delta).toBe(LINE(cls))
      expect(dt).toBeLessThan(maxMs)
      return { delta, out: stdoutAll.slice(fromOut) }
    } finally {
      restore()
    }
  }
  test('AC-6d exit 1 (strict refusal: the key is unknown to core) → sent, no keyboard, the one line', () => failureCase(() => setQueue('absent'), 'exit 1'))
  test('AC-6d exit 3 → sent, no keyboard, the one line', () => failureCase(() => { setQueue(true); setMode('exit3') }, 'exit 3'))
  test('AC-6d junk → sent, no keyboard, the one line', () => failureCase(() => { setQueue(true); setMode('junk') }, 'unexpected output'))
  test('AC-6d output over maxBuffer → sent, no keyboard, the one line', () => failureCase(() => { setQueue(true); setMode('big') }, 'output too large'))
  test('AC-6d/g sleeps past 5 s → sent within 7 s, the one timeout line', () =>
    failureCase(() => { setQueue(true); setMode('sleep') }, 'timeout', 7000), 20000)
  test('AC-6d/g ignores SIGTERM → sent within 7 s, the one timeout line', () =>
    failureCase(() => { setQueue(true); setMode('stubborn') }, 'timeout', 7000), 20000)
  test('AC-6d/g a descendant keeps stdout open → sent within 7 s, the one timeout line', () =>
    failureCase(() => { setQueue(true); setMode('orphan') }, 'timeout', 7000), 20000)
  test('AC-6f token / private-text / control-character markers from the reader reach neither stderr nor stdout', async () => {
    const { delta, out } = await failureCase(() => { setQueue(true); setMode('leak') }, 'exit 1')
    for (const m of ['TOKEN=1:test', 'PRIVMARK_7731', '\x1b', '\x07']) {
      expect(delta).not.toContain(m)
      expect(out).not.toContain(m)
    }
  })

  // AC-3 (r2 f14): with the configured TMPDIR unusable and both settings valid, nothing depends on temp files any more.
  test('AC-3 TMPDIR unusable → yes_no and done_button keep their inline keyboards and suffixes; a plain reply gets the queue markup', async () => {
    setQueue(true)
    rmSync(tmpX, { recursive: true, force: true })
    try {
      const from = stderr.length
      const q = await reply({ text: 'вопрос?', yes_no: true })
      expect(q.isError, q.text).toBe(false)
      expect(q.text.endsWith(' +yes/no buttons')).toBe(true)
      expect(q.sent.length).toBe(1)
      expect(q.sent[0].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Yes', callback_data: 'yn:y' }, { text: 'No', callback_data: 'yn:n' }]] })
      const d = await reply({ text: 'сделай', done_button: 'Готово' })
      expect(d.isError, d.text).toBe(false)
      expect(d.text.endsWith(' +done button')).toBe(true)
      expect(d.sent.length).toBe(1)
      expect(d.sent[0].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Готово', callback_data: 'yn:d' }]] })
      const p = await reply({ text: 'обычный' })
      expect(p.sent.length).toBe(1)
      expect(p.sent[0].reply_markup).toEqual(QKB)
      expect(await stderrDelta(from, '')).toBe('')
    } finally {
      mkdirSync(tmpX, { recursive: true })
      restore()
    }
  })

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

// ── tg-edit-buttons: edit_message keeps the message's inline buttons ─────────────────────────────────────────
// Spec sam-data dev/analysis/2026-12-09-tg-edit-buttons-spec.md AC-1…AC-8. Root: the edit handler sent no
// reply_markup, and the Bot API reads a missing reply_markup as «no keyboard», so every edit removed the buttons.
describe('edit_message keeps the inline buttons (tg-edit-buttons)', () => {
  const KEPT = ' +buttons kept'
  const NOT_KEPT = ' — buttons not kept: Telegram returned the message without them; send the button again in a new reply'
  const doneKb = (label: string) => ({ inline_keyboard: [[{ text: label, callback_data: 'yn:d' }]] })
  const YN = { inline_keyboard: [[{ text: 'Yes', callback_data: 'yn:y' }, { text: 'No', callback_data: 'yn:n' }]] } // no user.language → en
  const dm = { id: OWNER, type: 'private' }
  const idsOf = (t: string): number[] => {
    const m = /\(ids?: ([0-9]+(?:, [0-9]+)*)/.exec(t)
    if (!m) throw new Error(`no id in: ${t}`)
    return m[1].split(',').map(x => Number(x.trim()))
  }
  async function edit(args: Record<string, unknown>): Promise<{ text: string; isError: boolean; edits: any[] }> {
    const before = calls('editMessageText').length
    const r = await rpc('tools/call', { name: 'edit_message', arguments: { chat_id: String(OWNER), ...args } })
    const res = r.result ?? {}
    return { text: res.content?.[0]?.text ?? JSON.stringify(r), isError: res.isError === true, edits: calls('editMessageText').slice(before) }
  }
  const clean = () => { rmSync(editParseFailFile, { force: true }); rmSync(editDropKbFile, { force: true }); setQueue('absent'); setSwitch(true) }

  test('AC-1 done_button «Запустил» → edit_message → the editMessageText payload carries exactly the done keyboard; the result names kept buttons', async () => {
    clean()
    const r = await reply({ text: 'Запусти скрипт', done_button: 'Запустил' })
    expect(r.text.endsWith(' +done button'), r.text).toBe(true)
    const [id] = idsOf(r.text)
    const e = await edit({ message_id: String(id), text: 'Запусти скрипт ещё раз' })
    expect(e.isError, e.text + stderr.slice(-1000)).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toEqual(doneKb('Запустил'))
    expect(e.text).toBe(`edited (id: ${id})${KEPT}`)
  })

  test('AC-2 yes_no → edit_message → the payload carries the «Да / Нет» keyboard', async () => {
    clean()
    const r = await reply({ text: 'Отправить?', yes_no: true })
    expect(r.text.endsWith(' +yes/no buttons'), r.text).toBe(true)
    const [id] = idsOf(r.text)
    const e = await edit({ message_id: String(id), text: 'Отправить этот текст?' })
    expect(e.isError, e.text).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toEqual(YN)
    expect(e.text).toBe(`edited (id: ${id})${KEPT}`)
  })

  test('AC-3 checklist → a toggle → edit_message → the payload carries the checklist keyboard as last rendered', async () => {
    clean()
    const r = await reply({ text: 'Купить', checklist: ['хлеб', 'молоко'] })
    expect(r.isError, r.text).toBe(false)
    const [id] = idsOf(r.text)
    const sentKb = r.sent[0].reply_markup.inline_keyboard
    // Toggle item 0 through the real callback path; the toggle's own editMessageText renders the new keyboard.
    const before = calls('editMessageText').length
    const uid = nextUpdate++
    writeFileSync(updatesFile, JSON.stringify([{
      update_id: uid,
      callback_query: {
        id: `q${uid}`, chat_instance: 'ci', data: 'chk:0',
        from: { id: OWNER, is_bot: false, first_name: 'x', username: 'artem' },
        message: { message_id: id, date: 1, chat: dm, text: r.sent[0].text, reply_markup: { inline_keyboard: sentKb } },
      },
    }]))
    const until = Date.now() + 10000
    while (calls('editMessageText').length === before) {
      if (Date.now() > until) throw new Error(`toggle not handled; stderr: ${stderr.slice(-1500)}`)
      await new Promise(res => setTimeout(res, 25))
    }
    await new Promise(res => setTimeout(res, 100))
    const toggled = calls('editMessageText').slice(before)
    const rendered = toggled[toggled.length - 1].reply_markup
    expect(rendered.inline_keyboard).not.toEqual(sentKb) // the toggle really changed the keyboard
    const e = await edit({ message_id: String(id), text: 'Купить сегодня' })
    expect(e.isError, e.text).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toEqual(rendered)
    expect(e.text).toBe(`edited (id: ${id})${KEPT}`)
  })

  for (const [name, args, parseFail, n, modes] of [
    ['format auto (the formatted attempt)', {}, false, 1, ['HTML']],
    ['format auto, plain fallback after a parse error', {}, true, 2, ['HTML', null]],
    ['format text', { format: 'text' }, false, 1, [null]],
    ['format markdownv2', { format: 'markdownv2' }, false, 1, ['MarkdownV2']],
  ] as const) {
    test(`AC-4 ${name} → every editMessageText call carries the done keyboard`, async () => {
      clean()
      const r = await reply({ text: 'Сделай', done_button: 'Готово' })
      const [id] = idsOf(r.text)
      if (parseFail) writeFileSync(editParseFailFile, '')
      try {
        const e = await edit({ message_id: String(id), text: 'Сделай **это**', ...args })
        expect(e.isError, e.text + stderr.slice(-1000)).toBe(false)
        expect(e.edits.length).toBe(n)
        expect(e.edits.map(x => x.parse_mode)).toEqual([...modes])
        for (const x of e.edits) expect(x.reply_markup).toEqual(doneKb('Готово'))
        expect(e.text).toBe(`edited (id: ${id})${KEPT}`)
      } finally {
        clean()
      }
    })
  }

  test('AC-5 pressed → edit_message carries the answered mark (yn:x), never yn:d; a second press is refused:answered with no envelope', async () => {
    clean()
    const r = await reply({ text: 'Запусти', done_button: 'Запустил' })
    const [id] = idsOf(r.text)
    const p = await pressE2E(OWNER, dm, 'yn:d', doneKb('Запустил').inline_keyboard, id)
    expect(p.log[0]).toContain(' outcome=accepted ')
    expect(p.edits.length).toBe(1)
    const answered = p.edits[0].reply_markup
    expect(JSON.stringify(answered)).toContain('"yn:x"')
    const e = await edit({ message_id: String(id), text: 'Запусти, пожалуйста' })
    expect(e.isError, e.text).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toEqual(answered)
    expect(JSON.stringify(e.edits[0].reply_markup)).not.toContain('yn:d')
    expect(e.text).toBe(`edited (id: ${id})${KEPT}`)
    // Telegram now shows only the answered mark; pressing it again changes nothing.
    const p2 = await pressE2E(OWNER, dm, 'yn:x', answered.inline_keyboard, id)
    expect(p2.log.length).toBe(1)
    expect(p2.log[0]).toContain(' outcome=refused:answered ')
    expect(p2.notes.filter(n => n.meta?.via === 'button')).toEqual([])
    expect(p2.edits).toEqual([])
  })

  test('AC-6 a plain reply (queue keyboard off) → edit → no reply_markup, the result exactly «edited (id: N)»', async () => {
    clean()
    const r = await reply({ text: 'просто текст' })
    expect(r.sent[0].reply_markup).toBeNull()
    const [id] = idsOf(r.text)
    const e = await edit({ message_id: String(id), text: 'просто другой текст' })
    expect(e.isError, e.text).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toBeNull()
    expect(e.text).toBe(`edited (id: ${id})`)
  })

  test('AC-6 a multi-chunk done_button reply → edit of its FIRST chunk → no reply_markup', async () => {
    clean()
    const r = await reply({ text: LONG, done_button: 'Готово' })
    const ids = idsOf(r.text)
    expect(ids.length).toBeGreaterThanOrEqual(3)
    const e = await edit({ message_id: String(ids[0]), text: 'первый кусок' })
    expect(e.isError, e.text).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toBeNull()
    expect(e.text).toBe(`edited (id: ${ids[0]})`)
  })

  test('AC-7 the keyboard was passed but Telegram returns the message without it → the result says «buttons not kept»; the next edit passes none', async () => {
    clean()
    const r = await reply({ text: 'Сделай', done_button: 'Готово' })
    const [id] = idsOf(r.text)
    writeFileSync(editDropKbFile, '')
    try {
      const e = await edit({ message_id: String(id), text: 'Сделай иначе' })
      expect(e.isError, e.text).toBe(false)
      expect(e.edits[0].reply_markup).toEqual(doneKb('Готово'))
      expect(e.text).toBe(`edited (id: ${id})${NOT_KEPT}`)
    } finally {
      clean()
    }
    const e2 = await edit({ message_id: String(id), text: 'Сделай ещё иначе' })
    expect(e2.edits[0].reply_markup).toBeNull()
    expect(e2.text).toBe(`edited (id: ${id})`)
  })

  // Review F1 (dev/analysis/2026-12-09-tg-edit-buttons-review.md): only the reply tool's own keyboards are kept.
  // The permission request's See more / Allow / Deny keyboard is never re-sent under agent-written text.
  test('F1 permission request (Allow/Deny) → edit_message on the owner-DM message → no reply_markup, the result exactly «edited (id: N)»', async () => {
    clean()
    const before = sends().length
    child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: { request_id: 'abcde', tool_name: 'Bash', description: 'd', input_preview: 'i' } }) + '\n')
    child!.stdin!.flush?.()
    let perm: any
    const until = Date.now() + 10000
    while (!(perm = sends().slice(before).find(s => s.text === '🔐 Permission: Bash' && String(s.chat_id) === String(OWNER)))) {
      if (Date.now() > until) throw new Error(`no permission send; stderr: ${stderr.slice(-1000)}`)
      await new Promise(r => setTimeout(r, 25))
    }
    expect(JSON.stringify(perm.reply_markup)).toContain('perm:allow:abcde')
    const e = await edit({ message_id: String(perm.message_id), text: '🔐 Permission: Read' })
    expect(e.isError, e.text).toBe(false)
    expect(e.edits.length).toBe(1)
    expect(e.edits[0].reply_markup).toBeNull()
    expect(e.text).toBe(`edited (id: ${perm.message_id})`)
  })
})

// ── The plugin puts «Готово» itself under a step for his hands (hand-step.ts) ────────────────────────────────
// Spec sam-data dev/specs/2026-12-25-done-button-guard-spec.md К1-К7; owner tg 63859. Every text is invented.
describe('reply puts «Готово» itself under a step for his hands (hand-step)', () => {
  const STEP = 'Запусти на маке:\n```\nbrew upgrade demo-tool\n```'
  const AUTO = ' +done button «Done», put by the plugin: the text asks for a step by hand; next time pass done_button yourself'
  const PLAIN = /^sent (\(id: \d+\)|\d+ parts \(ids: [\d, ]+\))$/
  const kb = (label: string) => ({ inline_keyboard: [[{ text: label, callback_data: 'yn:d' }]] })
  const setLang = (language?: string) =>
    writeFileSync(
      join(dir, 'Workspace', 'ClaudeProjects', 'sam-data', 'config.json'),
      JSON.stringify({ user: { telegram_chat_id: String(OWNER), ...(language ? { language } : {}) } }),
    )
  const markups = (sent: any[]) => sent.map(s => s.reply_markup ?? null)
  const lastOf = (sent: any[]) => markups(sent).at(-1)
  const expectPlain = (r: { text: string; sent: any[] }) => {
    expect(r.text).toMatch(PLAIN)
    expect(r.sent.length).toBeGreaterThanOrEqual(1)
    for (const m of markups(r.sent)) expect(m).toBeNull()
  }

  for (const [name, text] of [
    ['К1 a caption and a terminal command', STEP],
    ['К2 two steps and a bare sign-in address', 'Нужен твой вход.\n\n1 - Открой и нажми Authorize:\n\nhttps://login.example.com/oauth/authorize?client=demo\n\n2 - Код пришли сюда'],
    ['К3 a bot command alone on its line', 'Отправь это боту:\n`/restart_demo`'],
    ['К3 a command under a step number', 'Два шага:\n1. `cd /tmp/demo`\n2. Скажи, что вышло'],
    ['К3 a live command and a rollback line', `${STEP}\n\nОткат, только если я молчу:\n\`\`\`\nbrew switch demo-tool 1\n\`\`\``],
    ['К3 not the earlier line, this one now', 'Прошлую не запускай, запусти эту сейчас:\n```\nbrew upgrade demo-tool\n```'],
  ] as const) {
    test(`${name} → one button on the LAST part; the result says the plugin put it`, async () => {
      setSwitch(true)
      const r = await reply({ text })
      expect(r.isError, r.text + stderr.slice(-1000)).toBe(false)
      expect(r.text).toMatch(/^sent (\(id: \d+\)|\d+ parts \(ids: [\d, ]+\)) \+done button /)
      expect(r.text.endsWith(AUTO), r.text).toBe(true)
      expect(markups(r.sent)).toEqual([...r.sent.slice(1).map(() => null), kb('Done')])
    })
  }

  for (const [name, text] of [
    ['a ban right after the command', `${STEP}\nПока её не запускай.`],
    ['only the command', '```\nbrew upgrade demo-tool\n```'],
    ['his 👍 is asked for', `Поставь 👍. ${STEP}`],
    ['a plain bare link', 'Статья:\n\nhttps://example.com/a'],
  ] as const) {
    test(`К4 ${name} → no button, the plain result`, async () => {
      setSwitch(true)
      expectPlain(await reply({ text }))
    })
  }

  test('К5 yes_no, buttons, done_button, checklist → their own keyboard and result, nothing added', async () => {
    setSwitch(true)
    const yn = await reply({ text: STEP, yes_no: true })
    expect(yn.text).toMatch(/\) \+yes\/no buttons$/)
    expect(lastOf(yn.sent)).toEqual({ inline_keyboard: [[{ text: 'Yes', callback_data: 'yn:y' }, { text: 'No', callback_data: 'yn:n' }]] })
    const bt = await reply({ text: STEP, buttons: ['Утром'] })
    expect(bt.text).toMatch(/\) \+buttons$/)
    expect(lastOf(bt.sent)).toEqual({ inline_keyboard: [[{ text: 'Утром', callback_data: 'yn:1' }]] })
    const dn = await reply({ text: STEP, done_button: 'Запустил' })
    expect(dn.text).toMatch(/\) \+done button$/)
    expect(lastOf(dn.sent)).toEqual(kb('Запустил'))
    const cl = await reply({ text: STEP, checklist: ['a', 'b'] })
    expect(cl.text).toMatch(/^sent checklist \(id: \d+, 2 items\)$/)
    expect(JSON.stringify(markups(cl.sent))).not.toContain('yn:d')
  })

  test('К5 files, voice → sent as before, no button', async () => {
    setSwitch(true)
    const file = join(dir, 'note.txt')
    writeFileSync(file, 'x')
    for (const extra of [{ files: [file] }, { voice: true }]) {
      const r = await reply({ text: STEP, ...extra })
      expect(r.isError, r.text).toBe(false)
      expect(r.text).toMatch(/^sent /)
      expect(r.text).not.toContain('done button')
      for (const m of markups(r.sent)) expect(m).toBeNull()
    }
  })

  test('К5 as_owner_to → the secretary path answers, no button', async () => {
    setSwitch(true)
    const r = await reply({ text: STEP, as_owner_to: '123456' })
    expect(r.text).not.toContain('done button')
    expect(JSON.stringify(r.sent)).not.toContain('yn:d')
  })

  for (const [name, chat] of [['a group', G_OPEN], ["another allowed person's DM", OTHER]] as const) {
    test(`К6 ${name} → no button, the plain result`, async () => {
      setSwitch(true)
      expectPlain(await reply({ chat_id: String(chat), text: STEP }))
    })
  }

  test('К6 a team group → no button, the plain result', async () => {
    setSwitch(true)
    const file = join(stateDirG, 'access.json')
    const orig = readFileSync(file, 'utf8')
    const access = JSON.parse(orig)
    access.groups[String(G_OPEN)].team = true
    writeFileSync(file, JSON.stringify(access))
    try {
      expectPlain(await reply({ chat_id: String(G_OPEN), text: STEP }))
    } finally {
      writeFileSync(file, orig)
    }
  })

  test('К6 the switch off → no button, the plain result', async () => {
    setSwitch(false)
    try {
      expectPlain(await reply({ text: STEP }))
    } finally {
      setSwitch(true)
    }
  })

  for (const [lang, label] of [['ru', 'Готово'], ['en', 'Done'], ['id', 'Selesai']] as const) {
    test(`К7 language ${lang} → «${label}»; the press arrives as ✅, via="button", with this label`, async () => {
      setSwitch(true)
      setLang(lang)
      try {
        const r = await reply({ text: STEP })
        const last = r.sent.at(-1)
        expect(last.reply_markup).toEqual(kb(label))
        expect(r.text).toContain(` +done button «${label}», put by the plugin`)
        const p = await pressE2E(OWNER, { id: OWNER, type: 'private' }, 'yn:d', last.reply_markup.inline_keyboard, last.message_id)
        const press = p.notes.filter(n => n.meta?.via === 'button')
        expect(press.length).toBe(1)
        expect(press[0].meta).toMatchObject({ event: 'reaction', message_id: String(last.message_id), reaction_added: '✅', reaction_label: label, via: 'button' })
      } finally {
        setLang()
      }
    })
  }

  test('the queue keyboard gives way to the button, as with done_button', async () => {
    setSwitch(true)
    setQueue(true)
    try {
      expect(lastOf((await reply({ text: STEP })).sent)).toEqual(kb('Done'))
    } finally {
      setQueue('absent')
    }
  })
})
