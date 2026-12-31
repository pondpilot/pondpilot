/**
 * Decides which queries may run while somebody writes them. PRQL can contain
 * any SQL, and a script can come from a shared link, so this is a security
 * boundary. It relies on DuckDB: `json_serialize_sql` only accepts statements
 * that read, and returns every function and table that they name.
 */
import { isSafeFunction, isSafeOption } from './safe-functions';
import { isKnownSqlTree, toKnownSqlTree } from './sql-tree';

type SqlTreeNode = Record<string, unknown>;

/** Newer versions of DuckDB also serialize a WITH that writes, as such a node. */
const WRITING_NODE = /^(?:INSERT|UPDATE|DELETE|MERGE|COPY)_QUERY_NODE$|^STATEMENT_NODE$/;

/** The statement in what `json_serialize_sql` returns, if there is one that only reads. */
export function parseSqlTree(json: string): SqlTreeNode | null {
  let statement: SqlTreeNode;
  try {
    const { error, statements } = JSON.parse(json) ?? {};
    if (error !== false || statements?.length !== 1) return null;
    statement = toKnownSqlTree(statements[0]);
  } catch {
    return null;
  }
  if (!isKnownSqlTree(statement)) return null;
  let writes = false;
  walkSqlTree(statement, ({ type }) => {
    writes ||= typeof type === 'string' && WRITING_NODE.test(type);
  });
  return writes ? null : statement;
}

/** Calls `visit` for each node. Constants keep their text in `value`, so that is no node. */
export function walkSqlTree(value: unknown, visit: (node: SqlTreeNode) => void): void {
  if (Array.isArray(value)) {
    value.forEach((item) => walkSqlTree(item, visit));
  } else if (value && typeof value === 'object') {
    visit(value as SqlTreeNode);
    Object.values(value).forEach((item) => walkSqlTree(item, visit));
  }
}

/** What a query uses, as it is written. */
export type SqlNames = {
  functions: Set<string>;
  tableFunctions: Set<string>;
  tables: Set<string>;
  /** Of table functions, as in `read_csv('a.csv', header = true)`. */
  options: Set<string>;
};

function findOption(argument: SqlTreeNode): string | null {
  if (argument.alias) return String(argument.alias);
  const left = argument.left as SqlTreeNode | undefined;
  return argument.class === 'COMPARISON' && Array.isArray(left?.column_names)
    ? left.column_names.join('.')
    : null;
}

export function findSqlNames(tree: unknown): SqlNames {
  const names: SqlNames = {
    functions: new Set(),
    tableFunctions: new Set(),
    tables: new Set(),
    options: new Set(),
  };
  const calls = new Set<unknown>();
  walkSqlTree(tree, (node) => {
    if (node.type === 'TABLE_FUNCTION') {
      calls.add(node.function);
      const { children } = node.function as { children?: SqlTreeNode[] };
      for (const option of children?.map(findOption) ?? []) if (option) names.options.add(option);
    }
    if (node.type === 'BASE_TABLE') names.tables.add(String(node.table_name));
    if (typeof node.function_name === 'string' && node.function_name) {
      (calls.has(node) ? names.tableFunctions : names.functions).add(node.function_name);
    }
  });
  return names;
}

export const quoteSqlText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

const VIEW_NAME = '(?:(?:"(?:[^"]|"")*"|[^\\s".(]+)\\.?)+';
const VIEW_COLUMNS = '(?:\\((?:"(?:[^"]|"")*"|[^")])*\\))?';
const VIEW_START = `^CREATE (?:TEMP )?VIEW ${VIEW_NAME}\\s*${VIEW_COLUMNS} AS `;

/**
 * Finds what runs SQL of its own under these names: macros, views, and tables
 * with calculated columns. That SQL comes back as `json_serialize_sql` writes
 * it. A name can exist several times. DuckDB compares the names, as JavaScript
 * has another idea of some lower case letters.
 */
export function getDefinitionsQuery(names: Iterable<string>): string {
  const list = [...names].map(quoteSqlText).join(', ');
  return `WITH wanted AS (SELECT unnest([${list}]) AS name)
SELECT wanted.name AS name, 'macro' AS kind, json_serialize_sql(
  CASE function_type WHEN 'macro' THEN 'SELECT ' ELSE '' END || macro_definition)::VARCHAR AS tree
FROM duckdb_functions() JOIN wanted ON lower(function_name) = lower(wanted.name)
WHERE NOT internal AND function_type IN ('macro', 'table_macro')
UNION ALL
SELECT wanted.name, 'builtin', NULL
FROM duckdb_functions() JOIN wanted ON lower(function_name) = lower(wanted.name)
WHERE internal GROUP BY ALL
UNION ALL
SELECT wanted.name, 'view', json_serialize_sql(
  regexp_replace(sql, ${quoteSqlText(VIEW_START)}, ''))::VARCHAR
FROM duckdb_views() JOIN wanted ON lower(view_name) = lower(wanted.name) WHERE NOT internal
UNION ALL
SELECT wanted.name, 'column', json_serialize_sql('SELECT ' || column_default)::VARCHAR
FROM duckdb_columns() AS c JOIN wanted ON lower(c.table_name) = lower(wanted.name)
JOIN duckdb_tables() AS t ON t.table_oid = c.table_oid AND t.database_oid = c.database_oid
WHERE column_default IS NOT NULL AND t.sql ILIKE '%GENERATED ALWAYS AS%'`;
}

/** The first thing in a query that may do more than return a value. */
export function findUnsafeCall(tree: unknown, macros: Set<string>): string | null {
  const { functions, tableFunctions, options } = findSqlNames(tree);
  const isUnsafe = (isTable: boolean) => (name: string) =>
    !macros.has(name) && !isSafeFunction(name.toLowerCase(), isTable);
  return (
    [...functions].find(isUnsafe(false)) ??
    [...tableFunctions].find(isUnsafe(true)) ??
    [...options].find((name) => !isSafeOption(name)) ??
    null
  );
}

const WRITE_WORDS =
  /\b(insert|update|delete|merge|copy|create|drop|alter|truncate|attach|detach|install|load|call|pragma|set|reset|export|import|vacuum|checkpoint|execute)\b/i;

/**
 * A stricter check for when DuckDB cannot say, because its `json` extension has
 * to be downloaded first. It also refuses queries that only mention a word.
 */
export const looksLikeRead = (sql: string): boolean =>
  /^\s*(select|with|from)\b/i.test(sql) && !sql.includes(';') && !WRITE_WORDS.test(sql);
