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
 * The live probe (AC-7/AC-8 + review r1 m1, sam-data dev/analysis/2026-12-09-tg-tables-review.md): MAIN sends this
 * through the reply tool after the release. It covers the GFM behaviours that change our usual reply shape:
 * (1) lines split by single newlines, (2) a prose line right after a table, (3) `$` amounts, (4) `||` / `==` in
 * prose, and `<id>` in prose, in a table cell and in inline code (prose and cell).
 */
export const SAMPLE_PROBE = [
  'Проба таблиц. Строка 1: одна мысль.',
  'Строка 2: вторая мысль, одинарный перенос выше.',
  'Строка 3: третья мысль, одинарный перенос выше.',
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
  '| Цена | $154/$200 |',
  '',
  'Номер брони — <id>, в коде — `<id>`.',
  'Деньги: $15k и $45k, лимит $154/$200.',
  'Палки и равно: a || b, x == y, ||это|| и ==это==.',
].join('\n')
