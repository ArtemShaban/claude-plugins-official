// The owner's queue buttons [С нового] [Дальше] on every plain reply into his DM (D-1161; spec sam-data
// dev/analysis/2026-11-25-d1161-queue-keyboard-spec.md). Why: Telegram Desktop rebuilds a reply keyboard
// only from the last 30-50 messages it loads, so a keyboard sent once is lost after a reload
// (dev/analysis/2026-11-25-queue-keyboard-disappears.md). Putting it on each plain message keeps the
// newest keyboard message on the page the client loads.
//
// Rule: attach ⇔ the chat is the owner's DM AND the message carries no other reply_markup (yes_no,
// done_button, checklist stay inline — one markup per message) AND the setting `queue-keyboard` reads
// true (settingOn, yes-no.ts, `config-get --strict`). The switch is read only when the first two hold. A failed read
// → no keyboard, the message still goes (settingOn writes one fixed class line; fail-open, dev-rules §6).
//
// SECOND COPY of the markup: core tools/tg-send.sh (`--keyboard queue`, «D-965 reply keyboard»). Both are
// pinned by a test to the labels «С нового», «Дальше» (owner_pacing_lib.QUEUE_CMD_FORMS reads those words)
// and resize_keyboard: true — change both together.

export const QUEUE_KEYBOARD_SWITCH = 'queue-keyboard'

export type QueueKeyboard = { keyboard: { text: string }[][]; resize_keyboard: true }

export const QUEUE_KEYBOARD: QueueKeyboard = {
  keyboard: [[{ text: 'С нового' }, { text: 'Дальше' }]],
  resize_keyboard: true,
}

// A private chat id = a user id: a positive integer with no leading zero (architect §2 C). A group id is negative,
// so a resolved owner id that is not private never matches — not even a group id equal to the chat.
const PRIVATE_ID = /^[1-9][0-9]*$/

/** The queue keyboard for this send, or null. `switchOn` is called only for the owner's DM with no inline markup. */
export function queueKeyboardFor(
  chatId: string,
  ownerId: string | undefined,
  hasInlineMarkup: boolean,
  switchOn: () => boolean,
): QueueKeyboard | null {
  if (!ownerId || !PRIVATE_ID.test(ownerId) || String(chatId) !== ownerId) return null
  if (hasInlineMarkup) return null
  return switchOn() ? QUEUE_KEYBOARD : null
}
