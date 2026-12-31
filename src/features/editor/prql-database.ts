import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import type { PrqlColumn } from '@utils/prql/completion';
import { explainDatabaseError, PrqlProblem } from '@utils/prql/fixes';
import { getPrqlUpToStep, parsePrqlPipelines } from '@utils/prql/pipeline';
import { getRemoteViews } from '@utils/prql/remote';

import { checkMayRunByItself, forgetSafeFunctions } from './prql-safety';
import { compilePrql } from '../../workers/prql-client';

export type PrqlDescription = { columns: PrqlColumn[] } | { error: string };

/** `isSafe` means that it may run without anybody asking for it. */
export type PrqlQuery = { sql: string; isSafe: boolean; tree: unknown };

const MAX_CACHED_QUERIES = 500;

/** Errors that stay until the query or a table changes. A timeout is not one. */
const LASTING_ERROR = /\b(?:Binder|Catalog|Parser) Error\b/;

/**
 * Asks DuckDB about PRQL queries while somebody writes them. Everything here
 * runs in the background, so it only ever gets a single query that reads.
 */
export class PrqlDatabase {
  // A new map after each change, so that answers from before end up nowhere.
  private queries = new Map<string, Promise<PrqlQuery | null>>();
  private descriptions = new Map<string, Promise<PrqlDescription | null>>();
  private counts = new Map<string, number>();
  private rows = new Map<string, Promise<(string | null)[][] | null>>();
  private views: Promise<{ name: string; sql: string }[]> | null = null;

  constructor(
    private readonly pool: AsyncDuckDBConnectionPool,
    private readonly tabId: TabId,
  ) {}

  /** Forget everything that depends on the data or on the current schema. */
  reset(): void {
    this.queries = new Map();
    this.descriptions = new Map();
    this.counts = new Map();
    this.rows = new Map();
    this.views = null;
    forgetSafeFunctions(this.pool);
  }

  /** Remembers an answer, unless it turns out to be null. */
  private async ask<T>(
    cache: Map<string, Promise<T | null>>,
    key: string,
    getAnswer: () => Promise<T | null>,
  ): Promise<T | null> {
    const known = cache.get(key);
    if (known) return known;
    if (cache.size >= MAX_CACHED_QUERIES) cache.delete(cache.keys().next().value!);

    const asked = getAnswer();
    cache.set(key, asked);
    const answer = await asked;
    if (answer === null && cache.get(key) === asked) cache.delete(key);
    return answer;
  }

  /** Null if the query does not compile, or if DuckDB cannot check it now. */
  async getQuery(source: string): Promise<PrqlQuery | null> {
    return this.ask(this.queries, source, async () => {
      try {
        const compiled = await compilePrql(source);
        if (!compiled.ok) return null;
        const sql = compiled.output.trim();
        const { safety, tree } = await checkMayRunByItself(this.pool, sql);
        return { sql, isSafe: safety.isSafe, tree };
      } catch (error) {
        console.warn('Could not check a PRQL query:', error);
        return null;
      }
    });
  }

  /** The names of local views that read from one of these catalogs, or from a URL. */
  async getRemoteViews(remoteCatalogs: Set<string>): Promise<Set<string>> {
    this.views ??= this.pool
      .query('SELECT view_name, sql FROM duckdb_views() WHERE NOT internal')
      .then((result) =>
        result.toArray().map((row) => ({ name: String(row.view_name), sql: String(row.sql) })),
      );
    try {
      return getRemoteViews(await this.views, remoteCatalogs);
    } catch (error) {
      this.views = null;
      throw error;
    }
  }

  /** The columns of a query. Null if that is unknown. */
  async describe(source: string, signal: AbortSignal): Promise<PrqlDescription | null> {
    const query = await this.getQuery(source);
    if (!query?.isSafe || signal.aborted) return null;

    const { descriptions } = this;
    const ask = () => this.ask(descriptions, query.sql, () => this.runDescribe(query.sql, signal));
    // Somebody else may have asked first, and then lost interest.
    const description = (await ask()) ?? (signal.aborted ? null : await ask());
    if (description && 'error' in description && !LASTING_ERROR.test(description.error)) {
      descriptions.delete(query.sql);
    }
    return description;
  }

  private async runDescribe(sql: string, signal: AbortSignal): Promise<PrqlDescription | null> {
    try {
      const result = await this.pool.queryAbortableWithTabSession<any>(
        this.tabId,
        `DESCRIBE ${sql}`,
        signal,
      );
      if (result.aborted) return null;
      const columns = result.value.toArray().map((row) => ({
        name: String(row.column_name),
        type: String(row.column_type),
      }));
      return { columns };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  async count(source: string, signal: AbortSignal): Promise<number | null> {
    const query = await this.getQuery(source);
    if (!query?.isSafe || signal.aborted) return null;
    const { counts } = this;
    const known = counts.get(query.sql);
    if (known !== undefined) return known;

    try {
      const result = await this.pool.queryAbortableWithTabSession<any>(
        this.tabId,
        `SELECT count(*) AS n FROM (${query.sql}\n)`,
        signal,
      );
      if (result.aborted) return null;
      const count = Number(result.value.toArray()[0]?.n);
      if (!Number.isFinite(count)) return null;
      if (counts.size >= MAX_CACHED_QUERIES) counts.delete(counts.keys().next().value!);
      counts.set(query.sql, count);
      return count;
    } catch {
      return null;
    }
  }

  /** The rows of a small result, with all values as text. */
  async readRows(source: string, signal: AbortSignal): Promise<(string | null)[][]> {
    const query = await this.getQuery(source);
    if (!query?.isSafe || signal.aborted) return [];
    const { sql } = query;
    const rows = await this.ask(this.rows, sql, async () => {
      try {
        const result = await this.pool.queryAbortableWithTabSession<any>(
          this.tabId,
          `SELECT COLUMNS(*)::VARCHAR FROM (${sql}\n)`,
          signal,
        );
        return result.aborted
          ? null
          : result.value.toArray().map((row): (string | null)[] => Object.values(row.toJSON()));
      } catch {
        return null;
      }
    });
    return rows ?? [];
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
