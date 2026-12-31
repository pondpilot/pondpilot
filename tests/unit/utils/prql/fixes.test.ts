import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import {
  describeCompilerError,
  editDistance,
  explainCompilerError,
  explainDatabaseError,
  findPrqlWarnings,
  findSimilar,
  getExcludedColumns,
  PrqlFix,
} from '@utils/prql/fixes';
import { parsePrqlPipelines } from '@utils/prql/pipeline';

import { bindings } from './bindings';

const apply = (source: string, fix: PrqlFix) =>
  [...fix.edits]
    .sort((left, right) => right.start - left.start)
    .reduce(
      (text, { start, end, text: part }) => text.slice(0, start) + part + text.slice(end),
      source,
    );

const explain = (source: string) => {
  const result = compilePrqlSource(bindings, source);
  if (result.ok) throw new Error('Expected an error');
  const problem = explainCompilerError(source, result.errors[0]);
  return { ...problem, text: problem.span && source.slice(problem.span.start, problem.span.end) };
};

describe('PRQL corrections', () => {
  // Every correction has to compile with the real compiler.
  it.each([
    ['from a\nfilter b = 1', '=', 'from a\nfilter b == 1'],
    ['from a\nfilter b == 1 and c == "x and y"', 'and', 'from a\nfilter b == 1 && c == "x and y"'],
    ['from a\nfilter b = 1 or c <> 2', '=', 'from a\nfilter b == 1 || c != 2'],
    ['from a\nfilter señor = 1', '=', 'from a\nfilter señor == 1'],
    ['from a\nfilter b is null', 'is null', 'from a\nfilter b == null'],
    ['from a\nfilter b is not null', 'is not null', 'from a\nfilter b != null'],
    ['from a\nwhere b > 1', 'where', 'from a\nfilter b > 1'],
    ['from a\nwhere b = "x" and c = 2', 'where', 'from a\nfilter b == "x" && c == 2'],
    ['from a\norder by b desc, c', 'order', 'from a\nsort {-b, c}'],
    ['from a\nlimit 5', 'limit', 'from a\ntake 5'],
    ['from a\norder by b', 'order', 'from a\nsort b'],
    ['from a\nfliter b > 1', 'fliter', 'from a\nfilter b > 1'],
    ['from a\nselect b, c', ',', 'from a\nselect {b, c}'],
    ['from a\nsort b desc', 'desc', 'from a\nsort {-b}'],
    ['from a\nsort {b desc, c}', 'desc', 'from a\nsort {-b, c}'],
    ['from a\nsort `my col` desc', 'desc', 'from a\nsort {-`my col`}'],
    ['from a\nsort {`a, desc` asc, b desc}', 'asc', 'from a\nsort {`a, desc`, -b}'],
    ['from a\nselect `x, y`, c', ',', 'from a\nselect {`x, y`, c}'],
    ['from a\nfilter b = r"C:\\" and c == "or"', '=', 'from a\nfilter b == r"C:\\" && c == "or"'],
    ['from a\njoin b on id', 'on id', 'from a\njoin b (==id)'],
    ['from a\njoin b (id)', 'id', 'from a\njoin b (==id)'],
    ['select b\nfrom a\ntake 5', 'select', 'from a\nselect b\ntake 5'],
    ['from a\nfilter count > 1', 'count', 'from a\nfilter this.count > 1'],
    ['from a\nselect {b, timestamp}', 'timestamp', 'from a\nselect {b, this.timestamp}'],
    ['from a\nderive x = (time | as int)', 'time', 'from a\nderive x = (this.time | as int)'],
    [
      'from a\nselect {total, region}\nsort totl',
      'totl',
      'from a\nselect {total, region}\nsort total',
    ],
  ])('corrects %j', (source, text, corrected) => {
    const problem = explain(source);
    expect(problem.text).toBe(text);
    expect(apply(source, problem.fixes[0])).toBe(corrected);
    expect(compilePrqlSource(bindings, corrected).ok).toBe(true);
  });

  it('offers every table for an ambiguous column', () => {
    const source = 'from o=orders\njoin c=customers (==id)\nfilter amount > 1';
    const problem = explain(source);
    expect(problem.text).toBe('amount');
    const corrected = problem.fixes.map((fix) => apply(source, fix).split('\n')[2]);
    expect(corrected.sort()).toEqual(['filter c.amount > 1', 'filter o.amount > 1']);
  });

  it('offers only the tables that have the column', () => {
    const source = 'from o=orders\njoin c=customers (==id)\nfilter name == "Ann"';
    const result = compilePrqlSource(bindings, source);
    if (result.ok) throw new Error('Expected an error');
    const has = (known: string[]) =>
      explainCompilerError(source, result.errors[0], (table) => known.includes(table));
    expect(has(['c']).message).toBe('After a join, a column needs its table: c.name.');
    expect(has(['c']).fixes.map((fix) => apply(source, fix).split('\n')[2])).toEqual([
      'filter c.name == "Ann"',
    ]);
    // Nobody has it, so the lookup does not help.
    expect(has([]).fixes).toHaveLength(2);
  });

  it('only offers tables, and no other advice of the compiler', () => {
    const { fixes } = explain('from o=orders\njoin c=customers (==id)\nselect amount');
    expect(fixes.map(({ title }) => title).sort()).toEqual([
      'Replace with c.amount',
      'Replace with o.amount',
    ]);
  });

  it('never deletes a comment', () => {
    const { message, fixes } = explain('from a\nsort { # newest first\n  b desc\n}');
    expect(message).toContain('minus');
    expect(fixes).toEqual([]);
  });

  it('lists the columns if none is similar', () => {
    const { message, fixes } = explain('from a\nselect {total, `net amount`}\nsort zzz');
    expect(message).toBe('There is no column "zzz" at this step. It has "total", "net amount".');
    expect(fixes).toEqual([]);
  });

  it('describes an error with its line', () => {
    const source = 'from a\nselect {b}\nfilter c > 1';
    const result = compilePrqlSource(bindings, source);
    expect(!result.ok && describeCompilerError(source, result.errors[0])).toBe(
      'Line 3: There is no column "c" at this step. It has "b".',
    );
  });

  it('keeps other messages as they are', () => {
    expect(explain('from a\nderive x = )').message).toContain(')');
  });

  it('finds similar names', () => {
    expect(editDistance('fliter', 'filter')).toBe(1);
    expect(findSimilar('amout', ['region', 'amount'])).toBe('amount');
    expect(findSimilar('x', ['amount'])).toBeNull();
  });
});

describe('errors of DuckDB in PRQL', () => {
  const explainAt = (source: string, index: number, error: string) => {
    const problem = explainDatabaseError(source, parsePrqlPipelines(source)[0].steps[index], error);
    return { ...problem, text: source.slice(problem.span!.start, problem.span!.end) };
  };

  // Messages as DuckDB 1.5.2 writes them.
  it('points at a wrong column and corrects it', () => {
    const source = 'from orders\nfilter region == "amout" && amout > 1';
    const problem = explainAt(
      source,
      1,
      'Binder Error: Referenced column "amout" not found in FROM clause!\nCandidate bindings: "amount", "customer_id"\n\nLINE 1: SELECT * FROM orders WHERE amout > 1',
    );
    expect(problem.text).toBe('amout');
    expect(problem.message).toBe('There is no column "amout" at this step. Did you mean "amount"?');
    expect(apply(source, problem.fixes[0])).toBe(
      'from orders\nfilter region == "amout" && amount > 1',
    );
  });

  it('quotes a corrected name if it needs that', () => {
    const source = 'from orders\nsort `net amout`';
    const problem = explainAt(
      source,
      1,
      'Binder Error: Table "o" does not have a column named "net amout"\n\nCandidate bindings: : "net amount"',
    );
    expect(apply(source, problem.fixes[0])).toBe('from orders\nsort `net amount`');
  });

  it('knows columns that are called like a function', () => {
    const fix = (source: string) => {
      const error =
        'Binder Error: Referenced column "cont" not found in FROM clause!\nCandidate bindings: "count"';
      const corrected = apply(source, explainAt(source, 1, error).fixes[0]);
      expect(compilePrqlSource(bindings, corrected).ok).toBe(true);
      return corrected.split('\n')[1];
    };
    expect(fix('from t\nfilter cont == 1')).toBe('filter this.count == 1');
    expect(fix('from t\nfilter t.cont == 1')).toBe('filter t.count == 1');
  });

  it('leaves the new name of a column alone', () => {
    const source = 'from orders\nselect {amout = amout}';
    const error =
      'Binder Error: Referenced column "amout" not found in FROM clause!\nCandidate bindings: "amount"';
    const problem = explainAt(source, 1, error);
    expect(apply(source, problem.fixes[0])).toBe('from orders\nselect {amout = amount}');
  });

  it('points at a wrong table and corrects it', () => {
    const source = 'from ordes\ntake 5';
    const problem = explainAt(
      source,
      0,
      'Catalog Error: Table with name ordes does not exist!\nDid you mean "orders"?\n\nLINE 1: SELECT',
    );
    expect(problem.text).toBe('ordes');
    expect(apply(source, problem.fixes[0])).toBe('from orders\ntake 5');
  });

  it.each([
    [
      "Binder Error: No function matches the given name and argument types '+(DECIMAL(2,1), VARCHAR)'. You might need to add explicit type casts.\n\tCandidate functions:\n\t+(TINYINT) -> TINYINT",
      '+ does not work with DECIMAL(2,1) and VARCHAR.',
    ],
    [
      'Binder Error: Cannot compare values of type VARCHAR and type INTEGER_LITERAL - an explicit cast is required\n\nLINE 1: SELECT',
      'Cannot compare VARCHAR with INTEGER.',
    ],
    [
      "Conversion Error: Could not convert string 'x' to INT32 when casting from source column region\n\nLINE 1: SELECT",
      "Could not convert string 'x' to INT32 when casting from source column region",
    ],
  ])('shortens %j', (error, message) => {
    const problem = explainAt('from orders\nderive x = amount + region', 1, error);
    expect(problem.message).toContain(message);
    expect(problem.message).not.toMatch(/LINE 1|LITERAL|TINYINT/);
    expect(problem.text).toBe('derive x = amount + region');
  });
});

describe('PRQL warnings', () => {
  const sql = (source: string) => {
    const result = compilePrqlSource(bindings, source);
    if (!result.ok) throw new Error(result.errors[0].message);
    return result.output.replace(/\s+/g, ' ').trim();
  };

  it('finds an exclusion that the compiler forgets, and repairs the result', () => {
    const source = 'from a\nselect !{b}\nsort d\nselect !{c}\ntake 5';
    // If this fails, the compiler is fixed and the warning can go.
    expect(sql(source)).toContain('EXCLUDE (c)');

    const [warning, ...others] = findPrqlWarnings(source);
    expect(others).toEqual([]);
    const repaired = apply(source, warning.fixes[0]);
    expect(repaired).toBe('from a\nsort d\nselect !{b, c}\ntake 5');
    expect(sql(repaired)).toContain('EXCLUDE (b, c)');
  });

  it.each([
    [String.raw`"it''s"`, `'it''''s'`],
    [String.raw`"a\\'b"`, String.raw`'a\''b'`],
    [String.raw`"x\\'{y} \"z\"''"`, String.raw`'x\''{y} "z"'''''`],
    [String.raw`'\'\''`, `''''''`],
    [`"""two ''\nlines"""`, `'two ''''\nlines'`],
  ])('keeps both quotes of %s', (text, literal) => {
    const source = `from a\nfilter b == ${text}`;
    const output = (query: string) => {
      const result = compilePrqlSource(bindings, query);
      if (!result.ok) throw new Error(result.errors[0].message);
      return result.output;
    };
    // If this fails, the compiler is fixed and the warning can go.
    expect(output(source)).not.toContain(literal);
    const [warning, ...others] = findPrqlWarnings(source);
    expect(others).toEqual([]);
    expect(output(apply(source, warning.fixes[0]))).toContain(`b = ${literal}`);
  });

  it('warns about steps that do something else than they say', () => {
    const [equal] = findPrqlWarnings('from a\nfilter b = null');
    // If this fails, the compiler is fixed and the warning can go.
    expect(sql('from a\nfilter b = null')).toMatch(/WHERE NULL$/);
    expect(apply('from a\nfilter b = null', equal.fixes[0])).toBe('from a\nfilter b == null');

    const source = 'from a\ngroup c (aggregate {n = count `net b`})';
    expect(sql(source)).toContain('COUNT(*)');
    const [count, ...others] = findPrqlWarnings(source);
    expect(others).toEqual([]);
    expect(count.message).toContain('also those where `net b` is empty');
    expect(sql(apply(source, count.fixes[0]))).toContain('COUNT(*)');
    expect(sql(apply(source, count.fixes[1]))).toContain('count("net b")');

    const sum = 'from a\naggregate {n = sum(b) + 1}';
    expect(sql(sum)).toContain('SUM(b + 1)');
    expect(sql(apply(sum, findPrqlWarnings(sum)[0].fixes[0]))).toMatch(/SUM\(b\), 0\) \+ 1/);

    for (const step of [
      'aggregate {n = count this}',
      'filter (count this) > 1',
      'filter b == null',
    ])
      expect(findPrqlWarnings(`from a\n${step}`)).toEqual([]);
    expect(findPrqlWarnings('from a\naggregate {n = count_distinct b, count = sum b}')).toEqual([]);
  });

  it('has nothing to say about other quotes', () => {
    for (const text of [`"it's"`, `'say "hi"'`, String.raw`"a\\b"`, `s"'it''s'"`, `r"C:\\"`]) {
      expect(findPrqlWarnings(`from a\nfilter b == ${text} # it''s`)).toEqual([]);
    }
  });

  const count = (source: string) => findPrqlWarnings(source).length;

  it('is silent if the columns are known', () => {
    for (const known of [
      'select {b, c, d}',
      'aggregate {b = min x, c = max x, d = count this}',
      'group d (aggregate {b = min x, c = max x})',
    ]) {
      const source = `from a\n${known}\nselect !{b}\nselect !{c}`;
      expect(count(source)).toBe(0);
      expect(sql(source)).not.toContain('EXCLUDE');
    }
    // A group without a new set of columns does not help.
    expect(count('from a\ngroup b (take 1)\nselect !{b}\nselect !{c}')).toBe(1);
  });

  it('is silent if the column was defined again', () => {
    expect(count('from a\nselect !{b}\nderive {b = d}\nselect !{c}')).toBe(0);
  });

  it('keeps a comment', () => {
    const [{ fixes }] = findPrqlWarnings('from a\nselect !{b} # secret\nselect !{c}');
    expect(fixes.map((fix) => apply('from a\nselect !{b} # secret\nselect !{c}', fix))).toEqual([
      'from a # secret\nselect !{b, c}',
    ]);
    const [{ fixes: none }] = findPrqlWarnings('from a\nselect !{\n  b # secret\n}\nselect !{c}');
    expect(none).toEqual([]);
  });

  it('reads names with commas', () => {
    expect(getExcludedColumns('select !{`a, b`, o.c}')).toEqual(['`a, b`', 'o.c']);
    expect(getExcludedColumns('select {`a, b`}')).toBeNull();
  });

  it('is silent if the columns are known in between', () => {
    expect(findPrqlWarnings('from a\nselect !{b}\nselect {c, d}\nselect !{c}')).toEqual([]);
    expect(findPrqlWarnings('from a\nselect !{b, c}')).toEqual([]);
  });
});
