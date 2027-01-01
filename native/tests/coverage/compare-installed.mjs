// The sandbox gets user inputs only. Expected schemas, join multiplicities,
// UI state, report content and cross-launch invariants stay on this host.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { file, installedHost } from './installed.mjs';
import { check, read, sameSet, sha256 } from './source.mjs';

const web = [
  '58cdc6052cd1ab88',
  '1aa078c14bd241a6',
  'fb09a7c8e5716093',
  '122719bec5165381',
  '75c10e2f6616625c',
  '1cf87ebfa3777cbe',
  '89f4ce075e0dfb40',
];
const controls = [
  'empty',
  'sources',
  'keys',
  'mapping',
  'filter',
  'types',
  'nulls',
  'auto',
  'join',
  'hash',
  'sample',
  'stop',
  'report',
  'denied',
  'rebuild',
  'confirm',
  'details',
  'context',
  'documented-modes',
];
export const compareIds = [...controls.map((n) => 'compare.' + n), ...web];

const reference = {
  'source_a.csv':
    'id,name,score,legacy\n1,Alice,10,alpha\n2,Bob,20,beta\n3,Carol,30,gamma\n4,Dan,40,delta',
  'source_b.csv':
    'id,name,score,current\n1,Alice,10,one\n2,Bobby,20,two\n3,Carol,35,three\n5,Eve,50,five',
};
const months = {
  'january.csv': 'id,region,revenue\n1,North,10\n2,West,12\n3,South,20\n',
  'february.csv': 'id,region,revenue\n1,North,12\n2,West,12\n4,East,24\n',
};
const unsafe = "<b>Bob & O'Neil</b>";
const markup = { ...reference, 'source_a.csv': reference['source_a.csv'].replace('Bob', unsafe) };
const seed = { 'Probe.sql': 'SELECT 0 AS waiting' };
const scripts = {
  'First.sql': 'SELECT id, name,\n       score FROM data',
  'Second.sql': 'SELECT id, name,\n       score FROM data',
};
const emptyTables =
  'CREATE TABLE empty_a(id BIGINT); CREATE TABLE empty_b(id BIGINT); ' +
  'SELECT (SELECT count(*) FROM empty_a) AS a, (SELECT count(*) FROM empty_b) AS b';
const primary =
  'CREATE SCHEMA earlier; CREATE SCHEMA later; ' +
  'CREATE TABLE earlier.sales(tenant INT, id INT, weak_id INT, amount INT, PRIMARY KEY (tenant, id)); ' +
  'CREATE TABLE later.sales(tenant INT, id INT, account INT, weak_id INT, amount INT, PRIMARY KEY (tenant, id)); ' +
  'INSERT INTO earlier.sales VALUES (10,5,91,100), (20,5,92,200), (10,7,93,300); ' +
  'INSERT INTO later.sales VALUES (110,5,10,91,100), (120,5,20,92,202), (130,6,30,94,400); ' +
  'SELECT count(*) AS populated FROM earlier.sales';
const mapped =
  'CREATE TABLE old_sales(tenant INT, id INT, amount INT, stamp DATE); ' +
  'CREATE TABLE new_sales(account INT, id INT, total INT, stamp DATE); ' +
  "INSERT INTO old_sales VALUES (10,1,100,'2026-01-01'), (20,1,200,'2026-01-02'), (30,2,300,'2026-01-03'); " +
  "INSERT INTO new_sales VALUES (10,1,100,'2026-02-01'), (20,1,201,'2026-02-02'), (30,2,300,'2026-02-03'); " +
  'SELECT count(*) AS populated FROM new_sales';
const updateTotal =
  'UPDATE new_sales SET total=302 WHERE account=30; SELECT * FROM new_sales ORDER BY account';
const mixed = [
  'SELECT * FROM (VALUES (1,1), (2,2)) t(id,score)',
  "SELECT * FROM (VALUES (1,'1'), (2,'bad')) t(id,score)",
];
const contract = [
  "SELECT * FROM (VALUES (10,1,1,'a'),(20,1,2,'b'),(30,2,3,'c'),(40,3,4,'d')) t(tenant,id,amount,note)",
  "SELECT * FROM (VALUES (10,1,'1','x'),(20,1,'bad','y'),(30,2,'4','z'),(40,3,'4','w')) t(account,id,total,note)",
];
const nulls = [
  "SELECT * FROM (VALUES (1,NULL),(2,NULL),(3,'left'),(3,'shared'),(4,NULL),(NULL,NULL)) t(id,n)",
  "SELECT * FROM (VALUES (1,NULL),(2,'new'),(3,'right'),(3,'shared'),(5,NULL),(NULL,NULL)) t(id,n)",
];
const narrow = (n) => [
  'SELECT i AS id, i AS n FROM range(' + n + ') t(i)',
  'SELECT i AS id, i + (i % 1000 = 0)::INT AS n FROM range(1, ' + (n + 1) + ') t(i)',
];
const boundaryKeys = (n) =>
  [n, n + 1].map((limit) => 'SELECT i AS id FROM range(' + limit + ') t(i)');
const sample = [
  'SELECT i AS id, i AS n FROM range(1000000) t(i)',
  'SELECT i AS id, i + 1 AS n FROM range(1000001) t(i)',
];
const wide = [false, true].map(
  (b) =>
    'SELECT CASE WHEN i < 9 THEN 0 ELSE i END AS id, ' +
    (b ? 'i + (i IN (9, 99999, 100000, 199999, 200000, 399999))::INT' : 'i') +
    ' AS n, i % 7 AS zone, i % 11 AS team, i % 17 AS region, i % 23 AS band, ' +
    'i % 29 AS flag, i % 31 AS units, i % 37 AS tax, i % 41 AS p FROM range(' +
    (b ? '400001' : '400000') +
    ') t(i)' +
    (b ? ' WHERE i <> 100001' : ''),
);
// Analyze on the existing comparison connection before its result is replaced.
const tempQueries = [
  "SELECT table_name AS id FROM duckdb_tables() WHERE temporary AND starts_with(table_name, '__pondpilot_comparison_')",
  "SELECT table_name AS id FROM duckdb_tables() WHERE temporary AND starts_with(table_name, '__pondpilot_comparison_') AND NOT ends_with(table_name, '_rows')",
];
// Inspect the raw presence flags and before/after values from an ordinary
// full outer join in a separate script session, independent of the algorithm.
const referenceJoin = ([a, b], names, changesOnly) =>
  'WITH a AS (SELECT true AS present, * FROM (' +
  a +
  ')), b AS (SELECT true AS present, * FROM (' +
  b +
  ')) ' +
  'SELECT coalesce(a.id,b.id) AS id, a.present AS in_a, b.present AS in_b, ' +
  names.map((n) => 'a.' + n + ' AS left_' + n + ', b.' + n + ' AS right_' + n).join(', ') +
  ' FROM a FULL OUTER JOIN b ON a.id = b.id' +
  (changesOnly
    ? ' WHERE a.present IS NULL OR b.present IS NULL OR ' +
      names.map((n) => 'a.' + n + ' IS DISTINCT FROM b.' + n).join(' OR ')
    : '') +
  ' ORDER BY coalesce(a.id,b.id), a.n, b.n';
const wideNames = ['n', 'zone', 'team', 'region', 'band', 'flag', 'units', 'tax', 'p'];
const methods = ['Auto', 'Full outer join', 'Hash diff', 'Random sampling'];
const differenceOnly = '✓  Show only rows with differences';
const common = 'Common Filter (WHERE clause)';
const filterA = 'Source A filter (WHERE clause)';
const filterB = 'Source B filter (WHERE clause)';
const runPrompt = 'Run comparison without filters?';

function plan(id) {
  const commands = [],
    marks = new Map();
  const send = (op, args = {}) => commands.push({ op, ...args });
  function mark(tag, panel, frame) {
    marks.set(tag, commands.length);
    send('inspect', {
      panel,
      ...(frame ? { frame: frame === true ? 'frame.png' : frame + '.png' } : {}),
    });
  }
  const launch = (files = {}, scripts = seed, attachments = []) =>
    send('launch', {
      files: { ...files, ...scripts },
      attachments,
      ...(['compare.auto', 'compare.hash', 'compare.stop'].includes(id) ? { singleCpu: true } : {}),
    });
  const restart = () => {
    send('quit');
    send('launch', { files: {}, attachments: [] });
  };
  const key = (shortcut) => send('press', { shortcut });
  const click = (label, extra) => send('click', { label, ...extra });
  const edit = (field, text) => send('edit', { field, text });
  const sql = (text) => send('query', { text });
  const scroll = (end = true) => send('scroll', { end });
  const pick = (side, label, current = 'Select a file or table') => {
    click(current, { side });
    click(label, { picker: side });
  };
  const blank = () => key('ctrl+alt+c');
  const tables = (a, b) => {
    blank();
    pick('A', a);
    pick('B', b);
  };
  const opened = (files = reference) => {
    launch(files);
    tables(...Object.keys(files).map((name) => 'pondpilot.main.' + name.slice(0, -4)));
  };
  const selectPair = () => {
    launch(reference);
    for (const label of ['source_a', 'source_b']) send('select', { label });
    click('2 selected    •••');
    click('Compare');
  };
  const queries = ([a, b], initial = true) => {
    if (initial) {
      blank();
      pick('A', 'SQL query');
      pick('B', 'SQL query');
    }
    edit('Source A SQL', a);
    edit('Source B SQL', b);
    click('Analyze schemas');
    mark('analyzed' + commands.length, 'analyzed');
  };
  const run = (tag, frame, { filtered = false, monitor = false, prompt = false } = {}) => {
    click('Run Comparison');
    if (!filtered) {
      if (prompt) mark(tag + 'Confirmation', 'confirm', tag + '-confirm');
      click('Run comparison', { dialog: runPrompt });
    }
    if (monitor) send('progress', { action: 'watch' });
    mark(tag, 'result', frame);
  };
  const refresh = () => {
    click('Refresh');
    click('Refresh', { dialog: 'Refresh comparison?' });
  };
  const copy = (name) => send('copy', { name: name + '.tsv' });
  const report = (name) => send('report', { name: name + '.html' });
  const unchanged = () => click('Unchanged (', { prefix: true });
  const map = (name, target) => {
    click('Map to B', { row: name });
    click(target, { mapping: name });
  };
  const configureMapping = (omitted) => {
    click('tenant', { toggle: true });
    click('account', { mapping: 'tenant' });
    map('amount', 'total');
    click('Exclude', { row: omitted });
  };
  const cleanup = (empty = false) => {
    if (!empty) {
      click('Configure');
      scroll(false);
    }
    queries(tempQueries, false);
    mark('cleanup', 'config');
  };
  switch (id) {
    case web[0]:
      selectPair();
      mark('selected', 'config', true);
      break;
    case web[1]:
      selectPair();
      mark('selected', 'config', true);
      click('All types');
      for (const name of ['legacy', 'current']) {
        edit('Find columns or types', name);
        mark(name, 'schema', name);
      }
      click('Back');
      mark('back', 'config');
      break;
    case web[2]:
    case web[3]:
    case web[4]:
    case web[5]:
      selectPair();
      mark('selected', 'config');
      if (id !== web[5]) scroll();
      if (id === web[2]) click(methods[1]);
      if (id === web[3]) edit(common, 'id <= 3');
      if (id === web[4]) click(differenceOnly);
      run('initial', true, { filtered: id === web[3], prompt: id === web[2] });
      if (id === web[4]) {
        unchanged();
        mark('all', 'result', 'unchanged');
      }
      if (id === web[5]) {
        restart();
        mark('restored', 'restored', 'restored');
      }
      break;
    case web[6]:
      launch();
      queries(contract);
      configureMapping('note');
      mark('mapped', 'config', 'mapped');
      scroll();
      click('Separate');
      edit(filterA, 'tenant <= 30');
      edit(filterB, 'account <> 40');
      run('strict', 'strict', { filtered: true });
      click('Configure');
      scroll();
      click('Coerce');
      run('coerced', true, { filtered: true });
      report('mapped');
      restart();
      mark('restored', 'restored', 'restored');
      break;
    case 'compare.empty':
      launch();
      sql(emptyTables);
      blank();
      mark('blank', 'config', 'blank');
      pick('A', 'pondpilot.main.empty_a');
      mark('one', 'config');
      pick('B', 'pondpilot.main.empty_b');
      mark('two', 'config');
      run('empty', true);
      key('ctrl+1');
      sql('SELECT (SELECT count(*) FROM empty_a) AS a, (SELECT count(*) FROM empty_b) AS b');
      break;
    case 'compare.keys':
      launch();
      sql(primary);
      tables('pondpilot.earlier.sales', 'pondpilot.later.sales');
      click('Detect keys');
      mark('suggestions', 'config', 'suggestions');
      click('tenant', { toggle: true });
      mark('removed', 'config');
      click('tenant', { toggle: true });
      mark('reordered', 'config');
      click('tenant', { row: 'tenant' });
      click('account', { mapping: 'tenant' });
      mark('remapped', 'config', 'remapped');
      run('result', true);
      break;
    case 'compare.mapping':
      launch();
      sql(mapped);
      tables('pondpilot.main.old_sales', 'pondpilot.main.new_sales');
      configureMapping('stamp');
      mark('setup', 'config', 'setup');
      run('before', 'before');
      key('ctrl+1');
      sql(updateTotal);
      key('ctrl+2');
      refresh();
      mark('after', 'result', true);
      click('Configure');
      mark('revisit', 'config');
      break;
    case 'compare.filter':
      opened();
      run('before', 'before');
      click('Configure');
      scroll();
      edit(common, 'missing_column = 1');
      click('Validate');
      mark('invalid', 'validation', 'invalid');
      click('Results');
      mark('previous', 'result');
      click('Configure');
      scroll();
      click('Separate');
      edit(filterA, 'id <= 2');
      edit(filterB, 'missing_from_b = 3');
      click('Validate');
      mark('invalidB', 'validation', 'invalid-b');
      edit(filterB, 'id <= 3');
      click('Common');
      mark('common', 'config');
      click('Separate');
      mark('separate', 'config', 'separate');
      click('Validate');
      mark('validated', 'validation');
      run('filtered', true, { filtered: true });
      break;
    case 'compare.types':
      launch();
      queries(mixed);
      mark('mismatch', 'config', 'mismatch');
      run('strict', 'strict');
      click('Table view');
      mark('strictRaw', 'result');
      click('Configure');
      scroll();
      click('Coerce');
      run('coerced', true);
      click('Table view');
      mark('coercedRaw', 'result', 'coerced-raw');
      break;
    case 'compare.nulls':
      launch();
      queries(nulls);
      scroll();
      click(differenceOnly);
      run('differences', 'differences');
      unchanged();
      mark('all', 'result', true);
      copy('pairs');
      key('ctrl+1');
      sql(referenceJoin(nulls, ['n'], false));
      copy('reference');
      break;
    case 'compare.join':
      opened();
      scroll();
      click(methods[1]);
      click('Open SQL');
      mark('sql', 'editor', 'sql');
      key('ctrl+w');
      run('result', true);
      break;
    case 'compare.hash':
      launch();
      queries(wide);
      scroll();
      click(methods[2]);
      run('hash', true, { monitor: true });
      copy('hash');
      key('ctrl+1');
      sql(referenceJoin(wide, wideNames, true));
      copy('reference');
      key('ctrl+2');
      cleanup();
      break;
    case 'compare.auto':
      opened();
      run('reference', 'reference');
      click('Configure');
      scroll(false);
      pick('A', 'SQL query', 'pondpilot.main.source_a');
      pick('B', 'SQL query', 'pondpilot.main.source_b');
      for (const n of [500000, 1000001]) {
        queries(narrow(n), false);
        for (const method of [0, 1, 2]) {
          scroll();
          click(methods[method]);
          const name = n + '-' + method;
          run(name, method === 0 ? (n === 500000 ? 'narrow' : true) : false, {
            monitor: method === 2,
          });
          copy(name);
          click('Configure');
          scroll(false);
        }
      }
      queries(tempQueries, false);
      mark('cleanup', 'config');
      break;
    case 'compare.stop':
      launch();
      queries(narrow(1000001));
      scroll();
      click(methods[2]);
      click('Run Comparison');
      click('Run comparison', { dialog: runPrompt });
      send('progress', { action: 'finish', prompt: 'finish-confirm.png' });
      mark('partial', 'result', 'partial');
      copy('partial');
      refresh();
      send('progress', { action: 'cancel', prompt: 'cancel-confirm.png' });
      mark('cancelled', 'cancelled', 'cancelled');
      send('settle');
      mark('retained', 'result');
      copy('retained');
      refresh();
      send('progress', { action: 'watch' });
      mark('complete', 'result', true);
      copy('complete');
      cleanup();
      break;
    case 'compare.sample':
      opened();
      scroll();
      click(methods[3]);
      run('small', 'small');
      report('small');
      click('Configure');
      scroll(false);
      pick('A', 'SQL query', 'pondpilot.main.source_a');
      pick('B', 'SQL query', 'pondpilot.main.source_b');
      // Matching key-only inputs let the installed engine exercise both
      // clamps without materializing a large table of synthetic differences.
      for (const size of [50000, 10000100]) {
        queries(boundaryKeys(size), false);
        run('bound' + size, 'bound-' + size);
        click('Configure');
        scroll(false);
      }
      queries(sample, false);
      run('large', true);
      copy('sample');
      report('sample');
      restart();
      mark('restored', 'restored', 'restored');
      break;
    case 'compare.report':
      opened(markup);
      run('before', 'before');
      click('Columns & filters');
      edit('Filter B · name', 'Bobby');
      click('score');
      click('Apply');
      mark('filtered', 'result', true);
      click('Table view');
      mark('raw', 'result', 'raw');
      click('Comparison view');
      mark('visible', 'result');
      report('comparison');
      mark('after', 'result');
      break;
    case 'compare.denied':
      opened();
      run('before', 'before');
      send('availability', { name: 'source_b.csv', online: false });
      refresh();
      mark('error', 'failure', 'denied');
      click('Details');
      mark('details', 'details');
      click('Back');
      send('availability', { name: 'source_b.csv', online: true });
      click('Refresh data explorer');
      send('settle');
      refresh();
      mark('recovered', 'result', true);
      click('Configure');
      scroll(false);
      pick('A', 'SQL query', 'pondpilot.main.source_a');
      pick('B', 'SQL query', 'pondpilot.main.source_b');
      cleanup(true);
      break;
    case 'compare.rebuild':
      opened();
      run('before', 'before');
      restart();
      mark('stale', 'restored', 'stale');
      refresh();
      mark('rebuilt', 'result', true);
      key('ctrl+w');
      mark('closed', 'editor');
      key('ctrl+shift+t');
      mark('reopened', 'restored', 'reopened');
      click('Clear');
      click('Clear results', { dialog: 'Clear results?' });
      mark('cleared', 'config', 'cleared');
      pick('A', 'SQL query', 'pondpilot.main.source_a');
      pick('B', 'SQL query', 'pondpilot.main.source_b');
      cleanup(true);
      break;
    case 'compare.confirm':
      opened(months);
      click('Run Comparison');
      mark('prompt', 'confirm', 'prompt');
      click('Cancel', { dialog: runPrompt });
      mark('cancelled', 'config');
      run('confirmed', true, { prompt: true });
      click('Configure');
      click('Run Comparison');
      click('Cancel', { dialog: runPrompt });
      click('Results');
      mark('retained', 'result');
      click('Configure');
      scroll();
      edit(common, 'id <= 2');
      run('filtered', 'filtered', { filtered: true });
      break;
    case 'compare.details':
      opened(months);
      scroll();
      click(differenceOnly);
      run('before', 'initial');
      click('Columns & filters');
      edit('Filter Key · id', '1');
      click('Apply');
      mark('filtered', 'result', true);
      click('Reset');
      mark('reset', 'result');
      unchanged();
      mark('all', 'result', 'all');
      click('Switch light or dark mode');
      mark('light', 'result', 'light');
      click('Switch light or dark mode');
      break;
    case 'compare.documented-modes':
      opened();
      for (let i = 0; i < methods.length; i++) {
        if (i) click('Configure');
        scroll();
        click(methods[i]);
        mark('options' + i, 'config', 'options-' + i);
        run('algorithm' + i, i ? 'algorithm-' + i : true);
      }
      break;
    case 'compare.context':
      launch(reference, seed, ['rates.duckdb']);
      click('Actions for source_a');
      click('Comparison');
      mark('firstMenu', 'menu', 'first-menu');
      click('Add to Comparison');
      mark('first', 'config');
      send('expand', { label: 'prices' });
      click('Actions for prices');
      click('Comparison');
      mark('sideMenu', 'menu', 'side-menu');
      click('Set as Source B');
      mark('second', 'config');
      click('Actions for source_b');
      click('Comparison');
      click('Set as Source A');
      mark('changed', 'config', true);
      break;
    case 'compare.sources':
      launch(reference, scripts, ['rates.duckdb']);
      for (const [index, file] of [
        [1, 'source_a'],
        [2, 'source_b'],
      ]) {
        key('ctrl+' + index);
        click('Set data', { prefix: true });
        click(file, { binding: true });
      }
      mark('bound', 'editor');
      tables('pondpilot.main.source_a', 'rates.main.prices');
      mark('picked', 'config');
      send('expand', { label: 'prices' });
      for (const [from, to] of [
        ['source_a', 'A'],
        ['prices', 'B'],
      ])
        send('drag', { from, to });
      mark('dropped', 'config', 'dropped');
      run('forward', 'forward');
      click('Configure');
      for (const [from, to] of [
        ['prices', 'A'],
        ['source_a', 'B'],
      ])
        send('drag', { from, to });
      mark('swapped', 'config');
      run('reverse', 'reverse');
      click('Configure');
      pick('A', 'First', 'rates.main.prices');
      pick('B', 'Second', 'pondpilot.main.source_a');
      click('Analyze schemas');
      mark('scripts', 'analyzed', 'scripts');
      run('result', true);
      break;
    default:
      throw new Error('Unknown comparison case ' + id);
  }
  send('quit');
  return { commands, marks };
}

export function compareInputs(ids = compareIds) {
  check(ids.length && new Set(ids).size === ids.length, 'Empty or duplicate comparison cases');
  return Object.fromEntries(ids.map((id) => [id, plan(id).commands]));
}

const algorithms = ['auto', 'join', 'hash-bucket', 'sampling'];
const status = ['Added', 'Removed', 'Modified', 'Unchanged'];
const defaultDisplay = { statuses: [true, true, true, false], hidden: [], filters: [], raw: false };
const allDisplay = { ...defaultDisplay, statuses: [true, true, true, true] };
const displayText = (value) => (value == null ? null : String(value));
const rawStatus = (s) => (s === 'Unchanged' ? 'same' : s.toLowerCase());
const qualified = (s) => '"' + s.split('.').join('"."') + '"';
const catalog = (...names) =>
  names.map((n) => qualified(n.includes('.') ? n : 'pondpilot.main.' + n));
const referencePair = catalog('source_a', 'source_b');
const monthPair = catalog('january', 'february');
const sourceRows = [
  [
    [1, 'Alice', 10],
    [2, 'Bob', 20],
    [3, 'Carol', 30],
    [4, 'Dan', 40],
  ],
  [
    [1, 'Alice', 10],
    [2, 'Bobby', 20],
    [3, 'Carol', 35],
    [5, 'Eve', 50],
  ],
];
const monthRows = [
  [
    [1, 'North', 10],
    [2, 'West', 12],
    [3, 'South', 20],
  ],
  [
    [1, 'North', 12],
    [2, 'West', 12],
    [4, 'East', 24],
  ],
];
const names = ['name', 'score'];
const mappedNames = [['amount', 'total']];
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
const sameRows = (a, b) => equal(sorted(a), sorted(b));
const hash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const percent = (n, total) => (total ? ((100 * n) / total).toFixed(1) + '%' : '0%');
const tsv = (data) =>
  data
    .toString('utf8')
    .split('\n')
    .map((line) => line.split('\t'));
const asTSV = (rows) => rows.map((r) => r.map((s) => s ?? ''));
const countBy = (rows, name) => rows.filter((r) => r[0] === name).length;

// A direct pairwise reference on typed, in-memory fixture values, independent
// of PondPilot's SQL generator. NULL keys never match. Empty present rows and
// missing rows stay distinct, and duplicate keys retain each cross-product.
function joinPairs([left, right], numKeys = 1, coerce = false) {
  const matched = new Set(),
    result = [];
  function append(a, b) {
    const keys = (a ?? b).slice(0, numKeys);
    const diffs = (a ?? b).slice(numKeys).map((_, i) => {
      const x = a?.[numKeys + i] ?? null,
        y = b?.[numKeys + i] ?? null;
      const same = x === y || (coerce && x !== null && y !== null && Number(x) === Number(y));
      return [
        displayText(x),
        displayText(y),
        !a ? 'Added' : !b ? 'Removed' : same ? 'Unchanged' : 'Modified',
      ];
    });
    const label = !a
      ? 'Added'
      : !b
        ? 'Removed'
        : diffs.some((v) => v[2] === 'Modified')
          ? 'Modified'
          : 'Unchanged';
    result.push([label, ...keys.map(displayText), ...diffs.flat()]);
  }
  for (const a of left) {
    let found = false;
    for (const [i, b] of right.entries()) {
      if (!a.slice(0, numKeys).every((k, j) => k !== null && k === b[j])) continue;
      found = true;
      matched.add(i);
      append(a, b);
    }
    if (!found) append(a, null);
  }
  for (const [i, b] of right.entries()) if (!matched.has(i)) append(null, b);
  return result.sort((a, b) => {
    for (let i = 1; i <= numKeys; i++) {
      if (a[i] !== b[i])
        return a[i] === null ? 1 : b[i] === null ? -1 : Number(a[i]) - Number(b[i]);
    }
    return 0;
  });
}

function fixture(pair, values, rows, options = {}) {
  const keys = options.keys ?? ['id'];
  const display = { ...defaultDisplay, ...options.display };
  const differences = options.differences ?? true;
  const materialized = rows.filter((r) => !differences || r[0] !== 'Unchanged');
  const projected = materialized.filter(
    (r) =>
      display.raw ||
      (display.statuses[status.indexOf(r[0])] && (!options.filter || options.filter(r))),
  );
  const headers = [display.raw ? '_row_status' : 'Status'];
  for (const [i, key] of keys.entries())
    if (display.raw || !display.hidden.includes(i))
      headers.push(display.raw ? '_key_' + key : 'Key · ' + key);
  const changes = [];
  for (const [i, value] of values.entries()) {
    const [a, b] = Array.isArray(value) ? value : [value, value];
    changes.push(materialized.filter((r) => r[keys.length + 3 * (i + 1)] === 'Modified').length);
    if (display.raw) headers.push(a + '_a', a + '_b', a + '_status');
    else if (!display.hidden.includes(keys.length + i))
      headers.push('A · ' + a, 'B · ' + b, 'Δ · ' + a);
  }
  const visible = projected.map((row) => {
    const result = [display.raw ? rawStatus(row[0]) : row[0]];
    for (const i of keys.keys())
      if (display.raw || !display.hidden.includes(i)) result.push(row[1 + i]);
    for (const i of values.keys())
      if (display.raw || !display.hidden.includes(keys.length + i)) {
        const j = 1 + keys.length + 3 * i;
        result.push(row[j], row[j + 1], display.raw ? rawStatus(row[j + 2]) : row[j + 2]);
      }
    return result;
  });
  const counts = status.map((s) => countBy(materialized, s));
  return {
    pair,
    keys,
    values,
    differences,
    display,
    materialized,
    headers,
    changes,
    counts,
    visible,
    options,
  };
}

const sourceFixture = (options = {}, rows = sourceRows) =>
  fixture(referencePair, names, joinPairs(rows), { sizes: [4, 4], ...options });
const monthFixture = (options = {}, rows = monthRows) =>
  fixture(monthPair, ['region', 'revenue'], joinPairs(rows), { sizes: [3, 3], ...options });
const mixedFixture = (coerce, raw) =>
  fixture(
    mixed,
    ['score'],
    joinPairs(
      [
        [
          [1, 1],
          [2, 2],
        ],
        [
          [1, '1'],
          [2, 'bad'],
        ],
      ],
      1,
      coerce,
    ),
    { coerce, query: true, sizes: [2, 2], display: { raw } },
  );
const contractFixture = (coerce) =>
  fixture(
    contract,
    mappedNames,
    joinPairs(
      [
        [
          [1, 10, 1],
          [1, 20, 2],
          [2, 30, 3],
        ],
        [
          [1, 10, '1'],
          [1, 20, 'bad'],
          [2, 30, '4'],
        ],
      ],
      2,
      coerce,
    ),
    {
      keys: ['id', 'tenant'],
      mappings: [
        { a: 'tenant', b: 'account' },
        { a: 'amount', b: 'total' },
      ],
      excluded: ['note'],
      sizes: [4, 4],
      query: true,
      coerce,
      filters: ['tenant <= 30', 'account <> 40'],
    },
  );
const mappingFixture = (updated) =>
  fixture(
    catalog('old_sales', 'new_sales'),
    mappedNames,
    joinPairs(
      [
        [
          [1, 10, 100],
          [1, 20, 200],
          [2, 30, 300],
        ],
        [
          [1, 10, 100],
          [1, 20, 201],
          [2, 30, updated ? 302 : 300],
        ],
      ],
      2,
    ),
    {
      keys: ['id', 'tenant'],
      mappings: [
        { a: 'tenant', b: 'account' },
        { a: 'amount', b: 'total' },
      ],
      excluded: ['stamp'],
      sizes: [3, 3],
    },
  );
const nullPairs = joinPairs([
  [
    [1, null],
    [2, null],
    [3, 'left'],
    [3, 'shared'],
    [4, null],
    [null, null],
  ],
  [
    [1, null],
    [2, 'new'],
    [3, 'right'],
    [3, 'shared'],
    [5, null],
    [null, null],
  ],
]);
function wideFixture() {
  // Every omitted key is present once and equal. Enumerate all nine-by-nine
  // duplicates, every edit near a size boundary, and the two unpaired rows.
  const changed = [9, 99999, 100000, 199999, 200000, 399999];
  const row = (i, b) => [
    i < 9 ? 0 : i,
    i + Number(b && changed.includes(i)),
    ...[7, 11, 17, 23, 29, 31, 37, 41].map((n) => i % n),
  ];
  const hot = range(9, (i) => i);
  const inputs = [false, true].map((b) =>
    [...hot, ...changed, b ? 400000 : 100001].map((i) => row(i, b)),
  );
  return fixture(wide, wideNames, joinPairs(inputs), {
    query: true,
    sizes: [400000, 400000],
    duplicates: true,
    algorithm: 2,
  });
}
function largeFixture(n, algorithm, subset) {
  const rows = [
    ['Removed', '0', '0', null, 'Removed'],
    ...range(Math.floor((n - 1) / 1000), (i) => {
      const k = 1000 * (i + 1);
      return ['Modified', String(k), String(k), String(k + 1), 'Modified'];
    }),
    ['Added', String(n), null, String(n + Number(n % 1000 === 0)), 'Added'],
  ];
  return fixture(narrow(n), ['n'], subset ? rows.filter((r) => subset.has(r[1])) : rows, {
    query: true,
    sizes: [n, n],
    algorithm,
    actual: algorithm || 1,
    partial: !!subset,
  });
}

function selected(mode, name) {
  return mode.ui.buttons.find((b) => b.name === name && b.checked !== null)?.checked;
}
function enabled(mode, name) {
  return mode.ui.buttons.find((b) => b.name === name)?.enabled;
}
function validRect(rect) {
  return (
    Array.isArray(rect) &&
    rect.length === 4 &&
    rect.every(Number.isSafeInteger) &&
    rect[0] >= 0 &&
    rect[1] >= 0 &&
    rect[2] > 0 &&
    rect[3] > 0
  );
}

function gridText(raw, type) {
  if (raw === null) return 'NULL';
  return /^(?:U?BIGINT|U?INTEGER|HUGEINT)$/.test(type) && /^-?\d+$/.test(raw)
    ? BigInt(raw).toLocaleString('en-US')
    : raw;
}

function verifyConfig(c, expected, expect) {
  const { pair, keys, differences, options: o } = expected;
  expect(equal([c.left, c.right], pair), 'wrong source or SQL text');
  expect(c.query_a === !!o.query && c.query_b === !!o.query, 'query/table input mode changed');
  expect(equal(c.keys, keys), 'wrong key order or detection');
  expect(
    equal(c.mappings, o.mappings ?? []) && equal(c.excluded, o.excluded ?? []),
    'wrong mappings or exclusions',
  );
  expect(c.coerce === !!o.coerce && c.differences === differences, 'comparison options changed');
  expect(c.algorithm === algorithms[o.algorithm ?? 0], 'requested method changed');
  expect(
    c.separate === !!o.filters &&
      c.common_filter === (o.common ?? '') &&
      equal([c.filter_a, c.filter_b], o.filters ?? ['', '']),
    'WHERE settings were not retained',
  );
  expect(equal([c.count_a, c.count_b], o.sizes), 'unexpected source row counts');
  expect(equal([c.data_a, c.data_b], o.bindings ?? ['', '']), 'query bindings differ');
  if (o.query)
    expect(
      equal([c.alias_a, c.alias_b], o.aliases ?? ['Query A', 'Query B']),
      'query names differ',
    );
  const columns = [c.columns_a, c.columns_b].map((list) => list.map((item) => item.name));
  if (equal(pair, referencePair))
    expect(
      equal(columns, [
        ['id', 'name', 'score', 'legacy'],
        ['id', 'name', 'score', 'current'],
      ]),
      'incorrect persisted source schema',
    );
  if (equal(pair, monthPair))
    expect(
      columns.every((cols) => equal(cols, ['id', 'region', 'revenue'])),
      'wrong monthly input schema',
    );
  if (equal(pair, mixed))
    expect(
      equal([c.columns_a[1]?.dataType, c.columns_b[1]?.dataType], ['INTEGER', 'VARCHAR']),
      'original mixed types lost',
    );
  if (o.keys?.length > 1) expect(c.manual_keys, 'manual key order was discarded');
}

// Compute the page and full-result statistics from the independent pairs.
// Hidden columns still participate in the full report. A clipped header
// need only describe the part of the page that is actually on screen.
function columnStats(expected, pageSize) {
  const { keys, values, headers, materialized, visible } = expected;
  const rows = pageSize ? visible.slice(0, pageSize) : materialized;
  return values.flatMap((value, i) => {
    const [a, b] = Array.isArray(value) ? value : [value, value];
    const col = pageSize ? headers.indexOf('A · ' + a) : 1 + keys.length + 3 * i;
    if (col < 0) return [];
    const counts = status.map((name) => rows.filter((r) => r[col + 2] === name).length);
    const changed = rows.length - counts[3];
    const label = a === b ? a : a + ' → ' + b;
    const rate = pageSize
      ? Math.round((changed * 100) / rows.length) + '%'
      : percent(changed, rows.length);
    const detail = counts.map((n, j) => n + ' ' + status[j].toLowerCase()).join(', ');
    const size = rows.length === 1 ? '1 row' : rows.length + ' rows';
    return [
      {
        col,
        text: label + '. Differences ' + rate + ' of ' + size + ' on this page. ' + detail + '.',
        report: [escapeHtml(label), ...counts.map(String), rate],
      },
    ];
  });
}

function verifyResult(event, expected, expect, stale = false) {
  const { state, ui } = event,
    { config: c, cache } = state,
    summary = c.summary;
  const { keys, visible, headers, changes, counts, display, materialized, options: o } = expected;
  verifyConfig(c, expected, expect);
  expect(
    ui.labels.includes('Comparison Summary') &&
      !ui.labels.includes('Configure comparison') &&
      !ui.labels.includes('Schema Comparison'),
    'summary not displayed',
  );
  const method = o.actual ?? (o.algorithm || 1);
  const total = materialized.length;
  expect(
    summary.available &&
      summary.algorithm === algorithms[method] &&
      Number.isFinite(Date.parse(summary.at)) &&
      Number.isSafeInteger(summary.elapsed_ms) &&
      summary.elapsed_ms >= 0,
    'wrong executed algorithm or run metadata',
  );
  expect(
    equal(
      counts,
      status.map((s) => summary[s.toLowerCase()]),
    ) && equal(changes, summary.changes),
    'incorrect summary or column differences',
  );
  expect(equal(summary.display, display), 'wrong display filters, statuses or hidden columns');
  expect(
    summary.partial === !!o.partial && summary.sample === (o.sample ?? 0),
    'incorrect partial or sample metadata',
  );
  if (method === 2) {
    expect(
      Number.isSafeInteger(summary.buckets) &&
        summary.buckets >= (o.sizes[0] > 100000 ? 4 : 1) &&
        summary.completed > 0 &&
        Number.isSafeInteger(summary.completed) &&
        (o.partial ? summary.completed < summary.buckets : summary.completed === summary.buckets),
      'missing or incomplete bucket accounting',
    );
  } else expect(!summary.completed && !summary.buckets, 'unexpected partition work');
  const caption =
    (counts[0] + counts[1] + counts[2] === 0
      ? 'No differences found'
      : 'Showing ' + visible.length + ' of ' + total + ' rows') +
    '    ·    ' +
    methods[method] +
    '    ·    ' +
    summary.elapsed_ms +
    ' ms';
  expect(
    ui.labels.some((n) => n.startsWith(caption)),
    'wrong visible totals or method',
  );
  expect(
    ui.labels.includes((o.coerce ? 'Coerce' : 'Strict') + ' · Keys ' + keys.join(', ')),
    'wrong visible comparison mode or key order',
  );
  for (const [i, name] of ['A', 'B'].entries()) {
    const label = o.query
      ? (o.aliases?.[i] ?? 'Query ' + name)
      : expected.pair[i].replaceAll('"', '');
    expect(ui.labels.includes(name + ' · ' + label), 'source ' + name + ' not shown in summary');
  }
  const flags = ui.labels.filter((n) =>
    /^(Saved · |Saved snapshot · |Sampled · |Partial · )/.test(n),
  );
  const flag = o.sample
    ? 'Sampled · ' + o.sample + ' keys from A. Additions unique to B are omitted.'
    : o.partial
      ? 'Partial · ' + summary.completed + '/' + summary.buckets + ' buckets'
      : '';
  const prefix = stale ? (flag ? 'Saved · ' : 'Saved snapshot · Refresh to run again.') : '';
  expect(
    equal(flags, prefix || flag ? [prefix + flag] : []),
    'sample, partial or saved-result label missing or wrong',
  );
  expect(
    ui.labels.includes('Saved preview') === stale &&
      enabled(event, 'Refresh') === true &&
      enabled(event, 'Clear') === true &&
      enabled(event, 'Export Report') === true,
    'incorrect refresh or saved-preview state',
  );
  const statuses = ui.buttons.filter((b) =>
    /^(?:✓ {2})?(?:Added|Removed|Modified|Unchanged) \(/.test(b.name),
  );
  const n = expected.differences ? 3 : 4;
  expect(
    statuses.length === n &&
      statuses.every((b, i) => {
        const on = display.raw || display.statuses[i],
          live = !stale && !display.raw;
        const title =
          (on && live ? '✓  ' : '') +
          status[i] +
          ' (' +
          counts[i] +
          ')   ' +
          percent(counts[i], total);
        return b.name === title && b.checked === on && b.enabled === live && validRect(b.rect);
      }),
    'visible status counts, percentages or switches differ',
  );
  expect(
    equal(cache.headers, headers) &&
      cache.total === visible.length &&
      cache.types.length === headers.length,
    'wrong result columns or row count',
  );
  const preview = visible.slice(0, 40);
  if (visible.length <= 40 || !o.duplicates) {
    expect(
      o.duplicates ? sameRows(cache.rows, preview) : equal(cache.rows, preview),
      'saved detail differs from expected values or row multiplicity',
    );
  } else {
    // A partial page of a duplicate group may be emitted in any order.
    const full = sorted(visible);
    expect(
      cache.rows.length === preview.length &&
        cache.rows.every((r) => {
          const i = full.indexOf(JSON.stringify(r));
          if (i < 0) return false;
          full.splice(i, 1);
          return true;
        }),
      'saved detail includes an unexpected duplicate pair',
    );
  }
  if (!visible.length) {
    expect(
      ui.labels.includes('No rows') || ui.labels.some((s) => s.startsWith('Result grid. 0 rows')),
      'empty result not visible',
    );
    return;
  }
  const grid = ui.grid;
  const page =
    stale || visible.length > 100
      ? '1-' + Math.min(visible.length, stale ? 40 : 100) + ' out of '
      : '';
  expect(
    grid?.grid.startsWith(
      'Result grid. ' + page + visible.length.toLocaleString('en-US') + ' row',
    ) &&
      validRect(grid?.rect) &&
      grid.headers.length > 0 &&
      grid.rows.length >= Math.min(5, visible.length),
    'missing visible result grid',
  );
  if (grid) {
    expect(
      grid.headers.every((h, i) => h.label.startsWith(headers[i] + ', ') && validRect(h.rect)),
      'visible grid headings differ',
    );
    const rates = ui.labels.filter(
      (s) => /\. Differences \d+% of \d+ rows? on this page\./.test(s) && !s.startsWith('Sort by '),
    );
    const wanted = display.raw
      ? []
      : columnStats(expected, stale ? 40 : 100)
          .filter(({ col }) => col < grid.headers.length)
          .map(({ text }) => text);
    expect(equal(rates, wanted), 'wrong per-column counts, names or page rates');
    expect(
      grid.rows.slice(0, 5).every(
        (row, i) =>
          row.index === String(i + 1) &&
          row.cells.length === grid.headers.length &&
          row.cells.every((cell, j) => {
            const raw = cache.rows[i]?.[j],
              value = gridText(raw, cache.types[j]);
            if (
              !validRect(cell.rect) ||
              (cell.text !== value &&
                !(
                  cell.text.length > 1 &&
                  cell.text.endsWith('…') &&
                  value?.startsWith(cell.text.slice(0, -1))
                ))
            )
              return false;
            if (display.raw) return true;
            const row = cache.rows[i],
              side = /^([AB]) · /.exec(headers[j])?.[1];
            const missing =
              (side === 'A' && row[0] === 'Added') || (side === 'B' && row[0] === 'Removed');
            const mark = missing
              ? 'No matching row in ' + side
              : row[j + (side === 'A' ? 2 : 1)] + ' value';
            const spoken =
              'Row ' +
              (i + 1) +
              ', ' +
              headers[j] +
              ', ' +
              (raw === null ? 'SQL NULL' : value) +
              '. ' +
              row[0] +
              ' row';
            return ui.cells.includes(spoken + (side ? '. ' + mark : ''));
          }),
      ),
      'displayed cell text differs from saved result',
    );
  }
}

// The monthly and reference rows exercise every class, both changed sides,
// a matching value inside a modified row and the absent side of an outer
// join. Sample the backgrounds inside the actual AT-SPI cell rectangles.
// A correct label alone must not count as visible highlighting.
function checkHighlights(event, bytes, light, expect) {
  const { cache, config } = event.state;
  const raw = config.summary.display.raw;
  const base = light ? 0xfdfdfd : 0x242b35;
  const tones = light
    ? [0x21753b, 0xc12146, 0x9d500e, 0x626c7e]
    : [0x75c277, 0xf37391, 0xf7b987, 0xa8b3c4];
  const rgb = (color) => [color >> 16, (color >> 8) & 255, color & 255];
  const mix = (paper, ink, amount) => paper.map((c, i) => c + (ink[i] - c) * amount);
  check(
    bytes.length > 32 &&
      bytes.readUInt32BE(0) === 0x89504e47 &&
      bytes[24] === 8 &&
      [2, 6].includes(bytes[25]) &&
      !bytes[28] &&
      bytes.readUInt32BE(16) * bytes.readUInt32BE(20) <= 4000000,
    'Expected an RGB comparison capture',
  );
  const { width, height, data } = PNG.sync.read(bytes);
  const hasFill = ([x, y, w, h], color) => {
    if (x < 0 || y < 0 || x + w > width || y + h > height || w < 32 || h < 14) return false;
    let seen = 0,
      matched = 0;
    for (let dy = 3; dy < h - 3; dy += 3)
      for (let dx = 6; dx < w - 6; dx += 5) {
        const at = 4 * ((y + dy) * width + x + dx);
        seen++;
        if (color.every((channel, i) => Math.abs(channel - data[at + i]) <= 3)) matched++;
      }
    return seen > 0 && matched > seen / 2;
  };
  const view = event.ui.grid;
  expect(
    view?.rows.length === cache.rows.length &&
      view.rows.every(({ cells }, i) => {
        const row = cache.rows[i];
        if (raw) return cells.every((cell) => hasFill(cell.rect, rgb(i % 2 ? 0x191d24 : base)));
        const tone = rgb(tones[status.indexOf(row[0])]);
        const paper = mix(rgb(base), tone, row[0] === 'Unchanged' ? 0.06 : light ? 0.105 : 0.245);
        const accent = mix(paper, tone, light ? 0.18 : 0.19);
        return (
          cells.length === cache.headers.length &&
          cells.every((cell, j) => {
            if (!j) return true; // The status text sits on a badge.
            const side = /^([AB]) · /.exec(cache.headers[j])?.[1];
            const absent = side === 'A' ? row[0] === 'Added' : row[0] === 'Removed';
            const changed = side && !absent && row[j + (side === 'A' ? 2 : 1)] !== 'Unchanged';
            return hasFill(cell.rect, changed ? accent : paper);
          })
        );
      }),
    'incorrect ' + (raw ? 'raw grid' : light ? 'light' : 'dark') + ' row or cell backgrounds',
  );
}

function compareControls(id, events, marks, artifacts, expect) {
  const get = (tag) => events[marks.get(tag)];
  const config = (tag) => get(tag).state.config;
  const summary = (tag) => config(tag).summary;
  const has = (tag, label) => get(tag).ui.labels.includes(label);
  const observations = [],
    effects = [];
  const report = (name, tag, expected) => {
    const output = artifacts.get(name + '.html');
    const actual = events.find((e) => e.command?.name === name + '.html');
    expect(equal(actual.state, get(tag).state), 'export changed displayed state or settings');
    verifyReport(output, expected, summary(tag), expect);
    effects.push('reopened ' + name + '.html and checked its summary, inputs and visible detail');
  };
  function result(tag, expected, stale = false) {
    verifyResult(get(tag), expected, (ok, why) => expect(ok, tag + ' ' + why), stale);
    const s = summary(tag);
    observations.push(
      tag +
        ' ' +
        s.algorithm +
        ' +' +
        s.added +
        ' −' +
        s.removed +
        ' modified ' +
        s.modified +
        ' unchanged ' +
        s.unchanged +
        ' showing ' +
        get(tag).state.cache.total +
        (s.sample ? ' sampled ' + s.sample : '') +
        (s.buckets ? ' buckets ' + s.completed + '/' + s.buckets : '') +
        (stale ? ' saved preview' : ''),
    );
  }
  function unchanged(a, b, view = true) {
    const before = structuredClone(config(a)),
      after = structuredClone(config(b));
    if (!view) {
      delete before.summary.display;
      delete after.summary.display;
    }
    expect(
      equal(before, after) && (!view || equal(get(a).state.cache, get(b).state.cache)),
      a + ' to ' + b + ' unexpectedly changed a prior run',
    );
    effects.push(a + ' → ' + b + ' retained run ' + summary(b).at);
  }
  function refreshed(a, b) {
    const before = structuredClone(config(a)),
      after = structuredClone(config(b));
    expect(
      before.summary.at < after.summary.at && equal(before.summary.display, after.summary.display),
      'no fresh completion or display settings changed on refresh',
    );
    delete before.summary;
    delete after.summary;
    expect(equal(before, after), 'refresh changed comparison inputs');
    effects.push('explicit refresh ' + summary(a).at + ' → ' + summary(b).at);
  }
  function setup(tag, pair, keys, ready) {
    const { state, ui } = get(tag),
      c = state.config;
    expect(
      has(tag, 'Configure comparison') &&
        has(tag, 'Schema Comparison') === pair.every(Boolean) &&
        !has(tag, 'Comparison Summary') &&
        enabled(get(tag), 'Run Comparison') === ready &&
        !c.summary.available &&
        !state.cache.headers.length &&
        equal([c.left, c.right], pair),
      tag + ' invalid setup or premature execution',
    );
    if (keys)
      expect(
        equal(c.keys, keys) && keys.every((k) => selected(get(tag), k) === true),
        tag + ' incorrect suggested or checked keys',
      );
    expect(
      state.tabs.filter((t) => t.kind === 'comparison').length === 1,
      tag + ' duplicate or absent comparison tab',
    );
    for (const q of pair.filter((v) => v.startsWith('"')))
      expect(ui.labels.includes(q.replaceAll('"', '')), tag + ' source button is missing');
  }
  function copied(name, expected) {
    const [headers, ...rows] = tsv(artifacts.get(name + '.tsv'));
    expect(
      equal(headers, expected.headers) && sameRows(rows, asTSV(expected.visible)),
      name + ' copied detail differs from complete expected row multiset',
    );
    effects.push(name + ' copied and checked all ' + rows.length + ' rows');
  }
  function rawReference(expected, fieldNames) {
    const [headers, ...rows] = tsv(artifacts.get('reference.tsv'));
    const cols = ['id', 'in_a', 'in_b', ...fieldNames.flatMap((n) => ['left_' + n, 'right_' + n])];
    const raw = expected.materialized.map((r) => [
      r[1],
      r[0] === 'Added' ? null : 'true',
      r[0] === 'Removed' ? null : 'true',
      ...fieldNames.flatMap((_, i) => [r[2 + 3 * i], r[3 + 3 * i]]),
    ]);
    expect(
      equal(headers, cols) && sameRows(rows, asTSV(raw)),
      'independent full outer join did not match all raw values and presence flags',
    );
    effects.push(
      'separate SQL session full outer join matched ' +
        rows.length +
        ' rows including multiplicities',
    );
  }
  function cleaned(remaining = 1) {
    const c = config('cleanup');
    expect(
      equal([c.left, c.right], tempQueries) &&
        c.count_a === remaining &&
        c.count_b === 0 &&
        has('cleanup', remaining + ' rows') &&
        has('cleanup', '0 rows'),
      'temporary comparison objects leaked',
    );
    effects.push(
      'same-session duckdb_tables() found ' +
        c.count_a +
        ' results and ' +
        c.count_b +
        ' temporary inputs',
    );
  }
  function progress(tag, index) {
    const e = events.filter((v) => v.event === 'progress')[index];
    const item = e.progress.map(([, label]) => label).filter((s) => s.includes('buckets complete'));
    const progress = item.map((s) =>
      s
        .match(/^(\d+) of (\d+) buckets complete\s+·\s+(\d+) source rows\s+·\s+(\d+) result rows$/)
        ?.slice(1)
        .map(Number),
    );
    const s = summary(tag);
    expect(
      e.progress.some(([, label]) => label === 'Comparing hash buckets') &&
        progress.length &&
        progress.every(
          (p, i) =>
            p &&
            p[1] === s.buckets &&
            p[0] < p[1] &&
            p[0] <= s.completed &&
            (p[0] ? p[2] > 0 : !p[2] && !p[3]) &&
            p[2] < config(tag).count_a + config(tag).count_b &&
            p[3] <= get(tag).state.cache.total &&
            (p[0] !== s.completed || p[3] === get(tag).state.cache.total) &&
            (!i ||
              (p[0] > progress[i - 1][0] &&
                p[2] > progress[i - 1][2] &&
                p[3] >= progress[i - 1][3])),
        ) &&
        progress.some((p) => p && p[0] > 0 && p[2] > 0),
      'missing or inconsistent live bucket progress',
    );
    observations.push(tag + ' live ' + item.at(-1));
  }

  if (web.slice(0, 6).includes(id)) {
    setup('selected', referencePair, ['id'], true);
    expect(
      enabled(get('selected'), 'pondpilot.main.source_a') &&
        enabled(get('selected'), 'pondpilot.main.source_b') &&
        has(
          'selected',
          '3 exact matches    ·    0 type mismatches    ·    1 only in A    ·    1 only in B',
        ) &&
        has('selected', 'Only in Source A') &&
        has('selected', 'Only in Source B') &&
        has('selected', 'legacy') &&
        has('selected', 'current'),
      'selected sources or schema summary differ',
    );
    observations.push('selected both CSVs, id checked, 3 exact and 1 unique on each side');
    effects.push('single comparison opened with enabled Run and no result');
  }
  switch (id) {
    case web[0]:
      break;
    case web[1]:
      for (const [name, other, side] of [
        ['legacy', 'current', 'A'],
        ['current', 'legacy', 'B'],
      ]) {
        expect(
          has(name, name) &&
            !has(name, other) &&
            has(name, 'Only in ' + side) &&
            has(name, side + ' · VARCHAR') &&
            get(name).ui.fields['Find columns or types'] === name &&
            !has(name, 'Match') &&
            equal(config(name), config('selected')),
          'wrong schema search for ' + name,
        );
      }
      setup('back', referencePair, ['id'], true);
      expect(equal(config('back'), config('selected')), 'schema search changed mappings');
      observations.push('All types isolated legacy in A and current in B');
      effects.push('search and Back retained both schemas and key mapping');
      break;
    case web[2]:
      result('initial', sourceFixture({ algorithm: 1 }));
      expect(has('initialConfirmation', runPrompt), 'unfiltered confirmation missing');
      checkHighlights(get('initial'), artifacts.get('frame.png'), false, expect);
      effects.push('matched both changed pairs and both unpaired rows to the painted cells');
      break;
    case web[3]:
      result(
        'initial',
        sourceFixture(
          { common: 'id <= 3' },
          sourceRows.map((rows) => rows.slice(0, 3)),
        ),
      );
      effects.push('common WHERE limited both inputs without confirmation');
      break;
    case web[4]:
      result('initial', sourceFixture({ differences: false }));
      result('all', sourceFixture({ differences: false, display: allDisplay }));
      unchanged('initial', 'all', false);
      break;
    case web[5]:
      result('initial', sourceFixture());
      result('restored', sourceFixture(), true);
      unchanged('initial', 'restored');
      break;
    case web[6]: {
      const mappingText = get('mapped').ui.labels.join('|');
      expect(
        mappingText.includes('amount|INTEGER|→|total|VARCHAR|Exclude') &&
          mappingText.includes('note|VARCHAR|→|note|VARCHAR|Include'),
        'mapped type mismatch or excluded note is not visible',
      );
      result('strict', contractFixture(false));
      result('coerced', contractFixture(true));
      report('mapped', 'coerced', contractFixture(true));
      result('restored', contractFixture(true), true);
      unchanged('coerced', 'restored');
      expect(
        config('strict').columns_a.find((c) => c.name === 'amount')?.dataType === 'INTEGER' &&
          config('strict').columns_b.find((c) => c.name === 'total')?.dataType === 'VARCHAR',
        'wrong mapped column types',
      );
      effects.push('mapped compound keys, excluded note and independent filters survived restart');
      break;
    }
    case 'compare.empty':
      setup('blank', ['', ''], [], false);
      setup('one', [...catalog('empty_a'), ''], [], false);
      setup('two', catalog('empty_a', 'empty_b'), ['id'], true);
      result('empty', fixture(catalog('empty_a', 'empty_b'), [], [], { sizes: [0, 0] }));
      expect(
        events
          .filter((e) => e.event === 'query')
          .every((e) => equal(e.state.cache.rows, [['0', '0']])),
        'original empty table contents changed',
      );
      effects.push(
        'Run disabled for zero and one sources, both tables still empty after comparison',
      );
      break;
    case 'compare.keys': {
      const pair = catalog('pondpilot.earlier.sales', 'pondpilot.later.sales');
      setup('suggestions', pair, ['tenant', 'id'], true);
      const c = config('suggestions');
      expect(
        [c.columns_a, c.columns_b].every((cols) =>
          equal(
            cols.filter((col) => col.isPrimaryKey).map((col) => col.name),
            ['tenant', 'id'],
          ),
        ) &&
          selected(get('suggestions'), 'weak_id') === false &&
          !c.manual_keys,
        'compound primary key was not preferred',
      );
      setup('removed', pair, ['id'], true);
      setup('reordered', pair, ['id', 'tenant'], true);
      setup('remapped', pair, ['id', 'tenant'], true);
      expect(
        config('remapped').manual_keys &&
          selected(get('remapped'), 'weak_id') === false &&
          selected(get('remapped'), 'amount') === false,
        'remap lost unrelated value columns',
      );
      result(
        'result',
        fixture(
          pair,
          ['weak_id', 'amount'],
          joinPairs(
            [
              [
                [5, 10, 91, 100],
                [5, 20, 92, 200],
                [7, 10, 93, 300],
              ],
              [
                [5, 10, 91, 100],
                [5, 20, 92, 202],
                [6, 30, 94, 400],
              ],
            ],
            2,
          ),
          { keys: ['id', 'tenant'], mappings: [{ a: 'tenant', b: 'account' }], sizes: [3, 3] },
        ),
      );
      observations.push('tenant,id → id,tenant with tenant mapped to account');
      effects.push('weak_id and amount remained comparable');
      break;
    }
    case 'compare.mapping':
      result('before', mappingFixture(false));
      result('after', mappingFixture(true));
      refreshed('before', 'after');
      expect(
        equal(config('after'), config('revisit')) &&
          has('revisit', 'Include') &&
          has('revisit', '2 keys  ·  1 values  ·  1 excluded'),
        'revisiting setup lost mappings or exclusions',
      );
      expect(
        equal(events.filter((e) => e.event === 'query').at(-1).state.cache.rows, [
          ['10', '1', '100', '2026-02-01'],
          ['20', '1', '201', '2026-02-02'],
          ['30', '2', '302', '2026-02-03'],
        ]),
        'wrong row updated',
      );
      effects.push('only a changed total added a modification, differing stamps ignored');
      break;
    case 'compare.filter':
      result('before', sourceFixture());
      expect(
        get('invalid').ui.labels.some(
          (s) => s.startsWith('Filter A · ') && s.includes('missing_column'),
        ) &&
          has('invalid', 'Details') &&
          has('invalid', 'Results'),
        'invalid WHERE did not name the failed input',
      );
      expect(
        get('invalidB').ui.labels.some(
          (s) => s.startsWith('Filter B · ') && s.includes('missing_from_b'),
        ) &&
          get('invalidB').ui.fields[filterA] === 'id <= 2' &&
          has('invalidB', 'Results'),
        'invalid independent B filter got the wrong error or changed A',
      );
      for (const tag of ['invalid', 'invalidB', 'previous', 'common', 'separate', 'validated'])
        unchanged('before', tag);
      result('previous', sourceFixture());
      expect(
        get('common').ui.fields[common] === 'missing_column = 1' &&
          get('separate').ui.fields[filterA] === 'id <= 2' &&
          get('separate').ui.fields[filterB] === 'id <= 3' &&
          has('validated', 'DuckDB validated both filters.'),
        'WHERE drafts were lost or not validated',
      );
      result(
        'filtered',
        sourceFixture({ common: 'missing_column = 1', filters: ['id <= 2', 'id <= 3'] }, [
          sourceRows[0].slice(0, 2),
          sourceRows[1].slice(0, 3),
        ]),
      );
      effects.push(
        'failed draft preserved results, valid filters left Bob modified and Carol added',
      );
      break;
    case 'compare.types':
      expect(
        get('mismatch').ui.labels.some((s) => s.includes('1 type mismatches')) &&
          has(
            'mismatch',
            'Strict comparison treats different types as different values. Use Coerce to convert them.',
          ),
        'type mismatch was not surfaced',
      );
      for (const mode of ['strict', 'coerced']) {
        result(mode, mixedFixture(mode === 'coerced', false));
        result(mode + 'Raw', mixedFixture(mode === 'coerced', true));
        unchanged(mode, mode + 'Raw', false);
      }
      effects.push('1 and text 1 normalized only in Coerce, raw bad value retained');
      break;
    case 'compare.nulls': {
      const detail = (display) =>
        fixture(nulls, ['n'], nullPairs, {
          query: true,
          sizes: [6, 6],
          differences: false,
          duplicates: true,
          display,
        });
      result('differences', detail(defaultDisplay));
      result('all', detail(allDisplay));
      unchanged('differences', 'all', false);
      copied('pairs', detail(allDisplay));
      rawReference(detail(allDisplay), ['n']);
      effects.push('all four duplicate pairs retained and NULL keys stayed separate');
      break;
    }
    case 'compare.join': {
      const { state, ui } = get('sql'),
        sql = state.tabs[state.active].sql;
      expect(
        ui.editor === sql &&
          /FULL OUTER JOIN/.test(sql) &&
          !/\b(?:LEFT|RIGHT|INNER)\s+(?:OUTER\s+)?JOIN\b/i.test(sql) &&
          sql.includes("a.present IS NULL THEN 'Added' WHEN b.present IS NULL THEN 'Removed'") &&
          sql.includes('ON a.k0 = b.k0') &&
          referencePair.every((q) => sql.includes("query_table('" + q + "')")) &&
          sql.includes("WHERE row_status <> 'Unchanged'"),
        'generated SQL differs from a full outer join on both sources',
      );
      result('result', sourceFixture({ algorithm: 1 }));
      effects.push('Open SQL exposed only the full outer join and presence checks');
      break;
    }
    case 'compare.auto':
      result('reference', sourceFixture());
      for (const [index, n] of [500000, 1000001].entries()) {
        for (const method of [0, 1, 2]) {
          const tag = n + '-' + method,
            expected = largeFixture(n, method);
          result(tag, expected);
          copied(tag, expected);
        }
        progress(n + '-2', index);
      }
      cleaned();
      break;
    case 'compare.hash': {
      const expected = wideFixture();
      result('hash', expected);
      progress('hash', 0);
      copied('hash', expected);
      rawReference(expected, wideNames);
      cleaned();
      break;
    }
    case 'compare.stop': {
      const [, ...partial] = tsv(artifacts.get('partial.tsv'));
      const subset = new Set(partial.map((r) => r[1]));
      const first = largeFixture(1000001, 2, subset),
        full = largeFixture(1000001, 2);
      expect(subset.size > 0 && subset.size < 1002, 'early result is not a proper subset');
      result('partial', first);
      copied('partial', first);
      progress('partial', 0);
      for (const tag of ['cancelled', 'retained']) {
        result(tag, first);
        unchanged('partial', tag);
      }
      const cancelled = get('cancelled').ui.labels;
      expect(
        cancelled.some((line) => /cancel|interrupt/i.test(line)) && cancelled.includes('Details'),
        'no cancellation notice',
      );
      copied('retained', first);
      result('complete', full);
      copied('complete', full);
      progress('complete', 2);
      refreshed('retained', 'complete');
      cleaned();
      break;
    }
    case 'compare.sample': {
      const small = sourceFixture({ algorithm: 3, sample: 4 }, [
        sourceRows[0],
        sourceRows[1].slice(0, 3),
      ]);
      result('small', small);
      report('small', 'small', small);
      for (const [size, count] of [
        [50000, 1000],
        [10000100, 100000],
      ])
        result(
          'bound' + size,
          fixture(boundaryKeys(size), [], [], {
            query: true,
            algorithm: 3,
            sample: count,
            sizes: [size, size + 1],
          }),
        );
      const [, ...rows] = tsv(artifacts.get('sample.tsv'));
      const keys = rows.map((r) => Number(r[1]));
      const n = Math.min(100000, Math.max(1000, Math.floor(1000000 * 0.01)));
      expect(
        keys.length === n &&
          keys.every(
            (v, i) => Number.isSafeInteger(v) && v >= 0 && v < 1000000 && (!i || v > keys[i - 1]),
          ) &&
          keys.at(-1) > n,
        'sampling keys are not a distinct 1% subset of A',
      );
      const large = fixture(
        sample,
        ['n'],
        keys.map((k) => ['Modified', String(k), String(k), String(k + 1), 'Modified']),
        { query: true, algorithm: 3, sample: n, sizes: [1000000, 1000001] },
      );
      result('large', large);
      copied('sample', large);
      report('sample', 'large', large);
      result('restored', large, true);
      unchanged('large', 'restored');
      effects.push('sample omitted B-only keys and remained explicitly labeled');
      break;
    }
    case 'compare.report': {
      const inputs = structuredClone(sourceRows);
      inputs[0][1][1] = unsafe;
      const display = { hidden: [2], filters: ['', '', 'Bobby'] };
      const filtered = sourceFixture({ display, filter: (r) => r[3] === 'Bobby' }, inputs);
      result('before', sourceFixture({}, inputs));
      result('filtered', filtered);
      result('raw', sourceFixture({ display: { ...display, raw: true } }, inputs));
      checkHighlights(get('raw'), artifacts.get('raw.png'), false, expect);
      result('visible', filtered);
      report('comparison', 'visible', filtered);
      result('after', filtered);
      unchanged('before', 'filtered', false);
      unchanged('filtered', 'visible');
      unchanged('visible', 'after');
      break;
    }
    case 'compare.denied':
      for (const tag of ['before', 'error', 'recovered']) result(tag, sourceFixture());
      unchanged('before', 'error');
      expect(
        has('error', 'Details') &&
          has('details', 'Comparison error') &&
          get('details').ui.labels.some(
            (s) =>
              /Source B · pondpilot\.main\.source_b|Source B is unavailable/i.test(s) &&
              /no files found|not found|does not exist|missing|unavailable|cannot open/i.test(s),
          ),
        'failure did not identify inaccessible B',
      );
      refreshed('error', 'recovered');
      expect(!has('recovered', 'Details'), 'error still visible after recovery');
      cleaned();
      break;
    case 'compare.rebuild':
      for (const tag of ['before', 'stale', 'rebuilt', 'reopened'])
        result(tag, sourceFixture(), tag === 'stale' || tag === 'reopened');
      unchanged('before', 'stale');
      refreshed('stale', 'rebuilt');
      unchanged('rebuilt', 'reopened');
      expect(!get('closed').state.tabs.some((t) => t.kind === 'comparison'), 'tab did not close');
      setup('cleared', referencePair, ['id'], true);
      verifyConfig(config('cleared'), sourceFixture(), expect);
      cleaned(0);
      break;
    case 'compare.confirm':
      expect(
        has('prompt', runPrompt) && has('confirmedConfirmation', runPrompt),
        'confirmation prompt absent',
      );
      setup('cancelled', monthPair, ['id'], true);
      expect(
        equal(config('cancelled'), config('prompt')),
        'cancelling initial prompt changed configuration',
      );
      result('confirmed', monthFixture());
      result('retained', monthFixture());
      unchanged('confirmed', 'retained');
      result(
        'filtered',
        monthFixture(
          { common: 'id <= 2' },
          monthRows.map((a) => a.slice(0, 2)),
        ),
      );
      break;
    case 'compare.details': {
      const initial = monthFixture({ differences: false });
      result('before', initial);
      result(
        'filtered',
        monthFixture({
          differences: false,
          display: { filters: ['1'] },
          filter: (r) => r[1] === '1',
        }),
      );
      result('reset', initial);
      const all = monthFixture({ differences: false, display: allDisplay });
      for (const tag of ['all', 'light']) {
        result(tag, all);
        checkHighlights(get(tag), artifacts.get(tag + '.png'), tag === 'light', expect);
      }
      unchanged('all', 'light');
      effects.push('checked added, removed, modified and unchanged backgrounds in both themes');
      unchanged('before', 'filtered', false);
      unchanged('before', 'reset');
      unchanged('before', 'all', false);
      expect(
        ['A · revenue, 10', 'B · revenue, 12'].every((v) =>
          get('filtered').ui.cells.includes('Row 1, ' + v + '. Modified row. Modified value'),
        ),
        'revenue changes were not visibly marked',
      );
      break;
    }
    case 'compare.documented-modes':
      checkShippingMethods(expect);
      for (let i = 0; i < methods.length; i++) {
        const tag = 'options' + i;
        expect(
          methods.every((name, j) => selected(get(tag), name) === (i === j)) &&
            !get(tag).ui.labels.some((n) => /^(left|right|inner)( outer)?( join)?$/i.test(n)),
          'native method choices or selection differ from shipping registry',
        );
        result(
          'algorithm' + i,
          i === 3
            ? sourceFixture({ algorithm: 3, sample: 4 }, [sourceRows[0], sourceRows[1].slice(0, 3)])
            : sourceFixture({ algorithm: i }),
        );
      }
      effects.push(
        'README join-type discrepancy resolved against the registry and all four shipping labels',
      );
      break;
    case 'compare.context': {
      const [a, b] = referencePair,
        [table] = catalog('rates.main.prices');
      expect(
        has('firstMenu', 'Add to Comparison') &&
          !has('firstMenu', 'Set as Source A') &&
          !has('firstMenu', 'Set as Source B') &&
          has('sideMenu', 'Set as Source A') &&
          has('sideMenu', 'Set as Source B') &&
          !has('sideMenu', 'Add to Comparison'),
        'explorer comparison menu does not follow the active tab',
      );
      setup('first', [a, ''], [], false);
      setup('second', [a, table], ['id'], true);
      setup('changed', [b, table], ['id'], true);
      observations.push(
        'Add to Comparison created A, Set as Source B chose rates, Set as Source A changed A alone',
      );
      effects.push('one comparison tab without eager execution');
      break;
    }
    case 'compare.sources': {
      const pair = catalog('source_a', 'rates.main.prices');
      setup('picked', pair, ['id'], true);
      setup('dropped', pair, ['id'], true);
      expect(equal(config('picked'), config('dropped')), 'drag and picker disagree');
      result('forward', fixture(pair, [], [['Removed', '4']], { sizes: [4, 3] }));
      setup('swapped', [...pair].reverse(), ['id'], true);
      result('reverse', fixture([...pair].reverse(), [], [['Added', '4']], { sizes: [3, 4] }));
      const o = {
        sizes: [4, 4],
        query: true,
        aliases: ['First', 'Second'],
        bindings: referencePair,
      };
      result('result', fixture(Object.values(scripts), names, joinPairs(sourceRows), o));
      const documents = (tag) => get(tag).state.tabs.filter((t) => t.kind === 'script');
      expect(
        equal(documents('bound'), documents('result')) &&
          documents('bound').length === 2 &&
          documents('bound').every(
            (t, i) =>
              t.sql === Object.values(scripts)[i] &&
              t.name === o.aliases[i] &&
              t.binding === ['source_a', 'source_b'][i],
          ) &&
          referencePair.every((q) => has('scripts', 'data → ' + q)),
        'independent script documents or data bindings changed',
      );
      effects.push(
        'qualified picker and drag selections agreed, two scripts retained independent data aliases',
      );
      break;
    }
    default:
      throw new Error('Missing comparison oracle ' + id);
  }
  return { observations, effects };
}

function checkShippingMethods(expect) {
  const registry = read('src/features/comparison/algorithms/registry.ts');
  const options = read('src/features/comparison/components/comparison-config-screen.tsx');
  const publicDoc = read('README.md');
  const nativeDoc = read('native/README.md');
  expect(
    equal(
      [...registry.matchAll(/this\.register\(new (\w+)\(\)\);/g)].map((m) => m[1]),
      ['HashBucketAlgorithm', 'JoinAlgorithm', 'SamplingAlgorithm'],
    ),
    'shipping comparison registry changed',
  );
  const selector =
    options.match(/data=\{\[\s*\{ value: 'auto', label: 'Auto' \},[\s\S]*?\]\}/)?.[0] ?? '';
  const choices = Object.fromEntries(
    [...selector.matchAll(/value: '([^']+)', label: '([^']+)'/g)].map((m) => [m[1], m[2]]),
  );
  expect(
    equal(choices, Object.fromEntries(algorithms.map((key, i) => [key, methods[i]]))),
    'shipping method labels no longer match the installed selector',
  );
  expect(
    publicDoc.includes('auto, full outer, left, right, inner') &&
      nativeDoc
        .split(/\n\s*\n/)
        .some(
          (p) =>
            /comparison/i.test(p) &&
            /\bAuto\b/i.test(p) &&
            /full outer/i.test(p) &&
            /hash (?:diff|bucket)/i.test(p) &&
            /sampling/i.test(p) &&
            /\b(?:no|not|doesn.t|without)\b[^.]*\bleft\b[^.]*\bright\b[^.]*\binner\b[^.]*\bjoin\b/i.test(
              p,
            ),
        ),
    'documented left/right/inner claims were not explicitly resolved against the pinned registry',
  );
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
function verifyReport(buffer, expected, summary, expect) {
  const html = buffer.toString('utf8');
  const { options: o, counts, visible, headers, keys, display } = expected;
  expect(
    html.startsWith('<!doctype html>') &&
      html.includes('PondPilot · Comparison report') &&
      html.includes("default-src 'none'; style-src 'unsafe-inline'") &&
      !/<(?:script|iframe|object|embed|b|img)\b/i.test(html) &&
      html.includes(
        methods[algorithms.indexOf(summary.algorithm)] +
          ' · ' +
          summary.elapsed_ms +
          ' ms · Last run ' +
          summary.at,
      ),
    'report is missing run identity or contains active markup',
  );
  expect(
    html.includes('Sampled preview · ') === !!o.sample &&
      (!o.sample ||
        html.includes(
          'Sampled preview · ' +
            o.sample +
            ' keys from A. Additions unique to B are outside this sample.',
        )),
    'report mislabels sampling',
  );
  const token = (label, value) =>
    html.includes('<dt>' + label + '</dt><dd>' + escapeHtml(value) + '</dd>');
  for (const [i, side] of ['A', 'B'].entries()) {
    const input = o.query
      ? 'Query ' + side + '\n' + expected.pair[i]
      : expected.pair[i].replaceAll('"', '');
    expect(
      token('Source ' + side + ' · ' + o.sizes[i] + ' rows', input),
      'incorrect report source ' + side,
    );
    if (o.filters)
      expect(token('Filter ' + side, o.filters[i]), 'missing independent filter ' + side);
  }
  const labels = keys.map((k) => {
    const target = o.mappings?.find((m) => m.a === k)?.b;
    return target ? k + ' → ' + target : k;
  });
  expect(
    token('Join keys', labels.join(', ')) &&
      token('Type comparison', o.coerce ? 'Coerce' : 'Strict') &&
      (!o.excluded || token('Excluded columns', o.excluded.join(', '))),
    'report setup differs',
  );
  const rows = (part) =>
    [...part.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) =>
      [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/g)].map((col) => col[1]),
    );
  const tables = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/g)].map((m) => rows(m[1]));
  expect(
    tables.length === 4 &&
      equal(
        tables[0]?.slice(1),
        status
          .slice(0, 3)
          .map((s, i) => [s, String(counts[i]), percent(counts[i], expected.materialized.length)]),
      ),
    'report total counts differ',
  );
  const columns = ['Column', ...status, 'Changed'];
  expect(
    equal(tables[1], [columns, ...columnStats(expected).map((item) => item.report)]) &&
      equal(tables[2], [columns, ...columnStats(expected, 100).map((item) => item.report)]),
    'report full or visible per-column counts differ',
  );
  const detail = tables.at(-1);
  expect(
    equal(detail?.[0], ['#', ...headers.map(escapeHtml)]) &&
      equal(
        detail?.slice(1),
        visible
          .slice(0, 100)
          .map((row, i) => [String(i + 1), ...row.map((v) => escapeHtml(v ?? 'NULL'))]),
      ) &&
      html.includes(
        'Rows 1–' +
          Math.min(visible.length, 100) +
          ' of ' +
          visible.length +
          ' in the current view.',
      ),
    'report row detail differs from the visible projection',
  );
  if (display.filters.length) {
    expect(
      token('Filter · B · name', 'Bobby') &&
        html.includes(escapeHtml(unsafe)) &&
        !html.includes(unsafe),
      'filtered markup was not escaped or hidden data leaked into detail',
    );
  }
}

export function verifyCompareTrace(id, events, platform, binary, artifacts) {
  const { commands, marks } = plan(id);
  const original = Object.fromEntries(
    Object.entries(commands[0].files).map(([name, data]) => [name, sha256(data)]),
  );
  const inputs = [...commands[0].attachments, ...Object.keys(original)];
  const scriptsIn = inputs.filter((name) => name.endsWith('.sql'));
  const sources = inputs
    .filter((name) => !name.endsWith('.sql'))
    .map((name) => [name.split('.')[0], name]);
  const pids = new Set(),
    files = new Set(artifacts.keys()),
    failures = [];
  let host,
    launchEvent,
    closedState,
    comparisonTab,
    interrupted = false;
  const require = (ok, why) => check(ok, id + ' ' + why);
  const expect = (ok, why) => {
    if (!ok && failures.length < 8) failures.push(why);
  };
  function capture(name, digest) {
    require(files.delete(name) &&
      hash(digest) &&
      digest === sha256(artifacts.get(name)), 'missing, duplicate or changed ' + name);
  }
  const maxX = platform === 'linux-x11' ? 1320 : 1360,
    maxY = platform === 'linux-x11' ? 860 : 1440;
  const onScreen = (rect) =>
    validRect(rect) && rect[0] + rect[2] / 2 <= maxX && rect[1] + rect[3] / 2 <= maxY;
  const midpoint = ([x, y, w, h]) => [x + Math.floor(w / 2), y + Math.floor(h / 2)];
  function validateState(state) {
    require(state &&
      Array.isArray(state.tabs) &&
      state.tabs[state.active] &&
      state.tabs.every(
        (t) =>
          Number.isSafeInteger(t.id) &&
          t.id > 0 &&
          typeof t.sql === 'string' &&
          typeof t.binding === 'string' &&
          typeof t.name === 'string' &&
          Number.isSafeInteger(t.runs) &&
          t.runs >= 0,
      ) &&
      new Set(state.tabs.map((t) => t.id)).size === state.tabs.length &&
      state.cache &&
      Array.isArray(state.cache.rows) &&
      Array.isArray(state.cache.headers) &&
      Array.isArray(state.cache.types) &&
      Number.isSafeInteger(state.cache.total), 'invalid persisted tabs or preview');
    expect(sameRows(state.sources, sources), 'source registration changed');
    const comparisons = state.tabs.filter((t) => t.kind === 'comparison');
    expect(
      comparisons.length <= 1 && comparisons.every((t) => !t.sql && !t.runs),
      'duplicate comparison or unintended script execution',
    );
    if (comparisons.length) {
      comparisonTab ??= comparisons[0].id;
      expect(comparisons[0].id === comparisonTab, 'comparison tab replaced');
    }
    if (state.tabs[state.active].kind === 'comparison')
      require(state.config?.summary, 'missing active comparison');
  }
  require(hash(binary) &&
    ['linux-x11', 'linux-wayland'].includes(platform), 'invalid installed target');
  for (const [index, e] of events.entries()) {
    const command = commands[index];
    require(command &&
      Number.isSafeInteger(e.ns) &&
      e.ns > (events[index - 1]?.ns ?? 0), 'missing or disordered events');
    if (e.event === 'interrupted') {
      require(index === events.length - 1 &&
        e.step === index &&
        typeof e.reason === 'string' &&
        e.reason &&
        e.name ===
          (e.partial?.['frame.png'] || commands.slice(0, index).some((c) => c.frame === 'frame.png')
            ? 'interrupted.png'
            : 'frame.png'), 'invalid interruption');
      for (const [name, digest] of Object.entries(e.partial ?? {})) {
        require(name === command.frame ||
          name === command.name ||
          name === command.prompt, 'unexpected partial artifact');
        capture(name, digest);
      }
      capture(e.name, e.frame);
      failures.push('Interrupted at ' + command.op + ' ' + e.reason);
      interrupted = true;
      break;
    }
    const { op } = command;
    require(e.event === op && equal(e.command, command), 'unexpected input ' + index + ' ' + op);
    if (command.frame) capture(command.frame, e.frame);
    else require(e.frame === undefined, 'unrequested capture');
    if (op !== 'launch') require(launchEvent, 'action outside an installed session');
    if (['launch', 'inspect', 'query', 'report', 'quit'].includes(op)) validateState(e.state);
    switch (op) {
      case 'launch':
        require(!launchEvent &&
          Number.isSafeInteger(e.pid) &&
          e.pid > 0 &&
          !pids.has(e.pid) &&
          e.binary === binary &&
          e.arch === 'x86_64' &&
          /^Linux \S+/.test(e.os) &&
          typeof e.cpu === 'string' &&
          e.cpu &&
          platform === 'linux-' + e.display &&
          equal(e.files, index ? [] : inputs), 'wrong installed executable, display or files');
        if (command.singleCpu) {
          require(Array.isArray(e.cpus) &&
            e.cpus.length === 1 &&
            Array.isArray(e.originalCpus) &&
            e.originalCpus.at(-1) === e.cpus[0] &&
            equal(e.originalCpus, e.restoredCpus) &&
            e.originalCpus.every(
              (cpu, i, cpus) => Number.isSafeInteger(cpu) && cpu >= 0 && (!i || cpu > cpus[i - 1]),
            ), 'missing single CPU initialization or restored affinity');
        }
        if (!index && commands[0].attachments.length) {
          require(hash(e.original['rates.duckdb']), 'missing attached database digest');
          original['rates.duckdb'] = e.original['rates.duckdb'];
        }
        expect(equal(e.original, original), 'fixture hash mismatch on launch');
        if (!index) {
          expect(
            e.state.tabs.length === scriptsIn.length &&
              scriptsIn.every((name) =>
                e.state.tabs.some(
                  (t) =>
                    t.name === name.slice(0, -4) &&
                    t.kind === 'script' &&
                    !t.binding &&
                    !t.runs &&
                    t.sql === command.files[name],
                ),
              ),
            'original SQL documents differ or ran on startup',
          );
        } else
          expect(
            equal(e.state, closedState),
            'saved comparison changed or auto-executed at restart',
          );
        pids.add(e.pid);
        launchEvent = e;
        break;
      case 'quit': {
        require(/^libvulkan_lvp\.so(?:\.\d+)*$/.test(e.driver) &&
          e.exit === 0 &&
          e.lock === false &&
          hash(e.workspace) &&
          hash(e.database), 'unclean installed exit or wrong renderer');
        const actual = installedHost(launchEvent, e, platform);
        host ??= actual;
        require(equal(actual, host), 'mixed installed hosts');
        expect(equal(e.original, original), 'original files changed');
        validateState(e.closed);
        expect(equal(e.closed, e.state), 'exit changed saved configuration or preview');
        const prior = events[index - 1];
        if (prior?.state)
          expect(
            equal(prior.state, e.state),
            'configuration or preview changed after the last action',
          );
        launchEvent = null;
        closedState = e.closed;
        break;
      }
      case 'click': {
        const t = e.target;
        require(t &&
          typeof t.name === 'string' &&
          (command.prefix ? t.name.startsWith(command.label) : t.name === command.label) &&
          onScreen(t.rect) &&
          t.enabled === true, 'wrong or disabled target ' + command.label);
        if (command.picker)
          require(e.context === 'Choose Source ' + command.picker, 'wrong picker');
        if (command.side)
          require(t.rect[0] + t.rect[2] / 2 > 800 === (command.side === 'B'), 'wrong input side');
        if (command.dialog) require(e.context === command.dialog, 'missing confirmation');
        if (command.mapping)
          require(e.context ===
            'Choose the column in B to pair with ' +
              command.mapping +
              ' from A.', 'wrong mapping origin');
        if (command.row)
          require(e.context.name === command.row &&
            onScreen(e.context.rect) &&
            Math.abs(t.rect[1] - e.context.rect[1]) < 4 &&
            t.rect[0] > e.context.rect[0], 'wrong mapping row');
        if (command.binding)
          require(e.context === 'Changes apply to this query tab only.', 'wrong binding selector');
        if (command.toggle) require(typeof t.checked === 'boolean', 'not a key control');
        if (command.label === differenceOnly)
          expect(t.checked === true, 'difference-only was not checked');
        if (command.label === 'Unchanged (')
          expect(t.checked === false, 'Unchanged was not initially hidden');
        break;
      }
      case 'select':
        require(e.target.name === command.label &&
          e.target.enabled === true &&
          e.target.selected === false &&
          onScreen(e.target.rect) &&
          e.selected.name === command.label &&
          e.selected.enabled === true &&
          e.selected.selected === true &&
          onScreen(e.selected.rect) &&
          equal(e.at, midpoint(e.target.rect)), 'wrong selected source');
        break;
      case 'drag':
        require(e.source.description === 'Drag ' + command.from + ' into a comparison' &&
          e.source.enabled === true &&
          onScreen(e.source.rect) &&
          equal(e.start, midpoint(e.source.rect)) &&
          e.side === 'Source ' + command.to &&
          Array.isArray(e.end) &&
          e.end.length === 2 &&
          e.end.every(Number.isSafeInteger) &&
          e.end[0] > 280 &&
          e.end[0] < maxX &&
          e.end[0] > 800 === (command.to === 'B') &&
          e.end[1] > 90 &&
          e.end[1] < maxY, 'wrong drag target');
        break;
      case 'expand':
        require(/^[›⌄] {2}rates/.test(e.database) &&
          e.table === 'Actions for prices', 'wrong expanded database');
        break;
      case 'press':
        require(e.shortcut === command.shortcut, 'wrong shortcut');
        break;
      case 'edit':
        require(e.field === command.field &&
          e.value === command.text &&
          onScreen(e.rect), 'wrong field or entered value ' + command.field);
        break;
      case 'scroll':
        require(equal(e.at, [750, 515]) &&
          e.control === (command.end ? 'Full outer join' : 'Source A') &&
          onScreen(e.rect), 'control outside the scrolled viewport');
        break;
      case 'query':
        require(e.target === 'Run all' &&
          e.editor === command.text &&
          e.state.tabs[e.state.active].sql === command.text &&
          e.state.tabs[e.state.active].kind === 'script', 'wrong setup or reference query');
        expect(e.state.cache.headers.length > 0, 'setup query produced no grid');
        break;
      case 'inspect':
        require(e.ui &&
          Array.isArray(e.ui.labels) &&
          Array.isArray(e.ui.cells) &&
          Array.isArray(e.ui.buttons) &&
          e.ui.fields, 'missing live UI observations');
        if (command.panel !== 'editor' && command.panel !== 'menu')
          require(e.state.config, 'missing saved comparison at ' + index);
        if (command.panel === 'analyzed') {
          const edits = commands
            .slice(0, index)
            .filter((c) => c.op === 'edit' && /^Source [AB] SQL$/.test(c.field));
          expect(
            e.ui.labels.includes('Schemas and row counts updated.') &&
              (!edits.length ||
                equal(
                  edits.slice(-2).map((c) => c.text),
                  [e.state.config.left, e.state.config.right],
                )) &&
              e.state.config.columns_a.length &&
              e.state.config.columns_b.length,
            'schema analysis failed or inputs changed',
          );
        }
        break;
      case 'progress': {
        const dialogs = {
          watch: [],
          finish: ['Finish early', 'Finish comparison early?', 'Finish early'],
          cancel: ['Cancel', 'Cancel comparison?', 'Cancel comparison'],
        };
        require(Number.isSafeInteger(e.elapsed) &&
          e.elapsed > 0 &&
          e.ns - events[index - 1].ns >= e.elapsed &&
          e.progress.every(
            ([ns, label], i) =>
              Number.isSafeInteger(ns) &&
              ns > (e.progress[i - 1]?.[0] ?? 0) &&
              ns <= e.elapsed &&
              typeof label === 'string',
          ), 'invalid progress timestamps');
        if (command.prompt && e.prompt) {
          capture(command.prompt, e.prompt.sha256);
          expect(
            Number.isSafeInteger(e.prompt.held) &&
              e.prompt.held >= 250000000 &&
              e.prompt.held < e.elapsed,
            'confirmation was not kept open during the worker handoff',
          );
        } else
          expect(
            !command.prompt && !e.prompt,
            'missing or unexpected comparison confirmation image',
          );
        expect(
          equal(e.dialogs, dialogs[command.action]) &&
            e.progress.some(([, name]) => name === 'Comparing hash buckets'),
          'missing live progress or interruption confirmation',
        );
        break;
      }
      case 'report':
      case 'copy':
        capture(command.name, e.sha256);
        require(e.size === artifacts.get(command.name).length &&
          (op === 'copy'
            ? e.target === 'Copy table'
            : e.target === 'Export Report' &&
              e.save === 'Save' &&
              e.path === command.name), 'wrong artifact target or size');
        break;
      case 'availability':
        require(e.online === command.online &&
          e.offline === !command.online &&
          e.sha256 ===
            original[command.name], 'source access did not change or original data changed');
        break;
      case 'settle':
        require(Number.isSafeInteger(e.elapsed) &&
          e.elapsed >= 1e9 &&
          e.ns - events[index - 1].ns >= e.elapsed, 'missing post-cancel or reconnection interval');
        break;
      default:
        throw new Error('Unverified comparison operation ' + op);
    }
  }
  require((interrupted || (!launchEvent && events.length === commands.length)) &&
    !files.size, 'missing steps or unmatched artifacts');
  const proof = interrupted ? null : compareControls(id, events, marks, artifacts, expect);
  if (failures.length) return { host, result: { status: 'failed', reason: failures.join(' | ') } };
  if (commands[0].singleCpu)
    proof.effects.push('DuckDB started on one CPU before restoring the original process affinity');
  proof.effects.push(pids.size + ' clean installed sessions with unchanged input hashes');
  return {
    host,
    result: {
      status: 'passed',
      observed: proof.observations.join(' | '),
      effects: proof.effects.join(' | '),
    },
  };
}

export function compareResults(dir, platform, binary, ids = compareIds) {
  const folder = join(dir, 'artifacts', platform);
  compareInputs(ids);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed comparison case folders');
  let host;
  const cases = ids.map((id) => {
    const path = join(folder, id);
    const [header, ...events] = file(path, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((s) => JSON.parse(s));
    check(
      header.id === id && header.platform === platform && header.installedSha256 === binary,
      'Mismatched comparison trace ' + id,
    );
    const files = new Map(
      readdirSync(path)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, file(path, name)]),
    );
    const actual = verifyCompareTrace(id, events, platform, binary, files);
    if (actual.host) {
      host ??= actual.host;
      check(equal(actual.host, host), 'Mixed installed comparison hosts');
    }
    return actual.result;
  });
  check(host, 'No complete installed comparison lifetime on ' + platform);
  return { host, cases };
}
