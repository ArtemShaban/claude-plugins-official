/**
 * Tables as native Telegram tables (rich messages, Bot API 10.1) — the pure parts.
 * Spec: sam-data dev/analysis/2026-12-09-tg-tables-spec.md §2, §3 (AC-6, AC-8 offline part).
 * Owner (tg 56986 item 5): «ну сделай по красоте...узнай как красиво телеграм может отображать и сделай красиво».
 *
 * - hasMarkdownTable: the SAME rule today's `<pre>` wrap uses (header row + separator row), one function.
 * - The archive of a rich send: kind text + the sent markdown (today: «(unsupported message)»), both the
 *   out line and the unconfirmed line.
 *
 * STATE ISOLATION: pure functions only; no file, no network, nothing under the real ~/Workspace or ~/.claude.
 */
import { describe, test, expect } from 'bun:test'
import { hasMarkdownTable, markdownToTelegramHtml, RICH_MESSAGE_MAX } from './telegram-format'
import { outLinesFor, unconfirmedLineFor } from './chat-store'
import { SAMPLE_A, SAMPLE_B, SAMPLE_C } from './rich-table.fixtures'


describe('hasMarkdownTable — the one table rule', () => {
  test('samples A, B, C hold a table', () => {
    expect(hasMarkdownTable(SAMPLE_A)).toBe(true)
    expect(hasMarkdownTable(SAMPLE_B)).toBe(true)
    expect(hasMarkdownTable(SAMPLE_C)).toBe(true)
  })

  test('no table: prose, a lone pipe line, a separator without a header, a list', () => {
    expect(hasMarkdownTable('просто текст')).toBe(false)
    expect(hasMarkdownTable('a | b\nи дальше текст')).toBe(false)
    expect(hasMarkdownTable('---\n| a | b |')).toBe(false)
    expect(hasMarkdownTable('- один\n- два')).toBe(false)
    expect(hasMarkdownTable('')).toBe(false)
  })

  test('a table inside a fenced code block is code, not a table (same as the <pre> path today)', () => {
    expect(hasMarkdownTable('```\n| a | b |\n|---|---|\n| 1 | 2 |\n```')).toBe(false)
  })

  test('the <pre> fallback is unchanged: the same table still becomes one <pre> block', () => {
    expect(markdownToTelegramHtml(SAMPLE_A)).toBe(`<pre>${SAMPLE_A}</pre>`)
  })

  test('the rich limit is Telegram\'s 32 768 characters', () => {
    expect(RICH_MESSAGE_MAX).toBe(32768)
  })
})

const NOW = new Date('2026-12-09T10:00:00.000Z')
// What Telegram returns for sendRichMessage: a Message with rich_message and NO text.
const richResult = (id: number) => ({ message_id: id, date: 1796800000, chat: { id: 111111111, type: 'private' }, rich_message: { blocks: [] } })

describe('archive of a rich send (AC-6)', () => {
  test('out line: kind text, text = the sent markdown byte-for-byte (<id> kept literally, AC-8 offline)', () => {
    const lines = outLinesFor('sendRichMessage', { chat_id: '111111111', rich_message: { markdown: SAMPLE_C } }, richResult(5), NOW)
    expect(lines.length).toBe(1)
    expect(lines[0].line.kind).toBe('text')
    expect(lines[0].line.text).toBe(SAMPLE_C)
    expect(lines[0].line.text).toContain('<id>')
    expect(lines[0].line.msg_id).toBe(5)
  })

  test('unconfirmed line of a rich send carries the same text', () => {
    const u = unconfirmedLineFor('sendRichMessage', { chat_id: '111111111', rich_message: { markdown: SAMPLE_A } }, NOW, 'timeout')
    expect(u?.line.kind).toBe('text')
    expect(u?.line.text).toBe(SAMPLE_A)
  })

  test('other sends keep their label (a plain sendMessage, a rich message without markdown)', () => {
    const plain = outLinesFor('sendMessage', { chat_id: '1', text: 'hi' }, { message_id: 1, date: 1, chat: { id: 1 }, text: 'hi' }, NOW)
    expect(plain[0].line).toEqual(expect.objectContaining({ kind: 'text', text: 'hi' }))
    const blocks = outLinesFor('sendRichMessage', { chat_id: '1', rich_message: { blocks: [] } }, richResult(2), NOW)
    expect(blocks[0].line.text).toBe('(unsupported message)')
  })
})
