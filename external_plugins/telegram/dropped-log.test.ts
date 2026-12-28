/**
 * store-completeness AC 9 — logDropped writes `chat_type` (private | group | supergroup | channel) on every
 * line; anything else is null, never a raw value. STATE ISOLATION: a fresh mkdtemp dir per test.
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { droppedLogPath, logDropped } from './dropped-log'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dropped-log-unit-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('chat_type: the four Telegram chat types pass; an unknown or absent type is null', () => {
  const types = ['private', 'group', 'supergroup', 'channel', 'sender', undefined]
  types.forEach((t, i) => logDropped(dir, { message_id: i + 1 }, 'other', 'no-handler', () => {}, t))
  const got = readFileSync(droppedLogPath(dir), 'utf8').trim().split('\n').map(l => JSON.parse(l).chat_type)
  expect(got).toEqual(['private', 'group', 'supergroup', 'channel', null, null])
})

test('chat_id: a supergroup line only; private and basic-group lines carry no id', () => {
  for (const [i, t] of (['private', 'group', 'supergroup', 'channel'] as const).entries()) {
    logDropped(dir, { message_id: i + 1, chat: { id: -1001234 } }, 'other', 'no-handler', () => {}, t)
  }
  const got = readFileSync(droppedLogPath(dir), 'utf8').trim().split('\n').map(l => JSON.parse(l).chat_id)
  expect(got).toEqual([undefined, undefined, '-1001234', undefined])
})

test('chat_id: a supergroup line only; private and basic-group lines carry no id', () => {
  for (const [i, t] of (['private', 'group', 'supergroup', 'channel'] as const).entries()) {
    logDropped(dir, { message_id: i + 1, chat: { id: -1001234 } }, 'other', 'no-handler', () => {}, t)
  }
  const got = readFileSync(droppedLogPath(dir), 'utf8').trim().split('\n').map(l => JSON.parse(l).chat_id)
  expect(got).toEqual([undefined, undefined, '-1001234', undefined])
})
