/**
 * Decides which queries may run while somebody writes them. PRQL can contain
 * any SQL, and a script can come from a shared link, so this is a security
 * boundary. It relies on DuckDB: `json_serialize_sql` only accepts statements
 * that read, and returns every function and table that they name.
 */
import { isSafeFunction } from './safe-functions';

type SqlTreeNode = Record<string, unknown>;

/** The statement in what `json_serialize_sql` returns, if there is one that reads. */
export function parseSqlTree(json: string): SqlTreeNode | null {
  try {
    const { error, statements } = JSON.parse(json) ?? {};
    return error === false && statements?.length === 1 ? statements[0] : null;
  } catch {
    return null;
  }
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

/** Lower case names of what a query uses. */
export type SqlNames = { functions: Set<string>; tableFunctions: Set<string>; tables: Set<string> };

export function findSqlNames(tree: unknown): SqlNames {
  const names: SqlNames = { functions: new Set(), tableFunctions: new Set(), tables: new Set() };
  const calls = new Set<unknown>();
  walkSqlTree(tree, (node) => {
    if (node.type === 'TABLE_FUNCTION') calls.add(node.function);
    if (node.type === 'BASE_TABLE') names.tables.add(String(node.table_name).toLowerCase());
    if (typeof node.function_name === 'string' && node.function_name) {
      const list = calls.has(node) ? names.tableFunctions : names.functions;
      list.add(node.function_name.toLowerCase());
    }
  });
  return names;
}

export const quoteSqlText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

const VIEW_NAME = '(?:(?:"(?:[^"]|"")*"|[^\\s".(]+)\\.?)+';
const VIEW_COLUMNS = '(?:\\((?:"(?:[^"]|"")*"|[^")])*\\))?';
const VIEW_START = `^CREATE (?:TEMP )?VIEW ${VIEW_NAME}\\s*${VIEW_COLUMNS} AS `;

/**
 * Finds the macros and views with these names. They run SQL of their own, which
 * comes back as `json_serialize_sql` writes it. A name can exist several times.
 */
export function getDefinitionsQuery(names: Iterable<string>): string {
  const list = [...names].map(quoteSqlText).join(', ');
  return `SELECT lower(function_name) AS name, true AS is_macro, json_serialize_sql(
  CASE function_type WHEN 'macro' THEN 'SELECT ' ELSE '' END || macro_definition)::VARCHAR AS tree
FROM duckdb_functions()
WHERE NOT internal AND function_type IN ('macro', 'table_macro') AND lower(function_name) IN (${list})
UNION ALL
SELECT lower(view_name), false, json_serialize_sql(
  regexp_replace(sql, ${quoteSqlText(VIEW_START)}, ''))::VARCHAR
FROM duckdb_views() WHERE NOT internal AND lower(view_name) IN (${list})`;
}

/** The first function of a query that may do more than return a value. */
export function findUnsafeFunction(tree: unknown, macros: Set<string>): string | null {
  const { functions, tableFunctions } = findSqlNames(tree);
  const isUnsafe = (isTable: boolean) => (name: string) =>
    !macros.has(name) && !isSafeFunction(name, isTable);
  return [...functions].find(isUnsafe(false)) ?? [...tableFunctions].find(isUnsafe(true)) ?? null;
}

const WRITE_WORDS =
  /\b(insert|update|delete|merge|copy|create|drop|alter|truncate|attach|detach|install|load|call|pragma|set|reset|export|import|vacuum|checkpoint|execute)\b/i;

/**
 * A stricter check for when DuckDB cannot say, because its `json` extension has
 * to be downloaded first. It also refuses queries that only mention a word.
 */
export const looksLikeRead = (sql: string): boolean =>
  /^\s*(select|with|from)\b/i.test(sql) && !sql.includes(';') && !WRITE_WORDS.test(sql);
