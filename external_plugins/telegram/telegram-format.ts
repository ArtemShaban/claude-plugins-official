// telegram-format.ts — auto-formatter for outbound Telegram messages.
//
// PROBLEM (Артём, msg 2031 + screenshot): assistant replies contain GFM-ish
// markdown (**bold**, `code`, etc.) but the reply/edit_message tools default
// to format:'text' (no parse_mode) unless the CALLER remembers to pass
// format:'markdownv2' *and* hand-escape every MarkdownV2 reserved char
// (`_*[]()~\`>#+-=|{}.!`) correctly. In practice the caller (the assistant)
// forgets the opt-in, so the raw markdown syntax shows up literally in the
// chat — ugly, and the actual bug this file fixes.
//
// FIX: auto-convert common markdown to Telegram formatting by default, with
// a mandatory plain-text fallback so a formatting bug can never drop a
// message (sent≠seen doctrine — see CLAUDE.md §0).
//
// DESIGN DECISION — Telegram HTML parse_mode, not MarkdownV2:
// MarkdownV2 requires escaping 18 reserved characters (`_*[]()~\`>#+-=|{}.!`)
// EVERYWHERE they appear outside a recognized entity, and nesting rules are
// fragile (e.g. a literal '.' or '-' in ordinary prose must be escaped or
// Telegram 400s the whole message). Telegram's HTML parse_mode only requires
// escaping three characters in text content (& < >) and tags are explicit
// (<b>, <i>, <code>, <pre>, <a href>, <s>, <blockquote>) — far fewer ways for
// arbitrary assistant prose to accidentally produce an invalid/reject-worthy
// payload. HTML is the more robust choice for auto-converting unpredictable
// text, so that's what this module emits.
//
// Pure, side-effect-free (like idea-inbox.ts) so it's unit-testable without
// grammY, a bot token, or a network — see telegram-format.test.ts.

import { isUnknownOutcome } from './chat-store'

/** Escape the three characters Telegram's HTML parse_mode treats as special
 * in text content. Order matters: '&' must be escaped first. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Placeholder tokens use the Unicode Private-Use-Area (U+E000/E001) — chars
// that won't appear in real assistant text and that escapeHtml() leaves
// untouched (they contain no & < >), so protected spans survive every later
// transform pass intact until the final restore step.
const PLACEHOLDER_RE = /(\d+)/g

function looksLikeTableRow(line: string): boolean {
  const t = line.trim()
  return t.includes('|') && t.length > 0
}

function isTableSeparatorRow(line: string): boolean {
  const t = line.trim()
  if (!t.includes('-')) return false
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(t)
}

/**
 * Extract GFM-style tables (a header row + a `---|---` separator row,
 * followed by 0+ more '|'-bearing rows) into monospace <pre> placeholders.
 *
 * Telegram has NO table syntax — there is nothing to "convert" a table into.
 * We degrade gracefully: render the raw table text inside a monospace block
 * so columns still roughly line up, rather than emitting mangled prose (bare
 * '|' characters reflowed by Telegram's proportional font) or silently
 * dropping the content. A rich message does have tables: its `render` is richTable.
 */
function extractTables(
  lines: string[],
  store: (html: string) => string,
  render: (rows: string[]) => string = rows => `<pre>${escapeHtml(rows.join('\n'))}</pre>`,
): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const end = tableEndAt(lines, i)
    if (end > 0) {
      out.push(store(render(lines.slice(i, end))))
      i = end
      continue
    }
    out.push(lines[i])
    i++
  }
  return out
}

/**
 * THE table rule (one place): a GFM table starts at line i when that line is a '|' row and the next one is a
 * `---|---` separator row; it runs on over the following '|' rows. Returns the index just past the table, or -1.
 */
function tableEndAt(lines: string[], i: number): number {
  if (!(looksLikeTableRow(lines[i]) && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1]))) return -1
  let j = i + 2
  while (j < lines.length && looksLikeTableRow(lines[j])) j++
  return j
}

/** Fenced code blocks — the same pattern markdownToTelegramHtml protects first. */
const FENCE_RE = /```([^\n`]*)\n?([\s\S]*?)```/g

/**
 * Does this text hold a GFM table outside fenced code — exactly what the `<pre>` wrap above would catch?
 * The reply tool sends such a text as one Telegram rich message (Bot API 10.1, a native table);
 * spec sam-data dev/analysis/2026-12-09-tg-tables-spec.md §2.
 */
export function hasMarkdownTable(text: string): boolean {
  const lines = text.replace(FENCE_RE, '').split('\n')
  for (let i = 0; i < lines.length; i++) if (tableEndAt(lines, i) > 0) return true
  return false
}

/** Telegram's cap on one rich message (Bot API `sendRichMessage`): 32 768 characters. */
export const RICH_MESSAGE_MAX = 32768

/**
 * Block-level transforms over ALREADY html-escaped text: blockquotes,
 * headers, horizontal rules, unordered-list bullets. Runs after escapeHtml()
 * so '>' has become the literal string "&gt;" — that's why the blockquote
 * check matches "&gt;" rather than ">".
 */
function processBlocks(escapedText: string): string {
  const lines = escapedText.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    // Blockquote: consecutive lines starting with (escaped) '>'.
    if (/^&gt;\s?/.test(line)) {
      const block: string[] = []
      let j = i
      while (j < lines.length && /^&gt;\s?/.test(lines[j])) {
        block.push(lines[j].replace(/^&gt;\s?/, ''))
        j++
      }
      out.push(`<blockquote>${block.join('\n')}</blockquote>`)
      i = j
      continue
    }

    // Header: '#' .. '######' + a space. Telegram has no header syntax —
    // the closest visual equivalent is a bold line.
    const header = line.match(/^(#{1,6})\s+(.*)$/)
    if (header) {
      out.push(`<b>${header[2]}</b>`)
      i++
      continue
    }

    // Horizontal rule. Not `___`: that is a blank to fill in (see processInline).
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push('──────────')
      i++
      continue
    }

    // Unordered list item — normalize the marker to a bullet. Doing this at
    // block level (before the inline emphasis pass) also means a lone
    // leading '-'/'*'/'+' marker can never be mistaken for an emphasis
    // delimiter by the inline pass that runs later.
    const listItem = line.match(/^(\s*)[-*+]\s+(.*)$/)
    if (listItem) {
      out.push(`${listItem[1]}• ${listItem[2]}`)
      i++
      continue
    }

    out.push(line)
    i++
  }
  return out.join('\n')
}

// Underscores are also blanks to fill in («в ___. Спален: ___.», «__.__.____»), and those stay as written: a run of 3+
// is never a delimiter, and a delimiter hugs its text — no space or closing punctuation right after the opening one,
// no space right before the closing one.
const BEFORE_OPEN = String.raw`(?<![\p{L}\p{N}_])`
const AFTER_OPEN = String.raw`(?![\s_.,;:!?"\/\-\p{Pf}\p{Pe}])`
const BEFORE_CLOSE = String.raw`(?<![\s_])`
const AFTER_CLOSE = String.raw`(?![\p{L}\p{N}_])`
const UNDERSCORE_BOLD_RE = new RegExp(`${BEFORE_OPEN}__${AFTER_OPEN}([\\s\\S]+?)${BEFORE_CLOSE}__${AFTER_CLOSE}`, 'gu')
const UNDERSCORE_ITALIC_RE = new RegExp(`${BEFORE_OPEN}_${AFTER_OPEN}([^_\\n]+?)${BEFORE_CLOSE}_${AFTER_CLOSE}`, 'gu')

/** Inline emphasis pass: strikethrough, bold, italic. Links are handled
 * separately (and BEFORE this runs on the outer text) so a URL containing
 * '_' or '*' can never be misread as an emphasis delimiter. */
function processInline(text: string): string {
  let out = text
  out = out.replace(/~~([\s\S]+?)~~/g, '<s>$1</s>')
  out = out.replace(/\*\*([\s\S]+?)\*\*/g, '<b>$1</b>')
  // Underscore bold/italic require a non-word boundary on both sides so
  // snake_case_identifiers outside code spans aren't torn into emphasis
  // (CommonMark's "intraword emphasis" rule for '_').
  out = out.replace(UNDERSCORE_BOLD_RE, '<b>$1</b>')
  out = out.replace(/\*([^*\n]+?)\*/g, '<i>$1</i>')
  out = out.replace(UNDERSCORE_ITALIC_RE, '<i>$1</i>')
  return out
}

// The address may hold balanced (…) pairs (five deep) and escaped \( \), but never runs into the next link's `](`.
// One with unbalanced parentheses falls to the second alternative: it ends at the first ')'.
const URL_CHAR = String.raw`\\[()]|(?!\]\(|\\[()])[^\s()]`
let urlPart = URL_CHAR
for (let depth = 0; depth < 5; depth++) urlPart = String.raw`${URL_CHAR}|\((?:${urlPart})*\)`
const LINK_RE = new RegExp(String.raw`\[([^[\]]+)\]\(((?:${urlPart})+|[^\s)]+)\)`, 'g')

/**
 * Convert GFM-ish markdown (as an assistant naturally writes it) into
 * Telegram HTML parse_mode markup.
 *
 * Never throws on malformed/partial markdown by design — unmatched
 * delimiters (a stray '*' with no closing '*', a truncated ``` fence, etc.)
 * simply fall through as literal escaped text instead of producing broken
 * tags. That said, callers MUST still go through sendWithAutoFormat (below)
 * rather than call this directly for anything user-facing, since it is the
 * single place that also survives an unexpected internal throw.
 *
 * `rich: true` — the html of a Telegram rich message (Bot API 10.1 «Rich HTML style»; architect sam-data
 * dev/analysis/2026-12-09-tg-tables-architect.md): the same pipeline and the same escaping, so agent text can never
 * become a tag, plus exactly three differences: a table → `<table>` (richTable), a line break → `<br>` (rich html
 * ignores single newlines), `![` → `&#33;[` (no media syntax reaches Telegram).
 */
export function markdownToTelegramHtml(source: string, opts: { rich?: boolean } = {}): string {
  const rich = opts.rich === true
  const placeholders: string[] = []
  const store = (html: string): string => {
    const token = `${placeholders.length}`
    placeholders.push(html)
    return token
  }

  const restore = (html: string): string => html.replace(PLACEHOLDER_RE, (_m, idx: string) => placeholders[Number(idx)] ?? '')
  // Links — protected BEFORE the emphasis pass so a URL containing '_' or '*' can't be misread as emphasis. The link
  // label still gets its own (recursive) emphasis pass. Runs over already html-escaped text.
  const inline = (escaped: string): string =>
    processInline(escaped.replace(LINK_RE, (_m, label: string, url: string) => {
      const safeUrl = url.replace(/\\([()])/g, '$1').replace(/"/g, '&quot;')
      return store(`<a href="${safeUrl}">${processInline(label)}</a>`)
    }))
  const noMedia = (escaped: string): string => (rich ? escaped.replace(/!\[/g, '&#33;[') : escaped)

  // Rich: our placeholder characters in the agent's own text are plain text, never read as placeholders (review 2 F2).
  let text = rich ? source.replace(/[]/g, '�') : source

  // 1. Fenced code blocks — protect content verbatim (only & < > escaped),
  //    rendered with a language class when a fence language is given.
  //    The language is an attribute value: `"` escaped too, so it can't add attributes (TG-FENCE-LANG-ATTR).
  text = text.replace(FENCE_RE, (_m, lang: string, code: string) => {
    const trimmed = code.replace(/\n$/, '')
    const langAttr = lang.trim()
    const inner = langAttr
      ? `<pre><code class="language-${escapeHtml(langAttr).replace(/"/g, '&quot;')}">${escapeHtml(trimmed)}</code></pre>`
      : `<pre><code>${escapeHtml(trimmed)}</code></pre>`
    return store(inner)
  })

  // 2. Inline code spans — same protection, single-line only (CommonMark
  //    inline code doesn't span lines either).
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => store(`<code>${escapeHtml(code)}</code>`))

  // 3. GFM tables — degrade to a monospace block (see extractTables' doc
  //    comment). Done on raw (pre-escape) lines so escaping happens once,
  //    inside the placeholder builder. Rich: a native table, each cell converted on its own.
  text = extractTables(text.split('\n'), store, rich ? rows => richTable(rows, c => restore(inline(noMedia(escapeHtml(c))))) : undefined).join('\n')

  // 4. Escape everything that's left (ordinary prose + markdown syntax
  //    chars, none of which are & < > so they survive untouched).
  text = noMedia(escapeHtml(text))

  // 5. Block-level structure: blockquotes / headers / hr / list bullets.
  text = processBlocks(text)

  // 6-7. Links, then inline emphasis over whatever prose remains (see `inline`).
  text = inline(text)

  // Rich: every line break is a <br> (code blocks are still placeholders, so their newlines stay).
  if (rich) text = text.split('\n').join('<br>')

  // 8. Restore protected spans (code/tables/links) — fully-finalized HTML,
  //    never touched by steps 4-7.
  text = restore(text)

  // Rich: a block (table, code block, quote) already starts on its own line — no <br> next to it.
  if (rich) text = text.replace(BR_BEFORE_BLOCK, '\n$1').replace(BR_AFTER_BLOCK, '$1\n')

  return text
}

const BLOCK_TAG = '<\\/?(?:table|pre|blockquote)>'
const BR_BEFORE_BLOCK = new RegExp(`(?:\\s*<br>)+\\s*(${BLOCK_TAG})`, 'g')
const BR_AFTER_BLOCK = new RegExp(`(${BLOCK_TAG})(?:\\s*<br>)+`, 'g')

/**
 * Rich mode: GFM table rows → one `<table>` (Bot API rich HTML): header cells `<th>`, body cells `<td>`, `align` from
 * the separator (`:--` left, `:-:` center, `--:` right). `\|` is a literal `|`; a row's extra cells are kept.
 */
function richTable(rows: string[], cell: (raw: string) => string): string {
  const cells = (line: string): string[] => {
    let t = line.trim()
    if (t.startsWith('|')) t = t.slice(1)
    if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1)
    return t.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'))
  }
  const align = cells(rows[1]).map(c => (c.startsWith(':') ? (c.endsWith(':') ? 'center' : 'left') : c.endsWith(':') ? 'right' : ''))
  const row = (line: string, tag: string) =>
    '<tr>' + cells(line).map((c, k) => `<${tag}${align[k] ? ` align="${align[k]}"` : ''}>${cell(c)}</${tag}>`).join('') + '</tr>'
  return '<table>' + [row(rows[0], 'th'), ...rows.slice(2).map(l => row(l, 'td'))].join('') + '</table>'
}

// ── voice-reply caption combining (owner order tg 10360, 2026-08-19) ─────────
//
// PROBLEM: voice:true previously always produced TWO Telegram messages — the
// text reply, then a separate TTS voice bubble seconds later. Telegram lets a
// sendVoice call carry a `caption` (same as sendPhoto/sendDocument), capped at
// 1024 chars — far below sendMessage's 4096. When the rendered text fits, the
// reply tool can send ONE message: the voice bubble WITH the text attached.
//
// buildVoiceCaption() is the pure decision: given the same `text` + `format`
// the plain-text path would have used, does a single-message caption fit, and
// in what already-rendered form (so the caption LOOKS like what the text
// reply would have shown — same HTML/MarkdownV2/plain rendering)? Returns
// undefined when it doesn't fit or the converter throws — the caller (server.
// ts) falls back to the original pair-of-messages path in that case, so the
// "text always sends" invariant never depends on this function succeeding.

/** Telegram Bot API's hard cap on media captions (sendVoice/sendPhoto/
 * sendDocument/...) — independent of, and much smaller than, sendMessage's
 * 4096-char text limit. */
export const CAPTION_MAX = 1024

export type VoiceCaptionCandidate = { text: string; parseMode: 'HTML' | 'MarkdownV2' | undefined }

/**
 * Decide whether `rawText` can ride along as a Telegram sendVoice caption
 * instead of a separate sendMessage, mirroring the reply tool's own `format`
 * handling (auto/text/markdownv2) so the caption renders identically to what
 * the plain-text reply would have shown:
 *  - 'markdownv2': caller-pre-escaped text, checked as-is (no conversion).
 *  - 'text':       fully literal text, checked as-is (no conversion).
 *  - 'auto' (default): run the markdown->HTML converter, check the HTML
 *    output's length (that's what Telegram would actually receive).
 * Returns undefined (no candidate — fall back) when the checked text exceeds
 * CAPTION_MAX, or ('auto' only) the converter throws.
 */
export function buildVoiceCaption(
  rawText: string,
  format: string,
  convert: (s: string) => string = markdownToTelegramHtml,
): VoiceCaptionCandidate | undefined {
  if (format === 'markdownv2') {
    return rawText.length <= CAPTION_MAX ? { text: rawText, parseMode: 'MarkdownV2' } : undefined
  }
  if (format === 'text') {
    return rawText.length <= CAPTION_MAX ? { text: rawText, parseMode: undefined } : undefined
  }
  // 'auto' — markdownToTelegramHtml doesn't throw by contract (malformed
  // markdown falls through as literal escaped text), but guard anyway: a
  // converter bug must degrade to the safe pair-of-messages path, never crash
  // the reply.
  let html: string
  try {
    html = convert(rawText)
  } catch {
    return undefined
  }
  return html.length <= CAPTION_MAX ? { text: html, parseMode: 'HTML' } : undefined
}

/**
 * Send (or edit) with auto-formatting AND a mandatory plain-text fallback.
 *
 * `send(text, parseMode)` is the caller's actual Telegram API call — kept
 * generic/injectable so this stays unit-testable without grammY. Behavior:
 *   1. Try to format `rawText` (via `format`, default markdownToTelegramHtml).
 *      A throw here is caught — never lets a converter bug reach the caller.
 *   2. If formatting succeeded, try `send(formatted, 'HTML')`.
 *   3. If step 1 failed, OR step 2's send rejected (e.g. Telegram 400 "can't
 *      parse entities" from some markup edge case we didn't anticipate),
 *      fall back to `send(rawText, undefined)` — plain text, guaranteed to
 *      contain no parse_mode-sensitive markup. This is the load-bearing
 *      guarantee: a formatting bug must never drop a message
 *      (sent≠seen — CLAUDE.md §0).
 *
 * One exception: an unknown outcome (isUnknownOutcome: HTTP 5xx, a network
 * error, a timeout). Telegram may have created the message, so a second send
 * could give the person two copies — the error goes up instead (owner tg 59829).
 * Every other failure still falls back without asking why: if it is unrelated
 * to formatting (chat blocked the bot, etc.), the plain-text retry fails the
 * same way and that real error propagates.
 */
export async function sendWithAutoFormat<T>(
  send: (text: string, parseMode: 'HTML' | undefined) => Promise<T>,
  rawText: string,
  format: (s: string) => string = markdownToTelegramHtml,
): Promise<T> {
  let formatted: string | undefined
  try {
    formatted = format(rawText)
  } catch {
    formatted = undefined
  }

  if (formatted !== undefined) {
    try {
      return await send(formatted, 'HTML')
    } catch (err) {
      if (isUnknownOutcome(err)) throw err
      // Fall through to the plain-text retry below.
    }
  }

  return send(rawText, undefined)
}
