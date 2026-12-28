// Interpret installed observations independently of the recorder. Never use
// workspace previews alone to verify data past the saved first forty rows.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { file, installedHost } from './installed.mjs';
import { check, read, root, sameSet, sha256 } from './source.mjs';
import { sourceWebIds, verifySourceWeb } from './source-web.mjs';

const ignored = [
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.venv',
  '.env',
  '.idea',
  '.vscode',
  '.settings',
  '.project',
  '.cache',
  '__pycache__',
];
const ignoreId = (name) => 'ignore.' + name.replace(/[^a-z]/g, '');
const mixed = (s) => [...s].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');
const extensions = [
  'csv',
  'xlsx',
  'duckdb',
  'parquet',
  'json',
  'sas7bdat',
  'xpt',
  'sav',
  'zsav',
  'por',
  'dta',
  'tsv',
  'db',
];
const controls = [
  'open-cli',
  'join',
  'ignore',
  'lazy',
  'copy-name',
  'fuzzy',
  'move',
  'no-access',
  'workbook-change',
  'csv-diagnostics',
  'clipboard-invalid',
  'alias-failure',
  'multi-delete',
  'recency',
  'tree-focus',
  'type-filter',
  'database-menu',
  'remove-failure',
  'input-identity',
];
export const sourceIds = [
  ...extensions.map((ext) => 'file.' + ext),
  ...ignored.map(ignoreId),
  ...['temp', 'system', 'view', 'regular'].map((name) => 'database.' + name),
  ...controls.map((name) => 'source.' + name),
  ...sourceWebIds,
];

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const quote = (value) => '"' + value.replaceAll('"', '""') + '"';
const qualified = (name) => '"pondpilot"."main".' + quote(name);
const ordered = (array) => [...array].sort();
const sorted = (a, b) => equal(ordered(a), ordered(b));
const pair = (value, decimal) => String(value) + (decimal ? '.0' : '');
const pairs = (decimal) =>
  Array.from({ length: 205 }, (_, i) => [pair(i, decimal), pair(i * 2, decimal)]);
const marker = (id, type = 'BIGINT') => ({ headers: ['id'], types: [type], rows: [[String(id)]] });
const textDigest = (text) => ({ bytes: Buffer.byteLength(text), sha256: sha256(text) });
const isDatabase = (ext) => ext === 'db' || ext === 'duckdb';
const seed = 'SELECT 99 AS unexecuted';
const alias = 'West "net"';

export function dataFor(extension) {
  if (extension === 'sas7bdat' || extension === 'dta') {
    const sas = extension === 'sas7bdat';
    const flag = sas ? 'DOUBLE' : 'TINYINT';
    return {
      headers: ['mychar', 'mynum', 'mydate', 'dtime', 'mylabl', 'myord', 'mytime'],
      types: ['VARCHAR', 'DOUBLE', 'DATE', 'TIMESTAMP', flag, flag, 'TIME'],
      rows: [
        ['a', '1.1', '2018-05-06', '2018-05-06 10:10:10', 1, 1, '10:10:10'],
        ['b', '1.2', '1880-05-06', '1880-05-06 10:10:10', 2, 2, '23:10:10'],
        ['c', '-1000.3', '1960-01-01', '1960-01-01 00:00:00', 1, 3, '00:00:00'],
        ['d', '-1.4', '1583-01-01', '1583-01-01 00:00:00', 2, 1, '16:10:10'],
        ['e', '1000.3', null, null, 1, 1, null],
      ].map((row) => row.map((value) => (typeof value === 'number' ? pair(value, sas) : value))),
    };
  }
  if (['por', 'sav', 'zsav', 'xpt'].includes(extension)) {
    return {
      headers: extension === 'por' ? ['NAME', 'AGE', 'SCORE'] : ['name', 'age', 'score'],
      types: ['VARCHAR', 'DOUBLE', 'DOUBLE'],
      rows: [
        ['Alice', '30.0', '95.5'],
        ['Bob', '25.0', '87.3'],
        ['Carol', '35.0', '91.0'],
      ],
    };
  }
  const decimal = extension === 'xlsx';
  return {
    headers: ['id', 'amount'],
    types: decimal ? ['DOUBLE', 'DOUBLE'] : ['BIGINT', 'BIGINT'],
    rows: pairs(decimal),
  };
}

export function knownInput(extension) {
  if (['dta', 'sas7bdat', 'por', 'sav', 'zsav', 'xpt'].includes(extension))
    return textDigest(readFileSync(join(root, 'tests/fixtures/readstat/sample.' + extension)));
  if (['csv', 'tsv'].includes(extension))
    return textDigest(
      [['id', 'amount'], ...pairs(false)]
        .map((row) => row.join(extension === 'csv' ? ',' : '\t'))
        .join('\n') + '\n',
    );
  if (extension === 'json')
    return textDigest(
      '[' +
        pairs(false)
          .map(([id, amount]) => '{"id": ' + id + ', "amount": ' + amount + '}')
          .join(', ') +
        ']',
    );
  return null;
}

function matchesData(event, expected) {
  return (
    event.total === expected.rows.length &&
    equal(event.headers, expected.headers) &&
    equal(event.types, expected.types) &&
    equal(event.rows, expected.rows.slice(0, 40))
  );
}

function sourceEntry(path, name, sheet = '', book = '', folder = '') {
  return { path, alias: name, sheet, workbook: book, folder };
}

function register(event, sources, folders = []) {
  return (
    equal(event.folders, folders) &&
    Array.isArray(event.sources) &&
    equal(
      event.sources
        .map(({ path, alias, sheet, workbook, folder }) => ({
          path,
          alias,
          sheet,
          workbook,
          folder,
        }))
        .sort((a, b) => a.alias.localeCompare(b.alias)),
      [...sources].sort((a, b) => a.alias.localeCompare(b.alias)),
    )
  );
}

function readSql(path) {
  return "SELECT size AS bytes FROM read_blob('" + path.replaceAll("'", "''") + "')";
}

function tsv(table) {
  return Buffer.from([table.headers, ...table.rows].map((row) => row.join('\t')).join('\n'));
}

// An interrupted procedure is recorded as failed, never synthesized from its
// expected values. Unknown binaries, actions and captures invalidate evidence.
export function verifySourceTrace(id, events, platform, binary, assets) {
  const failures = [];
  const launches = [];
  let host,
    index = 0,
    gridCount = 0;
  const require = (ok, message) =>
    check(ok, platform + '/' + id + ' event ' + index + ' ' + message);
  const expect = (ok, message) => {
    if (!ok) failures.push(message);
  };
  require(sourceIds.includes(id) && events.length > 1, 'unknown case or empty observations');
  require(events.every(
    (e, i) => Number.isSafeInteger(e.ns) && e.ns > (events[i - 1]?.ns ?? 0),
  ), 'unordered interaction trace');
  require(assets.has('frame.png'), 'missing primary capture');
  const available = new Map(assets);
  for (const event of events) {
    if (event.event === 'frame' || event.event === 'grid') {
      const key = event.event === 'frame' ? event.name : event.file;
      require((event.event === 'frame' ? /^[a-z0-9-]+\.png$/ : /^grid-[1-9]\d*\.tsv$/).test(key) &&
        available.has(key) &&
        event.sha256 === sha256(available.get(key)) &&
        available.delete(key), 'missing, reused or changed capture ' + key);
    }
    if (event.event === 'launch') {
      require(Number.isSafeInteger(event.pid) &&
        event.pid > 0 &&
        hash(event.owner) &&
        event.lock === true &&
        event.binary === binary &&
        hash(binary) &&
        'linux-' + event.display === platform &&
        event.arch === 'x86_64' &&
        /^Linux /.test(event.os) &&
        event.cpu?.trim() &&
        /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
        event.cwd.startsWith('/') &&
        event.cwd.endsWith('/' + event.display + '-sources') &&
        !launches.some(
          (e) => e.pid === event.pid || e.owner === event.owner || e.cwd !== event.cwd,
        ), 'missing or changed installed process');
      launches.push(event);
      const actual = installedHost(event, event, platform);
      host ??= actual;
      require(equal(actual, host), 'mixed hosts');
    }
  }
  require(available.size === 0, 'unaccounted attachments');
  if (events.at(-1).event === 'interrupted') {
    const reason = events.at(-1).reason;
    require(reason?.trim() && events.at(-2)?.event === 'frame', 'invalid interruption');
    return {
      host,
      result: { status: 'failed', reason: 'Installed ' + id + ' interrupted. ' + reason },
    };
  }
  require(launches.length && events[0].event === 'launch', 'missing process start');
  const cwd = launches[0].cwd;
  const path = (name) => cwd + '/inputs/' + id + '/' + name;
  const begin = events[0].inputs;
  const take = (name) => {
    const e = events[index++];
    require(e?.event === name, 'expected ' + name + ', found ' + e?.event);
    return e;
  };
  const action = (name, field, value) => {
    const e = take(name);
    require(e[field] === value, 'expected ' + value + ', found ' + e[field]);
    return e;
  };
  const click = (target) => action('click', 'target', target);
  const key = (shortcut) => action('key', 'shortcut', shortcut);
  const frame = (name = 'frame.png') => action('frame', 'name', name);
  const edit = (field, text) =>
    require(action('edit', 'field', field).text === text, 'wrong ' + field + ' input');
  const filter = (text) => edit('Filter by name', text);
  const tab = () => {
    if (platform === 'linux-wayland') key('Tab');
  };
  const copy = (name, expected) => {
    tab();
    click(name);
    const value = take('clipboard').text;
    expect(value === expected, 'wrong clipboard text for ' + name + ' ' + JSON.stringify(value));
  };
  const launch = (files = ['Start.sql'], inputs = begin) => {
    const e = take('launch');
    const args = files.map((n) => (n === 'Start.sql' ? cwd + '/' + n : path(n)));
    require(equal(e.arguments, args) && equal(e.files, files), 'unexpected launch arguments');
    require(equal(e.inputs, inputs), 'changed input digests at launch');
  };
  let registry = [],
    roots = [];
  const state = (step, items = registry, folders = roots) => {
    const e = action('state', 'step', step);
    require(Array.isArray(e.tree) &&
      Array.isArray(e.sources) &&
      Array.isArray(e.folders), 'missing explorer observations');
    registry = items;
    roots = folders;
    expect(
      register(e, registry, roots),
      'wrong aliases, path, folder or sheet ownership at ' + step,
    );
    return e;
  };
  const presents = (e, ...entries) =>
    expect(
      entries.every((name) => e.tree.includes(name)),
      'missing explorer controls at ' + e.step,
    );
  const leaves = (e, names) =>
    expect(
      sorted(
        e.tree.filter((n) => n.startsWith('Toggle columns for ')),
        names.map((n) => 'Toggle columns for ' + n),
      ),
      'wrong visible leaves at ' + e.step,
    );
  const quit = (inputs = begin) => {
    const end = take('quit');
    const app = launches.filter((e) => e.ns < end.ns).at(-1);
    require(end.pid === app.pid &&
      end.exit === 0 &&
      !end.lock &&
      end.owner === false &&
      hash(end.database) &&
      hash(end.workspace), 'incomplete quit, lock or workspace audit');
    expect(equal(end.inputs, inputs), 'input changed before exit');
    expect(register(end, registry, roots), 'wrong saved registration at exit');
  };
  const fixtures = (contents) => {
    require(equal(
      ordered(Object.keys(begin)),
      ordered(Object.keys(contents)),
    ), 'unexpected fixture set');
    for (const [name, expected] of Object.entries(contents)) {
      const actual = begin[name];
      require(actual &&
        hash(actual.sha256) &&
        Number.isSafeInteger(actual.bytes) &&
        actual.bytes > 0, 'invalid input digest ' + name);
      if (expected !== null)
        require(equal(
          actual,
          typeof expected === 'string' ? textDigest(expected) : expected,
        ), 'wrong original fixture ' + name);
    }
  };
  const openPath = (name) => {
    edit('File or folder path', path(name));
    click('Open');
  };
  const portal = () => {
    const e = take('portal');
    require(e.backend === 'xdg-desktop-portal-gtk' &&
      Number.isSafeInteger(e.pid) &&
      e.pid > 0 &&
      launches.every(({ pid }) => pid !== e.pid), 'missing independent GTK chooser');
  };
  const chooser = (names, title = 'Add data files', cancelled = false) => {
    const e = action('chooser', 'title', title);
    require(sorted(e.names, names) &&
      sorted(e.selected, cancelled ? [] : names) &&
      (cancelled
        ? e.action === 'Cancel'
        : e.action === 'Open' || e.action === 'Select'), 'wrong GTK selection');
  };
  const add = (name, directory = false) => {
    click('+   Add data');
    click(directory ? 'Choose a folder' : 'Choose files or databases');
    openPath(name);
  };
  const grid = (leaf, table, name = leaf, object = qualified(name)) => {
    if (events[index]?.event === 'click' && events[index].target === 'Refresh') click('Refresh');
    tab();
    click('Copy table');
    const e = take('grid');
    require(e.file === 'grid-' + ++gridCount + '.tsv' && e.leaf === leaf, 'wrong observed grid');
    const count = table.rows.length;
    const label =
      count +
      ' row' +
      (count === 1 ? '' : 's') +
      '. ' +
      table.headers.length +
      ' column' +
      (table.headers.length === 1 ? '' : 's') +
      '.';
    expect(
      e.tab.kind === 'file' &&
        e.tab.name === name &&
        Number.isSafeInteger(e.tab.id) &&
        e.tab.id > 0 &&
        (e.tab.object === object ||
          (!e.tab.object && object === qualified(name) && e.tab.binding === name)),
      'wrong file binding ' + leaf,
    );
    expect(
      e.grid?.startsWith('Result grid.') &&
        e.grid.includes(label) &&
        matchesData(e, table) &&
        tsv(table).equals(assets.get(e.file)),
      'wrong result, types or ordered rows on ' + leaf,
    );
    return e;
  };
  const open = (leaf, ...args) => {
    click('Actions for ' + leaf);
    click('Open in tab');
    return grid(leaf, ...args);
  };
  const queryTabs = new Set();
  const query = (sql, headers, rows, types, { review, reuse } = {}) => {
    if (!reuse) click('Create new query');
    edit('SQL editor', sql);
    click('Run all');
    if (review) {
      action('review', 'shown', review);
      frame('review.png');
      click('Attach read-only');
    }
    const e = take('query');
    require(e.sql === sql &&
      e.tab.kind === 'script' &&
      Number.isSafeInteger(e.tab.id) &&
      e.tab.id > 0 &&
      (reuse
        ? e.tab.id === reuse
        : !queryTabs.has(e.tab.id)), 'missing independent explicit query');
    queryTabs.add(e.tab.id);
    if (headers)
      expect(
        e.error === null && matchesData(e, { headers, rows, types }),
        'unexpected query result for ' + sql,
      );
    return e;
  };
  const denied = (name) => {
    const e = query(readSql(path(name)));
    expect(
      e.error?.startsWith(
        'Line 1, statement 1\nPermission Error: Cannot access file "' + path(name) + '"',
      ) && matchesData(e, { headers: [], rows: [], types: [] }),
      'failed to reject a read of ' + name,
    );
  };
  const noAccess = (removed, paths) => {
    require(sorted(removed.watch.paths, paths.map(path)), 'missing watched files or directories');
    expect(
      equal(removed.watch.events, []) && equal(removed.handles, []),
      'unexpected access events or live descriptors',
    );
  };
  const finish = (observed, effects) => {
    require(index === events.length, 'unmatched events');
    return {
      host,
      result: failures.length
        ? { status: 'failed', reason: failures.join(' | ') }
        : { status: 'passed', observed, effects },
    };
  };
  const [group, kind] = id.split('.');

  if (sourceWebIds.includes(id)) {
    return verifySourceWeb(id, {
      action,
      add,
      begin,
      chooser,
      click,
      copy,
      dataFor,
      edit,
      expect,
      extensions,
      finish,
      fixtures,
      frame,
      grid,
      ignored,
      key,
      knownInput,
      launch,
      leaves,
      noAccess,
      open,
      path,
      platform,
      portal,
      presents,
      qualified,
      query,
      quit,
      quote,
      require,
      sourceEntry,
      state,
      take,
      peek: () => events[index],
    });
  }

  if (group === 'file') {
    const name = 'in_' + kind;
    const input = name + '.' + kind;
    const database = isDatabase(kind);
    const workbook = kind === 'xlsx';
    const data = dataFor(kind);
    const names = workbook ? ['Sales', 'Other'] : database ? ['t', 'v'] : [name];
    const sources = workbook
      ? names.map((sheet) => sourceEntry(path(input), name + '_' + sheet, sheet, name))
      : [sourceEntry(path(input), name)];
    fixtures({ [input]: knownInput(kind) });
    let first;
    for (const reopen of [false, true]) {
      launch(reopen ? [] : ['Start.sql']);
      if (!reopen) add(input);
      if (database || workbook) filter(name);
      const e = state(reopen ? 'restored' : 'registered', sources);
      leaves(e, names);
      if (database) presents(e, 'Diagram of main', 'Diagram of s', 'Database actions for ' + name);
      if (workbook) presents(e, 'Workbook actions for ' + name);
      if (reopen)
        expect(equal(first.sources, e.sources), 'saved source identity changed after restart');
      first = e;
      for (const [i, leaf] of names.entries()) {
        const table =
          workbook && i ? { headers: ['value'], types: ['DOUBLE'], rows: [['42.0']] } : data;
        const label = workbook ? name + '_' + leaf : leaf;
        const q = database ? [name, i ? 's' : 'main', leaf].map(quote).join('.') : qualified(label);
        open(leaf, table, label, q);
        if (!i) frame(reopen ? 'reopened.png' : 'frame.png');
      }
      if (!reopen) quit();
    }
    query(readSql(path(input)), ['bytes'], [[String(begin[input].bytes)]], ['BIGINT']);
    click(
      (database ? 'Database actions for ' : workbook ? 'Workbook actions for ' : 'Actions for ') +
        name,
    );
    click(workbook ? 'Remove workbook from workspace' : 'Remove from workspace');
    click('Remove');
    denied(input);
    const removed = state('removed', []);
    leaves(removed, []);
    noAccess(removed, [input]);
    frame('revoked.png');
    quit();
    return finish(
      'Opened ' +
        names.join(' and ') +
        ' twice across separate processes. Verified ' +
        data.rows.length +
        ' ordered rows and ' +
        data.headers.length +
        ' typed columns' +
        (workbook ? ', plus the marker sheet.' : '.'),
      'Read ' +
        begin[input].bytes +
        ' bytes before removal. A subsequent query was denied without any open or read. Preserved SHA-256 ' +
        begin[input].sha256 +
        '.',
    );
  }
  if (group === 'ignore' || id === 'source.ignore') {
    const empty = id === 'source.ignore';
    const name = ignored.find((n) => ignoreId(n) === id);
    const trials = empty
      ? [['empty', ignored.map(mixed)]]
      : [
          ['lower', [name]],
          ['mixed', [mixed(name)]],
        ];
    const files = {};
    for (const [folder, names] of trials) {
      files[folder + (empty ? '/note.txt' : '/visible.csv')] = 'id\n1\n';
      for (const entry of names) files[folder + '/' + entry + '/hidden.csv'] = 'id\n999\n';
    }
    fixtures(files);
    launch();
    for (const [folder, names] of trials) {
      const hidden = names.map((n) => folder + '/' + n + '/hidden.csv');
      add(folder, true);
      if (empty) click('Refresh data explorer');
      else {
        filter('visible');
        open('visible', marker(1));
        click('Clear filter');
      }
      const root = path(folder);
      const items = empty ? [] : [sourceEntry(root + '/visible.csv', 'visible', '', '', root)];
      const e = state(folder, items, [root]);
      presents(e, 'Actions for ' + root, 'Local Files');
      expect(!e.tree.some((n) => n.includes('hidden')), 'ignored item visible in explorer');
      if (empty) presents(e, 'Open files…');
      frame(folder === 'mixed' ? 'mixed.png' : 'frame.png');
      for (const child of hidden) denied(child);
      click('Actions for ' + root);
      click('Remove folder from workspace');
      click('Remove folder');
      const removed = state('removed', [], []);
      noAccess(removed, [
        ...hidden,
        ...names.map((n) => folder + '/' + n),
        ...(empty ? [folder + '/note.txt'] : []),
      ]);
    }
    quit();
    return finish(
      empty
        ? 'Refreshed a parent with twelve mixed-case ignored directories and an unsupported file. The explorer retained no sources.'
        : 'Registered only visible.csv under each of two independent parents containing ' +
            name +
            ' and ' +
            mixed(name) +
            '.',
      'Denied every hidden.csv read. No inotify access, retained descriptors, changed digests or remaining folder registrations.',
    );
  }
  if (group === 'database') {
    const input = kind + '.duckdb';
    const alias = ['temp', 'system'].includes(kind) ? kind + '_1' : kind;
    const label = alias === kind ? kind : alias + ' (' + kind + ')';
    const ref = [alias, 'main', 'test_view'].map(quote).join('.');
    fixtures({ [input]: null });
    launch();
    add(input);
    if (events[index]?.target === '›  ' + label) click('›  ' + label);
    if (events[index]?.target === '›  main') click('›  main');
    const e = state('expanded', [sourceEntry(path(input), alias)]);
    presents(e, '⌄  ' + label, 'Database actions for ' + alias, '⌄  main', 'Diagram of main');
    leaves(e, ['test_view']);
    click('Actions for test_view');
    copy('Copy qualified name', ref);
    const q = query('SELECT * FROM ' + ref, ['value'], [['1']], ['INTEGER']);
    expect(q.tab.id !== e.tab.id, 'query reused original tab');
    frame();
    quit();
    return finish(
      'Expanded ' + label + ' and copied ' + ref + '. A separate script produced INTEGER value 1.',
      'Only ' +
        alias +
        ' was registered. Preserved the database SHA-256 ' +
        begin[input].sha256 +
        '.',
    );
  }

  const local = (base, ext = 'csv', name = base, folder = '') =>
    sourceEntry(
      path((folder ? folder + '/' : '') + base + '.' + ext),
      name,
      '',
      '',
      folder ? path(folder) : '',
    );
  const changeAlias = (name, invalid = false) => {
    click('Actions for ' + name);
    click('Rename alias');
    if (invalid) {
      for (const input of ['   ', 'orders']) {
        edit('Name', input);
        click('Save');
        expect(
          state('refused').error === 'Choose an unused alias.',
          'invalid alias lacked diagnosis',
        );
        frame(input === 'orders' ? 'duplicate.png' : 'empty.png');
      }
    }
    edit('Name', alias);
    click('Save');
    const entries = registry.map((item) => (item.alias === name ? { ...item, alias } : item));
    const after = state('renamed', entries);
    presents(after, 'Toggle columns for ' + alias + ' (' + name + ')');
  };
  const create = (ref, name) => {
    click('Create query from source');
    const script = take('created');
    expect(
      script.tab.kind === 'script' &&
        script.tab.name === name + '_query' &&
        script.sql === 'SELECT *\nFROM ' + ref &&
        equal(script.versions, []) &&
        equal(script.headers, []),
      'generated script was wrong or ran without consent',
    );
    return script;
  };
  if (kind === 'open-cli') {
    const name = 'Sales regions 2024';
    const original = 'regional_sales_metrics_2024.csv';
    const sample = read('docs/sample-data/' + original);
    const [headers, ...rows] = sample
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => line.split(','));
    for (const row of rows) row[4] = row[4].replace(/(\.\d)0$/, '$1');
    fixtures({ [name + '.csv']: sample });
    launch([name + '.csv']);
    grid(name, {
      headers,
      rows,
      types: ['VARCHAR', 'VARCHAR', 'BIGINT', 'BIGINT', 'DOUBLE', 'BIGINT', 'BIGINT', 'BIGINT'],
    });
    const opened = state('opened', [local(name)]);
    expect(
      opened.originalName === original && opened.original === sha256(sample),
      'sample digest mismatch',
    );
    frame();
    quit();
    return finish(
      'Opened the 36-row sales sample by absolute argument from a different directory, starting 2024-01, North, 54774.',
      'The copied path retained a space and matched the original SHA-256 ' + opened.original + '.',
    );
  }
  if (kind === 'join') {
    fixtures({ 'A.csv': 'id,n\n1,2\n', 'B.tsv': 'id\tn\n1\t3\n', 'C.duckdb': null });
    launch(['A.csv', 'B.tsv', 'C.duckdb', 'Start.sql']);
    state('registered', [local('A'), local('B', 'tsv'), local('C', 'duckdb')]);
    const joined = (name) =>
      query(
        'SELECT a.id, a.n + b.n + c.n AS total FROM pondpilot.main."A" a JOIN pondpilot.main.' +
          quote(name) +
          ' b USING (id) JOIN "C".main.t c USING (id) ORDER BY a.id',
        ['id', 'total'],
        [['1', '9']],
        ['BIGINT', 'BIGINT'],
      );
    joined('B');
    frame('before.png');
    changeAlias('B');
    joined(alias);
    frame();
    quit();
    return finish(
      'Joined CSV, TSV and a DuckDB table twice. Both queries returned id 1 with total 9.',
      'Only the TSV alias changed to ' +
        quote(alias) +
        '. All three source checksums matched on exit.',
    );
  }
  if (kind === 'alias-failure') {
    fixtures({ 'orders.csv': 'id\n7\n', 'daily.csv': 'id\n14\n' });
    launch(['daily.csv', 'orders.csv']);
    grid('orders', marker(7));
    state('registered', [local('orders'), local('daily')]);
    changeAlias('daily', true);
    query('SELECT id FROM pondpilot.main.' + quote(alias), ['id'], [['14']], ['BIGINT']);
    frame();
    quit();
    return finish(
      'Empty and duplicate aliases were rejected. The escaped identifier ' +
        quote(alias) +
        ' returned id 14.',
      'Both rejected edits preserved the registry. Only daily was renamed and both file hashes were unchanged.',
    );
  }
  if (kind === 'copy-name') {
    fixtures({ 'Summary.xlsx': null, 'orders.csv': 'unit price\n12\n' });
    launch(['Summary.xlsx', 'orders.csv']);
    registry = [
      local('orders'),
      sourceEntry(path('Summary.xlsx'), 'Summary_Sales Q1', 'Sales Q1', 'Summary'),
    ];
    changeAlias('orders');
    click('›  Summary');
    const scripts = [];
    for (const [label, name, type] of [
      [alias + ' (orders)', alias, 'BIGINT'],
      ['Sales Q1', 'Summary_Sales Q1', 'DOUBLE'],
    ]) {
      const menu = 'Actions for ' + label;
      click(menu);
      frame(type === 'DOUBLE' ? 'sheet.png' : 'frame.png');
      copy('Copy name', quote(name));
      click(menu);
      copy('Copy qualified name', qualified(name));
      click('Toggle columns for ' + label);
      copy('Copy unit price, ' + type, quote('unit price'));
      click(menu);
      scripts.push(create(qualified(name), type === 'DOUBLE' ? label : name));
    }
    expect(scripts[0].tab.id !== scripts[1].tab.id, 'source actions reused the same script');
    frame('query.png');
    quit();
    return finish(
      'Copied the quoted name, full reference and spaced column from the renamed CSV and from Sales Q1.',
      'Created two independent scripts with no result headers or run history. Both source digests were preserved.',
    );
  }
  if (kind === 'move') {
    fixtures({ 'original.csv': 'id\n19\n23\n' });
    launch(['original.csv']);
    const table = { headers: ['id'], types: ['BIGINT'], rows: [['19'], ['23']] };
    const before = grid('original', table);
    state('registered', [local('original')]);
    const updated = { 'moved file.csv': begin['original.csv'] };
    require(equal(take('moved').inputs, updated), 'missing external move');
    click('Refresh data explorer');
    click('Actions for original');
    expect(state('missing').warning?.startsWith('File unavailable.'), 'missing relink warning');
    frame('missing.png');
    click('Relink or replace file');
    openPath('moved file.csv');
    for (const restart of [false, true]) {
      if (restart) launch([], updated);
      const after = open('original (moved file)', table, 'original');
      expect(after.tab.id === before.tab.id, 'relinked source acquired a duplicate tab');
      state(restart ? 'restored' : 'relinked', [local('moved file', 'csv', 'original')]);
      frame(restart ? 'reopened.png' : 'frame.png');
      quit(updated);
    }
    return finish(
      'An external move produced a missing-file warning. Relink and restart returned rows 19 and 23 in tab ' +
        before.tab.id +
        '.',
      'The saved alias and digest stayed fixed. The workspace contained only the moved path.',
    );
  }
  if (kind === 'no-access') {
    fixtures({ 'public.csv': 'id\n54\n', 'private/inside.csv': 'id\n81\n' });
    launch(['public.csv']);
    add('private', true);
    filter('inside');
    open('inside', marker(81));
    state(
      'registered',
      [local('public'), local('inside', 'csv', 'inside', 'private')],
      [path('private')],
    );
    quit();
    const revoke = take('permission');
    require(revoke.path === path('private') &&
      revoke.mode === 0 &&
      revoke.read === false, 'missing actual permission loss');
    launch([], { 'public.csv': begin['public.csv'] });
    filter('inside');
    click('Actions for inside');
    expect(state('lost').warning?.startsWith('File unavailable.'), 'missing access warning');
    frame('lost.png');
    key('Escape');
    click('Clear filter');
    query('SELECT id FROM pondpilot.main.public', ['id'], [['54']], ['BIGINT']);
    const restored = take('permission');
    require(restored.path === revoke.path &&
      restored.read === true &&
      (restored.mode & 0o500) === 0o500, 'missing permission restoration');
    add('private', true);
    click('Refresh data explorer');
    filter('inside');
    query('SELECT id FROM pondpilot.main.inside', ['id'], [['81']], ['BIGINT']);
    state('restored');
    frame();
    quit();
    return finish(
      'Restarted while the saved folder denied access. The public file returned 54 and restoring the folder returned 81.',
      'Both aliases, paths, folder ownership and the two original digests survived loss of access.',
    );
  }
  if (kind === 'workbook-change') {
    fixtures({ 'company.xlsx': null });
    const staff = 'company_Employees';
    const sheet = (name) => sourceEntry(path('company.xlsx'), 'company_' + name, name, 'company');
    launch(['company.xlsx']);
    filter('company');
    const before = open('Employees', marker('7.0', 'DOUBLE'), staff);
    const original = state('registered', [sheet('Employees'), sheet('Products')]);
    leaves(original, ['Employees', 'Products']);
    frame('before.png');
    const replaced = take('replacement');
    require(hash(replaced.replacement) &&
      replaced.inputs['company.xlsx'].sha256 === replaced.replacement &&
      replaced.replacement !== begin['company.xlsx'].sha256 &&
      Object.keys(replaced.inputs).length === 1, 'missing replacement workbook');
    click('Refresh data explorer');
    for (const restart of [false, true]) {
      if (restart) {
        launch([], replaced.inputs);
        filter('company');
      }
      const current = open(
        'Employees',
        { headers: ['id', 'region'], types: ['DOUBLE', 'VARCHAR'], rows: [['14.0', 'West']] },
        staff,
      );
      expect(before.tab.id === current.tab.id, 'Employees tab did not follow replacement');
      frame(restart ? 'reopened.png' : 'frame.png');
      open(
        'Orders',
        { headers: ['value'], types: ['DOUBLE'], rows: [['501.0']] },
        'company_Orders',
      );
      leaves(state(restart ? 'restored' : 'changed', [sheet('Employees'), sheet('Orders')]), [
        'Employees',
        'Orders',
      ]);
      query(
        "SELECT view_name FROM duckdb_views() WHERE starts_with(view_name, 'company_') ORDER BY 1",
        ['view_name'],
        [[staff], ['company_Orders']],
        ['VARCHAR'],
      );
      quit(replaced.inputs);
    }
    return finish(
      'Employees gained region West and id 14, and Orders replaced Products. Both sheets reopened with the same headers and values.',
      'Only two live workbook views remained after refresh and restart. Replacement SHA-256 ' +
        replaced.replacement +
        '.',
    );
  }
  if (kind === 'fuzzy') {
    fixtures({
      'work/quarter/sales_by_region.csv': 'id\n3\n',
      'work/quarter/users.json': '[{"id":2}]',
      'catalog.duckdb': null,
    });
    launch(['catalog.duckdb', 'Start.sql']);
    add('work', true);
    const items = [
      local('catalog', 'duckdb'),
      sourceEntry(
        path('work/quarter/sales_by_region.csv'),
        'sales_by_region',
        '',
        '',
        path('work'),
      ),
      sourceEntry(path('work/quarter/users.json'), 'users', '', '', path('work')),
    ];
    const closed = state('collapsed', items, [path('work')]);
    leaves(closed, []);
    presents(closed, '›   work', '›  catalog');
    filter('SlSbYr');
    const matching = state('matched');
    presents(matching, '⌄   work', '⌄   quarter', '⌄  catalog', '⌄  main');
    leaves(matching, ['sales_by_region', 'sales_by_region_totals']);
    frame();
    filter('no_such_object');
    const absent = state('absent');
    leaves(absent, []);
    presents(absent, 'No matching data sources', 'Clear filter');
    frame('empty.png');
    click('Clear filter');
    expect(sorted(state('cleared').tree, closed.tree), 'clearing search changed expansion state');
    click('›   work');
    click('›   quarter');
    click('›  catalog');
    leaves(state('expanded'), ['sales_by_region', 'sales_by_region_totals', 'users']);
    frame('expanded.png');
    quit();
    return finish(
      'SlSbYr found both sales objects and their ancestors. An absent token showed the empty state.',
      'Clear restored both collapsed owners. Expanding them showed all three objects without changing the registry.',
    );
  }
  if (kind === 'type-filter') {
    fixtures({ 'people.json': '[{"id":2}]', 'orders.csv': 'id\n7\n', 'catalog.duckdb': null });
    launch(['people.json', 'catalog.duckdb', 'orders.csv']);
    const before = grid('orders', marker(7));
    const initial = state('registered', [
      local('people', 'json'),
      local('catalog', 'duckdb'),
      local('orders'),
    ]);
    presents(initial, 'Database actions for catalog');
    leaves(initial, ['orders', 'people']);
    const choices = (step, expected) => {
      const e = state(step);
      expect(
        sorted(
          e.tree.filter((n) => /^(?:✓ |− | {4})/.test(n)),
          expected,
        ),
        'incorrect file types in ' + step,
      );
    };
    const checked = ['✓   All file types', '✓   CSV', '✓   JSON'];
    click('Filter by file type');
    choices('available', checked);
    click('✓   All file types');
    click('    CSV');
    choices('csv', ['−   All file types', '✓   CSV', '    JSON']);
    click('    JSON');
    choices('both', checked);
    frame('types.png');
    key('Escape');
    const filtered = state('filtered');
    leaves(filtered, ['orders', 'people']);
    expect(
      !filtered.tree.includes('Database actions for catalog'),
      'database visible under file filter',
    );
    frame();
    click('Filter by file type');
    click('✓   All file types');
    key('Escape');
    const none = state('none');
    presents(none, '0 of 2 types    ▾');
    leaves(none, []);
    frame('none.png');
    click('All');
    expect(sorted(state('all').tree, initial.tree), 'Show all did not restore explorer');
    expect(
      grid('orders', marker(7)).tab.id === before.tab.id,
      'file filtering discarded the prior result',
    );
    frame('all.png');
    quit();
    return finish(
      'The picker offered only CSV and JSON. Selected both, dismissed with Escape, cleared both, then showed all files and the database.',
      'The same tab still held id 7 and all three source paths and digests stayed fixed.',
    );
  }

  if (kind === 'csv-diagnostics') {
    const name = 'long.csv';
    const original = {
      bytes: 20972558,
      sha256: '558212a035e51c3a2f863d1acf45af883657f56ccd9c18a9c9dc30b17a1ad03c',
    };
    const repaired = {
      bytes: 21104816,
      sha256: '7acb8ce4ad32c1e4cb60dd0cebc49510986aac133492476daef0839a1576c371',
    };
    fixtures({ [name]: original });
    launch();
    add(name);
    const message =
      'Cannot add files   long.csv   CSV line exceeds the 20 MiB limit. Split the data into shorter records.';
    click(message);
    tab();
    click('Copy details');
    const rejected = state('failure');
    expect(
      rejected.message === message && equal(rejected.inputs, begin),
      'missing diagnosis or rewritten oversized record',
    );
    frame('error.png');
    const after = take('repaired');
    require(equal(after.inputs, { [name]: repaired }), 'wrong external repair');
    add(name);
    const ready = state('repaired', [local('long')]);
    expect(
      ready.total === 20481 && equal(ready.headers, ['id', 'content']),
      'missing repaired rows in preview',
    );
    query(
      "SELECT count(*) AS rows, count(DISTINCT id) AS ids, min(id) AS lo, max(id) AS hi, sum(length(content)) AS bytes, bool_and(content = repeat('x', 1024)) AS intact FROM long",
      ['rows', 'ids', 'lo', 'hi', 'bytes', 'intact'],
      [['20481', '20481', '1', '20481', '20972544', 'true']],
      ['BIGINT', 'BIGINT', 'BIGINT', 'BIGINT', 'HUGEINT', 'BOOLEAN'],
    );
    frame();
    quit(after.inputs);
    return finish(
      'The import explained the 20 MiB limit and how to split the record. The repaired CSV showed 20,481 unique consecutive ids.',
      'The failed attempt left the file unchanged. SQL verified every 1,024-byte payload and all 20,972,544 original content bytes.',
    );
  }
  if (kind === 'clipboard-invalid') {
    fixtures({});
    launch();
    const tests = [
      ['CSV', ' ', 'The clipboard is empty.', 'id,n\n1,3\n'],
      ['TSV', 'name\none', 'Use tab-separated columns in the first row.', 'id\tn\n2\t6\n'],
      ['JSON', '{"n":', 'Paste a valid JSON object or array.', '[{"id":3,"n":9}]'],
    ];
    for (const [i, [mode, invalid, issue, fixed]] of tests.entries()) {
      const name = 'corrected_' + mode.toLowerCase();
      for (const content of [invalid, fixed]) {
        const supplied = take('supply');
        require(supplied.mode === mode && supplied.text === content, 'wrong clipboard input');
        click('+   Add data');
        click('Paste ' + mode);
        edit('Table name', name);
        click('Import');
        if (content === invalid) {
          const e = state('invalid');
          expect(
            e.message === issue && equal(e.staging, {}),
            'incorrect validation or leftover clipboard staging',
          );
          frame('invalid-' + i + '.png');
          click('Cancel');
        } else {
          grid(name, {
            headers: ['id', 'n'],
            types: ['BIGINT', 'BIGINT'],
            rows: [[String(i + 1), String((i + 1) * 3)]],
          });
          expect(equal(state('accepted').staging, {}), 'successful paste left staging files');
        }
      }
    }
    query(
      'SELECT table_name FROM duckdb_tables() WHERE NOT internal ORDER BY 1',
      ['table_name'],
      [['corrected_csv'], ['corrected_json'], ['corrected_tsv']],
      ['VARCHAR'],
    );
    frame();
    quit();
    return finish(
      'Empty CSV, delimiter-free TSV and malformed JSON each produced a specific warning. Each corrected input was accepted once.',
      'Only the three corrected tables existed. No failed alias, staging file or external source remained.',
    );
  }
  if (kind === 'multi-delete') {
    fixtures({ 'alpha.csv': 'id\n1\n', 'beta.csv': 'id\n2\n', 'owned/child.csv': 'id\n3\n' });
    launch(['alpha.csv', 'beta.csv', 'Start.sql']);
    add('owned', true);
    click('›   owned');
    const child = local('child', 'csv', 'child', 'owned');
    for (const names of [
      ['alpha', 'child', 'beta'],
      ['alpha', 'beta'],
    ]) {
      for (const name of names) {
        const e = action('pointer', 'target', name);
        require(e.key === 'ctrl' &&
          e.position.length === 2 &&
          e.position.every((x) => Number.isSafeInteger(x) && x > 0), 'missing modifier click');
      }
      const button = names.length + ' selected    •••';
      click(button);
      click('Remove selected local sources');
      const modal = state('confirmation', [local('alpha'), local('beta'), child], [path('owned')]);
      expect(
        modal.message === 'Removing 2 of ' + names.length + ' selected sources.',
        'wrong number of eligible files',
      );
      if (names.length === 3) {
        frame();
        click('Cancel');
        click(button);
        click('Clear selection');
        state('cancelled');
      } else {
        frame('eligible.png');
        click('Remove');
      }
    }
    open('child', marker(3));
    leaves(state('removed', [child]), ['child']);
    frame('remaining.png');
    quit();
    return finish(
      'The mixed selection reported two eligible of three. Cancel preserved all sources. Confirming the two direct files removed only those aliases.',
      'The inherited child returned id 3 and retained its folder ownership. All original files matched their startup digests.',
    );
  }
  if (kind === 'tree-focus') {
    const inputs = ['open/orders', 'open/report_a', 'open/report_b', 'closed/hidden'];
    const files = Object.fromEntries(
      inputs.map((s, i) => ['tree/' + s + '.csv', 'n\n' + (i + 1) + '\n']),
    );
    fixtures(files);
    launch();
    add('tree', true);
    click('›   tree');
    click('›   open');
    const items = inputs.map((s) =>
      sourceEntry(path('tree/' + s + '.csv'), s.split('/')[1], '', '', path('tree')),
    );
    for (const names of [
      ['orders', 'report_a', 'report_b'],
      ['report_a', 'report_b'],
    ]) {
      if (names.length === 2) filter('report');
      action('focus', 'target', names[0]);
      key('ctrl+a');
      const selected = state('selected', items, [path('tree')]);
      leaves(selected, names);
      const button = names.length + ' selected    •••';
      expect(selected.count === button, 'wrong selected leaf count');
      frame(names.length === 3 ? 'frame.png' : 'filtered.png');
      click(button);
      copy('Copy qualified names', names.map(qualified).join(', '));
      key('Escape');
      expect(equal(state('cleared').selected, []), 'Escape left a selection');
    }
    click('Clear filter');
    action('focus', 'target', 'SQL editor');
    key('ctrl+a');
    const editor = state('editor');
    presents(editor, '›   closed');
    expect(
      editor.sql === seed && equal(editor.span, [0, seed.length]) && equal(editor.selected, []),
      'editor Select All leaked into the source pane',
    );
    frame('editor.png');
    quit();
    return finish(
      'Tree Select All copied only three visible names, then two under a filter. Escape cleared each selection and the editor selected all 23 characters.',
      'The closed sibling stayed collapsed, the script text remained unchanged and all four source digests were preserved.',
    );
  }
  if (kind === 'lazy') {
    fixtures({ 'wide.duckdb': null });
    launch(['wide.duckdb', 'Start.sql']);
    const closed = state('collapsed', [local('wide', 'duckdb')]);
    presents(closed, '›  wide', 'Database actions for wide');
    leaves(closed, []);
    click('›  wide');
    const expanded = state('expanded');
    const numbers = Array.from({ length: 1025 }, (_, i) => i);
    presents(expanded, '⌄  tail', 'Diagram of tail');
    leaves(
      expanded,
      numbers.map((i) => 't' + String(i).padStart(4, '0')),
    );
    require(expanded.mode === 0o444, 'expected read-only fixture');
    expect(equal(expanded.columns, []), 'tail columns exposed before expansion');
    filter('t1024');
    click('Toggle columns for t1024');
    const columns = state('columns');
    leaves(columns, ['t1024']);
    expect(
      sorted(
        columns.columns,
        numbers.map((i) => 'Copy col_' + String(i + 1).padStart(4, '0') + ', INTEGER'),
      ),
      'missing or duplicated columns',
    );
    const scroll = (down, target) => {
      const e = action('scroll', 'target', target);
      const [x, y, w, h] = e.bounds;
      require(e.down === down &&
        e.position.length === 2 &&
        [x, y, w, h, e.top, e.bottom, ...e.position].every(
          (v) => Number.isSafeInteger(v) && v > 0,
        ) &&
        x + w <= (platform === 'linux-x11' ? 1320 : 1360) &&
        e.top <= y &&
        y + h <= e.bottom &&
        e.top <= e.position[1] &&
        e.position[1] < e.bottom &&
        e.bottom < (platform === 'linux-x11' ? 860 : 1440), 'target was outside the explorer');
    };
    const column = 'Copy col_1025, INTEGER';
    scroll(true, column);
    frame();
    copy(column, '"col_1025"');
    scroll(false, 'Actions for t1024');
    const name = '"wide"."tail"."t1024"';
    click('Actions for t1024');
    copy('Copy qualified name', name);
    click('Actions for t1024');
    create(name, 't1024');
    query('SELECT "col_1025" FROM ' + name, ['col_1025'], [['1025']], ['INTEGER']);
    frame('tail.png');
    quit();
    return finish(
      'Enumerated 1,025 distinct tables and 1,025 tail columns. Scrolled to col_1025, copied both references and queried the final value 1025.',
      'The read-only catalog had no omitted or duplicate names. Its SHA-256 remained ' +
        begin['wide.duckdb'].sha256 +
        '.',
    );
  }
  if (kind === 'recency') {
    fixtures({ 'a.b.duckdb': null, 'a.duckdb': null });
    launch(['a.b.duckdb', 'a.duckdb', 'Start.sql']);
    const first = '"a.b"."c"',
      second = '"a"."b.c"';
    const access = {};
    let last = 0n;
    for (const key of [first, second, first]) {
      filter(key);
      const ref = key + '."events"';
      open('events', marker(key === first ? 11 : 22, 'INTEGER'), 'events', ref);
      const e = state('access', [local('a.b', 'duckdb'), local('a', 'duckdb')]);
      const value = e.access[ref];
      require(/^\d+$/.test(value), 'missing precise access time');
      access[ref] = value;
      expect(
        BigInt(value) > last && equal(e.access, access),
        'wrong table recency or invented time',
      );
      last = BigInt(value);
    }
    quit();
    launch([]);
    key('ctrl+k');
    edit('Search or go to…', '/events');
    const ranked = state('ranked');
    expect(
      equal(ranked.options, ['events, "a.b".c', 'events, a."b.c"', 'events, "a.b".untouched']) &&
        equal(ranked.access, access),
      'wrong rank or changed qualified keys on restart',
    );
    frame();
    key('Escape');
    quit();
    return finish(
      'Two dotted names returned 11 and 22. Reopening the first returned 11 and moved it ahead of the second in Spotlight after restart.',
      'Two distinct quoted access keys persisted. The untouched table appeared last and had no access timestamp.',
    );
  }
  if (kind === 'database-menu') {
    fixtures({ 'orders.csv': 'id\n11\n', 'archive.duckdb': null });
    launch(['orders.csv', 'archive.duckdb', 'Start.sql']);
    const label = 'quote "view"';
    const schema = '"pondpilot"."north.zone"';
    const table = schema + '."lines"';
    const view = schema + '.' + quote(label);
    query(
      'CREATE SCHEMA ' +
        schema +
        '; CREATE TABLE ' +
        table +
        ' AS SELECT 4 AS n; CREATE VIEW ' +
        view +
        ' AS SELECT * FROM ' +
        table +
        '; SELECT n FROM ' +
        view,
      ['n'],
      [['4']],
      ['INTEGER'],
    );
    click('Compare datasets');
    click('⌄  Queries');
    click('DB');
    for (const target of ['archive', 'pondpilot', 'File Views', 'Comparisons'])
      click('›  ' + target);
    const groups = state('groups', [local('orders'), local('archive', 'duckdb')]);
    presents(
      groups,
      '⌄  archive',
      '⌄  pondpilot',
      '⌄  File Views',
      '⌄  Comparisons',
      'Diagram of north.zone',
    );
    const objects = ['lines', label, 'orders', 'test_view'];
    leaves(groups, objects);
    expect(
      sorted(groups.entries, [
        'Schema actions for "archive"."main"',
        'Schema actions for ' + schema,
        'VIEW',
        'VIEW',
        'VIEW',
        'TBL',
        'Comparison actions for Comparison',
      ]),
      'missing or incorrect database sections',
    );
    frame('groups.png');
    click('Schema actions for ' + schema);
    copy('Copy schema name', '"north.zone"');
    click('Schema actions for ' + schema);
    copy('Copy qualified schema name', schema);
    for (const [item, expected] of [
      ['lines', ['Drop table…']],
      ['orders', []],
      ['test_view', []],
      ['Comparison', []],
      [label, ['Drop view…']],
    ]) {
      click((item === 'Comparison' ? 'Comparison actions for ' : 'Actions for ') + item);
      const menu = state('actions');
      expect(
        menu.label === item && equal([...new Set(menu.drops)], expected),
        'wrong Drop availability for ' + item,
      );
      if (item === label) copy('Copy qualified name', view);
      else key('Escape');
    }
    click('Actions for ' + label);
    create(view, label);
    for (const cancel of [true, false]) {
      click('Actions for ' + label);
      click('Drop view…');
      expect(state('confirm').subject === view, 'incorrect drop confirmation');
      if (cancel) {
        frame();
        click('Cancel');
        leaves(state('cancelled'), objects);
      } else click('Drop view');
    }
    leaves(state('dropped'), ['lines', 'orders', 'test_view']);
    query(
      "SELECT n, id, value, (SELECT count(*) FROM duckdb_views() WHERE schema_name='north.zone') AS views FROM " +
        table +
        ' CROSS JOIN pondpilot.main.orders CROSS JOIN archive.main.test_view',
      ['n', 'id', 'value', 'views'],
      [['4', '11', '1', '0']],
      ['INTEGER', 'BIGINT', 'INTEGER', 'BIGINT'],
    );
    frame('intact.png');
    quit();
    return finish(
      'Copied a dotted schema and a quoted view. Only the writable user table and view offered Drop. Cancelling retained the view.',
      'Confirmed view removal left no matching view and returned 4, 11 and 1 from the surviving table, file and read-only attachment.',
    );
  }
  if (kind === 'remove-failure') {
    fixtures({ 'rates.csv': 'id\n8\n', 'saved.duckdb': null, 'pending.duckdb': null });
    const saved = path('saved.duckdb'),
      pending = path('pending.duckdb');
    launch(['rates.csv', 'saved.duckdb', 'Start.sql']);
    state('registered', [local('rates'), local('saved', 'duckdb')]);
    quit();
    launch([]);
    click('Database actions for saved');
    click('Remove from workspace');
    click('Cancel');
    expect(
      equal(state('cancelled').handles, [saved]),
      'unexpected open files after cancelling removal',
    );
    const attach =
      "ATTACH '" +
      pending.replaceAll("'", "''") +
      "' AS batch (READ_ONLY); SELECT n FROM batch.main.t";
    query(attach, ['n'], [['4']], ['INTEGER'], { review: '"batch"\n' + pending });
    click('Create new query');
    const sql = 'SELECT sum(i + j + n) FROM batch.main.t, range(10000000) a(i), range(500000) b(j)';
    edit('SQL editor', sql);
    click('Run all');
    const running = state('pending');
    const reader = running.reader;
    require(running.sql === sql &&
      running.status === 'Query running' &&
      reader.kind === 'script' &&
      Number.isSafeInteger(reader.id) &&
      reader.id > 0 &&
      !queryTabs.has(reader.id), 'missing concurrent reader');
    queryTabs.add(reader.id);
    const failed = query('USE batch; DETACH batch');
    expect(
      failed.error ===
        'Line 1, statement 2\nChoose a different default database before detaching this catalog.' &&
        matchesData(failed, { headers: [], types: [], rows: [] }),
      'missing failed detach diagnostic',
    );
    const held = state('failed');
    presents(held, 'Database actions for saved', 'Database actions for batch');
    expect(
      held.selected === 'batch' &&
        held.reader === 'Query running' &&
        sorted(held.handles, [pending, saved]),
      'failed detach lost the active catalog, reader or handle',
    );
    frame();
    query(
      'SELECT value, r.id, n FROM saved.main.test_view CROSS JOIN pondpilot.main.rates r CROSS JOIN batch.main.t',
      ['value', 'id', 'n'],
      [['1', '8', '4']],
      ['INTEGER', 'BIGINT', 'INTEGER'],
    );
    click(reader.name);
    click('Cancel');
    key('ctrl+w');
    click(failed.tab.name);
    const closed = state('closed');
    expect(
      !closed.open.includes(reader.id) && closed.open.includes(failed.tab.id),
      'reader was not closed before retry',
    );
    query(
      "USE pondpilot; DETACH batch; SELECT value, id, (SELECT count(*) FROM duckdb_databases() WHERE database_name='batch') AS attached " +
        'FROM saved.main.test_view CROSS JOIN pondpilot.main.rates',
      ['value', 'id', 'attached'],
      [['1', '8', '0']],
      ['INTEGER', 'BIGINT', 'BIGINT'],
      { reuse: failed.tab.id },
    );
    const detached = state('detached');
    presents(detached, 'Database actions for saved');
    expect(
      equal(detached.handles, [saved]) && !detached.tree.includes('Database actions for batch'),
      'wrong handle or catalog after retry',
    );
    frame('recovered.png');
    quit();
    return finish(
      'The saved source survived cancellation. A live reader continued across a default-catalog detach failure and a separate query returned 1, 8 and 4.',
      'After closing the reader and selecting pondpilot, the failed tab detached batch. The saved handle and rows 1 and 8 remained, and the detached catalog count was 0.',
    );
  }
  if (kind === 'input-identity') {
    const a = "Sales d'été 100%",
      b = "東京 Kai's",
      moved = "Moved Kai's 東京";
    const first = a + '.csv',
      second = b + '.csv',
      target = moved + '.csv',
      hardlink = 'Sales copy.csv';
    fixtures({ [first]: 'id\n12\n', [second]: 'id\n17\n' });
    launch();
    portal();
    click('+   Add data');
    click('Choose files or databases');
    chooser([first, second], 'Add data files', true);
    state('cancelled');
    click('Choose files or databases');
    chooser([first, second]);
    frame();
    leaves(state('selected', [local(a), local(b)]), [a, b]);
    open(a, marker(12));
    const original = open(b, marker(17));
    const changed = take('changed');
    const inputs = { [first]: begin[first], [target]: begin[second], [hardlink]: begin[first] };
    require(changed.linked === true && equal(changed.inputs, inputs), 'missing move or hard link');
    click('Refresh data explorer');
    click('Actions for ' + b);
    click('Relink or replace file');
    chooser([target], 'Relink file');
    frame('relink.png');
    const updated = open(b + ' (' + moved + ')', marker(17), b);
    expect(updated.tab.id === original.tab.id, 'relink opened a duplicate tab');
    const relinked = local(moved, 'csv', b);
    state('relinked', [local(a), relinked]);
    click('Export…');
    for (const name of [first, hardlink, target]) {
      edit('Destination', path(name));
      click('Export');
      const e = state('protected');
      expect(
        e.message === 'Choose a destination outside the workspace and its input files.' &&
          e.journal === false &&
          equal(e.inputs, inputs),
        'unprotected destination ' + name,
      );
    }
    frame('protected.png');
    click('Cancel');
    click('Actions for ' + a);
    click('Remove from workspace');
    click('Remove');
    expect(state('removed', [relinked]).linked === true, 'source removal replaced a linked input');
    frame('removed.png');
    quit(inputs);
    return finish(
      'Cancelled the native chooser, then imported two Unicode paths as whole names and relinked only the moved source. Both previews retained their values 12 and 17.',
      'Export rejected both current inputs and a second hard-linked path. Removing the first source kept all original bytes, the link and the relinked alias.',
    );
  }
  throw new Error('Missing source procedure ' + id);
}

export function sourceResults(dir, platform, binary) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(sourceIds), 'Installed source case folders');
  const cases = [];
  let host;
  for (const id of sourceIds) {
    const location = join(folder, id);
    const [header, ...events] = file(location, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    check(
      header.id === id && header.platform === platform && header.installedSha256 === binary,
      'Wrong installed source identity ' + id,
    );
    const names = readdirSync(location).filter((name) => name !== 'input.log');
    const assets = new Map(names.map((name) => [name, file(location, name)]));
    const actual = verifySourceTrace(id, events, platform, binary, assets);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Changed installed source host ' + platform);
    }
    cases.push(actual.result);
  }
  check(host, 'No installed source process on ' + platform);
  return { host, cases };
}
