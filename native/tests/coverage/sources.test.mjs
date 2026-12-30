import assert from 'node:assert/strict';
import test from 'node:test';
import { matrix } from './matrix.mjs';
import { sha256, tsv } from './source.mjs';
import { sourceIds, verifySourceTrace } from './sources.mjs';

test('each local import and explorer procedure has one installed case', () => {
  const fields = 'state fixture steps expected effects regression';
  const controls = tsv('native/tests/coverage/controls.tsv', 'id task source ' + fields);
  const duck = tsv('native/tests/coverage/duckdb.tsv', 'id task source ' + fields);
  const web = tsv('native/tests/web-cases.tsv', 'id task source digest behavior origin ' + fields);
  // The clipboard, drag-and-drop and ReadStat availability suites exercise
  // the host integration separately from importing the individual formats.
  const separate = new Set([
    'tests/integration/datasource-wizard/clipboard-import.spec.ts',
    'tests/integration/file-explorer/drag-drop.spec.ts',
    'duck.readstat',
    'duck.readstat-unavailable',
  ]);
  const rows = [...controls, ...matrix(), ...web, ...duck].filter(
    (row) => row.task === '6' && !separate.has(row.id) && !separate.has(row.source),
  );
  assert.equal(rows.length, 85);
  assert.equal(new Set(sourceIds).size, sourceIds.length);
  assert.deepEqual(sourceIds.toSorted(), rows.map((row) => row.id).sort());
});

// Synthetic observations for the host validator only. The installed runner
// supplies actual screenshots, binary identity and live clipboard contents.
const binary = sha256('unit binary');
const digest = (text) => ({ bytes: Buffer.byteLength(text), sha256: sha256(text) });

function trace(id, name, content, alias) {
  const cwd = '/private/x11-sources';
  const path = cwd + '/inputs/' + id + '/' + name;
  const source = { path, alias, sheet: '', workbook: '', folder: '', identity: '' };
  const inputs = name ? { [name]: digest(content) } : {};
  const events = [];
  const assets = new Map();
  let pid = 0;
  function emit(event, fields) {
    events.push({ event, ns: events.length + 1, ...structuredClone(fields) });
  }
  const click = (target) => emit('click', { target });
  const edit = (field, text) => emit('edit', { field, text });
  function launch(beforeAdd, choose) {
    const files = pid ? [] : ['Start.sql'];
    pid++;
    emit('launch', {
      cwd,
      pid,
      binary,
      owner: sha256('owner ' + pid),
      lock: true,
      os: 'Linux unit',
      arch: 'x86_64',
      cpu: 'unit',
      display: 'x11',
      driver: 'libvulkan_lvp.so',
      arguments: files.map((name) => cwd + '/' + name),
      files,
      inputs,
    });
    if (pid === 1 && name) {
      beforeAdd?.();
      click('Add data source');
      click('Add files');
      if (choose) choose();
      else {
        edit('File or folder path', path);
        click('Open');
      }
    }
  }
  function frame(name) {
    assets.set(name, Buffer.from(name));
    emit('frame', { name, sha256: sha256(assets.get(name)) });
  }
  function query(id, sql, fields) {
    click('Create new query');
    edit('SQL editor', sql);
    click('Run all');
    emit('query', { tab: { id, kind: 'script' }, sql, error: null, ...fields });
  }
  function quit(sources) {
    emit('quit', {
      pid,
      exit: 0,
      lock: false,
      owner: false,
      database: sha256('db'),
      workspace: sha256('workspace'),
      inputs,
      folders: [],
      sources,
    });
  }
  const check = () => verifySourceTrace(id, events, 'linux-x11', binary, assets).result;
  return { events, assets, source, inputs, launch, emit, click, frame, query, quit, check };
}

function database() {
  const run = trace('database.temp', 'temp.duckdb', 'initial database', 'temp_1');
  const ref = '"temp_1"."main"."test_view"';
  run.launch();
  run.click('›  temp_1 (temp)');
  run.emit('state', {
    step: 'expanded',
    tab: { id: 1 },
    sources: [run.source],
    folders: [],
    tree: [
      '⌄  temp_1 (temp)',
      'Database actions for temp_1',
      '⌄  main',
      'Diagram of main',
      'Toggle columns for test_view',
    ],
  });
  run.click('Actions for test_view');
  run.click('Copy full name');
  run.emit('clipboard', { text: ref });
  run.query(2, 'SELECT * FROM ' + ref, {
    headers: ['value'],
    types: ['INTEGER'],
    rows: [['1']],
    total: 1,
  });
  run.frame('frame.png');
  run.quit([run.source]);
  return run;
}

function csv() {
  const rows = Array.from({ length: 205 }, (_, i) => [String(i), String(2 * i)]);
  const headers = ['id', 'amount'];
  const table = [headers, ...rows];
  const source = table.map((row) => row.join(',')).join('\n') + '\n';
  const run = trace('file.csv', 'in_csv.csv', source, 'in_csv');
  for (const index of [1, 2]) {
    run.launch();
    run.emit('state', {
      step: index === 1 ? 'registered' : 'restored',
      sources: [run.source],
      folders: [],
      tree: ['Toggle columns for in_csv'],
    });
    run.click('Actions for in_csv');
    run.click('Open in tab');
    run.click('Copy table');
    const file = 'grid-' + index + '.tsv';
    const data = Buffer.from(table.map((row) => row.join('\t')).join('\n'));
    run.assets.set(file, data);
    run.emit('grid', {
      file,
      sha256: sha256(data),
      leaf: 'in_csv',
      grid: 'Result grid. 1-100 out of 205 rows. 2 columns.',
      tab: { kind: 'file', name: 'in_csv', binding: 'in_csv', object: '', id: 3 },
      headers,
      types: ['BIGINT', 'BIGINT'],
      rows: rows.slice(0, 40),
      total: 205,
    });
    run.frame(index === 1 ? 'frame.png' : 'reopened.png');
    if (index === 1) run.quit([run.source]);
  }
  const path = run.source.path;
  const sql = "SELECT size AS bytes FROM read_blob('" + path + "')";
  run.query(4, sql, {
    headers: ['bytes'],
    types: ['BIGINT'],
    rows: [[String(Buffer.byteLength(source))]],
    total: 1,
  });
  run.click('Actions for in_csv');
  run.click('Remove…');
  run.click('Remove');
  run.query(5, sql, {
    error: 'Line 1, statement 1\nPermission Error: Cannot access file "' + path + '"',
    headers: [],
    types: [],
    rows: [],
    total: 0,
  });
  run.emit('state', {
    step: 'removed',
    folders: [],
    sources: [],
    tree: [],
    watch: { paths: [path], events: [] },
    handles: [],
  });
  run.frame('revoked.png');
  run.quit([]);
  return run;
}

function failed(run, match) {
  const result = run.check();
  assert.equal(result.status, 'failed');
  assert.match(result.reason, match);
}

test('source validator follows a quoted database alias into a separate script', () => {
  const run = database();
  assert.equal(run.check().status, 'passed');
  run.events.find((e) => e.event === 'clipboard').text = 'temp.main.test_view';
  failed(run, /wrong clipboard text/);
});

test('source validator checks the entire ordered clipboard grid beyond the saved preview', () => {
  const run = csv();
  assert.equal(run.check().status, 'passed');
  const file = 'grid-2.tsv';
  const lines = run.assets.get(file).toString().split('\n');
  [lines[201], lines[202]] = [lines[202], lines[201]];
  const reordered = Buffer.from(lines.join('\n'));
  run.assets.set(file, reordered);
  assert.throws(run.check, /changed capture grid-2.tsv/);
  run.events.find((e) => e.file === file).sha256 = sha256(reordered);
  failed(run, /wrong result, types or ordered rows/);
});

test('source validator rejects stale registration, changed inputs and type drift', () => {
  const run = csv();
  run.events.find((e) => e.step === 'restored').sources[0].alias = 'in_csv_1';
  failed(run, /saved source identity changed/);
  const typed = csv();
  typed.events.find((e) => e.event === 'grid').types[1] = 'DOUBLE';
  failed(typed, /wrong result, types or ordered rows/);
  const changed = csv();
  changed.events.at(-1).inputs['in_csv.csv'] = digest('overwritten');
  failed(changed, /input changed before exit/);
  changed.events[0].inputs['in_csv.csv'] = digest('wrong fixture');
  assert.throws(changed.check, /wrong original fixture/);
});

test('source removal requires a fresh denial, no open or read and no retained file handle', () => {
  const stale = csv();
  const [granted, denied] = stale.events.filter((e) => e.event === 'query');
  denied.tab.id = granted.tab.id;
  assert.throws(stale.check, /missing independent explicit query/);
  denied.tab.id++;
  denied.rows = granted.rows;
  failed(stale, /failed to reject a read/);
  const run = csv();
  const removed = run.events.find((e) => e.step === 'removed');
  removed.watch.events.push([run.source.path, 32]);
  failed(run, /unexpected access/);
  removed.watch.events = [];
  removed.handles.push(run.source.path);
  failed(run, /live descriptors/);
  removed.watch.paths = [];
  assert.throws(run.check, /missing watched files/);
});

test('source validator rejects mixed sessions, missing actions and unordered events', () => {
  for (const field of ['binary', 'display', 'owner']) {
    const run = csv();
    const second = run.events.find((e) => e.event === 'launch' && e.pid === 2);
    second[field] = { binary: sha256('other'), display: 'wayland', owner: run.events[0].owner }[
      field
    ];
    assert.throws(run.check, /changed installed process/);
  }
  const run = database();
  run.events.splice(1, 1);
  assert.throws(run.check, /expected Add data source/);
  run.events[1].ns = 1;
  assert.throws(run.check, /unordered interaction trace/);
});

test('source validator requires each capture and reports interruptions as failures', () => {
  const run = database();
  run.events.at(-1).event = 'interrupted';
  run.events.at(-1).reason = 'exit timeout';
  failed(run, /interrupted.*exit timeout/);
  run.assets.set('unexpected.png', Buffer.from('unexpected'));
  assert.throws(run.check, /unaccounted attachments/);
  run.assets.delete('frame.png');
  assert.throws(run.check, /missing primary capture/);
});

function pointer(run, target, key, actions = 1, event = 'pointer') {
  run.emit(event, {
    target,
    key,
    position: [45, 50],
    bounds: [30, 40, 30, 20],
    role: actions ? 'push button' : 'label',
    actions,
  });
}

function users(mode) {
  const contents = 'id,name,email\n1,John Doe,john@example.com\n2,Jane Smith,jane@example.com';
  const cases = { context: '150574dd11d90a09', alt: '32692bcd19c2c647', plain: 'a831049d52b7c4e9' };
  const run = trace(cases[mode], 'users.csv', contents, 'users');
  function state(step, columns, selected) {
    run.emit('state', {
      step,
      columns,
      selected,
      sources: [run.source],
      folders: [],
      tree: ['Local Files', 'Toggle columns for users'],
    });
  }
  run.launch();
  state('collapsed', []);
  if (mode === 'plain') {
    run.click('Start.sql');
    state('unselected', [], false);
    pointer(run, 'users', null);
    state('selected', [], true);
    run.frame('frame.png');
  } else {
    if (mode === 'context') {
      pointer(run, 'users', null, 1, 'context');
      run.frame('menu.png');
      run.click('Toggle columns');
    } else pointer(run, 'users', 'alt');
    state('expanded', ['Copy id, BIGINT', 'Copy name, VARCHAR', 'Copy email, VARCHAR']);
    run.frame('frame.png');
    if (mode === 'alt') {
      pointer(run, 'users', 'alt');
      state('collapsed', []);
      run.frame('closed.png');
    }
  }
  run.quit([run.source]);
  return run;
}

test('the context menu must originate on the file row and offer Toggle columns', () => {
  const run = users('context');
  assert.equal(run.check().status, 'passed');
  const event = run.events.find((e) => e.event === 'context');
  event.actions = 0;
  failed(run, /wrong context menu target/);
  event.actions = 1;
  event.event = 'pointer';
  assert.throws(run.check, /expected context/);
  event.event = 'context';
  run.events.find((e) => e.target === 'Toggle columns').target = 'Open in tab';
  assert.throws(run.check, /expected Toggle columns/);
});

test('column gestures distinguish Alt-click, a plain click and a click outside the row', () => {
  const alt = users('alt');
  assert.equal(alt.check().status, 'passed');
  const clicks = alt.events.filter((e) => e.event === 'pointer');
  clicks[1].key = null;
  assert.throws(alt.check, /invalid pointer target/);
  clicks[1].key = 'alt';
  clicks[0].position[0] = 0;
  assert.throws(alt.check, /invalid pointer target/);
  const plain = users('plain');
  assert.equal(plain.check().status, 'passed');
  plain.events.find((e) => e.step === 'selected').columns.push('Copy email, VARCHAR');
  failed(plain, /plain click expanded columns/);
});

test('a web import must retain each projected type and just one source and leaf', () => {
  const run = users('alt');
  const expanded = run.events.find((e) => e.step === 'expanded');
  expanded.columns.reverse();
  failed(run, /wrong column order or metadata/);
  expanded.columns.reverse();
  expanded.sources.push(run.source);
  failed(run, /wrong aliases, path, folder or sheet ownership/);
  expanded.sources.pop();
  expanded.tree.push('Toggle columns for users');
  failed(run, /wrong visible leaves/);
});

test('the Local Files heading must be inert and appear exactly once after adding data', () => {
  const run = trace('560f6426f16b211e', 'data.csv', 'name,value\ntest1,1\ntest2,2', 'data');
  run.launch(() =>
    run.emit('state', {
      step: 'empty',
      sources: [],
      folders: [],
      tree: ['Open files…'],
    }),
  );
  const listed = {
    sources: [run.source],
    folders: [],
    tree: ['Local Files', 'Toggle columns for data'],
  };
  run.emit('state', { step: 'listed', ...listed });
  pointer(run, 'Local Files', null, 0);
  run.emit('state', { step: 'heading', ...listed });
  run.frame('frame.png');
  run.quit([run.source]);
  assert.equal(run.check().status, 'passed');
  const heading = run.events.find((e) => e.event === 'pointer');
  heading.actions = 1;
  failed(run, /actionable heading/);
  heading.actions = 0;
  run.events.find((e) => e.step === 'heading').tree.unshift('Local Files');
  failed(run, /incorrect section heading/);
});

test('accessible quick filters describe the four data categories on an empty workspace', () => {
  const run = trace('d67319c586d0ca96');
  const labels = ['Show all', 'Files', 'Local databases', 'Remote data sources'];
  const buttons = labels.map((name, i) => ({ name, role: 'button', selected: i === 0 }));
  run.launch();
  run.emit('state', { step: 'empty', sources: [], folders: [], tree: ['Open files…'], buttons });
  run.frame('frame.png');
  run.quit([]);
  assert.equal(run.check().status, 'passed');
  const db = run.events[1].buttons[2];
  db.name = 'DB';
  failed(run, /incorrect selected controls/);
  db.name = 'Local databases';
  db.selected = true;
  failed(run, /incorrect selected controls/);
});

test('creating a query and then a blank script clears selection, moves focus and leaves both drafts unexecuted', () => {
  const leaf = 'test_selection';
  const run = trace('0d1b7da89a2600c4', leaf + '.csv', 'col\ntest_value', leaf);
  const state = (step, fields) =>
    run.emit('state', {
      step,
      tree: ['Local Files', 'Toggle columns for ' + leaf],
      sources: [run.source],
      folders: [],
      buttons: [{ name: leaf, role: 'button', selected: step === 'selected' }],
      ...fields,
    });
  const scripts = [
    { id: 2, name: 'Start', sql: 'SELECT 99 AS unexecuted', headers: [], versions: [] },
  ];
  run.launch();
  state('registered');
  for (let i = 0; i < 2; i++) {
    pointer(run, leaf, null);
    run.click('Copy table');
    const file = 'grid-' + (i + 1) + '.tsv';
    const data = Buffer.from('col\ntest_value');
    run.assets.set(file, data);
    run.emit('grid', {
      file,
      sha256: sha256(data),
      leaf,
      grid: 'Result grid. 1-1 out of 1 row. 1 column.',
      tab: { kind: 'file', name: leaf, binding: leaf, object: '', id: 3 },
      headers: ['col'],
      types: ['VARCHAR'],
      rows: [['test_value']],
      total: 1,
    });
    state('selected');
    run.frame('selected-' + i + '.png');
    if (!i) {
      run.click('Actions for ' + leaf);
      run.click('Create a query');
    } else run.emit('key', { shortcut: 'ctrl+alt+n' });
    const sql = i ? '' : 'SELECT *\nFROM "pondpilot"."main"."test_selection"';
    scripts.push({
      id: 4 + i,
      name: i ? 'query' : leaf + '_query',
      sql,
      headers: [],
      versions: [],
    });
    state('new', {
      scripts,
      active: 4 + i,
      focus: 'SQL editor',
      text: sql,
      sidebar: scripts.map((d) => d.name + '.sql'),
    });
    run.frame(i ? 'created.png' : 'frame.png');
  }
  run.quit([run.source]);
  assert.equal(run.check().status, 'passed');
  const [draft, blank] = run.events.filter((e) => e.step === 'new');
  blank.buttons[0].selected = true;
  failed(run, /incorrect selected controls/);
  blank.buttons[0].selected = false;
  blank.text = draft.text;
  failed(run, /focus, text/);
  blank.text = '';
  draft.scripts[1].versions.push({ kind: 'run' });
  failed(run, /execution drift/);
});

test('filtering checks the GTK selection, distinct local and system roots and their child table', () => {
  const run = trace('375a4789068d78d6', 'test.csv', 'name,value\ntest1,1\ntest2,2', 'test');
  const { source, inputs } = run;
  inputs['data.json'] = digest('{"test": "data"}');
  inputs['test.duckdb'] = digest('sample table');
  const names = Object.keys(inputs);
  const sources = [
    source,
    { ...source, alias: 'data', path: source.path.replace('test.csv', 'data.json') },
    { ...source, alias: 'test_1', path: source.path.replace('test.csv', 'test.duckdb') },
  ];
  const files = ['Local Files', 'Toggle columns for data', 'Toggle columns for test'];
  const db = [
    '⌄  test_1 (test)',
    'Database actions for test_1',
    '⌄  main',
    'Diagram of main',
    'Toggle columns for sample',
    'Actions for sample',
  ];
  const system = ['›  pondpilot', 'Database actions for pondpilot'];
  function state(step, tree, filter) {
    const all = ['Show all', 'Files', 'Local databases', 'Remote data sources'];
    const buttons = all.slice(0, step === 'empty' ? 4 : 3).map((name) => ({
      name,
      role: 'button',
      selected: name === filter,
    }));
    run.emit('state', {
      step,
      sources: step === 'empty' ? [] : sources,
      folders: [],
      tree,
      buttons,
    });
  }
  run.launch(
    () => {
      state('empty', ['Open files…'], 'Show all');
      run.emit('portal', { pid: 3, backend: 'xdg-desktop-portal-gtk' });
    },
    () => {
      run.emit('chooser', { title: 'Add data files', names, selected: [...names], action: 'Open' });
      run.frame('chooser.png');
    },
  );
  state('registered', [...system, ...files, ...db], 'Show all');
  run.click('Files');
  run.emit('key', { shortcut: 'Escape' });
  state('files', files, 'Files');
  run.frame('files.png');
  run.click('Local databases');
  state('databases', [...system, ...db], 'Local databases');
  run.frame('frame.png');
  run.click('Show all');
  state('all', [...system, ...files, ...db], 'Show all');
  run.frame('all.png');
  run.query(9, 'SELECT id, value FROM test_1.main.sample', {
    headers: ['id', 'value'],
    types: ['INTEGER', 'VARCHAR'],
    rows: [['1', 'test']],
    total: 1,
  });
  run.quit(sources);
  assert.equal(run.check().status, 'passed');
  const filtered = run.events.find((event) => event.step === 'databases');
  filtered.tree.push('Database actions for test');
  failed(run, /wrong database roots/);
  filtered.tree.pop();
  filtered.tree = filtered.tree.filter((name) => name !== 'Toggle columns for sample');
  failed(run, /wrong visible leaves/);
  run.events.find((event) => event.event === 'chooser').selected.pop();
  assert.throws(run.check, /wrong GTK selection/);
});
