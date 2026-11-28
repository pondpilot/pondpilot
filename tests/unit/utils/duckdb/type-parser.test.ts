import { describe, expect, it } from '@jest/globals';
import { parseDuckDBType } from '@utils/duckdb/type-parser';

const scalar = (name: string) => ({ kind: 'scalar', name });

describe('parseDuckDBType', () => {
  it('parses scalar types, keeping parameters and multi-word names as written', () => {
    expect(parseDuckDBType('BLOB')).toEqual(scalar('BLOB'));
    expect(parseDuckDBType('  integer ')).toEqual(scalar('integer'));
    expect(parseDuckDBType('DECIMAL(18,2)')).toEqual(scalar('DECIMAL(18,2)'));
    expect(parseDuckDBType('TIMESTAMP WITH TIME ZONE')).toEqual(scalar('TIMESTAMP WITH TIME ZONE'));
    expect(parseDuckDBType("ENUM('a', 'b(', 'it''s [x]')")).toEqual(
      scalar("ENUM('a', 'b(', 'it''s [x]')"),
    );
  });

  it('parses list and fixed-size array suffixes, innermost first', () => {
    expect(parseDuckDBType('BLOB[]')).toEqual({ kind: 'list', child: scalar('BLOB') });
    expect(parseDuckDBType('BLOB[3]')).toEqual({ kind: 'array', child: scalar('BLOB'), size: 3 });
    expect(parseDuckDBType('INTEGER[3][]')).toEqual({
      kind: 'list',
      child: { kind: 'array', child: scalar('INTEGER'), size: 3 },
    });
    expect(parseDuckDBType('DOUBLE[][]')).toEqual({
      kind: 'list',
      child: { kind: 'list', child: scalar('DOUBLE') },
    });
  });

  it('parses named structs with bare and quoted field names', () => {
    // Exact DESCRIBE output of DuckDB 1.5.2 for {'a b': {'Inner"Q': blob, 'f': double}, 'x': 1}
    expect(parseDuckDBType('STRUCT("a b" STRUCT("Inner""Q" BLOB, f DOUBLE), x INTEGER)')).toEqual({
      kind: 'struct',
      fields: [
        {
          name: 'a b',
          type: {
            kind: 'struct',
            fields: [
              { name: 'Inner"Q', type: scalar('BLOB') },
              { name: 'f', type: scalar('DOUBLE') },
            ],
          },
        },
        { name: 'x', type: scalar('INTEGER') },
      ],
    });
  });

  it('keeps commas, parentheses and quotes inside quoted field names', () => {
    expect(parseDuckDBType('STRUCT("(p,)" BLOB, "k\'q" INTEGER, "" VARCHAR)')).toEqual({
      kind: 'struct',
      fields: [
        { name: '(p,)', type: scalar('BLOB') },
        { name: "k'q", type: scalar('INTEGER') },
        { name: '', type: scalar('VARCHAR') },
      ],
    });
  });

  it('keeps parameterised and multi-word field types whole', () => {
    expect(
      parseDuckDBType("STRUCT(d DECIMAL(18, 2), tz TIMESTAMP WITH TIME ZONE, e ENUM('x, y'))"),
    ).toEqual({
      kind: 'struct',
      fields: [
        { name: 'd', type: scalar('DECIMAL(18, 2)') },
        { name: 'tz', type: scalar('TIMESTAMP WITH TIME ZONE') },
        { name: 'e', type: scalar("ENUM('x, y')") },
      ],
    });
  });

  it('parses unnamed structs (row values)', () => {
    expect(parseDuckDBType('STRUCT(INTEGER, BLOB)')).toEqual({
      kind: 'struct',
      fields: [
        { name: null, type: scalar('INTEGER') },
        { name: null, type: scalar('BLOB') },
      ],
    });
    expect(parseDuckDBType('STRUCT(TIMESTAMP WITH TIME ZONE, INTEGER[])')).toEqual({
      kind: 'struct',
      fields: [
        { name: null, type: scalar('TIMESTAMP WITH TIME ZONE') },
        { name: null, type: { kind: 'list', child: scalar('INTEGER') } },
      ],
    });
  });

  it('parses lists of structs and structs of lists', () => {
    expect(parseDuckDBType('STRUCT(a INTEGER[], b STRUCT(c BLOB)[2])[]')).toEqual({
      kind: 'list',
      child: {
        kind: 'struct',
        fields: [
          { name: 'a', type: { kind: 'list', child: scalar('INTEGER') } },
          {
            name: 'b',
            type: {
              kind: 'array',
              size: 2,
              child: { kind: 'struct', fields: [{ name: 'c', type: scalar('BLOB') }] },
            },
          },
        ],
      },
    });
  });

  it('parses maps, including nested key and value types', () => {
    expect(parseDuckDBType('MAP(VARCHAR, BLOB)')).toEqual({
      kind: 'map',
      key: scalar('VARCHAR'),
      value: scalar('BLOB'),
    });
    expect(parseDuckDBType('MAP(DECIMAL(4,1), MAP(BLOB, STRUCT(x BLOB[])))')).toEqual({
      kind: 'map',
      key: scalar('DECIMAL(4,1)'),
      value: {
        kind: 'map',
        key: scalar('BLOB'),
        value: {
          kind: 'struct',
          fields: [{ name: 'x', type: { kind: 'list', child: scalar('BLOB') } }],
        },
      },
    });
  });

  it('parses unions as named members', () => {
    expect(parseDuckDBType('UNION(bb BLOB, i INTEGER)')).toEqual({
      kind: 'union',
      members: [
        { name: 'bb', type: scalar('BLOB') },
        { name: 'i', type: scalar('INTEGER') },
      ],
    });
  });

  it('accepts lower-case nested type keywords', () => {
    expect(parseDuckDBType('struct(a blob)[]')).toEqual({
      kind: 'list',
      child: { kind: 'struct', fields: [{ name: 'a', type: scalar('blob') }] },
    });
  });

  it('rejects malformed type strings', () => {
    for (const bad of [
      '',
      'STRUCT(a BLOB',
      'STRUCT("a BLOB)',
      'STRUCT(a BLOB))',
      'STRUCT(a BLOB), MAP(b BLOB)',
      'MAP(VARCHAR)',
      'BLOB[x]',
      'BLOB[]junk',
      'STRUCT(a BLOB, INTEGER)',
      'UNION(INTEGER)',
      'STRUCT("a")',
    ]) {
      expect(() => parseDuckDBType(bad)).toThrow();
    }
  });
});
