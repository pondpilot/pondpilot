/**
 * Decides which queries may run while somebody writes them. PRQL can contain
 * any SQL, and a script can come from a shared link, so this is a security
 * boundary. It relies on DuckDB: `json_serialize_sql` only accepts statements
 * that read, and returns every function that they call.
 */

/** Nodes of the tree have many shapes. Only a few fields matter here. */
type SqlTree = {
  error: boolean;
  statements?: { node: unknown }[];
};

export type DuckDBFunctionInfo = {
  name: string;
  type: string;
  hasSideEffects: boolean | null;
  /** The body of a macro, which can call anything that a query can. */
  definition: string | null;
};

/** Only the result differs from call to call. */
const SAFE_VOLATILE_FUNCTIONS = new Set([
  ...['random', 'uuid', 'uuidv4', 'uuidv7', 'gen_random_uuid', 'stats', 'error'],
  ...['current_query', 'current_connection_id', 'current_query_id', 'current_transaction_id'],
]);

/** DuckDB does not say which table functions only read, so this list does. */
const SAFE_TABLE_FUNCTIONS = new Set([
  ...['generate_series', 'range', 'unnest', 'repeat', 'repeat_row', 'glob', 'json_each'],
  ...['json_tree', 'read_blob', 'read_text', 'read_csv', 'read_csv_auto', 'sniff_csv'],
  ...['read_json', 'read_json_auto', 'read_json_objects', 'read_json_objects_auto'],
  ...['read_ndjson', 'read_ndjson_auto', 'read_ndjson_objects', 'read_parquet', 'parquet_scan'],
  ...['parquet_schema', 'parquet_metadata', 'parquet_file_metadata', 'parquet_kv_metadata'],
  ...['read_xlsx', 'read_stat', 'read_avro', 'read_duckdb', 'seq_scan', 'duckdb_columns'],
  ...['duckdb_constraints', 'duckdb_databases', 'duckdb_extensions', 'duckdb_functions'],
  ...['duckdb_indexes', 'duckdb_keywords', 'duckdb_schemas', 'duckdb_settings', 'duckdb_tables'],
  ...['duckdb_types', 'duckdb_views', 'pragma_table_info', 'pragma_version', 'summary'],
  ...['histogram', 'histogram_values', 'iceberg_scan', 'iceberg_metadata', 'iceberg_snapshots'],
]);

export const DUCKDB_FUNCTIONS_QUERY =
  'SELECT DISTINCT function_name, function_type, has_side_effects, macro_definition FROM duckdb_functions()';

/** The names of functions that a query may call by itself. */
export function getSafeFunctions(functions: DuckDBFunctionInfo[]): Set<string> {
  const isSafe = ({ name, type, hasSideEffects }: DuckDBFunctionInfo) =>
    SAFE_VOLATILE_FUNCTIONS.has(name) ||
    ((type === 'scalar' || type === 'aggregate') && hasSideEffects === false) ||
    (type !== 'scalar' && type !== 'aggregate' && SAFE_TABLE_FUNCTIONS.has(name));

  const isMacro = ({ type }: DuckDBFunctionInfo) => type === 'macro' || type === 'table_macro';
  const others = functions.filter((info) => !isMacro(info));
  const safe = new Set(others.filter(isSafe).map(({ name }) => name.toLowerCase()));
  // One name can have several versions, and all of them have to be safe.
  for (const info of others) if (!isSafe(info)) safe.delete(info.name.toLowerCase());

  const unsafe = new Set(
    others.map(({ name }) => name.toLowerCase()).filter((name) => !safe.has(name)),
  );
  const macros = functions.filter(isMacro);
  const isMacroSafe = ({ definition }: DuckDBFunctionInfo) =>
    definition !== null &&
    !(definition.toLowerCase().match(/[\p{L}_][\p{L}\p{N}_]*(?="?\s*\()/gu) ?? []).some((name) =>
      unsafe.has(name),
    );
  for (const macro of macros) if (isMacroSafe(macro)) safe.add(macro.name.toLowerCase());
  for (const macro of macros) if (!isMacroSafe(macro)) safe.delete(macro.name.toLowerCase());
  return safe;
}

/** Functions that the parser puts into the tree under names of its own. */
const PARSER_FUNCTIONS = new Set(['count_star', 'operator', 'list_value', 'struct_pack']);

export type PrqlSafety =
  | { isSafe: true }
  /** `functionName` is set if only a function speaks against it. */
  | { isSafe: false; reason: string; functionName?: string };

/**
 * `json` is what `json_serialize_sql` returns for the whole text. Without the
 * functions it only checks that there is one statement, and that it reads.
 */
export function checkSqlSafety(json: string, safeFunctions?: Set<string>): PrqlSafety {
  let tree: SqlTree;
  try {
    tree = JSON.parse(json) ?? {};
  } catch {
    return { isSafe: false, reason: 'DuckDB could not read it' };
  }
  if (tree.error !== false || tree.statements?.length !== 1) {
    return { isSafe: false, reason: 'it does more than read data' };
  }

  if (!safeFunctions) return { isSafe: true };

  let forbidden: string | null = null;
  const visit = (value: unknown): void => {
    if (forbidden || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as Record<string, unknown>;
    const name = node.function_name;
    if (typeof name === 'string' && name) {
      const key = name.toLowerCase();
      // Constants keep their text in `value`, so this is always a call.
      if (!safeFunctions.has(key) && !PARSER_FUNCTIONS.has(key)) {
        forbidden = name;
        return;
      }
    }
    Object.values(node).forEach(visit);
  };
  visit(tree.statements);

  return forbidden === null
    ? { isSafe: true }
    : {
        isSafe: false,
        reason: `it calls ${forbidden}, which could do more than read`,
        functionName: forbidden,
      };
}

const WRITE_WORDS =
  /\b(insert|update|delete|merge|copy|create|drop|alter|truncate|attach|detach|install|load|call|pragma|set|reset|export|import|vacuum|checkpoint|execute)\b/i;

/**
 * A stricter check for when DuckDB cannot say, because its `json` extension has
 * to be downloaded first. It also refuses queries that only mention a word.
 */
export const looksLikeRead = (sql: string): boolean =>
  /^\s*(select|with|from)\b/i.test(sql) && !sql.includes(';') && !WRITE_WORDS.test(sql);

export const quoteSqlText = (text: string): string => `'${text.replaceAll("'", "''")}'`;
