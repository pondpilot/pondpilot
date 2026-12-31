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

/**
 * Whether a query may read over the network, which can be slow and cost money.
 * It rather says yes once too often: a column with the name of a catalog counts.
 */
export function mayReadRemoteData(
  sql: string,
  remoteCatalogs: Set<string>,
  currentCatalog?: string | null,
): boolean {
  if (currentCatalog && remoteCatalogs.has(currentCatalog.toLowerCase())) return true;
  if (/\b(?:https?|s3|gcs?|r2|azure|az|abfss?|hf|md):/i.test(sql)) return true;
  const text = sql.toLowerCase();
  for (const name of remoteCatalogs) {
    if (text.includes(`"${name}".`)) return true;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![\\w"])${escaped}\\.`).test(text)) return true;
  }
  return false;
}
