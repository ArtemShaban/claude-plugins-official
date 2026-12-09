/**
 * Tables as native Telegram tables — the reply tool, run for real: server.ts against a fake Bot API (preload; no
 * network, no real token), driven over MCP stdio with `tools/call reply`.
 * Spec: sam-data dev/analysis/2026-12-09-tg-tables-spec.md §3 AC-1 … AC-6, AC-8 (offline part); the payload is OUR
 * html (architect sam-data dev/analysis/2026-12-09-tg-tables-architect.md §3 AC-1).
 * Owner (tg 56986 item 5): «ну сделай по красоте...узнай как красиво телеграм может отображать и сделай красиво».
 *
 * STATE ISOLATION: HOME, TMPDIR and TELEGRAM_STATE_DIR are a fresh mkdtemp dir; the settings are a tiny
 * `sam_data.py` fixture under that HOME (config-get only). Nothing under the real ~/.claude or ~/Workspace.
 * A file `rich-mode` beside the calls log makes the fake refuse sendRichMessage: `400` (ok:false) or `throw`
 * (network error).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { SAMPLE_A, SAMPLE_B, SAMPLE_C, SAMPLE_PROBE } from './rich-table.fixtures'
import { S1_INPUTS } from './rich-table.corpus'
import { markdownToTelegramHtml } from './telegram-format'

const OWNER = 111111111
const SAM_DATA_FIXTURE = `import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
if not args or args[0] != "config-get":
    sys.exit(2)
d = json.load(open(os.path.join(here, "config-defaults.json")))
key = args[-1]
if key not in d["defaults"]:
    print("sam_data.py: settings: unknown settings key " + repr(key), file=sys.stderr)
    sys.exit(1)
print("true" if d["defaults"][key]["value"] is True else "false")
`

let dir: string
let archive: string
let callsLog: string
let modeFile: string
let defaultsFile: string
let child: ReturnType<typeof Bun.spawn> | null = null
let stdoutBuf = ''
let stderr = ''
const responses = new Map<number, any>()
let nextId = 10

function setSwitches(s: { yesNo: boolean; queue: boolean }) {
  writeFileSync(defaultsFile, JSON.stringify({
    defaults: {
      'yes-no-buttons': { value: s.yesNo, what: 'w', why: 'w' },
      'queue-keyboard': { value: s.queue, what: 'w', why: 'w' },
    },
    known_exceptions: [],
  }))
}
function setRichMode(m: '400' | 'throw' | null) {
  if (m == null) { if (existsSync(modeFile)) unlinkSync(modeFile) } else writeFileSync(modeFile, m)
}
function calls(): any[] {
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
async function reply(args: Record<string, unknown>): Promise<{ text: string; isError: boolean; sent: any[]; err: string }> {
  const before = calls().length
  const errBefore = stderr.length
  const r = await rpc('tools/call', { name: 'reply', arguments: { chat_id: String(OWNER), ...args } })
  const res = r.result ?? {}
  return { text: res.content?.[0]?.text ?? JSON.stringify(r), isError: res.isError === true, sent: calls().slice(before), err: stderr.slice(errBefore) }
}
function outLines(): any[] {
  const d = join(archive, String(OWNER))
  if (!existsSync(d)) return []
  return readdirSync(d).filter(n => n.endsWith('.out.jsonl')).flatMap(n => readFileSync(join(d, n), 'utf8').trim().split('\n').map(l => JSON.parse(l)))
}
function unconfirmedLines(): any[] {
  const d = join(archive, String(OWNER))
  if (!existsSync(d)) return []
  return readdirSync(d).filter(n => n.endsWith('.unconfirmed.jsonl')).flatMap(n => readFileSync(join(d, n), 'utf8').trim().split('\n').map(l => JSON.parse(l)))
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-rich-table-e2e-'))
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const tmpX = join(dir, 'tmpx')
  mkdirSync(tmpX, { recursive: true })
  // A small chunk limit: today a table reply would go as several chunks.
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist', allowFrom: [String(OWNER)], pending: {}, groups: {}, textChunkLimit: 200, chunkMode: 'length',
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  archive = join(data, 'state', 'tg-archive')
  const tools = join(dir, 'Workspace', 'ClaudeProjects', 'sam-core', 'tools')
  mkdirSync(tools, { recursive: true })
  writeFileSync(join(tools, 'sam_data.py'), SAM_DATA_FIXTURE)
  defaultsFile = join(tools, 'config-defaults.json')
  setSwitches({ yesNo: true, queue: false })

  callsLog = join(dir, 'calls.log')
  writeFileSync(callsLog, '')
  modeFile = join(dir, 'rich-mode')
  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync, existsSync, readFileSync } from 'fs'
const LOG = ${JSON.stringify(callsLog)}
const MODE = ${JSON.stringify(modeFile)}
let next = 500
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') { await new Promise(r => setTimeout(r, 200)); result = [] }
  else if (method.startsWith('send')) {
    appendFileSync(LOG, JSON.stringify({ method, text: payload.text ?? null, rich_message: payload.rich_message ?? null, parse_mode: payload.parse_mode ?? null, reply_markup: payload.reply_markup ?? null, reply_parameters: payload.reply_parameters ?? null, message_thread_id: payload.message_thread_id ?? null }) + '\\n')
    if (method === 'sendRichMessage' && existsSync(MODE)) {
      const mode = readFileSync(MODE, 'utf8').trim()
      if (mode === 'throw') throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: rich messages are not supported' }), { headers: { 'content-type': 'application/json' } })
    }
    const base = { message_id: next++, date: 1796800000, chat: { id: Number(payload.chat_id), type: 'private' } }
    // A rich message comes back with rich_message and NO text (Bot API 10.1).
    result = method === 'sendRichMessage' ? { ...base, rich_message: { blocks: [] } } : { ...base, text: payload.text }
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

const ONE_RESULT = /^sent \(id: [0-9]+\)$/

describe('AC-1 a table reply goes as ONE rich message, html = the rich-mode output, no markdown, no sendMessage', () => {
  for (const [name, sample] of [['A', SAMPLE_A], ['B', SAMPLE_B], ['C', SAMPLE_C], ['probe', SAMPLE_PROBE]] as const) {
    test(`sample ${name}`, async () => {
      setRichMode(null)
      const r = await reply({ text: sample })
      expect(r.isError, r.text + stderr.slice(-1500)).toBe(false)
      expect(r.text).toMatch(ONE_RESULT) // same shape as today: the Stop hooks and the reply hook parse it
      expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
      expect(r.sent[0].rich_message).toEqual({ html: markdownToTelegramHtml(sample, { rich: true }) })
    })
  }

  test('AC-8 offline: sample C reaches Telegram with <id> as the entity &lt;id&gt; (shown literally, never a tag)', async () => {
    setRichMode(null)
    const r = await reply({ text: SAMPLE_C })
    expect(r.sent[0].rich_message.html).toContain('Номер брони — &lt;id&gt;, пришлю позже.')
  })
})

describe('R1 untrusted text in a table reply cannot make buttons, media or hidden blocks', () => {
  const INJECT = '<tg-button type="callback_data" data="yn:y">x</tg-button> <img src="https://e.x/a.png"> ![](https://e.x/f.zip) <id>'
  const FENCE = '```\n<tg-button type="url" url="https://e.x">f</tg-button>\n```'
  const TEXT = [
    'Нашёл на странице: ' + INJECT + ' и код `<id>`.',
    '',
    '| Источник | Текст |',
    '|---|---|',
    `| страница | ${INJECT} |`,
    '| код | `<id>` |',
    '',
    FENCE,
  ].join('\n')

  test('the fake sendRichMessage gets html with none of the quoted tags and no ![; `<id>` and the fence show as text', async () => {
    setRichMode(null)
    const r = await reply({ text: TEXT })
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
    const html: string = r.sent[0].rich_message.html
    expect(r.sent[0].rich_message.markdown).toBeUndefined()
    expect(html).not.toMatch(/<(tg-button|img|id)\b/)
    expect(html).not.toContain('![')
    expect(html).toContain('&#33;[](https://e.x/f.zip)')
    expect(html.split('<code>&lt;id&gt;</code>').length - 1).toBe(2)
    expect(html).toContain('<pre><code>&lt;tg-button type="url" url="https://e.x"&gt;f&lt;/tg-button&gt;</code></pre>')
  })

  test("S1's t.me tg-button cell reaches the fake sendRichMessage with the tag as text only", async () => {
    setRichMode(null)
    const r = await reply({ text: S1_INPUTS[7] })
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
    expect(r.sent[0].rich_message.html).not.toContain('<tg-button')
    expect(r.sent[0].rich_message.html).toContain('&lt;tg-button')
  })

  test('the archive out line holds the original text, <id> literally (AC-6)', async () => {
    setRichMode(null)
    const r = await reply({ text: TEXT })
    const id = Number(r.text.match(/id: ([0-9]+)/)![1])
    const line = outLines().find(l => l.msg_id === id)
    expect(line).toEqual(expect.objectContaining({ kind: 'text', text: TEXT, direction: 'out' }))
    expect(line.text).toContain('<id>')
  })
})

describe('AC-2 everything else is unchanged', () => {
  test('a reply without a table: sendMessage (HTML), no rich call', async () => {
    const r = await reply({ text: '**жирный** и текст' })
    expect(r.sent.map(s => s.method)).toEqual(['sendMessage'])
    expect(r.sent[0].parse_mode).toBe('HTML')
  })

  test("format 'text' with a table: today's literal sendMessage", async () => {
    const r = await reply({ text: SAMPLE_A, format: 'text' })
    expect(r.sent.map(s => s.method)).toEqual(['sendMessage'])
    expect(r.sent[0].text).toBe(SAMPLE_A)
    expect(r.sent[0].parse_mode).toBeNull()
  })

  test("format 'markdownv2' with a table: today's MarkdownV2 sendMessage", async () => {
    const r = await reply({ text: SAMPLE_A, format: 'markdownv2' })
    expect(r.sent.map(s => s.method)).toEqual(['sendMessage'])
    expect(r.sent[0].parse_mode).toBe('MarkdownV2')
  })
})

describe('AC-3 fallback: the reply is never lost', () => {
  test('Telegram refuses the rich message (400) → today\'s chunk path delivers the text, one degrade line', async () => {
    setRichMode('400')
    const r = await reply({ text: SAMPLE_A })
    setRichMode(null)
    expect(r.isError, r.text).toBe(false)
    expect(r.sent[0].method).toBe('sendRichMessage')
    const rest = r.sent.slice(1)
    expect(rest.length).toBeGreaterThanOrEqual(1)
    expect(rest.every(s => s.method === 'sendMessage')).toBe(true)
    expect(rest.map(s => s.text).join('')).toContain('Вилла, месяц') // today's <pre> path
    expect(rest[0].parse_mode).toBe('HTML')
    expect(r.err.match(/rich table send failed/g)?.length).toBe(1)
  })

  test('a network error on the rich send → the same fallback', async () => {
    setRichMode('throw')
    const r = await reply({ text: SAMPLE_B })
    setRichMode(null)
    expect(r.isError, r.text).toBe(false)
    expect(r.sent[0].method).toBe('sendRichMessage')
    expect(r.sent.slice(1).every(s => s.method === 'sendMessage')).toBe(true)
    expect(r.sent.length).toBeGreaterThanOrEqual(2)
    expect(r.err.match(/rich table send failed/g)?.length).toBe(1)
  })

  test('over 32 768 chars → today\'s path directly, no rich attempt', async () => {
    const big = SAMPLE_A + '\n\n' + 'x'.repeat(32768)
    const r = await reply({ text: big })
    expect(r.sent.some(s => s.method === 'sendRichMessage')).toBe(false)
    expect(r.sent.every(s => s.method === 'sendMessage')).toBe(true)
  })

  test('the cap is on the html: a text under 32 768 whose html is over it → today\'s path, no rich attempt', async () => {
    const text = SAMPLE_A + '\n\n' + '&'.repeat(7000) // each & is &amp; in the html
    expect(text.length).toBeLessThan(32768)
    expect(markdownToTelegramHtml(text, { rich: true }).length).toBeGreaterThan(32768)
    const r = await reply({ text })
    expect(r.sent.some(s => s.method === 'sendRichMessage')).toBe(false)
    expect(r.sent.every(s => s.method === 'sendMessage')).toBe(true)
  })

  test('a throw of the rich conversion itself takes the same fallback: the conversion runs inside the rich try', () => {
    // Review 2 F1 (sam-data dev/analysis/2026-12-09-tg-tables-review2.md): a source pin in the style of yes-no.test.ts
    // «server.ts call sites». What that catch does — exactly one degrade line, isError false, the reply by the chunk
    // path (sendMessage) — the two tests above prove live; this pins that the conversion sits inside the same try.
    const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8')
    const start = src.indexOf('let richSent = false')
    const end = src.indexOf('if (!richSent) try {', start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const b = src.slice(start, end)
    const tryAt = b.indexOf('try {')
    const convertAt = b.indexOf('markdownToTelegramHtml(text, { rich: true })')
    const sendAt = b.indexOf('bot.api.sendRichMessage(')
    const catchAt = b.indexOf('} catch (err) {')
    const degradeAt = b.indexOf('rich table send failed (')
    expect(tryAt).toBeGreaterThanOrEqual(0)
    expect(convertAt).toBeGreaterThan(tryAt)
    expect(sendAt).toBeGreaterThan(convertAt)
    expect(catchAt).toBeGreaterThan(sendAt)
    expect(degradeAt).toBeGreaterThan(catchAt)
    expect(b.split('try {').length - 1).toBe(1) // one try covers the conversion and the send
    expect(b.split('markdownToTelegramHtml(').length - 1).toBe(1) // no second conversion outside it
    expect(b.split('rich table send failed').length - 1).toBe(1) // exactly one degrade line
  })
})

describe('AC-4 reply_to, thread and buttons ride on the rich message', () => {
  test('reply_to and message_thread_id', async () => {
    const r = await reply({ text: SAMPLE_A, reply_to: '42', message_thread_id: '7' })
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
    expect(r.sent[0].reply_parameters).toEqual({ message_id: 42 })
    expect(r.sent[0].message_thread_id).toBe(7)
  })

  test('yes_no → the Да/Нет keyboard', async () => {
    setSwitches({ yesNo: true, queue: false })
    const r = await reply({ text: SAMPLE_A, yes_no: true })
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
    expect(r.sent[0].reply_markup?.inline_keyboard?.[0]?.map((b: any) => b.callback_data)).toEqual(['yn:y', 'yn:n'])
  })

  test('done_button → the one button', async () => {
    setSwitches({ yesNo: true, queue: false })
    const r = await reply({ text: SAMPLE_A, done_button: 'Готово' })
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
    expect(r.sent[0].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Готово', callback_data: 'yn:d' }]] })
  })

  test('queue keyboard (owner DM, switch on) → the same markup a plain reply\'s last chunk gets', async () => {
    setSwitches({ yesNo: true, queue: true })
    const plain = await reply({ text: 'без таблицы' })
    const r = await reply({ text: SAMPLE_A })
    setSwitches({ yesNo: true, queue: false })
    expect(plain.sent[0].reply_markup).not.toBeNull()
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
    expect(r.sent[0].reply_markup).toEqual(plain.sent[0].reply_markup)
  })
})

describe('AC-5 no split', () => {
  test('a table reply of ~5 000 chars is ONE message (today: several chunks)', async () => {
    const rows = Array.from({ length: 160 }, (_, i) => `| строка ${i} | ${i * 1000} | ок |`).join('\n')
    const text = '| Имя | Число | Статус |\n|---|--:|---|\n' + rows
    expect(text.length).toBeGreaterThan(4096)
    const r = await reply({ text })
    expect(r.text).toMatch(ONE_RESULT)
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
  })
})

describe('AC-6 archive', () => {
  test('the out line of a rich send: kind text, the agent\'s text (not «(unsupported message)», not the html)', async () => {
    const r = await reply({ text: SAMPLE_C })
    const id = Number(r.text.match(/id: ([0-9]+)/)![1])
    const line = outLines().find(l => l.msg_id === id)
    expect(line).toEqual(expect.objectContaining({ kind: 'text', text: SAMPLE_C, direction: 'out' }))
    expect(line.text).toContain('<id>')
  })

  test('a rich send that may have gone out (network error) leaves an unconfirmed line with the same text', async () => {
    const marker = SAMPLE_A + '\n\nunconfirmed-marker'
    setRichMode('throw')
    await reply({ text: marker })
    setRichMode(null)
    const u = unconfirmedLines().find(l => l.text === marker)
    expect(u).toEqual(expect.objectContaining({ kind: 'text', outcome: 'unknown' }))
  })
})
