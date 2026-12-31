import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import { getPrqlCompletionContext } from '@utils/prql/completion';
import { formatPrqlWithComments } from '@utils/prql/format';
import {
  findPrqlQuery,
  findPrqlStep,
  getPrqlDefinitions,
  getPrqlQueries,
  getPrqlSelection,
  getPrqlUpToStep,
} from '@utils/prql/pipeline';
import { addPrqlStep, applyEdits } from '@utils/prql/steps';

import { bindings } from './bindings';

const compile = (text: string) => {
  const result = compilePrqlSource(bindings, text);
  return result.ok ? result.output.trim() : result.errors[0].message;
};
const compileAll = (source: string) => getPrqlQueries(source).map(({ text }) => compile(text));

/** `«»` mark the selection, `¦` the cursor. */
const select = (marked: string) => {
  const source = marked.replace(/[«»¦]/g, '');
  const start = marked.search(/[«¦]/);
  const end = marked.includes('»') ? marked.indexOf('»') - 1 : start;
  return { source, selection: getPrqlSelection(source, start, end)! };
};
const run = (marked: string) => compileAll(select(marked).selection.text);

const A = 'SELECT * FROM a';
const B = 'SELECT * FROM b';

describe('several PRQL queries in a script', () => {
  it.each([
    ['from a\ntake 1\n\nfrom b\ntake 2', [`${A} LIMIT 1`, `${B} LIMIT 2`]],
    ['from a\nfrom b', [A, B]],
    ['from a | take 1; from b | take 2;', [`${A} LIMIT 1`, `${B} LIMIT 2`]],
    ['from a;\n\n# second\nfrom b # ; from c\n;', [A, B]],
    ['from a\n\nlet x = (from c)\n\nfrom b', [A, B]],
    ['let x = (from a);\nfrom x\n\nfrom b', [`WITH x AS (${A}) SELECT * FROM x`, B]],
    ['let x = (from a)\nx\n\nfrom b', [`WITH x AS (${A}) SELECT * FROM x`, B]],
    ['from a\ninto x\n\nfrom x\n\nfrom b', [`WITH x AS (${A}) SELECT * FROM x`, B]],
    ['from a | into x\nfrom x', [`WITH x AS (${A}) SELECT * FROM x`]],
    [
      'let n = 5; let m = 6; from a; from b\nderive {c = n + m}',
      [A, 'SELECT *, 5 + 6 AS c FROM b'],
    ],
    ['from a\r\ntake 1;\r\nfrom b', [`${A} LIMIT 1`, B]],
  ])('compiles each query of %j', (source, expected) => {
    expect(compileAll(source)).toEqual(expected);
  });

  it('uses a definition in every query below it', () => {
    const queries = compileAll('let x = (from a)\n\nfrom x\ntake 1\n\nfrom x\ntake 2');
    expect(queries).toHaveLength(2);
    for (const sql of queries) expect(sql).toContain(`WITH x AS (${A})`);
  });

  it.each([
    'from a\ntake 1',
    'prql target:sql.duckdb\nlet x = (from a)\nfrom x # end\n',
    'from a\nderive b = "x; from y"\n',
    'let f = x -> x + 1',
    'filter b > 1\nfrom a',
    'select {b}\nfrom a\ntake 5',
    'from a\nappend b\njoin c (==d)',
    'from a\n\n\nlet broken = (',
    '',
  ])('does not touch %j, which is one query', (source) => {
    const queries = getPrqlQueries(source);
    expect(queries.map(({ text }) => text)).toEqual([source]);
  });

  it('lets a query define a name again', () => {
    const both = 'let x = (from a)\nfrom x\n\nlet x = (from b)\nfrom x';
    expect(compileAll(both)).toEqual([
      `WITH x AS (${A}) SELECT * FROM x`,
      `WITH x AS (${B}) SELECT * FROM x`,
    ]);
    // Not finished: there is no query yet that uses the second one.
    expect(compileAll('let x = (from a)\nfrom x\n\nlet x = (from b)')).toEqual([
      `WITH x AS (${A}) SELECT * FROM x`,
    ]);
    // `y` still needs the first one, so nobody can tell what is meant.
    const used = 'let x = (from a)\nlet y = (from x)\nfrom y\n\nlet x = (from b)\nfrom y';
    expect(compileAll(used)[1]).toMatch(/duplicate/);
    expect(compileAll('let x = (from a)\nlet x = (from b)\nfrom x')[0]).toMatch(/duplicate/);
  });

  it('takes pasted queries with a header each', () => {
    const query = 'prql target:sql.duckdb\nlet x = (from a)\nfrom x\n\n';
    const [first, second] = compileAll(query + query);
    expect(first).toBe(`WITH x AS (${A}) SELECT * FROM x`);
    expect(second).toBe(first);
  });

  it('keeps every position, also behind other letters', () => {
    const source = 'from a\nfilter b == "ä🦆"\n\nfrom c\nfilter d ==';
    const [, second] = getPrqlQueries(source);
    expect(second.text).toHaveLength(source.length);
    const result = compilePrqlSource(bindings, second.text);
    expect(!result.ok && source.slice(result.errors[0].span!.start)).toMatch(/^(?:==|filter|$)/);
    expect(second.text.indexOf('filter d')).toBe(source.indexOf('filter d'));
  });

  it('keeps an open bracket out of the queries below', () => {
    expect(compileAll('from a\nfilter (b > 1\n\n# next\nfrom b')[1]).toBe(B);
    expect(compileAll('from a\ngroup {c} (\n  aggregate {\n\nfrom b\ntake 1;\n\nfrom c')).toEqual([
      expect.any(String),
      `${B} LIMIT 1`,
      'SELECT * FROM c',
    ]);
  });

  it('knows which query the cursor is in', () => {
    const source = 'from a\ntake 1\n\nlet x = (from c)\n\nfrom x\n';
    const queries = getPrqlQueries(source);
    const at = (text: string) => findPrqlQuery(source, queries, source.indexOf(text));
    expect([at('from a'), at('take 1'), at('from c'), at('from x')]).toEqual([0, 0, 1, 1]);
  });

  it('cuts a query behind a step without the ones above it', () => {
    const source = 'let x = (from a)\nfrom x\n\nfrom b\ntake 5\nsort c';
    const step = findPrqlStep(source, source.indexOf('take'))!;
    expect(compile(getPrqlUpToStep(source, step))).toBe(`${B} LIMIT 5`);
  });
});

describe('running a part of a PRQL script', () => {
  it.each([
    ['from a\ntake 1\n\n«from b\ntake 2»', [`${B} LIMIT 2`]],
    ['«from a\ntake 1»\n\nfrom b\ntake 2', [`${A} LIMIT 1`]],
    // A step needs the ones before it.
    ['from a\n«take 1»\nsort c\n\nfrom b', [`${A} LIMIT 1`]],
    ['from a\ntake 1\n\nfrom b\nta¦ke 2\nsort c', [`${B} LIMIT 2`]],
    ['from a\n\n«from b\n\nfrom c\ntake 1»\nsort d', [B, 'SELECT * FROM c LIMIT 1']],
    ['«from a;\nfrom b;»\nfrom c', [A, B]],
    ['let x = (from a)\n\nfrom b\n\n«from x»', [`WITH x AS (${A}) SELECT * FROM x`]],
    ['«let x = (from a)\n\nfrom x»\ntake 1', [`WITH x AS (${A}) SELECT * FROM x`]],
    ['let x = (\n  «from a\n  take 1»\n  sort b\n)\nfrom x', [`${A} LIMIT 1`]],
  ])('runs %j', (marked, expected) => {
    expect(run(marked)).toEqual(expected);
  });

  it('knows the last step that it runs', () => {
    const { source, selection } = select('«from a\n\nfrom b\ntake 2»\nsort c');
    expect(source.slice(0, selection.last.end)).toMatch(/take 2$/);
  });

  it('has nothing to run without a query', () => {
    expect(getPrqlSelection('# nothing', 0, 9)).toBeNull();
  });
});

describe('editing one of several PRQL queries', () => {
  it.each([
    ['from a;\n\nfrom b', 'from a\ntake 1;\n\nfrom b'],
    ['from a ; from b', 'from a\ntake 1 ; from b'],
    ['from a # note\n\nfrom b', 'from a # note\ntake 1\n\nfrom b'],
  ])('adds a step to the first query of %j', (source, expected) => {
    const request = {
      type: 'sort',
      column: { name: 'c', occurrence: 0 },
      descending: false,
    } as const;
    const edit = addPrqlStep(source, findPrqlStep(source, 0)!, request);
    expect(applyEdits(source, edit)).toBe(expected.replace('take 1', 'sort {c}'));
    const text = applyEdits(source, edit);
    const step = findPrqlStep(text, edit.cursor)!;
    expect(compile(getPrqlUpToStep(text, step))).toBe(`${A} ORDER BY c`);
  });

  it('formats every query and keeps what separates them', () => {
    const source =
      'let x=(from a);from   x # one\nfilter   b>1;\n\n\n# two\nfrom   c\ntake   5\n\nfrom d;';
    const result = formatPrqlWithComments(bindings, source);
    const output = result.ok ? result.output : '';
    expect(output).toBe(
      'let x = from a;\nfrom x # one\nfilter b > 1;\n\n# two\nfrom c\ntake 5\n\nfrom d;\n',
    );
    expect(compileAll(output)).toEqual(compileAll(source));
    expect(formatPrqlWithComments(bindings, 'from a\n\nfrom b\nfilter (c').ok).toBe(false);
  });

  it('only offers what is defined above the cursor', () => {
    const source = 'let x = (from a)\n\nfrom x\n\nlet y = (from b)\n\nfrom y';
    const at = (text: string) => source.indexOf(text) + text.length;
    expect(getPrqlCompletionContext(source, at('\n\nfrom x')).variables).toEqual(['x']);
    expect(getPrqlCompletionContext(source, source.length).variables).toEqual(['x', 'y']);
    expect(getPrqlDefinitions(source, at('\n\nfrom x'))).toBe('let x = (from a)\n\n');
    expect(compile(`${getPrqlDefinitions(source, source.length)}from y`)).toBe(
      `WITH y AS (${B}) SELECT * FROM y`,
    );
  });
});
