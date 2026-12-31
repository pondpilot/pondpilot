import type { AnyDataSource } from '@models/data-source';
import { parseMotherDuckDbKey } from '@utils/data-source';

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

const REMOTE_URL = /\b(?:https?|s3[an]?|gc?s|r2|azure|az|abfss?|hf|md|quack):/i;

/** Whether the text of a view names something remote. It says yes once too often. */
function mentionsRemoteData(sql: string, catalogs: Set<string>, views: Set<string>): boolean {
  if (REMOTE_URL.test(sql)) return true;
  const text = sql.toLowerCase();
  const isMentioned = (name: string, suffix: string) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}${suffix}`, 'u').test(text);
  };
  return (
    [...catalogs].some((name) => isMentioned(name, '"?\\.')) ||
    [...views].some((name) => isMentioned(name, '(?![\\p{L}\\p{N}_])'))
  );
}

/** The names of local views that read something remote, also through other views. */
export function getRemoteViews(
  views: { name: string; sql: string }[],
  remoteCatalogs: Set<string>,
): Set<string> {
  const remote = new Set<string>();
  let size = -1;
  while (size !== remote.size) {
    size = remote.size;
    for (const { name, sql } of views) {
      const body = sql.replace(/^[\s\S]*?\sAS\s/i, '');
      if (mentionsRemoteData(body, remoteCatalogs, remote)) remote.add(name.toLowerCase());
    }
  }
  return remote;
}

/** Table functions that make rows up, or take them from values. */
const LOCAL_FUNCTIONS = /^(?:range|generate_series|unnest|repeat|repeat_row|json_each|json_tree)$/i;

/** Whether an argument is more than a constant, a list of them, or an option. */
function isComputed(argument: unknown): boolean {
  const node = argument as Record<string, unknown>;
  switch (node.class) {
    case 'CONSTANT':
      return false;
    case 'CAST':
      return isComputed(node.child);
    case 'COMPARISON':
      return isComputed(node.right);
    case 'FUNCTION':
      return (
        !['list_value', 'struct_pack'].includes(String(node.function_name)) ||
        !Array.isArray(node.children) ||
        node.children.some(isComputed)
      );
    default:
      return true;
  }
}

/** A file name can be put together from parts, and any part of a URL can carry data. */
function mayReadUrl(call: unknown): boolean {
  if (REMOTE_URL.test(JSON.stringify(call))) return true;
  const { function_name: name, children } = call as Record<string, unknown>;
  if (LOCAL_FUNCTIONS.test(String(name))) return false;
  return !Array.isArray(children) || children.some(isComputed);
}

/**
 * Whether a query reads over the network, which can be slow and cost money.
 * `tree` is what `json_serialize_sql` returned for it.
 */
export function readsRemoteData(
  tree: unknown,
  remoteCatalogs: Set<string>,
  remoteViews: Set<string>,
  currentCatalog?: string | null,
): boolean {
  if (currentCatalog && remoteCatalogs.has(currentCatalog.toLowerCase())) return true;

  const isRemote = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(isRemote);
    const node = value as Record<string, unknown>;
    if (node.type === 'BASE_TABLE') {
      const table = String(node.table_name);
      return (
        REMOTE_URL.test(table) ||
        remoteViews.has(table.toLowerCase()) ||
        // With two parts, the first one can be a catalog or a schema.
        [node.catalog_name, node.schema_name].some((name) =>
          remoteCatalogs.has(String(name).toLowerCase()),
        )
      );
    }
    if (node.type === 'TABLE_FUNCTION' && mayReadUrl(node.function)) return true;
    return Object.values(node).some(isRemote);
  };
  return isRemote(tree);
}
