// access-lock.server.test.ts — D-528(b) end to end through the REAL server.ts (AC-1, AC-7):
// a child `bun server.ts` in locked mode against a fake Bot API.
//
// server.ts itself reads neither an env var nor a setting to switch locked mode on, so the TEST — never
// server.ts — makes the child believe it runs in a client container: a bun --preload sets
// process.platform to 'linux' and rewrites access-lock.ts's LOCK_DIR constant to a temp
// folder as the module loads. Production code has no seam for this. (The same bun --preload
// lever, planted deliberately, can turn locked mode OFF — the known limit in access-lock.ts.)
//
// STATE ISOLATION: HOME, TELEGRAM_STATE_DIR and the lock folder all live in a mkdtemp dir.

import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OWNER = 111222333
const FRIEND = 777000111 // allowed by the home copy only
const G = -1001234567

// `inbox` = a file the test appends updates to while the server runs, instead of the fixed `updates`.
function preloadSource(lockDir: string, callsLog: string, updates: unknown[], inbox?: string): string {
  return /* ts */ `
import { appendFileSync, readFileSync } from 'fs'
import { plugin } from 'bun'
Object.defineProperty(process, 'platform', { value: 'linux' })
plugin({
  name: 'test-lock-dir',
  setup(build) {
    build.onLoad({ filter: /access-lock\\.ts$/ }, async args => {
      const src = await Bun.file(args.path).text()
      const out = src.replace("'/etc/sam-telegram-access'", ${JSON.stringify(JSON.stringify(lockDir))})
      if (out === src) throw new Error('test preload: LOCK_DIR constant not found')
      return { contents: out, loader: 'ts' }
    })
  },
})
const CALLS_LOG = ${JSON.stringify(callsLog)}
let served = false
const INBOX = ${JSON.stringify(inbox ?? '')}
let taken = 0
const fake = async (url: any, init?: any) => {
  const method = String(url).split('/').pop()!
  appendFileSync(CALLS_LOG, method + '\\n')
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'bot', username: 'test_bot' }
  else if (method === 'getUpdates') {
    if (INBOX) {
      await new Promise(r => setTimeout(r, 100))
      const all = JSON.parse(readFileSync(INBOX, 'utf8'))
      result = all.slice(taken)
      taken = all.length
    } else if (!served) { served = true; result = ${JSON.stringify(updates)} }
    else { await new Promise(r => setTimeout(r, 300)); result = [] }
  } else if (method.startsWith('send')) result = { message_id: 99, date: 0, chat: { id: 1, type: 'private' } }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = fake as any
require('node-fetch').default = fake
`
}

function dm(updateId: number, from: number, text: string) {
  return {
    update_id: updateId,
    message: {
      message_id: 10 + updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: from, type: 'private' },
      from: { id: from, is_bot: false, first_name: 'u', username: 'u' + from },
      text,
    },
  }
}

function groupMsg(updateId: number, from: number, text: string) {
  return {
    update_id: updateId,
    message: {
      message_id: 10 + updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: G, type: 'supergroup', title: 'g' },
      from: { id: from, is_bot: false, first_name: 'u', username: 'u' + from },
      text,
    },
  }
}

function reaction(updateId: number, from: number) {
  return {
    update_id: updateId,
    message_reaction: {
      chat: { id: from, type: 'private' },
      message_id: 5,
      user: { id: from, is_bot: false, first_name: 'u' },
      date: Math.floor(Date.now() / 1000),
      old_reaction: [],
      new_reaction: [{ type: 'emoji', emoji: '👍' }],
    },
  }
}

async function runLocked(opts: {
  lock: Record<string, unknown> | null
  configOwner: string
  updates: unknown[]
}): Promise<{ notifications: string[]; stderr: string; homeBefore: string; homeAfter: string; lockFiles: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'tg-locked-'))
  try {
    const lockDir = join(dir, 'lock')
    mkdirSync(lockDir)
    if (opts.lock) writeFileSync(join(lockDir, 'access.json'), JSON.stringify(opts.lock))
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir)
    const home = JSON.stringify({
      dmPolicy: 'pairing',
      allowFrom: [String(OWNER), String(FRIEND)],
      groups: { [String(G)]: { requireMention: false, allowFrom: [] } },
      pending: {},
    })
    writeFileSync(join(stateDir, 'access.json'), home)
    const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: opts.configOwner } }))
    const callsLog = join(dir, 'calls.log')
    writeFileSync(callsLog, '')
    const preload = join(dir, 'preload.ts')
    writeFileSync(preload, preloadSource(lockDir, callsLog, opts.updates))
    const child = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
      cwd: import.meta.dir,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        // both are ignored in locked mode (spec AC-1)
        TELEGRAM_STATE_DIR: stateDir,
        TELEGRAM_ACCESS_MODE: 'static',
        TELEGRAM_BOT_TOKEN: '1:test',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    await new Promise(r => setTimeout(r, 2500))
    child.kill()
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    const notifications: string[] = []
    for (const line of out.split('\n')) {
      if (!line.trim()) continue
      try {
        const msg = JSON.parse(line)
        if (msg.method === 'notifications/claude/channel') notifications.push(msg.params.content)
      } catch {}
    }
    expect(readFileSync(callsLog, 'utf8'), `server never polled: ${err}`).toContain('getUpdates')
    return {
      notifications,
      stderr: err,
      homeBefore: home,
      homeAfter: readFileSync(join(stateDir, 'access.json'), 'utf8'),
      lockFiles: readdirSync(lockDir).sort(),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const LOCK = {
  dmPolicy: 'allowlist',
  allowFrom: [String(OWNER)],
  groups: { [String(G)]: { requireMention: false, allowFrom: [String(OWNER)] } },
  ownerChatId: String(OWNER),
}

describe('server.ts in locked mode (D-528(b))', () => {
  test('the lock decides: the home-only friend is dropped (DM, group, reaction); the owner gets through', async () => {
    const r = await runLocked({
      lock: LOCK,
      configOwner: String(OWNER),
      updates: [
        dm(1, FRIEND, 'friend dm'),
        groupMsg(2, FRIEND, 'friend group'),
        reaction(3, FRIEND),
        dm(4, OWNER, 'owner dm'),
        groupMsg(5, OWNER, 'owner group'),
      ],
    })
    expect(r.stderr).toContain('access locked by the host')
    expect(r.notifications).toContain('owner dm')
    expect(r.notifications).toContain('owner group')
    expect(r.notifications.join('\n')).not.toContain('friend')
    expect(r.notifications.length).toBe(2) // the friend's reaction did not get through either
    expect(r.homeAfter).toBe(r.homeBefore) // the home copy is never written (no prune / seenGroups)
    expect(r.lockFiles).toEqual(['access.json'])
  }, 15000)

  test('no lock file → nothing delivered, not even the owner; one stderr line', async () => {
    const r = await runLocked({ lock: null, configOwner: String(OWNER), updates: [dm(1, OWNER, 'owner dm'), dm(2, FRIEND, 'f')] })
    expect(r.notifications).toEqual([])
    expect(r.stderr).toContain('delivering nothing')
    expect(r.homeAfter).toBe(r.homeBefore)
    expect(r.lockFiles).toEqual([])
  }, 15000)

  test('config owner edited to the friend → every update dropped, one stderr line (AC-7)', async () => {
    const r = await runLocked({
      lock: { ...LOCK, allowFrom: [String(OWNER), String(FRIEND)] },
      configOwner: String(FRIEND),
      updates: [dm(1, OWNER, 'owner dm'), dm(2, FRIEND, 'friend dm')],
    })
    expect(r.notifications).toEqual([])
    expect(r.stderr.split('\n').filter(l => l.includes('update dropped')).length).toBe(1)
  }, 15000)
})

// D-1565: the client's own word on his groups, written while the server runs.
describe('server.ts in locked mode: the client\'s own groups (D-1565)', () => {
  const ANNA = 444555666
  const EVERY = -1001111111111 // the host's list: an old «everyone»
  const PEOPLE = -1002222222222 // the host's list: the owner and Anna
  const SUPPORT = -1003333333333 // ours
  const NEW = -1004444444444 // only the client's file knows it
  const mine = { team: true, requireMention: false, allowFrom: ['none'] }

  test('the Mac\'s groups wake as before; the file connects, narrows and silences at the next message; a broken one leaves only ours', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-own-groups-'))
    let child: ReturnType<typeof Bun.spawn> | null = null
    try {
      const lockDir = join(dir, 'lock')
      mkdirSync(lockDir)
      writeFileSync(join(lockDir, 'access.json'), JSON.stringify({
        dmPolicy: 'allowlist',
        allowFrom: [String(OWNER)],
        ownerChatId: String(OWNER),
        groups: {
          [EVERY]: { requireMention: false, allowFrom: [] },
          [PEOPLE]: { team: true, requireMention: true, allowFrom: ['none'], people: [String(ANNA)] },
          [SUPPORT]: { requireMention: true, allowFrom: ['none'] },
        },
      }))
      const data = join(dir, 'Workspace', 'ClaudeProjects', 'sam-data')
      mkdirSync(join(data, 'state'), { recursive: true })
      writeFileSync(join(data, 'config.json'), JSON.stringify({ user: { telegram_chat_id: String(OWNER) } }))
      const stateDir = join(dir, 'state')
      mkdirSync(stateDir)
      const inbox = join(dir, 'inbox.json')
      writeFileSync(inbox, '[]')
      const callsLog = join(dir, 'calls.log')
      writeFileSync(callsLog, '')
      const preload = join(dir, 'preload.ts')
      writeFileSync(preload, preloadSource(lockDir, callsLog, [], inbox))
      const server = Bun.spawn(['bun', '--preload', preload, join(import.meta.dir, 'server.ts')], {
        cwd: import.meta.dir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_BOT_TOKEN: '1:test' },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      child = server
      const out: any[] = []
      void (async () => {
        let buf = ''
        for await (const chunk of server.stdout) {
          buf += new TextDecoder().decode(chunk)
          const lines = buf.split('\n')
          buf = lines.pop()!
          for (const line of lines) if (line.trim()) out.push(JSON.parse(line))
        }
      })()
      const until = async (what: string, ok: () => unknown) => {
        const end = Date.now() + 15000
        while (!ok()) {
          if (Date.now() > end) throw new Error(`timeout: ${what}`)
          await Bun.sleep(50)
        }
      }
      let rpcId = 0
      const rpc = async (method: string, params: unknown) => {
        const id = ++rpcId
        server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        await until(method, () => out.some(m => m.id === id))
        return out.find(m => m.id === id)
      }
      const queue: unknown[] = []
      let update = 0
      /** One batch of messages, then a DM of the owner: when it arrives, the batch is through. Returns who woke. */
      async function batch(...msgs: [chat: number, from: number, text: string][]): Promise<string[]> {
        const seen = out.length
        const marker = `done ${update}`
        for (const [chat, from, text] of [...msgs, [OWNER, OWNER, marker] as const]) {
          const n = ++update
          queue.push({
            update_id: n,
            message: {
              message_id: 100 + n,
              date: Math.floor(Date.now() / 1000),
              chat: { id: chat, type: chat < 0 ? 'supergroup' : 'private', ...(chat < 0 ? { title: 'g' } : {}) },
              from: { id: from, is_bot: false, first_name: 'u' },
              text,
              ...(text.startsWith('@test_bot') ? { entities: [{ type: 'mention', offset: 0, length: 9 }] } : {}),
            },
          })
        }
        writeFileSync(inbox + '.tmp', JSON.stringify(queue))
        renameSync(inbox + '.tmp', inbox)
        const woken = () => out.slice(seen).filter(m => m.method === 'notifications/claude/channel').map(m => m.params.content as string)
        await until(marker, () => woken().includes(marker))
        return woken().filter(c => c !== marker)
      }
      const file = (text: string) => writeFileSync(join(data, 'state', 'tg-groups.json'), text)

      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

      // No file: as before.
      expect(await batch([EVERY, ANNA, 'anyone here'], [PEOPLE, ANNA, '@test_bot do it'], [NEW, OWNER, 'new group'])).toEqual(['anyone here', '@test_bot do it'])

      file(JSON.stringify({ groups: { [NEW]: mine, [EVERY]: mine } }))
      expect(await batch([NEW, OWNER, 'connected'], [EVERY, ANNA, 'still anyone?'], [EVERY, OWNER, 'only me']))
        // Anna gives no task there any more; «every message» only reads hers, by ids (2026-12-30-groups-topics-spec.md R2).
        .toEqual(['connected', expect.stringContaining(`a new message in group ${EVERY}, msg `), 'only me'])

      file(JSON.stringify({ groups: { [NEW]: mine, [EVERY]: mine, [PEOPLE]: null } }))
      expect(await batch([PEOPLE, ANNA, '@test_bot again'], [NEW, OWNER, 'here'])).toEqual(['here'])

      file('{')
      expect(await batch([NEW, OWNER, 'broken: new'], [EVERY, OWNER, 'broken: every'], [PEOPLE, ANNA, '@test_bot broken'])).toEqual([])
      const ours = await rpc('tools/call', { name: 'reply', arguments: { chat_id: String(SUPPORT), text: 'hi support' } })
      expect(ours.result.isError ?? false).toBe(false)
      const theirs = await rpc('tools/call', { name: 'reply', arguments: { chat_id: String(EVERY), text: 'hi' } })
      expect(theirs.result.isError).toBe(true)
    } finally {
      child?.kill()
      await child?.exited
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)
})
