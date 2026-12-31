import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';
import { compilePrqlSource } from '@utils/prql/compiler';
import {
  convertSqlTree,
  fillRawParts,
  getSqlComments,
  readSqlTree,
  SqlNode,
  UnsupportedSqlError,
  writeSqlTree,
} from '@utils/prql/from-sql';

import { bindings } from './bindings';

/**
 * Recorded with DuckDB 2.0.1: its tree of each query, the columns of the tables,
 * and the SQL it wrote for the raw parts. DuckDB also ran each query and its
 * PRQL version, and both gave the same rows.
 */
const recorded = JSON.parse(readFileSync(join(__dirname, 'from-sql.fixture.json'), 'utf8')) as {
  aggregates: string[];
  samples: {
    sql: string;
    isStrict: boolean;
    json: string;
    columns: Record<string, string[]>;
    parts: string[];
    prql: string;
  }[];
};

const { aggregates } = recorded;
const samples = recorded.samples.map((sample) => ({
  ...sample,
  /** A new one each time, as the conversion changes it. */
  get tree(): SqlNode {
    return readSqlTree(sample.json).statements[0].node;
  },
}));

const convert = (tree: SqlNode, columns: Record<string, string[]>, isStrict: boolean) =>
  convertSqlTree(tree, {
    aggregates: new Set(aggregates),
    columnsByTable: new Map(Object.entries(columns)),
    isStrict,
  });

const find = (part: string) => samples.find(({ sql }) => sql.includes(part))!;

describe('SQL to PRQL', () => {
  it.each(samples.map((sample) => [sample.sql, sample] as const))('converts %j', (_, sample) => {
    const conversion = convert(sample.tree, sample.columns, sample.isStrict);
    const prql = fillRawParts(conversion, sample.parts);
    expect(prql).toBe(sample.prql);
    expect(compilePrqlSource(bindings, prql).ok).toBe(true);
  });

  it('says when columns get a name', () => {
    const named = find('AS total FROM orders o LEFT JOIN');
    expect(convert(named.tree, named.columns, false).hasNewNames).toBe(false);
    const unnamed = find('sum(amount), count(*)');
    expect(convert(unnamed.tree, unnamed.columns, false).hasNewNames).toBe(true);
  });

  it('uses the sum of SQL if the difference matters', () => {
    const { tree, columns } = find('sum(v)');
    expect(convert(tree, columns, false).prql).toContain('sum v');
    expect(convert(tree, columns, true).prql).toContain('s"');
  });

  it('refuses what PRQL cannot say', () => {
    const { tree, columns } = samples[0];
    const sampled = { ...tree, sample: { sample_size: 1 } };
    expect(() => convert(sampled, columns, false)).toThrow(UnsupportedSqlError);
  });

  it('refuses a name with a backtick instead of reading another column', () => {
    const { tree, columns } = find('AS ');
    const text = JSON.stringify(tree).replace(/"alias":"[^"]+"/, '"alias":"a`b"');
    expect(text).toContain('a`b');
    expect(() => convert(JSON.parse(text), columns, false)).toThrow(/the name a`b/);
  });

  it('keeps comments, but no text that looks like one', () => {
    expect(
      getSqlComments('-- first\nSELECT \'-- no\', "/* no */" /* one\n * two */ FROM t --last'),
    ).toEqual(['# first', '# one', '# two', '# last']);
  });

  it('keeps long numbers in a tree', () => {
    const json = '{"a":12345678901234567890,"b":1000.0,"c":"1000.0","d":5}';
    expect(writeSqlTree(readSqlTree(json))).toBe(json);
  });
});
