import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';
import type { AnyDataSource } from '@models/data-source';
import { findRemoteDatabases, getRemoteCatalogs, getSqlReach, SqlReach } from '@utils/prql/remote';
import { parseSqlTree } from '@utils/prql/safety';

// What `json_serialize_sql` of DuckDB 2.0.1 returned for each query.
const queries = JSON.parse(readFileSync(join(__dirname, 'remote.fixture.json'), 'utf8')) as {
  sql: string;
  reach: SqlReach;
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

const reach = (sql: string, currentCatalog?: string) =>
  getSqlReach(
    [parseSqlTree(JSON.stringify(queries.find((query) => query.sql === sql)!.tree))],
    catalogs,
    currentCatalog,
  );

describe('remote data', () => {
  it.each(queries.map(({ sql, reach: expected }) => [sql, expected] as const))(
    '%j is %s',
    (sql, expected) => expect(reach(sql)).toBe(expected),
  );

  it('knows databases that the app did not attach', () => {
    const database = (name: string, type: string, path: string | null) => ({ name, type, path });
    const remote = findRemoteDatabases([
      database('memory', 'duckdb', null),
      database('pondpilot', 'duckdb', '__pondpilot__/pondpilot.db'),
      database('mine', 'duckdb', 'opfs://mine.duckdb'),
      // A shared database, which MotherDuck attaches by itself.
      database('Sample_data', 'motherduck', '_share/sample_data/23b0d623'),
      database('web', 'duckdb', 'https://example.com/a.duckdb'),
      database('bucket', 'duckdb', 's3://bucket/a.duckdb'),
      database('crm', 'postgres', 'host=localhost'),
    ]);
    expect([...remote]).toEqual(['sample_data', 'web', 'bucket', 'crm']);
  });

  it('counts the current catalog of the tab', () => {
    expect(reach('SELECT * FROM orders', 'sales')).toBe('remote');
  });
});
