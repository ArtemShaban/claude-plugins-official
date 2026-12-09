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
 * dropping the content.
 */
function extractTables(lines: string[], store: (html: string) => string): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const end = tableEndAt(lines, i)
    if (end > 0) {
      out.push(store(`<pre>${escapeHtml(lines.slice(i, end).join('\n'))}</pre>`))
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
 * Rich markdown «can contain arbitrary HTML» (Bot API, Rich Message Formatting Options): `<tg-button>`, `<img>`,
 * `<details>` … and `![](url)` fetches the URL as a media block. A reply may quote untrusted text, so before
 * sendRichMessage (review sam-data dev/analysis/2026-12-09-tg-tables-review.md R1), outside code:
 *   `<` → `&lt;` (no raw `<` left; `\<` → `&lt;` too) · `![` → `\![` · `$` → `\$` (`$…$` is a formula; money is
 *   our main table content).
 * Code stays byte-unchanged, but only where GFM surely parses code; when unsure, escape (a stray `&lt;` inside code
 * is cosmetic, a raw tag outside code is a button):
 *   - a fence opens on a line starting at column 0 with ``` (info string without backticks) or ~~~, and closes on a
 *     line of up to 3 spaces + at least as many of the same char + only spaces/tabs; unclosed → to the end (GFM).
 *   - an inline code span is kept only if, in its blank-line-separated chunk, every line pairs all its backtick
 *     runs inside each `|`-segment (a table splits cells inside code spans), the chunk holds no `]:` and each `](`
 *     link there surely closes with no backtick (a link destination, title or reference definition can swallow a
 *     backtick and shift the pairing — plainLinks).
 */
export function escapeRichMarkdown(text: string): string {
  const parts = text.split(/(\r\n|\r|\n)/) // GFM line endings; parts = line, sep, line, sep, …, line
  const lines: string[] = []
  const seps: string[] = []
  for (let k = 0; k < parts.length; k += 2) { lines.push(parts[k]); seps.push(parts[k + 1] ?? '') }
  const out = lines.slice()
  let chunk: number[] = []
  const flush = () => {
    const safe = chunk.every(k => !lines[k].includes(']:') && plainLinks(lines[k]) && lineSpans(lines[k]) != null)
    for (const k of chunk) out[k] = escapeOutsideSpans(lines[k], safe ? lineSpans(lines[k])! : [])
    chunk = []
  }
  let i = 0
  while (i < lines.length) {
    const open = /^(`{3,})[^`]*$/.exec(lines[i]) ?? /^(~{3,})/.exec(lines[i])
    if (open) {
      flush()
      const close = new RegExp(`^ {0,3}${open[1][0]}{${open[1].length},}[ \\t]*$`)
      i++
      while (i < lines.length && !close.test(lines[i])) i++
      i++ // past the closing line (or the end)
      continue
    }
    if (/^[ \t]*$/.test(lines[i])) flush()
    else chunk.push(i)
    i++
  }
  flush()
  return out.map((l, k) => l + seps[k]).join('')
}

const ASCII_PUNCT = /[!-\/:-@\[-`{-~]/

/**
 * The inline code spans of one line as [start, end) ranges, with GFM pairing (a run of n backticks closes at the
 * next run of exactly n; `\` escapes punctuation outside code), done per `|`-segment. null = some run is unpaired.
 */
function lineSpans(line: string): [number, number][] | null {
  const spans: [number, number][] = []
  let segStart = 0
  for (let p = 0; p <= line.length; p++) {
    if (p < line.length && !(line[p] === '|' && !escapedAt(line, p))) continue
    const seg = line.slice(segStart, p)
    let i = 0
    while (i < seg.length) {
      if (seg[i] === '\\' && i + 1 < seg.length && ASCII_PUNCT.test(seg[i + 1])) { i += 2; continue }
      if (seg[i] !== '`') { i++; continue }
      let j = i
      while (j < seg.length && seg[j] === '`') j++
      const n = j - i
      let k = j
      let close = -1
      while (k < seg.length) {
        if (seg[k] !== '`') { k++; continue }
        let m = k
        while (m < seg.length && seg[m] === '`') m++
        if (m - k === n) { close = k; break }
        k = m
      }
      if (close < 0) return null
      spans.push([segStart + i, segStart + close + n])
      i = close + n
    }
    segStart = p + 1
  }
  return spans
}

/**
 * Every `](` on the line starts a link destination that surely closes on this line with no backtick in it: the text
 * up to the next whitespace holds no backtick and more `)` than `(`. Otherwise (a backtick in the destination, a
 * title, a destination running on) the link may swallow a backtick and shift the code-span pairing.
 */
function plainLinks(line: string): boolean {
  for (let p = line.indexOf(']('); p >= 0; p = line.indexOf('](', p + 2)) {
    const dest = /^\S*/.exec(line.slice(p + 2))![0]
    if (dest.includes('`')) return false
    if (dest.split(')').length <= dest.split('(').length) return false
  }
  return true
}

/** Is line[p] backslash-escaped (an odd number of backslashes right before it)? */
function escapedAt(line: string, p: number): boolean {
  let b = 0
  while (p - 1 - b >= 0 && line[p - 1 - b] === '\\') b++
  return b % 2 === 1
}

function escapeOutsideSpans(line: string, spans: [number, number][]): string {
  let o = ''
  let from = 0
  for (const [s, e] of spans) { o += escapePlain(line.slice(from, s)) + line.slice(s, e); from = e }
  return o + escapePlain(line.slice(from))
}

function escapePlain(s: string): string {
  let o = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && i + 1 < s.length && ASCII_PUNCT.test(s[i + 1])) {
      o += s[i + 1] === '<' ? '&lt;' : c + s[i + 1]
      i++
    } else if (c === '<') o += '&lt;'
    else if (c === '$') o += '\\$'
    else if (c === '!' && s[i + 1] === '[') o += '\\!'
    else o += c
  }
  return o
}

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

    // Horizontal rule.
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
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
  out = out.replace(/(?<![\w])__([\s\S]+?)__(?![\w])/g, '<b>$1</b>')
  out = out.replace(/\*([^*\n]+?)\*/g, '<i>$1</i>')
  out = out.replace(/(?<![\w])_([^_\n]+?)_(?![\w])/g, '<i>$1</i>')
  return out
}

const LINK_RE = /\[([^[\]]+)\]\(([^\s)]+)\)/g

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
 */
export function markdownToTelegramHtml(source: string): string {
  const placeholders: string[] = []
  const store = (html: string): string => {
    const token = `${placeholders.length}`
    placeholders.push(html)
    return token
  }

  let text = source

  // 1. Fenced code blocks — protect content verbatim (only & < > escaped),
  //    rendered with a language class when a fence language is given.
  text = text.replace(FENCE_RE, (_m, lang: string, code: string) => {
    const trimmed = code.replace(/\n$/, '')
    const langAttr = lang.trim()
    const inner = langAttr
      ? `<pre><code class="language-${escapeHtml(langAttr)}">${escapeHtml(trimmed)}</code></pre>`
      : `<pre><code>${escapeHtml(trimmed)}</code></pre>`
    return store(inner)
  })

  // 2. Inline code spans — same protection, single-line only (CommonMark
  //    inline code doesn't span lines either).
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => store(`<code>${escapeHtml(code)}</code>`))

  // 3. GFM tables — degrade to a monospace block (see extractTables' doc
  //    comment). Done on raw (pre-escape) lines so escaping happens once,
  //    inside the placeholder builder.
  text = extractTables(text.split('\n'), store).join('\n')

  // 4. Escape everything that's left (ordinary prose + markdown syntax
  //    chars, none of which are & < > so they survive untouched).
  text = escapeHtml(text)

  // 5. Block-level structure: blockquotes / headers / hr / list bullets.
  text = processBlocks(text)

  // 6. Links — protected BEFORE the inline emphasis pass so a URL
  //    containing '_' or '*' can't be misread as emphasis. The link label
  //    still gets its own (recursive) emphasis pass.
  text = text.replace(LINK_RE, (_m, label: string, url: string) => {
    const safeUrl = url.replace(/"/g, '&quot;')
    return store(`<a href="${safeUrl}">${processInline(label)}</a>`)
  })

  // 7. Inline emphasis over whatever prose remains.
  text = processInline(text)

  // 8. Restore protected spans (code/tables/links) — fully-finalized HTML,
  //    never touched by steps 4-7.
  text = text.replace(PLACEHOLDER_RE, (_m, idx: string) => placeholders[Number(idx)] ?? '')

  return text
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
 * Deliberately does NOT try to distinguish "Telegram rejected the markup"
 * from "some unrelated send error" before falling back — if the underlying
 * failure is unrelated to formatting (network blip, chat blocked the bot,
 * etc.), the plain-text retry fails the same way and that real error still
 * propagates to the caller. The extra retry costs one wasted call in that
 * case and buys unconditional safety in the case that matters.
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
    } catch {
      // Fall through to the plain-text retry below.
    }
  }

  return send(rawText, undefined)
}
