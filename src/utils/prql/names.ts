/** Words of the grammar. Backticks turn them into names. */
const KEYWORDS = new Set([
  ...['case', 'enum', 'false', 'import', 'internal', 'into', 'let', 'module', 'null', 'true'],
  ...['type', 'func', 'prql'],
]);

/**
 * Names of the standard library. A column with one of these names is only found
 * with `this.` in front, not even with backticks. A table needs its schema.
 */
const LIBRARY = new Set([
  ...['add', 'all', 'and', 'any', 'append', 'array', 'as', 'average', 'bool', 'coalesce'],
  ...['concat_array', 'count', 'count_distinct', 'date', 'default_db', 'derive', 'div_f', 'div_i'],
  ...['aggregate', 'eq', 'filter', 'first', 'float', 'from', 'from_text', 'func', 'group', 'gt'],
  ...['gte', 'in', 'int', 'intersect', 'join', 'lag', 'last', 'lead', 'loop', 'lt', 'lte', 'math'],
  ...['max', 'min', 'mod', 'mul', 'ne', 'neg', 'not', 'or', 'prql', 'range', 'rank', 'rank_dense'],
  ...['read_csv', 'read_json', 'read_parquet', 'regex_search', 'relation', 'remove', 'row_number'],
  ...['scalar', 'select', 'sort', 'std', 'stddev', 'sub', 'sum', 'take', 'text', 'that', 'this'],
  ...['time', 'timestamp', 'transform', 'tuple_map', 'tuple_reduce', 'tuple_reverse'],
  ...['tuple_uniq', 'tuple_zip', 'window', '_append_by_name', '_eq', '_is_null'],
]);

const isPlainName = (name: string) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name);

/** A name that is new, or follows a table as in `o.name`. */
export const quotePrqlName = (name: string): string =>
  isPlainName(name) && !KEYWORDS.has(name) ? name : `\`${name.replaceAll('`', '')}\``;

/** PRQL cannot write a backtick. Without it, the name could be that of another column. */
export const canWritePrqlName = (name: string): boolean => !name.includes('`');

/** Whether PRQL takes the name for something of its own. */
export const isPrqlLibraryName = (name: string): boolean => LIBRARY.has(name);

/** A column without its table. */
export const quotePrqlColumn = (name: string): string =>
  LIBRARY.has(name) ? `this.${quotePrqlName(name)}` : quotePrqlName(name);
