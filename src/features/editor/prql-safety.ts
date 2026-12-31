import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import {
  findSqlNames,
  findUnsafeCall,
  getDefinitionsQuery,
  looksLikeRead,
  parseSqlTree,
  quoteSqlText,
} from '@utils/prql/safety';

const serialize = async (pool: AsyncDuckDBConnectionPool, sql: string): Promise<string> => {
  const result = await pool.query(
    `SELECT json_serialize_sql(${quoteSqlText(sql)})::VARCHAR AS tree`,
  );
  return String(result.toArray()[0]?.tree);
};

/**
 * Whether the text is one statement that only reads. The user runs it, so its
 * functions are trusted, as in SQL.
 */
export async function checkIsRead(pool: AsyncDuckDBConnectionPool, sql: string): Promise<boolean> {
  let json: string;
  try {
    json = await serialize(pool, sql);
  } catch (error) {
    // Without a network, the `json` extension may be missing.
    if (looksLikeRead(sql)) return true;
    throw error;
  }
  return parseSqlTree(json) !== null;
}

export type SqlInspection = {
  /** Whether the query may run without anybody asking for it. */
  isSafe: boolean;
  /** The query, and every macro, view and calculated column that it uses. */
  trees: unknown[];
};

/**
 * Looks at everything that a query would do. This is stricter than `checkIsRead`,
 * as a function can change something in a query that reads. Throws if DuckDB
 * cannot say.
 */
export async function inspectSql(
  pool: AsyncDuckDBConnectionPool,
  sql: string,
): Promise<SqlInspection> {
  const tree = parseSqlTree(await serialize(pool, sql));
  if (!tree) return { isSafe: false, trees: [] };

  const trees: unknown[] = [tree];
  const macros = new Set<string>();
  const seen = new Set<string>();
  // The list grows while macros and views name others.
  for (const current of trees) {
    const { functions, tableFunctions, tables } = findSqlNames(current);
    const names = [...functions, ...tableFunctions, ...tables].filter((name) => !seen.has(name));
    names.forEach((name) => seen.add(name));
    if (names.length > 0) {
      const definitions = await pool.query(getDefinitionsQuery(names));
      const rows = definitions.toArray();
      const builtins = new Set(
        rows.filter(({ kind }) => kind === 'builtin').map(({ name }) => name),
      );
      for (const row of rows.filter(({ kind }) => kind !== 'builtin')) {
        // With the same name, nobody knows which of the two a call means.
        if (row.kind === 'macro' && builtins.has(row.name)) return { isSafe: false, trees };
        const definition = parseSqlTree(String(row.tree));
        // DuckDB cannot write down every query, for example no PIVOT.
        if (!definition) return { isSafe: false, trees };
        trees.push(definition);
        if (row.kind === 'macro') macros.add(String(row.name));
      }
    }
  }
  return { isSafe: trees.every((part) => findUnsafeCall(part, macros) === null), trees };
}
