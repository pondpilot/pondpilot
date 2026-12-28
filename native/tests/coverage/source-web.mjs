// The host replays observed gestures, source identities and results against the
// pinned web fixtures. These values never enter the installed application's bus.
import { isDeepStrictEqual as equal } from 'node:util';
import { sha256 } from './source.mjs';

const columns = ['150574dd11d90a09', '32692bcd19c2c647', 'a831049d52b7c4e9'];
const filters = ['d67319c586d0ca96', '375a4789068d78d6', '14c398a2239ca2d9'];
const sections = [
  '294d1cdf71407950',
  'dc942de430006a55',
  '44630bd9e2241b3d',
  '71c1e414700d4093',
  '9bf7927af16acea8',
  '74b7b8d82b438d7a',
  '560f6426f16b211e',
];
const scripts = ['dd41ac7c3b797b09', '0d1b7da89a2600c4'];
const readstat = {
  bfd81c84ba778588: 'dta',
  c9250ceb4016623b: 'sav',
  b177d0a1a5ff7c33: 'sas7bdat',
  '4e77d6f5541772ec': 'por',
  '4d121a32168b9404': 'xpt',
};
const wide = ['3ff69e657a4aefb2', 'be92b92e4abd8eef'];
const trees = ['f88037e51a6738a1', 'duck.tree', 'duck.rename'];
const attached = ['duck.file-view', 'duck.spreadsheet', 'duck.copy-qualified'];
export const sourceWebIds = [
  ...columns,
  ...filters,
  ...sections,
  ...scripts,
  ...Object.keys(readstat),
  ...wide,
  ...trees,
  ...attached,
  '20a3e337b38dfb27',
  '074dc6ea89c936a7',
  '05d174c405169c49',
  '60510dc148a371df',
  '452c945734322634',
  '44ebd5ec31de95b6',
  'd0393b0473388155',
  '542aa85095c77aa6',
  '85cb993828438041',
];

const csv = 'name,value\ntest1,1\ntest2,2';
const users = 'id,name,email\n1,John Doe,john@example.com\n2,Jane Smith,jane@example.com';
const text = (bytes) => ({ bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) });
const table = (headers, types, rows) => ({ headers, types, rows });
const strings = (name, value) => table([name], ['VARCHAR'], [[value]]);

export function verifySourceWeb(id, rules) {
  const {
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
    peek,
  } = rules;
  const files = (names) => names.map((n) => sourceEntry(path(n), n.slice(0, n.lastIndexOf('.'))));
  function choose(names) {
    portal();
    click('+   Add data');
    click('Choose files or databases');
    chooser(names);
    frame('chooser.png');
  }
  function expand(name) {
    const closed = '›  ' + name,
      opened = '⌄  ' + name;
    const before = peek()?.target === closed ? click(closed).target : opened;
    const after = action('expanded', 'before', before);
    expect(after.after === opened, 'wrong expanded group ' + name);
  }
  function fullExplorer() {
    if (peek()?.target === '⌄  Queries') click('⌄  Queries');
  }
  function point(name, modifier = null, event = 'pointer') {
    const e = action(event, 'target', name);
    const [x, y, w, h] = e.bounds;
    require(e.key === modifier &&
      [x, y, w, h].every(Number.isSafeInteger) &&
      x >= 0 &&
      y >= 0 &&
      w > 0 &&
      h > 0 &&
      x + w <= (platform === 'linux-x11' ? 1320 : 1360) &&
      y + h <= (platform === 'linux-x11' ? 860 : 1440) &&
      equal(e.position, [x + Math.floor(w / 2), y + Math.floor(h / 2)]), 'invalid pointer target ' +
      name);
    return e;
  }
  function buttons(e, names, active) {
    expect(
      equal(
        e.buttons.map((b) => b.name),
        names,
      ) && e.buttons.every((b) => b.role.includes('button') && b.selected === (b.name === active)),
      'incorrect selected controls at ' + e.step,
    );
  }
  function listed(e, names, children = []) {
    leaves(e, [...names, ...children]);
    const actual = e.tree
      .filter((n) => n.startsWith('Toggle columns for '))
      .map((n) => n.slice('Toggle columns for '.length))
      .filter((n) => !children.includes(n));
    expect(equal(actual, names), 'unexpected file order at ' + e.step);
    expect(
      e.tree.filter((n) => n === 'Local Files').length === (names.length ? 1 : 0),
      'incorrect section heading at ' + e.step,
    );
  }
  function onlyFiles(e, names) {
    listed(e, names);
    expect(
      !e.tree.some((n) => /⌄   Databases|›   Databases|Remote Data Sources|Database actions for /.test(n)),
      'unexpected database group at ' + e.step,
    );
  }
  function empty() {
    const e = state('empty', []);
    onlyFiles(e, []);
    presents(e, 'Open files…');
    return e;
  }
  if (columns.includes(id)) {
    fixtures({ 'users.csv': users });
    launch();
    add('users.csv');
    const start = state('collapsed', files(['users.csv']));
    onlyFiles(start, ['users']);
    expect(equal(start.columns, []), 'columns expanded on import');
    if (id === columns[2]) {
      click('Start.sql');
      const clear = state('unselected');
      onlyFiles(clear, ['users']);
      expect(
        clear.selected === false && equal(clear.columns, []),
        'file stayed selected in Start.sql',
      );
      point('users');
      const e = state('selected');
      onlyFiles(e, ['users']);
      expect(
        e.selected === true && equal(e.columns, []),
        'plain click expanded columns or lost selection',
      );
      frame();
      quit();
      return finish(
        'Clicking users selected the CSV with all three column nodes still hidden.',
        'A single users registration and identical CSV bytes remained.',
      );
    }
    if (id === columns[0]) {
      const row = point('users', null, 'context');
      expect(row.role.includes('button') && row.actions > 0, 'wrong context menu target');
      frame('menu.png');
      click('Toggle columns');
    } else point('users', 'alt');
    const expanded = state('expanded');
    onlyFiles(expanded, ['users']);
    expect(
      equal(expanded.columns, ['Copy id, BIGINT', 'Copy name, VARCHAR', 'Copy email, VARCHAR']),
      'wrong column order or metadata',
    );
    frame();
    if (id === columns[1]) {
      point('users', 'alt');
      const close = state('collapsed');
      onlyFiles(close, ['users']);
      expect(equal(close.columns, []), 'second Alt-click did not collapse the columns');
      frame('closed.png');
    }
    quit();
    return finish(
      (id === columns[0] ? 'Right-click and Toggle columns' : 'Alt-click') +
        ' exposed id, name and email in order.',
      (id === columns[1] ? 'Alt-click collapsed them again. ' : '') +
        'The users alias and original bytes remained unchanged.',
    );
  }
  if (filters.includes(id)) {
    const categories = id === filters[1];
    const inputs = id === filters[0] ? {} : { 'test.csv': csv, 'data.json': '{"test": "data"}' };
    if (categories) inputs['test.duckdb'] = null;
    fixtures(inputs);
    launch();
    const quick = ['All', 'Files', 'DB', 'Remote'];
    const emptyTree = empty();
    buttons(emptyTree, quick, 'All');
    if (id === filters[0]) {
      const labels = ['Show all', 'Files', 'Local databases', 'Remote data sources'];
      expect(
        emptyTree.buttons.every(
          (control, i) => control.name === labels[i] || control.description === labels[i],
        ),
        'missing accessible filter labels',
      );
      frame();
      quit();
      return finish(
        'All, Files, DB and Remote are exposed as four buttons with All selected.',
        'The empty workspace retained zero sources or database sections.',
      );
    }
    choose(Object.keys(inputs));
    const saved = files(['test.csv', 'data.json']);
    if (categories) saved.push(sourceEntry(path('test.duckdb'), 'test_1'));
    const start = state('registered', saved);
    // Web assertDBExplorerItems compares local roots. The system catalog
    // is separate and the last file selected in GTK opens its first table.
    function databaseFilter(e, dbOnly) {
      listed(e, dbOnly ? [] : ['data', 'test'], ['sample']);
      const roots = e.tree.filter((n) => n.startsWith('Database actions for ')).sort();
      const expected = ['Database actions for test_1'];
      if (dbOnly) expected.push('Database actions for pondpilot');
      expect(equal(roots, expected.sort()), 'wrong database roots at ' + e.step);
      presents(e, '⌄  test_1 (test)', '⌄  main', 'Diagram of main', 'Actions for sample');
      if (dbOnly) presents(e, '›  pondpilot');
    }
    if (categories) databaseFilter(start, false);
    else onlyFiles(start, ['data', 'test']);
    click('Files');
    const local = state('files');
    buttons(local, quick, 'Files');
    onlyFiles(local, ['data', 'test']);
    if (categories) {
      frame('files.png');
      click('DB');
      const db = state('databases');
      buttons(db, quick, 'DB');
      databaseFilter(db, true);
      frame();
      click('All');
      const reset = state('all');
      buttons(reset, quick, 'All');
      databaseFilter(reset, false);
      frame('all.png');
      query(
        'SELECT id, value FROM test_1.main.sample',
        ['id', 'value'],
        [['1', 'test']],
        ['INTEGER', 'VARCHAR'],
      );
      quit();
      return finish(
        'Files showed data and test. DB showed the collision-resolved test_1 database, then All restored all three.',
        'The same three registered paths survived and test_1.main.sample still returned 1 and test.',
      );
    }
    const steps = [
      ['✓', '✓', '✓', '✓   All file types', []],
      [' ', ' ', ' ', '    CSV', ['test']],
      ['−', '✓', ' ', '    JSON', ['data', 'test']],
      ['✓', '✓', '✓', '✓   All file types', []],
    ];
    for (const [i, [all, c, j, option, names]] of steps.entries()) {
      click('Files');
      presents(state('options'), all + '   All file types', c + '   CSV', j + '   JSON');
      click(option);
      key('Escape');
      onlyFiles(state('filtered'), names);
      frame(i === 1 ? 'frame.png' : 'filter-' + i + '.png');
    }
    quit();
    return finish(
      'Clearing all, enabling CSV, enabling JSON and clearing all again showed 0, 1, 2 and 0 files.',
      'Both original registrations survived every filter change.',
    );
  }
  if (sections.includes(id)) {
    const inputs =
      id === sections[3]
        ? { 'file1.csv': 'col\nval1', 'file2.csv': 'col\nval2', 'file3.csv': 'col\nval3' }
        : id === sections[5]
          ? { 'spreadsheet.csv': 'data', 'config.json': '{}' }
          : { 'data.csv': csv };
    if (id === sections[0]) inputs['report.json'] = '{"data": "test"}';
    fixtures(inputs);
    launch();
    empty();
    const paths = Object.keys(inputs);
    if (paths.length > 1) choose(paths);
    else add(paths[0]);
    const names = files(paths)
      .map((f) => f.alias)
      .sort();
    onlyFiles(state('listed', files(paths)), names);
    let observed = 'A single Local Files section listed ' + names.join(', ') + ' in order.';
    if (id === sections[2]) {
      open(
        'data',
        table(
          ['name', 'value'],
          ['VARCHAR', 'BIGINT'],
          [
            ['test1', '1'],
            ['test2', '2'],
          ],
        ),
      );
      observed += ' The file preview showed test1/1 and test2/2.';
    } else if (id === sections[3]) {
      point('file1');
      const s = state('selected');
      onlyFiles(s, names);
      buttons(s, names, 'file1');
      observed += ' A pointer click selected only file1.';
    } else if (id === sections[4]) {
      click('Actions for data');
      click('Remove from workspace');
      click('Remove');
      onlyFiles(state('removed', []), []);
      query(
        "SELECT count(*) AS remaining FROM duckdb_views() WHERE NOT internal AND view_name='data'",
        ['remaining'],
        [['0']],
        ['BIGINT'],
      );
      observed += ' Removing the registration removed the heading and the managed view.';
    } else if (id === sections[6]) {
      const heading = point('Local Files');
      expect(heading.actions === 0 && !heading.role.includes('button'), 'actionable heading');
      onlyFiles(state('heading'), names);
      observed += ' A real click on the static heading left the file visible.';
    }
    frame();
    quit();
    return finish(
      observed,
      'No unrelated database section appeared. The original files retained their exact input hashes.',
    );
  }
  if (scripts.includes(id)) {
    const db = id === scripts[0],
      name = 'test_selection',
      leaf = db ? 'test_view' : name;
    const filename = name + (db ? '.duckdb' : '.csv');
    fixtures({ [filename]: db ? null : 'col\ntest_value' });
    launch();
    add(filename);
    if (db) expand('test_selection');
    leaves(state('registered', files([filename])), [leaf]);
    const seed = 'SELECT 99 AS unexecuted';
    const docs = [['Start', seed]];
    let original = [],
      preview;
    for (let i = 0; i < (db ? 1 : 2); i++) {
      point(leaf);
      const row = db ? table(['value'], ['INTEGER'], [['1']]) : strings('col', 'test_value');
      const opened = grid(
        leaf,
        row,
        leaf,
        db ? '"test_selection"."main"."test_view"' : qualified(name),
      );
      preview ??= opened.tab.id;
      expect(opened.tab.id === preview, 'duplicate preview tab');
      buttons(state('selected'), [leaf], leaf);
      frame('selected-' + i + '.png');
      if (!db && !i) {
        click('Actions for ' + leaf);
        click('Create query from source');
        docs.push([name + '_query', 'SELECT *\nFROM ' + qualified(name)]);
      } else {
        key('ctrl+alt+n');
        docs.push(['query', '']);
      }
      const created = state('new');
      buttons(created, [leaf], null);
      expect(
        equal(
          created.scripts.map((d) => [d.name, d.sql]),
          docs,
        ) &&
          created.scripts.every((d) => equal(d.versions, []) && equal(d.headers, [])) &&
          created.scripts.every(
            (d) => Number.isSafeInteger(d.id) && d.id > 0 && d.id !== preview,
          ) &&
          new Set(created.scripts.map((d) => d.id)).size === created.scripts.length &&
          created.active === created.scripts.at(-1).id &&
          created.focus === 'SQL editor' &&
          created.text === docs.at(-1)[1] &&
          equal(created.scripts.slice(0, original.length), original) &&
          equal(created.sidebar.toSorted(), docs.map(([n]) => n + '.sql').sort()),
        'script identity, focus, text, result or execution drift',
      );
      original = created.scripts;
      frame(i ? 'created.png' : 'frame.png');
    }
    if (db)
      query('SELECT value FROM test_selection.main.test_view', ['value'], [['1']], ['INTEGER']);
    quit();
    return finish(
      (db
        ? ''
        : 'Creating test_selection_query.sql cleared the file selection. After reselecting it, ') +
        'Ctrl+Alt+N moved focus into a new blank query and cleared ' +
        leaf +
        ' selection.',
      db
        ? 'The original attached view remained queryable and returned 1.'
        : 'Both new scripts remained unexecuted and the original SQL was unchanged.',
    );
  }
  if (Object.hasOwn(readstat, id)) {
    const ext = readstat[id],
      stem = ext === 'dta' ? 'sample' : 'sample_' + ext;
    const filename = stem + '.' + ext;
    fixtures({ [filename]: knownInput(ext) });
    launch();
    add(filename);
    onlyFiles(state('registered', files([filename])), [stem]);
    const data = dataFor(ext);
    open(stem, data);
    frame();
    query(
      "SELECT database_name, schema_name, view_name FROM duckdb_views() WHERE NOT internal AND database_name <> 'temp' ORDER BY 1,2,3",
      ['database_name', 'schema_name', 'view_name'],
      [['pondpilot', 'main', stem]],
      ['VARCHAR', 'VARCHAR', 'VARCHAR'],
    );
    quit();
    return finish(
      'The ' +
        ext +
        ' fixture returned all ' +
        data.rows.length +
        ' rows with exact values and types for ' +
        data.headers.join(', ') +
        '.',
      'Only the managed ' +
        qualified(stem) +
        ' view was registered, and SHA-256 ' +
        begin[filename].sha256 +
        ' was unchanged.',
    );
  }
  if (id === '05d174c405169c49') {
    const name = 'test-file-for-reload',
      filename = name + '.csv';
    fixtures({ [filename]: 'test content' });
    for (const repeat of [false, true]) {
      if (repeat) launch([]);
      else {
        launch();
        add(filename);
      }
      onlyFiles(state(repeat ? 'restored' : 'registered', files([filename])), [name]);
      frame(repeat ? 'frame.png' : 'first.png');
      quit();
    }
    return finish(
      'The same test-file-for-reload leaf appeared exactly once on both launches.',
      'The second installation process opened the persisted source path without a second import.',
    );
  }
  if (id === 'd0393b0473388155') {
    fixtures({ 'invalid.csv': text(Buffer.alloc(1000, 255)) });
    launch();
    add('invalid.csv');
    const error = state('rejected');
    onlyFiles(error, []);
    expect(
      error.message.startsWith('Cannot add files') && error.message.includes('invalid.csv'),
      'missing import diagnostic',
    );
    frame();
    query(
      'SELECT count(*) AS remaining FROM duckdb_views() WHERE NOT internal',
      ['remaining'],
      [['0']],
      ['BIGINT'],
    );
    quit();
    return finish(
      'The 1000-byte binary CSV produced a Cannot add files diagnostic with no file node.',
      'The catalog retained zero user views and the source still contained exactly 1000 bytes of 0xff.',
    );
  }
  const sheets = {
    'a.xlsx': {
      bytes: 15841,
      sha256: 'b9220c45b597066b128333bf2414ccb7950852641d4f4c2ef574c22e35390bc3',
    },
    'Sales.xlsx': {
      bytes: 16798,
      sha256: 'b757fd380ea729d2894ec51040142c6161247ae5d2af8b72bacae3819e67ab71',
    },
    'test.xlsx': {
      bytes: 18192,
      sha256: '63e2e951395458b61cb42ca5c7dbe22b5845a4ded1937bd24f21ad47d5f72f17',
    },
  };
  function rename(title, name) {
    click(title);
    click('Rename alias');
    edit('Name', name);
    click('Save');
  }
  function remove(title, workbook = false) {
    click(title);
    click(workbook ? 'Remove workbook from workspace' : 'Remove from workspace');
    click('Remove');
  }
  if (id === '44ebd5ec31de95b6') {
    const names = ['temp', 'system', 'view', 'regular'];
    fixtures(Object.fromEntries(names.map((n) => [n + '.duckdb', null])));
    require(new Set(Object.values(begin).map((f) => f.sha256)).size ===
      1, 'reserved names must share a single test database');
    launch();
    for (const [i, name] of names.entries()) {
      const file = name + '.duckdb',
        alias = i < 2 ? name + '_1' : name,
        label = i < 2 ? alias + ' (' + name + ')' : name;
      add(file);
      expand(label);
      const e = state('expanded', [sourceEntry(path(file), alias)]);
      presents(e, '⌄  main', 'Database actions for ' + alias, '⌄  ' + label);
      leaves(e, ['test_view']);
      expect(equal(e.handles, [path(file)]), 'wrong database descriptor for ' + file);
      open(
        'test_view',
        table(['value'], ['INTEGER'], [['1']]),
        'test_view',
        quote(alias) + '."main"."test_view"',
      );
      frame(i ? name + '.png' : 'frame.png');
      remove('Database actions for ' + alias);
      const end = state('detached', []);
      onlyFiles(end, []);
      expect(equal(end.handles, []), 'descriptor survived detaching ' + name);
    }
    quit();
    return finish(
      'Imported temp, system, view and regular one at a time. Only temp and system acquired _1. Every main.test_view yielded 1.',
      'Each detach released the selected file. All four copies kept the same original bytes.',
    );
  }
  if (id === '074dc6ea89c936a7') {
    const root = 'testdb.duckdb',
      inner = 'dir-a/testdb.duckdb',
      deepest = 'dir-a/dir-b/testdb.duckdb';
    fixtures({ [root]: null, [inner]: null, [deepest]: null });
    require(new Set(Object.values(begin).map((f) => f.sha256)).size ===
      1, 'database tree fixture mismatch');
    launch([root, 'Start.sql']);
    add('dir-a', true);
    const folder = path('dir-a');
    const children = [
      sourceEntry(path(deepest), 'testdb_1', '', '', folder),
      sourceEntry(path(inner), 'testdb_2', '', '', folder),
    ];
    function roots(step, main) {
      const saved = main ? [sourceEntry(path(root), main), ...children] : children;
      const names = saved.map((s) => s.alias).sort();
      const snapshot = state(step, saved, [folder]);
      expect(
        equal(
          snapshot.tree.filter((n) => n.startsWith('Database actions for ')),
          names.map((n) => 'Database actions for ' + n),
        ) &&
          equal(
            snapshot.tree.filter((n) => n.startsWith('›  testdb')),
            names.map((n) => '›  ' + n + (n === 'testdb' ? '' : ' (testdb)')),
          ),
        'wrong attached database order or display names at ' + step,
      );
    }
    roots('registered', 'testdb');
    rename('Database actions for testdb', 'testdb_renamed');
    roots('renamed', 'testdb_renamed');
    frame('before.png');
    quit();
    launch([]);
    roots('restored', 'testdb_renamed');
    frame();
    remove('Database actions for testdb_renamed');
    roots('removed');
    for (const name of ['testdb_1', 'testdb_2']) {
      click('Database actions for ' + name);
      const nested = state('nested', children);
      expect(
        nested.menu.includes('Copy database name') &&
          !nested.menu.includes('Remove from workspace'),
        'inherited database offered direct removal',
      );
      key('Escape');
    }
    query(
      'SELECT a.value, b.value AS second FROM testdb_1.main.testview a CROSS JOIN testdb_2.main.testview b',
      ['value', 'second'],
      [['1', '1']],
      ['INTEGER', 'INTEGER'],
    );
    frame('survivors.png');
    quit();
    return finish(
      'The renamed top-level database and both nested attachments survived a restart. Only the top-level attachment could be removed directly.',
      'The nested databases both returned 1 after removal of testdb_renamed. All three original hashes were preserved.',
    );
  }
  if (id === '452c945734322634') {
    fixtures({ 'test.xlsx': sheets['test.xlsx'] });
    const names = ['Employees', 'Products'];
    const both = names.map((n) => sourceEntry(path('test.xlsx'), 'test_' + n, n, 'test'));
    const headers = ['A1', 'B1', 'C1'];
    const employees = table(
      headers,
      ['DOUBLE', 'VARCHAR', 'VARCHAR'],
      [
        ['1.0', 'Alice', 'Engineering'],
        ['2.0', 'Bob', 'Marketing'],
        ['3.0', 'Charlie', 'Sales'],
      ],
    );
    const products = table(
      headers,
      ['VARCHAR', 'DOUBLE', 'DOUBLE'],
      [
        ['Widget', '19.99', '42.0'],
        ['Gadget', '24.99', '27.0'],
        ['Doohickey', '14.99', '15.0'],
      ],
    );
    for (const repeat of [false, true]) {
      if (repeat) launch([]);
      else {
        launch();
        add('test.xlsx');
      }
      expand('test');
      const e = state(repeat ? 'restored' : 'expanded', both);
      onlyFiles(e, names);
      presents(e, 'Workbook actions for test');
      open('Employees', employees, 'test_Employees');
      open('Products', products, 'test_Products');
      frame(repeat ? 'reopened.png' : 'frame.png');
      if (!repeat) quit();
    }
    remove('Workbook actions for test', true);
    onlyFiles(state('removed', []), []);
    query(
      "SELECT count(*) AS remaining FROM duckdb_views() WHERE NOT internal AND database_name='pondpilot'",
      ['remaining'],
      [['0']],
      ['BIGINT'],
    );
    quit();
    return finish(
      'Employees and Products each returned the expected three headerless SheetJS records before and after restart. EmptySheet had no data view.',
      'Removing test.xlsx left no sheet registration or managed view, and the workbook retained the original SheetJS hash.',
    );
  }
  if (id === '60510dc148a371df') {
    const a = 'test1.csv',
      pair = ['select_two_files/test2.csv', 'select_two_files/test3.csv'];
    const folder = 'test_dir',
      inside = ['test_dir_file1', 'test_dir_file2'];
    const contents = {
      [a]: 'id,name\n1,test1\n2,test2',
      [pair[0]]: 'col\ntest2',
      [pair[1]]: 'col\ntest3',
    };
    for (const name of inside) contents[folder + '/' + name + '.csv'] = 'col\n' + name;
    fixtures(contents);
    launch();
    add(a);
    open(
      'test1',
      table(
        ['id', 'name'],
        ['BIGINT', 'VARCHAR'],
        [
          ['1', 'test1'],
          ['2', 'test2'],
        ],
      ),
    );
    choose(['test2.csv', 'test3.csv']);
    const readSurvivors = () => {
      for (const name of ['test2', 'test3']) open(name, strings('col', name));
    };
    readSurvivors();
    add(folder, true);
    click('›   test_dir');
    for (const name of inside) open(name, strings('col', name));
    const remaining = pair.map((file, i) => sourceEntry(path(file), 'test' + (i + 2)));
    const all = [
      ...files([a]),
      ...remaining,
      ...inside.map((n) => sourceEntry(path(folder + '/' + n + '.csv'), n, '', '', path(folder))),
    ];
    onlyFiles(state('registered', all, [path(folder)]), [...inside, 'test1', 'test2', 'test3']);
    frame();
    quit();
    const kept = Object.fromEntries(pair.map((n) => [n, begin[n]]));
    require(equal(take('changed').inputs, kept), 'unexpected external removals');
    launch([], kept);
    readSurvivors();
    query(
      "SELECT view_name FROM duckdb_views() WHERE NOT internal AND database_name='pondpilot' ORDER BY 1",
      ['view_name'],
      [['test2'], ['test3']],
      ['VARCHAR'],
    );
    const restored = state('restored');
    leaves(restored, ['test2', 'test3']);
    expect(restored.errors.length > 0, 'removed source was not flagged');
    frame('reopened.png');
    quit(kept);
    return finish(
      'One file, a pair selected together and a two-file directory produced five distinct previews. Restart followed external removal of test1 and the directory.',
      'Only test2 and test3 remained live in the catalog and each returned its own original value. Missing inputs were marked unavailable.',
    );
  }
  if (wide.includes(id)) {
    const many = id === wide[1],
      name = many ? 'multiple_large_lines' : 'large_line';
    const filename = name + '.csv';
    const prefix = many ? ['a', 'b', 'c'] : ['x', 'small data'];
    const size = many ? [1500000, 1500000, 1500000] : [3200000, 10];
    const labels = ['First large row', 'Second large row', 'Third large row'];
    const headers = many ? ['id', 'description', 'data'] : ['id', 'data'];
    const lines = prefix.map((p, i) => [
      String(i + 1),
      ...(many ? [labels[i]] : []),
      i === 1 && !many ? p : p.repeat(size[i]),
    ]);
    const contents =
      headers.join(',') +
      '\n' +
      lines.map(([n, ...strings]) => n + ",'" + strings.join("','") + "'\n").join('');
    fixtures({ [filename]: contents });
    launch();
    add(filename);
    click('Actions for ' + name);
    click('Open in tab');
    const preview = state('preview', files([filename]));
    onlyFiles(preview, [name]);
    expect(
      preview.name === name &&
        equal(preview.columns, headers) &&
        preview.total === lines.length &&
        preview.cells.length === lines.length,
      'large CSV preview shape changed',
    );
    for (const [i, cells] of preview.cells.entries()) {
      const row = lines[i];
      expect(equal(cells.slice(0, -1), row.slice(0, -1)), 'wrong displayed large-row identity');
      const value = cells.at(-1);
      expect(
        size[i] > 1000
          ? value.length >= 2 &&
              value.endsWith('…') &&
              value.slice(0, -1) === prefix[i].repeat(value.length - 1)
          : value === prefix[i],
        'missing shortened prefix or cross-row value leakage',
      );
    }
    frame();
    const sql =
      'SELECT ' +
      (many ? 'id, description, ' : 'id, ') +
      'length(data) AS n, left(data,10) AS prefix, right(data,10) AS suffix FROM pondpilot.main.' +
      name +
      ' ORDER BY id';
    query(
      sql,
      [...headers.slice(0, -1), 'n', 'prefix', 'suffix'],
      lines.map((row) => [
        ...row.slice(0, -1),
        String(row.at(-1).length),
        row.at(-1).slice(0, 10),
        row.at(-1).slice(-10),
      ]),
      ['BIGINT', ...(many ? ['VARCHAR'] : []), 'BIGINT', 'VARCHAR', 'VARCHAR'],
    );
    frame('lengths.png');
    quit();
    return finish(
      'The grid clipped each oversized value with an ellipsis. SQL verified lengths ' +
        size.join(', ') +
        ' and both ends of each value.',
      'Every row stayed addressable and the CSV retained SHA-256 ' + begin[filename].sha256 + '.',
    );
  }
  if (id === '542aa85095c77aa6') {
    const name = 'bug-118-test',
      file = name + '.csv',
      input = 'id,name\n1,Alice\n2,Bob';
    const next = 'id,name,department\n1,Alice,Engineering\n2,Bob,Marketing\n3,Charlie,Sales';
    const before = table(
      ['id', 'name'],
      ['BIGINT', 'VARCHAR'],
      [
        ['1', 'Alice'],
        ['2', 'Bob'],
      ],
    );
    const after = table(
      ['id', 'name', 'department'],
      ['BIGINT', 'VARCHAR', 'VARCHAR'],
      [
        ['3', 'Charlie', 'Sales'],
        ['2', 'Bob', 'Marketing'],
        ['1', 'Alice', 'Engineering'],
      ],
    );
    fixtures({ [file]: input });
    launch();
    add(file);
    const first = open(name, before);
    point('↕');
    const sorted = state('sorted', files([file]));
    expect(equal(sorted.order, [2]) && first.tab.id === sorted.id, 'incorrect initial sort');
    grid(name, before);
    frame('ascending.png');
    const replacement = { [file]: text(next) };
    require(equal(take('changed').inputs, replacement), 'wrong external replacement');
    point('↑');
    const refreshed = state('sorted');
    expect(
      equal(refreshed.order, [-2]) && first.tab.id === refreshed.id,
      'sort was lost on replacement',
    );
    const updated = grid(name, after);
    expect(updated.tab.id === first.tab.id, 'preview duplicated on schema refresh');
    frame();
    quit(replacement);
    return finish(
      'After a name sort, a file replacement and a second sort, the same preview exposed the new department column in Charlie, Bob, Alice order.',
      'One registration and tab survived, and the replacement CSV retained its full hash.',
    );
  }
  if (id === '20a3e337b38dfb27') {
    const inputs = {
      'startup_alpha.csv': 'id,label\n1,alpha\n2,beta',
      'startup_beta.csv': 'id,value\n1,10\n2,20',
      'startup_gamma.csv': 'id,enabled\n1,true\n2,false',
      'startup_database.duckdb': null,
    };
    const names = Object.keys(inputs),
      ref = '"startup_database"."main"."startup_table"';
    fixtures(inputs);
    launch([...names, 'Start.sql']);
    const start = state('registered', files(names));
    presents(start, 'Database actions for startup_database');
    quit();
    launch([]);
    open(
      'startup_alpha',
      table(
        ['id', 'label'],
        ['BIGINT', 'VARCHAR'],
        [
          ['1', 'alpha'],
          ['2', 'beta'],
        ],
      ),
    );
    frame('first.png');
    expand('startup_database');
    const e = state('ready');
    leaves(e, ['startup_alpha', 'startup_beta', 'startup_gamma', 'startup_table']);
    presents(e, '⌄  main', 'Diagram of main');
    open(
      'startup_table',
      table(['id', 'description'], ['INTEGER', 'VARCHAR'], [['1', 'restored']]),
      'startup_table',
      ref,
    );
    click('Go to anything');
    edit('Search or go to…', 'startup_table');
    expect(
      state('found').result === 'startup_table, startup_database.main',
      'Spotlight omitted the qualified table',
    );
    frame('found.png');
    key('Escape');
    click('Go to anything');
    click('New Comparison, Ctrl Alt C');
    const labels = ['startup_database.main.startup_table', 'pondpilot.main.startup_alpha'];
    for (const label of labels) {
      click('Select a file or table');
      edit('Search files, tables and open scripts', label.split('.').at(-1));
      click(label);
    }
    const selected = state('picked');
    expect(
      equal(selected.bindings, [ref, qualified('startup_alpha')]) &&
        equal(selected.buttons, labels),
      'comparison source qualifiers changed',
    );
    frame();
    quit();
    return finish(
      'The first post-restart action opened startup_alpha and returned alpha and beta. The attached table returned restored and appeared in Spotlight.',
      'Both comparison sources retained their qualified bindings and the original four registrations were unchanged.',
    );
  }
  if (trees.includes(id)) {
    const brief = id === 'duck.rename';
    const inputs = {};
    const roots = ['csv', 'json', 'xlsx', 'parquet'];
    const nested = ['csv', 'json', 'parquet', 'xlsx'];
    const data = { csv: 'data1', json: 'data2', xlsx: 'dataXLSX1', parquet: 'data3' };
    const fixture = {
      csv: 'col\ndata1',
      json: '{"col": "data2"}',
      xlsx: sheets['a.xlsx'],
      parquet: null,
    };
    function alias(i, renamed) {
      return (i === 0 ? 'a' : 'a_' + i) + (renamed ? '_renamed' : '');
    }
    const qualifiedRows = [];
    const addLevel = (prefix, kinds) => {
      for (const ext of kinds) {
        const index = qualifiedRows.length,
          file = prefix + 'a.' + ext;
        inputs[file] = index === 4 && brief ? 'col\nnested' : fixture[ext];
        qualifiedRows.push({
          index,
          ext,
          file,
          dir: prefix,
          value: index === 4 && brief ? 'nested' : data[ext],
        });
      }
    };
    addLevel('', roots);
    if (brief) addLevel('dir-a/', ['csv']);
    else {
      addLevel('dir-a/dir-b/', nested);
      addLevel('dir-a/', nested);
    }
    const folder = path('dir-a');
    const expected = (n) => {
      const renamed = (i) => i < n;
      return qualifiedRows.map(({ file, ext, dir, index }) => {
        const name = alias(index, renamed(index));
        const sheet = ext === 'xlsx';
        return sourceEntry(
          path(file),
          name + (sheet ? '_testSheet' : ''),
          sheet ? 'testSheet' : '',
          sheet ? name : '',
          dir ? folder : '',
        );
      });
    };
    fixtures(inputs);
    if (!brief)
      require(equal(begin['a.parquet'], begin['dir-a/a.parquet']) &&
        equal(
          begin['a.parquet'],
          begin['dir-a/dir-b/a.parquet'],
        ), 'wrong repeated Parquet fixture');
    launch([...roots.map((ext) => 'a.' + ext), 'Start.sql']);
    add('dir-a', true);
    function inspect(step, n) {
      fullExplorer();
      const sources = expected(n);
      const display = (i) => (i === 0 && !n ? 'a' : alias(i, i < n) + ' (a)');
      const visible = (depth) => qualifiedRows.filter((r) => r.dir.split('/').length - 1 <= depth);
      const snapshot = (e, depth, expanded) => {
        presents(e, '›  Queries');
        const items = visible(depth);
        const books = items
          .filter((r) => r.ext === 'xlsx')
          .map((r) => display(r.index))
          .sort();
        const actual = e.tree
          .filter((s) => s.startsWith('Workbook actions for '))
          .map((s) => s.slice('Workbook actions for '.length))
          .sort();
        expect(equal(books, actual), 'wrong workbook aliases at ' + e.step);
        leaves(
          e,
          items
            .filter((r) => expanded || r.ext !== 'xlsx')
            .map((r) => (r.ext === 'xlsx' ? 'testSheet' : display(r.index))),
        );
        presents(e, (depth ? '⌄' : '›') + '   dir-a');
        if (depth && !brief) presents(e, (depth === 2 ? '⌄' : '›') + '   dir-b');
        if (!depth)
          expect(
            !e.tree.some((s) => s.endsWith('   dir-b')),
            'collapsed parent exposed nested directory',
          );
        if (expanded) {
          require(Array.isArray(e.rows) &&
            Number.isSafeInteger(e.bottom) &&
            e.bottom > 0 &&
            e.bottom <
              (platform === 'linux-x11'
                ? 860
                : 1440), 'missing rendered explorer rows or viewport');
          const rows = ['⌄   dir-a'];
          if (!brief) rows.push('⌄   dir-b');
          for (const dir of ['dir-a/dir-b/', 'dir-a/', '']) {
            const sorted = items
              .filter((r) => r.dir === dir)
              .sort((a, b) => (display(a.index) < display(b.index) ? -1 : 1));
            for (const { index, ext } of sorted) {
              if (ext === 'xlsx') {
                rows.push('Workbook actions for ' + display(index), 'Toggle columns for testSheet');
              } else rows.push('Toggle columns for ' + display(index));
            }
          }
          expect(
            equal(
              e.rows.map((r) => r.label),
              rows,
            ),
            'unexpected visible tree order at ' + e.step,
          );
          let prior = 0;
          for (const {
            box: [x, y, w, h],
          } of e.rows) {
            expect(
              [x, y, w, h].every(Number.isSafeInteger) &&
                x >= 0 &&
                y >= prior &&
                w > 0 &&
                h > 0 &&
                y + h <= e.bottom,
              'hidden or overlapping tree rows at ' + e.step,
            );
            prior = y + h;
          }
        }
      };
      snapshot(state(step + '-closed', sources, [folder]), 0, false);
      click('›   dir-a');
      if (!brief) {
        snapshot(state(step + '-first'), 1, false);
        click('›   dir-b');
      }
      const books = sources
        .filter((s) => s.sheet)
        .map((s) => s.workbook)
        .sort();
      for (const book of books) expand(book + ' (a)');
      snapshot(state(step), 2, true);
      frame(step === 'restored' ? 'frame.png' : step + '.png');
      const pairs = sources
        .map((s, i) => [s.alias, qualifiedRows[i].value])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const sql =
        pairs
          .map(([name]) => "SELECT '" + name + "' AS source, * FROM " + qualified(name))
          .join(' UNION ALL ') + ' ORDER BY 1';
      query(sql, ['source', 'col'], pairs, ['VARCHAR', 'VARCHAR']);
    }
    inspect('added', 0);
    quit();
    launch([]);
    inspect('restored', 0);
    if (id !== 'duck.tree') {
      fullExplorer();
      for (let i = 0; i < 4; i++) {
        const button =
          (roots[i] === 'xlsx' ? 'Workbook actions for ' : 'Actions for ') +
          alias(i, false) +
          (i ? ' (a)' : '');
        rename(button, alias(i, true));
      }
      state('renamed', expected(4));
      quit();
      launch([]);
      inspect('reopened', 4);
    }
    quit();
    return finish(
      'Expanded the restored directory and workbook hierarchy with ' +
        qualifiedRows.length +
        ' stable source identities. Every qualified reference returned its expected file value.',
      (id === 'duck.tree'
        ? 'The two directory levels retained their suffix ranges.'
        : 'All four root aliases gained _renamed. Original labels and nested aliases survived another launch.') +
        ' Input paths and byte hashes were unchanged.',
    );
  }
  if (attached.includes(id)) {
    const file = id === 'duck.file-view',
      book = id === 'duck.spreadsheet',
      name = file ? 'West "net"' : 'West.net';
    const entries = { 'external.duckdb': null };
    if (!book) entries[name + '.csv'] = 'n\n7\n';
    if (!file) entries['Sales.xlsx'] = sheets['Sales.xlsx'];
    fixtures(entries);
    const external = files(['external.duckdb']);
    const csvFile = book ? [] : files([name + '.csv']);
    const sheetNames = ['West "net"', 'East "gross"'];
    const registered = (base) => [
      ...external,
      ...csvFile,
      ...sheetNames.map((n) => sourceEntry(path('Sales.xlsx'), base + '_' + n, n, base)),
    ];
    launch(['external.duckdb', 'Start.sql']);
    const opener = take('click').target;
    require(['pondpilot.main  ▾', 'Session database and schema pondpilot.main'].includes(
      opener,
    ), 'unexpected default catalog control ' + opener);
    click('external.main');
    const selected = state('default', external);
    expect(
      selected.catalog === 'external' && Number.isSafeInteger(selected.tab),
      'wrong default catalog',
    );
    function copied(leaf, alias, header, value, type) {
      const ref = qualified(alias);
      click('Actions for ' + leaf);
      copy('Copy qualified name', ref);
      click('Start.sql');
      query(
        'SELECT current_database() AS catalog, * FROM ' + ref,
        ['catalog', header],
        [['external', value]],
        ['VARCHAR', type],
      );
    }
    function catalogViews(names) {
      query(
        "SELECT database_name, schema_name, view_name FROM duckdb_views() WHERE NOT internal AND database_name <> 'temp' ORDER BY 1,2,3",
        ['database_name', 'schema_name', 'view_name'],
        names.map((n) => ['pondpilot', 'main', n]),
        ['VARCHAR', 'VARCHAR', 'VARCHAR'],
      );
    }
    if (!book) {
      add(name + '.csv');
      presents(state('file', [...external, ...csvFile]), 'Toggle columns for ' + name);
      copied(name, name, 'n', '7', 'BIGINT');
      if (file) {
        const next = 'Prices "Q1"',
          shown = next + ' (' + name + ')';
        rename('Actions for ' + name, next);
        presents(
          state('renamed', [...external, sourceEntry(path(name + '.csv'), next)]),
          'Toggle columns for ' + shown,
        );
        copied(shown, next, 'n', '7', 'BIGINT');
        catalogViews([next]);
        frame();
        remove('Actions for ' + shown);
      }
    }
    if (!file) {
      add('Sales.xlsx');
      expand('Sales');
      const e = state('sheets', registered('Sales'));
      presents(
        e,
        'Workbook actions for Sales',
        'Toggle columns for West "net"',
        'Toggle columns for East "gross"',
      );
      for (const [i, sheet] of sheetNames.slice(0, book ? 2 : 1).entries()) {
        const value = i ? '29.0' : '17.0',
          alias = 'Sales_' + sheet;
        open(sheet, table(['A1'], ['DOUBLE'], [[value]]), alias);
        copied(sheet, alias, 'A1', value, 'DOUBLE');
      }
      frame();
      if (book) {
        rename('Workbook actions for Sales', 'Q1');
        presents(state('renamed', registered('Q1')), 'Workbook actions for Q1 (Sales)');
        for (const [i, sheet] of sheetNames.entries())
          copied(sheet, 'Q1_' + sheet, 'A1', i ? '29.0' : '17.0', 'DOUBLE');
        catalogViews(sheetNames.map((name) => 'Q1_' + name).sort());
        remove('Workbook actions for Q1 (Sales)', true);
      }
    }
    if (file || book) {
      leaves(state('removed', external), []);
      click('Start.sql');
      query(
        "SELECT current_database() AS catalog, n, (SELECT count(*) FROM duckdb_views() WHERE NOT internal AND database_name IN ('pondpilot', 'external', 'memory')) AS views FROM external.main." +
          quote('West "net"'),
        ['catalog', 'n', 'views'],
        [['external', '91', '0']],
        ['VARCHAR', 'INTEGER', 'BIGINT'],
      );
      frame('removed.png');
    } else {
      click('Start.sql');
      query(
        'SELECT current_database() AS catalog, a.n, b.A1 FROM ' +
          qualified('West.net') +
          ' a CROSS JOIN ' +
          qualified('Sales_West "net"') +
          ' b',
        ['catalog', 'n', 'A1'],
        [['external', '7', '17.0']],
        ['VARCHAR', 'BIGINT', 'DOUBLE'],
      );
      frame('joined.png');
    }
    quit();
    return finish(
      'Copied and executed fully quoted pondpilot.main references with external as the active catalog. ' +
        (book
          ? 'Both workbook sheets returned 17 and 29 under the original and renamed aliases.'
          : file
            ? 'The file returned 7 under both quoted names.'
            : 'The joined file and worksheet returned 7 and 17.'),
      (file || book
        ? 'Removal left zero managed views and the same-named external table returned 91. '
        : 'All registered bindings survived the catalog change. ') +
        'Original input byte hashes were unchanged.',
    );
  }
  if (id === '85cb993828438041') {
    const folder = 'all',
      owner = path(folder);
    const watched = ignored.map((d) => 'all/' + d + '/hidden.csv');
    const files = { 'all/note.txt': 'not data' };
    for (const file of watched) files[file] = 'id\n999\n';
    const list = [];
    for (const ext of extensions) {
      const name = 'in_' + ext,
        file = folder + '/' + name + '.' + ext;
      files[file] = knownInput(ext);
      if (ext === 'xlsx')
        for (const sheet of ['Sales', 'Other'])
          list.push(sourceEntry(path(file), name + '_' + sheet, sheet, name, owner));
      else list.push(sourceEntry(path(file), name, '', '', owner));
    }
    fixtures(files);
    launch();
    let first;
    for (const repeat of [false, true]) {
      add(folder, true);
      fullExplorer();
      if (!repeat) {
        click('›   all');
        expand('in_xlsx');
      }
      const current = state(repeat ? 'repeated' : 'registered', list, [owner]);
      presents(
        current,
        '›  Queries',
        '⌄   all',
        'Workbook actions for in_xlsx',
        'Database actions for in_db',
        'Database actions for in_duckdb',
      );
      leaves(current, [
        ...extensions
          .filter((ext) => !['db', 'duckdb', 'xlsx'].includes(ext))
          .map((ext) => 'in_' + ext),
        'Sales',
        'Other',
      ]);
      first ??= current.sources;
      expect(equal(current.sources, first), 'repeat import changed source identities');
      frame(repeat ? 'second.png' : 'frame.png');
      const statements = [];
      for (const ext of [...extensions].sort()) {
        let relation = ['db', 'duckdb'].includes(ext)
          ? 'in_' + ext + '.main.t'
          : 'pondpilot.main.in_' + ext;
        if (ext === 'xlsx') {
          statements.push("SELECT 'Other' AS ext, count(*) AS n FROM " + relation + '_Other');
          relation += '_Sales';
        }
        statements.push("SELECT '" + ext + "' AS ext, count(*) AS n FROM " + relation);
      }
      query(
        statements.join(' UNION ALL ') + ' ORDER BY 1',
        ['ext', 'n'],
        [
          ['Other', '1'],
          ...[...extensions].sort().map((ext) => [ext, String(dataFor(ext).rows.length)]),
        ],
        ['VARCHAR', 'BIGINT'],
      );
    }
    noAccess(state('audited'), [...watched, ...ignored.map((d) => 'all/' + d), 'all/note.txt']);
    quit();
    return finish(
      'Both recursive imports exposed all thirteen supported extensions, including two spreadsheet views. Queries counted every dataset on both passes.',
      'Fourteen stable registrations remained. Inotify saw no opens or reads in the ignored subtrees or unsupported file, and all hashes were unchanged.',
    );
  }
  throw new Error('Missing installed source procedure ' + id);
}
