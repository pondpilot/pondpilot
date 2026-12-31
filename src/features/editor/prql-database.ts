import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { getDataVersion } from '@utils/data-version';
import type { PrqlColumn } from '@utils/prql/completion';
import { explainDatabaseError, PrqlProblem } from '@utils/prql/fixes';
import { getPrqlUpToStep, parsePrqlPipelines } from '@utils/prql/pipeline';
import { getSqlReach, SqlReach } from '@utils/prql/remote';

import { SqlInspector } from './prql-safety';
import { compilePrql } from '../../workers/prql-client';

export type PrqlDescription = { columns: PrqlColumn[] } | { error: string };

export type PrqlQuery = {
  sql: string;
  /** It only reads, whatever its functions and views do. */
  isSafe: boolean;
  reach: SqlReach;
  /** The data version at the time of the check, see `isCurrent`. */
  version: number;
};

export type PrqlScope = {
  /** What is not on this computer. */
  remoteCatalogs: Set<string>;
  currentCatalog?: string | null;
  /** The user wrote the query, or decided to run it. Otherwise nothing reaches DuckDB. */
  isTrusted: boolean;
};

const MAX_CACHED_QUERIES = 500;

/** Errors that stay until the query or a table changes. A timeout is not one. */
const LASTING_ERROR = /\b(?:Binder|Catalog|Parser) Error\b/;

/**
 * Asks DuckDB about PRQL queries while somebody writes them. Nobody asked for
 * these queries, and the script can come from a stranger. So each one is
 * inspected here before it runs: it must only read, and only from this computer.
 */
export class PrqlDatabase {
  // A new map after each change, so that answers from before end up nowhere.
  private queries = new Map<string, Promise<PrqlQuery | null>>();
  private checks = new Map<string, Promise<PrqlQuery | null>>();
  private descriptions = new Map<string, Promise<PrqlDescription | null>>();
  private counts = new Map<string, number>();
  private rows = new Map<string, Promise<(string | null)[][] | null>>();
  private inspector: SqlInspector;

  constructor(
    private readonly pool: AsyncDuckDBConnectionPool,
    private readonly tabId: TabId,
    private readonly getScope: () => PrqlScope,
  ) {
    this.inspector = new SqlInspector(pool);
  }

  /** Forget everything that depends on the data or on the current schema. */
  reset(): void {
    this.queries = new Map();
    this.checks = new Map();
    this.descriptions = new Map();
    this.counts = new Map();
    this.rows = new Map();
    this.inspector = new SqlInspector(this.pool);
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

  /** A script can have replaced a view since the query was inspected. */
  private isCurrent(query: PrqlQuery): boolean {
    return this.getScope().isTrusted && query.version === getDataVersion();
  }

  /** Null if the query does not compile, or if nobody can check it now. */
  async getQuery(source: string): Promise<PrqlQuery | null> {
    if (!this.getScope().isTrusted) return null;
    return this.ask(this.queries, source, async () => {
      try {
        const version = getDataVersion();
        const compiled = await compilePrql(source);
        if (!compiled.ok) return null;
        const sql = compiled.output.trim();
        // Typing in one query of a script moves the others, but their SQL is the same.
        return await this.ask(this.checks, `${version} ${sql}`, async () => {
          const { isSafe, trees, remoteDatabases } = await this.inspector.inspect(sql);
          const { remoteCatalogs, currentCatalog } = this.getScope();
          const remote = new Set([...remoteCatalogs, ...remoteDatabases]);
          const reach = getSqlReach(trees, remote, currentCatalog);
          return { sql, isSafe, reach, version };
        });
      } catch (error) {
        console.warn('Could not check a PRQL query:', error);
        return null;
      }
    });
  }

  /**
   * The columns of a query. Null if that is unknown. With `mayBeRemote`, which
   * needs something that the user did, it may look into a remote source as well,
   * as long as the query says where that is.
   */
  async describe(
    source: string,
    signal: AbortSignal,
    mayBeRemote = false,
  ): Promise<PrqlDescription | null> {
    const query = await this.getQuery(source);
    if (!query?.isSafe || !this.isCurrent(query) || signal.aborted) return null;
    if (query.reach !== 'local' && !(mayBeRemote && query.reach === 'remote')) return null;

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
    if (!query?.isSafe || query.reach !== 'local') return null;
    if (!this.isCurrent(query) || signal.aborted) return null;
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
    if (!query?.isSafe || query.reach !== 'local') return [];
    if (!this.isCurrent(query) || signal.aborted) return [];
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
  async findProblem(
    source: string,
    signal: AbortSignal,
    mayBeRemote = false,
  ): Promise<PrqlProblem | null> {
    const whole = await this.describe(source, signal, mayBeRemote);
    if (!whole || 'columns' in whole) return null;

    for (const pipeline of parsePrqlPipelines(source)) {
      for (const [index, step] of pipeline.steps.entries()) {
        const description = await this.describe(
          getPrqlUpToStep(source, { pipeline, index }),
          signal,
          mayBeRemote,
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
