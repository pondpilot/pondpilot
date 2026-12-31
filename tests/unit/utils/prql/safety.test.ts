import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { checkIsRead, inspectSql } from '@features/editor/prql-safety';
import { describe, expect, it } from '@jest/globals';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { looksLikeRead, parseSqlTree, quoteSqlText } from '@utils/prql/safety';

/**
 * What DuckDB 2.0.1 returned: `json_serialize_sql` for each query, and the
 * macros and views of a database in which some of them change a sequence.
 */
const { queries, definitions } = JSON.parse(
  readFileSync(join(__dirname, 'safety.fixture.json'), 'utf8'),
) as {
  queries: { sql: string; isSafe: boolean; tree: string }[];
  definitions: { name: string; kind: string; tree: string | null }[];
};

const pool = {
  query: async (sql: string) => {
    const query = queries.find((item) => sql.includes(`(${quoteSqlText(item.sql)})::VARCHAR`));
    const rows = query
      ? [{ tree: query.tree }]
      : definitions.filter(({ name }) => sql.includes(quoteSqlText(name)));
    return { toArray: () => rows };
  },
} as unknown as AsyncDuckDBConnectionPool;

describe('queries that may run by themselves', () => {
  it.each(queries.map(({ sql, isSafe }) => [isSafe ? 'allows' : 'refuses', sql, isSafe] as const))(
    '%s %j',
    async (_, sql, isSafe) => {
      expect((await inspectSql(pool, sql)).isSafe).toBe(isSafe);
    },
  );

  it('returns the views and macros behind a query', async () => {
    const { trees } = await inspectSql(pool, 'SELECT add_tax(a) FROM calm');
    expect(trees).toHaveLength(3);
  });

  it('refuses a definition that DuckDB cannot write down', async () => {
    const broken = {
      query: async (sql: string) =>
        sql.includes('duckdb_views')
          ? { toArray: () => [{ name: 'calm', kind: 'view', tree: '{"error":true}' }] }
          : pool.query(sql),
    } as unknown as AsyncDuckDBConnectionPool;
    expect((await inspectSql(broken, 'SELECT add_tax(a) FROM calm')).isSafe).toBe(false);
  });

  it('only looks at the statement if the user runs it', async () => {
    expect(await checkIsRead(pool, "SELECT nextval('s')")).toBe(true);
    expect(await checkIsRead(pool, 'SELECT 1; DROP TABLE x')).toBe(false);
  });

  it('refuses an answer that is not a tree', () => {
    for (const answer of ['null', '{}', 'no', '{"error":true}']) {
      expect(parseSqlTree(answer)).toBeNull();
    }
  });

  it('refuses a WITH that writes, which DuckDB 2.0 can write down', () => {
    // From DuckDB 2.0.1, shortened.
    const tree = (type: string) =>
      `{"error":false,"statements":[{"node":{"type":"SELECT_NODE","cte_map":{"map":[{"key":"a","value":{"query_node":{"type":"${type}","table":{"type":"BASE_TABLE","table_name":"x"}}}}]}}}]}`;
    expect(parseSqlTree(tree('SELECT_NODE'))).not.toBeNull();
    expect(parseSqlTree(tree('DELETE_QUERY_NODE'))).toBeNull();
    expect(parseSqlTree(tree('MERGE_QUERY_NODE'))).toBeNull();
  });

  it('is strict if DuckDB cannot say', async () => {
    expect(looksLikeRead('WITH t AS (SELECT 1 AS updated_at) SELECT * FROM t')).toBe(true);
    expect(looksLikeRead('SELECT 1; SELECT 2')).toBe(false);
    expect(looksLikeRead('WITH t AS (SELECT 1) DELETE FROM kept')).toBe(false);
    expect(looksLikeRead('DROP TABLE kept')).toBe(false);

    const offline = {
      query: () => Promise.reject(new Error('Failed to download extension "json"')),
    } as unknown as AsyncDuckDBConnectionPool;
    expect(await checkIsRead(offline, 'SELECT 1')).toBe(true);
    await expect(checkIsRead(offline, 'DROP TABLE kept')).rejects.toThrow('json');
    await expect(inspectSql(offline, 'SELECT 1')).rejects.toThrow('json');
  });
});
