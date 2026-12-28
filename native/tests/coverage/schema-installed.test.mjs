import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { read, sha256 } from './source.mjs';
import { schemaIds, schemaInputs, verifySchemaTrace } from './schema-installed.mjs';

// These traces exercise the offline verifier. Only installed_schema.py can
// supply release observations from a running binary and its private display.
const binary = sha256('installed schema verifier fixture');
const cwd = '/private/x11-schema';
const driver = 'libvulkan_lvp.so';
const userId = 'b5b99c6ca15ee0cb';
const users = '"single_table"."main"."users"';
const initial = '"refresh_test"."main"."initial_table"';
const csv = '"pondpilot"."main"."sample_data"';
const csvText =
  'id,name,age,city\n1,Alice,25,New York\n2,Bob,30,San Francisco\n3,Charlie,35,Chicago\n';
const node = (name, description = '', flags = [], rect = [12, 10, 110, 28], role = 'button') => ({
  name,
  description,
  flags: ['ENABLED', ...flags],
  rect,
  role,
});
const readOnly = (id, n, at, selected = false, kind = 'Table') =>
  node(
    kind + ' ' + id + ', ' + n + (n === 1 ? ' column' : ' columns'),
    '',
    selected ? ['READ_ONLY', 'SELECTED'] : ['READ_ONLY'],
    [at, 260, 292, 53 + n * 25],
    'panel',
  );
const refresh = node('Refresh', 'Refresh schema, F5');
const retry = node('Retry', 'Retry schema refresh');
const busy = { ...node('Loading…', 'Refreshing schema'), flags: [] };
const warning = node(
  'Incomplete metadata · single_table · File unavailable. Relink to use this source.',
);
const blank = { table: '', column: '', target: '', referenced: '' };

function trace(id) {
  const events = [];
  const assets = new Map();
  const commands = schemaInputs([id])[id];
  const input = cwd + '/inputs/' + id;
  const files = commands[0].files;
  const paths = files.flatMap((name) =>
    ['north', 'south'].includes(name)
      ? [name + '/' + name + '_1.csv', name + '/' + name + '_2.csv']
      : [name],
  );
  const inputs = Object.fromEntries(
    paths.map((name) => [name, sha256(name === 'sample_data.csv' ? csvText : name)]),
  );
  const sources = paths
    .filter((name) => !name.endsWith('.sql'))
    .map((name) => ({
      path: input + '/' + name,
      alias: name.split('/').at(-1).split('.')[0],
      sheet: '',
    }));
  const state = {
    kind: 'schema',
    tab: 2,
    diagrams: [2],
    sources,
    config: {
      scope: '',
      objects: [],
      page: 0,
      link_page: 0,
      positions: [],
      locked: false,
      minimap: true,
      horizontal: false,
      zoom: 0,
      x: 0,
      y: 0,
      selected: blank,
    },
  };
  function emit(data, image) {
    const command = commands[events.length];
    const event = { event: command.op, command, ns: events.length + 1, ...structuredClone(data) };
    if (command.frame) {
      const bytes = image ?? Buffer.from('test ' + command.frame);
      assets.set(command.frame, bytes);
      event.frame = sha256(bytes);
    }
    events.push(event);
  }
  function view(cards, pending = false, links = 0) {
    const label = state.config.objects.length
      ? state.config.objects.length + ' selected objects'
      : state.config.scope || 'All sources';
    const count =
      cards.length +
      (cards.length === 1 ? ' table' : ' tables') +
      '   ·   ' +
      (links === 1 ? '1 link' : links + ' links');
    const selected = cards.find((card) => card.flags.includes('SELECTED'));
    const summary = selected
      ? state.config.selected.table.split('.').at(-1).slice(1, -1) +
        '   ·   ' +
        selected.name.split(', ')[1]
      : count;
    return [
      node(label + '  ↓', 'Change schema scope, ' + label + ', ' + count),
      node('↓  Vertical', 'Vertical layout', state.config.horizontal ? [] : ['SELECTED']),
      node('→  Horizontal', 'Horizontal layout', state.config.horizontal ? ['SELECTED'] : []),
      pending ? busy : refresh,
      node('100%', 'Return to 100 percent'),
      node('Map', 'Show minimap', ['CHECKED']),
      node('Lock'),
      node(
        'Schema diagram, ' + summary + '. Left and Right for tables',
        '',
        [],
        [80, 90, 940, 610],
        'panel',
      ),
      ...cards,
      node('Minimap. Drag to pan'),
    ];
  }
  emit({
    pid: 17,
    binary,
    cwd,
    driver,
    lock: true,
    owner: sha256('workspace owner'),
    previous: null,
    display: 'x11',
    os: 'Linux fixture',
    arch: 'x86_64',
    cpu: 'fixture',
    files,
    inputs,
  });
  function quit(pid = 17) {
    emit({
      pid,
      driver,
      exit: 0,
      lock: false,
      owner: false,
      state,
      closed: state,
      workspace: sha256('workspace'),
      database: sha256('database'),
      inputs,
    });
  }
  const verify = () => verifySchemaTrace(id, events, 'linux-x11', binary, new Map(assets)).result;
  return { emit, quit, state, events, assets, commands, input, inputs, view, verify };
}

function single() {
  const t = trace(userId);
  const { emit, state, view } = t;
  state.config.scope = 'single_table';
  emit(
    {
      actions: [node('Database actions for single_table'), node('View database schema')],
      state,
      view: view([readOnly(users, 4, 320)]),
    },
    cardRows('users'),
  );
  state.config.selected = { ...blank, table: users };
  state.config.zoom = 1;
  emit({
    actions: [
      node('Tables'),
      node(users, 'Find in diagram. Table · 4 columns'),
      node('users   ·   4 columns   ›', 'Inspect selection'),
      node('←  Diagram'),
    ],
    title: node(users),
    columns: [
      'id  INTEGER  Primary key  NOT NULL',
      'name  VARCHAR  NOT NULL',
      'email  VARCHAR  Unique  Nullable',
      'created_at  TIMESTAMP  Nullable',
    ].map((name, i) => node(name, 'Show column in diagram', [], [120, 140 + i * 40, 500, 28])),
    state,
    view: view([readOnly(users, 4, 320, true)]),
  });
  t.quit();
  return t;
}

function denied() {
  const t = trace('schema.denied');
  const { emit, state, view } = t;
  const cards = [readOnly(initial, 1, 130), readOnly(users, 4, 490)];
  emit({ actions: [node('◇  Schema')], state, view: view(cards) });
  emit({ file: 'single_table.duckdb', mode: 0, before: 420, readable: false });
  emit({
    actions: [refresh],
    state,
    view: [...view(cards.slice(0, 1)), warning, retry],
    readable: false,
    handles: ['refresh_test.duckdb'],
  });
  emit({ file: 'single_table.duckdb', mode: 420, before: 0, readable: true });
  emit({
    actions: [retry],
    state,
    view: view(cards),
    readable: true,
    handles: ['refresh_test.duckdb', 'single_table.duckdb'],
  });
  t.quit();
  return t;
}

function delayed() {
  const t = trace('schema.cancel');
  const { emit, state, view, inputs, input } = t;
  const path = input + '/slow';
  const cards = [readOnly(csv, 4, 240, false, 'File')];
  for (const name of ['buffer.csv', 'large_schema.duckdb']) inputs['slow/' + name] = sha256(name);
  emit({
    actions: [node('+   Add data'), node('Open by path'), node('Open')],
    pending: true,
    path,
    inputs,
    lease: 0,
  });
  emit({ actions: [node('◇  Schema')], pending: true, state, view: view(cards, true) });
  state.config.scope = input + '/sample_data.csv';
  emit({
    actions: [
      node('All sources  ↓', 'Change schema scope, All sources, 1 table   ·   0 links'),
      node('File    ' + state.config.scope, 'Show schema'),
    ],
    pending: true,
    state,
    view: view(cards, true),
  });
  for (const name of ['buffer.csv', 'large_schema.duckdb']) {
    state.sources.push({ path: path + '/' + name, alias: name.split('.')[0], sheet: '' });
  }
  emit({
    state,
    first: view(cards),
    view: view(cards),
    handles: ['large_schema.duckdb'],
    released: true,
  });
  t.quit();
  return t;
}

function detached() {
  const t = trace('schema.refresh');
  const { emit, state, view, inputs } = t;
  const first = '"evolving"."main"."initial_table"';
  const replacement = '"evolving"."main"."replacement"';
  const old = readOnly('"evolving"."main"."obsolete"', 1, 120);
  const source = readOnly(first, 1, 570);
  state.config.scope = 'evolving';
  emit({
    actions: [node('Database actions for evolving'), node('View database schema')],
    state,
    view: view([old, { ...source, rect: [120, 430, 292, 78] }], false, 1),
  });
  state.config.horizontal = true;
  emit({ actions: [node('→  Horizontal')], state, view: view([old, source], false, 1) });
  const destination = readOnly(first, 1, 538, true);
  destination.rect[1] = 284;
  Object.assign(state.config, {
    x: 550,
    y: 395,
    zoom: 1,
    positions: [{ table: first, x: 538, y: 284 }],
    selected: { ...blank, table: first },
  });
  emit({ state, view: view([old, destination], false, 1), start: [716, 280], end: [684, 304] });
  t.quit();
  const before = { ...inputs };
  inputs['evolving.duckdb'] = sha256('detached database');
  const sql =
    'BEGIN; DROP TABLE obsolete; CREATE TABLE replacement(id BIGINT, note VARCHAR); COMMIT;';
  emit({ before, after: inputs, writer: { pid: 19, engine: 'v2.0.1', sql }, lock: false, exit: 0 });
  const updated = view([destination, readOnly(replacement, 2, 120)]);
  emit({
    pid: 21,
    binary,
    cwd,
    driver,
    lock: true,
    owner: sha256('new owner'),
    previous: sha256('workspace'),
    display: 'x11',
    os: 'Linux fixture',
    arch: 'x86_64',
    cpu: 'fixture',
    files: [],
    inputs,
    state,
    view: updated,
  });
  emit({ actions: [refresh], state, view: updated });
  t.quit(21);
  emit({
    pid: 22,
    binary,
    cwd,
    driver,
    lock: true,
    owner: sha256('restored owner'),
    previous: sha256('workspace'),
    display: 'x11',
    os: 'Linux fixture',
    arch: 'x86_64',
    cpu: 'fixture',
    files: [],
    inputs,
    state,
    view: updated,
  });
  state.config.selected = { ...blank, table: replacement };
  emit({
    actions: [
      node('Tables'),
      node(replacement, 'Find in diagram. Table · 2 columns'),
      node('replacement   ·   2 columns   ›', 'Inspect selection'),
      node('←  Diagram'),
    ],
    title: node(replacement),
    columns: ['id  BIGINT  Nullable', 'note  VARCHAR  Nullable'].map((n, i) =>
      node(n, 'Show column in diagram', [], [120, 140 + i * 40, 500, 28]),
    ),
    state,
    view: view([
      { ...destination, flags: ['ENABLED', 'READ_ONLY'] },
      readOnly(replacement, 2, 120, true),
    ]),
  });
  t.quit(22);
  return t;
}

function selectedSources() {
  const t = trace('schema.selection');
  const { emit, state, view } = t;
  state.diagrams = [];
  const recent = '"pair"."main"."recent"';
  const prior = '"pair"."history"."prior"';
  const folders = ['north_1', 'north_2', 'south_1', 'south_2'].map(
    (name) => '"pondpilot"."main"."' + name + '"',
  );
  function choose(names, objects) {
    state.diagrams.push(++state.tab);
    state.config.objects = objects;
    const actions = names.map((name, i) => ({
      ...node(name),
      modifier: 'ctrl',
      point: [67, 24],
      marked: node(name, '', ['SELECTED'], [12, 10 + 23 * i, 110, 28]),
    }));
    const cards = objects.map((id, i) => {
      const table = id.startsWith('"pair"');
      const card = readOnly(
        id,
        table ? 1 : id === csv ? 4 : 2,
        90 + (i % 2) * 300,
        false,
        table ? 'Table' : 'File',
      );
      if (i >= 2) card.rect[1] += 120;
      return card;
    });
    emit({
      actions: [...actions, node('2 selected    •••'), node('View schema')],
      state,
      view: view(cards),
    });
  }
  choose(['recent', 'sample_data'], [recent, csv]);
  choose(['prior', 'recent'], [prior, recent]);
  choose(['›   north', '›   south'], folders);
  t.quit();
  return t;
}

function shadowCatalog() {
  const t = trace('duck.schema-catalog');
  const { emit, state, view, commands, events } = t;
  function query(headers, types, rows) {
    const name =
      'Result grid. ' +
      rows.length +
      (rows.length === 1 ? ' row. ' : ' rows. ') +
      headers.length +
      ' columns. Use arrow keys to select a cell.';
    const grid = node(name, '', ['READ_ONLY'], [40, 120, 840, 260], 'panel');
    const visible = {
      grid: name,
      rect: grid.rect,
      headers: headers.map((title, i) => ({
        label: title + ', ' + types[i] + ', column ' + (i + 1),
        rect: [80 + i * 110, 120, 110, 42],
      })),
      rows: rows.map((values, i) => ({
        index: String(i + 1),
        cells: values.map((text, j) => ({ text, rect: [80 + j * 110, 162 + i * 28, 110, 28] })),
      })),
    };
    emit({
      actions: [node('Run all')],
      editor: commands[events.length].text,
      grid,
      visible,
      defaults: { catalog: 'shadow', schema: 'main', search_path: 'shadow.main' },
      result: { headers, types, total: rows.length, rows },
    });
  }
  query(['db', 'sc', 'decoy'], ['VARCHAR', 'VARCHAR', 'INTEGER'], [['shadow', 'main', '1']]);
  const fields = [
    ['id', 'BIGINT'],
    ['name', 'VARCHAR'],
    ['age', 'BIGINT'],
    ['city', 'VARCHAR'],
  ];
  query(
    ['column_name', 'column_type', 'null', 'key', 'default', 'extra'],
    Array(6).fill('VARCHAR'),
    fields.map(([name, type]) => [name, type, 'YES', null, null, null]),
  );
  state.config.scope = csv;
  const graph = view([readOnly(csv, 4, 320, false, 'File')]);
  emit(
    { actions: [node('Actions for sample_data'), node('View schema')], state, view: graph },
    cardRows('csv'),
  );
  emit({ actions: [refresh], state, view: graph });
  state.config.selected = { ...blank, table: csv };
  state.config.zoom = 1;
  emit({
    actions: [
      node('Tables'),
      node(csv, 'Find in diagram. File · 4 columns'),
      node('sample_data   ·   4 columns   ›', 'Inspect selection'),
      node('←  Diagram'),
    ],
    title: node(csv),
    columns: fields.map(([name, type], i) =>
      node(
        name + '  ' + type + '  Nullable',
        'Show column in diagram',
        [],
        [120, 140 + i * 40, 500, 28],
      ),
    ),
    state,
    view: view([readOnly(csv, 4, 320, true, 'File')]),
  });
  t.quit();
  return t;
}

function mutations(make, changes) {
  const positive = make().verify();
  assert.equal(positive.status, 'passed', positive.reason);
  for (const change of changes) {
    const t = make();
    change(t.events, t.assets);
    assert.notEqual(t.verify().status, 'passed', String(change));
  }
}

test('installed schema plans match every Task 14 inventory row and send only driving inputs', () => {
  const paths = [
    'native/tests/web-cases.tsv',
    'native/tests/coverage/controls.tsv',
    'native/tests/coverage/duckdb.tsv',
  ];
  const ids = paths.flatMap((path) =>
    read(path)
      .trimEnd()
      .split('\n')
      .filter((line) => line.split('\t')[1] === '14')
      .map((line) => line.split('\t')[0]),
  );
  assert.deepEqual(new Set(schemaIds), new Set(ids));
  assert.equal(schemaIds.length, 18);
  assert.throws(() => schemaInputs([]));
  assert.throws(() => schemaInputs([userId, userId]));
  assert.throws(() => schemaInputs(['missing']));
  const commands = schemaInputs([userId])[userId];
  assert.doesNotMatch(
    JSON.stringify(commands),
    /expected|Unique|Primary key|NOT NULL|columns|fields|position|passed/,
  );
  commands[0].files.push('fake.csv');
  assert.deepEqual(schemaInputs([userId])[userId][0].files, ['single_table.duckdb']);
});

test('missing constraints, switched identities, wrong arity and hidden or editable cards fail', () => {
  mutations(single, [
    (e) => (e[2].columns[2].name = 'email  VARCHAR  Nullable'),
    (e) => (e[2].columns[1].name = 'name  VARCHAR  Nullable'),
    (e) => (e[2].columns[0].name = 'id  INTEGER  NOT NULL'),
    (e) => e[2].columns.pop(),
    (e) => e[2].columns.reverse(),
    (e) => (e[2].title.name = csv),
    (e) => (e[2].actions[1].name = csv),
    (e) => (e[1].state.config.scope = ''),
    (e) =>
      (e[1].view.find((n) => n.name.startsWith('Table ')).name = 'View ' + users + ', 3 columns'),
    (e) => (e[1].view.find((n) => n.name.startsWith('Table ')).flags = ['ENABLED']),
    (e) => (e[1].view.find((n) => n.name.startsWith('Table ')).rect[0] = -500),
    (e) => e[1].view.find((n) => n.name === '→  Horizontal').flags.push('SELECTED'),
    (e) => (e[3].inputs['single_table.duckdb'] = sha256('changed by reader')),
  ]);
});

test('permission failure needs a scoped warning, released handle, Retry and complete recovery', () => {
  mutations(denied, [
    (e) => e[3].view.pop(),
    (e) => e[3].view.splice(-2, 1),
    (e) => e[3].view.push(readOnly(users, 4, 490)),
    (e) => (e[1].view.find((n) => n.name.startsWith('Table ' + users)).rect[0] = 130),
    (e) => (e[3].readable = true),
    (e) => e[3].handles.push('single_table.duckdb'),
    (e) => (e[5].actions = [refresh]),
    (e) => e[5].view.push(warning),
    (e) => (e[5].state.tab = 47),
    (e) => (e[5].view = e[3].view),
  ]);
});

test('delayed catalog must finish after scope change without overriding the scoped file', () => {
  mutations(delayed, [
    (e) => (e[3].pending = false),
    (e) => (e[3].view = e[4].view),
    (e) => e[4].view.push(busy),
    (e) => e[4].first.push(readOnly(initial, 1, 540)),
    (e) => (e[4].first[0].description = 'Change schema scope, All sources, 1 table   ·   0 links'),
    (e) => e[4].state.sources.pop(),
    (e) => (e[4].state.config.scope = ''),
    (e) => e[4].state.diagrams.push(99),
  ]);
});

test('independent rewrite cannot drop saved geometry, relabel the surviving card or restore an old link', () => {
  mutations(detached, [
    (e) => (e[1].view.find((n) => n.name.includes('initial_table')).rect[1] = 120),
    (e) => (e[2].view.find((n) => n.name.includes('initial_table')).rect[0] = 410),
    (e) => (e[3].start[0] -= 30),
    (e) => (e[3].state.config.positions[0].x -= 90),
    (e) => (e[6].state.config.selected = blank),
    (e) => (e[6].state.config.positions = []),
    (e) => (e[6].state.config.horizontal = false),
    (e) => (e[6].view = e[3].view),
    (e) => (e[7].state.config.zoom = 2),
    (e) => (e[7].view[0].description = e[3].view[0].description),
    (e) => (e[7].view.find((n) => n.name.includes('initial_table')).rect[1] += 22),
    (e) => (e[9].view.find((n) => n.name.includes('replacement')).rect[1] += 15),
    (e) => (e[9].state.config.scope = 'other'),
  ]);
  for (const mutate of [
    (e) => (e[5].writer.pid = 17),
    (e) => (e[5].lock = true),
    (e) => (e[5].after = e[5].before),
    (e) => (e[6].previous = sha256('another workspace')),
  ]) {
    const t = detached();
    mutate(t.events);
    assert.throws(t.verify);
  }
});

test('context selection checks pre-click coordinates, the new selection, every descendant and retained tabs', () => {
  mutations(selectedSources, [
    (e) => (e[1].actions[1].point[1] += 23),
    (e) => (e[1].actions[0].modifier = 'shift'),
    (e) => (e[2].actions[0].marked.flags = ['ENABLED']),
    (e) => (e[2].actions[1].marked.name = 'prior'),
    (e) => (e[2].state.config.objects[1] = csv),
    (e) => e[2].state.diagrams.shift(),
    (e) => e[3].state.config.objects.pop(),
    (e) => e[3].view.pop(),
    (e) => e[3].view.splice(-2, 1),
  ]);
});

test('qualified file schema must match the live DESCRIBE while the session uses a same-named decoy', () => {
  mutations(shadowCatalog, [
    (e) => (e[1].result.rows[0][0] = 'pondpilot'),
    (e) => (e[2].defaults.catalog = 'pondpilot'),
    (e) => (e[2].editor = 'DESCRIBE sample_data'),
    (e) => (e[2].visible.headers[1].label = 'decoy, INTEGER, column 1'),
    (e) => (e[2].visible.rows[0].cells[1].text = 'INTEGER'),
    (e) => (e[2].visible.rows[1].cells[1].rect[0] = -999),
    (e) => (e[2].result.rows[0][0] = 'decoy'),
    (e) => (e[4].state.config.scope = '"shadow"."main"."sample_data"'),
    (e) => (e[5].columns[0].name = 'decoy  INTEGER  Nullable'),
  ]);
});

test('integrity checks reject incomplete, redirected, stale and extra evidence', () => {
  for (const change of [
    (e) => e.pop(),
    (e) => (e[1].ns = e[0].ns),
    (e) => (e[1].command.target = 'other'),
    (e) => (e[0].binary = sha256('other')),
    (e) => (e[0].display = 'wayland'),
    (e) => (e[0].driver = 'different.so'),
    (e) => e[3].pid++,
    (e) => (e[3].lock = true),
    (e) => (e[3].owner = true),
    (e) => (e[3].exit = 1),
    (_, a) => a.delete('frame.png'),
    (_, a) => a.set('frame.png', Buffer.from('changed')),
    (_, a) => a.set('other.png', Buffer.from('extra')),
  ]) {
    const t = single();
    change(t.events, t.assets);
    assert.throws(t.verify, undefined, String(change));
  }
});

test('an interrupted installed read remains a failure even with a real diagnostic capture', () => {
  const t = single();
  const name = 'interrupted.png';
  const bytes = Buffer.from('diagnostic capture');
  t.assets.set(name, bytes);
  t.events.splice(2, 2, {
    event: 'interrupted',
    ns: 3,
    step: 2,
    name,
    frame: sha256(bytes),
    reason: 'lost AT-SPI selection',
  });
  assert.match(t.verify().reason, /Interrupted at inspect/);
});

// Unit-test pixels are constructed in memory. They never enter a package or
// an installed report. Swapped images are rehashed to exercise the visual
// oracle independently of artifact integrity checks.
const pictures = new Map();
function picture(key, draw) {
  if (pictures.has(key)) return pictures.get(key);
  const image = new PNG({ width: 1040, height: 710 });
  image.data.fill(Buffer.from([36, 43, 53, 255]));
  draw((x, y, w, h, color = 0xa2afffff) => {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) {
        image.data.writeUInt32BE(color, 4 * (j * image.width + i));
      }
  });
  const bytes = PNG.sync.write(image, { deflateLevel: 1 });
  pictures.set(key, bytes);
  return bytes;
}

function cardRows(name, fault = '') {
  return picture('columns-' + name + fault, (rect) => {
    for (let i = 0; i < 4; i++) {
      const y = 260 + 48 + 25 * i + 9;
      if (fault !== 'name') rect(366, y, 35, 5);
      if (fault !== 'type') rect(520, y, 38, 5);
      if (name !== 'users') continue;
      if (i === 0 && fault !== 'pk') rect(336, y, 10, 6, 0xf7b987ff);
      if (i === 2 && fault !== 'unique') rect(336, y, 10, 6);
      if (i === 3 && fault === 'unexpected') rect(336, y, 10, 6, 0xf7b987ff);
      if (i < 2 && fault !== 'required') rect(599, y, 5, 5, 0xfdfdfdff);
    }
  });
}

test('column inspector alone cannot stand in for painted rows and key markers', () => {
  mutations(
    single,
    ['name', 'type', 'pk', 'unique', 'required', 'unexpected'].map(
      (fault) => (e, assets) => substitute(e[1], assets, cardRows('users', fault)),
    ),
  );
});

function substitute(event, assets, bytes) {
  assets.set(event.command.frame, bytes);
  event.frame = sha256(bytes);
}

function camera() {
  const t = trace('schema.camera');
  const { emit, state, view } = t;
  const cfg = state.config;
  const table = (n) => '"large_schema"."main"."table_' + n + '"';
  cfg.scope = 'large_schema';
  function frame() {
    const z = cfg.zoom || 0.2;
    const cx = cfg.zoom ? cfg.x : 0,
      cy = cfg.zoom ? cfg.y : 0;
    const cards = Array.from({ length: 60 }, (_, i) => {
      const pos = i === 20 ? cfg.positions[0] : undefined;
      const x = pos?.x ?? ((i % 10) - 5) * 310,
        y = pos?.y ?? (Math.floor(i / 10) - 3) * 130;
      const card = readOnly(table(i), 2, 0, !!pos);
      card.rect = [550 + (x - cx) * z, 395 + (y - cy) * z, 292 * z, 103 * z].map(Math.round);
      return card;
    });
    const nodes = view(cards);
    nodes.find((n) => n.name === '100%').name = Math.round(z * 100) + '%';
    if (cfg.locked) nodes.find((n) => n.name === 'Lock').flags.push('CHECKED');
    return [...nodes, node('Large schema detected · 60 tables')];
  }
  emit({
    actions: [node('Database actions for large_schema'), node('View database schema')],
    state,
    view: frame(),
  });
  Object.assign(cfg, { zoom: 0.2, x: -135, y: -85 });
  emit({ start: [89, 102], end: [116, 119], state, view: frame() });
  Object.assign(cfg, { zoom: 0.24, x: -284.166667, y: -166.666667 });
  emit({ start: [371, 297], end: null, state, view: frame() });
  cfg.zoom = 0;
  emit({ actions: [node('Fit')], state, view: frame() });
  const moved = { table: table(20), x: -1480, y: -90 };
  Object.assign(cfg, {
    zoom: 0.2,
    x: 0,
    y: 0,
    positions: [moved],
    selected: { ...blank, table: moved.table },
  });
  const viewport = picture('overview', (rect) => {
    for (const x of [861, 991]) rect(x, 596, 1, 85);
    for (const y of [596, 680]) rect(861, y, 131, 1);
  });
  emit({ start: [269, 372], end: [283, 380], state, view: frame() }, viewport);
  Object.assign(cfg, { x: 145.238095, y: 108.928571 });
  emit({ start: [930, 641], end: null, state, view: frame() });
  cfg.locked = true;
  emit({ actions: [node('Lock')], state, view: frame() });
  cfg.x -= 115;
  cfg.y -= 60;
  emit({ start: [254, 358], end: [277, 370], state, view: frame() });
  t.quit();
  return t;
}

test('camera transforms check every visible card, wheel anchor, overview stroke and locked drag', () => {
  mutations(camera, [
    (e) => (e[2].view.find((n) => n.name.includes('table_10')).rect[0] += 20),
    (e) => (e[2].view = e[2].view.filter((n) => !n.name.includes('table_10'))),
    (e) => (e[1].view = e[1].view.filter((n) => n.name !== 'Lock')),
    (e) => (e[3].state.config.x += 50),
    (e) => (e[3].start[1] += 10),
    (e) => (e[4].view.find((n) => n.name === '20%').name = '30%'),
    (e, a) =>
      substitute(
        e[5],
        a,
        picture('blank', () => {}),
      ),
    (e) => (e[6].state.config.x += 60),
    (e) => (e[7].view.find((n) => n.name === 'Lock').flags = ['ENABLED']),
    (e) => (e[8].state.config.positions[0].x += 100),
  ]);
});

const connections = [
  ['a', 'parent', 'a'],
  ['b', 'owner', 'a'],
  ['b', 'reviewer', 'a'],
  ['c', 'project', 'b'],
  ['c', 'author', 'a'],
];
const tops = { a: 440, b: 270, c: 100, isolated: 575 };
function route(i, fault = '') {
  const [source, column, target] = connections[i];
  const y1 = tops[source] + (['author', 'reviewer'].includes(column) ? 111 : 86);
  const y2 = tops[target] + 61;
  const lane = fault === 'overlap' ? 554 : 544 + 10 * i;
  return picture('route-' + i + fault, (rect) => {
    rect(492, y1 - 1, lane - 492, 3);
    rect(492, y2 - 1, lane - 492, 3);
    if (fault !== 'disconnected') rect(lane - 1, Math.min(y1, y2), 3, Math.abs(y1 - y2) + 1);
    if (fault !== 'missing-arrow') {
      for (let d = 1; d <= 8; d++) rect(492 + d, y2 - 1 - Math.floor(d / 2), 1, d + 2);
    }
  });
}

function relationships() {
  const t = trace('schema.edges');
  const { state, emit, view } = t;
  const table = (name) => '"edges"."main"."' + name + '"';
  const pk = 'id  INTEGER  Primary key  NOT NULL';
  const fk = (name) => name + '  INTEGER  Foreign key  Nullable';
  state.config.scope = 'edges';
  function frame(summary) {
    const selected = state.config.selected;
    const cards = Object.keys(tops).map((key) => {
      const id = table(key);
      const n = 1 + connections.filter(([source]) => source === key).length;
      const card = readOnly(id, n, 200, id === selected.table && !selected.target);
      card.rect[1] = tops[key];
      if (id === selected.table)
        card.name += ', ' + (selected.column === 'id' ? pk : fk(selected.column));
      if (id === selected.target) card.name += ', referenced column ' + pk;
      return card;
    });
    const nodes = view(cards, false, 5);
    if (summary)
      nodes.find((n) => n.name.startsWith('Schema diagram')).name =
        'Schema diagram, ' + summary + '. Left and Right for tables';
    return nodes;
  }
  const links = connections.map(([source, column, target], i) =>
    node(
      table(source) + '."' + column + '"  →  ' + table(target) + '."id"',
      'Center relationship in diagram',
      [],
      [100, 120 + 40 * i, 612, 28],
    ),
  );
  emit({
    actions: [node('Database actions for edges'), node('View database schema')],
    state,
    view: frame(),
  });
  for (const [i, [source, column, target]] of connections.entries()) {
    const y = links[i].rect[1];
    const from = table(source),
      to = table(target);
    state.config.zoom = 0;
    state.config.selected = { table: from, column, target: to, referenced: 'id' };
    emit(
      {
        actions: [node('Links'), links[i], node('Fit')],
        links,
        state,
        view: frame(source + '.' + column + ' → ' + target + '.id'),
      },
      route(i),
    );
    state.config.zoom = 1;
    state.config.selected = { ...blank, table: from, column };
    emit({
      actions: [
        node('Links'),
        node('From', 'Show source ' + from + ', ' + column, [], [720, y, 48, 28]),
      ],
      links,
      state,
      view: frame(fk(column)),
    });
    state.config.selected = { ...blank, table: to, column: 'id' };
    emit({
      actions: [
        node('Links'),
        node('To', 'Show referenced table ' + to + ', id', [], [770, y, 33, 28]),
      ],
      links,
      state,
      view: frame(pk),
    });
  }
  t.quit();
  return t;
}

test('edges require the correct row, direction, isolated object and distinct highlighted paths', () => {
  mutations(relationships, [
    (e) => e[2].links.pop(),
    (e) =>
      e[2].view.splice(
        e[2].view.findIndex((n) => n.name.includes('isolated')),
        1,
      ),
    (e) => (e[3].actions[1].rect[1] += 40),
    (e) => (e[14].view.find((n) => n.name.startsWith('Table "edges"."main"."b"')).rect[0] = 490),
    (e) => (e[4].state.config.selected.column = 'parent'),
    (e, a) => substitute(e[5], a, route(2)),
    (e, a) => substitute(e[5], a, route(1, 'missing-arrow')),
    (e, a) => substitute(e[5], a, route(1, 'disconnected')),
    (e, a) => substitute(e[8], a, route(2, 'overlap')),
  ]);
});

function loading() {
  const t = trace('schema.loading');
  const { emit, state, view, inputs, input } = t;
  const path = input + '/slow';
  for (const name of ['buffer.csv', 'large_schema.duckdb']) inputs['slow/' + name] = sha256(name);
  emit({
    actions: [node('+   Add data'), node('Open by path'), node('Open')],
    pending: true,
    path,
    inputs,
    lease: 0,
  });
  const pending = view([], true).filter(
    (item) => !item.name.startsWith('Schema diagram') && !item.name.startsWith('Minimap.'),
  );
  const status = pending.findIndex((item) => item.name === 'Loading…');
  pending[status] = { ...busy, rect: [845, 10, 64, 28] };
  pending.find((item) => item.name === 'Map').rect = [201, 650, 41, 28];
  pending.push(node('Loading schema…', '', [], [404, 334, 142, 20], 'heading'));
  emit({ actions: [node('◇  Schema')], pending: true, state, view: pending });
  for (const name of ['buffer.csv', 'large_schema.duckdb']) {
    state.sources.push({ path: path + '/' + name, alias: name.split('.')[0], sheet: '' });
  }
  const cards = Array.from({ length: 60 }, (_, i) => {
    const card = readOnly('"large_schema"."main"."table_' + i + '"', 2, 0);
    card.rect = [100 + (i % 10) * 68, 120 + Math.floor(i / 10) * 60, 58, 21];
    return card;
  });
  const wide = readOnly('"pondpilot"."main"."buffer"', 80, 0, false, 'File');
  wide.rect = [870, 113, 58, 411];
  const shown = view([...cards, wide]);
  shown.find((item) => item.name === '100%').name = '20%';
  shown.push(node('Large schema detected · 61 tables'));
  emit({
    state,
    first: structuredClone(shown),
    view: shown,
    handles: ['large_schema.duckdb'],
    released: true,
  });
  t.quit();
  return t;
}

test('slow load must expose one centered accessible heading before the complete fitted graph', () => {
  mutations(loading, [
    (e) => (e[2].view.at(-1).rect[0] += 100),
    (e) => (e[2].view.at(-1).role = 'label'),
    (e) => (e[2].view = e[2].view.filter((n) => n.name !== 'Loading…')),
    (e) => e[2].view.push(e[2].view.at(-1)),
    (e) => e[2].view.pop(),
    (e) => e[3].first.push(busy),
    (e) => (e[3].first.find((n) => n.name.includes('table_42')).rect = [846, 601, 58, 21]),
    (e) => (e[3].view.find((n) => n.name.startsWith('File ')).rect[3] = 350),
    (e) => e[3].view.pop(),
  ]);
});
