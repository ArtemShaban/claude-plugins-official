/**
 * D-1286 (spec sam-data dev/analysis/2026-12-10-tg-silent-spec.md AC-1..AC-3): the reply tool's `silent` flag, run for
 * real — server.ts against a fake Bot API (preload; no network, no real token), driven over MCP stdio with
 * `tools/call reply`. Observed: every Bot API send payload (JSON or multipart) and the tool result.
 *   silent: true  → EVERY send of the call carries disable_notification: true (text chunks, rich table, checklist,
 *                   photo, document, voice with caption, the separate voice bubble).
 *   absent/false  → NO send carries a disable_notification key.
 *   + as_owner_to → a tool error, zero Bot API sends.
 *
 * STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and TMPDIR are a fresh mkdtemp dir; the settings reader finds no
 * sam_data.py under that HOME (switches off, one stderr line); TTS is a tiny fake script that writes a few bytes.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111111111

let dir: string
let callsLog: string
let pngFile: string
let pdfFile: string
let child: ReturnType<typeof Bun.spawn> | null = null
let stdoutBuf = ''
let stderr = ''
const responses = new Map<number, any>()
let nextId = 10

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
  dir = mkdtempSync(join(tmpdir(), 'tg-silent-e2e-'))
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const tmpX = join(dir, 'tmpx')
  mkdirSync(tmpX, { recursive: true })
  // A chunk limit of 600: a 700-char text is two chunks; a 1100-char text is too long for a voice caption (1024).
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist', allowFrom: [String(OWNER)], pending: {}, textChunkLimit: 600, chunkMode: 'length', groups: {},
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  const files = join(dir, 'files')
  mkdirSync(files, { recursive: true })
  pngFile = join(files, 'pic.png')
  pdfFile = join(files, 'doc.pdf')
  writeFileSync(pngFile, 'png-bytes')
  writeFileSync(pdfFile, 'pdf-bytes')
  const tts = join(dir, 'fake-tts.sh')
  writeFileSync(tts, 'printf OggS > "$2"\n')

  callsLog = join(dir, 'sends.log')
  writeFileSync(callsLog, '')
  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { appendFileSync } from 'fs'
const LOG = ${JSON.stringify(callsLog)}
let next = 700
// The body of a send: a JSON string (no file) or a multipart stream (InputFile). Multipart → its plain form fields.
async function payloadOf(init: any): Promise<Record<string, unknown>> {
  const b = init?.body
  if (b == null) return {}
  if (typeof b === 'string') { try { return JSON.parse(b) } catch { return {} } }
  let raw = ''
  try {
    const parts: Uint8Array[] = []
    for await (const c of b as any) parts.push(typeof c === 'string' ? new TextEncoder().encode(c) : new Uint8Array(c))
    raw = Buffer.concat(parts).toString('latin1')
  } catch { try { raw = await new Response(b).text() } catch {} }
  const out: Record<string, unknown> = { __multipart: true }
  const re = /name="([^"]+)"\\r\\n\\r\\n([^\\r]*)\\r\\n/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) out[m[1]] = m[2]
  return out
}
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') { await new Promise(r => setTimeout(r, 100)); result = [] }
  else if (method.startsWith('send')) {
    const payload = await payloadOf(init)
    const id = next++
    appendFileSync(LOG, JSON.stringify({
      method,
      has_dn: Object.prototype.hasOwnProperty.call(payload, 'disable_notification'),
      dn: payload.disable_notification ?? null,
      caption: payload.caption ?? null,
      multipart: payload.__multipart === true,
    }) + '\\n')
    result = { message_id: id, date: 1, chat: { id: ${OWNER}, type: 'private' }, text: 'x' }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TMPDIR: tmpX, TELEGRAM_STATE_DIR: stateDir,
      TELEGRAM_BOT_TOKEN: '1:test', SAM_TTS_CMD: `sh ${tts}`,
    },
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

const TWO_CHUNKS = 'a'.repeat(350) + ' ' + 'b'.repeat(349) // 700 chars → two 600-limit chunks
const NO_CAPTION = 'c'.repeat(550) + ' ' + 'd'.repeat(549) // 1100 chars → too long for a caption → text + bubble
const TABLE = '| a | b |\n|---|---|\n| 1 | 2 |'

// Each case: the reply args (without silent) and the sends it must make, in order.
const CASES: [string, Record<string, unknown>, string[]][] = [
  ['two-chunk text', { text: TWO_CHUNKS }, ['sendMessage', 'sendMessage']],
  ['rich table', { text: TABLE }, ['sendRichMessage']],
  ['checklist', { text: 'list', checklist: ['one', 'two'] }, ['sendMessage']],
  ['files: .png + .pdf', { text: 'see', files: [] }, ['sendMessage', 'sendPhoto', 'sendDocument']],
  ['voice with caption', { text: 'short voice', voice: true }, ['sendVoice']],
  ['text + separate voice bubble', { text: NO_CAPTION, voice: true }, ['sendMessage', 'sendMessage', 'sendVoice']],
]
function withFiles(args: Record<string, unknown>): Record<string, unknown> {
  return Array.isArray(args.files) ? { ...args, files: [pngFile, pdfFile] } : args
}

describe('reply silent: true — every send of the call is silent (AC-1)', () => {
  for (const [name, args, methods] of CASES) {
    test(name, async () => {
      const r = await reply({ ...withFiles(args), silent: true })
      expect(r.isError, r.text + stderr.slice(-1500)).toBe(false)
      expect(r.sent.map(s => s.method)).toEqual(methods)
      for (const s of r.sent) {
        expect(s.has_dn, JSON.stringify(s)).toBe(true)
        expect(String(s.dn)).toBe('true')
      }
      if (name === 'voice with caption') expect(r.sent[0].caption).toBe('short voice')
      if (name === 'text + separate voice bubble') expect(r.sent[2].caption).toBeNull()
    })
  }
})

describe('reply without silent, and silent: false — no disable_notification key anywhere (AC-2)', () => {
  for (const flag of [{}, { silent: false }]) {
    for (const [name, args, methods] of CASES) {
      test(`${JSON.stringify(flag)} ${name}`, async () => {
        const r = await reply({ ...withFiles(args), ...flag })
        expect(r.isError, r.text + stderr.slice(-1500)).toBe(false)
        expect(r.sent.map(s => s.method)).toEqual(methods)
        for (const s of r.sent) expect(s.has_dn, JSON.stringify(s)).toBe(false)
      })
    }
  }
})

describe('silent + as_owner_to → refused, nothing sent (AC-3)', () => {
  test('tool error naming silent; zero Bot API sends', async () => {
    const r = await reply({ text: 'hi', as_owner_to: '555', silent: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('silent')
    expect(r.sent.length).toBe(0)
  })
})

describe('the reply schema names silent (discoverability)', () => {
  test('tools/list → reply.inputSchema.properties.silent is a boolean with a description', async () => {
    const r = await rpc('tools/list', {})
    const replyTool = r.result.tools.find((t: any) => t.name === 'reply')
    expect(replyTool.inputSchema.properties.silent.type).toBe('boolean')
    expect(replyTool.inputSchema.properties.silent.description).toContain('.claude/rules/telegram.md')
  })
})
