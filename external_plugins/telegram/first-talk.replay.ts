/**
 * Replay of the first talk: every screen S1–S6a in EN, RU and ID, as a person would see it, in seconds — no bot, no
 * install. Run it before any change of core's first-talk.json goes out, and compare with the author's document:
 *
 *   bun first-talk.replay.ts <core>/.claude/skills/user-onboarding [en|ru|id] [--json]
 *
 * Two walks per language: (1) every question asked — trip, two ticks, the WhatsApp task; (2) everything skipped.
 * `--v6` plays first-talk-v6.json instead, as an owner its `only_for` names: the seven walks of V6 below.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { OWNER, answerUntil, fakeInstall, fakeTelegram, runTalk, until, type Seen } from './first-talk.fake'
import { DATA_NAME, DATA_NAME_V6, type TalkData } from './first-talk'

const [dir, ...rest] = process.argv.slice(2)
const v6 = rest.includes('--v6')
if (!dir || !existsSync(join(dir, v6 ? DATA_NAME_V6 : DATA_NAME))) {
  console.error('usage: bun first-talk.replay.ts <user-onboarding skill folder> [en|ru|id] [--json] [--v6]')
  process.exit(2)
}
const langs = ['en', 'ru', 'id'].filter(l => !rest.some(a => ['en', 'ru', 'id'].includes(a)) || rest.includes(l))
const files: Record<string, string | Uint8Array> = { [DATA_NAME]: readFileSync(join(dir, DATA_NAME), 'utf8') }
for (const n of readdirSync(join(dir, 'assets')).filter(n => n.startsWith('sam-is-here'))) files[join('assets', n)] = readFileSync(join(dir, 'assets', n))
let data: TalkData | undefined
if (v6) {
  data = { ...JSON.parse(readFileSync(join(dir, DATA_NAME_V6), 'utf8')), only_for: [OWNER] } as TalkData
  files[DATA_NAME_V6] = JSON.stringify(data)
  for (const p of data.order.flatMap(id => Object.values(data!.screens[id].picture ?? {}))) if (existsSync(join(dir, p))) files[p] = readFileSync(join(dir, p))
}

async function walk(lang: string, answers: Record<string, string[]>): Promise<{ screens: Seen[]; handover: string }> {
  const at = fakeInstall(files, lang)
  try {
    const tg = fakeTelegram()
    const w = runTalk(at, tg)
    if (!w.talk.active()) throw new Error(`the script is off: ${w.errors.join('')}`)
    w.talk.begin()
    await until(() => w.last()?.rows != null)
    await until(() => tg.seen[0].picture != null) // it joins the greeting a moment later
    // Each screen is copied before the answer marks it.
    const copy: Seen[] = []
    const take = () => { for (const m of tg.seen.slice(copy.length)) copy.push(structuredClone(m)) }
    await answerUntil(w, answers, 'done', async () => {
      const picture = data?.screens[w.state().step]?.picture
      // The question, not `last()`: after «other» the last message is the one that waits for typing, it has no picture.
      if (picture && files[picture[lang as 'en']]) await until(() => tg.seen.findLast(m => m.rows)!.picture != null)
      take()
    })
    take()
    return { screens: copy.filter(m => !m.removesField), handover: w.events[0]?.content.replace(at.home, '~') ?? '(none)' }
  } finally {
    rmSync(at.home, { recursive: true, force: true })
  }
}

/** The branches of v6; a story is answered by the session at once (its words are not shown here). */
const V6: Record<string, Record<string, string[]>> = (() => {
  const start = { S1: ['tg'], S1b: ['next'], 'S2-data': ['next'] }
  const place = { S4: ['location'], S4b: ['live'] }
  const cards = (yes: number[]) => Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`ask${n}`, [yes.includes(n) ? 'yes' : 'no']]))
  const nothing = { ...start, S5: ['work', 'next'], work: ['skip'], eat: ['skip'], home: ['skip'], fun: ['skip'] }
  return {
    'a story by voice': { ...start, S5: ['work', 'home', 'next'], work: ['say:bikes'], eat: ['tell'], listen: ['voice:reports every Monday'], home: ['yes'], fun: ['surf'], surf: ['yes'], S4: ['location'], S4b: ['month'] },
    'a story on S5': { ...start, S5: ['work', 'say:I build a house'], home: ['other', 'say:I need to buy food every day'], fun: ['sport'], sport: ['yes'], ...place },
    'I do not know, three yes': { ...start, S5: ['work', 'next'], work: ['skip'], eat: ['dunno'], ...cards([1, 3, 5]), most: ['reports'], home: ['sometimes'], fun: ['travel'], travel: ['yes'], ...place },
    'I do not know, no yes': { ...start, S5: ['work', 'next'], work: ['skip'], eat: ['dunno'], ...cards([]), none: ['say:queues'], home: ['no'], fun: ['cook'], cook: ['yes'], ...place },
    'everything skipped, lives here': { ...nothing, ...place, S6: ['skip'] },
    'everything skipped, on a trip': { ...nothing, S4: ['location'], S4b: ['week'], S6t: ['ticket'] },
    'neither work nor projects': { ...start, S5: ['home', 'next'], eat: ['tell'], listen: ['say:cleaning'], home: ['no'], fun: ['say:chess'], ...place },
  }
})()

const skipWord: Record<string, string> = { en: 'Skip', ru: 'Пропустить', id: 'Lewati' }
async function liveWalks(lang: string): Promise<[string, Awaited<ReturnType<typeof walk>>][]> {
  return [
    ['every question', await walk(lang, { S1: ['tg'], S4: ['location'], S4a: ['trip'], S4b: ['week'], S5: ['home', 'work', 'next'], S6: ['cleaner'], S6a: ['connect'] })],
    ['everything skipped', await walk(lang, { S1: ['skip'], S4: [`say:${skipWord[lang]}`], S5: ['next'], S6: ['skip'] })],
  ]
}
const out: Record<string, unknown> = {}
for (const lang of langs) {
  const walks: [string, Awaited<ReturnType<typeof walk>>][] = []
  if (v6) for (const [title, a] of Object.entries(V6)) walks.push([title, await walk(lang, a)])
  else walks.push(...(await liveWalks(lang)))
  out[lang] = v6 ? Object.fromEntries(walks) : { full: walks[0][1], skipped: walks[1][1] }
  if (rest.includes('--json')) continue
  for (const [title, w] of walks) {
    console.log(`\n════════ ${lang.toUpperCase()} · ${title} ════════`)
    for (const m of w.screens) {
      if (m.picture) console.log(`\n🖼  ${m.picture}`)
      else console.log('')
      console.log(m.text)
      for (const r of m.rows ?? []) console.log(`   ${r.map(b => `[${b.text}]`).join(' ')}${m.field ? '   ← keyboard under the field' : ''}`)
    }
    console.log(`\n→ session: ${w.handover}`)
  }
}
if (rest.includes('--json')) console.log(JSON.stringify(out, null, 1))
