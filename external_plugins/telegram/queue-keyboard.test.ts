/**
 * D-1161 — the attach rule of the queue keyboard (queue-keyboard.ts) and the one settings reader (yes-no.ts settingOn).
 * Pure: no network, no live sam-data; settingOn runs against a temp HOME whose core path holds a tiny sam_data.py fixture.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { QUEUE_KEYBOARD, QUEUE_KEYBOARD_SWITCH, queueKeyboardFor } from './queue-keyboard'
import { settingOn, yesNoButtonsOn } from './yes-no'

const OWNER = '111111111'

describe('queueKeyboardFor — the attach rule', () => {
  test("owner's DM + no inline markup + switch on → the queue keyboard", () => {
    expect(queueKeyboardFor(OWNER, OWNER, false, () => true)).toEqual(QUEUE_KEYBOARD)
  })
  test('switch off → none', () => {
    expect(queueKeyboardFor(OWNER, OWNER, false, () => false)).toBeNull()
  })
  test('inline markup (yes_no / done_button) → none, and the switch is not even read', () => {
    let read = 0
    expect(queueKeyboardFor(OWNER, OWNER, true, () => { read++; return true })).toBeNull()
    expect(read).toBe(0)
  })
  test('a group id → none, switch not read', () => {
    let read = 0
    expect(queueKeyboardFor('-1001000000001', OWNER, false, () => { read++; return true })).toBeNull()
    expect(read).toBe(0)
  })
  test("another person's DM → none, switch not read", () => {
    let read = 0
    expect(queueKeyboardFor('222222222', OWNER, false, () => { read++; return true })).toBeNull()
    expect(read).toBe(0)
  })
  test('r2 f12: a resolved owner id that is not private (negative, = the chat id) → none, switch not read', () => {
    let read = 0
    expect(queueKeyboardFor('-1001000000001', '-1001000000001', false, () => { read++; return true })).toBeNull()
    expect(queueKeyboardFor('0111111111', '0111111111', false, () => { read++; return true })).toBeNull()
    expect(read).toBe(0)
  })
  test('no owner id known → none', () => {
    expect(queueKeyboardFor(OWNER, undefined, false, () => true)).toBeNull()
    expect(queueKeyboardFor('', '', false, () => true)).toBeNull()
  })
})

describe('QUEUE_KEYBOARD — pinned (second copy: core tools/tg-send.sh --keyboard queue)', () => {
  test('exactly [С нового][Дальше] in one row, resize_keyboard: true, nothing else', () => {
    // toEqual is exact on the keys: a changed label, order or row, resize_keyboard, or any added property fails it.
    expect(QUEUE_KEYBOARD).toEqual({ keyboard: [[{ text: 'С нового' }, { text: 'Дальше' }]], resize_keyboard: true })
  })
  test('the switch key', () => {
    expect(QUEUE_KEYBOARD_SWITCH).toBe('queue-keyboard')
  })
})

// settingOn (architect 2026-11-25-d1161-architect.md §2 B): stdin null, stderr discarded, stdout capped; `true` → on,
// `false` → off and no line, anything else → off + ONE fixed line whose class never carries reader text.
let home: string
let tools: string
const errs: string[] = []
const realWrite = process.stderr.write.bind(process.stderr)
function fixture(body: string) {
  writeFileSync(join(tools, 'sam_data.py'), body)
}
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'tg-queue-kb-unit-'))
  tools = join(home, 'Workspace', 'ClaudeProjects', 'sam-core', 'tools')
  mkdirSync(tools, { recursive: true })
  ;(process.stderr as any).write = (s: any) => { errs.push(String(s)); return true }
})
afterAll(() => {
  ;(process.stderr as any).write = realWrite
  rmSync(home, { recursive: true, force: true })
})

const NOTE = 'no queue keyboard, message sent without it'
const LINE = (cls: string) => `telegram channel: queue-keyboard unresolved (${cls}) — ${NOTE}\n`
// A reader that answers only the exact strict argv (AC-6 a): anything else exits 9.
const STRICT = (body: string) =>
  `import sys\nif sys.argv[1:] != ["config-get", "--strict", "queue-keyboard"]:\n    sys.exit(9)\n${body}`

describe('settingOn — the strict queue read (AC-6, AC-10 contract)', () => {
  const lines: string[] = []
  const sink = (l: string) => { lines.push(l) }
  const read = (timeoutMs?: number) => settingOn('queue-keyboard', home, undefined, NOTE, { strict: true, warn: sink, ...(timeoutMs ? { timeoutMs } : {}) })

  test('AC-6a: the argv is exactly config-get --strict queue-keyboard; `true` → on, no line', () => {
    lines.length = 0
    fixture(STRICT('print("true")\n'))
    expect(read()).toBe(true)
    expect(lines).toEqual([])
  })
  test('AC-6a: the plain read (yes-no-buttons) asks config-get <key> without --strict', () => {
    lines.length = 0
    fixture('import sys\nif sys.argv[1:] != ["config-get", "yes-no-buttons"]:\n    sys.exit(9)\nprint("true")\n')
    expect(yesNoButtonsOn(home, undefined, { warn: sink })).toBe(true)
    expect(lines).toEqual([])
  })
  test('AC-6e: a valid `false` → off, zero lines', () => {
    lines.length = 0
    fixture(STRICT('print("false")\n'))
    expect(read()).toBe(false)
    expect(lines).toEqual([])
  })
  for (const [name, body, cls] of [
    ['exit 1 (strict refusal / unknown key)', 'import sys\nprint("sam_data.py: settings: override \'queue-keyboard\': wrong type", file=sys.stderr)\nsys.exit(1)\n', 'exit 1'],
    ['exit 3', 'import sys\nsys.exit(3)\n', 'exit 3'],
    ['junk', 'print("maybe")\n', 'unexpected output'],
    ['`true` with extra text', 'print("true yes")\n', 'unexpected output'],
    ['output over maxBuffer', 'import sys\nsys.stdout.write("x" * 100000)\n', 'output too large'],
    ['killed by a signal', 'import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n', 'signal SIGKILL'],
  ] as const) {
    test(`AC-6d ${name} → off + exactly the one class line`, () => {
      lines.length = 0
      fixture(STRICT(body))
      expect(read()).toBe(false)
      expect(lines).toEqual([LINE(cls)])
    })
  }
  test('AC-6d no core at all → off + one line (exit 2 from python on a missing script)', () => {
    lines.length = 0
    expect(settingOn('queue-keyboard', home, join(home, 'nowhere'), NOTE, { strict: true, warn: sink })).toBe(false)
    expect(lines).toEqual([LINE('exit 2')])
  })
  for (const [name, body] of [
    ['sleeps past the deadline', 'import time\ntime.sleep(8)\nprint("true")\n'],
    ['ignores SIGTERM', 'import signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(8)\nprint("true")\n'],
    ['a descendant keeps stdout open after printing true', 'import subprocess, sys\nsubprocess.Popen(["sleep", "8"])\nprint("true")\nsys.stdout.flush()\n'],
  ] as const) {
    test(`AC-6d/g ${name} → off + the one timeout line, back within the deadline`, () => {
      lines.length = 0
      fixture(STRICT(body))
      const t0 = Date.now()
      expect(read(1000)).toBe(false)
      expect(Date.now() - t0).toBeLessThan(3000)
      expect(lines).toEqual([LINE('timeout')])
    }, 15000)
  }
  test('AC-6d the spawn seam throws → off + the one «read threw» line, nothing thrown', () => {
    lines.length = 0
    const boom = (() => { throw new Error('spawn exploded SECRET_MARK') }) as any
    expect(settingOn('queue-keyboard', home, undefined, NOTE, { strict: true, spawn: boom, warn: sink })).toBe(false)
    expect(lines).toEqual([LINE('read threw')])
  })
  test('AC-6d the spawn reports an error → off + the one «spawn error» line', () => {
    lines.length = 0
    const enoent = (() => ({ error: Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }), status: null, signal: null, stdout: null })) as any
    expect(settingOn('queue-keyboard', home, undefined, NOTE, { strict: true, spawn: enoent, warn: sink })).toBe(false)
    expect(lines).toEqual([LINE('spawn error')])
  })
  test('AC-6d (unit only) a throwing sink → off, nothing thrown (a failed read and a thrown read)', () => {
    const badSink = () => { throw new Error('stderr is broken') }
    const boom = (() => { throw new Error('spawn exploded') }) as any
    expect(settingOn('queue-keyboard', home, undefined, NOTE, { strict: true, spawn: boom, warn: badSink })).toBe(false)
    fixture(STRICT('import sys\nsys.exit(1)\n'))
    expect(settingOn('queue-keyboard', home, undefined, NOTE, { strict: true, warn: badSink })).toBe(false)
  })
  test('AC-6f reader markers (token, private text, control characters) on stdout and stderr never reach the line', () => {
    lines.length = 0
    errs.length = 0
    fixture(STRICT('import os, sys\nm = "TOKEN=" + os.environ.get("QK_TOKEN_MARK", "") + " PRIVMARK_7731 \\x1b[31m\\x07"\nprint(m)\nprint(m, file=sys.stderr)\nsys.exit(1)\n'))
    process.env.QK_TOKEN_MARK = '1:fake-token-marker'
    try {
      expect(read()).toBe(false)
    } finally {
      delete process.env.QK_TOKEN_MARK
    }
    expect(lines).toEqual([LINE('exit 1')])
    const all = lines.join('') + errs.join('')
    for (const m of ['1:fake-token-marker', 'PRIVMARK_7731', '\x1b', '\x07']) expect(all).not.toContain(m)
  })
  test('default sink: one line on process.stderr', () => {
    errs.length = 0
    fixture(STRICT('print("maybe")\n'))
    expect(settingOn('queue-keyboard', home, undefined, NOTE, { strict: true })).toBe(false)
    expect(errs).toEqual([LINE('unexpected output')])
  })
})
