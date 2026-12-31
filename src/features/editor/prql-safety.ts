import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import {
  checkSqlSafety,
  DUCKDB_FUNCTIONS_QUERY,
  DuckDBFunctionInfo,
  getSafeFunctions,
  looksLikeRead,
  PrqlSafety,
  quoteSqlText,
} from '@utils/prql/safety';

const functionsByPool = new WeakMap<AsyncDuckDBConnectionPool, Promise<Set<string>>>();

function loadSafeFunctions(
  pool: AsyncDuckDBConnectionPool,
  isReload = false,
): Promise<Set<string>> {
  const known = functionsByPool.get(pool);
  if (known && !isReload) return known;

  const loading = pool.query(DUCKDB_FUNCTIONS_QUERY).then((result) =>
    getSafeFunctions(
      result.toArray().map((row): DuckDBFunctionInfo => ({
        name: String(row.function_name),
        type: String(row.function_type),
        hasSideEffects: row.has_side_effects,
        definition: row.macro_definition,
      })),
    ),
  );
  functionsByPool.set(pool, loading);
  loading.catch(() => {
    if (functionsByPool.get(pool) === loading) functionsByPool.delete(pool);
  });
  return loading;
}

/** Macros and extensions may be different now. */
export const forgetSafeFunctions = (pool: AsyncDuckDBConnectionPool): void => {
  functionsByPool.delete(pool);
};

const serialize = async (pool: AsyncDuckDBConnectionPool, sql: string): Promise<string> => {
  const result = await pool.query(
    `SELECT json_serialize_sql(${quoteSqlText(sql)})::VARCHAR AS tree`,
  );
  return String(result.toArray()[0]?.tree);
};

/** Whether the text is one statement that only reads. */
export async function checkIsRead(
  pool: AsyncDuckDBConnectionPool,
  sql: string,
): Promise<PrqlSafety> {
  let json: string;
  try {
    json = await serialize(pool, sql);
  } catch (error) {
    // Without a network, the `json` extension may be missing.
    if (looksLikeRead(sql)) return { isSafe: true };
    throw error;
  }
  return checkSqlSafety(json);
}

/**
 * Whether a query may run without anybody asking for it. This is stricter than
 * `checkIsRead`, as a function can change something in a query that reads.
 * Throws if DuckDB cannot say.
 */
export async function checkMayRunByItself(
  pool: AsyncDuckDBConnectionPool,
  sql: string,
): Promise<{ safety: PrqlSafety; tree: unknown }> {
  const json = await serialize(pool, sql);
  let safety = checkSqlSafety(json, await loadSafeFunctions(pool));
  // An extension or a script can have added the function in the meantime.
  if (!safety.isSafe && safety.functionName) {
    safety = checkSqlSafety(json, await loadSafeFunctions(pool, true));
  }
  return { safety, tree: safety.isSafe ? JSON.parse(json) : null };
}
