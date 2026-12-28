/**
 * D-1178 — one value-free line per inbound message the plugin receives but does NOT write to the
 * inbound archive (sam-data state/tg-archive). Purpose: the next store-completeness id gap can be
 * explained from disk. Fields: {ts, msg_id, chat_class, chat_type, kind, reason}. Never text, never a
 * sender or a person's chat id. `chat_type` (store-completeness, 08.12): private | group | supergroup | channel, else
 * null — bot-sequence ids and supergroup ids overlap, so the checker needs it to trust a line.
 * `chat_id` — a supergroup's line only: every supergroup numbers its messages from 1, so without the chat a pin in
 * one group would hide a loss in another. Private and basic-group lines carry no id.
 * `kind` is the NAME of the message's content field (e.g. pinned_message, dice, text).
 *
 * File: <TELEGRAM_STATE_DIR>/dropped.log (default ~/.claude/channels/telegram/dropped.log), JSONL,
 * append-only, 0600. Fail-open (owner channel, dev-rules §6): a write error is one stderr line.
 */
import { appendFileSync } from 'fs'
import { join } from 'path'

export type ChatClass = 'owner' | 'allowed' | 'other-private' | 'configured-group' | 'unconfigured-group' | 'other'
export type DropReason = 'gate-drop' | 'pairing' | 'no-handler' | 'topic-service' | 'archive-error' | 'owner-lock'

// Message fields that describe the envelope, not the content. Everything else is a content or
// service field (text, photo, dice, pinned_message, new_chat_members, …).
const ENVELOPE = new Set([
  'message_id', 'message_thread_id', 'from', 'sender_chat', 'sender_boost_count', 'sender_business_bot',
  'date', 'business_connection_id', 'chat', 'forward_origin', 'is_topic_message', 'is_automatic_forward',
  'reply_to_message', 'external_reply', 'quote', 'reply_to_story', 'via_bot', 'edit_date',
  'has_protected_content', 'is_from_offline', 'media_group_id', 'author_signature', 'entities',
  'caption', 'caption_entities', 'show_caption_above_media', 'has_media_spoiler', 'link_preview_options',
  'effect_id', 'reply_markup', 'paid_star_count', 'sender_tag',
  'guest_query_id', 'direct_messages_topic', 'receiver_user', 'ephemeral_message_id',
  'reply_to_checklist_task_id', 'reply_to_poll_option_id', 'is_paid_post', 'guest_bot_caller_user',
  'guest_bot_caller_chat',
  // legacy forward fields, in case Telegram still sends them next to forward_origin
  'forward_from', 'forward_from_chat', 'forward_from_message_id', 'forward_signature',
  'forward_sender_name', 'forward_date',
])

/** The first content field name of a message; 'unknown' when there is none. Key names only. */
export function messageKind(msg: unknown): string {
  if (msg == null || typeof msg !== 'object') return 'unknown'
  for (const k of Object.keys(msg as Record<string, unknown>)) {
    if (!ENVELOPE.has(k)) return k
  }
  return 'unknown'
}

const CHAT_TYPES = new Set(['private', 'group', 'supergroup', 'channel'])

export function droppedLogPath(stateDir: string): string {
  return join(stateDir, 'dropped.log')
}

export function logDropped(
  stateDir: string,
  msg: { message_id?: number; chat?: { id: number } } | undefined,
  chatClass: ChatClass,
  reason: DropReason,
  onError: (line: string) => void,
  chatType?: string,
): void {
  const rec = {
    ts: new Date().toISOString(),
    msg_id: msg?.message_id ?? null,
    chat_class: chatClass,
    chat_type: chatType != null && CHAT_TYPES.has(chatType) ? chatType : null,
    kind: messageKind(msg),
    reason,
    ...(chatType === 'supergroup' && msg?.chat?.id != null ? { chat_id: String(msg.chat.id) } : {}),
  }
  try {
    appendFileSync(droppedLogPath(stateDir), JSON.stringify(rec) + '\n', { mode: 0o600 })
  } catch (err) {
    onError(`telegram channel: dropped.log append failed: ${err}`)
  }
}
