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
import { escapeRichMarkdown, hasMarkdownTable, markdownToTelegramHtml, RICH_MESSAGE_MAX } from './telegram-format'
import { outLinesFor, rememberRichOriginal, unconfirmedLineFor } from './chat-store'
import { SAMPLE_A, SAMPLE_B, SAMPLE_C, SAMPLE_PROBE } from './rich-table.fixtures'

// Review r1 R1 (sam-data dev/analysis/2026-12-09-tg-tables-review.md): rich markdown «can contain arbitrary HTML» and
// fetches `![](url)` media. Outside code: no raw `<`, every `![` and `$` backslash-escaped. Code stays byte-unchanged.
const INJECT = [
  '<tg-button type="callback_data" data="yn:y">x</tg-button>',
  '<img src="https://e.x/a.png">',
  '![](https://e.x/f.zip)',
  '<id>',
]
/** The text outside code holds no raw `<`, no unescaped `![` and no unescaped `$`. */
function neutral(s: string): boolean {
  return !s.includes('<') && !/(^|[^\\])!\[/.test(s) && !/(^|[^\\])\$/.test(s)
}

describe('escapeRichMarkdown — R1: untrusted text cannot make buttons, media or hidden blocks', () => {
  test('identity for samples A and B (no <, no ![, no $)', () => {
    expect(escapeRichMarkdown(SAMPLE_A)).toBe(SAMPLE_A)
    expect(escapeRichMarkdown(SAMPLE_B)).toBe(SAMPLE_B)
  })

  test('the payloads in prose and in a table cell are neutralised; code is byte-unchanged', () => {
    const fence = '```\n<tg-button type="url" url="https://e.x">f</tg-button> $5 ![](https://e.x/g.zip)\n```'
    const text = [
      'Вот что нашёл: ' + INJECT.join(' ') + ', код `<id>`.',
      '',
      '| Что | Значение |',
      '|---|---|',
      ...INJECT.map(p => `| ${p} | \`<id>\` |`),
      '',
      fence,
    ].join('\n')
    const out = escapeRichMarkdown(text)
    expect(out).toContain(fence) // the fence: byte-unchanged
    expect(out.split('`<id>`').length - 1).toBe(1 + INJECT.length) // every inline `<id>`: byte-unchanged
    const outside = out.replace(fence, '').split('`<id>`').join('')
    expect(neutral(outside)).toBe(true)
    expect(outside).toContain('&lt;tg-button type="callback_data" data="yn:y">x&lt;/tg-button>')
    expect(outside).toContain('\\![](https://e.x/f.zip)')
    expect(outside).toContain('| &lt;id> |')
  })

  test('$ amounts are escaped (rich markdown has $…$ formulas); already-escaped text stays as is', () => {
    expect(escapeRichMarkdown('$15k и $45k, $154/$200')).toBe('\\$15k и \\$45k, \\$154/\\$200')
    expect(escapeRichMarkdown('\\$5 \\![a](b) \\#x')).toBe('\\$5 \\![a](b) \\#x')
    expect(escapeRichMarkdown('a \\<b> c')).toBe('a &lt;b> c') // \< → &lt; (no raw < at all)
    expect(escapeRichMarkdown('a \\\\<b>')).toBe('a \\\\&lt;b>') // an escaped backslash does not escape the <
  })

  test('tilde fences and unclosed fences keep their content; a closed fence ends protection', () => {
    expect(escapeRichMarkdown('~~~\n<a>\n~~~\n<b>')).toBe('~~~\n<a>\n~~~\n&lt;b>')
    expect(escapeRichMarkdown('```js\n<a>')).toBe('```js\n<a>')
    expect(escapeRichMarkdown('```\n<a>\n  ```  \n<b>')).toBe('```\n<a>\n  ```  \n&lt;b>')
  })

  // Conservative: where GFM may not parse what looks like code as code, escape it too.
  test('no protection where GFM would pair or split the backticks differently', () => {
    const cases = [
      '~~~\n```\n~~~\n<b>', // a backtick line inside a tilde fence does not open a fence
      '```x`y\n<b>', // a backtick in the info string: not a fence
      '  ```\n<b>\n  ```', // indented fence opener (maybe inside a list item): not trusted
      'a ` b\n`<b>`', // an open backtick pairs across the line in the same paragraph
      '[a](x`y) `z` <b> `w`', // a backtick inside a link destination
      '[a](x "t\n`") `z` <b> `', // ... inside a multi-line link title
      '[r]: `x`\n`<b>`', // a reference definition in the chunk
      '| `a | <b> | c` |', // a table cell split inside a code span
      'a ```\n<b>\n``` c', // a mid-line ``` is not a fence opener
      'x\r```y`\r<b>', // lone CR line endings: the opener line is checked on its own
    ]
    for (const c of cases) expect(escapeRichMarkdown(c), JSON.stringify(c)).not.toContain('<b>')
    // lone CR is a line ending for GFM too: a real fence written with CR keeps its content
    expect(escapeRichMarkdown('x\r```\r<b>\r```\r<c>')).toBe('x\r```\r<b>\r```\r&lt;c>')
  })

  test('the probe text: <id> escaped in prose and cell, kept in inline code; $ escaped; tables intact', () => {
    const out = escapeRichMarkdown(SAMPLE_PROBE)
    expect(out).toContain('Номер брони — &lt;id>, в коде — `<id>`.')
    expect(out).toContain('| Бронь | &lt;id> |')
    expect(out).toContain('| Код | `<id>` |')
    expect(out).toContain('Деньги: \\$15k и \\$45k, лимит \\$154/\\$200.')
    expect(out).toContain(SAMPLE_A)
    expect(out).toContain(SAMPLE_B)
    expect(out).toContain('Палки и равно: a || b, x == y, ||это|| и ==это==.')
  })
})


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

  test('R1: the archive keeps the agent\'s original text, not the escaped markdown that was sent', () => {
    const rich = { markdown: escapeRichMarkdown(SAMPLE_C) }
    rememberRichOriginal(rich, SAMPLE_C)
    expect(rich.markdown).not.toBe(SAMPLE_C)
    const lines = outLinesFor('sendRichMessage', { chat_id: '111111111', rich_message: rich }, richResult(6), NOW)
    expect(lines[0].line.text).toBe(SAMPLE_C)
    const u = unconfirmedLineFor('sendRichMessage', { chat_id: '111111111', rich_message: rich }, NOW, 'timeout')
    expect(u?.line.text).toBe(SAMPLE_C)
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
