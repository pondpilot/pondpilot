import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { getDataVersion } from '@utils/data-version';
import { AttachedDatabase, DATABASES_QUERY, findRemoteDatabases } from '@utils/prql/remote';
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
  /** All databases that are not on this computer, also those that the query does not use. */
  remoteDatabases: Set<string>;
};

type Definition = { name: string; kind: string; tree: string | null };

/**
 * Looks at everything that a query would do. This is stricter than `checkIsRead`,
 * as a function can change something in a query that reads. It remembers macros
 * and views until a script may have changed them.
 */
export class SqlInspector {
  private definitions = new Map<string, Definition[]>();
  private version = getDataVersion();

  constructor(private readonly pool: AsyncDuckDBConnectionPool) {}

  private async findDefinitions(tree: unknown): Promise<Definition[]> {
    const { functions, tableFunctions, tables } = findSqlNames(tree);
    const names = [...new Set([...functions, ...tableFunctions, ...tables])];
    const unknown = names.filter((name) => !this.definitions.has(name));
    if (unknown.length > 0) {
      const rows: Definition[] = (await this.pool.query(getDefinitionsQuery(unknown)))
        .toArray()
        .map(({ name, kind, tree: definition }) => ({ name, kind, tree: definition }));
      for (const name of unknown) {
        this.definitions.set(
          name,
          rows.filter((row) => row.name === name),
        );
      }
    }
    return names.flatMap((name) => this.definitions.get(name)!);
  }

  /** Throws if DuckDB cannot say. */
  async inspect(sql: string): Promise<SqlInspection> {
    if (this.version !== getDataVersion()) {
      this.definitions = new Map();
      this.version = getDataVersion();
    }
    const tree = parseSqlTree(await serialize(this.pool, sql));
    if (!tree) return { isSafe: false, trees: [], remoteDatabases: new Set() };
    const databases: AttachedDatabase[] = (await this.pool.query(DATABASES_QUERY)).toArray();
    const remoteDatabases = findRemoteDatabases(databases);

    const trees: unknown[] = [tree];
    const macros = new Set<string>();
    const seen = new Set<string | null>();
    // The list grows while macros and views name others.
    for (const current of trees) {
      const rows = await this.findDefinitions(current);
      const builtins = new Set(
        rows.filter(({ kind }) => kind === 'builtin').map(({ name }) => name),
      );
      for (const row of rows.filter(({ kind }) => kind !== 'builtin')) {
        // With the same name, nobody knows which of the two a call means.
        if (row.kind === 'macro' && builtins.has(row.name))
          return { isSafe: false, trees, remoteDatabases };
        if (row.kind === 'macro') macros.add(row.name);
        if (!seen.has(row.tree)) {
          seen.add(row.tree);
          const definition = parseSqlTree(String(row.tree));
          // DuckDB cannot write down every query, for example no PIVOT.
          if (!definition) return { isSafe: false, trees, remoteDatabases };
          trees.push(definition);
        }
      }
    }
    const isSafe = trees.every((part) => findUnsafeCall(part, macros) === null);
    return { isSafe, trees, remoteDatabases };
  }
}

export const inspectSql = (pool: AsyncDuckDBConnectionPool, sql: string): Promise<SqlInspection> =>
  new SqlInspector(pool).inspect(sql);
