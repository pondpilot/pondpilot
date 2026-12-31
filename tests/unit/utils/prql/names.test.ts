import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import { isPrqlLibraryName, quotePrqlColumn, quotePrqlName } from '@utils/prql/names';

import { bindings } from './bindings';

const sql = (source: string) => {
  const result = compilePrqlSource(bindings, source);
  if (!result.ok) throw new Error(result.errors[0].message);
  return result.output.replace(/\s+/g, ' ').replaceAll('"', '').trim();
};

const NAMES = [
  ...['id', 'date', 'time', 'timestamp', 'count', 'sum', 'min', 'max', 'average', 'first', 'last'],
  ...[
    'rank',
    'range',
    'text',
    'int',
    'type',
    'case',
    'let',
    'null',
    'true',
    'this',
    'group',
    'order',
  ],
  ...['filter', 'select', 'from', 'join', 'all', 'any', 'in', 'as', 'not', 'math', 'net amount'],
  ...['größe', '1st', 'func', 'prql', 'std', 'loop', 'value', 'year', 'row_number', 'internal'],
];

describe('names in PRQL', () => {
  it.each(NAMES)('finds a column with the name %s in every step', (name) => {
    const column = quotePrqlColumn(name);
    expect(sql(`from a\nfilter ${column} == 1`)).toBe(`SELECT * FROM a WHERE ${name} = 1`);
    expect(sql(`from a\nsort {-${column}}`)).toBe(`SELECT * FROM a ORDER BY ${name} DESC`);
    expect(sql(`from a\nselect {${column}, x = 1}`)).toBe(`SELECT ${name}, 1 AS x FROM a`);
    expect(sql(`from a\ngroup {${column}} (aggregate {n_ = max b})`)).toContain(`GROUP BY ${name}`);
    expect(sql(`from o=a\njoin c=b (==id)\nfilter c.${quotePrqlName(name)} == 1`)).toContain(
      `WHERE c.${name} = 1`,
    );
  });

  it('knows that a table with such a name needs its schema', () => {
    expect(isPrqlLibraryName('date')).toBe(true);
    expect(sql('from main.date\ntake 1')).toBe('SELECT * FROM main.date LIMIT 1');
    expect(() => sql('from date\ntake 1')).toThrow();
  });
});
