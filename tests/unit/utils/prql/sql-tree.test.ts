import { describe, expect, it } from '@jest/globals';
import {
  isKnownSqlTree,
  isPlainConstant,
  toKnownSqlTree,
  writeKnownSqlTree,
} from '@utils/prql/sql-tree';

// As DuckDB 2.0.1 writes them.
const constant = (kind: string, text: string) => ({ class: 'CONSTANT', literal: { kind, text } });
const call = (name: string, ...args: object[]) => ({
  class: 'FUNCTION',
  function_name: name,
  arguments: args.map((expression) => ({ name: '', expression })),
});
const cast = (type: string, children: object[] = [], schema = '') => ({
  class: 'CAST',
  child: constant('INTEGER', '1'),
  type_expr: { class: 'TYPE', type_name: type, schema, catalog: '', children },
});

describe('the tree of a query from DuckDB 2.0', () => {
  it('finds the arguments of a call, also those with a name', () => {
    const tree = toKnownSqlTree<any>({
      class: 'FUNCTION',
      function_name: 'read_csv',
      arguments: [
        { name: '', expression: constant('STRING', 'a.csv') },
        { name: 'sep', expression: { ...constant('STRING', ';'), alias: '' } },
      ],
    });
    expect(tree.arguments).toBeUndefined();
    expect(tree.children.map((child: any) => [child.alias, child.value.value])).toEqual([
      [undefined, 'a.csv'],
      ['sep', ';'],
    ]);
  });

  it.each([
    ['INTEGER', '5', 'INTEGER', 5],
    ['INTEGER', '-1_000', 'INTEGER', -1000],
    ['INTEGER', '2147483648', 'BIGINT', 2147483648],
    [
      'INTEGER',
      '170141183460469231731687303715884105727',
      'HUGEINT',
      '170141183460469231731687303715884105727',
    ],
    ['NUMERIC', '0.10', 'DECIMAL', 10],
    ['NUMERIC', '.5', 'DECIMAL', 5],
    ['NUMERIC', '1.5e300', 'DOUBLE', 1.5e300],
    ['STRING', "it's", 'VARCHAR', "it's"],
    ['BOOLEAN', 'true', 'BOOLEAN', true],
  ])('reads the %s %s', (kind, text, id, value) => {
    const { value: read } = toKnownSqlTree<any>(constant(kind, text));
    expect([read.type.id, read.is_null, read.value]).toEqual([id, false, value]);
  });

  it('reads types', () => {
    const read = (...args: Parameters<typeof cast>) => toKnownSqlTree<any>(cast(...args)).cast_type;
    expect(read('INT8')).toEqual({ id: 'BIGINT', type_info: null });
    expect(read('VARCHAR', [constant('INTEGER', '10')]).type_info).toBeNull();
    expect(read('DECIMAL').type_info).toMatchObject({ width: 18, scale: 3 });
    expect(read('NUMERIC', [constant('INTEGER', '5')]).type_info).toMatchObject({
      width: 5,
      scale: 0,
    });
    expect(read('list', [cast('INTEGER').type_expr]).type_info).not.toBeNull();
    expect(read('integer', [], 'mine').id).toBe('UNBOUND');
  });

  it('nests several queries with a UNION between them', () => {
    const query = (name: string) => ({ type: 'SELECT_NODE', name });
    const tree = toKnownSqlTree<any>({
      type: 'SET_OPERATION_NODE',
      modifiers: ['order'],
      left: null,
      right: null,
      children: [query('a'), query('b'), query('c')],
    });
    expect(tree).toMatchObject({
      modifiers: ['order'],
      left: { modifiers: [], left: query('a'), right: query('b') },
      right: query('c'),
    });
  });

  it('leaves constants and types to DuckDB when it writes the tree back', () => {
    const tree = { list: [constant('HEX', 'AB'), cast('GEOMETRY')] };
    const known = toKnownSqlTree<any>(structuredClone(tree));
    // The converter works with copies of the parts.
    const copy = { list: known.list.map((part: object) => ({ ...part })) };
    expect(copy.list[0].value.is_null).toBe(false);
    expect(JSON.parse(writeKnownSqlTree(copy))).toEqual(tree);
  });

  it('does not take the text of other constants for their value', () => {
    expect(isPlainConstant(toKnownSqlTree(constant('STRING', '6161')))).toBe(true);
    expect(isPlainConstant(toKnownSqlTree(constant('HEX', '6161')))).toBe(false);
  });

  it('refuses a tree with parts in unknown places', () => {
    const known = (tree: object) => isKnownSqlTree(toKnownSqlTree(tree));
    expect(known(call('abs', constant('INTEGER', '1')))).toBe(true);
    expect(known({ class: 'FUNCTION', function_name: 'abs', parameters: [] })).toBe(false);
    expect(known({ class: 'FUNCTION', qualified_name: ['abs'], arguments: [] })).toBe(false);
    expect(known({ class: 'FUNCTION', function_name: 'abs', arguments: [{ value: 1 }] })).toBe(
      false,
    );
    expect(known({ type: 'TABLE_FUNCTION', call: call('read_csv') })).toBe(false);
    expect(known({ type: 'BASE_TABLE', qualified_name: ['a'] })).toBe(false);
    expect(known({ class: 'CONSTANT', content: '1' })).toBe(false);
  });
});
