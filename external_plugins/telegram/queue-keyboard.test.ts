/**
 * D-1161 — the attach rule of the queue keyboard (queue-keyboard.ts) and the one settings reader (yes-no.ts settingOn).
 * Pure: no network, no live sam-data; settingOn runs against a temp HOME whose core path holds a tiny sam_data.py fixture.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { QUEUE_KEYBOARD, QUEUE_KEYBOARD_SWITCH, queueKeyboardFor } from './queue-keyboard'
import { settingOn } from './yes-no'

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

// settingOn: the same contract yesNoButtonsOn had, for any key.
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

describe('settingOn — one reader, any key; failure = off + one stderr line (AC-6)', () => {
  const ECHO = (out: string, code = 0) => `import sys\nif sys.argv[1:] != ["config-get", "queue-keyboard"]:\n    sys.exit(3)\nprint(${JSON.stringify(out)})\nsys.exit(${code})\n`
  test('prints true → on, no stderr', () => {
    errs.length = 0
    fixture(ECHO('true'))
    expect(settingOn('queue-keyboard', home)).toBe(true)
    expect(errs).toEqual([])
  })
  test('prints false → off, no stderr', () => {
    errs.length = 0
    fixture(ECHO('false'))
    expect(settingOn('queue-keyboard', home)).toBe(false)
    expect(errs).toEqual([])
  })
  test('unknown key (exit 1) → off + one stderr line naming the key and the off note', () => {
    errs.length = 0
    fixture('import sys\nprint("sam_data.py: settings: unknown key", file=sys.stderr)\nsys.exit(1)\n')
    expect(settingOn('queue-keyboard', home, undefined, 'no queue keyboard, message sent without it')).toBe(false)
    expect(errs.length).toBe(1)
    expect(errs[0]).toContain('queue-keyboard unresolved (exit 1')
    expect(errs[0]).toContain('no queue keyboard, message sent without it')
  })
  test('other output → off + one line', () => {
    errs.length = 0
    fixture(ECHO('yes'))
    expect(settingOn('queue-keyboard', home)).toBe(false)
    expect(errs.length).toBe(1)
  })
  test('no core at all → off + one line', () => {
    errs.length = 0
    expect(settingOn('queue-keyboard', home, join(home, 'nowhere'))).toBe(false)
    expect(errs.length).toBe(1)
  })
  test('timeout (5 s) → off + one line', () => {
    errs.length = 0
    fixture('import time\ntime.sleep(8)\nprint("true")\n')
    const t0 = Date.now()
    expect(settingOn('queue-keyboard', home)).toBe(false)
    expect(Date.now() - t0).toBeLessThan(7500)
    expect(errs.length).toBe(1)
    expect(errs[0]).toContain('queue-keyboard unresolved (')
  }, 15000)
})

// D-1161 fix round 1 — f3 (degraded read ≠ plain false), f4 (the read and the sink never throw), f5 (hard deadline).
describe('settingOn — degraded reads, thrown errors, hard deadline (r1 f3 f4 f5)', () => {
  const lines: string[] = []
  const sink = (l: string) => { lines.push(l) }
  const PRINT_FALSE_WITH_STDERR = (stderrText: string) =>
    `import sys\nprint(${JSON.stringify(stderrText)}, file=sys.stderr)\nprint("false")\n`

  test('f3 invalid overrides object (core prints false + «overrides ignored») → off + ONE degraded line', () => {
    lines.length = 0
    fixture(PRINT_FALSE_WITH_STDERR("sam_data.py: settings: overrides must be an object — overrides ignored, defaults apply"))
    expect(settingOn('queue-keyboard', home, undefined, 'no queue keyboard', { warn: sink })).toBe(false)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('queue-keyboard unresolved (degraded read')
  })
  test("f3 wrong-typed queue override (core prints false + «override 'queue-keyboard' ignored») → off + ONE degraded line", () => {
    lines.length = 0
    fixture(PRINT_FALSE_WITH_STDERR("sam_data.py: settings: override 'queue-keyboard' ignored — wrong type str (must be true/false); the default applies"))
    expect(settingOn('queue-keyboard', home, undefined, 'no queue keyboard', { warn: sink })).toBe(false)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('degraded read')
  })
  test("f3 another key's override ignored + a valid false for this key → plain false, no line", () => {
    lines.length = 0
    fixture(PRINT_FALSE_WITH_STDERR("sam_data.py: settings: override 'topic-gate' ignored — wrong type str; the default applies"))
    expect(settingOn('queue-keyboard', home, undefined, 'x', { warn: sink })).toBe(false)
    expect(lines).toEqual([])
  })
  test('f3 a valid false with a quiet stderr → off, no line', () => {
    lines.length = 0
    fixture('print("false")\n')
    expect(settingOn('queue-keyboard', home, undefined, 'x', { warn: sink })).toBe(false)
    expect(lines).toEqual([])
  })
  test('f3 a separate nonzero exit → off + one line', () => {
    lines.length = 0
    fixture('import sys\nprint("boom", file=sys.stderr)\nsys.exit(3)\n')
    expect(settingOn('queue-keyboard', home, undefined, 'x', { warn: sink })).toBe(false)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('exit 3: boom')
  })

  test('f4 a synchronous read exception → off, one line, nothing thrown', () => {
    lines.length = 0
    const boom = (() => { throw new Error('spawn exploded') }) as any
    expect(settingOn('queue-keyboard', home, undefined, 'x', { spawn: boom, warn: sink })).toBe(false)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('spawn exploded')
  })
  test('f4 a throwing diagnostic sink → off, nothing thrown (read exception, and a plain failed read)', () => {
    const badSink = () => { throw new Error('stderr is broken') }
    const boom = (() => { throw new Error('spawn exploded') }) as any
    expect(settingOn('queue-keyboard', home, undefined, 'x', { spawn: boom, warn: badSink })).toBe(false)
    fixture('import sys\nsys.exit(1)\n')
    expect(settingOn('queue-keyboard', home, undefined, 'x', { warn: badSink })).toBe(false)
  })

  test('f5 a reader that ignores SIGTERM and leaves a child holding its output → back within the deadline, off + one line', () => {
    lines.length = 0
    fixture('import signal, subprocess, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nsubprocess.Popen(["sleep", "8"])\ntime.sleep(8)\nprint("true")\n')
    const t0 = Date.now()
    expect(settingOn('queue-keyboard', home, undefined, 'x', { warn: sink, timeoutMs: 500 })).toBe(false)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(lines.length).toBe(1)
  }, 15000)
})
