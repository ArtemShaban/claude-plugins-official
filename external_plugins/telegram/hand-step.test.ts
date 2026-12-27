/**
 * hand-step.ts — when the plugin puts «Готово» itself (spec sam-data dev/specs/2026-12-25-done-button-guard-spec.md
 * §2.2-2.4, К2-К4). Every text here is invented.
 */
import { describe, expect, test } from 'bun:test'
import { asksHandStep } from './hand-step'

const CMD = '```\nbrew upgrade demo-tool\n```'
const BACK = '```bash\nsudo /usr/local/bin/demo switch old\n```'
const URL_IN = 'https://login.example.com/oauth/authorize?client=demo&state=1'

describe('a step for his hands → yes', () => {
  for (const [name, text] of [
    ['a caption and a terminal command in a code block', `Запусти на маке:\n${CMD}`],
    ['a full path to a program', 'Обнови утилиту:\n```sh\n/usr/bin/demo --update\n```'],
    ['a one-line code block', 'Запусти:\n```cd /tmp/demo```'],
    ['two steps and a bare sign-in address on its own line', `Нужен твой вход.\n\n1 - Открой и нажми Authorize:\n\n${URL_IN}\n\n2 - Код пришли сюда`],
    ['a bot command in backticks on its own line', 'Отправь это боту:\n`/restart_demo`'],
    ['a command under a step number', 'Два шага:\n1. `cd /tmp/demo`\n2. Скажи, что вышло'],
    ['a live command and a rollback line', `Запусти сейчас:\n${CMD}\n\nОткат, только если я молчу 15 минут:\n${BACK}`],
    ['a live command, the rollback caption right under it', `Обнови утилиту:\n${CMD}\nЕсли я замолчу на 10 минут, вот откат:\n${BACK}`],
    ['a live command after the rollback line', `Откат, сейчас не запускай:\n${BACK}\n\nА эту строку запусти сейчас, она обновит утилиту:\n${CMD}`],
    ['a ban on the earlier line, an order for this one', `Прошлую строку не запускай, запусти эту сейчас:\n${CMD}`],
    ['a ban on the earlier line, here is the corrected one', `Там опечатка, не запускай её. Вот исправленная:\n${CMD}`],
    ['an order, then the word rollback as a mention', `Запусти сейчас, она только читает. Откатывать нечего.\n${CMD}`],
    ['no rollback needed', `Проверка для мака, откат не нужен:\n${CMD}`],
    ['en', `Do not run the old line, run this one now:\n${CMD}`],
    ['id', `Jangan jalankan yang lama, jalankan yang ini sekarang:\n${CMD}`],
  ] as const) test(name, () => expect(asksHandStep(text)).toBe(true))
})

describe('not now, not for his hands → no', () => {
  for (const [name, text] of [
    // The ban before the command.
    ['ru ban before', `Строка про запас, сейчас не запускай:\n${CMD}`],
    ['ru ban in bold', `Сейчас **не** запускай, это на потом:\n${CMD}`],
    ['ru infinitive ban', `Эту строку запускать пока не надо, она на вечер:\n${CMD}`],
    ['en ban before', `Do not run this yet, it is for tonight:\n${CMD}`],
    ['en ban before, contraction', `Don’t run it yet, please wait:\n${CMD}`],
    ['id ban before', `Jangan dijalankan dulu, ini untuk nanti malam:\n${CMD}`],
    ['the ban stands over a short caption', `Сейчас не запускай, это на вечер.\n\nСтрока:\n${CMD}`],
    ['the short caption itself is a rollback', `Первую строку запусти сейчас.\n\nОткат:\n${BACK}`],
    // The ban right after it.
    ['ru ban after', `Строка для мака:\n${CMD}\nПока её не запускай.`],
    ['en ban after', `A line for the Mac:\n${CMD}\nIt updates the tool. Do not run it yet.`],
    ['id ban after', `Baris untuk Mac:\n${CMD}\nJangan jalankan sekarang.`],
    // A condition or a rollback.
    ['ru only if I am silent', `Запусти, только если я молчу дольше 10 минут:\n${CMD}`],
    ['ru order with a condition', `Запусти эту, только если я молчу 10 минут:\n${CMD}`],
    ['ru if there is nothing from me', `Если через 10 минут от меня ничего нет:\n${CMD}`],
    ['ru if I do not answer', `Если я не отвечу до вечера, эта строка поднимет сервис:\n${CMD}`],
    ['en if I do not come back', `If I don’t come back in 10 minutes, this line restarts me:\n${CMD}`],
    ['en only if', `Run this only if I go silent for 10 minutes:\n${CMD}`],
    ['en order with a condition', `Run this now only if I do not reply:\n${CMD}`],
    ['id only if', `Jalankan hanya jika saya diam 10 menit:\n${CMD}`],
    ['ru rollback', `Строка отката на прошлую версию:\n${BACK}`],
    ['a corrected rollback line', `Не запускай прошлую. Вот исправленная строка отката:\n${BACK}`],
    ['en rollback', `The rollback line for the old version:\n${BACK}`],
    ['id rollback', `Baris rollback ke versi lama:\n${BACK}`],
    // Not a step at all.
    ['only a command, no words', CMD],
    ['only an inline command, no words', '`/restart_demo`'],
    ['a text to forward in a code block', 'Перешли им:\n```\nДобрый день! Ждём вас в 9:00.\n```'],
    ['a table in a code block', 'Итог:\n```\nдень | сумма\nпн   | 10\n```'],
    ['a number in a code block', 'Номер заказа:\n```\n0012345\n```'],
    ['a command inside a sentence', 'Я уже выполнил `git status`, там чисто.'],
    ['a plain bare link', 'Вот статья:\n\nhttps://example.com/news/1'],
    ['a one-time page', 'Впиши код сюда:\n\nhttps://form.example.com/once/ab12'],
    ['a sign-in address in a quote', `Он прислал:\n\n> ${URL_IN}`],
    ['a sign-in address inside a sentence', `Адрес такой: ${URL_IN} — он уже не нужен.`],
    ['his own 👍 is asked for, a command', `Поставь 👍, и я открою доступ. Потом запусти:\n${CMD}`],
    ['his own 👍 is asked for, a sign-in address', `Поставь 👍:\n\n${URL_IN}`],
    ['an unclosed code block', 'Запусти:\n```\nbrew upgrade demo-tool'],
    ['empty', ''],
  ] as const) test(name, () => expect(asksHandStep(text)).toBe(false))

  test('not a string → no, never a throw', () => {
    for (const v of [undefined, null, 5, {}]) expect(asksHandStep(v)).toBe(false)
  })
})
