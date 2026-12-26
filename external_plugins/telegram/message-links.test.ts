/** The pure part of message-links.ts (spec sam-data dev/specs/2026-12-26-tg-whole-messages-spec.md §5). Texts are invented. */
import { describe, test, expect } from 'bun:test'
import { addressAfter, messageText, ownTextWithLinks, textWithLinks } from './message-links'

const tl = (offset: number, length: number, url: string) => ({ type: 'text_link', offset, length, url })

describe('addressAfter', () => {
  test('nothing when the words are the address, a missing scheme or a final slash aside', () => {
    for (const [words, url] of [
      ['https://example.org/a', 'https://example.org/a'],
      ['example.org', 'https://example.org/'],
      ['example.org/a/', 'http://example.org/a'],
      ['https://example.org', 'https://example.org/'],
    ]) expect(addressAfter(words, url), words).toBe('')
  })
  test('the address when the words show another one', () => {
    expect(addressAfter('bank.example', 'https://evil.example/')).toBe(' (https://evil.example/)')
    expect(addressAfter('http://example.org', 'https://example.org')).toBe(' (https://example.org)')
    expect(addressAfter('x', undefined)).toBe('')
  })
  test('one line: an address cannot forge a line of the text', () => {
    expect(addressAfter('x', 'https://e.org/a\nb')).toBe(' (https://e.org/a b)')
  })
})

describe('textWithLinks', () => {
  test('any order of entities, a style over them', () => {
    expect(textWithLinks('ab cd', [tl(3, 2, 'https://e.org/2'), { type: 'bold', offset: 0, length: 5 }, tl(0, 2, 'https://e.org/1')]))
      .toBe('ab (https://e.org/1) cd (https://e.org/2)')
  })
  test('an entity that ends outside the text is not read', () => {
    expect(textWithLinks('ab', [tl(1, 5, 'https://e.org/')])).toBe('ab')
  })
})

describe('messageText', () => {
  test('a label of the caller stays; the buttons go under it', () => {
    expect(messageText({ reply_markup: { inline_keyboard: [[{ text: 'Go', login_url: { url: 'https://e.org/l' } }]] } }, '(photo)'))
      .toBe('(photo)\n[buttons: Go → https://e.org/l]')
  })
  test('an error while reading links costs the links, not the message', () => {
    const bad = { text: 'kept', get entities(): unknown[] { throw new Error('x') } }
    expect(messageText(bad, 'kept')).toBe('kept')
  })
  test('the cut never splits an emoji', () => {
    expect(ownTextWithLinks({ text: 'a🙂b' }, 2)).toBe('a')
  })
})
