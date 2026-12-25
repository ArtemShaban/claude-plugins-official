/**
 * Tables as native Telegram tables — the reply tool, run for real: server.ts against a fake Bot API (preload; no
 * network, no real token), driven over MCP stdio with `tools/call reply`.
 * Spec: sam-data dev/analysis/2026-12-09-tg-tables-spec.md §3 AC-1 … AC-6, AC-8 (offline part); the payload is OUR
 * html (architect sam-data dev/analysis/2026-12-09-tg-tables-architect.md §3 AC-1).
 * Owner (tg 56986 item 5): «ну сделай по красоте...узнай как красиво телеграм может отображать и сделай красиво».
 *
 * STATE ISOLATION: HOME, TMPDIR and TELEGRAM_STATE_DIR are a fresh mkdtemp dir; the settings are a tiny
 * `sam_data.py` fixture under that HOME (config-get only). Nothing under the real ~/.claude or ~/Workspace.
 * A file `fail-mode` beside the calls log ({method: {mode, rm?, after?}}) makes the fake fail the NEXT call of a method (`after` calls pass first):
 * an HTTP code (ok:false), `throw` (network error) or `refused` (could not connect); `rm` = a file deleted at that moment.
 *
 * Second half: no hidden second send after an unknown outcome, and the photo of an unconfirmed send is kept. Spec:
 * sam-data dev/analysis/2026-12-23-tg-504-resend-spec.md §3. Owner (tg 59829): «1 - ок / 2 -ок».
 *
 * Last part: 2+ pictures of one reply go as an album. Spec: sam-data dev/specs/2026-12-24-tg-reply-album-spec.md §3
 * AC-1 … AC-7. Owner (tg 63044): «Присылай такие фотки альбомов».
 *
 * After AC-6: edit_message keeps a table a table. Spec: sam-data dev/specs/2026-12-25-tg-edit-table-spec.md §3
 * AC-1 … AC-5. Owner (tg 63666): «почему ты прислал таблицу так плохо? хотя в другие разы таблицы присылал нормально?».
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'fs'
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
let updatesFile: string
let ttsFail: string
let photo: string
let pdf: string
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
type Mode = '400' | '403' | '429' | '504' | 'throw' | 'refused'
/** The next call of each named method fails once; {} = nothing fails. */
function setFail(m: Record<string, { mode: Mode; rm?: string; after?: number }>) {
  writeFileSync(modeFile, JSON.stringify(m))
}
function setRichMode(m: '400' | 'throw' | null) {
  setFail(m == null ? {} : { sendRichMessage: { mode: m } })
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
type ToolResult = { text: string; isError: boolean; sent: any[]; err: string }
const reply = (args: Record<string, unknown>): Promise<ToolResult> => tool('reply', args)
async function tool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const before = calls().length
  const errBefore = stderr.length
  const r = await rpc('tools/call', { name, arguments: { chat_id: String(OWNER), ...args } })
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
  modeFile = join(dir, 'fail-mode')
  updatesFile = join(dir, 'updates.json')
  ttsFail = join(dir, 'tts-fail')
  const tts = join(dir, 'tts.sh')
  writeFileSync(tts, `[ -e ${ttsFail} ] && exit 3\nprintf OGG > "$2"\n`)
  photo = join(dir, 'chart.v2.PNG')
  writeFileSync(photo, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254]))
  pdf = join(dir, 'doc.pdf')
  writeFileSync(pdf, 'PDF')
  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
const UPDATES = ${JSON.stringify(updatesFile)}
const LOG = ${JSON.stringify(callsLog)}
const MODE = ${JSON.stringify(modeFile)}
let next = 500
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } })
const fake = async (url: any, init?: any) => {
  if (String(url).includes('/file/bot')) return new Response('KEPT')
  const method = String(url).split('/').pop()!
  let payload: any = {}
  const uploads: Record<string, string> = {} // attach id → file name
  if (init?.body != null && typeof init.body !== 'string') {
    // An upload: read the multipart stream to its end, as Telegram would, and take the plain fields.
    let body = ''
    for await (const c of init.body) body += Buffer.from(c).toString('latin1')
    for (const m of body.matchAll(/name="(\\w+)"\\r\\n\\r\\n([^\\r]*)/g)) payload[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8')
    for (const m of body.matchAll(/name="(\\w+)";filename=([^\\r]*)/g)) uploads[m[1]] = m[2]
  } else try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') { await new Promise(r => setTimeout(r, 200)); result = existsSync(UPDATES) ? JSON.parse(readFileSync(UPDATES, 'utf8')) : []; if ((result as any[]).length) unlinkSync(UPDATES) }
  else if (method === 'getFile') result = { file_id: payload.file_id, file_unique_id: 'u', file_size: 4, file_path: 'photos/f.jpg' }
  else if (method.startsWith('send') || method === 'editMessageText' || method === 'answerCallbackQuery') {
    const media = typeof payload.media === 'string' ? JSON.parse(payload.media) : [] // an album's items
    const files = (method === 'sendMediaGroup' ? media.map((m: any) => m.media) : [payload.photo ?? payload.document])
      .filter((a: any) => typeof a === 'string').map((a: string) => uploads[a.replace('attach://', '')])
    appendFileSync(LOG, JSON.stringify({ method, message_id: payload.message_id ?? null, files, media_types: media.map((m: any) => m.type), disable_notification: payload.disable_notification ?? null, text: payload.text ?? null, rich_message: payload.rich_message ?? null, parse_mode: payload.parse_mode ?? null, reply_markup: payload.reply_markup ?? null, reply_parameters: payload.reply_parameters ?? null, message_thread_id: payload.message_thread_id ?? null }) + '\\n')
    const fails = existsSync(MODE) ? JSON.parse(readFileSync(MODE, 'utf8')) : {}
    const fail = fails[method]
    if (fail && fail.after > 0) {
      fail.after--
      writeFileSync(MODE, JSON.stringify(fails))
    } else if (fail) {
      delete fails[method]
      writeFileSync(MODE, JSON.stringify(fails))
      if (fail.rm) unlinkSync(fail.rm)
      if (fail.mode === 'throw') throw new TypeError('fetch failed')
      if (fail.mode === 'refused') throw Object.assign(new TypeError('Unable to connect.'), { code: 'ConnectionRefused' })
      return json({ ok: false, error_code: Number(fail.mode), description: 'refused by the test' })
    }
    if (method === 'answerCallbackQuery') return json({ ok: true, result: true })
    const base = { message_id: payload.message_id ?? next++, date: 1796800000, chat: { id: Number(payload.chat_id), type: 'private' },
      ...(payload.reply_markup?.inline_keyboard ? { reply_markup: payload.reply_markup } : {}) }
    // A rich message, sent or edited, comes back with rich_message and NO text (Bot API 10.1).
    result = method === 'sendRichMessage' || payload.rich_message ? { ...base, rich_message: { blocks: [] } }
      : method === 'sendPhoto' ? { ...base, photo: [{ file_id: 'P1' }] }
      : method === 'sendMediaGroup' ? media.map((_: any, i: number) => ({ ...base, message_id: i ? next++ : base.message_id, media_group_id: 'g', photo: [{ file_id: 'P' + i }] }))
      : method === 'sendVoice' ? { ...base, voice: { file_id: 'V1' }, caption: payload.caption }
      : { ...base, text: payload.text }
  }
  return json({ ok: true, result })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TMPDIR: tmpX, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test', SAM_TTS_CMD: `sh ${tts}` },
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

  test('a network error on the rich send → one call and an error: the table may have arrived (tg 59829)', async () => {
    setRichMode('throw')
    const r = await reply({ text: SAMPLE_B })
    setRichMode(null)
    expect(r.isError, r.text).toBe(true)
    expect(r.sent.map(s => s.method)).toEqual(['sendRichMessage'])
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

// ── edit_message keeps a table a table (spec 2026-12-25-tg-edit-table) ─────────────────────────────────────────

describe('edit_message with a table', () => {
  const edit = (args: Record<string, unknown>) => tool('edit_message', { message_id: '42', ...args })

  test('AC-1 one editMessageText with the rich html, no text, no parse_mode', async () => {
    setFail({})
    const r = await edit({ text: SAMPLE_A })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toBe('edited (id: 42)')
    expect(r.sent.map(s => [s.method, s.message_id])).toEqual([['editMessageText', 42]])
    expect(r.sent[0].rich_message).toEqual({ html: markdownToTelegramHtml(SAMPLE_A, { rich: true }) })
    expect([r.sent[0].text, r.sent[0].parse_mode, r.sent[0].reply_markup]).toEqual([null, null, null])
  })

  test('AC-2 the done button stays on the table, through a second edit too', async () => {
    setFail({})
    const sent = await reply({ text: 'считаю', done_button: 'Готово' })
    const message_id = sent.text.match(/id: ([0-9]+)/)![1]
    for (const text of [SAMPLE_A, SAMPLE_B]) {
      const r = await edit({ message_id, text })
      expect(r.text).toBe(`edited (id: ${message_id}) +buttons kept`)
      expect(r.sent.length).toBe(1)
      expect(r.sent[0].rich_message).toEqual({ html: markdownToTelegramHtml(text, { rich: true }) })
      expect(r.sent[0].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Готово', callback_data: 'yn:d' }]] })
    }
  })

  for (const mode of ['400', '504', 'throw'] as const) {
    test(`AC-3 ${mode} → that one rich call and an error, never the raw table`, async () => {
      setFail({ editMessageText: { mode } })
      const r = await edit({ text: SAMPLE_A })
      setFail({})
      expect(r.isError, r.text).toBe(true)
      expect(r.text).toStartWith('edit_message failed')
      expect(r.sent.map(s => [s.method, s.text])).toEqual([['editMessageText', null]])
      expect(r.sent[0].rich_message).not.toBeNull()
    })
  }

  test("AC-4 the archive line: kind text, the agent's text, of_msg_id", async () => {
    setFail({})
    const r = await edit({ message_id: '43', text: SAMPLE_C })
    expect(r.isError, r.text).toBe(false)
    const lines = outLines().filter(l => l.of_msg_id === 43)
    expect(lines).toEqual([expect.objectContaining({ kind: 'text', text: SAMPLE_C, msg_id: 43, direction: 'out' })])
  })

  const FENCED = '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```'
  const AS_BEFORE: [string, Record<string, unknown>, string, string | null][] = [
    ['no table, auto', { text: '**жирный** и текст' }, '<b>жирный</b> и текст', 'HTML'],
    ['a table inside a code fence, auto', { text: FENCED }, '<pre><code>| a | b |\n|---|---|\n| 1 | 2 |</code></pre>', 'HTML'],
    ["a table, format 'text'", { text: SAMPLE_A, format: 'text' }, SAMPLE_A, null],
    ["a table, format 'markdownv2'", { text: SAMPLE_A, format: 'markdownv2' }, SAMPLE_A, 'MarkdownV2'],
  ]
  for (const [name, args, text, parseMode] of AS_BEFORE) {
    test(`AC-5 as before: ${name}`, async () => {
      setFail({})
      const r = await edit(args)
      expect(r.isError, r.text).toBe(false)
      expect(r.sent.map(s => [s.method, s.message_id, s.text, s.parse_mode, s.rich_message])).toEqual([['editMessageText', 42, text, parseMode, null]])
    })
  }
})

// ── no hidden second send after an unknown outcome (spec 2026-12-23-tg-504-resend) ─────────────────────────────

const NOTE = /may already be delivered.*do not send it again.*ask the person/is
const filesOf = (): string[] => {
  const d = join(archive, String(OWNER), 'files')
  return existsSync(d) ? readdirSync(d).sort() : []
}
const unconfirmedFiles = () => filesOf().filter(n => n.startsWith('unconfirmed-'))
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 25))
  if (!ok()) throw new Error(`timed out: ${what}; stderr: ${stderr.slice(-1500)}`)
}

let updateId = 1000
/** A tap on item 0 of a checklist this server just sent; resolves when the tap was answered. */
async function tapAfter(failMode: Mode | null): Promise<ToolResult> {
  setFail({})
  const c = await reply({ text: 'Список', checklist: ['раз', 'два'] })
  const id = Number(c.text.match(/id: ([0-9]+)/)![1])
  const before = calls().length
  if (failMode) setFail({ editMessageText: { mode: failMode } })
  writeFileSync(updatesFile, JSON.stringify([{
    update_id: updateId++,
    callback_query: {
      id: `q${updateId}`, chat_instance: 'ci', data: 'chk:0', from: { id: OWNER, is_bot: false, first_name: 'u' },
      message: { message_id: id, date: 1796800000, chat: { id: OWNER, type: 'private' }, text: c.sent[0].text.replace(/<[^>]+>/g, ''), reply_markup: c.sent[0].reply_markup },
    },
  }]))
  await until(() => calls().slice(before).some(x => x.method === 'answerCallbackQuery'), 'the tap is answered')
  const sent = calls().slice(before)
  const answer = sent.find(x => x.method === 'answerCallbackQuery')
  return { text: answer.text ?? '', isError: /Update failed/.test(answer.text ?? ''), sent: sent.filter(x => x !== answer && x.method !== 'answerCallbackQuery'), err: '' }
}

/** Every path that used to send a second time: [path, the failing method, run, the methods seen after a 400]. */
const PATHS: [string, string, (m: Mode) => Promise<ToolResult>, string[]][] = [
  ['reply text', 'sendMessage', () => reply({ text: '**a**' }), ['sendMessage', 'sendMessage']],
  ['reply checklist', 'sendMessage', () => reply({ text: 'Список', checklist: ['раз'] }), ['sendMessage', 'sendMessage']],
  ['reply table', 'sendRichMessage', () => reply({ text: '| a | b |\n|---|---|\n| 1 | 2 |' }), ['sendRichMessage', 'sendMessage']],
  ['reply voice with caption', 'sendVoice', () => reply({ text: 'привет', voice: true }), ['sendVoice', 'sendMessage', 'sendVoice']],
  ['edit_message', 'editMessageText', () => tool('edit_message', { message_id: '42', text: '**b**' }), ['editMessageText', 'editMessageText']],
  ['checklist tap', 'editMessageText', m => tapAfter(m), ['editMessageText', 'editMessageText']],
]

describe('OB-01, OB-02, OB-03: path × failure', () => {
  for (const [name, method, run, after400] of PATHS) {
    for (const mode of ['504', 'throw'] as const) {
      test(`${name}, ${mode} on the first attempt → one call, an error`, async () => {
        setFail({ [method]: { mode } })
        const r = await run(mode)
        expect(r.sent.map(s => s.method), r.text).toEqual([method])
        expect(r.isError, r.text).toBe(true)
        if (name.startsWith('reply')) {
          expect(r.text).toStartWith('reply failed')
          expect(r.text).toMatch(NOTE)
          expect(r.text).not.toContain('Confirmed parts')
        } else expect(r.text).not.toMatch(NOTE)
      })
    }
    test(`${name}, 400 on the first attempt → today's fallback delivers`, async () => {
      setFail({ [method]: { mode: '400' } })
      const r = await run('400')
      expect(r.isError, r.text).toBe(false)
      expect(r.sent.map(s => s.method)).toEqual(after400)
      if (after400[1] === method) expect(r.sent.map(s => s.parse_mode)).toEqual(['HTML', null])
    })
  }

  test('a failed synthesis still gives the text', async () => {
    setFail({})
    writeFileSync(ttsFail, '')
    const r = await reply({ text: 'привет', voice: true })
    rmSync(ttsFail)
    expect(r.isError, r.text).toBe(false)
    expect(r.sent.map(s => s.method)).toEqual(['sendMessage'])
  })

  test('a later part fails with 504 → the error names every delivered part, and nothing is sent after it', async () => {
    const [one, two] = ['a'.repeat(200), 'b'.repeat(150)] // two chunks (limit 200)
    setFail({ sendDocument: { mode: '504' } })
    const r = await reply({ text: one + two, format: 'text', files: [pdf, photo] })
    expect(r.sent.map(s => s.method)).toEqual(['sendMessage', 'sendMessage', 'sendDocument'])
    const ids = [one, two].map(t => outLines().find(l => l.text === t).msg_id)
    expect(r.text).toContain(`ids: ${ids.join(', ')}`)
    expect(r.text).toMatch(NOTE)
  })

  test('the second chunk fails with a network error → «after 1 of 2», the first chunk named, the note', async () => {
    setFail({ sendMessage: { mode: 'throw', after: 1 } })
    const first = 'c'.repeat(200)
    const r = await reply({ text: first + 'd'.repeat(150), files: [photo] })
    expect(r.sent.map(s => s.method)).toEqual(['sendMessage', 'sendMessage'])
    expect(r.text).toStartWith('reply failed: reply failed after 1 of 2 chunk(s) sent')
    expect(r.text).toContain(`ids: ${outLines().find(l => l.text === first).msg_id}`)
    expect(r.text).toMatch(NOTE)
  })
})

describe('OB-03: the note only when the outcome is unknown', () => {
  for (const mode of ['400', '403', '429', 'refused'] as const) {
    for (const [method, file] of [['sendPhoto', () => photo], ['sendDocument', () => pdf]] as const) {
      test(`${method}, ${mode} → a plain error, no note, no kept file`, async () => {
        const before = unconfirmedFiles().length
        setFail({ [method]: { mode } })
        const r = await reply({ text: 'смотри', files: [file()] })
        expect(r.isError).toBe(true)
        expect(r.text).toStartWith('reply failed')
        expect(r.text).not.toMatch(NOTE)
        expect(unconfirmedFiles().length).toBe(before)
      })
    }
  }
})

describe('OB-04: the photo of an unconfirmed send is kept beside its line', () => {
  for (const mode of ['504', 'throw'] as const) {
    test(`${mode} → one line, one file with the same bytes, 0600; the error names the text that went out`, async () => {
      const files = unconfirmedFiles()
      const lines = unconfirmedLines().length
      setFail({ sendPhoto: { mode } })
      const r = await reply({ text: 'график', files: [photo] })
      expect(r.sent.map(s => s.method)).toEqual(['sendMessage', 'sendPhoto'])
      expect(r.isError).toBe(true)
      expect(r.text).toStartWith('reply failed')
      expect(r.text).toMatch(NOTE)
      const textId = outLines().filter(l => l.text === 'график').at(-1).msg_id
      expect(r.text).toContain(`ids: ${textId}`)
      const added = unconfirmedLines().slice(lines)
      expect(added.length).toBe(1)
      expect(Object.keys(added[0])).toEqual(['ts', 'chat_id', 'direction', 'via', 'outcome', 'error_class', 'kind', 'text'])
      expect(added[0].kind).toBe('photo')
      const name = `unconfirmed-${added[0].ts.replace(/\D/g, '')}.PNG`
      expect(unconfirmedFiles().filter(n => !files.includes(n))).toEqual([name])
      const p = join(archive, String(OWNER), 'files', name)
      expect(readFileSync(p).equals(readFileSync(photo))).toBe(true)
      expect(statSync(p).mode & 0o777).toBe(0o600)
    })
  }

  test('a document with 504 → its line, no file', async () => {
    const files = filesOf()
    setFail({ sendDocument: { mode: '504' } })
    const r = await reply({ text: 'док', files: [pdf] })
    expect(r.text).toStartWith('reply failed')
    expect(r.text).toMatch(NOTE)
    expect(unconfirmedLines().at(-1).kind).toBe('document')
    expect(filesOf()).toEqual(files)
  })

  test('a confirmed photo → kept under its id as today, no unconfirmed file', async () => {
    const before = unconfirmedFiles()
    setFail({})
    const r = await reply({ text: 'ок', files: [photo] })
    expect(r.isError, r.text).toBe(false)
    const id = r.text.match(/ids: [0-9]+, ([0-9]+)/)![1]
    await until(() => filesOf().includes(`${id}.jpg`), 'the confirmed photo is kept')
    expect(unconfirmedFiles()).toEqual(before)
  })

  test('the source is gone at copy time → the line, one closed stderr line, the same tool error', async () => {
    const gone = join(dir, 'gone-secret-name.png')
    writeFileSync(gone, 'x')
    const files = unconfirmedFiles()
    const lines = unconfirmedLines().length
    setFail({ sendPhoto: { mode: '504', rm: gone } })
    const r = await reply({ text: 'пропал', files: [gone] })
    expect(r.text).toMatch(NOTE)
    expect(unconfirmedLines().length).toBe(lines + 1)
    expect(unconfirmedFiles()).toEqual(files)
    const errs = r.err.split('\n').filter(l => l.includes('tg-out-store'))
    expect(errs.length, r.err).toBe(1)
    expect(Object.keys(JSON.parse(errs[0])).sort()).toEqual(['action_taken', 'component', 'error_class', 'ts'])
    expect(errs[0]).not.toContain('gone-secret-name')
  })
})

// ── 2+ pictures of one reply = an album (spec 2026-12-24-tg-reply-album) ───────────────────────────────────────

describe('album: 2+ pictures of one reply', () => {
  const pics: string[] = []
  let html: string
  const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `p${from + i + 1}.png`)
  /** The picture and document sends, as [method, file names]; the text before them is checked to be there. */
  const fileSends = (r: ToolResult) => {
    expect(r.sent[0].method).toBe('sendMessage')
    return r.sent.slice(1).map(s => [s.method, s.files])
  }
  const idsOf = (r: ToolResult) => r.text.match(/^sent [0-9]+ parts \(ids: ([0-9, ]+)\)$/)![1].split(', ').map(Number)

  beforeAll(() => {
    for (let i = 1; i <= 12; i++) {
      pics.push(join(dir, `p${i}.png`))
      writeFileSync(pics[i - 1], `PICTURE ${i}`)
    }
    html = join(dir, 'page.html')
    writeFileSync(html, '<p>')
  })

  test('AC-1 text + 3 pictures → the text, one album in `files` order, four ids in that order', async () => {
    setFail({})
    const three = [pics[2], pics[0], pics[1]]
    const r = await reply({ text: 'альбом', files: three })
    expect(r.isError, r.text).toBe(false)
    expect(fileSends(r)).toEqual([['sendMediaGroup', ['p3.png', 'p1.png', 'p2.png']]])
    expect(r.sent[1].media_types).toEqual(['photo', 'photo', 'photo'])
    const ids = idsOf(r)
    expect(ids).toEqual([ids[0], ids[0] + 1, ids[0] + 2, ids[0] + 3])
    expect(ids.slice(1).map(id => outLines().find(l => l.msg_id === id)?.file_id)).toEqual(['P0', 'P1', 'P2'])
  })

  const COUNTS: [number, [string, string[]][]][] = [
    [1, [['sendPhoto', names(0, 1)]]],
    [2, [['sendMediaGroup', names(0, 2)]]],
    [10, [['sendMediaGroup', names(0, 10)]]],
    [11, [['sendMediaGroup', names(0, 10)], ['sendPhoto', names(10, 11)]]],
    [12, [['sendMediaGroup', names(0, 10)], ['sendMediaGroup', names(10, 12)]]],
  ]
  for (const [n, want] of COUNTS) {
    test(`AC-2 ${n} picture(s)`, async () => {
      setFail({})
      const r = await reply({ text: 'счёт', files: pics.slice(0, n) })
      expect(fileSends(r)).toEqual(want)
      expect(idsOf(r).length).toBe(n + 1)
    })
  }

  test('AC-3 mixed files: the album stands where its first picture stood', async () => {
    setFail({})
    const [a, b] = pics
    const album = ['sendMediaGroup', ['p1.png', 'p2.png']]
    const doc = ['sendDocument', ['doc.pdf']]
    expect(fileSends(await reply({ text: 'м', files: [html, a, b] }))).toEqual([['sendDocument', ['page.html']], album])
    expect(fileSends(await reply({ text: 'м', files: [a, b, pdf] }))).toEqual([album, doc])
    expect(fileSends(await reply({ text: 'м', files: [a, pdf, b] }))).toEqual([album, doc])
    expect(fileSends(await reply({ text: 'м', files: [a, pdf] }))).toEqual([['sendPhoto', ['p1.png']], doc])
  })

  test('AC-4 topic, reply_to and silent ride on the album; without them it has none; replyToMode off → no reply_to', async () => {
    setFail({})
    const files = pics.slice(0, 2)
    const carried = (r: ToolResult) => {
      const s = r.sent.find(x => x.method === 'sendMediaGroup')
      return [s.message_thread_id, s.reply_parameters, s.disable_notification].map(v => (v == null ? null : JSON.parse(v)))
    }
    const all = { text: 'т', files, message_thread_id: '7', reply_to: '42', silent: true }
    expect(carried(await reply(all))).toEqual([7, { message_id: 42 }, true])
    expect(carried(await reply({ text: 'т', files }))).toEqual([null, null, null])
    const accessFile = join(dir, 'state', 'access.json')
    const access = readFileSync(accessFile, 'utf8')
    writeFileSync(accessFile, JSON.stringify({ ...JSON.parse(access), replyToMode: 'off' }))
    try {
      expect(carried(await reply(all))).toEqual([7, null, true])
    } finally {
      writeFileSync(accessFile, access)
    }
  })

  for (const mode of ['400', '429', 'refused'] as const) {
    test(`AC-5 album refused (${mode}) → each of its pictures once, in order; a success with all ids`, async () => {
      const lines = unconfirmedLines().length
      setFail({ sendMediaGroup: { mode } })
      const r = await reply({ text: 'отказ', files: pics.slice(0, 3) })
      expect(r.isError, r.text).toBe(false)
      expect(fileSends(r)).toEqual([['sendMediaGroup', names(0, 3)], ...names(0, 3).map(n => ['sendPhoto', [n]])])
      expect(idsOf(r).length).toBe(4)
      expect(unconfirmedLines().length).toBe(lines)
    })
  }

  test('AC-5 the first album refused, the second goes as an album', async () => {
    setFail({ sendMediaGroup: { mode: '400' } })
    const r = await reply({ text: 'отказ', files: pics })
    expect(r.isError, r.text).toBe(false)
    expect(fileSends(r)).toEqual([['sendMediaGroup', names(0, 10)], ...names(0, 10).map(n => ['sendPhoto', [n]]), ['sendMediaGroup', names(10, 12)]])
    expect(idsOf(r).length).toBe(13)
  })

  for (const mode of ['504', 'throw'] as const) {
    test(`AC-6 album with an unknown outcome (${mode}) → no second send, the note, a line and a kept file per picture`, async () => {
      const files = unconfirmedFiles()
      const lines = unconfirmedLines().length
      setFail({ sendMediaGroup: { mode } })
      const text = `обрыв ${mode}`
      const r = await reply({ text, files: [...pics.slice(0, 3), pdf] })
      expect(fileSends(r)).toEqual([['sendMediaGroup', names(0, 3)]])
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(NOTE)
      expect(r.text).toContain(`(ids: ${outLines().find(l => l.text === text).msg_id})`)
      const added = unconfirmedLines().slice(lines)
      expect(added.map(l => l.kind)).toEqual(['photo', 'photo', 'photo'])
      expect(new Set(added.map(l => l.error_class)).size).toBe(1)
      const t0 = Date.parse(added[0].ts)
      expect(added.map(l => Date.parse(l.ts) - t0)).toEqual([0, 1, 2])
      const kept = added.map(l => `unconfirmed-${l.ts.replace(/\D/g, '')}.png`)
      expect(unconfirmedFiles().filter(n => !files.includes(n))).toEqual(kept)
      kept.forEach((n, i) => {
        const p = join(archive, String(OWNER), 'files', n)
        expect(readFileSync(p, 'utf8')).toBe(`PICTURE ${i + 1}`)
        expect(statSync(p).mode & 0o777).toBe(0o600)
      })
    })
  }

  test('AC-6 one source gone at copy time → every line, the other copies', async () => {
    const gone = join(dir, 'gone.png')
    writeFileSync(gone, 'x')
    const files = unconfirmedFiles().length
    const lines = unconfirmedLines().length
    setFail({ sendMediaGroup: { mode: '504', rm: gone } })
    const r = await reply({ text: 'пропал один', files: [gone, pics[0], pics[1]] })
    expect(r.text).toMatch(NOTE)
    expect(unconfirmedLines().length).toBe(lines + 3)
    expect(unconfirmedFiles().length).toBe(files + 2)
  })

  test('AC-7 a forbidden or an oversized file anywhere in `files` → nothing is sent', async () => {
    setFail({})
    const secret = join(dir, 'state', 'own.png')
    writeFileSync(secret, 'x')
    const big = join(dir, 'big.png')
    writeFileSync(big, '')
    truncateSync(big, 50 * 1024 * 1024 + 1)
    for (const [bad, why] of [[secret, /refusing to send/], [big, /file too large/]] as const) {
      for (const files of [[bad, pics[0], pics[1]], [pics[0], bad, pics[1]], [pics[0], pics[1], bad]]) {
        const r = await reply({ text: 'нельзя', files })
        expect(r.isError).toBe(true)
        expect(r.text).toMatch(why)
        expect(r.sent).toEqual([])
      }
    }
  })
})
