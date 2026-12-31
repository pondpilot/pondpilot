import { describe, expect, it } from '@jest/globals';
import type { AnyDataSource } from '@models/data-source';
import { getRemoteCatalogs, mayReadRemoteData } from '@utils/prql/remote';
import { getCountedSteps, getRowCountLabel } from '@utils/prql/row-counts';

describe('PRQL row counts', () => {
  const source =
    'from orders\nderive {a = 1}\nfilter a > 1\njoin c=customers (==id)\nsort a\nderive {b = s"unnest(c)"}';
  const steps = getCountedSteps(source);

  it('counts only behind steps that can change the number of rows', () => {
    expect(steps.filter((step) => step.changesRows).map((step) => step.step.name)).toEqual([
      'from',
      'filter',
      'join',
      'derive',
    ]);
  });

  it('says how the number changes', () => {
    expect(getRowCountLabel(steps[0], 1204, null)).toEqual({
      text: '1,204 rows',
      isGrowing: false,
    });
    expect(getRowCountLabel(steps[2], 1, 1204)?.text).toBe('1,204 → 1 row');
    expect(getRowCountLabel(steps[2], 1204, 1204)).toBeNull();
    expect(getRowCountLabel(steps[3], 3612, 1204)).toEqual({
      text: '1,204 → 3,612 rows',
      isGrowing: true,
    });
  });
});

describe('remote data', () => {
  const catalogs = getRemoteCatalogs(
    [
      { type: 'remote-db', dbName: 'Sales' },
      { type: 'iceberg-catalog', catalogAlias: 'lake house' },
      { type: 'attached-db', dbName: 'local' },
    ] as unknown as AnyDataSource[],
    ['pondpilot', 'md:warehouse'],
  );

  it.each([
    'SELECT * FROM sales.main.orders',
    'SELECT * FROM "lake house".main.orders',
    'SELECT * FROM warehouse.main.t',
    "SELECT * FROM 'https://example.org/a.parquet'",
    'SELECT * FROM "s3://bucket/a.parquet"',
  ])('finds it in %j', (sql) => expect(mayReadRemoteData(sql, catalogs)).toBe(true));

  it.each(['SELECT * FROM orders', 'SELECT * FROM local.main.sales', 'SELECT presales.a FROM t'])(
    'does not find it in %j',
    (sql) => expect(mayReadRemoteData(sql, catalogs)).toBe(false),
  );

  it('counts the current catalog of the tab', () => {
    expect(mayReadRemoteData('SELECT * FROM orders', catalogs, 'sales')).toBe(true);
  });
});
