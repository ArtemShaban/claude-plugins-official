/**
 * The text of a Telegram message with the addresses a person can open in it (owner tg 64253; spec sam-data
 * dev/specs/2026-12-26-tg-whole-messages-spec.md §2, §5). Telegram keeps a link behind a word not in the text but in
 * the `entities` list next to it, and a button's address in the keyboard; a reader of the text alone loses both.
 *
 * Format: `words (address)` right after the last linked character; URL buttons as the last line
 * `[buttons: caption → address | …]`. Nothing else in the text changes: no link and no URL button → the same string.
 *
 * For readers only. Decisions (the bot mention, «да», the gate) read the raw text: entity offsets fit nothing else.
 * An address is someone else's DATA, like the rest of the text.
 */

import { clipUtf16 } from './text-clip'

type Entity = { type: string; offset: number; length: number; url?: string }
type Button = { text?: unknown; url?: string; login_url?: { url?: string }; web_app?: { url?: string } }

/** The slice of a Telegram message read here (grammY Message and BusinessMessage are assignable). */
export type LinkedMessage = {
  text?: string
  caption?: string
  entities?: readonly unknown[]
  caption_entities?: readonly unknown[]
  reply_markup?: { inline_keyboard?: unknown }
}

const oneLine = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')

/** The words are the address itself: a missing `https://` or a final `/` is no difference. */
function sameAddress(words: string, url: string): boolean {
  const bare = (s: string) => s.trim().replace(/\/$/, '')
  const w = bare(words)
  const u = bare(url)
  return w === u || w === u.replace(/^https?:\/\//i, '')
}

/** What to write right after linked `words`: ` (address)`, or nothing when the words already are that address. */
export function addressAfter(words: string, url: unknown): string {
  const u = oneLine(url)
  return u && !sameAddress(words, u) ? ` (${u})` : ''
}

/** `text` with the address after each linked word; only the links that end within the text (a clipped one) count. */
export function textWithLinks(text: string, entities: readonly unknown[] | undefined): string {
  const links = ((entities ?? []) as Entity[])
    .filter(e => e?.type === 'text_link' && e.offset >= 0 && e.offset + e.length <= text.length)
    .sort((a, b) => b.offset + b.length - (a.offset + a.length))
  let out = text
  for (const e of links) {
    const end = e.offset + e.length // UTF-16 units, as Telegram counts and as JS strings do
    out = out.slice(0, end) + addressAfter(text.slice(e.offset, end), e.url) + out.slice(end)
  }
  return out
}

/** `[buttons: caption → address | …]` of the message's URL buttons; '' without one. */
export function buttonsLine(msg: LinkedMessage | undefined): string {
  const rows = msg?.reply_markup?.inline_keyboard
  const found = (Array.isArray(rows) ? (rows.flat() as Button[]) : []).flatMap(b => {
    const url = oneLine(b?.url ?? b?.login_url?.url ?? b?.web_app?.url)
    return url ? [`${oneLine(b.text)} → ${url}`] : []
  })
  return found.length ? `[buttons: ${found.join(' | ')}]` : ''
}

/** An error here must not cost the message (dev-rules §6, the owner's channel): the plain text goes on, one stderr line. */
function failOpen(plain: string, read: () => string): string {
  try {
    return read()
  } catch (err) {
    try {
      process.stderr.write(`telegram channel: message links not read, plain text used: ${err}\n`)
    } catch {}
    return plain
  }
}

/** `body` with the URL-button line under it. */
export function withButtons(msg: LinkedMessage | undefined, body: string): string {
  return failOpen(body, () => {
    const line = buttonsLine(msg)
    return line ? `${body}\n${line}` : body
  })
}

/** The message's own text or caption with its links; undefined when it has neither. */
export function ownTextWithLinks(msg: LinkedMessage | undefined, max = Infinity): string | undefined {
  const isText = msg?.text != null
  const raw = isText ? msg!.text : msg?.caption
  if (raw == null) return undefined
  const cut = clipUtf16(raw, max)!
  return failOpen(cut, () => textWithLinks(cut, isText ? msg!.entities : msg!.caption_entities))
}

/**
 * The whole string for the wake and the archives. `label` = what the caller read: the raw text or caption (then its
 * links are added), or a label of its own — «(photo)», a poll, a rich message — kept as is.
 */
export function messageText(msg: LinkedMessage | undefined, label: string): string {
  const isOwn = label === (msg?.text ?? msg?.caption)
  return withButtons(msg, isOwn ? ownTextWithLinks(msg)! : label)
}
