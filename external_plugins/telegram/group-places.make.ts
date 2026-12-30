/**
 * Writes group-places.cases.json, the table «settings × place × who writes × what» shared with core (rules: sam-data
 * dev/analysis/2026-12-30-groups-topics-spec.md §2, R1–R5; its criterion A1). The rules are written here a second time on
 * purpose: this file imports nothing from the code the table checks. A rule changed → change it here, run
 * `bun group-places.make.ts`, and give core the same file.
 */
import { writeFileSync } from 'fs'
import { join } from 'path'

const ids = { owner: '111222333', coowner: '222333444', person: '333444555', topic_person: '444555666', other: '777000111', bot: '888000222' }
const TOPIC = '7'
const TEAM = { team: true, requireMention: true, allowFrom: ['none'] }

type Keys = Record<string, unknown>
type Force = { when: string; write: boolean; who: unknown }
const WHEN: Record<string, Keys> = {
  called: { requireMention: true }, every: { requireMention: false },
  '15m': { requireMention: true, every: 15 }, '30m': { requireMention: true, every: 30 },
}
const LINE: Record<string, string> = { now: 'every', packet: '15m' }
const force: { id: string; what: string; entry: Keys; topic: string | null; line: string | null; force: Force }[] = []
function add(what: string, entry: Keys, topic: string | null, line: string | null, f: Partial<Force>) {
  force.push({ id: `P${String(force.length + 1).padStart(3, '0')}`, what, entry, topic, line, force: { when: 'called', write: true, who: 'owner', ...f } })
}
const withPiece = (entry: Keys, piece: unknown): Keys => ({ ...entry, topics: { [TOPIC]: piece } })

// When: the topic's own, else its old subscription, else the group's.
for (const [g, keys] of Object.entries(WHEN)) {
  const entry = { ...TEAM, ...keys }
  add(`when: group ${g}, General`, entry, null, null, { when: g })
  add(`when: group ${g}, topic without a piece`, entry, TOPIC, null, { when: g })
  add(`when: group ${g}, topic with an empty piece`, withPiece(entry, {}), TOPIC, null, { when: g })
  add(`when: group ${g}, another topic has its own`, withPiece(entry, WHEN[g === 'every' ? 'called' : 'every']), '8', null, { when: g })
  for (const [t, own] of Object.entries(WHEN)) {
    add(`when: group ${g}, topic ${t}`, withPiece(entry, own), TOPIC, null, { when: t })
    add(`when: group ${g}, topic ${t}, General`, withPiece(entry, own), null, null, { when: g })
  }
  for (const [line, means] of Object.entries(LINE)) {
    add(`when: group ${g}, old line ${line}`, entry, TOPIC, line, { when: means })
    add(`when: group ${g}, old line ${line}, a piece without «when»`, withPiece(entry, { people: [] }), TOPIC, line, { when: means })
    add(`when: group ${g}, old line ${line}, the topic's own wins`, withPiece(entry, WHEN['30m']), TOPIC, line, { when: '30m' })
  }
}
// Writing and lists: the topic's own, else the group's; nobody but the owner where Sam only reads.
const LISTS: Record<string, unknown> = { none: undefined, one: [ids.person], all: 'all' }
const OWN: Record<string, unknown> = { none: undefined, empty: [], one: [ids.topic_person], all: 'all' }
const who = (v: unknown) => (Array.isArray(v) && v.length === 0) || v === undefined ? 'owner' : v
const key = (k: string, v: unknown): Keys => (v === undefined ? {} : { [k]: v })
for (const gw of [undefined, 'gated']) {
  for (const [gl, list] of Object.entries(LISTS)) {
    const entry = { ...TEAM, ...key('people', list), ...key('postPolicy', gw) }
    add(`list ${gl}, group ${gw ?? 'writes'}, General`, entry, null, null, { write: !gw, who: gw ? 'owner' : who(list) })
    for (const tw of [undefined, 'open', 'gated']) {
      for (const [tl, own] of Object.entries(OWN)) {
        const write = tw === undefined ? !gw : tw === 'open'
        add(`list ${gl}, group ${gw ?? 'writes'}; topic: list ${tl}, writing ${tw ?? 'as the group'}`,
          withPiece(entry, { ...key('people', own), ...key('postPolicy', tw) }), TOPIC, null,
          { write, who: write ? who(own === undefined ? list : own) : 'owner' })
      }
    }
  }
}
// What cannot be read = the narrowest.
const WIDE = { ...TEAM, requireMention: false, people: 'all' }
const NARROW = { when: 'called', write: false, who: 'owner' }
const BAD: Keys[] = [
  { requireMention: 'false' }, { requireMention: null }, { requireMention: 0 }, { every: 20 }, { every: '15' }, { every: null }, { requireMention: false, every: 5 },
  { postPolicy: 'closed' }, { postPolicy: null }, { postPolicy: false }, { people: 'ALL' }, { people: [Number(ids.person)] },
  { people: [ids.person, '@masha'] }, { people: {} }, { people: null }, { people: Array.from({ length: 51 }, (_, i) => String(900000000 + i)) },
]
for (const piece of [null, [], 'every', 15, ...BAD]) {
  add(`unreadable piece ${JSON.stringify(piece).slice(0, 40)}`, withPiece(WIDE, piece), TOPIC, null, NARROW)
}
add('unreadable piece, an old line', withPiece(WIDE, { every: 1 }), TOPIC, 'now', NARROW)
add('unreadable piece, the other topics', withPiece(WIDE, null), '8', null, { when: 'every', who: 'all' })
for (const topics of [null, [], 'x', 7]) {
  add(`topics is ${JSON.stringify(topics)}`, { ...WIDE, topics }, TOPIC, null, NARROW)
  add(`topics is ${JSON.stringify(topics)}, General`, { ...WIDE, topics }, null, null, { when: 'every', who: 'all' })
}
add('a key of a later version in a piece', withPiece(TEAM, { requireMention: false, colour: 1 }), TOPIC, null, { when: 'every' })
for (const every of [5, '15', null, 60]) add(`a bad «every» in the entry: ${JSON.stringify(every)}`, { ...TEAM, every, people: 'all' }, TOPIC, null, { who: 'all' })
add('«every» beside requireMention false, the entry', { ...TEAM, requireMention: false, every: 15 }, null, null, { when: 'every' })
add('«every» beside requireMention false, a piece', withPiece(TEAM, { requireMention: false, every: 30 }), TOPIC, null, { when: 'every' })
// An entry of the old shape: as before this task, its topics and subscriptions count for nothing; new is only the packet.
const OLD = { requireMention: true, allowFrom: [ids.person] }
add('old shape', OLD, TOPIC, 'now', { who: [ids.person] })
add('old shape, topics ignored', withPiece(OLD, { requireMention: false, postPolicy: 'gated', people: 'all' }), TOPIC, null, { who: [ids.person] })
add('old shape, broken topics ignored', { ...OLD, topics: 7 }, TOPIC, null, { who: [ids.person] })
add('old shape, every', { requireMention: false, allowFrom: [] }, TOPIC, null, { when: 'every', who: 'all' })
add('old shape, read only: the list as before', { ...OLD, postPolicy: 'gated' }, null, null, { write: false, who: [ids.person] })
for (const every of [15, 30]) add(`old shape, ${every}`, { ...OLD, every }, TOPIC, null, { when: `${every}m`, who: [ids.person] })

// Who wakes Sam and how. member = the bound of the group, member_topic = of this topic only; read = an ids-only wake.
const wakes: { id: string; entry: Keys; topic: string | null; from: string; message: string; wake: string | null; no_mention: boolean; read_only: boolean }[] = []
function wake(entry: Keys, topic: string | null, when: string, write: boolean, team: string[], member: string[], memberTopic: string[]) {
  for (const from of Object.keys(ids)) {
    for (const message of ['at', 'plain', 'forwarded_at']) {
      const task = message !== 'forwarded_at' && (message === 'at' || when === 'every')
      const got = team.includes(from) ? 'team' : member.includes(from) ? 'member' : memberTopic.includes(from) ? 'member_topic' : null
      const read = when === 'called' ? null : when === 'every' ? 'read' : 'packet'
      const w = task && got ? got : read
      const own = w !== null && w !== 'read' && w !== 'packet'
      wakes.push({ id: `R${String(wakes.length + 1).padStart(3, '0')}`, entry, topic, from, message, wake: w, no_mention: own && message !== 'at', read_only: own && !write })
    }
  }
}
const MASTERS = ['owner', 'coowner']
for (const [when, keys] of Object.entries(WHEN)) {
  const group = { ...TEAM, people: [ids.person] }
  const list = { people: [ids.person, ids.topic_person] }
  wake({ ...group, ...keys }, null, when, true, MASTERS, ['person'], [])
  wake(withPiece(group, { ...keys, ...list }), TOPIC, when, true, MASTERS, ['person'], ['topic_person'])
  wake(withPiece(group, { ...keys, ...list, postPolicy: 'gated' }), TOPIC, when, false, MASTERS, [], [])
}
// The group's list is in force only in the topic that writes: the bound is the topic's.
wake(withPiece({ ...TEAM, people: [ids.person], postPolicy: 'gated' }, { postPolicy: 'open' }), TOPIC, 'called', true, MASTERS, [], ['person'])

const lines = (rows: unknown[]) => rows.map(r => '  ' + JSON.stringify(r)).join(',\n')
writeFileSync(join(import.meta.dir, 'group-places.cases.json'), `{
 "about": "What is in force in a group or a topic, and who wakes Sam there. Shared by the plugin and core: keep the copies byte-equal. Made by group-places.make.ts of the plugin.",
 "ids": ${JSON.stringify(ids)},
 "force": [
${lines(force)}
 ],
 "wakes": [
${lines(wakes)}
 ]
}
`)
