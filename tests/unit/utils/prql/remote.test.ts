import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';
import type { AnyDataSource } from '@models/data-source';
import { getRemoteCatalogs, getRemoteViews, readsRemoteData } from '@utils/prql/remote';

// What `json_serialize_sql` of DuckDB 1.5.2 returned for each query.
const queries = JSON.parse(readFileSync(join(__dirname, 'remote.fixture.json'), 'utf8')) as {
  sql: string;
  isRemote: boolean;
  tree: unknown;
}[];

const catalogs = getRemoteCatalogs(
  [
    { type: 'remote-db', dbName: 'Sales' },
    { type: 'iceberg-catalog', catalogAlias: 'lake house' },
    { type: 'attached-db', dbName: 'local' },
  ] as unknown as AnyDataSource[],
  ['pondpilot', 'md:warehouse'],
);

describe('remote data', () => {
  it.each(queries.map(({ sql, isRemote, tree }) => [sql, isRemote, tree] as const))(
    '%j is remote: %j',
    (_, isRemote, tree) => {
      expect(readsRemoteData(tree, catalogs, new Set(['web']))).toBe(isRemote);
    },
  );

  it('counts the current catalog of the tab', () => {
    const { tree } = queries.find(({ sql }) => sql === 'SELECT * FROM orders')!;
    expect(readsRemoteData(tree, catalogs, new Set(), 'sales')).toBe(true);
  });

  it('finds views that read it, also through other views', () => {
    const views = getRemoteViews(
      [
        { name: 'summary', sql: 'CREATE VIEW summary AS SELECT count(*) FROM Web;' },
        { name: 'Web', sql: "CREATE VIEW Web AS SELECT * FROM 'https://example.org/a.csv';" },
        { name: 'sold', sql: 'CREATE VIEW sold AS SELECT * FROM "sales".main.orders;' },
        { name: 'files', sql: "CREATE VIEW files AS SELECT * FROM read_csv('a.csv');" },
        { name: 'websites', sql: 'CREATE VIEW websites AS SELECT * FROM presales;' },
      ],
      catalogs,
    );
    expect([...views].sort()).toEqual(['sold', 'summary', 'web']);
  });
});
