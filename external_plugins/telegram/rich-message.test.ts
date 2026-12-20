/**
 * AC8 (spec sam-data dev/analysis/2026-12-20-tg-rich-message-architect.md §3): the pure reader turns a Telegram
 * RichMessage (Bot API 10.1) into plain text. One fixture holds every receivable RichBlock type and the RichText
 * shapes; every text leaf L01…L45 must appear exactly once, in order; every media / map block gives its marker; a
 * block or RichText type the reader does not know gives its text, or `[<type>]` without one.
 */
import { describe, test, expect } from 'bun:test'
import { readRichMessage } from './rich-message'

const cap = (text: unknown, credit?: unknown) => ({ text, ...(credit != null ? { credit } : {}) })
const p = (text: unknown) => ({ type: 'paragraph', text })

const FIXTURE = {
  blocks: [
    p('L01'),
    { type: 'heading', size: 2, text: ['L02 ', { type: 'bold', text: { type: 'italic', text: 'L03' } }, ' ', { type: 'url', text: 'L04', url: 'https://example.org/a' }] },
    { type: 'pre', text: 'L05', language: 'ts' },
    { type: 'footer', text: 'L06' },
    { type: 'divider' },
    { type: 'mathematical_expression', expression: 'L07' },
    { type: 'anchor', name: 'anchor-name' },
    {
      type: 'list',
      items: [
        { label: '1.', blocks: [p('L08'), { type: 'list', items: [{ label: 'a.', blocks: [p('L09')] }] }] },
        { label: '2.', blocks: [p('L10')], has_checkbox: true },
      ],
    },
    { type: 'blockquote', blocks: [p('L11')], credit: 'L12' },
    { type: 'expandable_blockquote', blocks: [p('L13')], credit: 'L14' },
    { type: 'pullquote', text: 'L15', credit: 'L16' },
    { type: 'collage', blocks: [{ type: 'photo', photo: [{ file_id: 'P1' }], caption: cap('L17') }], caption: cap('L18', 'L19') },
    { type: 'slideshow', blocks: [{ type: 'video', video: { file_id: 'V1' }, caption: cap('L20') }], caption: cap('L21') },
    {
      type: 'table',
      cells: [
        [{ text: 'L22', is_header: true, align: 'left', valign: 'top' }, { text: 'L23', align: 'left', valign: 'top' }],
        [{ text: 'L24', align: 'left', valign: 'top' }, { align: 'left', valign: 'top' }],
      ],
      caption: 'L25',
    },
    { type: 'details', summary: 'L26', blocks: [p('L27')] },
    { type: 'map', location: { latitude: 1.5, longitude: 2.5 }, zoom: 10, width: 100, height: 100, caption: cap('L28') },
    {
      type: 'buttons',
      buttons: [
        { text: 'L29', url: 'https://example.org/b' },
        { text: { type: 'custom_emoji', custom_emoji_id: '42', alternative_text: 'L30' }, callback_data: 'cb' },
      ],
    },
    { type: 'animation', animation: { file_id: 'A1', file_name: 'anim.mp4' }, caption: cap('L31') },
    { type: 'audio', audio: { file_id: 'AU1', title: 'Song' }, caption: cap('L32') },
    { type: 'document', document: { file_id: 'D1', file_name: 'report.pdf' }, caption: cap('L33') },
    { type: 'photo', photo: [{ file_id: 'P2' }, { file_id: 'P3' }], caption: cap('L34') },
    { type: 'video', video: { file_id: 'V2' }, caption: cap('L35') },
    { type: 'voice_note', voice_note: { file_id: 'VN1' }, caption: cap('L36') },
    p([
      { type: 'custom_emoji', custom_emoji_id: '43', alternative_text: 'L37' },
      ' ',
      { type: 'mathematical_expression', expression: 'L38' },
      ' ',
      { type: 'button', button: { text: 'L39', url: 'https://example.org/c' } },
      ' ',
      { type: 'strikethrough', text: 'L40' },
      ' ',
      { type: 'text_mention', text: 'L41', user: { id: 5, is_bot: false, first_name: 'x' } },
      ' ',
      { type: 'zz_new_rich_text', text: 'L42' },
      ' ',
      { type: 'zz_bare_rich_text' },
    ]),
    { type: 'zz_new_block', text: 'L43' },
    { type: 'zz_new_container', blocks: [p('L44')] },
    { type: 'zz_bare_block' },
    p('L45'),
  ],
}

const out = readRichMessage(FIXTURE)
const lineOf = (needle: string) => out.split('\n').find(l => l.includes(needle)) ?? ''
const indent = (l: string) => l.length - l.trimStart().length

describe('AC8 — readRichMessage', () => {
  test('every text leaf appears exactly once, in order', () => {
    let at = -1
    for (let i = 1; i <= 45; i++) {
      const leaf = 'L' + String(i).padStart(2, '0')
      const first = out.indexOf(leaf)
      expect(first, `${leaf} missing in:\n${out}`).toBeGreaterThan(-1)
      expect(out.indexOf(leaf, first + 1), `${leaf} twice`).toBe(-1)
      expect(first, `${leaf} out of order in:\n${out}`).toBeGreaterThan(at)
      at = first
    }
  })

  test('every media and map block gives a marker naming its type', () => {
    for (const m of ['[photo]', '[video]', '[animation', '[audio', '[document: report.pdf]', '[voice_note]', '[map']) {
      expect(out, m).toContain(m)
    }
    expect(out.split('[photo]').length - 1).toBe(2) // collage photo + the photo block
    expect(out.split('[video]').length - 1).toBe(2) // slideshow video + the video block
  })

  test('a table row is one line, cells separated', () => {
    const row = lineOf('L22')
    expect(row).toContain('L23')
    expect(row.indexOf('L22')).toBeLessThan(row.indexOf('L23'))
    expect(lineOf('L24')).not.toContain('L22')
  })

  test('list items keep their label; nested blocks are indented deeper', () => {
    expect(lineOf('L08')).toContain('1.')
    expect(lineOf('L09')).toContain('a.')
    expect(lineOf('L10')).toContain('2.')
    expect(indent(lineOf('L09'))).toBeGreaterThan(indent(lineOf('L08')))
  })

  test('an unknown block or RichText type without text gives [<type>], never skipped', () => {
    expect(out).toContain('[zz_bare_block]')
    expect(out).toContain('[zz_bare_rich_text]')
  })

  test('a plain string and an array are RichText too', () => {
    expect(readRichMessage({ blocks: [p(['a', ['b', { type: 'bold', text: 'c' }]])] })).toBe('abc')
  })

  test('a divider only, or a malformed value, reads as empty text', () => {
    expect(readRichMessage({ blocks: [{ type: 'divider' }] })).toBe('')
    expect(readRichMessage({ blocks: [{ type: 'anchor', name: 'x' }] })).toBe('')
    for (const bad of [null, undefined, 'x', 5, {}, { blocks: 'x' }, { blocks: [null, 7, 'x'] }]) {
      expect(() => readRichMessage(bad)).not.toThrow()
    }
    expect(readRichMessage(null)).toBe('')
    expect(readRichMessage({ blocks: 'x' })).toBe('')
  })

  test('a newline inside a file name cannot forge a line', () => {
    const got = readRichMessage({ blocks: [{ type: 'document', document: { file_id: 'D', file_name: 'a\nb.pdf' } }] })
    expect(got).toBe('[document: a b.pdf]')
  })
})
