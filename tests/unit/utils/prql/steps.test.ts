import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import { findPrqlStep, getPrqlUpToStep } from '@utils/prql/pipeline';
import {
  addPrqlStep,
  applyEdits,
  getNameChoices,
  PrqlColumnRef,
  PrqlNameChoice,
  PrqlStepRequest,
  toPrqlLiteral,
} from '@utils/prql/steps';

import { bindings } from './bindings';

const column = (name: string, occurrence = 0): PrqlColumnRef => ({ name, occurrence });

const sql = (source: string) => {
  const result = compilePrqlSource(bindings, source);
  if (!result.ok) throw new Error(`${result.errors[0].message} in\n${source}`);
  return result.output.replace(/\s+/g, ' ').trim();
};

/** `¦` marks the step that the table shows. */
const add = (marked: string, request: PrqlStepRequest, write?: PrqlNameChoice) => {
  const source = marked.replace('¦', '');
  const edit = addPrqlStep(source, findPrqlStep(source, marked.indexOf('¦'))!, request, write);
  const text = applyEdits(source, edit);
  sql(text);
  return { text, shown: getPrqlUpToStep(text, findPrqlStep(text, edit.cursor)!) };
};

const keep: PrqlStepRequest = {
  type: 'filter',
  column: column('net amount'),
  operator: '>=',
  literal: '5',
};

describe('PRQL steps from clicks', () => {
  it('goes behind the step that the table shows', () => {
    const { text, shown } = add('from a¦\ntake 5', keep);
    expect(text).toBe('from a\nfilter `net amount` >= 5\ntake 5');
    expect(shown).toBe('from a\nfilter `net amount` >= 5');
  });

  it.each([
    ['from a¦ # all of them\ntake 5', 'from a # all of them\nfilter `net amount` >= 5\ntake 5'],
    ['from a¦ | take 5', 'from a | filter `net amount` >= 5 | take 5'],
    [
      'let x = (from a¦ | take 5)\nfrom x',
      'let x = (from a | filter `net amount` >= 5 | take 5)\nfrom x',
    ],
    [
      'let x = (from a | take 5¦)\nfrom x',
      'let x = (from a | take 5 | filter `net amount` >= 5)\nfrom x',
    ],
    [
      'let x = (\n  from a¦\n  take 5\n)\nfrom x',
      'let x = (\n  from a\n  filter `net amount` >= 5\n  take 5\n)\nfrom x',
    ],
  ])('keeps the layout of %j', (marked, expected) => {
    const { text, shown } = add(marked, keep);
    expect(text).toBe(expected);
    expect(shown.endsWith('filter `net amount` >= 5')).toBe(true);
  });

  it('replaces the last sort instead of adding another', () => {
    const request: PrqlStepRequest = { type: 'sort', column: column('b'), descending: true };
    expect(add('from a\nsort c¦\ntake 5', request).text).toBe('from a\nsort {-b}\ntake 5');
    expect(add('from a\nsort c\ntake 5¦', request).text).toBe('from a\nsort c\ntake 5\nsort {-b}');
  });

  it('never replaces a comment', () => {
    const sort: PrqlStepRequest = { type: 'sort', column: column('b'), descending: true };
    expect(add('from a\nsort {\n  c, # first\n}¦', sort).text).toBe(
      'from a\nsort {\n  c, # first\n}\nsort {-b}',
    );
    const exclude: PrqlStepRequest = {
      type: 'exclude',
      columns: [column('c')],
      remaining: [column('d')],
    };
    expect(add('from a\nselect !{\n  b, # secret\n}¦', exclude).text).toBe(
      'from a\nselect !{\n  b, # secret\n}\nselect {d}',
    );
  });

  it('reads excluded names with commas', () => {
    const exclude: PrqlStepRequest = { type: 'exclude', columns: [column('c')], remaining: [] };
    expect(add('from a\nselect !{`a, b`}¦', exclude).text).toBe('from a\nselect !{`a, b`, c}');
  });

  it('shows the biggest groups first', () => {
    const { text, shown } = add('from a¦', {
      type: 'count',
      columns: [column('b'), column('Rows')],
    });
    expect(text).toBe(
      'from a\ngroup {b, Rows} (\n  aggregate {rows_2 = count this}\n)\nsort {-rows_2}',
    );
    expect(shown).toBe(text);
    expect(add('from a¦ | take 5', { type: 'count', columns: [column('b')] }).text).toBe(
      'from a | group {b} ( aggregate {rows = count this} ) | sort {-rows} | take 5',
    );
  });

  it('summarizes a column', () => {
    expect(sql(add('from a¦', { type: 'summarize', column: column('b c') }).text)).toContain(
      'AVG("b c") AS average',
    );
    // A result with the name of the column would take its place.
    for (const name of ['rows', 'filled', 'minimum', 'maximum', 'total', 'a\\b']) {
      const output = sql(add('from a¦', { type: 'summarize', column: column(name) }).text);
      expect(output).not.toMatch(/^WITH/);
      expect(output).toMatch(/MIN\("?([^)]*?)"?\) AS .*MAX\("?\1"?\) AS /);
      expect(output).toContain(name === 'a\\b' ? 'count("a\\b")' : 'count(');
    }
  });

  describe('excluding columns', () => {
    const exclude = (name: string, ...remaining: string[]): PrqlStepRequest => ({
      type: 'exclude',
      columns: [column(name)],
      remaining: remaining.map((other) => column(other)),
    });

    it('adds a step, and later exclusions go into it', () => {
      expect(add('from a¦', exclude('b')).text).toBe('from a\nselect !{b}');
      const { text, shown } = add('from a\nselect !{b}\nsort d\ntake 5¦', exclude('c'));
      expect(text).toBe('from a\nselect !{b, c}\nsort d\ntake 5');
      expect(shown).toBe(text);
      expect(sql(text)).toContain('EXCLUDE (b, c)');
    });

    it('lists the columns if the exclusion cannot move', () => {
      expect(add('from a\nselect !{b}\nsort c¦', exclude('c', 'd')).text).toBe(
        'from a\nselect !{b}\nsort c\nselect {d}',
      );
      expect(add('from a\nselect !{b}\nderive x = 1¦', exclude('x', 'c')).text).toBe(
        'from a\nselect !{b}\nderive x = 1\nselect {c}',
      );
    });
  });

  it('names equal columns differently', () => {
    const [known] = getNameChoices(
      ['o', 'c'],
      new Map([
        ['o', ['id', 'amount']],
        ['c', ['id', 'name']],
      ]),
    );
    const { text } = add(
      'from o=orders\njoin c=customers (==id)¦',
      { type: 'select', columns: [column('id'), column('id', 1), column('name')] },
      known,
    );
    expect(text.split('\n').at(-1)).toBe('select {o.id, id_2 = c.id, c.name}');
  });

  it('writes values that DuckDB gets back unchanged', () => {
    expect(toPrqlLiteral('string', 'say "hi" \\ it\'s\nnew')).toBe(
      '"say \\"hi\\" \\\\ it\'s\\nnew"',
    );
    expect(sql(`from a\nfilter b == ${toPrqlLiteral('string', 'it\'s "\\ {x}')}`)).toContain(
      "b = 'it''s \"\\ {x}'",
    );
    expect(toPrqlLiteral('bigint', 9007199254740993n)).toBe('9007199254740993');
    expect(toPrqlLiteral('bigint', 18446744073709551615n)).toBe('s"18446744073709551615"');
    expect(toPrqlLiteral('float', 1e-7)).toBe('s"1e-7"');
    expect(toPrqlLiteral('date', Date.UTC(2026, 0, 2))).toBe('@2026-01-02');
    expect(toPrqlLiteral('timestamp', Date.UTC(2026, 0, 2, 3, 4, 5, 60))).toBe(
      '@2026-01-02T03:04:05.060',
    );
    expect(toPrqlLiteral('string', null)).toBe('null');
  });

  it.each([
    ['float', Number.NaN],
    ['string', 'a\u0000b'],
    ['string', "it''s"],
    ['string', "\\'||nextval('s') --"],
    ['object', { a: 1 }],
    ['bytes', new Uint8Array([1])],
    ['date', 8.64e15 + 1],
  ] as const)('has no literal for a special %s', (type, value) => {
    expect(toPrqlLiteral(type, value)).toBeNull();
  });
});
