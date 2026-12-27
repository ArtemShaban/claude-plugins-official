// A step for the person's own hands (owner tg 63859; spec sam-data dev/specs/2026-12-25-done-button-guard-spec.md §2.2-2.4).
//
// `reply` asks this module when the agent named no button: does the text hand the person a command to run now, or a
// sign-in address to open? Yes → server.ts puts the «Готово» button itself. Nothing is ever held back or refused: a
// doubt or a failure here is «no», and the message goes as it is.
//
// The dear mistake is a button under a line that must NOT be run now (a rollback line): a press there would read as
// «the rollback is running». So a hold («do not run», «only if …», «rollback») next to a command wins over everything
// but a direct order to run it now.
//
// Pure: no I/O, no state, no import.

const flat = (...parts: RegExp[]): string => parts.map(p => p.source).join('|')

// What a command for his hands starts with: a program we hand out, a full path to a program, or a bot command.
const COMMAND = new RegExp('^\\s*(?:\\$ )?(?:' + flat(
  /(?:cd|sudo|su|bash|sh|zsh|python3?|bun|npm|npx|git|gh|brew|docker|colima|tmux|screen|open|curl|ssh|scp|claude|tailscale|osascript|defaults|launchctl|softwareupdate|chmod|chown|cp|mv|rm|mkdir|cat|tail|nano|pgrep|kill|export)\s/,
  /\/(?:bin|sbin|usr|opt|private|Applications)\//,
  /\/[a-z][a-z0-9_]*(?:\s|$)/,
) + ')')

// A rollback line: run only when things went wrong.
const ROLLBACK = /(?<!\p{L})откат(?!\p{L}*\s+(?:не\s+(?:нуж|понадоб|требу)|нечего))|roll(?:ing)?[\s-]?back/iu

// «Not now»: a condition, a reserve line.
const LATER = new RegExp(flat(
  /(?:сейчас|пока)\s+(?:(?:её|ее|эту|это)\s+)?не\s+(?:запуска|выполня|вставля|отправля)/,
  /(?:только|лишь),?\s+(?:если|когда|тогда)/,
  /если\s+(?:я|через|от\s+меня|меня)\s[^.\n]{0,30}(?:молч|заглох|нет|не\s+(?:отвеч|верн|напиш|выйд))/,
  /запасн\p{L}+\s+(?:строк|команд)/,
  /only\s+(?:if|when)/,
  /if\s+i\s[^.\n]{0,30}(?:silent|quiet|(?:not|n['’]t)\s+(?:reply|answer|respond|come\s+back))/,
  /(?:hanya|cuma)\s+(?:jika|kalau|bila)/,
  /(?:jika|kalau|bila)\s+(?:saya|aku)\s[^.\n]{0,30}(?:diam|(?:tidak|tak|nggak)\s+(?:membalas|menjawab|kembali))/,
), 'iu')

// A ban: on this line, or on an earlier one that this line replaces.
const BAN = new RegExp(flat(
  /не\s+(?:запуска|выполня|вставля|отправля)/,
  /не\s+(?:надо|нужно|стоит|спеши)\s+(?:\S+\s+)?запускать/,
  /запускать\s+(?:\S+\s+)?(?:не\s+(?:надо|нужно|стоит)|нельзя|рано)/,
  /(?:do\s+not|don['’]?t|never)\s+(?:run|execute|paste|send)/,
  /jangan\s+(?:\S+\s+)?(?:di)?(?:jalankan|kirim|tempel)/,
), 'giu')

// A direct order to run it now.
const ORDER = new RegExp(flat(
  /(?<!не\s+)(?<!\p{L})(?:запускай|запусти|вставь|отправь|выполни|можно\s+запускать)\s+(?:(?:её|ее|на\s+маке|и)\s+)?(?:сейчас|теперь|эту|сегодня)(?!\p{L})/,
  /(?<!(?:not|n['’]t|never)\s+)(?<!\p{L})(?:run|send|paste)\s+(?:(?:it|this|this\s+one)\s+)?now(?!\p{L})/,
  /(?<!jangan\s+(?:\S+\s+)?)(?<!\p{L})(?:jalankan|kirim|tempel)\s+(?:(?:yang\s+)?ini\s+)?sekarang(?!\p{L})/,
), 'giu')

// «Here is the corrected one»: a ban said before it is about the earlier line.
const REPLACEMENT = new RegExp(flat(
  /(?<!\p{L})вот\s+(?:исправленная|правильная|настоящая)/,
  /here(?:['’]s|\s+is)\s+the\s+(?:fixed|corrected|right)/,
  /ini\s+yang\s+(?:benar|sudah\s+diperbaiki)/,
), 'iu')

const FENCE = /```(?:[\w+-]*\n)?([\s\S]*?)```/g
const INLINE_LINE = /^[ \t]*(?:\d+[ \t]*[-.)–][ \t]*)?`([^`\n]+)`[ \t]*$/gm
const NEXT_COMMAND = /```|^[ \t]*(?:\d+[ \t]*[-.)–][ \t]*)?`[^`\n]+`[ \t]*$/m
const SIGN_IN_LINE = /^[ \t]*https?:\/\/(?=\S*authorize)\S+[ \t]*$/im

const SENTENCE_END = /(?<=[.!?])\s+/
// Bold and italic marks go: «**не** запускай» is the same ban.
const paragraphs = (s: string): string[] => s.replace(/[*_~]+/g, '').split(/\n\s*\n/).filter(p => p.trim() !== '')

const notNow = (s: string): boolean => LATER.test(s) || s.search(BAN) >= 0
const holds = (s: string): boolean => notNow(s) || ROLLBACK.test(s)

/** A direct order with no «not now» after it («run this one now, only if …» is a hold). After an order the bare word
 * «rollback» is only a mention («run it now … nothing to roll back»). */
function ordered(par: string): boolean {
  const last = [...par.matchAll(ORDER)].at(-1)
  return last != null && !notNow(par.slice(last.index + last[0].length))
}

/** Every ban stands before «here is the corrected one», and nothing says «later»: this line is the live one. */
function replacesBanned(par: string): boolean {
  const at = par.search(REPLACEMENT)
  return at >= 0 && !LATER.test(par) && !ROLLBACK.test(par) && [...par.matchAll(BAN)].every(m => m.index < at)
}

/** What is said about a command right under it: two sentences, without the caption of the next command («Rollback:»). */
function saidBelow(after: string): string {
  const next = after.search(NEXT_COMMAND)
  const text = next < 0 ? after : after.slice(0, next)
  const all = paragraphs(text)
  const sentences = (all[0] ?? '').trim().split(SENTENCE_END)
  if (next >= 0 && all.length === 1 && sentences.at(-1)!.endsWith(':')) sentences.pop()
  return sentences.slice(0, 2).join(' ')
}

/** Is the command between `before` and `after` one he must not run now? */
function held(before: string, after: string): boolean {
  const above = paragraphs(before.replace(FENCE, '\n\n'))
  let near = above.at(-1) ?? ''
  // A short line («On the Mac:») is only a caption: what it is about stands one paragraph up.
  if (near.length < 25 && above.length > 1 && !holds(near)) near = above.at(-2) + '\n' + near
  if (ordered(near)) return false
  if (holds(near) && !replacesBanned(near)) return true
  return holds(saidBelow(after))
}

function liveCommand(text: string, shape: RegExp): boolean {
  for (const m of text.matchAll(shape)) {
    if (COMMAND.test(m[1]) && !held(text.slice(0, m.index), text.slice(m.index + m[0].length))) return true
  }
  return false
}

/** Does the text ask the person to do something with their own hands now — run a command, open a sign-in address? */
export function asksHandStep(text: unknown): boolean {
  if (typeof text !== 'string') return false
  if (text.includes('👍')) return false // his own 👍 is what is asked for: no buttons under such a message
  const prose = text.replace(FENCE, '\n\n')
  if (SIGN_IN_LINE.test(prose)) return true
  // Only the command and no words: «run it» or «do not run it» stood in an earlier message, unseen here.
  if (!/\p{L}/u.test(prose.replace(INLINE_LINE, ''))) return false
  return liveCommand(text, FENCE) || liveCommand(prose, INLINE_LINE)
}
