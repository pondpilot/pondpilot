import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import { formatPrqlWithComments } from '@utils/prql/format';
import { findPrqlName, findPrqlOrigin } from '@utils/prql/origin';
import { findPrqlStep } from '@utils/prql/pipeline';
import { findPrqlCall, PRQL_REFERENCE } from '@utils/prql/reference';

import { bindings } from './bindings';

const sql = (source: string) => {
  const result = compilePrqlSource(bindings, source);
  if (!result.ok) throw new Error(result.errors[0].message);
  return result.output;
};

describe('PRQL reference', () => {
  it.each([...PRQL_REFERENCE.values()].map((entry) => [entry.name, entry] as const))(
    'has a working example for %s',
    (name, { example }) => {
      expect(example).toMatch(new RegExp(`\\b${name.replace('.', '\\.')}\\b`));
      expect(() =>
        sql(example.startsWith('from') ? example : `from orders\n${example}`),
      ).not.toThrow();
    },
  );

  it.each([
    ['derive {x = math.round ', 'math.round', 0],
    ['derive {x = math.round 2', 'math.round', 0],
    ['derive {x = math.round 2 ', 'math.round', 1],
    ['aggregate {a = sum b, c = text.replace "a b" ', 'text.replace', 1],
    ['filter (region | text.contains ', 'text.contains', 0],
  ])('knows the parameter at the end of %j', (text, name, parameter) => {
    const call = findPrqlCall(text)!;
    expect([call.entry.name, call.parameter]).toEqual([name, parameter]);
  });

  it.each(['derive {x = amount ', 'derive {x = math.round 2 amount ', 'filter '])(
    'has nothing to say at the end of %j',
    (text) => expect(findPrqlCall(text)).toBeNull(),
  );
});

describe('origin of a PRQL column', () => {
  const source = [
    'from orders',
    'derive {net = amount * 0.8, note = "a = b, c"}',
    'derive net = net - (discount ?? 0)',
    'group {region} (',
    '  aggregate {total = sum net, `row count` = count this}',
    ')',
    'filter total > 5',
  ].join('\n');

  const originOf = (name: string, inStep: string) => {
    const position = findPrqlStep(source, source.indexOf(inStep))!;
    return findPrqlOrigin(source, position.pipeline, position.index, name).map(
      ({ name: found, expression, line }) => `${line}: ${found} = ${expression}`,
    );
  };

  it('follows the definitions to the table', () => {
    expect(originOf('total', 'filter')).toEqual([
      '5: total = sum net',
      '3: net = net - (discount ?? 0)',
      '2: net = amount * 0.8',
    ]);
    expect(originOf('note', 'filter')).toEqual(['2: note = "a = b, c"']);
    expect(originOf('row count', 'filter')).toEqual(['5: row count = count this']);
    expect(originOf('region', 'filter')).toEqual([]);
  });

  it('finds the name at a position', () => {
    const text = 'filter o.`net x` > 1 # amount\nderive x = "amount"';
    const at = (part: string, extra = 0) => findPrqlName(text, text.indexOf(part) + extra);
    expect(at('net x')).toMatchObject({ text: 'o.net x', name: 'net x' });
    expect(at('filter')?.name).toBe('filter');
    expect(at('amount')).toBeNull();
    expect(at('"amount"', 3)).toBeNull();
    expect(at(' > ', 1)).toBeNull();
  });
});

describe('PRQL formatter', () => {
  const format = (source: string) => {
    const result = formatPrqlWithComments(bindings, source);
    if (!result.ok) throw new Error(result.errors[0].message);
    // Formatting must never change what a query does.
    expect(sql(result.output)).toBe(sql(source));
    return result.output;
  };

  it('keeps comments where they are', () => {
    expect(
      format(
        '# Top  \n\n\n# Second\nfrom   orders   # all of them\n  # big ones\nfilter amount>100 | take    5\n\n\nsort amount#last\n# end',
      ),
    ).toBe(
      '# Top\n\n# Second\nfrom orders # all of them\n# big ones\nfilter amount > 100\ntake 5\n\nsort amount #last\n# end\n',
    );
  });

  it('leaves a step alone that has a comment inside', () => {
    const step = 'derive {\n  a   = 1, # one\n  b = 2,\n}';
    expect(format(`from   x\n${step}\ntake   5`)).toBe(`from x\n${step}\ntake 5\n`);
  });

  it('keeps numbers as they are written', () => {
    expect(format('from   x\nfilter a>1e10\nderive b=1.0*c\ntake   5')).toBe(
      'from x\nfilter a>1e10\nderive b=1.0*c\ntake 5\n',
    );
    expect(format('from x\nfilter a>1.5 && b == "1.0"')).toBe(
      'from x\nfilter a > 1.5 && b == "1.0"\n',
    );
  });

  it('is stable', () => {
    const once = format('# a\nlet x=(from a|take 5) # b\n\nfrom x # c\nfilter b=="# no comment"');
    expect(format(once)).toBe(once);
    expect(once).toContain('let x = (from a | take 5) # b\n\nfrom x # c');
  });
});
