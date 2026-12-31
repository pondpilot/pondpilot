import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import type { PrqlColumn } from '@utils/prql/completion';

import { checkMayRunByItself } from './prql-safety';
import { compilePrql } from '../../workers/prql-client';

/**
 * Asks DuckDB for the columns of a query without running it. Returns an empty
 * list if the query is not valid (yet).
 */
export async function describePrqlColumns(
  pool: AsyncDuckDBConnectionPool,
  tabId: TabId,
  source: string,
): Promise<PrqlColumn[]> {
  const compiled = await compilePrql(source);
  if (!compiled.ok) return [];

  // PRQL can contain any SQL, and WASM runs every statement of a text. While
  // somebody types, nothing but one query that reads may reach the database.
  const { isSafe } = await checkMayRunByItself(pool, compiled.output);
  if (!isSafe) return [];

  // The connection of the tab knows its current database, but may be busy.
  const conn = (await pool.tryPinForTabDataOperation(tabId)) ?? (await pool.getPooledConnection());
  try {
    const result = await conn.query(`DESCRIBE ${compiled.output}`);
    return result
      .toArray()
      .map((row) => ({ name: String(row.column_name), type: String(row.column_type) }));
  } catch {
    return [];
  } finally {
    await conn.close();
  }
}
