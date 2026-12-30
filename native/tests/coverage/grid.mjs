// The package receives only the input sequence. Replay the recorded controls,
// rendered cell labels, measurements, workspace and clipboard bytes on the host.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { file, installedHost } from './installed.mjs';
import { check, read, sameSet, sha256 } from './source.mjs';

const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const text = (value) => (value === null ? null : String(value));
const relation = (names, types, rows) => ({
  names,
  types,
  total: rows.length,
  row: (i) => rows[i].map(text),
});
const values = (names, rows) =>
  relation(
    names,
    names.map(() => 'VARCHAR'),
    rows,
  );
const numbers = (name, n, start = 0) => ({
  names: [name],
  types: ['BIGINT'],
  total: n,
  row: (i) => [String(i + start)],
});
const tsv = (table, columns = table.names.map((_, i) => i), rows = null, headings = true) => {
  const line = (r, header = false) =>
    columns
      .map((i) => {
        const field = r[i] ?? '';
        return /["\t\n\r]/.test(field) || (!header && field.includes(','))
          ? '"' + field.replaceAll('"', '""') + '"'
          : field;
      })
      .join('\t');
  return [
    ...(headings ? [line(table.names, true)] : []),
    ...(rows ?? range(table.total, (i) => i)).map((i) => line(table.row(i))),
  ].join('\n');
};

const source = (name) => read('tests/integration/data-viewer/' + name);
const scripts = source('data-display.spec.ts')
  .split('await fillScript(')
  .slice(1)
  .map((s) => s.split(String.fromCharCode(96))[1].replaceAll('\\\\', '\\').trim());
const fixture = source('copy-data.spec.ts')
  .split('const TEST_DATA_SQL = ')[1]
  .split(String.fromCharCode(96))[1]
  .trim();
const base = values(
  ['col1', 'col2', 'col3'],
  range(4, (r) => range(3, (c) => (r === 3 ? null : 'row' + (r + 1) + ' val' + (c + 1)))),
);
const series = (n) => 'SELECT * FROM UNNEST(GENERATE_SERIES(1, ' + n + ')) AS numbers;';
const special = source('consts.ts')
  .split('\n')
  .filter((line) => line.startsWith('  '))
  .map((line) => line.trim().slice(1, -2).replaceAll('\\\\', '\\'));
const sample = read('docs/sample-data/regional_sales_metrics_2024.csv');
const [salesNames, ...sales] = sample
  .trim()
  .split('\n')
  .map((line) => line.split(','));
for (const row of sales) row[4] = Number(row[4]).toString();
const salesTable = (rows) =>
  relation(
    salesNames,
    ['VARCHAR', 'VARCHAR', 'BIGINT', 'BIGINT', 'DOUBLE', 'BIGINT', 'BIGINT', 'BIGINT'],
    rows,
  );
const salesSql = 'SELECT * FROM regional_sales_metrics_2024';
const north = sales.filter((r) => r[1] === 'North');

const step = (op, args = {}, expect = {}) => ({ command: { op, ...args }, expect });
const query = (sql, table, expect = {}) =>
  step('query', { sql }, { table, selection: '', ...expect });
const point = (row, col, selection, mod, stats) =>
  step(
    'point',
    { row, col, ...(mod ? { mod } : {}), ...(stats ? { summary: true } : {}) },
    { selection, stats },
  );
const cell = (r, c) => point(r, c, 'Row ' + r + '   ·   Column ' + c);
const column = (c, stats) => point(0, c, 'Column ' + c, null, stats);
const copy = (clipboard, mode = 'key', sentinel = 'copy-pending') =>
  step('copy', { mode, sentinel }, { clipboard });
const unchanged = (sentinel) => copy(sentinel, 'unchanged', sentinel);
const key = (key, expect = {}, args = {}) => step('key', { key, ...args }, expect);
const clear = () => key('Escape', { selection: '' });
const resize = (col, delta, widths) => step('resize', { row: 0, col, delta }, { widths });
const click = (target, expect = {}) => step('click', { target }, expect);
const page = (offset) => click(offset ? 'Next page' : 'Previous page', { offset, top: offset });
const pan = (count) => step('pan', { count });
const tab = (target, expect = {}) => step('tab', { target }, expect);
const frame = (action, name = 'frame.png') => ({
  ...action,
  command: { ...action.command, frame: name },
});
const launch = (args = {}, expect = {}) => step('launch', args, expect);
const quit = () => step('quit');
const reset = (...commands) => [launch(), ...commands, quit()];
const multi = (headers, rows) =>
  relation(
    headers,
    headers.map(() => 'BIGINT'),
    rows,
  );
const exact = (count, sum, avg, min, max) =>
  'COUNT: ' + count + ' SUM: ' + sum + ' AVG: ' + avg + ' MIN: ' + min + ' MAX: ' + max;
const large = {
  names: base.names,
  types: base.types,
  total: 2058,
  row: (i) => ['row' + i, 'row' + i + ' val2', 'row' + i + ' val3'],
};
const pairs = (n) =>
  query(
    'SELECT value FROM (VALUES (' + n + '), (' + n * 2 + ')) AS source(value) ORDER BY value;',
    relation(['value'], ['INTEGER'], [[n], [n * 2]]),
  );
const decimals = relation(
  ['col1', 'col2', 'col3', 'col4'],
  ['HUGEINT', 'DECIMAL(2,1)', 'DECIMAL(10,2)', 'HUGEINT'],
  [['3', '0.5', '-123.12', '1']],
);
const duplicate = values(
  ['column_name', 'column_name', 'column_name_1'],
  [['col 1', 'col 2', 'col 3']],
);
const long = 'Long value '.repeat(10).trim();

const plans = {
  '41b62278711b490f': reset(
    query(fixture, base),
    ...[1, 4].flatMap((r) =>
      [1, 2, 3].flatMap((c) => [cell(r, c), copy(base.row(r - 1)[c - 1] ?? 'NULL')]),
    ),
  ),
  '021daa8bdc528132': reset(
    query("SELECT 'old' AS value;", values(['value'], [['old']])),
    cell(1, 1),
    copy('old'),
    query("SELECT 'new' AS value;", values(['value'], [['new']])),
    unchanged('selection-cleared'),
  ),
  e8702b8be55e472c: reset(
    pairs(1),
    point(1, 0, 'Row 1'),
    copy('1'),
    pairs(10),
    unchanged('row-selection-cleared'),
    frame(column(1, exact(2, 30, 15, 10, 20)), 'sum.png'),
    pairs(100),
    unchanged('column-selection-cleared'),
  ),
  '5b019125b04950da': reset(
    query(fixture, base),
    point(1, 0, 'Row 1'),
    copy(tsv(base, undefined, [0], false)),
    clear(),
    point(1, 0, 'Row 1'),
    point(3, 0, '3 rows', 'shift'),
    copy(tsv(base, undefined, [0, 1, 2], false)),
    clear(),
    point(1, 0, 'Row 1'),
    point(3, 0, '2 rows', 'ctrl'),
    frame(copy(tsv(base, undefined, [0, 2], false)), 'sparse.png'),
    clear(),
    point(4, 0, 'Row 4'),
    copy('\t\t'),
  ),
  '7b3852c46e70df36': reset(
    query(fixture, base),
    column(2),
    copy(tsv(base, [1])),
    column(1),
    point(0, 3, '3 columns', 'shift'),
    copy(tsv(base)),
    clear(),
    column(1),
    point(0, 3, '2 columns', 'ctrl'),
    copy(tsv(base, [0, 2])),
  ),
  '039b90d65d534ad0': reset(
    query(
      "SELECT 'row' || i AS col1, 'row' || i || ' val2' AS col2, 'row' || i || ' val3' AS col3 FROM range(0,2058) t(i)",
      large,
    ),
    column(2),
    copy(tsv(large, [1])),
  ),
  b652d077cc525538: reset(
    query('select 42 as answer', relation(['answer'], ['INTEGER'], [[42]])),
    cell(1, 1),
    copy('42'),
    copy('select 42 as answer', 'editor'),
  ),
  c3f161afd726a487: reset(query(fixture, base), copy(tsv(base), 'paste')),
  a7adaa805c187933: reset(
    query(scripts[0], decimals, { complete: true }),
    cell(1, 3),
    copy('-123.12'),
    cell(1, 4),
    copy('1'),
  ),
  a51534c7bbfce6ff: reset(
    query(scripts[1], duplicate, { complete: true }),
    ...[1, 2, 3].flatMap((c) => [column(c), copy(tsv(duplicate, [c - 1]))]),
  ),
  '23b94bae581bd750': reset(query(series(5), numbers('numbers', 5, 1), { complete: true })),
  ee9fa53c7a1d8f46: reset(
    query(series(5), numbers('numbers', 5, 1)),
    cell(1, 1),
    query('SELECT 1 WHERE FALSE;', relation(['1'], ['INTEGER'], [])),
    unchanged('no-cells'),
  ),
  c9622736972ca1bb: reset(
    query('SELECT i AS amount FROM range(0, 5000) AS t(i);', numbers('amount', 5000)),
    page(100),
    column(1, exact(5000, 12497500, '2499.5', 0, 4999)),
  ),
  '2c4c21e1497f4aa9': reset(
    query(
      'SELECT ' +
        special.map((label, i) => i + ' AS "' + label.replaceAll('"', '""') + '"').join(', ') +
        ';',
      relation(
        special,
        special.map(() => 'INTEGER'),
        [special.map((_, i) => i)],
      ),
    ),
    ...range(9, () => pan(4)),
  ),
  'grid.summary': reset(
    query(
      "SELECT * FROM (VALUES (1,'a'),(3,'b'),(NULL,NULL),(8,'d')) t(n,label)",
      relation(
        ['n', 'label'],
        ['INTEGER', 'VARCHAR'],
        [
          [1, 'a'],
          [3, 'b'],
          [null, null],
          [8, 'd'],
        ],
      ),
    ),
    frame(column(1, exact(3, 12, 4, 1, 8)), 'column.png'),
    clear(),
    point(1, 0, 'Row 1'),
    point(2, 0, '2 rows', 'ctrl'),
    point(4, 0, '3 rows', 'ctrl', 'COUNT: 6 NUMERIC: 3 SUM: 12 AVG: 4 MIN: 1 MAX: 8'),
    copy('1\ta\n3\tb\n8\td'),
  ),
  'grid.clipboard-denied': reset(
    query(
      "SELECT 'before' || chr(0) || 'after' AS value UNION ALL SELECT 'ordinary text'",
      values(['value'], [['before\0after'], ['ordinary text']]),
    ),
    cell(1, 1),
    frame(copy('previous', 'denied', 'previous'), 'denied.png'),
    step('inspect'),
    cell(2, 1),
    copy('ordinary text'),
  ),
  'grid.sales-sql': [
    launch({ sample: true }),
    query(salesSql, salesTable(sales)),
    copy(tsv(salesTable(sales)), 'table'),
    query(salesSql + " WHERE region = 'North'", salesTable(north)),
    frame(column(3, exact(12, 799080, 66590, 54292, 76744)), 'north.png'),
    query(salesSql, salesTable(sales)),
    tab('Create new query'),
    query(salesSql, salesTable(sales)),
    copy(tsv(salesTable(sales)), 'table'),
    quit(),
  ],
};

const majorTypes = [
  'INTEGER',
  'BIGINT',
  'DECIMAL(5,2)',
  'VARCHAR',
  'BOOLEAN',
  'DATE',
  'TIME',
  'TIME WITH TIME ZONE',
  'TIMESTAMP',
  'TIMESTAMP WITH TIME ZONE',
  'TIMESTAMP',
  'TIMESTAMP WITH TIME ZONE',
  'BLOB',
  'BLOB',
  'BIT',
  'INTERVAL',
  'DECIMAL(10,3)',
  'UUID',
  'STRUCT(x INTEGER, y INTEGER)',
  'INTEGER[]',
];
const majorLabels = [
  'int',
  'bigint',
  'double',
  'string',
  'bool',
  'date',
  'time',
  'timetz',
  'timestamp',
  'timestamptz',
  'timestamp_ms',
  'timestamptz_ms',
  'blob_str',
  'blob',
  'bitstring',
  'interval',
  'decimal',
  'uuid',
  'struct',
  'array',
].map((n) => n + '_val');
const major = relation(majorLabels, majorTypes, [
  [
    '42',
    '9223372036854775807',
    '123.45',
    'hello',
    'true',
    '2023-01-15',
    '14:30:00',
    '14:30:00+01',
    '2023-01-15 14:30:00',
    '2023-01-15 13:30:00+00',
    '2023-01-15 14:30:00.123',
    '2023-01-15 13:30:00.456+00',
    'hello',
    '\\x01\\xAC',
    '0101',
    '1 year',
    '123.456',
    '550e8400-e29b-41d4-a716-446655440000',
    '{"x":1,"y":2}',
    '[1,2,3]',
  ],
  majorLabels.map(() => null),
]);
plans['1a50bcd9f1fe4923'] = reset(
  frame(query(scripts[2], major), 'integer.png'),
  frame(pan(4), 'date.png'),
  pan(4),
  resize(10, 60),
  resize(11, 60),
  frame(pan(2), 'timestamp.png'),
  resize(12, 60),
  pan(3),
  frame(pan(2), 'binary.png'),
  resize(18, 140),
  frame(pan(1), 'nested.png'),
  cell(1, 19),
  copy(major.row(0)[18]),
  cell(1, 20),
  copy(major.row(0)[19]),
  copy(tsv(major), 'table'),
);

const layout = source('table-layout.spec.ts');
const schemas = layout
  .split('await replaceScript(')
  .slice(1)
  .map((s) => s.split(s[0])[1].trim());
plans['5c9a19732bc7686e'] = reset(
  ...[
    relation(['initial_column'], ['INTEGER'], [[1]]),
    relation(
      ['line_id', 'run_id', 'message'],
      ['BIGINT', 'INTEGER', 'VARCHAR'],
      range(6, (i) => [21004 + i, 48262306, i < 4 ? 'ok' : 'A long error message '.repeat(50)]),
    ),
    relation(
      ['message', 'line_id', 'run_id'],
      ['VARCHAR', 'BIGINT', 'BIGINT'],
      range(6, (i) => [i < 4 ? 'reordered' : 'Long reordered value '.repeat(20), i, i * 10]),
    ),
    multi(
      ['alpha', 'beta', 'gamma'],
      range(6, (i) => [i, i + 1, i + 2]),
    ),
    relation(['final_column'], ['INTEGER'], [[7]]),
  ].map((table, i) =>
    frame(query(schemas[i], table), i === 4 ? 'frame.png' : 'schema' + i + '.png'),
  ),
);
const hover = (tips) => step('hover', { row: 1, col: 1 }, { tips });
const viewport = (width, height) => step('window', { size: [width, height] });
plans['0c08f37cbd4ffaa3'] = reset(
  query("SELECT '" + long + "' AS message;", values(['message'], [[long]])),
  viewport(1320, 850),
  frame(hover([long]), 'truncated.png'),
  resize(1, 750),
  frame(hover([]), 'expanded.png'),
  resize(1, -750),
  hover([long]),
  step('hover', { row: 0, col: 1 }, { tips: [] }),
  frame(key('Home', { selection: 'Row 1   ·   Column 1', tips: [long] }), 'keyboard.png'),
  resize(1, 750),
  hover([]),
);
const five = ['first', 'second', 'third', 'fourth', 'fifth'].map((s) => s + '_column');
const scroll = (direction) => step('scroll', { direction });
plans['01ca9aa29ffb9f44'] = reset(
  query(
    layout.split('await page.setViewportSize')[1].split(String.fromCharCode(96))[1].trim(),
    multi(
      five,
      range(200, (i) => five.map(() => i)),
    ),
  ),
  frame(viewport(640, 720), 'narrow.png'),
  pan(2),
  scroll('right'),
  scroll('left'),
  scroll('down'),
  pan(2),
  frame(scroll('right'), 'corner.png'),
  scroll('left'),
  scroll('up'),
);
const widths = (duplicate) => {
  const before = duplicate
    ? values(['column_name', 'column_name'], [['first', 'second']])
    : values(['message'], [['before']]);
  const after = duplicate
    ? relation(
        ['column_name', 'column_name', 'extra'],
        ['VARCHAR', 'VARCHAR', 'INTEGER'],
        [['first-new', 'second-new', 3]],
      )
    : relation(['message', 'extra'], ['VARCHAR', 'INTEGER'], [['after', 2]]);
  const rerun = () =>
    query(
      duplicate
        ? "SELECT 'first-new' AS column_name, 'second-new' AS column_name, 3 AS extra;"
        : "SELECT 'after' AS message, 2 AS extra;",
      after,
    );
  return [
    launch(),
    query(
      duplicate
        ? "SELECT 'first' AS column_name, 'second' AS column_name;"
        : "SELECT 'before' AS message;",
      before,
    ),
    frame(resize(1, 120), 'wider.png'),
    rerun(),
    tab('Create new query'),
    rerun(),
    frame(tab('Grid'), 'return.png'),
    quit(),
    frame(launch(), 'restored.png'),
    step('reset', { row: 0, col: 1 }),
    quit(),
  ];
};
plans['f6f788cff31e355c'] = widths(false);
plans['f20c7c7ce2601c8a'] = widths(true);

const sort = (order, table, append = false) =>
  key(
    append ? 'alt+shift+Down' : 'alt+Down',
    { order, table, selection: '', offset: 0, top: 0 },
    { sorted: true },
  );
const ties = (indices) =>
  relation(
    ['same', 'same'],
    ['INTEGER', 'VARCHAR'],
    indices.map(
      (i) =>
        [
          [2, 'b'],
          [10, 'a'],
          [2, 'a'],
          [null, 'z'],
        ][i],
    ),
  );
const unsorted = ties([0, 1, 2, 3]);
plans['grid.sort'] = reset(
  query(
    "SELECT x AS same,y AS same FROM (VALUES (2,'b'),(10,'a'),(2,'a'),(NULL,'z')) t(x,y)",
    unsorted,
  ),
  resize(1, 120),
  cell(1, 1),
  sort([1], ties([0, 2, 1, 3])),
  cell(1, 2),
  frame(sort([1, 2], ties([2, 0, 1, 3]), true), 'ties.png'),
  cell(1, 1),
  frame(sort([-1], ties([1, 0, 2, 3])), 'reverse.png'),
  cell(1, 1),
  sort([], unsorted),
  copy(tsv(unsorted), 'table'),
);

const copies = range(5, () => sales).flat();
const byRevenue = (rows) => salesTable(rows.slice().sort((a, b) => Number(a[2]) - Number(b[2])));
const northCopies = copies.filter((r) => r[1] === 'North');
const audit = 'CREATE TABLE audit AS SELECT 1 AS v WHERE false; INSERT INTO audit VALUES (1); ';
const auditResult = () => query('SELECT count(*) AS calls FROM audit', multi(['calls'], [[1]]));
plans['grid.filter'] = [
  launch({ sample: true }),
  query(
    audit +
      'SELECT * EXCLUDE (n,i) FROM (SELECT *,row_number() OVER () AS n FROM regional_sales_metrics_2024) t CROSS JOIN range(5) k(i) ORDER BY i,n',
    salesTable(copies),
  ),
  page(80),
  step('text', { text: 'North' }),
  click('Refresh', { offset: 0, top: 0, draft: 'North' }),
  frame(click('Filter', { filter: 'North', table: salesTable(northCopies) }), 'north.png'),
  cell(1, 3),
  sort([3], byRevenue(northCopies)),
  copy(tsv(byRevenue(northCopies)), 'table'),
  click('Clear filter', { filter: '', table: byRevenue(copies) }),
  click('Refresh'),
  frame(copy(tsv(byRevenue(copies)), 'table')),
  auditResult(),
  quit(),
];
const selectRows = () => [
  point(1, 0, 'Row 1'),
  point(3, 0, '3 rows', 'shift', exact(3, 6, 2, 1, 3)),
];
plans['grid.escape'] = reset(
  query(series(5), numbers('numbers', 5, 1)),
  resize(1, 120),
  ...selectRows(),
  frame(clear(), 'cleared.png'),
  ...selectRows(),
  step('popup'),
  copy('1\n2\n3'),
);

const end = (n) =>
  key(
    'ctrl+End',
    { offset: n - 100, top: 'end', selection: 'Row ' + n + '   ·   Column 1', focus: true },
    { moved: true },
  );
plans['grid.page-boundary'] = reset(
  ...[500, 501, 1000000].flatMap((n) => [
    query('SELECT i AS amount FROM range(' + n + ') t(i)', numbers('amount', n)),
    frame(end(n), 'last' + n + '.png'),
    copy(String(n - 1)),
    key(
      'Page_Up',
      {
        offset: Math.floor((n - 101) / 100) * 100,
        top: 'back',
        selection: 'Row ' + (n - 100) + '   ·   Column 1',
        focus: true,
      },
      { moved: true },
    ),
    copy(String(n - 101)),
  ]),
);

const huge = '-9223372036854775809';
const hugeTable = relation(
  ['col1', 'col2', 'col3', 'col4'],
  ['INTEGER', 'DECIMAL(2,1)', 'DECIMAL(5,2)', 'HUGEINT'],
  [['3', '0.5', '-123.12', huge]],
);
plans['duck.hugeint'] = reset(
  query(
    "SELECT 3 AS col1, 0.5 AS col2, -123.12 AS col3, '-9223372036854775809'::INT128 AS col4",
    hugeTable,
    { complete: true },
  ),
  cell(1, 4),
  copy(huge),
  frame(column(4, exact(1, huge, huge, huge, huge)), 'exact.png'),
  step('export', {}, { csv: 'col1,col2,col3,col4\n3,0.5,-123.12,' + huge }),
);

const wide = {
  names: range(4096, (c) => 'c' + String(c).padStart(4, '0')),
  types: range(4096, () => 'BIGINT'),
  total: 300,
  row: (r) => range(4096, (c) => String(10000 * r + c)),
};
plans['grid.range'] = reset(
  query(
    "SELECT * EXCLUDE (r) FROM (PIVOT (SELECT r,printf('c%04d',c) AS k,r*10000+c AS v FROM range(300)t(r),range(4096)u(c)) ON k USING first(v) GROUP BY r) ORDER BY r",
    wide,
  ),
  step('drag', { row: 1, col: 1, to: [2, 3] }, { selection: '2 × 3 cells' }),
  key('shift+Right', { selection: '2 × 7 cells', focus: true }, { repeat: 4 }),
  frame(
    key(
      'shift+Down',
      { selection: '37 × 7 cells', focus: true, top: 'range' },
      { repeat: 35, moved: true },
    ),
    'range.png',
  ),
  copy(
    tsv(
      wide,
      range(7, (i) => i),
      range(37, (i) => i),
      false,
    ),
  ),
);

const snapshot = (reverse) => ({
  names: ['bucket', 'amount'],
  types: ['VARCHAR', 'BIGINT'],
  total: 5000,
  row: (r) => {
    const i = reverse ? 4999 - r : r;
    return [String(i % 4), String(i)];
  },
});
plans['grid.snapshot'] = [
  launch(),
  query(
    audit + 'SELECT (i%4)::VARCHAR AS bucket, i AS amount FROM range(5000) t(i)',
    snapshot(false),
  ),
  resize(1, 120),
  cell(1, 2),
  sort([2], snapshot(false)),
  cell(1, 2),
  sort([-2], snapshot(true)),
  frame(page(100), 'parked.png'),
  tab('Create new query'),
  tab('Grid'),
  step('chart'),
  quit(),
  frame(launch()),
  tab('Create new query'),
  auditResult(),
  quit(),
];

const preciseSql = [
  'SELECT d::DECIMAL(38,18) AS d,h::HUGEINT AS h,u::UBIGINT AS u,txt,',
  " TIMESTAMPTZ '2023-01-15 14:30:00.456+01:00' AS stamp, from_hex('00ff') AS bin,",
  " [1,NULL,3] AS items, {'x':'a,b','y':2} AS nested FROM (VALUES",
  " ('12345678901234567890.123456789012345678','-9223372036854775809','18446744073709551615',''),",
  " ('0.000000000000000002','9223372036854775811','18446744073709551614',NULL)) t(d,h,u,txt)",
].join('');
const precise = (sorted) => {
  const rest = ['2023-01-15 13:30:00.456+00', '\\x00\\xFF', '[1,null,3]', '{"x":"a,b","y":2}'];
  const rows = [
    ['12345678901234567890.123456789012345678', huge, '18446744073709551615', '', ...rest],
    ['0.000000000000000002', '9223372036854775811', '18446744073709551614', null, ...rest],
  ];
  return relation(
    ['d', 'h', 'u', 'txt', 'stamp', 'bin', 'items', 'nested'],
    [
      'DECIMAL(38,18)',
      'HUGEINT',
      'UBIGINT',
      'VARCHAR',
      'TIMESTAMP WITH TIME ZONE',
      'BLOB',
      'INTEGER[]',
      'STRUCT(x VARCHAR, y INTEGER)',
    ],
    sorted ? rows.reverse() : rows,
  );
};
const ordered = precise(true);
plans['grid.precision'] = reset(
  query(preciseSql, precise(false)),
  resize(1, 190),
  cell(1, 1),
  sort([1], ordered),
  frame(
    column(
      1,
      exact(
        2,
        '12345678901234567890.123456789012345680',
        '6172839450617283945.061728394506172840',
        ordered.row(0)[0],
        ordered.row(1)[0],
      ),
    ),
    'decimal.png',
  ),
  column(2, exact(2, 2, 1, huge, '9223372036854775811')),
  column(
    3,
    exact(
      2,
      '36893488147419103229',
      '18446744073709551614.5',
      '18446744073709551614',
      '18446744073709551615',
    ),
  ),
  pan(3),
  frame(resize(5, 100), 'stamp.png'),
  cell(1, 4),
  copy('NULL'),
  cell(2, 4),
  pan(2),
  cell(1, 6),
  copy(ordered.row(0)[5]),
  cell(1, 7),
  copy(ordered.row(0)[6]),
  cell(1, 8),
  copy(ordered.row(0)[7]),
  copy(tsv(ordered), 'table'),
);

const zeroSql =
  "SELECT '9223372036854775809'::DECIMAL(38,0) AS n, 12.30::DECIMAL(5,2) AS d, NULL::HUGEINT AS z";
const wideNumber = '9223372036854775809';
const zero = relation(
  ['n', 'd', 'z'],
  ['DECIMAL(38,0)', 'DECIMAL(5,2)', 'HUGEINT'],
  [[wideNumber, '12.30', null]],
);
plans['duck.zero-scale'] = reset(
  query(zeroSql, zero, { complete: true }),
  point(1, 0, 'Row 1'),
  copy(tsv(zero, undefined, [0], false)),
  frame(column(1, exact(1, wideNumber, wideNumber, wideNumber, wideNumber)), 'digits.png'),
  column(2, exact(1, '12.30', '12.30', '12.30', '12.30')),
  step('export', { format: 'Parquet' }),
);

const longTable = {
  names: ['txt'],
  types: ['VARCHAR'],
  total: 2058,
  row: (i) => [i ? 'v' + i : '🦆'.repeat(64)],
};
function longPayload(column) {
  const hash = createHash('sha256');
  const block = Buffer.from('🦆'.repeat(65536));
  if (column) hash.update('txt\n');
  for (let i = 0; i < 64; i++) hash.update(block);
  const tail = '🦆' + (column ? range(2057, (i) => '\nv' + (i + 1)).join('') : '');
  return {
    bytes: block.length * 64 + Buffer.byteLength(tail) + (column ? 4 : 0),
    sha256: hash.update(tail).digest('hex'),
    text: null,
  };
}
plans['grid.unbounded-copy'] = reset(
  query(
    "SELECT CASE WHEN i=0 THEN repeat('🦆',4194305) ELSE 'v'||i END AS txt FROM range(2058) t(i)",
    longTable,
  ),
  cell(1, 1),
  copy(() => longPayload(false)),
  column(1),
  copy(() => longPayload(true)),
);

const million = {
  names: ['id', 'digest'],
  types: ['BIGINT', 'VARCHAR'],
  total: 1000000,
  row: (i) => [
    String(i),
    i < 15000
      ? ''
      : range(48, (k) => k).reduce(
          (s, k) =>
            createHash('md5')
              .update(s + k)
              .digest('hex'),
          String(i),
        ),
  ],
};
plans['grid.first-paint'] = reset(
  step(
    'query',
    {
      sql: "SELECT i AS id, CASE WHEN i<15000 THEN '' ELSE list_reduce(list_transform(range(48), lambda k: k::VARCHAR), lambda a,b: md5(a||b), i::VARCHAR) END AS digest FROM range(1000000)t(i)",
      stream: true,
    },
    { table: million, selection: '' },
  ),
  key(
    'ctrl+End',
    { offset: 999900, top: 'end', selection: 'Row 1000000   ·   Column 2', focus: true },
    { moved: true },
  ),
  copy(million.row(999999)[1]),
);

const alias = ' FROM UNNEST(GENERATE_SERIES(1, 101)) AS numbers(value)';
const aliased = multi(
  ['value', 'value'],
  range(101, (i) => [i + 1, i + 102]),
);
const first101 = (sql, name) =>
  step('query', { sql, first: true }, { table: numbers(name, 101, 1) });
plans['duck.page-alias'] = reset(
  first101('SELECT *' + alias, 'value'),
  frame(page(1), 'forward.png'),
  frame(end(101), 'last.png'),
  copy('101'),
  clear(),
  frame(page(0), 'first.png'),
  query('SELECT value,value+101 AS value' + alias, aliased),
  page(1),
  column(2),
  copy(tsv(aliased, [1])),
  clear(),
  page(0),
  column(1),
  copy(tsv(aliased, [0])),
);

// Exercise actual worker lifetimes. Non-ASCII filters force DuckDB to scan
// and fold the text of every candidate before sorting the visible rows.
const restartRows = {
  names: ['i', 'amount', 'maybe', 'payload'],
  types: ['BIGINT', 'DECIMAL(6,2)', 'BIGINT', 'VARCHAR'],
  total: 5000,
  row: (i) => [String(i), '1.25', i % 2 ? String(i) : null, 'Å'.repeat(9600) + 'North'],
};
const filteredSort = (needle, table) => [
  step('text', { text: needle }),
  click('Filter', { filter: needle }),
  cell(1, 1),
  sort([1], table),
];
plans['b6767b783ec05020'] = [
  launch(),
  query(
    audit +
      "SELECT i,1.25::DECIMAL(6,2) AS amount,IF(i%2=0,NULL,i) AS maybe,repeat('Å',9600)||'North' AS payload FROM range(5000)t(i)",
    restartRows,
  ),
  ...filteredSort('North', restartRows),
  page(100),
  frame(column(2, exact(5000, '6250.00', '1.25', '1.25', '1.25')), 'summary.png'),
  frame(step('interrupt_refresh', {}, { selection: '' })),
  quit(),
  frame(launch(), 'stale.png'),
  tab('Create new query'),
  auditResult(),
  quit(),
];
const busyColumns = range(40, (c) => 'payload' + c);
const busyRows = {
  names: ['i', ...busyColumns],
  types: ['BIGINT', ...busyColumns.map(() => 'VARCHAR')],
  total: 160000,
  row: (i) => [String(159999 - i), ...busyColumns.map(() => 'Å'.repeat(40) + 'z')],
};
// A stored result has its next page at once. A sorted part of a large table is
// read again for each one, and hashing every row makes that take a while.
const slowRows = " FROM numbers WHERE i < 160000 AND sha256(repeat(i::VARCHAR, 8000)) <> '' ORDER BY i DESC";
plans['grid.cancel'] = reset(
  query('select 42 as answer', relation(['answer'], ['INTEGER'], [[42]])),
  tab('Create new query'),
  query(
    'CREATE TABLE numbers AS SELECT i FROM range(1200000) t(i); SELECT i, ' +
      busyColumns.map((n) => "repeat('Å',40)||'z' AS " + n).join(',') +
      slowRows,
    busyRows,
  ),
  column(1, exact(160000, 12799920000, '79999.5', 0, 159999)),
  frame(step('close_busy', { sentinel: 'old-grid' })),
  cell(1, 1),
  copy('42'),
);

const scoreRows = (count) =>
  multi(
    ['id', 'amount'],
    range(count, (i) => [i + 1, String(9007199254740993n + BigInt(i))]),
  );
// Large enough to be read from the file again for each page.
const manyScores = {
  names: ['id', 'amount'],
  types: ['BIGINT', 'BIGINT'],
  total: 1000300,
  row: (i) => [String(i + 1), String(9007199254740993n + BigInt(i))],
};
const scoreHash = (table) =>
  sha256('id,amount\n' + range(table.total, (i) => table.row(i).join(',') + '\n').join(''));
const scores = scoreRows(3);
const shadow = 'SELECT count(*) AS shadow FROM scores';
const fiveScores = multi(['shadow'], [[5]]);
const totals = () =>
  column(
    2,
    exact(3, '27021597764222982', '9007199254740994', '9007199254740993', '9007199254740995'),
  );
const memory = { catalog: 'memory', schema: 'shadows', search_path: 'memory.shadows' };
plans['duck.count'] = reset(
  query(
    'CREATE SCHEMA memory.shadows; CREATE TABLE memory.shadows.scores AS SELECT i AS id, i*2 AS amount FROM range(5)t(i); USE memory.shadows; ' +
      shadow,
    fiveScores,
  ),
  step('open', { csv: 3 }, { table: scores }),
  totals(),
  step('reload', {}, { selection: '' }),
  tab('Create new query'),
  query('USE memory.shadows; ' + shadow, fiveScores),
  query('SELECT count(*) AS measured FROM data', multi(['measured'], [[3]])),
  query('SELECT * FROM data', scores),
  frame(totals(), 'before.png'),
  click('Refresh', { selection: '' }),
  frame(totals()),
  query(shadow, fiveScores),
);
plans['grid.partial'] = [
  launch({ csv: manyScores.total }, { table: manyScores }),
  tab('Create new query'),
  query(audit + 'SELECT count(*) AS calls FROM audit', multi(['calls'], [[1]])),
  tab('scores'),
  frame(step('unavailable', {}, { stale: true }), 'missing.png'),
  step('reload', { online: true }, { stale: false }),
  frame(page(100)),
  frame(step('idle', { ms: 2200 }), 'settled.png'),
  tab('Create new query'),
  auditResult(),
  quit(),
];
// Preserve the web fixture's lower-bound requirement even when the first
// installed frame has already published the exact cardinality. Still exercise
// both directions, including the last rendered value on the overlapping page.
const overlap = '4b0e9e44485578fc';
plans[overlap] = reset(
  frame(first101(series(101), 'numbers'), 'first.png'),
  frame(page(1), 'forward.png'),
  cell(2, 1),
  copy('2'),
  frame(end(101), 'last.png'),
  copy('101'),
  clear(),
  frame(page(0)),
  cell(1, 1),
  copy('1'),
);

export const gridIds = Object.keys(plans);
export function gridInputs(ids) {
  check(
    ids.length > 0 && ids.length === new Set(ids).size && ids.every((id) => gridIds.includes(id)),
    'Unknown or duplicate installed grid case',
  );
  return Object.fromEntries(
    ids.map((id) => {
      const steps = plans[id];
      const hasFrame = steps.some((s) => s.command.frame === 'frame.png');
      return [
        id,
        structuredClone(
          steps.map(({ command }, i) =>
            !hasFrame && i === steps.length - 2 ? { ...command, frame: 'frame.png' } : command,
          ),
        ),
      ];
    }),
  );
}

// Render the numerical fixtures independently of PondPilot. Only fixed SQL and
// the package's single Parquet export go to this reader. A subsequent --status
// checks the captured version, schema, ordered values, and input digests offline.
const references = new Map([
  ['1a50bcd9f1fe4923', major],
  ['grid.precision', precise(false)],
  ['duck.zero-scale', zero],
]);
const parquetCase = 'duck.zero-scale';
function referenceInput(id, table) {
  if (id === '1a50bcd9f1fe4923')
    check(
      sha256(scripts[2]) === 'dba2d8725d44ffb60f4d3e98e520987db7271b91855406d762925bff317d9d10',
      'Review the changed typed fixture before passing it to DuckDB',
    );
  const input =
    id === parquetCase
      ? "SELECT * FROM read_parquet('values.parquet')"
      : plans[id].find((s) => s.command.op === 'query').command.sql.replace(/;$/, '');
  const types = table.types.map((_, i) => 'typeof(#' + (i + 1) + ')');
  const values = table.types.map((type, i) => {
    const col = '#' + (i + 1);
    return (
      (type.endsWith(']') || type.startsWith('STRUCT(') ? 'to_json(' + col + ')' : col) +
      '::VARCHAR'
    );
  });
  return (
    "SET TimeZone='UTC'; SELECT version() AS version, current_setting('TimeZone') AS zone, [" +
    types.join(',') +
    '] AS types,[' +
    values.join(',') +
    '] AS cells FROM (' +
    input +
    ')'
  );
}
export function recordGridReferences(stage, platform, ids) {
  check(['linux-x11', 'linux-wayland'].includes(platform), 'Unsupported grid reference platform');
  for (const [id, table] of references) {
    if (!ids.includes(id)) continue;
    const folder = join(stage, 'artifacts', platform, id);
    check(lstatSync(folder).isDirectory(), 'Invalid reference folder');
    // A failed trial may never have produced a file.
    const log = file(folder, 'input.log');
    if (
      log
        .toString('utf8')
        .trimEnd()
        .split('\n')
        .some((line) => JSON.parse(line).event === 'interrupted')
    )
      continue;
    const parquet = id === parquetCase ? sha256(file(folder, 'values.parquet')) : null;
    const sql = referenceInput(id, table);
    const cli = process.env.POND_DUCKDB_CLI || 'duckdb';
    const output = execFileSync(
      cli,
      ['-no-agent', '-init', '/dev/null', '-bail', '-json', ':memory:', '-c', sql],
      {
        cwd: folder,
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 65536,
        env: {
          HOME: process.env.TMPDIR,
          TMPDIR: process.env.TMPDIR,
          PATH: '/usr/bin:/bin',
          TZ: 'UTC',
        },
      },
    );
    const recorded = { input: sha256(log), query: sha256(sql), parquet, rows: JSON.parse(output) };
    writeFileSync(join(folder, 'reference.json'), JSON.stringify(recorded) + '\n', { flag: 'wx' });
  }
}

const sampleFile = 'regional_sales_metrics_2024.csv';
const seed = sha256('SELECT 0 AS waiting');
const hash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const payload = (text) => ({
  bytes: Buffer.byteLength(text),
  sha256: sha256(text),
  text: Buffer.byteLength(text) <= 2048 ? text : null,
});
const digits = (s) =>
  String(s).replace(/^(-?)(\d+)/, (_, sign, n) => sign + n.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
const clean = (s) => s.replace(/[\t\n\r]/g, ' ').replaceAll('\0', '\\0');
const clipped = (shown, full) =>
  shown === full ||
  (shown.length > 1 && shown.endsWith('…') && full.startsWith(shown.slice(0, -1)));
function display(raw, type) {
  if (raw === null) return 'NULL';
  if (raw === '') return '""';
  if (/^(?:U?(?:BIG|HUGE)?INT(?:EGER)?|DECIMAL\b|DOUBLE)/.test(type) && !type.endsWith(']'))
    return digits(raw);
  return clean(raw);
}
function preview(s) {
  if (s === null || Buffer.byteLength(s) <= 256) return s;
  const bytes = Buffer.from(s);
  let end = 256;
  while (end && (bytes[end] & 192) === 128) end--;
  return bytes.toString('utf8', 0, end);
}
const lastRow = ({ table, offset, stale, file }) =>
  Math.min(table.total, offset + (stale && !file ? 40 : 100));
function gridCount({ table, offset, stale, file }, stream = false) {
  const n = table.total;
  const total = digits(n) + (stream ? '+' : '') + (n === 1 ? ' row' : ' rows');
  if (n <= 100 && !stale) return total;
  const last = lastRow({ table, offset, stale, file });
  return digits(offset + 1) + (last > offset + 1 ? '-' + digits(last) : '') + ' out of ' + total;
}
const visibleRows = (view) => Math.max(1, Math.floor((view.rect[3] - 54) / 28));
const indexWidth = (model) => Math.max(52, 20 + String(lastRow(model)).length * 8);
const width = (model, i) => model.widths[i] || 200;
function rightEdge(model, view, end = model.widths.length) {
  let room = view.rect[2] - indexWidth(model) - 12;
  let left = end;
  while (left && (left === end || width(model, left - 1) <= room)) room -= width(model, --left);
  return left;
}
function initial(table, old) {
  return {
    table,
    offset: 0,
    top: 0,
    left: 0,
    order: [],
    filter: '',
    selection: '',
    stale: false,
    widths: table.names.map((n, i) => (old?.table.names[i] === n ? old.widths[i] : 0)),
  };
}
function advance(model, command, want, view) {
  if (command.op === 'query') return initial(want.table, model);
  const next = { ...model, widths: [...model.widths] };
  for (const key of ['order', 'filter', 'offset', 'table', 'top', 'stale'])
    if (want[key] !== undefined) next[key] = want[key];
  if (want.selection !== undefined) {
    next.selection = want.selection;
    next.stats = want.stats;
  }
  if (command.op === 'resize')
    next.widths[command.col - 1] = width(next, command.col - 1) + command.delta;
  if (command.op === 'reset') next.widths[command.col - 1] = 0;
  if (command.op === 'pan') next.left = Math.min(model.left + command.count, rightEdge(next, view));
  if (command.op === 'scroll') {
    switch (command.direction) {
      case 'up':
        next.top = 0;
        break;
      case 'down':
        next.top = 100 - visibleRows(view);
        break;
      case 'right':
        next.left = rightEdge(next, view);
        break;
      case 'left':
        next.left = 0;
        break;
    }
  }
  if (command.key === 'shift+Right') next.left = rightEdge(next, view, 7);
  switch (want.top) {
    case 'range':
      next.top = Math.max(0, 37 - visibleRows(view));
      break;
    case 'back':
      next.top = Math.max(next.offset, next.table.total - 100 - visibleRows(view));
      break;
    case 'end':
      next.top = next.table.total - visibleRows(view);
      break;
  }
  return next;
}

function cacheFor(model) {
  const { table, top, left, widths, order, filter } = model;
  const size = Math.min(
    40,
    Math.floor(4096 / table.names.length),
    table.total - top,
    model.offset + 128 - top,
  );
  return {
    headers: table.names,
    types: table.types,
    rows: range(size, (i) => table.row(top + i).map(preview)),
    total: table.total,
    offset: top,
    top,
    left,
    widths,
    order,
    filter,
  };
}
const blank = {
  headers: [],
  types: [],
  rows: [],
  offset: 0,
  top: 0,
  left: 0,
  total: 0,
  widths: [],
  order: [],
  filter: '',
};

function verifyView(model, view, want, seen, expect, stream = false) {
  const { table, order, offset, left, top, stale, selection, stats } = model;
  const { names, types, total } = table;
  const count = gridCount(model, stream);
  const prefix =
    'Result grid. ' +
    count +
    '. ' +
    names.length +
    (names.length === 1 ? ' column. ' : ' columns. ');
  const selected = prefix + (selection ? selection + '.' : 'Use arrow keys to select a cell.');
  expect(
    view.grid === selected || (selection && view.grid.startsWith(selected + ' ')),
    'grid selection or count ' + view.grid,
  );
  // A multi-row selection has its own count beside that of the pages.
  const counts = /^\d+ rows$/.test(selection) ? [selection, count] : [count];
  expect(equal([...view.footer].sort(), counts.sort()), 'footer ' + JSON.stringify(view.footer));
  if (stream) expect(!view.controls.length, 'actions available while still reading');
  if (!selection) expect(view.summary.length === 0, 'summary survived clearing the selection');
  const one = /^Row (\d+) {3}· {3}Column (\d+)$/.exec(selection);
  if (one) {
    const i = Number(one[1]) - 1,
      j = Number(one[2]) - 1;
    const raw = preview(table.row(i)[j]);
    const value = raw === null ? 'SQL NULL' : raw === '' ? 'Empty string' : clean(raw);
    expect(
      view.grid === selected + ' ' + clean(names[j]) + ', ' + types[j] + '. ' + value,
      'wrong active cell or raw value',
    );
  }
  if (stats) {
    const footer = view.summary[0]?.replace(/\s+/g, ' ');
    expect(
      view.grid === selected + ' ' + stats &&
        view.summary.length === 1 &&
        footer &&
        clipped(footer, stats),
      'selection aggregate ' + view.grid + ' / ' + footer,
    );
  }
  if (want.focus) expect(view.focused, 'keyboard focus left the grid');
  if (want.tips)
    expect(equal(view.tips, want.tips), 'unexpected tooltip ' + JSON.stringify(view.tips));
  if (!stream) {
    const controls = {
      'Saved preview': stale,
      'Run script': stale && !model.file,
      Refresh: !stale || Boolean(model.file),
      'No rows': total === 0,
      'Next page': !stale && offset + 100 < total,
      'Previous page': !stale && offset > 0,
      'Row #': !stale && total > 500,
      Go: !stale && total > 500,
    };
    for (const [name, visible] of Object.entries(controls))
      expect(view.controls.includes(name) === visible, 'wrong availability of ' + name);
    expect(
      view.controls.includes('Filter rows') === !stale &&
        view.controls.includes('Copy table') === !stale,
      'unexpected grid controls',
    );
  }
  const [x, y, w, h] = view.rect;
  check(
    view.rect.length === 4 &&
      view.rect.every(Number.isSafeInteger) &&
      x >= 0 &&
      y >= 0 &&
      w >= 100 &&
      h >= 82,
    'Invalid viewport geometry',
  );
  const index = indexWidth(model);
  let pos = x + index;
  const headers = [];
  for (let i = left; i < names.length && pos <= x + w - 12 - 80; i++) {
    const size = Math.min(x + w - 12 - pos, width(model, i));
    const sort = order.findIndex((k) => Math.abs(k) === i + 1);
    const marker =
      sort < 0 ? '↕' : (order[sort] > 0 ? '↑' : '↓') + (order.length > 1 ? sort + 1 : '');
    headers.push({
      label: clean(names[i]) + ', ' + types[i] + ', column ' + (i + 1),
      rect: [pos, y, size, 42],
      order: marker,
    });
    pos += size;
  }
  expect(
    headers.length > 0 && view.headers.length === headers.length,
    'missing or stale visible headings',
  );
  for (const [i, header] of headers.entries()) {
    const shown = view.headers[i];
    expect(
      shown &&
        shown.label === header.label &&
        clipped(shown.title, clean(names[i + left])) &&
        shown.order === header.order &&
        equal(shown.rect, header.rect),
      'heading ' + (left + i + 1) + ' ' + JSON.stringify(shown),
    );
  }
  const visible = Math.min(
    total - top,
    offset + (stale && !model.file ? 40 : 100) - top,
    visibleRows(view),
  );
  const ordinals = range(Math.min(visible, 5), (i) => i);
  if (visible > 5) ordinals.push(visible - 1);
  expect(view.rows.length === ordinals.length, 'wrong number of rendered rows');
  for (const [k, r] of ordinals.entries()) {
    const row = view.rows[k],
      number = top + r + 1;
    const line = y + 42 + r * 28;
    expect(
      row?.index === String(number) &&
        equal(row.rect, [x, line, index, 28]) &&
        row.cells.length === headers.length,
      'row ' + number + ' position or width',
    );
    if (!row) continue;
    const values = table.row(number - 1);
    for (const [i, header] of headers.entries()) {
      const cell = row.cells[i],
        j = left + i;
      const expected = display(preview(values[j]), types[j]);
      const full = cell?.text === expected;
      const aligned = equal(cell?.rect, [header.rect[0], line, header.rect[2], 28]);
      expect(
        aligned && (full || (!want.complete && clipped(cell?.text ?? '', expected))),
        'row ' + number + ' column ' + (j + 1) + ' displayed ' + JSON.stringify(cell),
      );
      if (aligned && full && view.headers[i]?.title === clean(names[j]))
        seen.add(number + ':' + (j + 1));
    }
  }
}

// Each pointer coordinate must still identify the requested ordinal in the
// preceding viewport, including duplicate headings and recycled virtual rows.
const center = ([x, y, w, h]) => [x + Math.floor(w / 2), y + Math.floor(h / 2)];
function checkPoint(command, previous, event, require) {
  const position = (row, col) => {
    const { headers, rows } = previous;
    const i = headers.findIndex((c) => c.label.endsWith(', column ' + col));
    const line = rows.find((r) => r.index === String(row));
    const rect = row ? (col ? line?.cells[i]?.rect : line?.rect) : headers[i]?.rect;
    require(rect, 'point outside previous viewport');
    const [x, y, w, h] = rect;
    return [
      x + (['resize', 'reset'].includes(command.op) ? w - 4 : Math.floor(w / 2)),
      y + Math.floor(h / 2),
    ];
  };
  if (command.op === 'scroll') {
    const [x, y, w, h] = previous.rect;
    const expected = {
      right: [x + w - 16, y + h - 6],
      left: [x + 56, y + h - 6],
      down: [x + w - 6, y + h - 16],
      up: [x + w - 6, y + 46],
    };
    require(equal(event.start, expected[command.direction]), 'wrong scrollbar input');
    return;
  }
  const from = position(command.row, command.col);
  const to = command.to
    ? position(...command.to)
    : command.delta
      ? [from[0] + command.delta, from[1]]
      : null;
  require(equal(event.start, from) && equal(event.end, to), 'wrong pointer coordinates');
}

export function verifyGridTrace(id, events, platform, binary, frames) {
  const commands = gridInputs([id])[id];
  const failures = [],
    observed = [],
    effects = [],
    hosts = [];
  const tabs = new Map(),
    pids = new Set(),
    seen = new Set();
  const sources = commands[0].sample ? [['regional_sales_metrics_2024', sampleFile]] : [];
  let model,
    prior,
    launch,
    csv,
    interrupted = false;
  const expect = (ok, reason) => {
    if (!ok && failures.length < 6) failures.push(reason);
  };
  const require = (ok, reason) => check(ok, id + ' ' + reason);
  const capture = (name, digest) => {
    require(hash(digest) &&
      frames.get(name) === digest &&
      frames.delete(name), 'missing or changed ' + name);
  };
  for (const [i, event] of events.entries()) {
    const command = commands[i],
      want = plans[id][i]?.expect;
    require(command &&
      Number.isSafeInteger(event.ns) &&
      event.ns > (events[i - 1]?.ns ?? 0), 'missing or disordered events');
    if (event.event === 'interrupted') {
      const allowed = [
        command.frame,
        {
          query: 'stream.png',
          popup: 'dialog.png',
          inspect: 'inspector.png',
          chart: 'chart.png',
          export: 'values.' + (command.format ?? 'CSV').toLowerCase(),
        }[command.op],
      ];
      for (const [name, digest] of Object.entries(event.partial ?? {})) {
        require(allowed.includes(name), 'unexpected partial output');
        capture(name, digest);
      }
      require(i === events.length - 1 &&
        event.step === i &&
        typeof event.reason === 'string' &&
        event.reason &&
        event.name ===
          (event.partial?.['frame.png'] || commands.slice(0, i).some((c) => c.frame === 'frame.png')
            ? 'interrupted.png'
            : 'frame.png'), 'invalid interruption');
      capture(event.name, event.frame);
      failures.push('Interrupted at ' + command.op + ' ' + event.reason);
      interrupted = true;
      break;
    }
    const { op } = command;
    const { state, view } = event;
    require(event.event === op && equal(event.command, command), 'unexpected input ' +
      i +
      ' ' +
      op);
    require(state &&
      Number.isSafeInteger(state.tab) &&
      state.tab > 0 &&
      state.name &&
      hash(state.document) &&
      /^\d+$/.test(state.recent) &&
      Number.isSafeInteger(state.runs) &&
      state.runs >= 0 &&
      state.tabs.includes(state.tab) &&
      new Set(state.tabs).size === state.tabs.length, 'invalid tab state');
    if (command.csv) {
      const { source } = event;
      require(!csv &&
        source?.sha256 === scoreHash(want.table) &&
        Number.isSafeInteger(source.inode) &&
        source.inode > 0 &&
        Number.isSafeInteger(source.device), 'wrong CSV input');
      csv = source;
      sources.push(['scores', 'scores.csv']);
      expect(
        event.kind === 'file' &&
          state.name === 'scores' &&
          state.document === sha256('SELECT *\nFROM data') &&
          state.runs === 0,
        'wrong preview document',
      );
      observed.push('scores.csv ' + state.cache.total + ' rows ' + source.sha256.slice(0, 12));
    }
    if (csv) {
      expect(event.binding === 'scores', 'lost the scores.csv binding');
      if (['reload', 'unavailable', 'quit'].includes(op))
        expect(equal(event.source, csv), 'CSV identity or bytes changed');
    }
    expect(equal(state.sources, sources), 'source registration changed');
    if (command.frame) capture(command.frame, event.frame);
    else require(event.frame === undefined, 'unrequested capture');
    if (op === 'launch' || op === 'quit') {
      expect(event.seed === seed && event.sample === sha256(sample), 'modified input files');
    }
    if (op === 'launch') {
      const files = i
        ? []
        : command.csv
          ? ['scores.csv']
          : [...(command.sample ? [sampleFile] : []), 'Grid.sql'];
      require(!launch &&
        event.binary === binary &&
        hash(binary) &&
        event.display === platform.slice(6) &&
        ['linux-x11', 'linux-wayland'].includes(platform) &&
        event.arch === 'x86_64' &&
        event.os?.startsWith('Linux ') &&
        event.cpu &&
        Number.isSafeInteger(event.pid) &&
        event.pid > 0 &&
        !pids.has(event.pid) &&
        equal(event.files, files), 'wrong installed process, desktop or input paths');
      pids.add(event.pid);
      launch = event;
      if (!i) {
        expect(equal(state.tabs, [state.tab]), 'profile not fresh');
        if (command.csv) model = { ...initial(want.table), file: true };
        else
          expect(
            state.name === 'Grid' && state.document === seed && state.runs === 0,
            'wrong seed document',
          );
      } else {
        expect(equal(state, prior.closed), 'restart changed the active tab or replayed SQL');
        model = { ...model, stale: true, selection: '', stats: undefined };
        effects.push(
          'restored ' + state.cache.rows.length + ' saved rows at ' + state.cache.offset,
        );
      }
    } else if (op === 'quit') {
      require(launch &&
        event.exit === 0 &&
        event.lock === false &&
        /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
        hash(event.workspace) &&
        hash(event.database), 'missing clean exit or installed renderer');
      expect(
        equal(state, prior.state) && equal(event.closed, state),
        'workspace changed during shutdown',
      );
      expect(equal(event.spill, []), 'spill files left after quit');
      hosts.push(installedHost(launch, event, platform));
      launch = undefined;
      prior = event;
      continue;
    } else if (op === 'open') {
      require(event.button === 'Add data source' &&
        event.choose === 'Add files' &&
        event.open === 'Open', 'wrong source controls');
      expect(
        !tabs.has(state.tab) && equal(state.tabs, [...prior.state.tabs, state.tab]),
        'source replaced a query tab',
      );
      model = { ...initial(want.table), file: true };
    } else if (op === 'close_busy') {
      const saved = tabs.get(state.tab);
      const old = prior.state;
      const { copy, page } = event;
      require(copy?.button === 'ctrl+c' &&
        copy.progress === 'Copy selection' &&
        copy.stop === 'Cancel' &&
        page?.button === 'Next page' &&
        /^Loading page(?:…|\s+\d+%)$/.test(page.progress) &&
        page.stop === 'Close ' + old.name, 'wrong cancel or close controls');
      expect(
        event.notice === 'Copy cancelled' &&
          [event.before, event.after, event.clipboard].every((value) =>
            equal(value, payload(command.sentinel)),
          ),
        'cancelled copy replaced the clipboard',
      );
      expect(
        saved &&
          state.tab !== old.tab &&
          equal(
            state.tabs,
            old.tabs.filter((t) => t !== old.tab),
          ) &&
          state.name === saved.state.name &&
          state.document === saved.state.document &&
          state.runs === saved.state.runs &&
          equal(state.defaults, saved.state.defaults),
        'closing a busy tab changed the destination tab',
      );
      expect(
        equal(event.readers, []) && equal(event.spill, []),
        'reader or spill survived closing the busy tab',
      );
      model = saved?.model;
      effects.push(
        'Cancelled ' +
          copy.progress +
          ' and closed ' +
          old.name +
          ' during ' +
          page.progress +
          ' with unchanged clipboard and no open spill files',
      );
    } else if (op === 'tab') {
      require(event.button === command.target, 'wrong tab action');
      const create = command.target === 'Create new query';
      const saved = tabs.get(state.tab);
      expect(
        state.tab !== prior.state.tab &&
          equal(state.tabs, create ? [...prior.state.tabs, state.tab] : prior.state.tabs),
        'wrong tab list',
      );
      if (create) {
        expect(
          !saved && state.document === sha256('') && state.runs === 0,
          'new query reused another tab',
        );
      } else {
        expect(
          saved &&
            state.name === command.target &&
            state.document === saved.state.document &&
            state.runs === saved.state.runs &&
            equal(state.cache, saved.state.cache),
          'tab lost a parked result',
        );
      }
      model = saved?.model;
    } else {
      require(launch && prior, 'missing installed launch');
      const old = prior.state;
      expect(
        old.tab === state.tab && old.name === state.name && equal(state.tabs, old.tabs),
        'action switched tabs',
      );
      if (op === 'query') {
        require(event.editor === command.sql &&
          event.button === 'Run all', 'wrong SQL editor input');
        // A recent autosave of the same text can coalesce the version entry.
        expect(
          state.document === sha256(command.sql) &&
            BigInt(state.recent) > BigInt(old.recent) &&
            (state.runs === old.runs || state.runs === old.runs + 1),
          'SQL edit or fresh execution missing',
        );
        if (command.first) {
          const { grid, footer, progress } = event.first;
          require(typeof grid === 'string' &&
            Array.isArray(footer) &&
            footer.length === 1 &&
            grid.startsWith('Result grid. ' + footer[0] + '. '), 'missing initial range');
          if (footer[0].includes('+')) {
            expect(
              grid ===
                'Result grid. ' + footer[0] + '. 1 column. Use arrow keys to select a cell.' &&
                event.first.next === true &&
                Array.isArray(progress) &&
                progress.length <= 1 &&
                progress.every((text) => /^Reading rows(?:…|\s+\d+%)$/.test(text)),
              'initial lower bound with wrong query progress or without Next page',
            );
          }
          observed.push('First displayed ' + footer[0]);
        }
        const { headers, types, total } = state.cache;
        observed.push(
          total +
            ' rows, ' +
            headers.length +
            ' columns (' +
            headers.slice(0, 4).join(', ') +
            '), ' +
            types.slice(0, 4).join(', '),
        );
      } else {
        expect(
          old.recent === state.recent &&
            old.document === state.document &&
            old.runs === state.runs &&
            equal(old.defaults, state.defaults),
          'query replay, edit or session change during ' + op,
        );
      }
      model = advance(model, command, want, view);
      if (command.stream) {
        const { first, view: partial, progress, after, frame } = event.stream;
        capture('stream.png', frame);
        const bound = (label) => {
          require(typeof label === 'string', 'missing streaming grid');
          const n = Number(label.match(/out of ([\d,]+)\+ rows/)?.[1]?.replaceAll(',', ''));
          expect(
            label ===
              'Result grid. 1-100 out of ' +
                digits(n) +
                '+ rows. 2 columns. Use arrow keys to select a cell.',
            'wrong streaming range ' + label,
          );
          return n;
        };
        const start = bound(first),
          count = bound(partial.grid),
          later = bound(after);
        require(Number.isSafeInteger(event.rss) && event.rss > 0, 'missing high-water RSS');
        expect(
          start > 100 &&
            count >= start &&
            later >= count &&
            later < model.table.total &&
            String(count).length === String(later).length &&
            progress.length === 1 &&
            /^Reading rows(?:…|\s+\d+%)$/.test(progress[0]),
          'missing in-progress lower bound',
        );
        if (count > 100)
          verifyView(
            initial({ ...model.table, total: count }),
            partial,
            {},
            new Set(),
            expect,
            true,
          );
        expect(event.rss < 1024 * 1024, 'peak RSS exceeded 1024 MiB');
        observed.push(
          first +
            ' ' +
            progress.join(' ') +
            ' measured ' +
            digits(count) +
            '+ to ' +
            digits(later) +
            '+ rows, HWM ' +
            event.rss +
            ' KiB',
        );
      }
      if (op === 'interrupt_refresh') {
        require(event.button === 'Refresh' &&
          event.stop === 'Escape', 'wrong refresh or cancellation control');
        expect(
          event.notice === 'Query cancelled.' && equal(state.cache, old.cache),
          'cancelled refresh lost the prior page',
        );
        effects.push(
          event.button + ' ' + event.stop + ' ' + event.notice + ' ' + view.footer.join(' '),
        );
      }
      if (op === 'idle') {
        require(event.ns - prior.ns >= command.ms * 1e6, 'missing idle interval');
        expect(equal(state.cache, old.cache), 'file scan reset the recovered page');
        effects.push('Kept ' + view.footer.join(' ') + ' after ' + command.ms + ' ms without input');
      }
      if (op === 'unavailable') {
        require(event.button === 'Next page' &&
          event.missing === true, 'missing later-page failure');
        expect(
          event.saved === 'Saved preview' &&
            event.notice.includes('This source is missing.') &&
            equal(state.cache, old.cache) &&
            equal(event.readers, []),
          'lost prior page, error, or source handle',
        );
        effects.push(event.notice + ' ' + view.footer.join(' ') + ' ' + event.saved);
      }
      if (op === 'reload') {
        require(event.button === 'Refresh', 'wrong source retry control');
        expect(
          model.file && equal(event.readers, []) && view.controls.includes('Copy table'),
          'source still unavailable after retry',
        );
        effects.push('Refreshed same CSV identity without outstanding readers');
      }
      if (id === 'duck.count' && !model.file) {
        expect(equal(state.defaults, memory), 'wrong shadow catalog or search path');
      }
      if (['point', 'resize', 'drag', 'hover', 'reset', 'scroll'].includes(op))
        checkPoint(command, prior.view, event, require);
      if (op === 'click') require(event.button === command.target, 'wrong command button');
      if (op === 'pan')
        require(equal(event.points, range(command.count, () => center(prior.view.rect))), 'wheel missed the grid');
      if (op === 'window')
        expect(equal(event.window.slice(2), command.size), 'wrong window dimensions');
      if (op === 'text') require(event.field === command.text, 'wrong filter input');
      if (want.draft)
        expect(view.controls.includes('Clear filter'), 'refresh discarded draft filter');
      if (op === 'popup') {
        require(event.button === 'Export…' &&
          event.field === 'Destination', 'dialog never had focus');
        capture('dialog.png', event.dialog);
        effects.push('Escape dismissed the focused ' + event.field + ' field');
      }
      if (op === 'chart') {
        require(event.button === 'Chart' && event.back === '‹ Table', 'wrong chart action');
        capture('chart.png', event.render);
        expect(
          event.chart === 'Bar chart, 4 points. Use arrow keys to inspect values.',
          'wrong chart grouping',
        );
        observed.push(event.chart);
      }
      if (op === 'copy') {
        const { mode, sentinel } = command;
        const viaButton = mode === 'table' || mode === 'paste';
        require(event.trigger === (viaButton ? 'Copy table' : 'ctrl+c') &&
          equal(event.before, payload(sentinel)), 'wrong clipboard trigger or initial owner');
        const expected =
          typeof want.clipboard === 'function' ? want.clipboard() : payload(want.clipboard);
        expect(
          equal(expected, event.clipboard) &&
            equal(event.pasted, mode === 'paste' ? expected : null),
          'wrong clipboard bytes or independent paste ' +
            JSON.stringify(event.clipboard).slice(0, 200),
        );
        if (mode === 'denied')
          expect(
            view.controls.includes(
              'Clipboard text cannot contain NUL. Export this value to a file.',
            ) && !view.controls.includes('Cell copied'),
            'clipboard error missing or misleading',
          );
        if (mode === 'editor') expect(!view.focused, 'grid still owns focus');
        effects.push(
          event.trigger +
            ' ' +
            mode +
            ' ' +
            event.clipboard.bytes +
            ' bytes ' +
            event.clipboard.sha256.slice(0, 12),
        );
      }
      if (op === 'inspect') {
        capture('inspector.png', event.inspector);
        expect(
          ['Copy value', 'before\\0after', '12 bytes'].every((s) => event.detail.includes(s)),
          'inspector lost the complete NUL-containing value',
        );
      }
      if (op === 'export') {
        const format = command.format ?? 'CSV';
        require(event.button === 'Export…' &&
          event.format === format &&
          event.action === 'Export' &&
          event.destination === 'values.' + format.toLowerCase(), 'wrong export controls');
        capture(event.destination, event.export);
        if (id === parquetCase)
          expect(
            event.precision ===
              'PondPilot writes HUGEINT, UHUGEINT and BIGNUM as text to preserve every digit.',
            'missing Parquet type disclosure',
          );
        if (want.csv) expect(sha256(want.csv) === event.export, 'wrong CSV data');
        effects.push(event.destination + ' SHA-256 ' + event.export);
      }
      if (want.stats) observed.push(view.grid);
      if (['resize', 'reset', 'scroll'].includes(op))
        effects.push(
          op +
            ' at row ' +
            (state.cache.top + 1) +
            ', column ' +
            (state.cache.left + 1) +
            ', widths ' +
            state.cache.widths.slice(0, 4).join(','),
        );
    }
    expect(
      equal(state.cache, model ? cacheFor(model) : blank),
      'wrong saved schema, values, order, widths or preview at ' + i,
    );
    if (model) {
      require(view &&
        Array.isArray(view.headers) &&
        Array.isArray(view.rows), 'missing grid viewport');
      verifyView(model, view, want, seen, expect);
      if (id === '01ca9aa29ffb9f44' && op !== 'query' && op !== 'window') {
        expect(view.rect[1] === prior.view.rect[1], 'scroll moved header');
      }
      if (id === '0c08f37cbd4ffaa3') {
        const full = width(model, 0) > 200;
        expect(
          full
            ? view.rows[0].cells[0].text === long && !view.tips.length
            : view.rows[0].cells[0].text.endsWith('…'),
          'stale clipping or tooltip',
        );
      }
    } else expect(view === null, 'blank tab retained a visible table');
    tabs.set(state.tab, { model, state });
    prior = event;
  }
  require((interrupted || (!launch && events.length === commands.length)) &&
    !frames.size, 'missing steps or unmatched artifacts');
  require(hosts.every((host) => equal(host, hosts[0])), 'mixed installed hosts');
  if (!interrupted) {
    if (id === overlap || id === 'duck.page-alias') {
      const initial = events.find((e) => e.first).first.footer[0];
      const pages = events
        .filter((e) => ['Next page', 'Previous page'].includes(e.button))
        .slice(0, 2);
      const ranges = [initial, ...pages.map((e) => e.view.footer[0])].join(' → ');
      expect(
        initial === '1-100 out of 101+ rows',
        'Expected a first range of 1-100 out of 101+ rows. Observed ' + ranges,
      );
      expect(seen.has('1:1') && seen.has('2:1') && seen.has('101:1'), 'missing boundary values');
      observed.push(ranges);
    }
    if (id === '1a50bcd9f1fe4923')
      expect(seen.size === 40, 'did not render every typed cell and NULL');
    if (id === '2c4c21e1497f4aa9')
      expect(seen.size === special.length, 'did not render all special headings and cells');
    if (id === '01ca9aa29ffb9f44')
      for (const n of [1, 100])
        for (let c = 1; c <= 5; c++) expect(seen.has(n + ':' + c), 'incomplete narrow table scan');
    effects.push(
      seen.size +
        ' distinct measured cells, ' +
        tabs.size +
        ' tabs, ' +
        hosts.length +
        ' clean exits with original fixture hashes',
    );
  }
  return {
    host: hosts[0],
    result: failures.length
      ? { status: 'failed', reason: failures.join(' | ') }
      : { status: 'passed', observed: observed.join(' | '), effects: effects.join(' | ') },
  };
}

export function gridResults(dir, platform, binary, ids = gridIds) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed grid case folders');
  const cases = [];
  let host;
  for (const id of ids) {
    const path = join(folder, id);
    const log = file(path, 'input.log');
    const [header, ...events] = log
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    check(
      header.id === id && header.platform === platform && header.installedSha256 === binary,
      'Mismatched grid trace ' + id,
    );
    const captures = readdirSync(path).filter((name) => name !== 'input.log');
    const frames = new Map(captures.map((name) => [name, sha256(file(path, name))]));
    const table = references.get(id);
    let reference;
    if (table && events.at(-1)?.event !== 'interrupted') {
      reference = JSON.parse(file(path, 'reference.json').toString('utf8'));
      check(
        reference.input === sha256(log) &&
          reference.query === sha256(referenceInput(id, table)) &&
          reference.parquet === (id === parquetCase ? frames.get('values.parquet') : null) &&
          frames.delete('reference.json'),
        'Mismatched independent reader input ' + id,
      );
    }
    const actual = verifyGridTrace(id, events, platform, binary, frames);
    if (reference) {
      const types = id === parquetCase ? ['DECIMAL(38,0)', 'DECIMAL(5,2)', 'VARCHAR'] : table.types;
      const expected = range(table.total, (i) => ({
        version: 'v2.0.1',
        zone: 'UTC',
        types,
        cells: table.row(i),
      }));
      if (!equal(reference.rows, expected))
        actual.result = {
          status: 'failed',
          reason: 'DuckDB 2.0.1 reference schema or values differ for ' + id,
        };
      else if (actual.result.status === 'passed')
        actual.result.effects +=
          ' | Independent DuckDB 2.0.1 reader matched ' + table.total + ' rows in UTC';
    }
    if (actual.host) {
      host ??= actual.host;
      check(equal(actual.host, host), 'Mixed installed grid hosts');
    }
    cases.push(actual.result);
  }
  check(host, 'No complete installed grid lifetimes on ' + platform);
  return { host, cases };
}
