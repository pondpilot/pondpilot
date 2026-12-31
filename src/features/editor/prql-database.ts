import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import type { PrqlResult } from '@utils/prql/compiler';
import type { PrqlColumn } from '@utils/prql/completion';
import { explainDatabaseError, PrqlProblem } from '@utils/prql/fixes';
import { getPrqlUpToStep, parsePrqlPipelines } from '@utils/prql/pipeline';
import { isSingleRead } from '@utils/prql/single-read';

import { compilePrql } from '../../workers/prql-client';

export type PrqlDescription = { columns: PrqlColumn[] } | { error: string };

const MAX_CACHED_QUERIES = 500;

/**
 * Asks DuckDB about PRQL queries while somebody writes them. Everything here
 * runs in the background, so it only ever gets a single query that reads.
 */
export class PrqlDatabase {
  private compiled = new Map<string, Promise<PrqlResult>>();
  private descriptions = new Map<string, Promise<PrqlDescription | null>>();
  private counts = new Map<string, number>();
  private rows = new Map<string, (string | null)[][]>();

  constructor(
    private readonly pool: AsyncDuckDBConnectionPool,
    private readonly tabId: TabId,
  ) {}

  /** Forget everything that depends on the data. */
  reset(): void {
    this.descriptions.clear();
    this.counts.clear();
    this.rows.clear();
  }

  private remember<K, V>(cache: Map<K, V>, key: K, value: V): V {
    if (cache.size >= MAX_CACHED_QUERIES) cache.delete(cache.keys().next().value as K);
    cache.set(key, value);
    return value;
  }

  /** The SQL, or null if the query does not compile or does more than read. */
  async getSql(source: string): Promise<string | null> {
    const compiled =
      this.compiled.get(source) ??
      this.remember(
        this.compiled,
        source,
        compilePrql(source).then((result): PrqlResult =>
          !result.ok || isSingleRead(result.output) ? result : { ok: false, errors: [] },
        ),
      );
    try {
      const result = await compiled;
      return result.ok ? result.output.trim() : null;
    } catch {
      // The compiler did not load. Try again next time.
      this.compiled.delete(source);
      return null;
    }
  }

  /** The columns of a query. Null if that is unknown. */
  async describe(source: string, signal: AbortSignal): Promise<PrqlDescription | null> {
    const sql = await this.getSql(source);
    if (!sql || signal.aborted) return null;

    const known = this.descriptions.get(sql);
    if (known) return known;

    const description = this.runDescribe(sql, signal);
    this.remember(this.descriptions, sql, description);
    if ((await description) === null) this.descriptions.delete(sql);
    return description;
  }

  private async runDescribe(sql: string, signal: AbortSignal): Promise<PrqlDescription | null> {
    const toColumns = (rows: { column_name: unknown; column_type: unknown }[]) => ({
      columns: rows.map((row) => ({
        name: String(row.column_name),
        type: String(row.column_type),
      })),
    });
    try {
      const result = await this.pool.queryAbortableWithTabSession<any>(
        this.tabId,
        `DESCRIBE ${sql}`,
        signal,
      );
      return result.aborted ? null : toColumns(result.value.toArray());
    } catch (error) {
      const { message } = error as Error;
      if (!/does not exist/i.test(message)) return { error: message };

      // Only the connection of the tab knows its temp tables, but it may be busy.
      const conn = await this.pool.tryPinForTabDataOperation(this.tabId).catch(() => null);
      if (!conn) return null;
      try {
        return toColumns((await conn.query(`DESCRIBE ${sql}`)).toArray() as any[]);
      } catch (tabError) {
        return { error: (tabError as Error).message };
      } finally {
        await conn.close();
      }
    }
  }

  async count(source: string, signal: AbortSignal): Promise<number | null> {
    const sql = await this.getSql(source);
    if (!sql || signal.aborted) return null;
    const known = this.counts.get(sql);
    if (known !== undefined) return known;

    try {
      const result = await this.pool.queryAbortableWithTabSession<any>(
        this.tabId,
        `SELECT count(*) AS n FROM (${sql}\n)`,
        signal,
      );
      if (result.aborted) return null;
      const count = Number(result.value.toArray()[0]?.n);
      return Number.isFinite(count) ? this.remember(this.counts, sql, count) : null;
    } catch {
      return null;
    }
  }

  /** The rows of a small result, with all values as text. */
  async readRows(source: string, signal: AbortSignal): Promise<(string | null)[][]> {
    const sql = await this.getSql(source);
    if (!sql || signal.aborted) return [];
    const known = this.rows.get(sql);
    if (known) return known;
    try {
      const result = await this.pool.queryAbortableWithTabSession<any>(
        this.tabId,
        `SELECT COLUMNS(*)::VARCHAR FROM (${sql}\n)`,
        signal,
      );
      if (result.aborted) return [];
      const rows = result.value.toArray().map((row) => Object.values(row.toJSON())) as (
        string | null
      )[][];
      return this.remember(this.rows, sql, rows);
    } catch {
      return [];
    }
  }

  /** Finds the step that DuckDB does not accept, although the query compiles. */
  async findProblem(source: string, signal: AbortSignal): Promise<PrqlProblem | null> {
    const whole = await this.describe(source, signal);
    if (!whole || 'columns' in whole) return null;

    for (const pipeline of parsePrqlPipelines(source)) {
      for (const [index, step] of pipeline.steps.entries()) {
        const description = await this.describe(
          getPrqlUpToStep(source, { pipeline, index }),
          signal,
        );
        if (signal.aborted) return null;
        if (description && 'error' in description) {
          return explainDatabaseError(source, step, description.error);
        }
      }
    }
    return null;
  }
}
