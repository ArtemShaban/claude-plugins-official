// tg-edit-buttons — unit tests of the keyboard memory and its feeder (edit-keyboard.ts).
import { describe, test, expect } from 'bun:test'
import { SUFFIX_KEPT, SUFFIX_NOT_KEPT, createKeyboardMemory, editSuffix } from './edit-keyboard'

const KB = [[{ text: 'Готово', callback_data: 'yn:d' }]]
const msg = (id: number, kb?: unknown, extra: Record<string, unknown> = {}) => ({
  message_id: id, date: 1, chat: { id: 111, type: 'private' }, text: 't', ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}), ...extra,
})
function run(t: ReturnType<typeof createKeyboardMemory>['transformer'], method: string, result: unknown, payload: unknown = {}, ok = true) {
  const prev = async () => (ok ? { ok: true, result } : { ok: false, error_code: 400, description: 'x' })
  return t(prev as any, method as any, payload as any)
}

describe('keyboard memory feeder', () => {
  test('a returned Message with an inline keyboard is stored; one without it deletes the entry', async () => {
    const m = createKeyboardMemory({ log: () => {} })
    await run(m.transformer, 'sendMessage', msg(5, KB))
    expect(m.get('111', 5)).toEqual(KB)
    expect(m.get(111, 5)).toEqual(KB)
    await run(m.transformer, 'editMessageText', msg(5))
    expect(m.get('111', 5)).toBeUndefined()
  })

  test('an array result (sendMediaGroup) is walked; non-Message results and failed calls change nothing', async () => {
    const m = createKeyboardMemory({ log: () => {} })
    await run(m.transformer, 'sendMediaGroup', [msg(1, KB), msg(2)])
    expect(m.get('111', 1)).toEqual(KB)
    expect(m.get('111', 2)).toBeUndefined()
    await run(m.transformer, 'editMessageReplyMarkup', true)
    await run(m.transformer, 'editMessageText', msg(1), {}, false)
    expect(m.get('111', 1)).toEqual(KB)
  })

  test('business (secretary) messages are never stored', async () => {
    const m = createKeyboardMemory({ log: () => {} })
    await run(m.transformer, 'sendMessage', msg(7, KB), { business_connection_id: 'b' })
    await run(m.transformer, 'sendMessage', msg(8, KB, { business_connection_id: 'b' }))
    expect(m.size()).toBe(0)
  })

  test('capped LRU: the oldest entry goes first', async () => {
    const m = createKeyboardMemory({ log: () => {}, max: 2 })
    await run(m.transformer, 'sendMessage', msg(1, KB))
    await run(m.transformer, 'sendMessage', msg(2, KB))
    await run(m.transformer, 'editMessageReplyMarkup', msg(1, KB)) // touch 1
    await run(m.transformer, 'sendMessage', msg(3, KB))
    expect(m.get('111', 2)).toBeUndefined()
    expect(m.get('111', 1)).toEqual(KB)
    expect(m.get('111', 3)).toEqual(KB)
  })

  test('the feeder never throws: a failure inside it is one log line and the result is returned unchanged', async () => {
    const lines: string[] = []
    const m = createKeyboardMemory({ log: l => lines.push(l) })
    const res = { ok: true, get result(): unknown { throw new Error('boom') } }
    const out = await m.transformer((async () => res) as any, 'sendMessage' as any, {} as any)
    expect(out).toBe(res as any)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('keyboard memory update failed (sendMessage): boom')
  })
})

describe('editSuffix', () => {
  test('nothing passed → empty; passed and returned → kept; passed but gone → not kept', () => {
    expect(editSuffix(false, msg(1, KB))).toBe('')
    expect(editSuffix(true, msg(1, KB))).toBe(SUFFIX_KEPT)
    expect(editSuffix(true, msg(1))).toBe(SUFFIX_NOT_KEPT)
    expect(editSuffix(true, true)).toBe(SUFFIX_NOT_KEPT)
  })
})

describe('only the reply tool\'s own keyboards are remembered (review F1)', () => {
  const PERM = [[{ text: 'See more', callback_data: 'perm:more:abcde' }, { text: '✅ Allow', callback_data: 'perm:allow:abcde' }, { text: '❌ Deny', callback_data: 'perm:deny:abcde' }]]
  test('yes_no, done, answered mark and checklist are stored; permission, mixed, url-only and empty keyboards are not (and delete an old entry)', async () => {
    const m = createKeyboardMemory({ log: () => {} })
    const own = [
      [[{ text: 'Да', callback_data: 'yn:y' }, { text: 'Нет', callback_data: 'yn:n' }]],
      KB,
      [[{ text: '✅ Готово', callback_data: 'yn:x' }]],
      [[{ text: 'A', callback_data: 'yn:1' }], [{ text: 'B', callback_data: 'yn:8' }]],
      [[{ text: '☐ a', callback_data: 'chk:0' }], [{ text: '☑ b', callback_data: 'chk:1' }]],
    ]
    for (const [i, kb] of own.entries()) {
      await run(m.transformer, 'sendMessage', msg(10 + i, kb))
      expect(m.get('111', 10 + i)).toEqual(kb)
    }
    const foreign = [PERM, [[{ text: 'Да', callback_data: 'yn:y' }, { text: '✅ Allow', callback_data: 'perm:allow:abcde' }]], [[{ text: 'site', url: 'https://example.com' }]], []]
    for (const kb of foreign) {
      await run(m.transformer, 'sendMessage', msg(20, KB))
      await run(m.transformer, 'editMessageText', msg(20, kb))
      expect(m.get('111', 20)).toBeUndefined()
    }
  })
})
