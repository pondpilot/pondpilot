import { describe, expect, it } from '@jest/globals';
import {
  compilePrqlSource,
  describePrqlError,
  formatPrqlSource,
  PRQL_COMPILE_OPTIONS,
  PrqlBindings,
  PrqlCrashError,
} from '@utils/prql/compiler';
import * as prqlc from 'prqlc';

// The real compiler, in its build for Node.
const bindings: PrqlBindings = {
  compile: (source) =>
    prqlc.compile(source, Object.assign(new prqlc.CompileOptions(), PRQL_COMPILE_OPTIONS)),
  parse: prqlc.prql_to_pl,
  print: prqlc.pl_to_prql,
};

const compile = (source: string) => compilePrqlSource(bindings, source);

const compiled = (source: string) => {
  const result = compile(source);
  if (!result.ok) throw new Error(result.errors[0].message);
  return result.output.replace(/\s+/g, ' ').trim();
};

const failure = (source: string) => {
  const result = compile(source);
  if (result.ok) throw new Error(`Expected an error, got ${result.output}`);
  const [error] = result.errors;
  return { ...error, text: error.span && source.slice(error.span.start, error.span.end) };
};

describe('PRQL compiler', () => {
  it('leaves every text alone, also behind a backslash', () => {
    const result = compile(
      String.raw`from files
filter folder == "C:\\" && (name == "a,b  c" || name == "x--y")`,
    );
    expect(result.ok && result.output).toContain(
      String.raw`folder = 'C:\' AND (name = 'a,b  c' OR name = 'x--y')`,
    );
  });

  it('compiles for DuckDB, whatever target the query asks for', () => {
    expect(compiled('from sales\nfilter amount > 100\ntake 10')).toBe(
      'SELECT * FROM sales WHERE amount > 100 LIMIT 10',
    );
    expect(compiled('prql target:sql.mssql\nfrom sales\ntake 10')).toContain('LIMIT 10');
  });

  it('keeps special characters in names', () => {
    expect(compiled('from `Müller Straße.csv`\nfilter `größe` > 1 && b == "😀"')).toBe(
      'SELECT * FROM "Müller Straße.csv" WHERE "größe" > 1 AND b = \'😀\'',
    );
  });

  it.each([
    ['from a\nselect {b}\nfilter c > 1', 'c'],
    ['# é 😀 é\nfrom a\nselect {b}\nfilter c > 1\n', 'c'],
    ['from a\r\nselect {b}\r\nfilter c > 1', 'c'],
    ['from a\nselect {ü}\nfilter ö > 1\n', 'ö'],
    ['from `é`\nfilter x >\ntake 1\n', 'take'],
  ])('points at the wrong part of %j', (source, text) => {
    expect(failure(source).text).toBe(text);
  });

  it('points at the end of an unfinished query, not at all of it', () => {
    expect(failure('from sales\nfilter amount > 1\nsort {-tot\n').text).toBe('{-tot');
    expect(failure('from é\nderive {b = 1').text).toBe('1');
  });

  it('shows the original names in messages and hints', () => {
    const error = failure('from größen\nselect {`é`, ü}\nfilter ö > 1');
    expect(error.message).toContain('ö');
    expect(error.hints.join()).toContain('ü');
    expect(error.message + error.hints.join()).not.toMatch(/Z\d/);
  });

  // Without the check of a masked copy, both of these crash prqlc 0.13.14.
  it.each(['from é\nderive {b = 1', 'from é\nfilter ü >\n'])(
    'reports a problem at the end of %j',
    (source) => {
      expect(failure(source).message).not.toBe('');
      expect(compiled('from a')).toBe('SELECT * FROM a');
    },
  );

  it('explains errors that point into the standard library', () => {
    const error = failure('from sales\ntake 5\nderive x = foo 1\nsort x');
    expect(error.text).toBe('derive x = foo 1');
    expect(error.message).not.toContain('github.com');
  });

  it('describes an error with its line and hints', () => {
    const source = 'from a\nselect {b}\nfilter c > 1';
    const result = compile(source);
    expect(!result.ok && describePrqlError(source, result.errors[0])).toBe(
      'Line 3: Unknown name `c`. Available columns: a.b.',
    );
  });

  it('tells a crash from a compiler message', () => {
    const broken = {
      ...bindings,
      compile: () => {
        throw new WebAssembly.RuntimeError('unreachable');
      },
    };
    expect(() => compilePrqlSource(broken, 'from a')).toThrow(PrqlCrashError);
  });

  it('formats a query', () => {
    expect(formatPrqlSource(bindings, 'from   s=sales\nfilter   s.amount>100')).toEqual({
      ok: true,
      output: 'from s = sales\nfilter s.amount > 100\n',
    });
  });
});
