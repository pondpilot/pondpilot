import { showAlert, showError, showSuccess, showWarning } from '@components/app-notifications';
import type { SQLScriptId } from '@models/sql-script';
import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { setScriptSession, useAppStore } from '@store/app-store';
import { getErrorMessage } from '@utils/error-classification';
import {
  convertSqlTree,
  fillRawParts,
  findSqlTables,
  getSqlComments,
  readSqlTree,
  SqlNode,
  UnsupportedSqlError,
  unwrapRawSql,
  wrapRawPart,
  writeSqlTree,
} from '@utils/prql/from-sql';
import { getRemoteCatalogs, getSqlReach } from '@utils/prql/remote';
import { quoteSqlText } from '@utils/prql/safety';

import { createSQLScript } from './sql-script';
import { getOrCreateTabFromScript } from './tab';
import { inspectSql } from '../features/editor/prql-safety';
import { compilePrql } from '../workers/prql-client';

/** Comparing both results reads all data twice. */
const MAX_COMPARE_MS = 10_000;

type Comparison = 'same' | 'different' | 'unknown';

export type PrqlConversion = {
  prql: string;
  hasNewNames: boolean;
  /** Whether the rows of both queries were compared, and are the same. */
  isVerified: boolean;
};

class SqlToPrql {
  constructor(
    private readonly pool: AsyncDuckDBConnectionPool,
    private readonly tabId: TabId,
    private readonly isTrusted: boolean,
  ) {}

  /** Runs with the current database and schema of the tab. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async query(sql: string, milliseconds = 30_000): Promise<Record<string, any>[] | null> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), milliseconds);
    try {
      const result = await this.pool.queryAbortableWithTabSession(
        this.tabId,
        sql,
        controller.signal,
      );
      return result.aborted ? null : result.value.toArray();
    } finally {
      window.clearTimeout(timer);
    }
  }

  private async parse(sql: string): Promise<SqlNode> {
    const rows = await this.query(`SELECT json_serialize_sql(${quoteSqlText(sql)})::VARCHAR AS j`);
    const tree = readSqlTree(String(rows?.[0]?.j));
    if (tree.error && tree.error_type === 'parser') {
      throw new Error(`The SQL has an error: ${tree.error_message}`);
    }
    if (tree.error || tree.statements.length !== 1) {
      throw new Error('Only one query that reads data can become PRQL. Select it first.');
    }
    return tree.statements[0].node;
  }

  private async findColumns(statement: SqlNode): Promise<Map<string, string[]>> {
    const columns = new Map<string, string[]>();
    for (const [key, table] of findSqlTables(statement)) {
      const name = [table.catalog_name, table.schema_name, table.table_name]
        .filter(Boolean)
        .map((part: string) => `"${part.replaceAll('"', '""')}"`)
        .join('.');
      try {
        const sql = `SELECT * FROM ${name}`;
        // A table can be a file on a server. Its columns are not worth a visit.
        const rows = (await this.mayRun(sql)) ? await this.query(`DESCRIBE ${sql}`) : null;
        if (rows) {
          columns.set(
            key,
            rows.map((row) => String(row.column_name).toLowerCase()),
          );
        }
      } catch {
        // The name of a WITH, or a table that does not exist.
      }
    }
    return columns;
  }

  /** Whether a query can run now without a cost or an effect. */
  private async mayRun(sql: string): Promise<boolean> {
    const { isSafe, trees, remoteDatabases } = await inspectSql(this.pool, sql);
    if (!isSafe || !this.isTrusted) return false;
    const { dataSources, databaseMetadata, sqlScriptSessions, tabs } = useAppStore.getState();
    const catalogs = new Set([
      ...getRemoteCatalogs(dataSources.values(), databaseMetadata.keys()),
      ...remoteDatabases,
    ]);
    const tab = tabs.get(this.tabId);
    const session = tab?.type === 'script' ? sqlScriptSessions.get(tab.sqlScriptId) : null;
    return getSqlReach(trees, catalogs, session?.currentCatalog) === 'local';
  }

  private async compare(left: string, right: string): Promise<Comparison> {
    const missing = (from: string, other: string) =>
      `(SELECT count(*) FROM ((SELECT * FROM (${from}\n)) EXCEPT ALL (SELECT * FROM (${other}\n))))`;
    try {
      const rows = await this.query(
        `SELECT ${missing(left, right)} + ${missing(right, left)} AS n`,
        MAX_COMPARE_MS,
      );
      if (!rows) return 'unknown';
      return Number(rows[0].n) === 0 ? 'same' : 'different';
    } catch {
      // Too much data, or a type that cannot be compared.
      return 'unknown';
    }
  }

  async convert(source: string): Promise<PrqlConversion> {
    const sql = source.trim().replace(/;\s*$/, '');
    const statement = await this.parse(sql);
    const functions = await this.query(
      "SELECT DISTINCT function_name FROM duckdb_functions() WHERE function_type = 'aggregate'",
    );
    const aggregates = new Set([
      'count_star',
      ...(functions ?? []).map((row) => String(row.function_name)),
    ]);
    const columnsByTable = await this.findColumns(statement);

    const write = async (isStrict: boolean) => {
      const conversion = convertSqlTree(structuredClone(statement), {
        aggregates,
        columnsByTable,
        isStrict,
      });
      const parts: string[] = [];
      for (const { node } of conversion.rawParts) {
        const json = quoteSqlText(writeSqlTree(wrapRawPart(node)));
        const rows = await this.query(`SELECT json_deserialize_sql(${json}::JSON) AS s`);
        parts.push(unwrapRawSql(node, String(rows?.[0]?.s)));
      }
      const prql = fillRawParts(conversion, parts);
      const compiled = await compilePrql(prql);
      return compiled.ok
        ? { prql, hasNewNames: conversion.hasNewNames, sql: compiled.output }
        : null;
    };

    // The nicer text first. It only counts if it gives the same rows.
    const canCompare = await this.mayRun(sql).catch(() => false);
    const nice = canCompare ? await write(false) : null;
    // The compiler wrote this one, so it needs a check of its own.
    const mayRunToo = (written: string) => this.mayRun(written).catch(() => false);
    if (nice && (await mayRunToo(nice.sql)) && (await this.compare(sql, nice.sql)) === 'same') {
      return { ...nice, isVerified: true };
    }

    const strict = await write(true);
    if (!strict) throw new Error('PRQL cannot express this query.');
    if (canCompare && !(await mayRunToo(strict.sql))) {
      throw new Error('The PRQL query would do more than the SQL query.');
    }
    const comparison = canCompare ? await this.compare(sql, strict.sql) : 'unknown';
    // `random()` and a LIMIT without an order give other rows each time.
    if (comparison === 'different' && (await this.compare(sql, sql)) === 'same') {
      throw new Error('The PRQL query would give other rows than the SQL query.');
    }
    return { ...strict, isVerified: comparison === 'same' };
  }
}

/** Opens a new PRQL query that does the same as the SQL, which stays as it is. */
export async function convertScriptToPrql(
  pool: AsyncDuckDBConnectionPool,
  scriptId: SQLScriptId,
  /** A part of the script. */
  text?: string,
): Promise<void> {
  const script = useAppStore.getState().sqlScripts.get(scriptId);
  if (!script) return;
  const source = text ?? script.content;
  if (!source.trim()) {
    showAlert({ title: 'Nothing to convert', message: 'This query is empty.' });
    return;
  }

  // The names in the query depend on the database and schema of its tab.
  const tab = getOrCreateTabFromScript(scriptId, true);
  try {
    const { prql, hasNewNames, isVerified } = await new SqlToPrql(
      pool,
      tab.id,
      !script.isForeign,
    ).convert(source);
    const content = `${[...getSqlComments(source), prql].join('\n')}\n`;
    const created = createSQLScript(script.name, content, 'prql', script.isForeign);
    const session = useAppStore.getState().sqlScriptSessions.get(scriptId);
    if (session) setScriptSession(created.id, { ...session, scriptId: created.id });
    getOrCreateTabFromScript(created.id, true);

    const names = hasNewNames ? ' Columns without a name got one.' : '';
    if (isVerified) {
      showSuccess({
        title: 'Converted to PRQL',
        message: `Both queries return the same rows.${names}`,
      });
    } else {
      showWarning({
        title: 'Converted to PRQL',
        message: `The results were not compared, so have a look at them.${names}`,
      });
    }
  } catch (error) {
    showError({
      title: 'Could not convert to PRQL',
      message:
        error instanceof UnsupportedSqlError
          ? `${error.message}. The SQL query stays as it is.`
          : getErrorMessage(error),
    });
  }
}
