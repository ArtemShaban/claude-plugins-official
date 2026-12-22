/**
 * Replay of the first talk: every screen S1–S6a in EN, RU and ID, as a person would see it, in seconds — no bot, no
 * install. Run it before any change of core's first-talk.json goes out, and compare with the author's document:
 *
 *   bun first-talk.replay.ts <core>/.claude/skills/user-onboarding [en|ru|id] [--json]
 *
 * Two walks per language: (1) every question asked — trip, two ticks, the WhatsApp task; (2) everything skipped.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { fakeInstall, fakeTelegram, runTalk, until, type Seen } from './first-talk.fake'
import { DATA_NAME } from './first-talk'

const [dir, ...rest] = process.argv.slice(2)
if (!dir || !existsSync(join(dir, DATA_NAME))) {
  console.error('usage: bun first-talk.replay.ts <user-onboarding skill folder> [en|ru|id] [--json]')
  process.exit(2)
}
const langs = ['en', 'ru', 'id'].filter(l => !rest.some(a => ['en', 'ru', 'id'].includes(a)) || rest.includes(l))
const files: Record<string, string | Uint8Array> = { [DATA_NAME]: readFileSync(join(dir, DATA_NAME), 'utf8') }
for (const n of readdirSync(join(dir, 'assets')).filter(n => n.startsWith('sam-is-here'))) files[join('assets', n)] = readFileSync(join(dir, 'assets', n))

async function walk(lang: string, steps: string[]): Promise<{ screens: Seen[]; handover: string }> {
  const at = fakeInstall(files, lang)
  try {
    const tg = fakeTelegram()
    const w = runTalk(at, tg)
    if (!w.talk.active()) throw new Error(`the script is off: ${w.errors.join('')}`)
    w.talk.begin()
    await until(() => w.last()?.rows != null)
    // Each screen is copied before the answer marks it.
    const copy: Seen[] = []
    const take = () => { for (const m of tg.seen.slice(copy.length)) copy.push(structuredClone(m)) }
    for (const s of steps) {
      take()
      if (s === 'location') await w.say('(location: -8.5, 115.2)', { kind: 'location' })
      else if (s.startsWith('say:')) await w.say(s.slice(4))
      else await w.press(s)
    }
    take()
    return { screens: copy.filter(m => !m.removesField), handover: w.events[0]?.content.replace(at.home, '~') ?? '(none)' }
  } finally {
    rmSync(at.home, { recursive: true, force: true })
  }
}

const skipWord: Record<string, string> = { en: 'Skip', ru: 'Пропустить', id: 'Lewati' }
const out: Record<string, unknown> = {}
for (const lang of langs) {
  const full = await walk(lang, ['tg', 'location', 'trip', 'week', 'home', 'work', 'next', 'cleaner', 'connect'])
  const skipped = await walk(lang, ['skip', `say:${skipWord[lang]}`, 'next', 'skip'])
  out[lang] = { full, skipped }
  if (rest.includes('--json')) continue
  for (const [title, w] of [['every question', full], ['everything skipped', skipped]] as const) {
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
