import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';
import {
  checkSqlSafety,
  DuckDBFunctionInfo,
  getSafeFunctions,
  looksLikeRead,
  quoteSqlText,
} from '@utils/prql/safety';

// What DuckDB 1.5.2 returned: its functions, and `json_serialize_sql` for each query.
const { functions, queries } = JSON.parse(
  readFileSync(join(__dirname, 'safety.fixture.json'), 'utf8'),
) as {
  functions: [string, string, boolean | null, string | null][];
  queries: { sql: string; isSafe: boolean; tree: string }[];
};

const infos = functions.map(([name, type, hasSideEffects, definition]): DuckDBFunctionInfo => ({
  name,
  type,
  hasSideEffects,
  definition,
}));
const safe = getSafeFunctions(infos);

describe('queries that may run by themselves', () => {
  it.each(
    queries.map(
      ({ sql, isSafe, tree }) => [isSafe ? 'allows' : 'refuses', sql, isSafe, tree] as const,
    ),
  )('%s %j', (_, __, isSafe, tree) => {
    expect(checkSqlSafety(tree, safe).isSafe).toBe(isSafe);
  });

  it('only looks at the statement if the user runs it', () => {
    const find = (sql: string) => queries.find((query) => query.sql === sql)!.tree;
    expect(checkSqlSafety(find("SELECT nextval('s')")).isSafe).toBe(true);
    expect(checkSqlSafety(find('SELECT 1; DROP TABLE x')).isSafe).toBe(false);
  });

  it('looks into macros', () => {
    const macro = (name: string, definition: string): DuckDBFunctionInfo => ({
      name,
      type: 'macro',
      hasSideEffects: null,
      definition,
    });
    const functionsWithMacros = getSafeFunctions([
      ...infos,
      macro('add_tax', '(x * 1.19)'),
      macro('take_number', "nextval('numbers')"),
    ]);
    expect(functionsWithMacros.has('add_tax')).toBe(true);
    expect(functionsWithMacros.has('take_number')).toBe(false);
  });

  it('refuses an answer that is not a tree', () => {
    expect(checkSqlSafety('null', safe).isSafe).toBe(false);
    expect(checkSqlSafety('{}', safe).isSafe).toBe(false);
    expect(checkSqlSafety('no', safe).isSafe).toBe(false);
  });

  it('is strict if DuckDB cannot say', () => {
    expect(looksLikeRead('WITH t AS (SELECT 1 AS updated_at) SELECT * FROM t')).toBe(true);
    expect(looksLikeRead('SELECT 1; SELECT 2')).toBe(false);
    expect(looksLikeRead('WITH t AS (SELECT 1) DELETE FROM kept')).toBe(false);
    expect(looksLikeRead('DROP TABLE kept')).toBe(false);
  });

  it('quotes text for DuckDB', () => {
    expect(quoteSqlText("it's")).toBe("'it''s'");
  });
});
