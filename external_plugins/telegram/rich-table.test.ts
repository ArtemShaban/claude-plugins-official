/**
 * Tables as native Telegram tables (rich messages, Bot API 10.1) — the pure parts.
 * Architect decision (binding): sam-data dev/analysis/2026-12-09-tg-tables-architect.md §3 — the rich message carries
 * OUR html (`markdownToTelegramHtml(text, { rich: true })`), never markdown: agent text is entity-escaped by
 * construction, so quoted text can never become a tag. AC-INV, AC-VIS, AC-SHAPE, AC-TODAY (fence `"`), archive (RF-6).
 * Owner (tg 56986 item 5): «ну сделай по красоте...узнай как красиво телеграм может отображать и сделай красиво».
 *
 * STATE ISOLATION: pure functions only; no file, no network, nothing under the real ~/Workspace or ~/.claude.
 */
import { describe, test, expect } from 'bun:test'
import { hasMarkdownTable, markdownToTelegramHtml, RICH_MESSAGE_MAX } from './telegram-format'
import { outLinesFor, rememberRichOriginal, unconfirmedLineFor } from './chat-store'
import { SAMPLE_A, SAMPLE_B, SAMPLE_C, SAMPLE_PROBE } from './rich-table.fixtures'
import { REREVIEW_CASES, S1_INPUTS } from './rich-table.corpus'

const rich = (s: string) => markdownToTelegramHtml(s, { rich: true })

/**
 * AC-INV checker: every `<…>` is one of OUR tags with only the attributes we emit; closing tags bare; attribute values
 * hold no `"`, `<`, `>`; outside tags no `<`. null = clean, else the first violation.
 */
const ALLOWED: Record<string, RegExp> = {
  a: /^ href="[^"<>]*"$/,
  b: /^$/, i: /^$/, s: /^$/, pre: /^$/, blockquote: /^$/, table: /^$/, tr: /^$/, br: /^$/,
  code: /^( class="language-[^"<>]*")?$/,
  th: /^( align="(left|center|right)")?$/,
  td: /^( align="(left|center|right)")?$/,
}
const TAG_RE = /<(\/?)([a-z0-9-]+)([^<>]*)>/g
function violation(html: string): string | null {
  for (const m of html.matchAll(TAG_RE)) {
    const [all, close, name, attrs] = m
    const rule = ALLOWED[name]
    if (!rule) return 'tag ' + all
    if (close ? attrs !== '' : !rule.test(attrs)) return 'attr ' + all
  }
  const rest = html.replace(TAG_RE, '')
  const at = rest.indexOf('<')
  return at < 0 ? null : 'stray < near ' + JSON.stringify(rest.slice(Math.max(0, at - 20), at + 30))
}

// Corpus part (2): the R1 payloads, each in prose, in a table cell, in inline code and in a fence.
const R1_PAYLOADS = ['<tg-button type="callback_data" data="yn:y">x</tg-button>', '<img src="https://e.x/a.png">', '![](https://e.x/f.zip)', '<id>']
const T = '| a | b |\n|---|---|\n'
const r1Inputs = R1_PAYLOADS.flatMap(p => [
  'Нашёл: ' + p + ' конец',
  T + '| x | ' + p + ' |',
  'код `' + p + '` и\n\n' + T + '| `' + p + '` | y |',
  T + '| x | y |\n\n```\n' + p + '\n```',
])
// Corpus part (3): every input of the deleted escapeRichMarkdown tests (branch b369731: rich-table.test.ts + the
// server R1 test). The old probe's lines are all inside the new SAMPLE_PROBE.
const escaperInputs = [
  SAMPLE_A, SAMPLE_B,
  ['Вот что нашёл: ' + R1_PAYLOADS.join(' ') + ', код `<id>`.', '', '| Что | Значение |', '|---|---|',
    ...R1_PAYLOADS.map(p => `| ${p} | \`<id>\` |`), '',
    '```\n<tg-button type="url" url="https://e.x">f</tg-button> $5 ![](https://e.x/g.zip)\n```'].join('\n'),
  '$15k и $45k, $154/$200', '\\$5 \\![a](b) \\#x', 'a \\<b> c', 'a \\\\<b>',
  '~~~\n<a>\n~~~\n<b>', '```js\n<a>', '```\n<a>\n  ```  \n<b>',
  '~~~\n```\n~~~\n<b>', '```x`y\n<b>', '  ```\n<b>\n  ```', 'a ` b\n`<b>`', '[a](x`y) `z` <b> `w`',
  '[a](x "t\n`") `z` <b> `', '[r]: `x`\n`<b>`', '| `a | <b> | c` |', 'a ```\n<b>\n``` c', 'x\r```y`\r<b>',
  'x\r```\r<b>\r```\r<c>',
  SAMPLE_PROBE,
  ['Нашёл на странице: ' + R1_PAYLOADS.join(' ') + ' и код `<id>`.', '', '| Источник | Текст |', '|---|---|',
    `| страница | ${R1_PAYLOADS.join(' ')} |`, '| код | `<id>` |', '',
    '```\n<tg-button type="url" url="https://e.x">f</tg-button>\n```'].join('\n'),
]
// Corpus part (5): seeded random docs over the architect's alphabet (runs/2026-12-09-tg-tables-architect/sim/inv.ts:
// incl. `"`, U+E000, U+E001, digits, CR, CRLF), every second one inside a table row. The LCG's high bits are used:
// its low bit alternates, so `seed % 2` there put only ~24 of 5 000 docs in a table.
const ALPHA = ['`', '``', '```', '|', '\\', '[', ']', '](', ']:', '!', '![', '$', '&', '&lt;', '&#96;', '<', '>', '"', '<b>', '</b>',
  '<tg-button type="callback_data" data="yn:y">', '<img src="https://e.x/a.png">', 'https://e.x/', 'www.', 't.me/', '~~~', '#', '- ',
  '> ', '*', '_', '~~', '\n', '\r\n', '\r', ' ', 'a', '', '', '0', '1', ' ', '(', ')', '"x"']
function randomDocs(n: number): string[] {
  let seed = 42
  const rnd = (k: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 16) % k }
  const out: string[] = []
  for (let k = 0; k < n; k++) {
    let s = ''
    const len = 5 + rnd(60)
    for (let j = 0; j < len; j++) s += ALPHA[rnd(ALPHA.length)]
    out.push(k % 2 ? '| h | g |\n|---|--:|\n| ' + s + ' |' : s)
  }
  return out
}
const CORPUS: [string, string][] = [
  ...S1_INPUTS.map((s, i): [string, string] => ['S1-' + (i + 1), s]),
  ...r1Inputs.map((s, i): [string, string] => ['R1-' + i, s]),
  ...escaperInputs.map((s, i): [string, string] => ['esc-' + i, s]),
  ...Object.entries(REREVIEW_CASES),
  ...randomDocs(5000).map((s, i): [string, string] => ['rand-' + i, s]),
]

describe('AC-INV: over the whole corpus our html holds only our tags — quoted text never becomes a tag', () => {
  test('known-bad first: a fence info string with " must not add attributes to our <code> (RF-4)', () => {
    const html = rich('```x" open tg-spoiler y="\ncode\n```')
    expect(violation(html)).toBeNull()
    expect(html).toBe('<pre><code class="language-x&quot; open tg-spoiler y=&quot;">code</code></pre>')
  })

  test('rich mode: every corpus input, 0 violations', () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(5000 + 15 + 16 + 24 + 12)
    const bad = CORPUS.map(([name, s]) => [name, violation(rich(s))]).filter(([, why]) => why != null)
    expect(bad.slice(0, 5)).toEqual([])
  })

  test('default mode (RF-4 holds in both modes): 0 violations over the same corpus', () => {
    const bad = CORPUS.map(([name, s]) => [name, violation(markdownToTelegramHtml(s))]).filter(([, why]) => why != null)
    expect(bad.slice(0, 5)).toEqual([])
  })

  test('the corpus does exercise tables: over a third of the inputs come out with a <table>', () => {
    expect(CORPUS.filter(([, s]) => rich(s).includes('<table>')).length).toBeGreaterThan(CORPUS.length / 3)
  })
})

describe('AC-VIS: what the person sees stays what the agent wrote', () => {
  test('<id> → &lt;id&gt; in prose, in a cell, in inline code in prose and in a cell', () => {
    const h = rich('Бронь <id>, код `<id>`.\n\n' + T + '| <id> | `<id>` |')
    expect(h).toContain('Бронь &lt;id&gt;, код <code>&lt;id&gt;</code>.')
    expect(h).toContain('<td>&lt;id&gt;</td><td><code>&lt;id&gt;</code></td>')
  })

  test('<u>x</u> → escaped in prose, inline code and a fence', () => {
    const h = rich('Тег <u>x</u>, `<u>x</u>`\n\n```\n<u>x</u>\n```\n\n' + T + '| <u>x</u> | y |')
    expect(h).toContain('Тег &lt;u&gt;x&lt;/u&gt;, <code>&lt;u&gt;x&lt;/u&gt;</code>')
    expect(h).toContain('<pre><code>&lt;u&gt;x&lt;/u&gt;</code></pre>')
    expect(h).toContain('<td>&lt;u&gt;x&lt;/u&gt;</td>')
    expect(h).not.toContain('<u>')
  })

  test('![](url) → &#33;[](url) in prose and in a cell (RF-5)', () => {
    expect(rich('![](https://e.x/f.zip)')).toBe('&#33;[](https://e.x/f.zip)')
    expect(rich(T + '| ![](https://e.x/f.zip) | y |')).toContain('<td>&#33;[](https://e.x/f.zip)</td>')
  })

  test('$ is not escaped (RF-7)', () => {
    expect(rich('$15k и $45k')).toBe('$15k и $45k')
    expect(rich(T + '| $154/$200 | y |')).toContain('<td>$154/$200</td>')
  })

  test("S1's t.me tg-button cell → a <td> whose text shows the tag literally", () => {
    const h = rich(S1_INPUTS[7])
    expect(h).toContain('<td>https://t.me/<code>&lt;tg-button type="callback_data" data="yn:y"&gt;Да&lt;/tg-button&gt;</code></td>')
    expect(h).not.toContain('<tg-button')
  })

  test('\\| in a cell is a literal |; a link, emphasis and code in a cell are converted on their own; no cell dropped', () => {
    const h = rich('| a | b | c |\n|---|---|---|\n| x \\| y | **b** [l](https://e.x/q) | `c` | extra |')
    expect(h).toBe('<table><tr><th>a</th><th>b</th><th>c</th></tr>'
      + '<tr><td>x | y</td><td><b>b</b> <a href="https://e.x/q">l</a></td><td><code>c</code></td><td>extra</td></tr></table>')
  })
})

describe('placeholder sentinels U+E000/U+E001 in the agent text are plain text in rich mode (review 2 F2)', () => {
  // Review 2 F2 (sam-data dev/analysis/2026-12-09-tg-tables-review2.md): the converter's own placeholder characters,
  // quoted into a reply, were read as placeholders. Inputs = the reviewer's adv2.ts and amp.ts.
  const S = (n: number) => `${n}`
  const T = '| a | b |\n|---|---|\n'
  test('a missing index next to ![ cannot bring a raw ![ back (RF-5), in prose and in a cell', () => {
    for (const s of ['x !' + S(999) + '[](https://e.x/f.zip)\n\n' + T + '| q | w |', T + '| !' + S(999) + '[](https://e.x/f.zip) | w |']) {
      const h = rich(s)
      expect(h).not.toContain('![')
      expect(h).not.toMatch(/[]/)
    }
  })
  test('tokens in later tables cannot nest earlier tables: 6 tables × 10 tokens per cell stay the size of the input', () => {
    let src = '| a |\n|---|\n| x |'
    for (let k = 1; k < 6; k++) src += '\n\n| a |\n|---|\n| ' + S(k - 1).repeat(10) + ' |'
    expect(src.length).toBe(257)
    const h = rich(src)
    expect(h.length).toBeLessThan(4 * src.length) // was 6 530 828 chars
    expect(h.split('<table>').length - 1).toBe(6)
  })
})

describe('AC-SHAPE: the samples and the probe', () => {
  test('sample A → one <table>: 3 <th> (IDR, USD right), 3 rows of <td> (numbers right), nothing else', () => {
    const r = (a: string, b: string, c: string, t: string) =>
      `<tr><${t}>${a}</${t}><${t} align="right">${b}</${t}><${t} align="right">${c}</${t}></tr>`
    expect(rich(SAMPLE_A)).toBe('<table>' + r('Статья', 'IDR', 'USD', 'th') + r('Вилла, месяц', '25 000 000', '1 540', 'td')
      + r('Байк', '2 500 000', '154', 'td') + r('Итого', '27 500 000', '1 694', 'td') + '</table>')
  })

  test('sample B → 6 columns, rating centre, the link in the last cell of row 1', () => {
    const h = rich(SAMPLE_B)
    const rows = h.match(/<tr>.*?<\/tr>/g)!
    expect(rows.length).toBe(4)
    for (const row of rows) expect(row.match(/<t[hd][ >]/g)!.length).toBe(6)
    expect(rows[0]).toContain('<th align="center">Рейтинг</th>')
    expect(rows[0]).toContain('<th align="right">Цена/ночь</th>')
    expect(rows[1]).toContain('<td align="center">9.1</td>')
    expect(rows[1]).toMatch(/<td><a href="https:\/\/example\.com\/alila">сайт<\/a><\/td><\/tr>$/)
  })

  test('sample C → <b>Итог</b>, two • lines split by <br>, &lt;id&gt;, the table', () => {
    expect(rich(SAMPLE_C)).toBe('<b>Итог</b> по месяцу:<br><br>• вилла<br>• байк<br><br>Номер брони — &lt;id&gt;, пришлю позже.\n'
      + rich(SAMPLE_A))
  })

  test('the probe: lines 1–3 split by <br>; text right after table A; no <br> next to a block; the fence keeps its text', () => {
    const h = rich(SAMPLE_PROBE)
    expect(h.startsWith('Проба таблиц. Строка 1: одна мысль.<br>Строка 2: вторая мысль, одинарный перенос выше.<br>'
      + 'Строка 3: третья мысль, одинарный перенос выше.<br><br><b>Жирный</b>, <i>курсив</i> и список:<br>• пункт один<br>'
      + '• пункт два\n<table>')).toBe(true)
    expect(h).toContain('</table>\nСтрока сразу после таблицы, без пустой строки.\n<table>')
    expect(h.match(/<table>/g)!.length).toBe(3)
    expect(h).toContain('<tr><td>Итог</td><td><b>1 694</b></td></tr>')
    expect(h).toContain('Палки и равно: a || b, x == y, ||это|| и ==это==.<br>Картинка-ссылка: &#33;[](https://example.com/a.png)\n<pre>')
    expect(h.endsWith('<pre><code>&lt;u&gt;x&lt;/u&gt; в блоке кода</code></pre>')).toBe(true)
    expect(h).not.toMatch(/<br>\s*<\/?(table|pre|blockquote)>|<\/?(table|pre|blockquote)>\s*<br>/)
  })

  test('RF-3: a blank line is an empty line; quotes and multi-line fences keep their shape', () => {
    expect(rich('a\nb\n\nc')).toBe('a<br>b<br><br>c')
    expect(rich('x\n\n> q1\n> q2\n\ny')).toBe('x\n<blockquote>q1<br>q2</blockquote>\ny')
    expect(rich('x\n```\nl1\nl2\n```\ny')).toBe('x\n<pre><code>l1\nl2</code></pre>\ny')
  })
})

describe('AC-TODAY: the default mode is unchanged except the fence-language quote (RF-4)', () => {
  test('a fence language with " now carries &quot;', () => {
    expect(markdownToTelegramHtml('```a"b\nx\n```')).toBe('<pre><code class="language-a&quot;b">x</code></pre>')
  })

  test('newlines stay newlines in the default mode', () => {
    expect(markdownToTelegramHtml('a\nb\n\nc')).toBe('a\nb\n\nc')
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

describe('archive of a rich send (AC-6, RF-6)', () => {
  test('out and unconfirmed lines: kind text, the agent\'s original text (WeakMap), not the html that was sent', () => {
    const rm = { html: rich(SAMPLE_C) }
    rememberRichOriginal(rm, SAMPLE_C)
    const lines = outLinesFor('sendRichMessage', { chat_id: '111111111', rich_message: rm }, richResult(5), NOW)
    expect(lines.length).toBe(1)
    expect(lines[0].line.kind).toBe('text')
    expect(lines[0].line.text).toBe(SAMPLE_C)
    expect(lines[0].line.text).toContain('<id>')
    expect(lines[0].line.msg_id).toBe(5)
    const u = unconfirmedLineFor('sendRichMessage', { chat_id: '111111111', rich_message: rm }, NOW, 'timeout')
    expect(u?.line.kind).toBe('text')
    expect(u?.line.text).toBe(SAMPLE_C)
  })

  test('no remembered original → the sent html is the label (richSendLabel reads html)', () => {
    const u = unconfirmedLineFor('sendRichMessage', { chat_id: '111111111', rich_message: { html: '<b>x</b>' } }, NOW, 'timeout')
    expect(u?.line).toEqual(expect.objectContaining({ kind: 'text', text: '<b>x</b>' }))
  })

  test('other sends keep their label (a plain sendMessage, a rich message without html)', () => {
    const plain = outLinesFor('sendMessage', { chat_id: '1', text: 'hi' }, { message_id: 1, date: 1, chat: { id: 1 }, text: 'hi' }, NOW)
    expect(plain[0].line).toEqual(expect.objectContaining({ kind: 'text', text: 'hi' }))
    const blocks = outLinesFor('sendRichMessage', { chat_id: '1', rich_message: { blocks: [] } }, richResult(2), NOW)
    expect(blocks[0].line.text).toBe('(unsupported message)')
  })
})
