import { describe, expect, it } from '@jest/globals';
import type { SchemaMetadata } from '@pondpilot/flowscope-core';
import {
  expectsPrqlValue,
  getPrqlCompletionContext,
  getPrqlCompletions,
  getSharedColumns,
  PrqlColumn,
} from '@utils/prql/completion';

const schema: SchemaMetadata = {
  defaultCatalog: 'pondpilot',
  defaultSchema: 'main',
  tables: [
    {
      catalog: 'pondpilot',
      schema: 'main',
      name: 'orders',
      columns: [
        { name: 'customer_id', dataType: 'INTEGER' },
        { name: 'net amount', dataType: 'DOUBLE' },
      ],
    },
    {
      catalog: 'shop',
      schema: 'main',
      name: 'customers',
      columns: [{ name: 'customer_id' }, { name: 'region' }],
    },
  ],
};

/** `¦` marks the cursor. */
const contextOf = (marked: string) =>
  getPrqlCompletionContext(marked.replace('¦', ''), marked.indexOf('¦'));

const suggest = (marked: string, columns: PrqlColumn[] = []) =>
  getPrqlCompletions(contextOf(marked), columns, schema);

const inserts = (marked: string, columns?: PrqlColumn[]) =>
  suggest(marked, columns).map(({ insertText }) => insertText);

describe('PRQL completion', () => {
  it.each(['¦', 'fr¦', 'from orders\n¦', 'from orders\nfil¦', 'from orders | ¦'])(
    'offers the steps at %j',
    (marked) => {
      expect(inserts(marked)).toEqual(expect.arrayContaining(['from', 'filter', 'derive']));
    },
  );

  it.each([
    'from ¦',
    'from or¦',
    'from o = ¦',
    'from orders\njoin ¦',
    'from a\njoin side:left c=¦',
  ])('offers tables at %j', (marked) => {
    expect(inserts(marked)).toEqual(['orders', 'shop.main.customers']);
  });

  it.each([
    'from orders\nselect {¦',
    'from orders\nselect {\n  ¦',
    'from orders\nselect {\n  a,\n  b¦',
    'from orders\nfilter (¦',
    'from orders\nderive x = case [\n  ¦',
    'from orders\ngroup {a} (aggregate {\n  t = sum b,\n  ¦',
  ])('offers the columns in the brackets at %j', (marked) => {
    expect(contextOf(marked).previousSteps).toBe('from orders');
    expect(inserts(marked, [{ name: 'region' }])).toEqual(
      expect.arrayContaining(['region', 'sum']),
    );
    expect(inserts(marked)).not.toContain('filter');
  });

  it.each([
    'from orders\ngroup a (¦',
    'from orders\ngroup {\n  a,\n  b\n} (\n  ¦',
    'from orders\nwindow rolling:3 (\n  so¦',
    'let top = (\n  ¦',
    'let top = (\n  from orders\n  ¦',
  ])('offers steps in the brackets at %j', (marked) => {
    expect(inserts(marked)).toContain('filter');
  });

  it.each([
    'from ¦',
    'from orders\nfilter ¦',
    'from orders\nfilter region == ¦',
    'from orders\nfilter region == "DE" && ¦',
    'from orders\nderive x = math.round 2 ¦',
    'from orders\nselect {a, ¦',
    'from orders\nselect {a = `¦',
    'from orders\njoin ¦',
  ])('opens the list at %j', (marked) => {
    expect(expectsPrqlValue(marked.replace('¦', ''), marked.indexOf('¦'))).toBe(true);
  });

  it.each([
    'from orders ¦',
    'from orders\nfilter region == "DE"¦',
    'from orders\nfilter region == "it\\"s"¦',
    'from orders\nfilter region == "DE" ¦',
    'from orders\nfilter `net amount`¦',
    'from orders\nfilter a > 1 ¦',
    'from orders\ntake 5 ¦',
    'from orders\nsort {a} ¦',
    'from orders\nderive x = sum amount ¦',
  ])('stays closed at %j', (marked) => {
    expect(expectsPrqlValue(marked.replace('¦', ''), marked.indexOf('¦'))).toBe(false);
  });

  it('offers the names from let as tables', () => {
    expect(inserts('let big = (from orders | take 5)\nfrom ¦')[0]).toBe('big');
  });

  it('asks for the columns of the steps before the cursor', () => {
    expect(contextOf('from orders\nderive {a = 1}\nfilter ¦\ntake 5').previousSteps).toBe(
      'from orders\nderive {a = 1}',
    );
    expect(contextOf('from orders\nselect {¦').previousSteps).toBe('from orders');
    expect(contextOf('from ord¦').previousSteps).toBeNull();
  });

  it('puts columns before functions and quotes special names', () => {
    const items = inserts('from orders\nfilter ¦', [{ name: 'net amount' }, { name: 'größe' }]);
    expect(items.slice(0, 2)).toEqual(['`net amount`', 'größe']);
    expect(items).toContain('math.round');
  });

  it('joins two tables by the key that names the other one', () => {
    const table = (name: string, columns: string[]) => ({
      catalog: 'pondpilot',
      schema: 'main',
      name,
      columns: columns.map((column) => ({ name: column })),
    });
    const shop: SchemaMetadata = {
      ...schema,
      tables: [
        table('orders', ['id', 'customer_id']),
        table('customers', ['id', 'name']),
        table('refunds', ['id', 'order_id']),
        table('notes', ['id']),
      ],
    };
    const labels = getPrqlCompletions(
      contextOf('from o=orders\njoin ¦'),
      [{ name: 'id' }, { name: 'customer_id' }],
      shop,
    ).map(({ label }) => label);
    expect(labels.filter((label) => label.includes('('))).toEqual([
      'customers (this.customer_id == that.id)',
      'refunds (o.id == that.order_id)',
    ]);
  });

  it('offers no name with a backtick, as PRQL would read another one', () => {
    expect(inserts('from orders\nselect {¦', [{ name: 'a`b' }, { name: 'a b' }])).toEqual(
      expect.arrayContaining(['`a b`']),
    );
    expect(inserts('from orders\nselect {¦', [{ name: 'a`b' }])).not.toContain('`ab`');
  });

  it('qualifies columns after a join, until the query has new ones', () => {
    const joined = 'from o=orders\njoin c=shop.main.customers (==customer_id)\n';
    expect(inserts(`${joined}filter ¦`)).toEqual(
      expect.arrayContaining(['o.customer_id', 'c.customer_id', 'c.region', 'o.`net amount`']),
    );
    expect(inserts(`${joined}select {c.region}\nfilter ¦`, [{ name: 'region' }])).not.toContain(
      'c.region',
    );
  });

  it('offers the columns of an alias, and the functions of a module', () => {
    expect(inserts('from o=orders\nfilter o.¦')).toEqual(['customer_id', '`net amount`']);
    expect(inserts('from orders\nderive x = math.¦')).toContain('round');
  });

  it('offers a join together with its condition', () => {
    const [first] = suggest('from orders\njoin ¦', [{ name: 'customer_id' }, { name: 'net' }]);
    expect(first.insertText).toBe('shop.main.customers (==customer_id)');
    expect(
      inserts('from orders\njoin c=shop.main.customers (==¦', [{ name: 'customer_id' }]),
    ).toEqual(['customer_id']);
  });

  it('prefers columns that look like keys', () => {
    const columns = ['name', 'userId', 'other'].map((name) => ({ name }));
    expect(getSharedColumns(columns, [{ name: 'USERID' }, { name: 'name' }])).toEqual([
      'userId',
      'name',
    ]);
  });

  it('knows when a string is compared with a column', () => {
    expect(contextOf('from a\nfilter o.`net x` == "no¦').value).toMatchObject({
      column: 'o.`net x`',
    });
    expect(contextOf('from a\nfilter b == "no" && c != "¦"').value?.column).toBe('c');
    expect(contextOf('from a\nfilter b == "no"¦').value).toBeNull();
    expect(contextOf('from a\nderive x = "¦').value).toBeNull();
  });

  it('documents functions and prepares steps to fill in', () => {
    const group = suggest('from a\ngr¦').find(({ label }) => label === 'group');
    expect(group?.snippet).toContain('aggregate');
    const round = suggest('from a\nderive x = ¦').find(({ label }) => label === 'math.round');
    expect(round?.documentation).toContain('math.round digits column');
  });
});
