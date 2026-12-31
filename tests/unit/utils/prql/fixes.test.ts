import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import {
  describeCompilerError,
  editDistance,
  explainCompilerError,
  explainDatabaseError,
  findPrqlWarnings,
  findSimilar,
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
    ['from a\nfilter b is null', 'is null', 'from a\nfilter b == null'],
    ['from a\nfilter b is not null', 'is not null', 'from a\nfilter b != null'],
    ['from a\nwhere b > 1', 'where', 'from a\nfilter b > 1'],
    ['from a\nlimit 5', 'limit', 'from a\ntake 5'],
    ['from a\norder by b', 'order', 'from a\nsort b'],
    ['from a\nfliter b > 1', 'fliter', 'from a\nfilter b > 1'],
    ['from a\nselect b, c', ',', 'from a\nselect {b, c}'],
    ['from a\nsort b desc', 'desc', 'from a\nsort {-b}'],
    ['from a\nsort {b desc, c}', 'desc', 'from a\nsort {-b, c}'],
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
    expect(repaired).toBe('from a\nselect !{b, c}\nsort d\ntake 5');
    expect(sql(repaired)).toContain('EXCLUDE (b, c)');
  });

  it('is silent if the columns are known in between', () => {
    expect(findPrqlWarnings('from a\nselect !{b}\nselect {c, d}\nselect !{c}')).toEqual([]);
    expect(findPrqlWarnings('from a\nselect !{b, c}')).toEqual([]);
  });
});
