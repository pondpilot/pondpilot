import { MAX_RESULT_BYTES, serializePage, jsonValue } from '@features/webmcp/serialization';
import { describe, expect, it } from '@jest/globals';
import type { DBTableOrViewSchema } from '@models/db';
import { Decimal, util } from 'apache-arrow';

const schema = [
  {
    id: 'value',
    name: 'value',
    databaseType: 'VARCHAR',
    nullable: true,
    sqlType: 'string',
    columnIndex: 0,
  },
] as DBTableOrViewSchema;

describe('WebMCP result serialization', () => {
  it('preserves bigint, nulls, timestamps and nested values in JSON', () => {
    expect(
      jsonValue({
        value: 9223372036854775807n,
        missing: undefined,
        date: new Date('2026-01-01T00:00:00Z'),
        list: [1n, null],
        binary: new Uint8Array([1, 2]),
      }),
    ).toEqual({
      value: '9223372036854775807',
      missing: null,
      date: '2026-01-01T00:00:00.000Z',
      list: ['1', null],
      binary: { type: 'binary', bytes: 2 },
    });
  });
  it('caps aggregate UTF-8 bytes, including multibyte cell values', () => {
    const data = Array.from({ length: 100 }, () => ({ value: '🦆'.repeat(2000) }));
    const result = serializePage(data, schema);
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThan(
      MAX_RESULT_BYTES,
    );
    expect(result.truncated).toBe(true);
    expect(result.rows.length).toBeGreaterThan(0);
  });
  it('limits recursive values and rejects oversized schemas', () => {
    const value: { child?: unknown } = {};
    value.child = value;
    expect(() => JSON.stringify(jsonValue(value))).not.toThrow();
    expect(() =>
      serializePage(
        [],
        Array.from({ length: 1000 }, () => schema[0]),
      ),
    ).toThrow('schema is too large');
  });
});

it('serializes Arrow decimal coefficients using the declared scale', () => {
  const decimalSchema = [
    { ...schema[0], sqlType: 'decimal', databaseType: String(new Decimal(2, 18, 128)) },
  ] as DBTableOrViewSchema;
  const decimal = util.BN.decimal(new Uint32Array([12345, 0, 0, 0]));
  expect(serializePage([{ [schema[0].id]: decimal }], decimalSchema).rows).toEqual([['123.45']]);
});
