import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createGroupsSeen, noteSeen, type SeenChats, type SeenUpdate } from './groups-seen'

const T0 = new Date('2026-12-25T09:00:00.000Z')
const later = (min: number) => new Date(T0.getTime() + min * 60_000)
const chat = (id: number, over = {}) => ({ id, type: 'supergroup', title: 'Работа', ...over })
const member = (id: number, from: number, was: string, is: string, over = {}): SeenUpdate => ({
  my_chat_member: { chat: chat(id, over), from: { id: from }, date: T0.getTime() / 1000, old_chat_member: { status: was }, new_chat_member: { status: is } },
})
const msg = (id: number, over = {}, extra = {}): SeenUpdate => ({ message: { chat: chat(id, over), ...extra } })

describe('groups-seen', () => {
  test('the bot is added: title, topics, who and when, admin or not', () => {
    expect(noteSeen({}, member(-1, 5, 'left', 'administrator', { is_forum: true }), T0)).toEqual({
      '-1': { title: 'Работа', forum: true, admin: true, added_by: '5', added_at: T0.toISOString(), seen_at: T0.toISOString() },
    })
  })
  test('someone else makes it admin later: the adder stays', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'member'), T0)
    expect(noteSeen(a, member(-1, 6, 'member', 'administrator'), T0)['-1']).toMatchObject({ added_by: '5', admin: true })
  })
  test('first seen by a message: who added and admin are absent, not guessed', () => {
    expect(noteSeen({}, msg(-1), T0)['-1']).toEqual({ title: 'Работа', forum: false, seen_at: T0.toISOString() })
  })
  test('the bot left or was removed → the entry goes; restricted but inside stays', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'member'), T0)
    expect(noteSeen(a, member(-1, 5, 'member', 'left'), T0)).toEqual({})
    expect(noteSeen(a, member(-1, 5, 'member', 'kicked'), T0)).toEqual({})
    const u = member(-1, 5, 'member', 'restricted')
    u.my_chat_member!.new_chat_member.is_member = true
    expect(Object.keys(noteSeen(a, u, T0))).toEqual(['-1'])
  })
  test('a change of number, both service messages in either order → only the new one, with the old adder', () => {
    const a = noteSeen({}, member(-1, 5, 'left', 'administrator', { type: 'group' }), T0)
    const to = msg(-1, { type: 'group' }, { migrate_to_chat_id: -100 })
    const from = msg(-100, {}, { migrate_from_chat_id: -1 })
    for (const order of [[to, from], [from, to], [msg(-100), from, to], [msg(-100), to, from]]) {
      const r = order.reduce<SeenChats>((m, u) => noteSeen(m, u, T0), a)
      expect(Object.keys(r)).toEqual(['-100'])
      expect(r['-100']).toMatchObject({ added_by: '5', added_at: T0.toISOString(), admin: true, title: 'Работа' })
    }
  })
  test('private chats, channels and other updates change nothing', () => {
    const m: SeenChats = {}
    for (const u of [msg(5, { type: 'private' }), msg(-9, { type: 'channel' }), {}]) expect(noteSeen(m, u, T0)).toBe(m)
  })
  test('the same again → no write (same object) for an hour; a new title or topics → a write', () => {
    const a = noteSeen({}, msg(-1), T0)
    expect(noteSeen(a, msg(-1), later(59))).toBe(a)
    expect(noteSeen(a, msg(-1), later(60))).not.toBe(a)
    expect(noteSeen(a, msg(-1, { title: 'Новое' }), later(1))['-1'].title).toBe('Новое')
    expect(noteSeen(a, msg(-1, { is_forum: true }), later(1))['-1'].forum).toBe(true)
  })
  test('50 at most: the longest unseen goes, never the current one', () => {
    let m: SeenChats = {}
    for (let i = 1; i <= 51; i++) m = noteSeen(m, msg(-i), later(i))
    expect(Object.keys(m).length).toBe(50)
    expect(m['-1']).toBeUndefined()
    expect(m['-51']).toBeDefined()
  })
  test('the file: survives a restart; a broken one → one log line and a new start, no title in the log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-seen-'))
    try {
      const file = join(dir, 'groups-seen.json')
      const logs: string[] = []
      const log = (l: string) => { logs.push(l) }
      createGroupsSeen(file, log)(member(-1, 5, 'left', 'member'))
      createGroupsSeen(file, log)(msg(-2))
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).groups).sort()).toEqual(['-1', '-2'])
      expect(logs).toEqual([])
      writeFileSync(file, '{broken')
      createGroupsSeen(file, log)(msg(-3))
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).groups)).toEqual(['-3'])
      expect(logs.length).toBe(1)
      expect(logs[0]).not.toContain('Работа')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
