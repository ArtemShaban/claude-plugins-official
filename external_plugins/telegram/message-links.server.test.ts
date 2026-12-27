/**
 * Every address a person can open in a Telegram message reaches the wake and the archives (owner tg 64253, 64254):
 * the real server.ts against a fake Bot API (preload; no network, no real token), booted ONCE for every case.
 * Spec: sam-data dev/specs/2026-12-26-tg-whole-messages-spec.md §3, AC-1…AC-7 and AC-9. All texts are invented.
 *
 * STATE ISOLATION: HOME, TELEGRAM_STATE_DIR, IDEA_INBOX_DIR and the access-lock dir are inside a fresh mkdtemp dir;
 * nothing under the real ~/.claude, ~/Workspace or /etc is read or written.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111111111
const MEMBER = 444444444
const TEAM = -1001112220001
const BUF = -1001112220002
const IDEAS = -1001112220003
const IDEAS_THREAD = 5
const NOW_S = Math.floor(Date.now() / 1000)
const A = 'https://example.org/sheet/1?a=b&c=d#gid=0'
const B = 'https://example.org/sheet/2'

const chatOf = (id: number) => ({ id, type: 'supergroup', title: 'g' })
function msg(id: number, from: number, extra: Record<string, unknown>, chat: Record<string, unknown> = { id: from, type: 'private' }) {
  return {
    update_id: id,
    message: { message_id: id, from: { id: from, is_bot: false, first_name: 'u', username: 'u' + from }, chat, date: NOW_S, ...extra },
  }
}
/** `words` behind `url` inside `text`, as Telegram sends it (UTF-16 offsets). */
const link = (text: string, words: string, url: string) => ({ type: 'text_link', offset: text.indexOf(words), length: words.length, url })
const file = (id: string) => ({ file_id: id, file_unique_id: 'u' + id, file_size: 5 })
const FWD = { type: 'user', sender_user: { id: 555555555, is_bot: false, first_name: 'Fwd' }, date: NOW_S - 86400 }

const TWO = '👩‍💻🙂 first sheet and second sheet.'
const TWO_WANT = `👩‍💻🙂 first sheet (${A}) and second sheet (${B}).`
const CAP = 'see the plan here'
const CAP_WANT = `see the plan (${A}) here`
const cap = { caption: CAP, caption_entities: [link(CAP, 'the plan', A)] }
const word = (extra = {}) => ({ text: CAP, entities: [link(CAP, 'the plan', A)], ...extra })
const LONG = 'x'.repeat(290) + ' in link ' + 'y'.repeat(50) + ' late link'
const PLAIN = 'open https://example.org/x and example.org/y 🙂\n  «as is»'
const MENTION = 'look here @test_bot please'
const RICH = {
  blocks: [
    { type: 'paragraph', text: ['read ', { type: 'url', text: { type: 'bold', text: 'para' }, url: 'https://example.org/p' }, ' now'] },
    { type: 'table', cells: [[{ text: { type: 'url', text: 'cell', url: 'https://example.org/t' }, align: 'left', valign: 'top' }, { text: 'plain', align: 'left', valign: 'top' }]] },
    { type: 'list', items: [{ label: '•', blocks: [{ type: 'paragraph', text: { type: 'url', text: 'item', url: 'https://example.org/l' } }] }] },
    { type: 'buttons', buttons: [{ text: 'Open', url: 'https://example.org/b' }, { text: 'Press', callback_data: 'x' }] },
  ],
}
const RICH_WANT = 'read para (https://example.org/p) now\ncell (https://example.org/t) | plain\n• item (https://example.org/l)\nOpen (https://example.org/b) | Press'

const replyTo = (id: number, extra: Record<string, unknown>) => ({
  reply_to_message: { message_id: id, date: NOW_S, chat: { id: OWNER, type: 'private' }, from: { id: 1, is_bot: true, first_name: 'b', username: 'test_bot' }, ...extra },
})

const UPDATES = [
  msg(40, OWNER, { forward_origin: FWD, text: TWO, entities: [{ type: 'bold', offset: 0, length: 9 }, link(TWO, 'first sheet', A), link(TWO, 'second sheet', B)] }),
  msg(41, OWNER, { photo: [{ ...file('P1'), width: 1, height: 1 }], ...cap }),
  msg(42, OWNER, { document: { ...file('D1'), file_name: 'a.pdf' }, ...cap }),
  msg(43, OWNER, { voice: { ...file('V1'), duration: 2 }, ...cap, reply_markup: { inline_keyboard: [[{ text: 'Go', url: B }]] } }),
  msg(44, OWNER, { audio: { ...file('AU1'), duration: 2 }, ...cap }),
  msg(45, OWNER, { video: { ...file('VI1'), duration: 2, width: 1, height: 1 }, ...cap }),
  msg(46, OWNER, { voice: { ...file('BROKEN'), duration: 2 }, ...cap }), // the transcript fails → the placeholder
  msg(47, MEMBER, word(), chatOf(TEAM)), // no @bot: archive only
  msg(48, MEMBER, word(), chatOf(BUF)), // a context-buffer group: buffer line
  msg(49, OWNER, word({ message_thread_id: IDEAS_THREAD, is_topic_message: true }), { ...chatOf(IDEAS), is_forum: true }),
  msg(50, OWNER, { text: 'and this?', ...replyTo(12, word()) }),
  msg(51, OWNER, { text: 'and that?', ...replyTo(13, { text: LONG, entities: [link(LONG, 'in link', A), link(LONG, 'late link', B)] }) }),
  msg(52, OWNER, { rich_message: RICH }),
  msg(53, OWNER, { text: 'pick', reply_markup: { inline_keyboard: [[{ text: 'Site\nnow', url: A }, { text: 'No', callback_data: 'n' }], [{ text: 'App', web_app: { url: B } }]] } }),
  msg(54, OWNER, { text: 'pick', reply_markup: { inline_keyboard: [[{ text: 'No', callback_data: 'n' }]] } }),
  msg(55, OWNER, { text: PLAIN, entities: [{ type: 'url', offset: 5, length: 21 }, link(PLAIN, 'example.org/y', 'https://example.org/y/')] }),
  msg(56, OWNER, { text: MENTION, entities: [link(MENTION, 'here', A), { type: 'mention', offset: 10, length: 9 }] }, chatOf(TEAM)),
  msg(57, OWNER, { text: 'look here', entities: [link('look here', 'here', 'https://example.org/@test_bot')] }, chatOf(TEAM)),
  msg(58, OWNER, { checklist: { title: 'secret' }, reply_markup: { inline_keyboard: [[{ text: 'secret', url: A }]] } }), // unreadable kind: the label only
]

let dir: string
let archive: string
let stateDir: string
let ideaDir: string
let stderr = ''
const notifications: any[] = []

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tg-message-links-e2e-'))
  stateDir = join(dir, 'state')
  ideaDir = join(dir, 'ideas')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ideaDir, { recursive: true })
  writeFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: 'allowlist',
    allowFrom: [String(OWNER)],
    groups: {
      [String(TEAM)]: { team: true, requireMention: true, allowFrom: ['none'] },
      [String(BUF)]: { requireMention: true, allowFrom: [], contextBuffer: true },
      [String(IDEAS)]: { requireMention: false, allowFrom: [], asyncThreads: [String(IDEAS_THREAD)] },
    },
    pending: {},
  }))
  const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
  archive = join(data, 'state', 'tg-archive')
  const stub = join(dir, 'transcribe-stub.sh')
  writeFileSync(stub, `#!/bin/sh\ngrep -q BROKEN "$1" && exit 1\necho spoken words\n`)
  chmodSync(stub, 0o755)

  const preload = join(dir, 'fake-bot-api.ts')
  writeFileSync(preload, /* ts */ `
import { plugin } from 'bun'
// LOCK_DIR (and the co-owners file under it) → a path inside the test dir that does not exist.
plugin({
  name: 'test-lock-dir',
  setup(build) {
    build.onLoad({ filter: /access-lock\\.ts$/ }, async args => {
      const src = await Bun.file(args.path).text()
      const out = src.replace("'/etc/sam-telegram-access'", ${JSON.stringify(JSON.stringify(join(dir, 'no-lock')))})
      if (out === src) throw new Error('test preload: LOCK_DIR constant not found')
      return { contents: out, loader: 'ts' }
    })
  },
})
const UPDATES = ${JSON.stringify(UPDATES)}
let served = false
let next = 900
const fake = async (url: any, init?: any) => {
  const u = String(url)
  if (u.includes('/file/bot')) return new Response('BYTES ' + u.split('/').pop())
  const method = u.split('/').pop()!
  let payload: any = {}
  try { payload = JSON.parse(init?.body ?? '{}') } catch {}
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') {
    if (!served) { served = true; result = UPDATES }
    else { await new Promise(r => setTimeout(r, 300)); result = [] }
  } else if (method === 'getFile') {
    result = { file_id: payload.file_id, file_unique_id: 'u' + payload.file_id, file_size: 5, file_path: 'files/' + payload.file_id + '.oga' }
  } else if (method.startsWith('send')) {
    result = { message_id: next++, date: ${NOW_S}, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`)
  const child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
    cwd: import.meta.dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      TELEGRAM_STATE_DIR: stateDir,
      TELEGRAM_BOT_TOKEN: '1:test',
      SAM_TRANSCRIBE_CMD: stub,
      IDEA_INBOX_DIR: ideaDir,
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  await new Promise(r => setTimeout(r, 6000))
  child.kill()
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  stderr = err
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    try {
      const m = JSON.parse(line)
      if (m.method === 'notifications/claude/channel') notifications.push(m.params)
    } catch {}
  }
}, 30000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const jsonl = (p: string): Record<string, any>[] => readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
function archived(chat: number, id: number): Record<string, any>[] {
  const d = join(archive, String(chat))
  if (!existsSync(d)) return []
  return readdirSync(d).filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n)).flatMap(n => jsonl(join(d, n))).filter(l => l.msg_id === id)
}
const wakes = (id: number) => notifications.filter(n => n.meta?.message_id === String(id))

/** Exactly one archive line and one wake of an owner's DM message, with these texts. */
function both(id: number, want: string, wake = want) {
  expect(archived(OWNER, id).map(l => l.text), stderr).toEqual([want])
  expect(wakes(id).map(w => w.content)).toEqual([wake])
}

describe('AC-1 — links behind words', () => {
  test('a forwarded text: both addresses, each right after its word, emoji before them do not shift them', () => {
    both(40, TWO_WANT)
    expect(wakes(40)[0].meta.forward_author).toBeDefined()
  })
})

describe('AC-2 — a link in a caption', () => {
  for (const [id, kind] of [[41, 'photo'], [42, 'document'], [44, 'audio'], [45, 'video']] as const) {
    test(kind, () => both(id, CAP_WANT))
  }
  test('voice with a transcript (its URL button last), and as a placeholder', () => {
    both(43, `${CAP_WANT}\n[buttons: Go → ${B}]`, `${CAP_WANT}\n\nspoken words\n[buttons: Go → ${B}]`)
    both(46, CAP_WANT)
    expect(wakes(46)[0].meta.transcript_source).toBeUndefined()
  })
})

describe('AC-3 — the readers other than the wake', () => {
  test('a team-group message without @bot → the archive line, no wake', () => {
    expect(archived(TEAM, 47).map(l => l.text), stderr).toEqual([CAP_WANT])
    expect(wakes(47)).toEqual([])
  })
  test('a context-buffer group → the buffer line', () => {
    expect(jsonl(join(stateDir, 'group-buffer', `${BUF}.jsonl`)).map(l => l.text), stderr).toEqual([CAP_WANT])
  })
  test('an idea topic → the idea record', () => {
    expect(jsonl(join(ideaDir, 'inbox.jsonl')).map(l => l.text), stderr).toEqual([CAP_WANT])
    expect(wakes(49)).toEqual([])
  })
})

describe('AC-4 — a reply to a message with a hidden link', () => {
  test('the address is in reply_to_text, wake and archive', () => {
    expect(wakes(50)[0]?.meta.reply_to_text, stderr).toBe(CAP_WANT)
    expect(archived(OWNER, 50)[0].reply_to_text).toBe(CAP_WANT)
  })
  test('the words are cut to 300 first: a link inside is whole, one beyond is absent whole', () => {
    expect(wakes(51)[0]?.meta.reply_to_text, stderr).toBe(`${'x'.repeat(290)} in link (${A}) y`)
  })
})

describe('AC-5 — a rich message', () => {
  test('a link in a paragraph, a table cell and a list item, and a URL button → four addresses', () => both(52, RICH_WANT))
})

describe('AC-6 — URL buttons', () => {
  test('the last line names each address; a line break in a caption is a space', () => both(53, `pick\n[buttons: Site now → ${A} | App → ${B}]`))
  test('buttons without an address add nothing', () => both(54, 'pick'))
  test('a kind the plugin cannot read still passes only its label', () => both(58, '(checklist)'))
})

describe('AC-7 — nothing to add', () => {
  test('a visible address gets no second copy; the text is the same byte for byte', () => both(55, PLAIN))
})

describe('AC-9 — the wake decision reads the raw text', () => {
  test('a link before @bot does not hide the mention', () => {
    expect(wakes(56).map(w => w.content), stderr).toEqual([`look here (${A}) @test_bot please`])
  })
  test('@bot inside a hidden address is not a mention', () => {
    expect(archived(TEAM, 57).length, stderr).toBe(1)
    expect(wakes(57)).toEqual([])
  })
})
