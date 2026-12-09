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
