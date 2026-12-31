import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import {
  findPrqlStep,
  getPrqlUpToStep,
  hasPrqlComments,
  parsePrqlPipelines,
} from '@utils/prql/pipeline';

import { bindings } from './bindings';

/** `¦` marks the cursor. */
const upTo = (marked: string) => {
  const offset = marked.indexOf('¦');
  const source = marked.replace('¦', '');
  const position = findPrqlStep(source, offset);
  return position && getPrqlUpToStep(source, position);
};

const steps = (source: string) =>
  parsePrqlPipelines(source).map(({ steps: list }) =>
    list.map(({ start, end }) => source.slice(start, end)),
  );

describe('PRQL pipelines', () => {
  it('splits steps at newlines and pipes, but not inside of brackets', () => {
    expect(
      steps('from a | take 5\ngroup {b, c} (\n  aggregate {n = count this}\n)\nsort n'),
    ).toEqual([['from a', 'take 5', 'group {b, c} (\n  aggregate {n = count this}\n)', 'sort n']]);
  });

  it('ignores separators in strings, names and comments', () => {
    expect(
      steps('from `a|b` # x | y (\nfilter c == "| # (" || d\nderive {e = s"""\n|"""}'),
    ).toEqual([['from `a|b`', 'filter c == "| # (" || d', 'derive {e = s"""\n|"""}']]);
  });

  it('knows where every kind of text ends', () => {
    const list = [
      'from a',
      'filter b == r"C:\\"',
      'filter b == "x | y\n# z"',
      'filter b == "a \\" | b"',
      'select {`c | d\ne`, f}',
      "filter b == '''it's | a'''",
      'filter b == ""',
      'take 5',
    ];
    expect(steps(list.join('\n'))).toEqual([list]);
    for (const step of list.slice(1)) {
      expect(compilePrqlSource(bindings, `from a\n${step}`).ok).toBe(true);
    }
  });

  it('goes on behind a text without an end', () => {
    expect(steps('from a\nfilter b == "x\ntake 5')[0]).toHaveLength(3);
    expect(steps("from a\nfilter b == 'it\ntake 5")[0]).toHaveLength(3);
  });

  it('joins lines with a backslash', () => {
    expect(steps('from a\nfilter b > 1\n\\ && c > 2\ntake 1')[0]).toHaveLength(3);
  });

  it('keeps declarations apart from the main pipeline', () => {
    expect(
      steps(
        'prql target:sql.duckdb\nlet f = x -> x + 1\nlet a = (from b | take 1)\n\nfrom a\ntake 2',
      ),
    ).toEqual([
      ['from b', 'take 1'],
      ['from a', 'take 2'],
    ]);
  });

  it.each([
    ['from a\nfil¦ter b > 1\ntake 5', 'from a\nfilter b > 1'],
    ['from a\nfilter b > 1¦\ntake 5', 'from a\nfilter b > 1'],
    ['from a\n\n¦\ntake 5', 'from a'],
    ['# note\n¦\nfrom a\ntake 5', '# note\n\nfrom a'],
    ['from a | ta¦ke 5 | sort b', 'from a | take 5'],
    ['from a\ngroup b (\n  take¦ 1\n)\nsort c', 'from a\ngroup b (\n  take 1\n)'],
    ['from a\ntake 1¦\ninto x\nfrom x', 'from a\ntake 1'],
  ])('cuts %j behind the step at the cursor', (marked, expected) => {
    expect(upTo(marked)).toBe(expected);
  });

  it('makes the pipeline of a let the main one and keeps all positions', () => {
    const marked = 'let a = (from x)\nlet b = (\n  from a\n  filter¦ c > 1\n  take 5\n)\nfrom b';
    const source = marked.replace('¦', '');
    const result = upTo(marked)!;
    expect(result).toBe('let a = (from x)\n         \n  from a\n  filter c > 1');
    expect(result.indexOf('filter')).toBe(source.indexOf('filter'));
  });

  it('works while a bracket is still open', () => {
    expect(upTo('from a\nderive {b = 1¦')).toBe('from a\nderive {b = 1');
    expect(upTo('let a = (\n  from x\n  take¦')).toBe('         \n  from x\n  take');
  });

  it('finds nothing without a pipeline', () => {
    expect(upTo('¦')).toBeNull();
    expect(upTo('let f = x -> x + 1¦')).toBeNull();
  });

  it('finds comments, but not in strings', () => {
    expect(hasPrqlComments('from a # note')).toBe(true);
    expect(hasPrqlComments('filter b == "#1"')).toBe(false);
  });
});
