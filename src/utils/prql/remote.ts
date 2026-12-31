import type { AnyDataSource } from '@models/data-source';
import { parseMotherDuckDbKey } from '@utils/data-source';

import { walkSqlTree } from './safety';
import { isPlainConstant } from './sql-tree';

const REMOTE_TYPES = new Set<AnyDataSource['type']>([
  'remote-db',
  'iceberg-catalog',
  'ducklake-catalog',
  'quack',
  'motherduck',
]);

/**
 * The catalogs that are not on this computer. MotherDuck has one connection for
 * many databases, which only the metadata knows.
 */
export function getRemoteCatalogs(
  dataSources: Iterable<AnyDataSource>,
  metadataKeys: Iterable<string>,
): Set<string> {
  const names = new Set<string>();
  for (const key of metadataKeys) {
    const name = parseMotherDuckDbKey(key);
    if (name) names.add(name.toLowerCase());
  }
  for (const source of dataSources) {
    if (REMOTE_TYPES.has(source.type)) {
      if ('dbName' in source) names.add(source.dbName.toLowerCase());
      if ('catalogAlias' in source) names.add(source.catalogAlias.toLowerCase());
    }
  }
  return names;
}

/** Any scheme but the ones for files in the browser, and the short ones of extensions. */
const REMOTE_URL = /\b(?!(?:opfs|file|blob):)[a-z][a-z0-9+.-]*:\/\/|\b(?:md|motherduck|quack):/i;

/** What DuckDB has attached now. */
export const DATABASES_QUERY =
  'SELECT database_name AS name, type, path FROM duckdb_databases() WHERE NOT internal';

export type AttachedDatabase = { name: string; type: string; path: string | null };

/**
 * The same from DuckDB itself. MotherDuck attaches shared databases on its own, and
 * a script can attach anything, so the app does not know them all.
 */
export const findRemoteDatabases = (databases: AttachedDatabase[]): Set<string> =>
  new Set(
    databases
      .filter(({ type, path }) => type !== 'duckdb' || REMOTE_URL.test(path ?? ''))
      .map(({ name }) => name.toLowerCase()),
  );

/**
 * How far a query goes. `computed` means that nobody can tell from the text
 * where it goes, or what it sends there: a file name comes from a calculation,
 * or an address has settings for DuckDB.
 */
export type SqlReach = 'local' | 'remote' | 'computed';

/** Table functions that make rows up, or take them from values. */
const LOCAL_FUNCTIONS = /^(?:range|generate_series|unnest|repeat|repeat_row|json_each|json_tree)$/i;

/** Whether an argument is more than a constant or a list of them. */
function isComputed(argument: Record<string, unknown>): boolean {
  if (argument.class === 'CONSTANT') return !isPlainConstant(argument);
  const { children } = argument;
  return (
    argument.class !== 'FUNCTION' ||
    !['list_value', 'struct_pack'].includes(String(argument.function_name)) ||
    !Array.isArray(children) ||
    children.some(isComputed)
  );
}

/** `header = true` or `header := true`. The parser writes `true` as a cast. */
function isOption(argument: Record<string, unknown>): boolean {
  if (argument.class !== 'COMPARISON' && !argument.alias) return false;
  const value = (argument.alias ? argument : (argument.right ?? {})) as Record<string, unknown>;
  return !isComputed(value.class === 'CAST' ? (value.child as Record<string, unknown>) : value);
}

/**
 * Where a file name goes. DuckDB takes settings from what follows a `?` in the
 * address of a storage, for example another server, which would then get the
 * credentials of the user. Those names can be written in many ways, so every
 * `?` in such an address counts.
 */
function getNameReach(name: string): SqlReach {
  if (!REMOTE_URL.test(name)) return 'local';
  const isWeb = /^\s*https?:\/\//i.test(name);
  return !isWeb && name.includes('?') ? 'computed' : 'remote';
}

const getFurthest = (reaches: SqlReach[]): SqlReach =>
  reaches.find((reach) => reach === 'computed') ??
  reaches.find((reach) => reach === 'remote') ??
  'local';

function getConstants(argument: Record<string, unknown>): string[] {
  const constants: string[] = [];
  walkSqlTree(argument, ({ class: kind, value }) => {
    if (kind === 'CONSTANT') constants.push(String((value as Record<string, unknown>)?.value));
  });
  return constants;
}

function getCallReach(call: Record<string, unknown>): SqlReach {
  if (LOCAL_FUNCTIONS.test(String(call.function_name))) return 'local';
  const children = (call.children ?? []) as Record<string, unknown>[];
  if (children.some((child) => !isOption(child) && isComputed(child))) return 'computed';
  // Iceberg finds its files, and maybe a catalog, by itself.
  if (/^iceberg_/i.test(String(call.function_name))) return 'remote';
  return getFurthest(children.flatMap(getConstants).map(getNameReach));
}

/**
 * Whether a query reads over the network, which can be slow and cost money.
 * `trees` has the query together with the views and macros that it uses.
 */
export function getSqlReach(
  trees: unknown[],
  remoteCatalogs: Set<string>,
  currentCatalog?: string | null,
): SqlReach {
  let isRemote = !!currentCatalog && remoteCatalogs.has(currentCatalog.toLowerCase());
  let hasComputed = false;

  walkSqlTree(trees, (node) => {
    if (node.type === 'BASE_TABLE') {
      const parts = [node.catalog_name, node.schema_name, node.table_name].map(String);
      // DuckDB reads "https://example".csv as one name. With two parts, the
      // first one can be a catalog or a schema.
      const reach = getNameReach(parts.filter(Boolean).join('.'));
      hasComputed ||= reach === 'computed';
      isRemote ||=
        reach === 'remote' ||
        parts.slice(0, 2).some((name) => remoteCatalogs.has(name.toLowerCase()));
    } else if (node.type === 'TABLE_FUNCTION') {
      const reach = getCallReach(node.function as Record<string, unknown>);
      hasComputed ||= reach === 'computed';
      isRemote ||= reach === 'remote';
    }
  });
  return hasComputed ? 'computed' : isRemote ? 'remote' : 'local';
}
