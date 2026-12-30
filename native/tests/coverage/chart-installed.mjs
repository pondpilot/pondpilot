// The sandbox sees only inputs. Recompute the reference rows, every announced
// series, and the geometry of the actual clipboard and saved PNGs on the host.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { curveMonotoneX } from 'victory-vendor/d3-shape';
import { file, installedHost } from './installed.mjs';
import { registries } from './registries.mjs';
import { check, read, sameSet, sha256 } from './source.mjs';

const web = registries();
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const text = (value) => (value === null ? null : String(value));
function table(sql, schema, total, row) {
  const columns = schema.split(' ').map((column) => column.split(':'));
  return {
    sql,
    total,
    headers: columns.map(([name]) => name),
    types: columns.map(([, type]) => type || 'BIGINT'),
    row: (i) => row(i).map(text),
  };
}
const pairs = (sql, rows, schema = 'x:INTEGER y:INTEGER') =>
  table(sql, schema, rows.length, (i) => rows[i]);
const sales = table(
  'SELECT i%3 AS x, i+1 AS y, (i%2)::VARCHAR AS g FROM range(300) t(i) ORDER BY i',
  'x y g:VARCHAR',
  300,
  (i) => [i % 3, i + 1, i % 2],
);
const spec = read('tests/integration/data-viewer/chart-view.spec.ts');
const source = table(
  spec.match(/const LARGE_SOURCE_QUERY =\s*'([^']+)';/)[1],
  'category:VARCHAR amount',
  500,
  (i) => [i % 5, i],
);
const contract = table(
  'SELECT (i % 5)::VARCHAR AS category, i AS amount, (i%2)::VARCHAR AS g FROM range(0, 500) AS t(i);',
  'category:VARCHAR amount g:VARCHAR',
  500,
  (i) => [i % 5, i, i % 2],
);
const small = pairs('SELECT * FROM (VALUES (1,7),(2,3)) t(x,y)', [
  [1, 7],
  [2, 3],
]);
const empty = pairs('SELECT 1 AS x, 2 AS y WHERE false', []);
const nulls = pairs('SELECT * FROM (VALUES (1,4),(1,NULL),(NULL,50),(2,9)) t(x,y)', [
  [1, 4],
  [1, null],
  [null, 50],
  [2, 9],
]);
const large = table('SELECT i AS x, i+1 AS y FROM range(1000000) t(i)', 'x y', 1_000_000, (i) => [
  i,
  i + 1,
]);
const keyed = (key, ...values) => ({ key: String(key), values });
const single = (column, list) => list.map(([key, value]) => keyed(key, [column, value]));
const totals = single(
  'amount',
  range(5, (i) => [i, 24750 + 100 * i]),
);
const two = single('y', [
  [1, 7],
  [2, 3],
]);
const finite = single('y', [
  [1, 4],
  [2, 9],
]);
const grouped = (rows, average = false) => {
  const all = range(rows.total, (i) => rows.row(i));
  return [...new Set(all.map(([x]) => x))].map((key) =>
    keyed(
      key,
      ...['0', '1'].map((g) => {
        const ys = all.filter(([x, , group]) => x === key && group === g).map(([, y]) => Number(y));
        return [g, ys.reduce((a, b) => a + b, 0) / (average ? ys.length : 1)];
      }),
    ),
  );
};
const combined = grouped(sales);
const byX = range(3, (i) => range(100, (j) => i + 1 + 3 * j));
const aggregates = {
  none: single(
    'y',
    byX.flatMap((values, x) => values.map((y) => [x, y])),
  ),
  sum: single('y', [
    [0, 14950],
    [1, 15050],
    [2, 15150],
  ]),
  avg: single('y', [
    [0, 149.5],
    [1, 150.5],
    [2, 151.5],
  ]),
  count: single('y', [
    [0, 100],
    [1, 100],
    [2, 100],
  ]),
  min: single('y', [
    [0, 1],
    [1, 2],
    [2, 3],
  ]),
  max: single('y', [
    [0, 298],
    [1, 299],
    [2, 300],
  ]),
};
const types = {
  bar: 'Bar',
  line: 'Line',
  scatter: 'Scatter',
  pie: 'Pie',
  area: 'Area',
  'stacked-bar': 'Stacked bar',
  'horizontal-bar': 'Horizontal bar',
};
const sorts = {
  'Default order': 'Default',
  'X ascending': 'XAsc',
  'X descending': 'XDesc',
  'Y ascending': 'YAsc',
  'Y descending': 'YDesc',
};
const blank = {
  kind: 'Bar',
  x: '',
  y: '',
  group_by: '',
  aggregation: 'Sum',
  sort: 'Default',
  title: '',
  x_label: '',
  y_label: '',
  scheme: 'Default',
  additional_y: [],
  configured: false,
};
const config = (x, y, extra = {}) => ({ ...blank, x, y, configured: true, ...extra });
const chartKind = (kind) => types[kind].replace(' bar', '');
const series = (kind, points) =>
  kind === 'pie' ? points.toSorted((a, b) => b.values[0][1] - a.values[0][1]) : points;
const count = (points) => points.reduce((n, p) => n + p.values.length, 0);

const step = (op, args = {}, expect = {}) => ({ command: { op, ...args }, expect });
const launch = (options = {}) => step('launch', options);
const quit = step('quit');
const script = (...steps) => [launch(), ...steps, quit];
const query = (source, chart = false) => step('query', { sql: source.sql, chart }, { source });
const open = (suggested) => step('open', {}, { suggested });
const cell = step('cell');
const back = step('table');
const next = step('page', { target: 'Next page' });
const create = step('tab', { target: 'Create new query' });
const first = step('tab', { target: 'Plot' });
const choose = (target, value, options) => step('choose', { target, value }, options);
const xAxis = (value, choices) => choose('X-axis', value, { choices });
const yAxis = (value, choices) => choose('Y-axis', value, { choices });
const group = (value, choices) => choose('Group by', value, { choices });
const sort = (value) => choose('Sort', value);
const aggregation = (value) => choose('Aggregation', value);
const select = (type) => step('kind', { target: types[type] });
const click = (target) => step('click', { target });
const full = click('Fullscreen');
const light = click('Switch light or dark mode');
const exit = click('Exit fullscreen');
const style = (fields) => step('style', fields);
const legend = (...names) => step('legend', {}, { names });
// Keyboard inspection records every value. Also capture the last tooltip,
// the first in each export pair, all wrapped labels and each raw-series block.
const details = (points, frame, settings, inspect = []) => {
  const args = { count: points.length };
  if (frame) args.frame = frame;
  if (inspect.length)
    args.captures = Object.fromEntries(
      inspect.map((i) => [i, frame.slice(0, -4) + '-' + (i + 1) + '.png']),
    );
  return step('points', args, { points, settings });
};
const view = (frame, notice) => step('view', { frame }, { notice });
// Pointer inputs are local to the two test desktop viewports. The host also
// checks that the target pixel actually belongs to the expected series.
function hover(target, points, index, frame) {
  return step(
    'hover',
    {
      x11: target(976, 360).map(Math.round),
      wayland: target(1076, 980).map(Math.round),
      frame,
    },
    { points, index },
  );
}
function firstMark(type) {
  return (w, h) => {
    if (type === 'horizontal-bar') return [210, h / 4];
    if (type === 'pie') return [w / 2 - 40, h / 4];
    if (type === 'bar' || type === 'stacked-bar') return [180, h * 0.6];
    const top = Math.min(h * 0.068, 28);
    const ticks = type === 'scatter' ? Math.min(h * 0.13, 54) : Math.min((h - 130) * 0.32, 100);
    return [89, 0.4 * top + 0.6 * (h - ticks)];
  };
}
const copy = (name, plot) => step('copy', { name: name + '-copy.png' }, { plot });
const save = (name, plot) => step('save', { name: name + '-save.png' }, { plot });
const image = (name, points, settings, inspect = [0]) => [
  view(name + '-plot.png'),
  details(points, name + '-detail.png', settings, inspect),
  copy(name, points),
  save(name, points),
];
const chooseSales = [query(sales), cell, open(config('g', 'x')), xAxis('x'), yAxis('y')];
const chooseSpec = [
  query(source),
  open(config('category', 'amount')),
  xAxis('category'),
  yAxis('amount'),
];
const plans = {
  '56e2686b07d14b49': script(
    ...chooseSpec,
    details(totals),
    step('settle', { frame: 'frame.png' }),
    details(totals),
    back,
  ),
  '32ff8ac66c94383c': script(
    ...chooseSpec,
    details(totals, 'chart.png'),
    back,
    step('page', { target: 'Next page', frame: 'frame.png' }),
    next,
    next,
    next,
  ),
};

for (const type of web.charts) {
  const id = 'chart.type.' + type;
  const stacked = type === 'stacked-bar';
  const title = 'Batch totals';
  const fields = type === 'pie' ? { title } : { title, x_label: 'Category', y_label: 'Amount' };
  const c = config('x', 'y', { kind: chartKind(type), group_by: stacked ? 'g' : '', ...fields });
  const points = series(type, stacked ? combined : aggregates.sum);
  plans[id] = script(
    ...chooseSales,
    ...(stacked ? [group('g'), legend('0', '1')] : []),
    select(type),
    full,
    style(fields),
    ...image('dark', points, c),
    exit,
    light,
    full,
    ...image('light', points, c),
    back,
    next,
    open(c),
    details(points, 'frame.png', c),
    back,
  );
  for (const [state, data, warning] of [
    ['empty', empty, 'No data to display'],
    ['nulls', nulls],
    ['large', large, 'Chart limit of 10,000 points exceeded'],
  ]) {
    const expected = config('x', 'y', { kind: chartKind(type) });
    plans[id + '.' + state] = script(
      query(small),
      open(),
      select(type),
      details(series(type, two), 'before.png', expected),
      query(data, true),
      ...(warning
        ? [view('frame.png', warning)]
        : [
            hover(firstMark(type), series(type, finite), 0, 'finite-hover.png'),
            details(series(type, finite), 'frame.png', expected),
          ]),
      back,
      ...(state === 'large' ? [next] : []),
      query(small),
      open(),
      details(series(type, two), 'recovered.png', expected),
      back,
    );
  }
}
for (const [key, name] of Object.entries(web.aggregates)) {
  const c = config('x', 'y', { kind: 'Line', aggregation: name, sort: 'XAsc' });
  plans['aggregate.' + key] = script(
    ...chooseSales,
    select('line'),
    aggregation(name),
    sort('X ascending'),
    details(aggregates[key], 'frame.png', c, key === 'none' ? [0, 100, 200] : []),
    back,
    next,
    open(c),
    details(aggregates[key], 'again.png', c),
    back,
  );
}
for (const [key, scheme] of Object.entries(web.palettes)) {
  const c = config('x', 'y', { kind: 'Line', group_by: 'g', scheme });
  plans['palette.' + key] = script(
    ...chooseSales,
    group('g'),
    select('line'),
    full,
    style({ scheme }),
    legend('0', '1'),
    ...image('dark', combined, c),
    exit,
    light,
    full,
    ...image('light', combined, c),
    back,
    create,
    query(small),
    open(config('x', 'y')),
    details(two),
    back,
    first,
    open(c),
    details(combined, 'frame.png', c),
    back,
  );
}
const grouped500 = grouped(contract, true);
const contractTitle = 'Average amount';
plans['669b2fb1787763fd'] = script(
  query(contract),
  next,
  cell,
  open(),
  xAxis('category'),
  yAxis('amount'),
  group('g'),
  aggregation('Average'),
  full,
  style({ title: contractTitle, scheme: 'Purple' }),
  ...web.charts.flatMap((type) => {
    const p =
      type === 'pie'
        ? series(
            type,
            single(
              'amount',
              range(5, (i) => [i, 247.5 + i]),
            ),
          )
        : grouped500;
    const c = config('category', 'amount', {
      kind: chartKind(type),
      group_by: 'g',
      aggregation: 'Average',
      title: contractTitle,
      scheme: 'Purple',
    });
    return [select(type), ...image(type, p, c)];
  }),
  back,
  create,
  query(small),
  open(config('x', 'y')),
  details(two),
  back,
  first,
  open(),
  details(grouped500, 'frame.png'),
  back,
);

const sample = read('docs/sample-data/regional_sales_metrics_2024.csv');
const [names, ...regionalRows] = sample
  .trim()
  .split('\n')
  .map((row) => row.split(','));
for (const row of regionalRows) row[4] = String(Number(row[4]));
const regions = ['North', 'West', 'South'];
const monthly = table(
  'SELECT *, total_orders >= 600 AS busy FROM regional_sales_metrics_2024',
  names.map((n, i) => n + (i < 2 ? ':VARCHAR' : i === 4 ? ':DOUBLE' : '')).join(' ') +
    ' busy:BOOLEAN',
  regionalRows.length,
  (i) => [...regionalRows[i], Number(regionalRows[i][3]) >= 600],
);
const months = [...new Set(regionalRows.map((r) => r[0]))];
const monthSeries = (suffix = '') =>
  months.map((month) =>
    keyed(
      month + suffix,
      ...regions.map((region) => [
        region,
        Number(regionalRows.find((r) => r[0] === month && r[1] === region)[2]),
      ]),
    ),
  );
const overridden = regions.map((region) =>
  keyed(
    region,
    ...[true, false]
      .map((flag) => [
        String(flag),
        regionalRows
          .filter((row) => row[1] === region && Number(row[3]) >= 600 === flag)
          .reduce((n, row) => n + Number(row[3]), 0),
      ])
      .filter(([, amount]) => amount > 0),
  ),
);
const regionCounts = single(
  'total_orders',
  regions.map((r, i) => [r, overridden[i].values.reduce((n, [, value]) => n + value, 0)]),
);
plans['chart.suggestions'] = [
  launch({ sample: true }),
  query(monthly),
  open(config('order_month', 'total_revenue', { group_by: 'region' })),
  details(monthSeries(), 'suggested.png'),
  xAxis('region', [...names, 'busy']),
  yAxis('total_orders', names.slice(2)),
  group('busy', [...names.slice(0, 2), 'busy']),
  legend('false', 'true'),
  details(overridden, 'frame.png', config('region', 'total_orders', { group_by: 'busy' })),
  group('No grouping'),
  details(regionCounts),
  xAxis('Clear X-axis'),
  yAxis('Clear Y-axis'),
  view('cleared.png', 'Configure your chart'),
  back,
  open(config('', '')),
  view('reopened.png', 'Configure your chart'),
  back,
  quit,
];
const sparse = pairs(
  "SELECT * FROM (VALUES ('A','red',2),('A','blue',-1),('B','red',3),('B',NULL,4)) t(category,color,amount)",
  [
    ['A', 'red', 2],
    ['A', 'blue', -1],
    ['B', 'red', 3],
    ['B', null, 4],
  ],
  'category:VARCHAR color:VARCHAR amount:INTEGER',
);
const sparsePoints = [keyed('A', ['red', 2], ['blue', -1]), keyed('B', ['red', 3], ['(NULL)', 4])];
plans['chart.group'] = script(
  query(sparse),
  open(),
  xAxis('category'),
  yAxis('amount'),
  group('color'),
  aggregation('Sum'),
  full,
  legend('(NULL)', 'blue', 'red'),
  details(sparsePoints, 'frame.png', undefined, [0]),
  copy('before', sparsePoints),
  sort('X descending'),
  legend('(NULL)', 'blue', 'red'),
  details(sparsePoints.toReversed(), 'descending.png', undefined, [0]),
  copy('after', sparsePoints.toReversed()),
  back,
);
const abc = [
  ['a', 10],
  ['b', 2],
  ['c', 20],
];
const sortedTable = pairs(
  "SELECT * FROM (VALUES ('a',10),('b',2),('c',20)) t(x,y)",
  abc,
  'x:VARCHAR y:INTEGER',
);
plans['chart.sort'] = script(
  query(sortedTable),
  open(),
  ...[
    ['Default order', [0, 1, 2]],
    ['X ascending', [0, 1, 2]],
    ['X descending', [2, 1, 0]],
    ['Y ascending', [1, 0, 2]],
    ['Y descending', [2, 0, 1]],
    ['Default order', [0, 1, 2]],
  ].flatMap(([name, order], i) => [
    sort(name),
    view('sort-' + i + '-plot.png'),
    details(
      single(
        'y',
        order.map((j) => abc[j]),
      ),
      i === 3 ? 'frame.png' : 'order-' + i + '.png',
      config('x', 'y', { sort: sorts[name] }),
    ),
  ]),
  back,
);
const pieRows = [20, 17, 15, 13, 11, 9, 7, 4, 2, 1, 1].map((v, i) => [
  String.fromCharCode(65 + i),
  v,
]);
const pieTable = (rows) =>
  pairs(
    'SELECT * FROM (VALUES ' +
      rows.map(([k, v]) => "('" + k + "'," + v + ')').join(',') +
      ') t(x,y)',
    rows,
    'x:VARCHAR y:INTEGER',
  );
const bucketed = single('y', [...pieRows.slice(0, 9), ['Other', 2]]);
const ten = single('y', pieRows.slice(0, 10));
plans['chart.pie-group'] = script(
  query(pieTable(pieRows)),
  open(),
  select('pie'),
  sort('X ascending'),
  full,
  view('grouped-plot.png'),
  details(bucketed, 'frame.png'),
  copy('grouped', bucketed),
  back,
  query(pieTable(pieRows.slice(0, 10))),
  open(),
  view('ten-plot.png'),
  details(ten, 'ten.png'),
  copy('ten', ten),
  back,
  query(pieTable(pieRows.map(([k]) => [k, 0]))),
  open(),
  view('zero.png', 'Pie charts need at least one positive value.'),
  back,
);
const metrics = ['revenue', 'orders', 'visits', 'leads', 'cost', 'margin'];
const multi = table(
  "SELECT '2024-0'||(i+1) AS month, " +
    metrics.map((m, j) => '(i+1)*' + (j + 1) + ' AS ' + m).join(', ') +
    ' FROM range(4) t(i)',
  'month:VARCHAR ' + metrics.join(' '),
  4,
  (i) => ['2024-0' + (i + 1), ...metrics.map((_, j) => (i + 1) * (j + 1))],
);
const panels = (list) =>
  range(4, (i) =>
    keyed(multi.row(i)[0], ...list.map((m) => [m, Number(multi.row(i)[metrics.indexOf(m) + 1])])),
  );
const four = metrics.slice(1, 5);
const remaining = four.filter((m) => m !== 'visits');
const multiConfig = (extra) => config('month', 'revenue', { additional_y: extra });
const fivePanels = panels(metrics.slice(0, 5));
plans['chart.multiples'] = script(
  query(multi),
  open(),
  step('compare', { add: four, attempt: 'margin', frame: 'limit.png' }),
  hover((w, h) => [55 + ((w - 93) * 3) / 8, h <= 360 ? 100 : 145], fivePanels, 1, 'frame.png'),
  full,
  ...image('panels', fivePanels, multiConfig(four)),
  step('compare', { remove: 'visits' }),
  details(panels(['revenue', ...remaining]), 'removed.png', multiConfig(remaining)),
  back,
);
const suffix = ' · monthly sales across the North, West and South regions';
const longMonths = table(
  "SELECT order_month || '" +
    suffix +
    "' AS month, region, total_revenue AS revenue FROM regional_sales_metrics_2024",
  'month:VARCHAR region:VARCHAR revenue',
  regionalRows.length,
  (i) => [regionalRows[i][0] + suffix, ...regionalRows[i].slice(1, 3)],
);
const styled = {
  title: 'Sales <2024> & 🦆',
  x_label: 'Order month',
  y_label: 'Revenue',
  scheme: 'Green',
};
const labels = config('month', 'revenue', { group_by: 'region', ...styled });
const earlierMonths = range(months.length - 1, (i) => i);
plans['chart.labels'] = [
  launch({ sample: true }),
  query(longMonths),
  open(),
  full,
  style(styled),
  legend(...regions.toSorted()),
  ...image('labels', monthSeries(suffix), labels, earlierMonths),
  back,
  create,
  query(small),
  open(config('x', 'y')),
  details(two),
  back,
  first,
  quit,
  launch(),
  step('rerun', {}, { source: longMonths }),
  open(labels),
  full,
  legend(...regions.toSorted()),
  details(monthSeries(suffix), 'frame.png', labels, earlierMonths),
  copy('restored', monthSeries(suffix)),
  back,
  quit,
];
const heavy = pairs('SELECT * FROM (VALUES (1,NULL),(1,4),(2,NULL),(NULL,99),(3,NULL)) t(x,y)', [
  [1, null],
  [1, 4],
  [2, null],
  [null, 99],
  [3, null],
]);
const nonfinite = pairs(
  "SELECT * FROM (VALUES (1,'nan'::DOUBLE),(2,'inf'::DOUBLE),(3,'-inf'::DOUBLE),(4,8.0)) t(x,y)",
  [
    [1, 'nan'],
    [2, 'inf'],
    [3, '-inf'],
    [4, '8.0'],
  ],
  'x:INTEGER y:DOUBLE',
);
plans['chart.empty'] = script(
  query(empty),
  open(),
  view('zero.png', 'No data to display'),
  back,
  query(heavy),
  open(),
  details(single('y', [[1, 4]]), 'nulls.png'),
  back,
  query(nonfinite),
  open(),
  view('frame.png', '3 non-finite values omitted'),
  details(single('y', [[4, 8]]), 'finite.png'),
  back,
);
const high = table(
  'SELECT i AS x, i+1 AS y, i%5 AS bucket FROM range(10001) t(i)',
  'x y bucket',
  10001,
  (i) => [i, i + 1, i % 5],
);
const reduced = single(
  'y',
  range(5, (x) => [x, range(x ? 2000 : 2001, (i) => x + 1 + 5 * i).reduce((a, b) => a + b, 0)]),
);
plans['chart.limit'] = script(
  query(high),
  open(),
  aggregation('None'),
  view('frame.png', 'Chart limit of 10,000 points exceeded'),
  xAxis('bucket'),
  aggregation('Sum'),
  details(reduced, 'recovered.png', config('bucket', 'y')),
  back,
  step('jump', { row: 10001 }),
);
const explain = {
  sql: 'EXPLAIN SELECT 1',
  headers: ['explain_key', 'explain_value'],
  types: ['VARCHAR', 'VARCHAR'],
  total: 1,
};
plans['chart.unsupported'] = script(
  query(explain),
  open(),
  view('frame.png', 'No numeric columns available'),
  back,
);
// Apply a real grid filter before each aggregate. Evaluating the filter on
// all rows keeps both reads observable with one DuckDB worker, without an
// expensive, high-cardinality hash table. The second aggregate must reflect
// the edited X axis, the exclusion of archived rows and all unpaged results.
const preview = pairs(
  'SELECT i AS x, (i+1)::BIGNUM AS amount, i AS bucket FROM range(2) t(i)',
  [
    [0, 1, 0],
    [1, 2, 1],
  ],
  'x amount:BIGNUM bucket',
);
const slow = table(
  'SELECT i%10 AS x, (i%100+1)::BIGNUM AS amount, i%5 AS bucket, ' +
    "IF(i%100=99, 'archived', 'active') AS status, " +
    "TIMESTAMP '2024-01-01 12:34:56' AS placed FROM range(12000000) t(i)",
  'x amount:BIGNUM bucket status:VARCHAR placed:TIMESTAMP',
  12_000_000,
  (i) => [
    i % 10,
    (i % 100) + 1,
    i % 5,
    i % 100 === 99 ? 'archived' : 'active',
    '2024-01-01 12:34:56',
  ],
);
const cycle = range(100, (i) => slow.row(i)).filter((row) => row[3] === 'active');
const filtered = {
  ...slow,
  filter: 'active',
  total: (cycle.length * slow.total) / 100,
  row: (i) => cycle[i % cycle.length],
};
const latest = single(
  'amount',
  range(5, (x) => [
    x,
    cycle.filter((row) => Number(row[2]) === x).reduce((sum, row) => sum + Number(row[1]), 0) *
      (slow.total / 100),
  ]),
);
plans['chart.cancel'] = [
  launch({ singleCpu: true }),
  query(small),
  open(),
  details(two),
  create,
  query(preview),
  open(config('x', 'amount')),
  details(
    single('amount', [
      [0, 1],
      [1, 2],
    ]),
  ),
  back,
  query(slow),
  step('filter', { text: 'active' }, { table: filtered }),
  next,
  cell,
  step('interrupt', { axis: 'X-axis', value: 'bucket', frame: 'resumed.png' }),
  first,
  details(two, 'unrelated.png'),
  step('tab', { target: 'query' }),
  open(),
  details(latest, 'frame.png', config('bucket', 'amount')),
  step('settle', { frame: 'settled.png' }),
  details(latest),
  back,
  next,
  quit,
];
plans['chart.image-denied'] = [
  launch({ denied: true }),
  query(small),
  open(),
  full,
  details(two, 'frame.png'),
  step('denyCopy', { frame: 'blocked-clipboard.png' }),
  step('denySave', { frame: 'blocked-file.png' }),
  step('restore'),
  ...image('retry', two, config('x', 'y'), []),
  back,
  quit,
];

export const chartIds = Object.keys(plans);

export function chartInputs(ids) {
  check(
    Array.isArray(ids) &&
      ids.length &&
      new Set(ids).size === ids.length &&
      ids.every((id) => chartIds.includes(id)),
    'Unknown or duplicate installed chart case',
  );
  return Object.fromEntries(
    ids.map((id) => [id, plans[id].map(({ command }) => structuredClone(command))]),
  );
}

// Compare pixels in logical chart coordinates. The native crop is 1x, while
// both independent desktop outputs must cover the same rectangle at 2x.
const color = (hex) => parseInt(hex.slice(1), 16);
const scheme = (chart) => web.colors[chart.scheme.toLowerCase()].map(color);
const theme = (light) =>
  light
    ? { background: 0xfdfdfd, ink: 0x212328, axis: 0x6f7785 }
    : { background: 0x242b35, ink: 0xfdfdfd, axis: 0xa8b3c4 };
const near = (a, b, delta = 1) =>
  Math.abs((a >>> 16) - (b >>> 16)) <= delta &&
  Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)) <= delta &&
  Math.abs((a & 255) - (b & 255)) <= delta;
const tint = (color, bg) =>
  [16, 8, 0].reduce(
    (rgb, shift) =>
      rgb + (Math.round(((color >> shift) & 255) * 0.3 + ((bg >> shift) & 255) * 0.7) << shift),
    0,
  );

const channels = (rgb) => [16, 8, 0].map((shift) => ((rgb >> shift) & 255) / 255);
const linear = (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const srgb = (x) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);

// The SVG renderer composites translucent fills in sRGB. The Vulkan
// surface blends in linear light. A single layer has the same 30% tint
// on either surface, while each subsequent layer transmits the underlying
// contrast in the corresponding color space.
function areaColor(background, colors, scale) {
  if (scale === 2 || colors.length === 1)
    return colors.reduce((base, c) => tint(c, base), background);
  const surface = channels(background);
  const base = surface.map(linear);
  let lower = base;
  for (const color of colors) {
    const layer = channels(color).map((v, i) => linear(0.3 * v + 0.7 * surface[i]));
    const transmission = Math.min(0.7, ...layer.map((v, i) => v / base[i]));
    lower = layer.map((v, i) => v + transmission * (lower[i] - base[i]));
  }
  return lower.reduce((rgb, v) => rgb * 256 + Math.round(srgb(v) * 255), 0);
}

function decode(bytes) {
  check(
    bytes.length > 32 &&
      bytes.readUInt32BE(16) > 0 &&
      bytes.readUInt32BE(16) <= 4096 &&
      bytes.readUInt32BE(20) > 0 &&
      bytes.readUInt32BE(20) <= 4096 &&
      bytes[24] === 8 &&
      [2, 6].includes(bytes[25]) &&
      bytes[28] === 0,
    'Invalid installed chart PNG',
  );
  return PNG.sync.read(bytes, { checkCRC: true });
}

function pixels(image, rect, scale) {
  const [x, y, w, h] = rect;
  const at = (left, top) => {
    const px = Math.floor((x + left) * scale),
      py = Math.floor((y + top) * scale);
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) return -1;
    const i = (py * image.width + px) * 4,
      p = image.data;
    return p[i + 3] === 255 ? (p[i] << 16) + (p[i + 1] << 8) + p[i + 2] : -1;
  };
  function hits(rgb, left, top, right, bottom, delta = 1) {
    let n = 0;
    for (let y = top; y < bottom; y += 1 / scale)
      for (let x = left; x < right; x += 1 / scale) if (near(at(x, y), rgb, delta)) n++;
    return n;
  }
  const has = (rgb, x, y, r = 2) => hits(rgb, x - r, y - r, x + r + 1, y + r + 1, 2) > 0;
  function contrast(background, left, top, right, bottom) {
    let n = 0;
    for (let y = top; y < bottom; y += 1 / scale)
      for (let x = left; x < right; x += 1 / scale) {
        const rgb = at(x, y);
        if (rgb !== -1 && !near(rgb, background, 43)) n++;
      }
    return n / (scale * scale);
  }
  return { w, h, scale, at, hits, has, contrast };
}

const groupNames = (points) => [...new Set(points.flatMap((p) => p.values.map(([name]) => name)))];

// Compare the silhouette to a disc. Labels, separator strokes and
// antialiased edges paint pixels outside the exact series palette.
// Counting them as holes disproportionately penalizes small pies.
export function pieShapeError(r, cx, cy, radius) {
  if (!(radius > 0)) return Infinity;
  const background = r.at(0, 0);
  let mismatch = 0;
  for (let y = Math.floor(cy - radius) - 4; y <= cy + radius + 4; y++)
    for (let x = Math.floor(cx - radius) - 4; x <= cx + radius + 4; x++) {
      const inside = (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
      const painted = !near(r.at(x, y), background, 8);
      if (inside !== painted) mismatch++;
    }
  return mismatch / (Math.PI * radius ** 2);
}

// Measure the circular data region independently of the legend width. Check
// shares by area and by ordered interior samples, including small Other slices.
function verifyPie(r, points, colors, expect) {
  const { w, h, at, has, hits } = r;
  const weights = points.map((p) => p.values[0][1]);
  const sum = weights.reduce((a, b) => a + b, 0);
  let left = w,
    top = h,
    right = 0,
    bottom = 0;
  const coverage = points.map(() => 0);
  const palette = new Map(colors.slice(0, points.length).map((rgb, i) => [rgb, i]));
  // Every pixel, because a radius that is off by one or two already fails.
  for (let y = 32; y < h; y++)
    for (let x = 8; x < w - 100; x++) {
      const i = palette.get(at(x, y));
      if (i === undefined) continue;
      coverage[i]++;
      left = Math.min(x, left);
      top = Math.min(y, top);
      right = Math.max(x, right);
      bottom = Math.max(y, bottom);
    }
  const cx = (left + right) / 2,
    cy = (top + bottom) / 2,
    radius = (right - left) / 2;
  const total = coverage.reduce((a, b) => a + b, 0);
  expect(
    radius > 100 &&
      Math.abs(bottom - top - 2 * radius) < 8 &&
      pieShapeError(r, cx, cy, radius) < 0.035,
    'missing or distorted pie',
  );
  const sorted = points.map((p) => p.key).sort();
  let position = 0;
  for (const [i, key] of points.entries()) {
    const share = weights[i] / sum;
    expect(Math.abs(coverage[i] / total - share) < 0.006, 'pie area for ' + key.key);
    for (const sample of [0.25, 0.75]) {
      const angle = -2 * Math.PI * (position + sample * share);
      expect(
        has(colors[i], cx + radius * 0.82 * Math.cos(angle), cy + radius * 0.82 * Math.sin(angle)),
        'slice color or order for ' + key.key,
      );
    }
    const y = cy + (sorted.indexOf(key.key) - (points.length - 1) / 2) * 25;
    const swatch = range(85, (j) => w - 100 + j).find((x) => near(at(x, y), colors[i], 2));
    expect(
      swatch &&
        hits(colors[i], swatch, y - 6, swatch + 15, y + 6) >= 65 &&
        r.contrast(at(0, 0), swatch + 17, y - 10, w - 5, y + 10) > 3,
      'pie legend for ' + key.key,
    );
    if (share >= 0.05) {
      const angle = -2 * Math.PI * (position + share / 2);
      const anchor = points.length > 5 || share < 0.15 ? 0.68 : 0.5;
      const x = cx + radius * anchor * Math.cos(angle),
        y = cy + radius * anchor * Math.sin(angle);
      expect(
        r.contrast(colors[i], x - 35, y - 9, x + 35, y + 9) > 20,
        'missing percentage label for ' + key.key,
      );
    }
    position += share;
  }
}

function numericBounds(values) {
  const min = Math.min(0, ...values),
    max = Math.max(0, ...values);
  if (min === max) return [0, 1];
  const magnitude = 10 ** Math.floor(Math.log10((max - min) / 4));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * magnitude).find((step) => max - min <= 4 * step);
  return [Math.floor(min / step) * step, Math.ceil(max / step) * step];
}

// Use Recharts' D3 interpolator to locate the actual series between
// categories. Connecting endpoints by straight chords gives the wrong
// sample position at local extrema, especially in a tall fullscreen plot.
function webCurve(rows, slot) {
  const segments = [];
  const path = curveMonotoneX({
    moveTo() {},
    lineTo(i, end) {
      segments[i] = (t) => rows[i - 1][slot] * (1 - t) + end * t;
    },
    bezierCurveTo(x1, a, x2, b, i, end) {
      const start = rows[i - 1][slot];
      segments[i] = (t) =>
        start * (1 - t) ** 3 + 3 * t * (1 - t) * (a * (1 - t) + b * t) + end * t ** 3;
    },
  });
  path.lineStart();
  rows.forEach((row, i) => path.point(i, row[slot]));
  path.lineEnd();
  return segments;
}

function verifyCartesian(r, c, points, colors, light, expect) {
  const { w, h, at, hits, has } = r;
  const { ink, axis, background } = theme(light);
  const names = groupNames(points);
  const horizontal = c.kind === 'Horizontal',
    stacked = c.kind === 'Stacked',
    multiple = c.additional_y.length > 0;
  const legend = !multiple && (stacked || names.length > 1);
  const left = multiple ? 55 : horizontal ? 158 : 88;
  const right = w - 38;
  const title = c.title ? 23 : 0;
  const top = title + (multiple ? 9 : Math.min(h * 0.068, 28));
  const ticks =
    horizontal || multiple || c.kind === 'Scatter'
      ? Math.min(h * 0.13, 54)
      : Math.min((h - 130) * 0.32, 100);
  const bottom = h - ticks - (legend ? 26 : 0);
  const caption = horizontal ? c.y_label : c.x_label;
  const header = horizontal ? c.x_label : c.y_label;
  const panels = multiple ? names.length : 1;
  const stride = (bottom - top) / panels;
  for (let j = 0; j < panels; j++) {
    const start = top + j * stride;
    const y0 = start + (header || multiple ? 25 : 0),
      y1 = start + stride - (multiple ? 8 : 0);
    const ids = multiple ? [j] : range(names.length, (i) => i);
    const rows = points.map(({ values }) =>
      ids.map((i) => values.find(([name]) => name === names[i])?.[1]),
    );
    const curves =
      c.kind === 'Line' || c.kind === 'Area' ? ids.map((_, slot) => webCurve(rows, slot)) : [];
    const [lo, hi] = numericBounds(
      stacked
        ? rows.map((row) => row.reduce((n, x) => n + (x ?? 0), 0))
        : rows.flat().filter((v) => v !== undefined),
    );
    const fraction = (value) => (value - lo) / (hi - lo);
    const px = (value) => left + fraction(value) * (right - left);
    const py = (value) => y1 - fraction(value) * (y1 - y0);
    if (header || multiple) {
      expect(hits(ink, left, start, left + 230, start + 18, 42) > 8, 'missing panel label ' + j);
    }
    // The numeric ticks and baseline must be visible beyond the mark region.
    const areaFill = areaColor(
      background,
      ids.map((i) => colors[i]),
      r.scale,
    );
    if (c.kind === 'Area') {
      // The translucent area covers part of the vertical rule. Its blend
      // differs between the desktop (linear RGB) and the SVG rasterizer.
      const topEdge = Math.min(...rows[0].map(py)) - 5;
      const bottomEdge = Math.max(...rows[0].map(py)) + 5;
      expect(
        hits(axis, left, y0, left + 1, topEdge) > 0.8 * (topEdge - y0) &&
          r.contrast(areaFill, left, bottomEdge, left + 1, y1) > 0.8 * (y1 - bottomEdge),
        'missing vertical axis under the area',
      );
    } else if (horizontal) {
      const gap = (y1 - y0) / points.length;
      expect(
        points.every(
          (_, i) =>
            hits(axis, left - 2, y0 + i * gap + 2, left + 2, y0 + (i + 0.08) * gap) >
            (gap * 0.08 - 2) * 0.7,
        ),
        'missing vertical axis between bars',
      );
    } else
      expect(
        hits(axis, left - 2, y0, left + 2, y1) > 0.35 * (y1 - y0),
        'missing vertical axis ' + j,
      );
    // On fractional baselines a bar partially covers the axis. Its color
    // should be unblended in every gap between the category bands.
    if (c.kind === 'Bar' || stacked) {
      const gap = (right - left) / points.length;
      expect(
        points.every(
          (_, i) =>
            hits(axis, left + gap * i + 2, y1 - 2, left + gap * (i + 0.08), y1 + 2) >
            (gap * 0.08 - 2) * 0.7,
        ),
        'missing horizontal axis ' + j,
      );
    } else
      expect(
        hits(axis, left, y1 - 2, right, y1 + 2) > 0.35 * (right - left),
        'missing horizontal axis ' + j,
      );
    expect(hits(axis, 12, y0 - 10, left - 2, y1 + 10, 40) > 15, 'missing tick labels ' + j);
    const n = points.length;
    for (let i = 0; i < n; i++) {
      let base = 0;
      for (const [slot, k] of ids.entries()) {
        const value = rows[i][slot],
          rgb = colors[k];
        if (['Bar', 'Horizontal', 'Stacked'].includes(c.kind)) {
          const width = (horizontal ? y1 - y0 : right - left) / n;
          const center =
            (horizontal ? y0 : left) +
            width * (i + 0.5 + (stacked ? 0 : 0.8 * ((slot + 0.5) / ids.length - 0.5)));
          const sample = (val) => (horizontal ? at(px(val), center) : at(center, py(val)));
          if (value === undefined) {
            expect(
              range(20, (i) => lo + ((i + 0.5) * (hi - lo)) / 20).every(
                (v) => !near(sample(v), rgb),
              ),
              'invented value at ' + points[i].key,
            );
            continue;
          }
          const end = base + value;
          const eps = ((3 * (hi - lo)) / (horizontal ? right - left : y1 - y0)) * Math.sign(value);
          expect(
            near(sample(base + value / 2), rgb, 2) &&
              near(sample(end - eps), rgb, 2) &&
              !near(sample(end + eps), rgb, 2),
            'bar extent or color at ' + points[i].key + ' / ' + names[k],
          );
          const half = (0.4 * width) / (stacked ? 1 : ids.length);
          const cross = (offset) =>
            horizontal
              ? at(px(base + value / 2), center + offset)
              : at(center + offset, py(base + value / 2));
          expect(
            [-0.7, 0.7].every((t) => near(cross(t * half), rgb, 2)),
            'short bar width for ' + names[k],
          );
          if (stacked) base = end;
        } else {
          const x = left + ((right - left) * i) / (n - 1),
            y = py(value);
          expect(has(rgb, x, y, 3), 'missing mark at ' + points[i].key + ' / ' + names[k]);
          if (i === 0 || value === undefined) continue;
          const middle = x - (right - left) / (n - 1) / 2;
          const yy = py((rows[i - 1][slot] + value) / 2);
          if (c.kind === 'Scatter') {
            expect(!has(rgb, middle, yy, 3), 'scatter connected separate points');
          } else {
            // Curves in the grouped fixture cross near the midpoint. Check
            // both sides of the intersection so neither can hide a gap.
            for (const fraction of names.length === 1 ? [0.5] : [0.2, 0.8]) {
              const sample = x - (fraction * (right - left)) / (n - 1);
              const height = py(curves[slot][i](1 - fraction));
              expect(has(rgb, sample, height, 4), 'missing series line for ' + names[k]);
            }
            const fill = at(middle, (yy + y1) / 2 + 4);
            if (c.kind === 'Area') expect(near(fill, areaFill, 3), 'wrong area fill');
            if (c.kind === 'Line')
              expect(!near(fill, tint(rgb, background), 3), 'line has area fill');
          }
        }
      }
    }
    if (j === panels - 1) {
      expect(
        hits(axis, left - 20, y1 + 2, right + 20, y1 + 25, 43) > 12,
        'no category or numeric tick labels',
      );
      if (caption)
        expect(
          hits(ink, w / 2 - 130, y1 + 26, w / 2 + 185, y1 + 46, 36) > 15,
          'missing axis label',
        );
      // The twelve long monthly keys fit six evenly spaced, ellipsized
      // ticks in either fullscreen viewport. Inspect every visible label
      // and require a clear gap between neighboring truncated labels.
      const sampled = points[0].key.endsWith(suffix);
      const ticks = sampled ? [0, 2, 4, 7, 9, 11] : [];
      for (const [i, { key }] of points.entries()) {
        const frac = ['Line', 'Area', 'Scatter'].includes(c.kind) ? i / (n - 1) : (i + 0.5) / n;
        const x = left + (right - left) * frac;
        const y = y0 + (y1 - y0) * frac;
        if (sampled) {
          const span = (a, b) => hits(axis, x + a, y1 + 7, x + b, y1 + 25, 50);
          expect(
            ticks.includes(i)
              ? span(-44, 44) > 65 * r.scale ** 2 && span(-45, -30) && span(30, 45)
              : span(-44, 44) === 0,
            'missing, clipped or overlapping month tick ' + key,
          );
          continue;
        }
        const label = horizontal
          ? hits(axis, left - 80, y - 10, left - 7, y + 10, 50)
          : hits(axis, x - 18, y1 + 7, x + 18, y1 + 25, 50);
        expect(label > 2, 'missing category tick label for ' + key);
      }
    }
  }
  if (legend) {
    const byName = names.toSorted();
    let x = w / 2 - 220;
    for (const name of byName) {
      const color = colors[names.indexOf(name)];
      let found = false;
      for (; x < w / 2 + 220; x++) {
        const y = h - 16 - (ticks - 32) * 0.35;
        if (r.hits(color, x, y - 6, x + 6, y + 6) >= 8) {
          found = r.contrast(background, x + 22, y - 9, x + 32 + name.length * 7, y + 9) > 3;
          x += 15;
          break;
        }
      }
      expect(found, 'legend color or order for ' + name);
    }
  }
}

function verifyPlot(r, c, points, light, expect) {
  const { w, h, hits } = r;
  const { background, ink } = theme(light);
  const colors = scheme(c);
  expect(
    [r.at(1, 1), r.at(w - 2, 1), r.at(w - 2, h - 2), r.at(1, h - 2)].every(
      (pixel) => pixel === background,
    ),
    'chart theme or transparent background',
  );
  if (c.title) {
    // Count separate words as ink runs. An otherwise legible title can
    // still lose its markup, ampersand or trailing emoji on one renderer.
    const spans = [];
    for (let x = w / 2 - 155; x < w / 2 + 155; x += 1 / r.scale) {
      if (!hits(ink, x, 4, x + 1 / r.scale, 27, 60)) continue;
      if (!spans.length || x - spans.at(-1).end > 4) spans.push({ start: x, end: x });
      else spans.at(-1).end = x;
    }
    const words = c.title.split(' ');
    expect(
      spans.length === words.length &&
        spans.every(({ start, end }, i) => end - start >= 4 * [...words[i]].length) &&
        Math.abs(spans[0].start + spans.at(-1).end - w) < 8,
      'incomplete or misaligned chart title',
    );
  }
  if (c.kind === 'Pie') verifyPie(r, points, colors, expect);
  else verifyCartesian(r, c, points, colors, light, expect);
}

// Check that the hover actually brightened the selected bar in every
// visible panel, independently of the tooltip and AT-SPI announcements.
// The small X11 pane scrolls. Fullscreen exposes all five panels.
function verifyHighlights(plain, detail, rect, c, points, index, expect) {
  const base = pixels(plain, rect, 1),
    highlight = pixels(detail, rect, 1);
  const swatches = scheme(c);
  const names = groupNames(points);
  const visible = rect[1] + rect[3] > plain.height ? 3 : names.length;
  const pitch = (base.w - 93) / points.length;
  const ink = channels(theme(false).ink).map(linear);
  for (const [j, label] of names.slice(0, visible).entries()) {
    const rgb = swatches[j];
    const emphasized = channels(rgb).reduce(
      (color, v, k) => color * 256 + Math.round(255 * srgb(linear(v) * 0.93 + ink[k] * 0.07)),
      0,
    );
    for (const [slot, point] of points.entries()) {
      // Sample away from the tooltip, on the outer side of each bar.
      const side = slot < index || (slot === index && index < points.length / 2) ? -1 : 1;
      const x = 55 + pitch * (slot + 0.5 + side * 0.22);
      let normal = 0,
        matched = 0;
      for (let y = 25; y < Math.min(base.h, plain.height - rect[1]); y++) {
        if (!near(base.at(x, y), rgb, 2)) continue;
        normal++;
        if (near(highlight.at(x, y), slot === index ? emphasized : rgb, 3)) matched++;
      }
      expect(
        normal > 8 && matched > normal * 0.8,
        'selection out of sync for ' + label + ' / ' + point.key,
      );
    }
  }
}

// A tooltip contains a color chip for each series plus a right-aligned
// number. Check the row spacing and label pixels in the actual desktop
// capture in addition to the independent AT-SPI value announcements.
function tooltip(r, c, points, index, light) {
  const colors = scheme(c),
    names = groupNames(points);
  const rows = points[index].values.map(
    ([name]) => colors[c.kind === 'Pie' ? index : names.indexOf(name)],
  );
  const { ink } = theme(light);
  const { w, h, at, hits } = r;
  for (let y = 28; y < h - 15; y += 2)
    for (let x = 10; x < w - 130; x += 2) {
      if (at(x, y) !== rows[0] || at(x - 7, y) === rows[0] || at(x + 7, y) === rows[0]) continue;
      if (
        !rows.every((rgb, j) => {
          const cy = y + j * 21;
          return (
            near(at(x - 2, cy - 2), rgb, 2) &&
            near(at(x + 2, cy + 2), rgb, 2) &&
            hits(ink, x + 72, cy - 8, x + 390, cy + 9, 43) > 3
          );
        })
      )
        continue;
      if (points[index].key.endsWith(suffix)) {
        // The wrapped month describes the North on line one and the
        // West and South regions on line two. Both lines must be visible.
        if (
          hits(ink, x - 4, y - 48, x + 265, y - 30, 55) < 300 ||
          hits(ink, x + 213, y - 48, x + 265, y - 30, 55) < 30 ||
          hits(ink, x - 4, y - 28, x + 150, y - 10, 55) < 160 ||
          hits(ink, x + 112, y - 28, x + 150, y - 10, 55) < 25
        )
          continue;
      }
      if (hits(ink, x - 4, y - 28, x + 166, y - 8, 55) > 4) return true;
    }
  return false;
}

const hash = (value) => typeof value === 'string' && /^[\da-f]{64}$/.test(value);
const seed = sha256('SELECT 0 AS waiting');
const sampleFile = 'regional_sales_metrics_2024.csv';
const denied = { xclip: '0o600', 'wl-copy': '0o600', destination: '0o500' };
const restored = { xclip: '0o700', 'wl-copy': '0o700', destination: '0o700' };
const axes = { 'X-axis': 'x', 'Y-axis': 'y', 'Group by': 'group_by' };
const plotName = /^(.+) chart, (\d+) points\. Use arrow keys to inspect values\.$/;
const screen = (platform) => (platform === 'linux-x11' ? [1320, 860] : [1360, 1440]);
const digits = (n) =>
  String(n).replace(
    /^(-?)(\d+)/,
    (_, sign, value) => sign + value.replace(/\B(?=(\d{3})+(?!\d))/g, ','),
  );
const announcement = (p) =>
  p.key + p.values.map(([name, value]) => ', ' + name + ' ' + digits(value)).join('');
const center = ([x, y, w, h]) => [x + Math.floor(w / 2), y + Math.floor(h / 2)];
const validRect = (rect) =>
  Array.isArray(rect) &&
  rect.length === 4 &&
  rect.every(Number.isInteger) &&
  rect[2] > 0 &&
  rect[3] > 0;
const metadata = ({ mode: _mode, chart: _chart, cache: _cache, ...rest }) => rest;
const tabOf = (state) => state.tabs[state.active];
const emptyCache = {
  headers: [],
  types: [],
  rows: [],
  offset: 0,
  top: 0,
  left: 0,
  total: 0,
  filter: '',
  order: [],
  widths: [],
};

function tableCache(table, offset) {
  const { headers, types, total } = table;
  const rows = range(Math.min(total - offset, 40), (i) => table.row(offset + i));
  return {
    ...emptyCache,
    filter: table.filter ?? '',
    headers,
    types,
    total,
    rows,
    offset,
    top: offset,
    widths: headers.map(() => 0),
  };
}

function verifyGrid(model, grid, expect) {
  const { table, offset: requested, selection } = model;
  const { total, headers, types } = table;
  const offset = Math.min(requested, Math.max(0, total - 100));
  const last = Math.min(total, offset + 100);
  const first = Math.min(requested, Math.max(offset, last - Math.floor((grid.rect[3] - 54) / 28)));
  let count = digits(total) + (total === 1 ? ' row' : ' rows');
  if (total > 100)
    count =
      digits(offset + 1) + (last === offset + 1 ? '' : '-' + digits(last)) + ' out of ' + count;
  expect(
    grid.grid.startsWith('Result grid. ' + count + '. ' + headers.length + ' columns. ') &&
      grid.footer.includes(count),
    'table page or row count',
  );
  expect(
    !grid.controls.includes('Saved preview') &&
      (!table.filter || grid.controls.includes('Clear filter')) &&
      grid.controls.includes('Next page') === last < total &&
      grid.controls.includes('Previous page') === offset > 0,
    'paging controls',
  );
  expect(
    grid.headers.length >= Math.min(2, headers.length) &&
      grid.headers.every(
        ({ label, order }, i) =>
          label === headers[i] + ', ' + types[i] + ', column ' + (i + 1) && order === '↕',
      ),
    'grid schema changed',
  );
  if (!total) {
    expect(
      grid.rows.length === 0 && grid.controls.includes('No rows'),
      'empty table retained rows',
    );
    return;
  }
  if (selection) expect(grid.grid.includes(selection), 'lost cell selection');
  expect(
    grid.rows[0]?.index === String(first + 1) && grid.rows.length >= Math.min(last - first, 5),
    'result reader position',
  );
  if (requested === total - 1)
    expect(grid.rows.at(-1)?.index === String(total), 'last result row is missing');
  for (const [index, row] of grid.rows.entries()) {
    const i = Number(row.index) - 1;
    expect(
      i >= first &&
        i < last &&
        (index >= 5 || i === first + index) &&
        row.cells.length === grid.headers.length,
      'wrong visible row ' + row.index,
    );
    if (i < offset || i >= last) continue;
    const values = table === explain ? model.cache.rows[0] : table.row(i);
    for (const [j, cell] of row.cells.entries()) {
      const raw = values[j];
      const value =
        raw === null
          ? 'NULL'
          : /^(BIGINT|INTEGER|DOUBLE)$/.test(types[j])
            ? digits(raw)
            : raw.replace(/[\n\r\t]/g, ' ');
      expect(
        cell.text === value ||
          (cell.text.length > 1 &&
            cell.text.endsWith('…') &&
            value.startsWith(cell.text.slice(0, -1))),
        'rendered cell ' + row.index + '/' + (j + 1) + ' differs',
      );
    }
  }
}

function verifyPrompt(event, prior, frame, notice, expect) {
  const { labels, title, box, points, announcements } = event;
  const prompt = notice.startsWith('Pie charts') ? 'Could not display chart' : notice;
  expect(
    title === prompt &&
      labels.includes(title) &&
      validRect(box) &&
      !event.rect &&
      !labels.includes('Series') &&
      !labels.some((n) => plotName.test(n)),
    'stale plot in empty state',
  );
  if (!validRect(box)) return;
  const [x, y, w, h] = box,
    mid = x + Math.floor(w / 2);
  expect(
    prior.ns < event.start &&
      event.start < event.ns &&
      equal(points, [
        [mid - 220, y - 60],
        [mid + 220, y - 60],
      ]) &&
      equal(announcements, []),
    'old hover targets still active',
  );
  const r = pixels(frame, [0, 0, frame.width, frame.height], 1);
  const bg = theme(false).background;
  expect(
    Math.abs(mid - (284 + (frame.width === 1320 ? 976 : 1076) / 2)) < 3 &&
      y >= 500 &&
      y + h < frame.height &&
      w > 40 &&
      h > 10 &&
      r.hits(bg, x, y, x + w, y + h, 30) < w * h - title.length * 7,
    'empty state title is not visible',
  );
  // Outside the central message, there should be no axes, marks, legend or
  // tooltip. Measure the actual chart body in each installed desktop capture.
  let stale = 0;
  const bottom = frame.height === 860 ? 790 : 1410;
  for (let row = 438; row < bottom - 6; row += 3)
    for (let col = 293; col < mid * 2 - 293; col += 3) {
      if (Math.abs(col - mid) < 300 && row >= y - 8 && row < y + h + 86) continue;
      if (!near(r.at(col, row), bg, 3)) stale++;
    }
  expect(stale === 0, 'residual visible marks in empty state');
}

function verifySeries(event, points, config, process, prior, frame, light, expect) {
  const controls = event.labels.filter((n) => plotName.test(n));
  const label = Object.values(types).find((t) => t.replace(' bar', '') === config.kind);
  expect(
    controls.length === 1 &&
      controls[0] ===
        label + ' chart, ' + count(points) + ' points. Use arrow keys to inspect values.',
    'wrong chart family or point count',
  );
  expect(
    event.focused === true && event.details?.length === points.length,
    'missing keyboard inspection',
  );
  for (const [k, p] of points.entries()) {
    const actual = event.details?.[k];
    if (!actual) {
      expect(false, 'missing category ' + k);
      break;
    }
    expect(
      actual.key === (k ? 'Right' : 'Home') &&
        actual.source === process.bus &&
        Number.isSafeInteger(actual.start) &&
        Number.isSafeInteger(actual.ns) &&
        actual.start > (k ? event.details[k - 1].ns : prior.ns) &&
        actual.start < actual.ns &&
        actual.ns < event.ns,
      'missing ordered chart announcement ' + k,
    );
    expect(
      actual.text === announcement(p),
      'incorrect series at ' + k + ' (' + String(actual.text).slice(0, 160) + ')',
    );
  }
  if (frame)
    expect(
      tooltip(pixels(frame, event.rect, 1), config, points, points.length - 1, light),
      'missing visible tooltip or wrong series colors',
    );
}

function verifyStability(event, prior, expect) {
  const { samples, changes } = event;
  const expected = prior.labels.find((name) => plotName.test(name));
  const first = samples[0],
    last = samples.at(-1);
  expect(
    samples.length >= 12 &&
      first?.ns > prior.ns &&
      last?.ns < event.ns &&
      last.ns - first.ns >= 2e9,
    'less than two seconds of chart observations',
  );
  const path = first?.plots?.[0]?.[0];
  expect(
    typeof path === 'string' &&
      path.startsWith('/') &&
      samples.every(
        (s, i) =>
          Number.isSafeInteger(s.ns) &&
          s.loading === false &&
          equal(s.plots, [[path, expected]]) &&
          (!i || (s.ns > samples[i - 1].ns && s.ns - samples[i - 1].ns < 500_000_000)),
      ),
    'chart disappeared or reloaded during observation',
  );
  expect(
    Array.isArray(changes) &&
      changes.every((c) => c.path === path && c.ns >= prior.ns && c.ns <= event.ns) &&
      changes.filter((c) => c.event.includes('add')).length < 3,
    'chart surface repeatedly reinserted',
  );
}

function assertedCommand(event, command, old, expect) {
  const { op, target, value } = command;
  const c = old.chart;
  if (op === 'choose') {
    const key = axes[target];
    const caption = key
      ? target + (c[key] ? '  ' + c[key] : '')
      : target +
        ' · ' +
        (target === 'Aggregation'
          ? c.aggregation
          : Object.keys(sorts).find((name) => sorts[name] === c.sort));
    expect(
      event.button === caption && event.menu.includes(value) && event.option === value,
      'incorrect ' + target + ' menu or action',
    );
    if (key) {
      const clear = value.startsWith('Clear ') || value === 'No grouping';
      return { ...c, [key]: clear ? '' : value, configured: true };
    }
    return target === 'Aggregation' ? { ...c, aggregation: value } : { ...c, sort: sorts[value] };
  }
  if (op === 'style') {
    const { scheme: chosen, op: _op, ...fields } = command;
    const hints = { title: 'Enter a title', x_label: c.x, y_label: c.y };
    const edits = Object.fromEntries(
      Object.entries(fields).map(([key, text]) => [key, { field: hints[key], text }]),
    );
    expect(
      event.button === 'Chart settings' && event.close === 'Done' && equal(event.fields, edits),
      'wrong chart label input',
    );
    if (chosen)
      expect(event.selected === chosen && event.scheme === chosen, 'palette was not selected');
    return { ...c, ...fields, scheme: chosen ?? c.scheme };
  }
  if (op === 'kind') {
    expect(
      event.button === target &&
        event.menu === (target.endsWith(' bar') ? 'More chart types' : undefined),
      'chart selector',
    );
    return { ...c, kind: target.replace(' bar', '') };
  }
  if (op === 'compare') {
    const adding = !!command.add;
    const choices = (command.add ?? [command.remove]).map((button) => ({
      button,
      selected: adding,
    }));
    expect(
      event.button === 'Compare metrics' && event.close === 'Done' && equal(event.choices, choices),
      'metric selector',
    );
    if (command.attempt) {
      const d = event.disabled;
      expect(
        d?.name?.trim() === command.attempt &&
          d.actions === 0 &&
          validRect(d.rect) &&
          equal(event.point, center(d.rect)) &&
          event.after.includes('4 of 4 extra metrics') &&
          event.after.includes(d.name) &&
          (event.reopen === undefined || event.reopen === 'Compare metrics') &&
          equal(event.retained, command.add),
        'fifth comparison was not blocked',
      );
    }
    return {
      ...c,
      additional_y: adding ? command.add : c.additional_y.filter((name) => name !== command.remove),
      group_by: '',
    };
  }
  if (op === 'interrupt') {
    expect(
      event.button === 'Chart' &&
        event.axis === command.axis + '  x' &&
        event.choice === command.value &&
        event.close === '‹ Table' &&
        [event.start, event.opened, event.picked, event.returned, event.stamp, event.ns].every(
          (ns, i, stamps) => Number.isSafeInteger(ns) && (!i || ns > stamps[i - 1]),
        ) &&
        [event.before, event.during, event.after].every(
          (names) =>
            names.includes('Loading chart data…') &&
            names.includes('Cancel') &&
            names.some((n) => n.startsWith('Reading the full filtered result')) &&
            !names.includes('Copy PNG') &&
            !names.some((n) => plotName.test(n) || n.startsWith('Chart limit')),
        ) &&
        event.before.includes(event.axis) &&
        event.during.includes('Search columns') &&
        event.during.includes(command.value) &&
        event.after.includes(command.axis + '  ' + command.value),
      'missing live change or return during aggregation',
    );
    return config(command.value, 'amount');
  }
  return c;
}

const apiName = (c) => Object.values(types).find((t) => t.replace(' bar', '') === c.kind);
const caption = (label, name) => label + (name ? '  ' + name : '');
function checkChart(event, model, expect) {
  const { labels, rect } = event;
  const c = model.chart;
  const present = labels.filter((n) => plotName.test(n));
  expect(
    labels.includes('‹ Table') &&
      labels.includes(model.full ? 'Exit fullscreen' : 'Fullscreen') &&
      labels.includes(caption('X-axis', c.x)) &&
      labels.includes(caption('Y-axis', c.y)) &&
      labels.includes('Aggregation · ' + c.aggregation) &&
      labels.includes('Sort · ' + Object.keys(sorts).find((k) => sorts[k] === c.sort)),
    'toolbar or axis selection differs from saved configuration',
  );
  if (c.group_by && c.kind !== 'Pie')
    expect(
      labels.includes(caption('Group by', c.group_by)) && labels.includes('Series'),
      'missing series chooser',
    );
  expect(
    !labels.includes('Loading chart data…') && !labels.includes('Cancelling…') && !event.grid,
    'unfinished load or simultaneous grid',
  );
  if (present.length) {
    expect(
      present.length === 1 &&
        present[0].startsWith(apiName(c) + ' chart, ') &&
        validRect(rect) &&
        rect[2] >= 580 &&
        rect[3] >= 160 &&
        labels.includes('Copy PNG') &&
        labels.includes('Export PNG'),
      'invalid plot or missing image controls',
    );
    if (model.full)
      expect(
        rect[0] === 0 &&
          // Directly below the toolbar, which is as high as that of the table.
          rect[1] === 42 &&
          rect[2] > 1100 &&
          rect[3] > 700 &&
          !labels.includes('SQL editor'),
        'not in fullscreen',
      );
  } else {
    expect(
      !rect &&
        !labels.includes('Copy PNG') &&
        !labels.includes('Export PNG') &&
        [
          'Configure your chart',
          'No data to display',
          'No numeric columns available',
          'Chart limit of 10,000 points exceeded',
          'Could not display chart',
        ].some((n) => labels.includes(n)),
      'stale marks or missing empty/error state',
    );
  }
}

export function verifyChartTrace(id, events, platform, binary, artifacts) {
  check(
    chartIds.includes(id) && Array.isArray(events) && artifacts instanceof Map,
    'Unknown installed chart trace',
  );
  const steps = plans[id];
  const observed = [],
    effects = [],
    hosts = [],
    failures = [];
  const pids = new Set(),
    tabs = new Map();
  const sources = steps[0].command.sample ? [['regional_sales_metrics_2024', sampleFile]] : [];
  let process,
    prior,
    interrupted = false,
    light = false,
    stage = '';
  let lastCopy, panelFrame;
  const require = (ok, why) => check(ok, id + ' ' + stage + ' ' + why);
  const expect = (ok, why) => {
    if (!ok && failures.length < 8) failures.push(stage + ' ' + why);
  };
  const take = (name, digest) => {
    const buf = artifacts.get(name);
    require(buf &&
      hash(digest) &&
      sha256(buf) === digest &&
      artifacts.delete(name), 'changed or missing ' + name);
    return buf;
  };
  const shot = (name, digest) => {
    const image = decode(take(name, digest));
    require(equal(
      [image.width, image.height],
      screen(platform),
    ), 'wrong desktop frame dimensions ' + name);
    return image;
  };
  const validLaunch = (event, i, cmd) => {
    const expectedFiles = i ? [] : [...(cmd.sample ? [sampleFile] : []), 'Plot.sql'];
    require(!process &&
      event.binary === binary &&
      hash(binary) &&
      ['linux-x11', 'linux-wayland'].includes(platform) &&
      event.display === platform.slice(6) &&
      event.arch === 'x86_64' &&
      /^Linux \d/.test(event.os) &&
      typeof event.cpu === 'string' &&
      event.cpu.length > 0 &&
      Number.isSafeInteger(event.pid) &&
      event.pid > 0 &&
      !pids.has(event.pid) &&
      /^:\d+\.\d+$/.test(event.bus) &&
      equal(event.files, expectedFiles) &&
      event.lock === true, 'invalid installed binary, host, lock, input files or process');
    pids.add(event.pid);
    process = event;
  };
  for (const [i, event] of events.entries()) {
    const step = steps[i];
    require(step &&
      Number.isSafeInteger(event.ns) &&
      event.ns > (prior?.ns ?? 0), 'extra or disordered event');
    const { command, expect: want } = step;
    const { op } = command;
    stage = String(i) + ' ' + op;
    if (event.event === 'interrupted') {
      require(i === events.length - 1 &&
        event.step === i &&
        typeof event.reason === 'string' &&
        event.reason.length, 'invalid interruption');
      const allowed = [
        command.frame,
        command.name,
        ...Object.values(command.captures ?? {}),
        op === 'hover' ? 'before-hover.png' : null,
      ];
      for (const [name, digest] of Object.entries(event.partial)) {
        require(allowed.includes(name), 'unexpected partial output ' + name);
        take(name, digest);
      }
      const hadFrame =
        steps.slice(0, i).some((s) => s.command.frame === 'frame.png') ||
        event.partial['frame.png'];
      require(event.name ===
        (hadFrame ? 'interrupted.png' : 'frame.png'), 'invalid interruption capture');
      shot(event.name, event.frame);
      interrupted = true;
      expect(false, 'interrupted. ' + event.reason);
      break;
    }
    const { state, labels } = event;
    require(event.event === op && equal(event.command, command), 'unexpected chart input');
    require(state &&
      Number.isInteger(state.active) &&
      state.active >= 0 &&
      state.active < state.tabs.length &&
      state.tabs.every(
        (t) =>
          Number.isSafeInteger(t.tab) &&
          t.tab > 0 &&
          t.name &&
          hash(t.document) &&
          /^\d+$/.test(t.recent) &&
          Number.isInteger(t.runs) &&
          t.runs >= 0 &&
          t.cache &&
          t.chart,
      ) &&
      new Set(state.tabs.map((t) => t.tab)).size === state.tabs.length, 'invalid tab metadata');
    require(op === 'quit' || Array.isArray(labels), 'missing recorded controls');
    const frame = command.frame ? shot(command.frame, event.frame) : null;
    require(command.frame || event.frame === undefined, 'unexpected screenshot');
    const tab = tabOf(state);
    const old = prior && tabOf(prior.state);
    if (op === 'launch' || op === 'quit') {
      expect(
        event.seed === seed && event.sample === sha256(sample),
        'seed or regional fixture changed',
      );
    }
    expect(equal(state.sources, sources), 'changed source list');
    if (op === 'launch') {
      validLaunch(event, i, command);
      if (!i) {
        expect(
          state.tabs.length === 1 &&
            tab.name === 'Plot' &&
            tab.document === seed &&
            tab.runs === 0 &&
            !tab.mode &&
            equal(tab.chart, blank) &&
            equal(tab.cache, emptyCache),
          'profile was not fresh',
        );
        tabs.set(tab.tab, { chart: blank, offset: 0, mode: false, full: false });
        if (command.denied) require(equal(event.permissions, denied), 'helpers not restricted');
        if (command.singleCpu)
          require(Array.isArray(event.cpus) &&
            event.cpus.length === 1 &&
            Number.isInteger(event.cpus[0]) &&
            event.cpus[0] >= 0 &&
            Array.isArray(event.restoredCpus) &&
            equal(event.restoredCpus, event.originalCpus) &&
            event.restoredCpus.includes(event.cpus[0]) &&
            event.restoredCpus.every(
              (cpu, i, cpus) => Number.isInteger(cpu) && cpu >= 0 && (i === 0 || cpu > cpus[i - 1]),
            ), 'missing single CPU initialization or restored worker affinity');
      } else {
        expect(
          equal(state, prior.state) &&
            labels.includes('Saved preview') &&
            !labels.some((n) => plotName.test(n)),
          'restart changed saved settings or reran SQL',
        );
        effects.push('Reopened saved settings and ' + tab.cache.rows.length + ' preview rows');
      }
      prior = event;
      continue;
    }
    require(process && prior, 'missing launch');
    if (op === 'quit') {
      require(event.pid === process.pid &&
        event.exit === 0 &&
        event.lock === false &&
        /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
        hash(event.workspace) &&
        hash(event.database), 'unclean exit or missing packaged renderer');
      expect(equal(state, prior.state), 'changed tabs or data during shutdown');
      hosts.push(installedHost(process, event, platform));
      process = undefined;
      prior = event;
      continue;
    }
    const creating = op === 'tab' && command.target === 'Create new query';
    const ids = prior.state.tabs.map((t) => t.tab);
    expect(
      equal(
        state.tabs.map((t) => t.tab),
        creating ? [...ids, tab.tab] : ids,
      ),
      'changed tab identities',
    );
    for (const t of state.tabs) {
      if (t.tab !== tab.tab)
        expect(
          equal(
            t,
            prior.state.tabs.find((old) => old.tab === t.tab),
          ),
          'changed unrelated tab ' + t.name,
        );
    }
    if (op === 'tab') {
      require(event.button === command.target && tab.tab !== old.tab, 'incorrect tab input');
      if (creating) {
        require(!tabs.has(tab.tab), 'new tab reused earlier result');
        expect(
          tab.document === sha256('') && tab.runs === 0 && equal(tab.cache, emptyCache),
          'new query inherited a result',
        );
        tabs.set(tab.tab, { chart: blank, offset: 0, mode: false, full: false });
      } else {
        const parked = prior.state.tabs.find((t) => t.tab === tab.tab);
        expect(
          tab.name === command.target &&
            BigInt(tab.recent) > BigInt(parked.recent) &&
            equal({ ...tab, recent: parked.recent }, parked),
          'parked query or settings changed',
        );
      }
    } else require(tab.tab === old.tab && tab.name === old.name, 'unexpected active tab change');
    const model = tabs.get(tab.tab);
    require(model, 'unknown result reader');
    const source = want.source;
    if (source) {
      require(event.editor === source.sql &&
        event.button === 'Run all', 'wrong SQL or run command');
      // The script history coalesces an immediately preceding autosave
      // of the same SQL. Check the execution timestamp and actual rows too.
      expect(
        tab.document === sha256(source.sql) &&
          BigInt(tab.recent) > BigInt(old.recent) &&
          (tab.runs === old.runs + 1 || tab.runs === old.runs),
        'missing fresh SQL execution',
      );
      model.table = source;
      model.offset = 0;
      model.selection = '';
      if (source === explain) {
        const { headers, types, total, rows } = tab.cache;
        expect(
          equal(headers, source.headers) &&
            equal(types, source.types) &&
            total === 1 &&
            rows.length === 1 &&
            rows[0][0] === 'physical_plan' &&
            /Projections?: 1/i.test(rows[0][1]) &&
            /Dummy Scan/i.test(rows[0][1]),
          'wrong EXPLAIN result',
        );
        model.cache = tab.cache;
      }
      expect(!!command.chart === model.mode, 'query ran in wrong view');
      observed.push(source.total + ' rows · ' + source.headers.join(', '));
    } else if (op !== 'tab') {
      expect(equal(metadata(tab), metadata(old)), 'script reran, was edited or changed session');
    }

    if (op === 'open') {
      require(event.button === 'Chart' && !model.mode, 'chart was not opened from Table');
      model.mode = true;
      if (want.suggested) model.chart = want.suggested;
      else if (!model.chart.configured) {
        if (model.table === sparse)
          model.chart = config('category', 'amount', { group_by: 'color' });
        else if (model.table === contract)
          model.chart = config('category', 'amount', { group_by: 'g' });
        else if (model.table === longMonths)
          model.chart = config('month', 'revenue', { group_by: 'region' });
        else if (model.table === multi) model.chart = config('month', 'revenue');
        else if (model.table === explain) model.chart = { ...blank, x: 'explain_key' };
        else model.chart = config('x', 'y');
      }
    } else if (op === 'table') {
      require(event.button === '‹ Table' && model.mode, 'missing Table switch');
      model.full = false;
      model.mode = false;
    } else if (op === 'click') {
      require(event.button === command.target, 'wrong display control');
      if (command.target === 'Switch light or dark mode') light = true;
      else model.full = command.target === 'Fullscreen';
    } else if (op === 'filter') {
      require(!model.mode &&
        event.field === command.text &&
        event.button === 'Filter', 'wrong filter input');
      model.table = want.table;
      model.offset = 0;
      effects.push('Filtered to ' + model.table.total + ' rows before aggregating');
    } else if (op === 'page' || op === 'jump') {
      const jump = op === 'jump';
      require(event.button === (jump ? 'Go' : command.target) &&
        (!jump || event.row === String(command.row)), 'wrong paging control');
      model.offset = jump ? command.row - 1 : model.offset + 100;
      effects.push('Continued from row ' + (model.offset + 1) + ' of ' + model.table.total);
    } else if (op === 'cell') {
      const cell = prior.grid?.rows?.[1]?.cells?.[1];
      require(cell &&
        equal(cell.rect, event.rect) &&
        equal(event.point, center(cell.rect)), 'wrong cell coordinates');
      model.selection = 'Row ' + (model.offset + 2) + '   ·   Column 2.';
    } else if (['kind', 'choose', 'compare', 'style', 'interrupt'].includes(op)) {
      require(model.mode === (op !== 'interrupt'), 'chart action outside the expected view');
      model.chart = assertedCommand(event, command, old, expect);
      if (op === 'choose') {
        expect(
          Number.isSafeInteger(event.start) &&
            Number.isSafeInteger(event.settled) &&
            prior.ns < event.start &&
            event.start < event.settled &&
            event.settled <= event.ns &&
            event.labels.includes(event.visible),
          'missing or stale observation after selection',
        );
        if (
          (id === '56e2686b07d14b49' || id === '32ff8ac66c94383c') &&
          command.target === 'Y-axis'
        ) {
          expect(
            plotName.test(event.visible) && event.settled - event.start <= 15e9,
            'chart did not render within fifteen seconds',
          );
        }
      }
      if (want.choices) {
        const index = event.menu.indexOf('Clear selection');
        const start = 1 + (index < 0 ? event.menu.indexOf('No grouping') : index);
        const end = event.menu.indexOf('●   DuckDB', start);
        const actual = event.menu.slice(start, end < 0 ? undefined : end);
        expect(
          start > 0 && equal(actual, want.choices),
          'unexpected ' + command.target + ' candidates ' + actual.join(', '),
        );
      }
      if (op === 'interrupt') expect(prior.ns < event.start, 'invalid cancellation timing');
    }
    expect(
      equal(tab.chart, model.chart) && tab.mode === model.mode && state.light === light,
      'settings, theme or chart mode mismatch',
    );
    if (model.table) {
      const cache = model.table === explain ? model.cache : tableCache(model.table, model.offset);
      expect(equal(tab.cache, cache), 'saved table, schema, page or preview changed');
    }
    if (model.mode) {
      checkChart(event, model, expect);
    } else if (model.table) {
      require(event.grid && !labels.some((n) => plotName.test(n)), 'missing table after chart');
      verifyGrid(model, event.grid, expect);
    }
    if (op === 'points') {
      if (want.settings) expect(equal(want.settings, tab.chart), 'unexpected series config');
      verifySeries(event, want.points, model.chart, process, prior, frame, light, expect);
      if (panelFrame)
        verifyHighlights(
          panelFrame,
          frame,
          event.rect,
          model.chart,
          want.points,
          want.points.length - 1,
          expect,
        );
      for (const [index, name] of Object.entries(command.captures ?? {})) {
        const capture = shot(name, event.details[index]?.frame);
        if (panelFrame)
          verifyHighlights(
            panelFrame,
            capture,
            event.rect,
            model.chart,
            want.points,
            Number(index),
            expect,
          );
        expect(
          tooltip(pixels(capture, event.rect, 1), model.chart, want.points, Number(index), light),
          'missing visible tooltip or wrong series colors at ' + index,
        );
      }
      panelFrame = undefined;
      const entries = event.details.map((d) => d.text);
      observed.push(
        apiName(model.chart) +
          ' ' +
          count(want.points) +
          ' points · ' +
          (entries.length <= 5
            ? entries.join(' / ')
            : entries.length + ' details ' + sha256(JSON.stringify(entries)).slice(0, 16)),
      );
    }
    if (op === 'legend') {
      require(event.button === 'Series' &&
        event.close === 'Done' &&
        event.menu.includes('Search series'), 'missing legend inspection');
      const start = event.menu.indexOf('Search series') + 1;
      const end = event.menu.indexOf('●   DuckDB', start);
      expect(
        equal(event.menu.slice(start, end < 0 ? undefined : end), want.names),
        'series legend labels or ordering',
      );
    }
    if (op === 'settle') {
      verifyStability(event, prior, expect);
      verifyPlot(
        pixels(frame, event.rect, 1),
        model.chart,
        steps[i + 1].expect.points,
        light,
        expect,
      );
      effects.push(
        event.samples.length +
          ' observations over two seconds, ' +
          event.changes.length +
          ' surface changes',
      );
    }
    if (op === 'hover') {
      const plain = shot('before-hover.png', event.plain);
      const detail = event.announcement;
      const [x, y] = event.rect;
      const [dx, dy] = command[platform.slice(6)];
      const target = [x + dx, y + dy];
      const base = pixels(plain, event.rect, 1);
      expect(base.has(scheme(model.chart)[0], dx, dy, 3), 'pointer missed the data mark');
      if (model.chart.additional_y.length)
        verifyHighlights(plain, frame, event.rect, model.chart, want.points, want.index, expect);
      else verifyPlot(base, model.chart, want.points, light, expect);
      expect(
        prior.ns < event.start &&
          event.start < detail.ns &&
          detail.ns < event.ns &&
          detail.source === process.bus &&
          detail.text === announcement(want.points[want.index]) &&
          equal(event.point, target),
        'wrong pointer location or value',
      );
      expect(
        !plain.data.equals(frame.data) &&
          tooltip(pixels(frame, event.rect, 1), model.chart, want.points, want.index, light),
        'missing pointer tooltip or series',
      );
    }
    if (op === 'view') {
      if (want.notice) {
        expect(labels.includes(want.notice), 'missing feedback ' + want.notice);
        if (want.notice.startsWith('Chart limit'))
          expect(
            labels.includes('Filter the results or aggregate by fewer categories and retry.'),
            'missing reduction remedy',
          );
        if (!want.notice.includes('non-finite'))
          verifyPrompt(event, prior, frame, want.notice, expect);
        observed.push(want.notice);
      } else {
        const points = steps[i + 1].expect.points;
        if (model.chart.additional_y.length) panelFrame = frame;
        verifyPlot(pixels(frame, event.rect, 1), model.chart, points, light, expect);
      }
    }
    if (op === 'denyCopy' || op === 'copy') {
      require(event.button === 'Copy PNG' &&
        event.before === 'no image' &&
        Array.isArray(event.targets), 'wrong clipboard action');
      if (op === 'denyCopy') {
        expect(
          equal(event.permissions, denied) &&
            event.notice === 'Clipboard unavailable. Check wl-copy or xclip.' &&
            labels.includes(event.notice) &&
            !labels.includes('PNG copied') &&
            event.after === event.before &&
            !event.targets.includes('image/png') &&
            !event.image,
          'clipboard denial reported success or changed clipboard',
        );
      } else {
        expect(
          event.notice === 'PNG copied' &&
            labels.includes(event.notice) &&
            event.targets.includes('image/png'),
          'missing PNG clipboard offer or confirmation',
        );
      }
    }
    if (op === 'denySave' || op === 'save') {
      const path =
        id === 'chart.image-denied'
          ? '/destination/retry-save.png'
          : '/evidence/' + id + '/' + command.name;
      require(event.button === 'Export PNG' &&
        event.confirm === 'Save' &&
        event.destination.startsWith('/') &&
        event.destination.endsWith(
          '/' + platform.slice(6) + '-chart' + path,
        ), 'wrong save destination or picker action');
      if (op === 'denySave') {
        expect(
          equal(event.permissions, denied) &&
            equal(event.files, []) &&
            event.cancel === 'Cancel' &&
            !event.image &&
            event.notice === 'Could not confirm the save. Check the destination and try again.' &&
            event.dialog.includes(event.notice) &&
            !event.dialog.includes('PNG saved'),
          'file denial or partial output',
        );
      } else {
        expect(
          event.mode === '0o600' && event.notice === 'PNG saved' && labels.includes(event.notice),
          'missing private file or save confirmation',
        );
        if (id === 'chart.image-denied')
          expect(equal(event.files, [command.name]), 'retry left partial output');
      }
    }
    if (op === 'restore')
      require(equal(event.permissions, restored), 'clipboard or folder still blocked');
    if (want.plot) {
      const image = decode(take(command.name, event.image));
      require(validRect(event.rect) &&
        equal(event.rect, prior.rect), 'missing or mismatched viewport at export');
      const [, , w, h] = event.rect;
      expect(
        image.width === w * 2 && image.height === h * 2,
        'PNG scale differs from the rendered chart',
      );
      verifyPlot(pixels(image, [0, 0, w, h], 2), model.chart, want.plot, light, expect);
      if (op === 'save')
        expect(
          lastCopy === event.image && prior.event === 'copy',
          'saved and copied images differ',
        );
      else {
        if (command.name === 'restored-copy.png')
          expect(lastCopy === event.image, 'reopening changed the styled chart image');
        lastCopy = event.image;
      }
      effects.push(
        command.name + ' ' + image.width + '×' + image.height + ' ' + event.image.slice(0, 16),
      );
    }
    prior = event;
  }
  require(interrupted ||
    (!process && events.length === steps.length), 'missing installed actions or exit');
  require(!artifacts.size, 'unmatched chart artifacts');
  require(hosts.every((h) => equal(h, hosts[0])), 'mixed installed hosts');
  effects.push(tabs.size + ' tabs, ' + hosts.length + ' clean exits and original source hashes');
  const result = failures.length
    ? { status: 'failed', reason: failures.join(' | ') }
    : { status: 'passed', observed: observed.join(' | '), effects: effects.join(' | ') };
  return { host: hosts[0], result };
}

export function chartResults(dir, platform, binary, ids = chartIds) {
  chartInputs(ids);
  const root = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(root)), new Set(ids), 'Installed chart case folders');
  let host;
  const cases = ids.map((id) => {
    const path = join(root, id);
    const [header, ...events] = file(path, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map(JSON.parse);
    check(
      header.id === id && header.installedSha256 === binary && header.platform === platform,
      'Mismatched chart trace ' + id,
    );
    const artifacts = new Map(
      readdirSync(path)
        .filter((n) => n !== 'input.log')
        .map((n) => [n, file(path, n)]),
    );
    const actual = verifyChartTrace(id, events, platform, binary, artifacts);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Mixed installed chart hosts');
    }
    return actual.result;
  });
  check(host, 'No complete installed chart lifetimes on ' + platform);
  return { host, cases };
}
