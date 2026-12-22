// tg-edit-buttons (spec sam-data dev/analysis/2026-12-09-tg-edit-buttons-spec.md): edit_message keeps a message's
// inline buttons.
//
// Root: the Bot API reads an editMessageText call without reply_markup as «no keyboard», so every edit removed the
// buttons (done_button, yes_no, checklist, the answered mark). Fix: remember each message's CURRENT inline keyboard,
// as Telegram itself returns it, and send it back with every edit.
//
// Memory: in-process, capped and LRU like the checklist cache (server.ts CHECKLIST_CACHE_MAX); a plugin restart
// empties it, and the edit result then says nothing about buttons (the tool description tells what to do).
// Feeder: one grammY transformer on bot.api (ctx.api inherits it). After every successful call whose result is a
// Message (or an array of them): a Message with reply_markup.inline_keyboard → stored; without → deleted. So a
// press swap to the answered keyboard, a checklist toggle, the permission outcome edit (no buttons) and the edit
// itself all keep the memory current with no code at their call sites. Business (secretary) messages are skipped:
// their chat ids are the owner's personal chats, not the bot's, and edit_message never edits them.
// Only the reply tool's own keyboards are remembered (review F1): every button's callback_data must be a yes_no /
// buttons / done_button / answered-mark value (yes-no.ts parseYesNoData) or a checklist item (checklist.ts parseCallbackData).
// Any other inline keyboard — today the permission request's See more / Allow / Deny — is not remembered, so an
// edit of such a message is exactly as before this feature (the buttons are dropped).
// The feeder never throws: a failure inside it is one stderr line, the call's result is returned unchanged.

import type { Transformer } from 'grammy'
import type { InlineKeyboardButton } from 'grammy/types'
import { parseCallbackData } from './checklist'
import { parseYesNoData } from './yes-no'

export type InlineKeyboard = InlineKeyboardButton[][]

export const KEYBOARD_MEMORY_MAX = 500
export const SUFFIX_KEPT = ' +buttons kept'
export const SUFFIX_NOT_KEPT = ' — buttons not kept: Telegram returned the message without them; send the button again in a new reply'

export function keyboardKey(chatId: string | number, messageId: number): string {
  return `${chatId}:${messageId}`
}

type Msg = { message_id: number; chat: { id: number | string }; reply_markup?: { inline_keyboard?: unknown }; business_connection_id?: unknown }

function isMessage(r: unknown): r is Msg {
  const m = r as Msg | null
  return m != null && typeof m === 'object' && typeof m.message_id === 'number' && m.chat != null && typeof m.chat === 'object' && m.chat.id != null
}

/** The inline keyboard a returned Message carries, or undefined. */
export function inlineKeyboardOf(m: unknown): InlineKeyboard | undefined {
  if (!isMessage(m)) return undefined
  const kb = m.reply_markup?.inline_keyboard
  return Array.isArray(kb) ? (kb as InlineKeyboard) : undefined
}

/** True when every button is one the reply tool itself attaches (yes_no, buttons, done_button, answered mark, checklist). */
export function isOwnKeyboard(kb: InlineKeyboard): boolean {
  const buttons = kb.flat()
  return buttons.length > 0 && buttons.every(b => {
    const data = (b as { callback_data?: unknown }).callback_data
    return typeof data === 'string' && (parseYesNoData(data) != null || parseCallbackData(data) != null)
  })
}

export function createKeyboardMemory(deps: { log: (line: string) => void; max?: number }) {
  const max = deps.max ?? KEYBOARD_MEMORY_MAX
  const mem = new Map<string, InlineKeyboard>()

  function get(chatId: string | number, messageId: number): InlineKeyboard | undefined {
    return mem.get(keyboardKey(chatId, messageId))
  }

  function observe(m: Msg): void {
    if (m.business_connection_id != null) return
    const key = keyboardKey(m.chat.id, m.message_id)
    const kb = inlineKeyboardOf(m)
    mem.delete(key) // re-insert to move to the end (poor man's LRU)
    if (kb == null || !isOwnKeyboard(kb)) return
    mem.set(key, kb)
    if (mem.size > max) {
      const oldest = mem.keys().next().value
      if (oldest !== undefined) mem.delete(oldest)
    }
  }

  const transformer: Transformer = async (prev, method, payload, signal) => {
    const res = await prev(method, payload, signal)
    if (method === 'getUpdates') return res
    try {
      if (res.ok && (payload as { business_connection_id?: unknown } | null)?.business_connection_id == null) {
        const result = res.result as unknown
        for (const m of Array.isArray(result) ? result : [result]) if (isMessage(m)) observe(m)
      }
    } catch (err) {
      deps.log(`telegram channel: keyboard memory update failed (${method}): ${err instanceof Error ? err.message : String(err)}\n`)
    }
    return res
  }

  return { get, transformer, size: () => mem.size }
}

/** The result-text suffix for an edit: nothing passed → '', passed and returned → kept, passed but gone → not kept. */
export function editSuffix(passed: boolean, returned: unknown): string {
  if (!passed) return ''
  return inlineKeyboardOf(returned) != null ? SUFFIX_KEPT : SUFFIX_NOT_KEPT
}
