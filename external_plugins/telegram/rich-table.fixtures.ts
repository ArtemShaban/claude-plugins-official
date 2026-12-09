/** The spec's samples (sam-data dev/analysis/2026-12-09-tg-tables-spec.md §3): A money, B 6 columns, C prose + <id> + A. */
export const SAMPLE_A = [
  '| Статья | IDR | USD |',
  '|---|--:|--:|',
  '| Вилла, месяц | 25 000 000 | 1 540 |',
  '| Байк | 2 500 000 | 154 |',
  '| Итого | 27 500 000 | 1 694 |',
].join('\n')

export const SAMPLE_B = [
  '| Отель | Цена/ночь | Рейтинг | До пляжа | Завтрак | Ссылка |',
  '|---|---:|:-:|---|---|---|',
  '| Alila | 3 200 000 | 9.1 | 200 м | да | [сайт](https://example.com/alila) |',
  '| Como | 2 900 000 | 8.8 | 50 м | нет | — |',
  '| Hoshinoya | 6 100 000 | 9.4 | 4 км | да | — |',
].join('\n')

export const SAMPLE_C = [
  '**Итог** по месяцу:',
  '',
  '- вилла',
  '- байк',
  '',
  'Номер брони — <id>, пришлю позже.',
  '',
  SAMPLE_A,
].join('\n')

/**
 * The live probe (architect sam-data dev/analysis/2026-12-09-tg-tables-architect.md «Live probe for MAIN»): MAIN sends
 * this verbatim as ONE reply after the release. Lines split by single newlines, bold / italic / a list, tables A, B and
 * «Поле» (with `<id>`, `<u>x</u>`, `$`, bold in cells), a prose line right under table A, `<id>` / `<u>x</u>` in prose
 * and in code, `$` amounts, `||` / `==`, `![](url)`, a fenced block.
 */
export const SAMPLE_PROBE = [
  'Проба таблиц. Строка 1: одна мысль.',
  'Строка 2: вторая мысль, одинарный перенос выше.',
  'Строка 3: третья мысль, одинарный перенос выше.',
  '',
  '**Жирный**, *курсив* и список:',
  '- пункт один',
  '- пункт два',
  '',
  SAMPLE_A,
  'Строка сразу после таблицы, без пустой строки.',
  '',
  SAMPLE_B,
  '',
  '| Поле | Значение |',
  '|---|---|',
  '| Бронь | <id> |',
  '| Код | `<id>` |',
  '| Тег | <u>x</u> |',
  '| Цена | $154/$200 |',
  '| Итог | **1 694** |',
  '',
  'Номер брони — <id>, в коде — `<id>`.',
  'Тег в тексте: <u>x</u>, в коде: `<u>x</u>`.',
  'Деньги: $15k и $45k, лимит $154/$200.',
  'Палки и равно: a || b, x == y, ||это|| и ==это==.',
  'Картинка-ссылка: ![](https://example.com/a.png)',
  '',
  '```',
  '<u>x</u> в блоке кода',
  '```',
].join('\n')
