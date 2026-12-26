/**
 * Reads a Telegram rich message (Bot API 10.1 `Message.rich_message`: RichMessage {blocks: RichBlock[]}) as plain
 * text — the person's words reach the agent and the archive like a typed text (spec sam-data
 * dev/analysis/2026-12-20-tg-rich-message-architect.md §2 A).
 *
 * Pure, never throws: the value comes from Telegram and is DATA. Blocks in order, one per line; table rows as lines
 * with cells separated by « | »; list items with their label, nested blocks indented; captions, credits, details
 * summary, button text, the address behind a link or a URL button (`words (address)`, message-links.ts), custom-emoji alternative_text and math expressions kept as text; a media or map block → a
 * marker naming its type. A block or RichText type this reader does not know → its `text` / `blocks` when present,
 * else `[<type>]` — never skipped silently. No length cap (Telegram caps a message at 32 768 characters).
 * Empty result (e.g. a divider only) → the caller treats the message as unreadable.
 */

import { addressAfter } from './message-links'

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
// A name from Telegram is one line: no newline in it may forge a line of the text.
const oneLine = (v: unknown): string => str(v).replace(/\s+/g, ' ').trim()
const typeOf = (o: Obj): string => oneLine(o.type) || 'unknown'

/** The words of a node that opens something, then its address (message-links.ts). */
function linked(text: unknown, address: unknown): string {
  const words = richText(text)
  return words + addressAfter(words, address)
}

/** The address of a rich button: its URL, a login URL or a web app; undefined for a callback button. */
function buttonAddress(b: Obj): unknown {
  return b.url ?? (isObj(b.login_url) ? b.login_url.url : undefined) ?? (isObj(b.web_app) ? b.web_app.url : undefined)
}

/** RichText: a string, an array of RichText, or a typed object (bold, url, custom_emoji, …). */
export function richText(t: unknown): string {
  if (typeof t === 'string') return t
  if (Array.isArray(t)) return t.map(richText).join('')
  if (!isObj(t)) return ''
  switch (t.type) {
    case 'custom_emoji': return str(t.alternative_text)
    case 'mathematical_expression': return str(t.expression)
    case 'button': return isObj(t.button) ? linked(t.button.text, buttonAddress(t.button)) : ''
    case 'url': return linked(t.text, t.url)
    case 'email_address': return linked(t.text, t.email_address)
    case 'anchor': return '' // a named place in the message, no text
  }
  if ('text' in t) return richText(t.text)
  return `[${typeOf(t)}]`
}

function captionLines(c: unknown): string[] {
  if (!isObj(c)) return []
  return [richText(c.text), richText(c.credit)]
}

function mediaMarker(b: Obj): string {
  const type = typeOf(b)
  const media = b[type]
  const name = isObj(media) ? oneLine(media.file_name) || oneLine(media.title) : ''
  return name ? `[${type}: ${name}]` : `[${type}]`
}

function blockLines(b: unknown): string[] {
  if (!isObj(b)) return []
  switch (b.type) {
    case 'paragraph':
    case 'heading':
    case 'pre':
    case 'footer':
      return [richText(b.text)]
    case 'divider':
    case 'anchor':
      return []
    case 'mathematical_expression':
      return [str(b.expression)]
    case 'list':
      return (Array.isArray(b.items) ? b.items : []).flatMap(listItemLines)
    case 'blockquote':
    case 'expandable_blockquote':
      return [...blocksLines(b.blocks).map(l => '> ' + l), richText(b.credit)]
    case 'pullquote':
      return [richText(b.text), richText(b.credit)]
    case 'collage':
    case 'slideshow':
      return [...blocksLines(b.blocks), ...captionLines(b.caption)]
    case 'table':
      return [
        ...(Array.isArray(b.cells) ? b.cells : []).map(row =>
          (Array.isArray(row) ? row : []).map(c => (isObj(c) ? richText(c.text) : '')).join(' | '),
        ),
        richText(b.caption),
      ]
    case 'details':
      return [richText(b.summary), ...blocksLines(b.blocks).map(l => '  ' + l)]
    case 'map': {
      const loc = isObj(b.location) ? b.location : {}
      const at = typeof loc.latitude === 'number' && typeof loc.longitude === 'number' ? `: ${loc.latitude}, ${loc.longitude}` : ''
      return [`[map${at}]`, ...captionLines(b.caption)]
    }
    case 'buttons':
      return [(Array.isArray(b.buttons) ? b.buttons : []).map(x => (isObj(x) ? linked(x.text, buttonAddress(x)) : '')).filter(Boolean).join(' | ')]
    case 'animation':
    case 'audio':
    case 'document':
    case 'photo':
    case 'video':
    case 'voice_note':
      return [mediaMarker(b), ...captionLines(b.caption)]
  }
  // A block type this reader does not know: its text and blocks when present, else its type.
  const lines = [...('text' in b ? [richText(b.text)] : []), ...blocksLines(b.blocks)]
  return lines.some(l => l.trim()) ? lines : [`[${typeOf(b)}]`]
}

function listItemLines(item: unknown): string[] {
  if (!isObj(item)) return []
  const label = oneLine(item.label)
  const inner = blocksLines(item.blocks)
  const head = inner.length ? inner[0] : ''
  return [[label, head].filter(Boolean).join(' '), ...inner.slice(1).map(l => '  ' + l)]
}

function blocksLines(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return []
  return blocks.flatMap(blockLines).filter(l => l.trim() !== '')
}

/** The whole RichMessage as plain text; '' when nothing readable is in it. */
export function readRichMessage(rm: unknown): string {
  if (!isObj(rm)) return ''
  return blocksLines(rm.blocks).join('\n').trim()
}
