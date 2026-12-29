// The sandbox receives actions alone. Expected metadata, selections, geometry
// and lifecycle checks stay on the host and are applied to both display traces.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { file as artifact, installedHost } from './installed.mjs';
import { check, sameSet, sha256 } from './source.mjs';

const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
const field = (name, type, flags = 'Nullable') => [name, type, flags].join('  ');
const pk = (name = 'id') => field(name, 'INTEGER', 'Primary key  NOT NULL');
const fk = (name) => field(name, 'INTEGER', 'Foreign key  Nullable');
const text = (name) => field(name, 'VARCHAR');
const integer = (name) => field(name, 'INTEGER');
function object(catalog, name, fields, kind = 'Table', schema = 'main') {
  return { id: [catalog, schema, name].map(quote).join('.'), name, kind, fields };
}
const managed = (name, fields) => object('pondpilot', name, fields, 'File');
const users = object('single_table', 'users', [
  pk(),
  field('name', 'VARCHAR', 'NOT NULL'),
  field('email', 'VARCHAR', 'Unique  Nullable'),
  field('created_at', 'TIMESTAMP'),
]);
const customers = object('multi_table', 'customers', [
  pk('customer_id'),
  field('company_name', 'VARCHAR', 'NOT NULL'),
  text('contact_email'),
]);
const orders = object('multi_table', 'orders', [
  pk('order_id'),
  fk('customer_id'),
  field('order_date', 'DATE'),
  field('total_amount', 'DECIMAL(10,2)'),
]);
const items = object('multi_table', 'order_items', [
  pk('item_id'),
  fk('order_id'),
  text('product_name'),
  integer('quantity'),
  field('unit_price', 'DECIMAL(8,2)'),
]);
const layout = object('layout_test', 'test_table', [integer('id'), text('name')]);
const initial = object('refresh_test', 'initial_table', [integer('id')]);
const csv = managed('sample_data', [
  field('id', 'BIGINT'),
  text('name'),
  field('age', 'BIGINT'),
  text('city'),
]);
const products = object('views_test', 'products', [
  pk('product_id'),
  text('product_name'),
  field('price', 'DECIMAL(10,2)'),
  text('category'),
]);
const expensive = object(
  'views_test',
  'expensive_products',
  [integer('product_id'), text('product_name'), field('price', 'DECIMAL(10,2)')],
  'View',
);
const sixty = Array.from({ length: 60 }, (_, i) =>
  object('large_schema', 'table_' + i, [pk(), text('data')]),
);
const buffer = managed(
  'buffer',
  Array.from({ length: 80 }, (_, i) => field('k' + i, 'BIGINT')),
);
const children = (dir) =>
  [1, 2].map((n) => managed(dir + '_' + n, [field('id', 'BIGINT'), text('region')]));
const recent = object('pair', 'recent', [integer('id')]);
const prior = object('pair', 'prior', [integer('id')], 'Table', 'history');
const manager = object('archive', 'users', [pk(), fk('manager_id')]);
const tickets = object('archive', 'tickets', [pk(), fk('creator'), fk('reviewer')]);
const history = object('archive', 'users', [pk(), text('username')], 'Table', 'history');
const summary = object('archive', 'summary', [integer('id')], 'View', 'history');
const office = managed('company_Office', [text('city')]);
const team = managed('company_Team', [text('name')]);
const east = managed('east', [field('id', 'BIGINT'), text('region')]);
const west = managed('west', [field('id', 'BIGINT'), text('region')]);
const a = object('edges', 'a', [pk(), fk('parent')]);
const b = object('edges', 'b', [pk(), fk('owner'), fk('reviewer')]);
const c = object('edges', 'c', [pk(), fk('project'), fk('author')]);
const isolated = object('edges', 'isolated', [pk()]);
const evolving = object('evolving', 'initial_table', [pk()]);
const obsolete = object('evolving', 'obsolete', [fk('fk')]);
const replacement = object('evolving', 'replacement', [field('id', 'BIGINT'), text('note')]);

function relation(source, column, target, referenced = 'id') {
  const label = source.id + '.' + quote(column) + '  →  ' + target.id + '.' + quote(referenced);
  return { source, column, target, referenced, label };
}
const customerLink = relation(orders, 'customer_id', customers, 'customer_id');
const orderLink = relation(items, 'order_id', orders, 'order_id');
const archiveLinks = [
  relation(manager, 'manager_id', manager),
  relation(tickets, 'creator', manager),
  relation(tickets, 'reviewer', manager),
];
// DuckDB 2.0.1 cannot add a foreign key after creating the referenced
// table. The installed fixture is an undirected A-B-C triangle, a directed
// self-loop, a parallel pair and an isolated vertex. schema_tests.blood
// additionally exercises A→B→C→A on the native in-memory relation vector.
const edgeLinks = [
  relation(a, 'parent', a),
  relation(b, 'owner', a),
  relation(b, 'reviewer', a),
  relation(c, 'project', b),
  relation(c, 'author', a),
];
const graph = (scope, tables, links = [], objects = []) => ({ scope, tables, links, objects });
const chosen = (tables, links = []) =>
  graph(
    '',
    tables,
    links,
    tables.map((table) => table.id),
  );
const large = graph('large_schema', sixty);
const customerSchema = graph('multi_table', [customers, orders, items], [customerLink, orderLink]);
const subset = chosen([customers, orders], [customerLink]);
const archiveTables = [history, summary, manager, tickets];
const union = graph('', [users, ...archiveTables, east, west, office, team], archiveLinks);
const edges = graph('edges', [a, b, c, isolated], edgeLinks);
const before = graph('evolving', [evolving, obsolete], [relation(obsolete, 'fk', evolving)]);
const after = graph('evolving', [evolving, replacement]);
const fileScope = graph(csv.id, [csv]);
const restricted = graph('', [users, initial]);

const step = (op, input = {}, check = {}) => ({ command: { op, ...input }, check });
const frame = { frame: 'frame.png' };
const capture = (name) => (name ? { frame: name + '.png' } : {});
const launch = (...files) => step('launch', { files });
const quit = step('quit');
const run = (files, ...actions) => [launch(...files), ...actions, quit];
const open = (model, name = 'frame') =>
  step('open', { kind: 'database', target: model.scope, ...capture(name) }, { model });
const all = (model, name = 'frame', extra = {}) =>
  step('open', { kind: 'all', ...capture(name) }, { model, ...extra });
const openFile = step(
  'open',
  { kind: 'file', target: 'sample_data', ...frame },
  { model: fileScope },
);
const inspect = (table, options = {}) =>
  step('inspect', { table: table.id, ...options }, { table });
const refresh = (name, extra = {}, target = 'Refresh') =>
  step('refresh', { target, ...capture(name) }, extra);
const click = (target, name) => step('click', { target, ...capture(name) });
const drag = (table, delta, name) =>
  step('drag', { table: table.id, delta, ...capture(name) }, { table });
const pan = step('pan', { delta: [27, 17], frame: 'pan.png' });
const wheel = step('wheel', { frame: 'zoom.png' });
const mark = (model, name) => step('mark', { tables: model.objects, ...capture(name) }, { model });
const pick = (kind, model, name) =>
  step('scope', { target: kind + '    ' + model.scope, ...capture(name) }, { model });
const horizontal = click('→  Horizontal', 'horizontal');
const restart = (model, name = 'restored') => step('launch', capture(name), { model });
const link = (edge, side = 'link', name, fit = false) =>
  step('link', { label: edge.label, side, fit, ...capture(name) }, { edge });
const selected = (targets, tables, name) =>
  step('selected', { targets, ...capture(name) }, { model: chosen(tables) });
const delay = step('delay');
const delayed = (model) => step('release', frame, { model });
const shadow =
  'USE shadow.main; SELECT current_database() AS db, current_schema() AS sc, decoy FROM sample_data';
const describe = 'DESCRIBE "pondpilot"."main"."sample_data"';
const file = 'sample_data.csv';
const largeDb = 'large_schema.duckdb';
const plans = {
  b5b99c6ca15ee0cb: run(
    ['single_table.duckdb'],
    open(graph('single_table', [users])),
    inspect(users),
  ),
  '5e821c52e56fdeee': run(
    ['multi_table.duckdb'],
    open(customerSchema),
    inspect(customers),
    inspect(orders),
    inspect(items),
    link(orderLink, 'link', 'order'),
    link(customerLink, 'link', 'customer'),
  ),
  '5a9077e5cbb7ffa1': run(
    ['layout_test.duckdb'],
    open(graph('layout_test', [layout])),
    horizontal,
    click('↓  Vertical', 'vertical'),
    step('key', { key: 'Home' }),
    step('key', { key: 'Down', frame: 'keyboard.png' }),
    step('key', { key: 'Escape' }),
    inspect(layout),
  ),
  '9cae1dd6c7d89536': run(
    ['refresh_test.duckdb'],
    open(graph('refresh_test', [initial]), 'before'),
    refresh('frame'),
    inspect(initial),
  ),
  '5ce037065dcbb9a2': run([file], openFile, inspect(csv)),
  '14ffd8bdd3f27a9b': run(
    ['views_test.duckdb'],
    open(graph('views_test', [products, expensive])),
    inspect(products),
    inspect(expensive),
  ),
  '554191df182b3fdd': run(['empty.duckdb'], all(graph('', []))),
  '9423fb3b4ad9234c': run(
    [largeDb],
    open(large),
    inspect(sixty[59], { search: 'table_59', frame: 'last.png' }),
  ),
  d4436ef076cddd60: run(
    ['multi_table.duckdb', file],
    all(graph('', [customers, orders, items, csv], customerSchema.links), 'before'),
    mark(subset, 'subset'),
    drag(orders, [-18, 12], 'vertical-move'),
    horizontal,
    drag(orders, [28, 23], 'moved'),
    pan,
    wheel,
    quit,
    restart(subset),
    link(customerLink, 'link', 'frame'),
  ),
  'schema.loading': run(
    ['Entry.sql'],
    delay,
    all(graph('', []), 'loading', { pending: true }),
    delayed(graph('', [...sixty, buffer])),
  ),
  'schema.scope': run(
    ['archive.duckdb', 'single_table.duckdb', 'batch', 'company.xlsx'],
    all(union),
    ...union.tables.map((table) => inspect(table)),
    pick('Folder', graph('$INPUT/batch', [east, west]), 'folder'),
    pick('File', graph('$INPUT/batch/east.csv', [east]), 'file'),
    pick('File', graph('$INPUT/company.xlsx', [office, team]), 'book'),
    pick('Database', graph('"archive"', archiveTables, archiveLinks), 'database'),
    pick('Schema', graph('"archive"."main"', [manager, tickets], archiveLinks), 'schema'),
    mark(chosen([users, manager], [archiveLinks[0]]), 'selected'),
    link(archiveLinks[0], 'link', 'scoped-link'),
  ),
  'schema.selection': run(
    ['pair.duckdb', file, 'north', 'south', 'Entry.sql'],
    selected(['recent', 'sample_data'], [recent, csv], 'frame'),
    selected(['prior', 'recent'], [prior, recent], 'schemas'),
    selected(['›   north', '›   south'], [...children('north'), ...children('south')], 'folders'),
  ),
  'schema.edges': run(
    ['edges.duckdb'],
    open(edges),
    ...edgeLinks.flatMap((edge, i) => [
      link(edge, 'link', 'edge-' + i, true),
      link(edge, 'source'),
      link(edge, 'target'),
    ]),
  ),
  'schema.camera': run(
    [largeDb],
    open(large, 'initial'),
    pan,
    wheel,
    click('Fit', 'fit'),
    drag(sixty[20], [14, 8], 'moved'),
    step('map', { frame: 'map.png' }),
    click('Lock', 'locked'),
    drag(sixty[20], [23, 12], 'frame'),
  ),
  'schema.refresh': run(
    ['evolving.duckdb'],
    open(before, 'initial'),
    horizontal,
    drag(evolving, [-32, 24], 'moved'),
    quit,
    step('write'),
    restart(after),
    refresh('frame'),
    quit,
    restart(after, 'after-refresh'),
    inspect(replacement),
  ),
  'schema.denied': run(
    ['single_table.duckdb', 'refresh_test.duckdb'],
    all(restricted, 'initial'),
    step('permission', { target: 'single_table.duckdb', grant: false }),
    refresh('frame', { model: graph('', [initial]), denied: true }),
    step('permission', { target: 'single_table.duckdb', grant: true }),
    refresh('restored', { model: restricted }, 'Retry'),
  ),
  'schema.cancel': run(
    [file, 'Entry.sql'],
    delay,
    all(graph('', [csv]), 'loading', { pending: true }),
    step(
      'scope',
      { target: 'File    $INPUT/sample_data.csv', frame: 'switched.png' },
      { model: graph('$INPUT/sample_data.csv', [csv]), pending: true },
    ),
    delayed(graph('$INPUT/sample_data.csv', [csv])),
  ),
  'duck.schema-catalog': run(
    [file, 'shadow.duckdb', 'Entry.sql'],
    step('query', { text: shadow }),
    step('query', { text: describe, frame: 'describe.png' }),
    openFile,
    refresh('refreshed'),
    inspect(csv),
  ),
};

export const schemaIds = Object.keys(plans);
export function schemaInputs(ids = schemaIds) {
  check(
    ids.length > 0 && ids.length === new Set(ids).size && ids.every((id) => schemaIds.includes(id)),
    'Unknown or duplicate installed schema case',
  );
  return Object.fromEntries(
    ids.map((id) => [id, structuredClone(plans[id].map(({ command }) => command))]),
  );
}

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const whole = (n) => Number.isSafeInteger(n) && n > 0;
const sorted = (items) => [...items].sort();
const sameMembers = (left, right) => Array.isArray(left) && equal(sorted(left), sorted(right));
const has = (node, flag) => node?.flags?.includes(flag) === true;
const rect = (box) =>
  Array.isArray(box) && box.length === 4 && box.every(Number.isInteger) && box[2] > 0 && box[3] > 0;
const measured = (node) =>
  typeof node?.name === 'string' &&
  !!node.name &&
  typeof node.description === 'string' &&
  typeof node.role === 'string' &&
  Array.isArray(node.flags) &&
  rect(node.rect);
const near = (a, b, tolerance = 2) => Math.abs(a - b) <= tolerance;
const center = ([x, y, w, h]) => [x + w / 2, y + h / 2];
const inside = ([x, y, w, h], [a, b, c, d], margin = 1) =>
  x >= a - margin && y >= b - margin && x + w <= a + c + margin && y + h <= b + d + margin;
const overlaps = ([x, y, w, h], [a, b, c, d]) => x < a + c && x + w > a && y < b + d && y + h > b;
const count = (n, name) => n + ' ' + name + (n === 1 ? '' : 's');
const empty = { table: '', column: '', target: '', referenced: '' };
const selectedTable = (table, column = '') => ({ ...empty, table: table.id, column });
const selectedLink = (edge, side) =>
  side === 'source'
    ? selectedTable(edge.source, edge.column)
    : side === 'target'
      ? selectedTable(edge.target, edge.referenced)
      : {
          table: edge.source.id,
          column: edge.column,
          target: edge.target.id,
          referenced: edge.referenced,
        };
const canvasPrefix = 'Schema diagram, ';
const cardPattern = /^(Table|File|View) (".+"\.".+"\.".+"), (\d+) columns?(.*)$/;
const zoomFor = (node) => node.rect[2] / 292;
function facts(view) {
  const find = (prefix) => view.find(({ name }) => name.startsWith(prefix));
  const cards = new Map();
  for (const node of view) {
    const match = cardPattern.exec(node.name);
    if (!match) continue;
    check(!cards.has(match[2]), 'Duplicate accessible schema card ' + match[2]);
    cards.set(match[2], node);
  }
  const zoom = view.find(({ name }) => /^\d+%$/.test(name));
  return {
    view,
    cards,
    find,
    frame: find(canvasPrefix)?.rect,
    zoom: Number.parseInt(zoom?.name) / 100,
  };
}

function cardName(table, selection) {
  let label = table.kind + ' ' + table.id + ', ' + count(table.fields.length, 'column');
  const field = (name) => table.fields.find((value) => value.startsWith(name + '  '));
  if (selection.table === table.id && selection.column) label += ', ' + field(selection.column);
  if (selection.target === table.id) label += ', referenced column ' + field(selection.referenced);
  return label;
}

function checkGraph(event, model, context, expect) {
  const { input, selection, pending, denied, horizontal, locked } = context;
  const config = event.state.config;
  const { tables, links, objects } = model;
  const scope = model.scope.replace('$INPUT', input);
  const title =
    objects.length === 1
      ? objects[0]
      : objects.length
        ? objects.length + ' selected objects'
        : scope || 'All sources';
  const counts = count(tables.length, 'table') + '   ·   ' + count(links.length, 'link');
  const { cards, frame, find, view, zoom } = facts(event.view);
  const ids = tables.map((t) => t.id);
  expect(config.scope === scope && sameMembers(config.objects, objects), 'saved scope changed');
  expect(
    config.horizontal === horizontal && config.locked === locked && config.minimap === true,
    'wrong orientation, lock or map setting',
  );
  expect(
    equal(config.selected, selection),
    'unexpected selection ' + JSON.stringify(config.selected),
  );
  expect(
    config.page === 0 &&
      config.link_page === 0 &&
      Number.isFinite(config.x) &&
      Number.isFinite(config.y) &&
      Number.isFinite(config.zoom) &&
      config.zoom >= 0 &&
      config.zoom <= 2 &&
      Array.isArray(config.positions) &&
      new Set(config.positions.map((p) => p.table)).size === config.positions.length &&
      config.positions.every(
        (p) => ids.includes(p.table) && Number.isFinite(p.x) && Number.isFinite(p.y),
      ),
    'unbound position or invalid camera',
  );
  expect(
    view.filter((node) => node.description === 'Change schema scope, ' + title + ', ' + counts)
      .length === 1,
    'wrong visible scope or node/link count for ' + title,
  );
  for (const [name, active] of [
    ['↓  Vertical', !horizontal],
    ['→  Horizontal', horizontal],
  ]) {
    const group = view.filter((node) => node.name === name);
    expect(
      group.length === 1 && has(group[0], 'ENABLED') && has(group[0], 'SELECTED') === active,
      'wrong active layout ' + name,
    );
  }
  expect(
    has(find('Map'), 'ENABLED') &&
      has(find('Map'), 'CHECKED') &&
      has(find('Lock'), 'ENABLED') &&
      has(find('Lock'), 'CHECKED') === locked,
    'wrong map or lock indicator',
  );
  expect(
    !!find('Loading…') === pending &&
      (pending
        ? !has(find('Loading…'), 'ENABLED') &&
          find('Loading…').description === 'Refreshing schema' &&
          !find('Refresh')
        : has(find('Refresh'), 'ENABLED') && find('Refresh').description === 'Refresh schema, F5'),
    'wrong pending status or unavailable refresh',
  );
  const incomplete = find('Incomplete metadata');
  expect(
    denied
      ? incomplete?.name.includes('single_table') &&
          incomplete.name.includes('unavailable') &&
          has(find('Retry'), 'ENABLED') &&
          find('Retry').description === 'Retry schema refresh'
      : !incomplete && !find('Retry') && !find('Catalog refresh failed.'),
    'wrong partial-catalog warning or Retry',
  );
  expect(
    tables.length > 50
      ? find('Large schema')?.name === 'Large schema detected · ' + tables.length + ' tables'
      : !find('Large schema'),
    'incorrect large-schema status',
  );
  if (!tables.length) {
    expect(!frame && !cards.size && !find('Minimap.'), 'stale nodes in empty scope');
    if (pending) {
      const heading = find('Loading schema…');
      expect(
        view.filter((node) => node.name === 'Loading schema…').length === 1,
        'missing or duplicate loading status',
      );
      const scopeButton = view.find((node) => node.description.startsWith('Change schema scope, '));
      const map = find('Map');
      const loading = find('Loading…');
      if (heading && scopeButton && map && loading) {
        const [x, y] = center(heading.rect);
        const top = scopeButton.rect[1] + scopeButton.rect[3] + 6;
        const bottom = map.rect[1] - 6;
        const left = scopeButton.rect[0] - 8;
        const right = loading.rect[0] + loading.rect[2] + 37;
        expect(
          heading.role === 'heading' &&
            near(x, (left + right) / 2, 4) &&
            near(y, (top + bottom) / 2, 5),
          'loading status is not a centered accessible heading',
        );
      } else expect(false, 'missing schema loading heading');
    } else
      expect(
        !find('Loading') && (find('No tables') || find('Could not load schema')),
        'unresolved empty diagram',
      );
    return;
  }
  expect(
    !find('Loading schema') &&
      !find('No tables') &&
      !find('Could not load schema') &&
      rect(frame) &&
      !!find('Minimap.') &&
      cards.size > 0 &&
      zoom > 0,
    'missing or stale canvas',
  );
  if (!frame) return;
  expect(
    view.filter((node) => node.name.startsWith(canvasPrefix)).length === 1,
    'duplicate schema canvas',
  );
  if (config.zoom === 0)
    expect(sameMembers([...cards.keys()], ids), 'fit omitted a table or showed another source');
  else expect(near(config.zoom, zoom, 0.0051), 'saved zoom and displayed zoom disagree');
  // The percentage is rounded to the nearest whole percent. Intersect
  // the possible scales for *every* fitted width and height with that
  // interval. AT-SPI rounds the two endpoints of a rectangle to pixels.
  let minZoom = zoom - 0.0051,
    maxZoom = zoom + 0.0051;
  for (const [id, node] of cards) {
    const table = tables.find((t) => t.id === id);
    expect(
      table && node.name === cardName(table, selection),
      'wrong table, type, arity or endpoint ' + node.name,
    );
    expect(
      node.role === 'panel' &&
        has(node, 'READ_ONLY') &&
        has(node, 'SELECTED') === (selection.table === id && !selection.target),
      'incorrect read-only or selection state ' + id,
    );
    expect(inside(node.rect, frame), 'card outside canvas ' + id);
    if (table && config.zoom > 0 && inside(node.rect, frame, -2)) {
      expect(
        near(node.rect[2], 292 * config.zoom) &&
          near(node.rect[3], (53 + 25 * table.fields.length) * config.zoom),
        'wrong visible card dimensions ' + id,
      );
    }
    if (table && config.zoom === 0) {
      const height = 53 + 25 * table.fields.length;
      minZoom = Math.max(minZoom, (node.rect[2] - 1.01) / 292, (node.rect[3] - 1.01) / height);
      maxZoom = Math.min(maxZoom, (node.rect[2] + 1.01) / 292, (node.rect[3] + 1.01) / height);
      expect(minZoom <= maxZoom, 'clipped or incorrectly scaled fitted card ' + id);
    }
  }
  if (config.zoom > 0) {
    const [x, y, w, h] = frame;
    for (const position of config.positions) {
      const node = cards.get(position.table);
      const table = tables.find((t) => t.id === position.table);
      if (!table) continue;
      const left = x + w / 2 + (position.x - config.x) * config.zoom;
      const top = y + h / 2 + (position.y - config.y) * config.zoom;
      const visible = [Math.max(x, left), Math.max(y, top)];
      visible.push(
        Math.min(x + w, left + 292 * config.zoom) - visible[0],
        Math.min(y + h, top + (53 + 25 * table.fields.length) * config.zoom) - visible[1],
      );
      if (visible[2] > 2 && visible[3] > 2) {
        expect(
          node && visible.every((value, i) => near(value, node.rect[i], 2.5)),
          'saved position does not project to ' + position.table,
        );
      }
    }
  }
  if (config.zoom === 0 && !config.positions.length) {
    // Fit reserves the lower right corner for the minimap. At automatic
    // positions every card must be fully visible and independently reachable.
    const [x, y, width, height] = frame;
    const occupied = [[x + width - 176, y + height - 112, 164, 100]];
    for (const [id, node] of cards) {
      expect(!occupied.some((box) => overlaps(node.rect, box)), 'fitted card obscured ' + id);
      occupied.push(node.rect);
    }
    // All non-self edges in these installed fixtures point to the next or
    // a later rank. Check the geometry as well as the direction controls.
    const axis = horizontal ? 0 : 1;
    for (const { source, target } of links) {
      if (source === target) continue;
      const from = cards.get(source.id)?.rect,
        to = cards.get(target.id)?.rect;
      expect(
        from && to && from[axis] + from[axis + 2] < to[axis],
        'reversed or overlapping relationship ranks',
      );
    }
  }
  if (selection.table) expect(cards.has(selection.table), 'selected table missing');
  if (selection.target) expect(cards.has(selection.target), 'referenced table missing');
  if (!selection.table)
    expect(!!find(canvasPrefix + counts + '.'), 'summary count differs from graph');
  else if (!selection.column) {
    const table = tables.find((t) => t.id === selection.table);
    expect(
      table &&
        !!find(canvasPrefix + table.name + '   ·   ' + count(table.fields.length, 'column') + '.'),
      'missing selected table summary for assistive technology',
    );
  }
  if (selection.column) {
    const source = tables.find((t) => t.id === selection.table);
    const target = tables.find((t) => t.id === selection.target);
    const summary = target
      ? source.name + '.' + selection.column + ' → ' + target.name + '.' + selection.referenced
      : source.fields.find((value) => value.startsWith(selection.column + '  '));
    expect(!!find(canvasPrefix + summary + '.'), 'missing selected column or relationship summary');
  }
}

function actionNames(event) {
  return (event.actions ?? []).map((node) => node.name);
}
function verifyActions(event, expected, input, expect) {
  const { command, actions } = event;
  const { op } = command;
  const names = actionNames(event);
  const exact = (...expected) =>
    expect(equal(names, expected), 'wrong action ' + JSON.stringify(names));
  expect(
    (actions ?? []).every((node) => measured(node) && has(node, 'ENABLED')),
    'missing or disabled action target',
  );
  if (op === 'open') {
    if (command.kind === 'all') exact('Schema diagram');
    else if (command.kind === 'database')
      exact('Database actions for ' + command.target, 'Show schema');
    else exact('Actions for ' + command.target, 'Show schema');
  } else if (op === 'inspect') {
    const { table } = expected;
    exact(
      'Tables',
      ...(command.search ? ['Search'] : []),
      table.id,
      table.name + '   ·   ' + count(table.fields.length, 'column') + '   ›',
      '←  Diagram',
    );
    expect(
      actions.at(-2)?.description === 'Inspect selection' &&
        actions.at(-3)?.description.startsWith('Find in diagram.') &&
        measured(event.title) &&
        event.title.name === table.id,
      'wrong column inspector identity',
    );
    if (command.search) expect(actions[1]?.text === command.search, 'search text was not entered');
    expect(
      Array.isArray(event.columns) &&
        equal(
          event.columns.map((n) => n.name),
          table.fields,
        ) &&
        event.columns.every(
          (n, i) =>
            measured(n) &&
            has(n, 'ENABLED') &&
            n.description === 'Show column in diagram' &&
            (!i || n.rect[1] > event.columns[i - 1].rect[1]),
        ),
      'incorrect fields for ' + table.id + ' ' + JSON.stringify(event.columns?.map((n) => n.name)),
    );
  } else if (op === 'link') {
    const { edge } = expected;
    const target =
      command.side === 'source' ? 'From' : command.side === 'target' ? 'To' : edge.label;
    exact('Links', target, ...(command.fit ? ['Fit'] : []));
    const description =
      command.side === 'source'
        ? 'Show source ' + edge.source.id + ', ' + edge.column
        : command.side === 'target'
          ? 'Show referenced table ' + edge.target.id + ', ' + edge.referenced
          : 'Center relationship in diagram';
    expect(actions[1]?.description === description, 'wrong endpoint control');
    expect(
      Array.isArray(event.links) &&
        sameMembers(
          event.links.map((n) => n.name),
          expected.model.links.map((e) => e.label),
        ) &&
        event.links.every(
          (n) =>
            measured(n) && has(n, 'ENABLED') && n.description === 'Center relationship in diagram',
        ),
      'missing, unrelated or repeated relationship controls',
    );
    const row = event.links?.find((n) => n.name === edge.label);
    expect(
      row && actions[1]?.rect?.[1] === row.rect[1],
      'endpoint button belongs to a different relationship',
    );
  } else if (op === 'mark') {
    exact('Tables', ...command.tables.map(() => '+'), 'Show ' + command.tables.length);
    expect(
      command.tables.every(
        (id, i) => actions[i + 1]?.description === 'Include ' + id + ' in selection',
      ) && actions.at(-1)?.description === 'Show marked objects',
      'incorrect object marker',
    );
  } else if (op === 'selected') {
    const prefix = [];
    if (names[0] === '⌄  Queries') prefix.push(names[0]);
    if (names[prefix.length] === '›  pair') prefix.push('›  pair');
    const start = prefix.length;
    exact(
      ...prefix,
      ...command.targets,
      command.targets.length + ' selected    •••',
      'Show schema',
    );
    for (const [i] of command.targets.entries()) {
      const n = actions[start + i];
      expect(
        n?.modifier === 'ctrl' &&
          !has(n, 'SELECTED') &&
          measured(n.marked) &&
          n.marked.name === n.name &&
          has(n.marked, 'SELECTED') &&
          equal(n.point, center(n.rect).map(Math.floor)),
        'wrong contextual selection or pointer',
      );
    }
  } else if (op === 'scope') {
    expect(
      names.length === 2 &&
        actions[0]?.description.startsWith('Change schema scope, ') &&
        names[1] === command.target.replace('$INPUT', input) &&
        actions[1]?.description === 'Show schema',
      'wrong scope control',
    );
  } else if (op === 'click' || op === 'refresh') {
    exact(command.target);
    if (op === 'refresh')
      expect(
        actions[0]?.description ===
          (command.target === 'Retry' ? 'Retry schema refresh' : 'Refresh schema, F5'),
        'wrong refresh control',
      );
  } else if (op === 'key') {
    expect(
      actions?.length === 1 &&
        has(actions[0], 'FOCUSED') &&
        actions[0].name.startsWith(canvasPrefix) &&
        event.key === command.key,
      'keyboard event was not sent to the focused diagram',
    );
  } else if (op === 'delay') exact('Add data source', 'Open by path', 'Open');
  else if (op === 'query') exact('Run all');
  else exact();
}

// Compare the actual compositor pixels at connection ports and at the
// minimap viewport. The report validator checks full PNG structure and CRCs.
function image(bytes) {
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  check(
    bytes.readUInt32BE(0) === 0x89504e47 &&
      bytes[24] === 8 &&
      [2, 6].includes(bytes[25]) &&
      bytes[28] === 0 &&
      width > 0 &&
      height > 0 &&
      width * height <= 4_000_000,
    'Expected an RGB installed schema capture',
  );
  const { data } = PNG.sync.read(bytes);
  return (x, y) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || x >= width || y < 0 || y >= height) return [0, 0, 0];
    const i = 4 * (y * width + x);
    return [data[i], data[i + 1], data[i + 2]];
  };
}
const accent = (rgb) =>
  [
    [162, 175, 255],
    [73, 87, 193],
  ].some((rgb2) => rgb.every((n, i) => near(n, rgb2[i], 22)));
// A 1.2-point viewport stroke can straddle two physical pixels. In that
// case require the blue hue of the accent and at least 80% intensity.
const mapStroke = (rgb) =>
  accent(rgb) ||
  (rgb[2] >= 204 && near(rgb[0], (162 * rgb[2]) / 255, 5) && near(rgb[1], (175 * rgb[2]) / 255, 5));
function colored(pixel, x, y, w, h, match = accent) {
  let result = 0;
  for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) if (match(pixel(x + i, y + j))) result++;
  return result;
}

// The column inspector provides exact text and constraints. Cross-check
// the open diagram itself so an accessible but unpainted card cannot pass.
function verifyCardPixels(view, tables, bytes, expect) {
  const { cards } = facts(view);
  const pixel = image(bytes);
  for (const table of tables) {
    const node = cards.get(table.id);
    if (!node) continue; // checkGraph reports a missing card.
    const [x, y] = node.rect;
    const z = zoomFor(node);
    if (z < 0.6 || z > 1.3) {
      expect(false, 'unreadable fitted card ' + table.id);
      continue;
    }
    for (const [i, field] of table.fields.entries()) {
      const top = y + (48 + 25 * i) * z;
      const dark = pixel(x + 6 * z, top + 12 * z)[0] < 120;
      const text = (rgb) => rgb.every((value) => (dark ? value > 85 : value < 180));
      const ink = (left, width, match) =>
        colored(pixel, x + left * z, top + 3 * z, width * z, 19 * z, match);
      const primary = ink(5, 36, ([r, g, b]) => r > b + 40 && r > g + 20) > 1;
      const secondary = ink(5, 36, ([r, , b]) => b > r + 40) > 1;
      const required =
        colored(pixel, x + 278 * z, top + 8 * z, 8 * z, 9 * z, (rgb) =>
          rgb.every((value) => (dark ? value > 200 : value < 76)),
        ) > 1;
      expect(
        ink(44, 122, text) > 2 &&
          ink(170, 105, text) > 4 &&
          primary === field.includes('Primary key') &&
          secondary === /Foreign key|Unique/.test(field) &&
          required === field.includes('NOT NULL'),
        'unpainted name, type, key or required marker on ' + table.id + ' ' + field,
      );
    }
  }
}

function verifyEdgePixels(view, edge, bytes, tracks, expect) {
  const { cards } = facts(view);
  const pixel = image(bytes);
  // Each foreign key has its own row. Follow that row beyond the left
  // or right border. The referenced end alone should have an arrowhead.
  function port(table, name) {
    const node = cards.get(table.id);
    if (!node) return;
    const index = table.fields.findIndex((field) => field.startsWith(name + '  '));
    const [x, y, w] = node.rect;
    const z = zoomFor(node);
    const row = Math.round(y + z * (60.5 + 25 * index));
    for (const side of [-1, 1]) {
      const at = side < 0 ? x : x + w;
      if (colored(pixel, at + (side < 0 ? -16 : 6), row - 3, 10, 7) < 5) continue;
      const peak = Math.max(
        ...[5, 6, 7, 8].map((d) => colored(pixel, at + side * d * z, row - 8, 1, 17)),
      );
      return { at, side, row, z, arrow: peak >= 7 * z };
    }
  }
  for (const other of edgeLinks) {
    expect(
      !!port(other.source, other.column) === (other === edge),
      'incorrect highlighted path at ' + other.column,
    );
  }
  const from = port(edge.source, edge.column),
    to = port(edge.target, edge.referenced);
  expect(from && to && !from.arrow && to.arrow, 'missing or reversed direction indicator');
  if (!from || !to) return;
  // These three ranks are vertically aligned. Require an actual vertical
  // route between the endpoints, allowing gaps where labels cross the line.
  const top = Math.min(from.row, to.row),
    height = Math.abs(from.row - to.row) + 1;
  check(height <= 4096 && from.z <= 2, 'Invalid schema link geometry');
  let lane = 0,
    best = 0;
  for (let d = 14; d < 130 * from.z; d++) {
    const x = from.at + from.side * d;
    const ink = colored(pixel, x, top, 1, height);
    if (ink > best) {
      lane = x;
      best = ink;
    }
  }
  expect(from.side === to.side && best > height * 0.45, 'selected path is disconnected');
  for (const [id, node] of cards) {
    expect(!overlaps([lane, top, 1, height], node.rect), 'path crosses ' + id);
  }
  const last = tracks.get(edge.source.id);
  expect(last === undefined || !near(last, lane, 3), 'parallel paths share the same lane');
  tracks.set(edge.source.id, lane);
}

function verifyPointer(event, prior, expect) {
  const { command, start, end } = event;
  const { op } = command;
  const current = facts(event.view),
    previous = facts(prior.view);
  const cfg = event.state.config,
    old = prior.state.config;
  const [x, y, w, h] = previous.frame;
  let origin;
  if (op === 'drag') {
    const [left, top, width] = previous.cards.get(command.table).rect;
    origin = [left + Math.floor(width / 2), top + Math.max(2, Math.floor((width * 20) / 292))];
  }
  if (op === 'pan') origin = [x + 9, y + 12];
  if (op === 'map') origin = [x + w - 90, y + h - 59];
  if (op === 'wheel') origin = [x + Math.floor(w * 0.31), y + Math.floor(h * 0.34)];
  expect(
    equal(origin, start) &&
      equal(end, command.delta ? origin.map((v, i) => v + command.delta[i]) : null),
    'wrong pointer coordinates',
  );
  expect(
    equal(previous.frame, current.frame) && cfg.zoom > 0,
    'missing explicit camera or changed canvas',
  );
  const moving = op === 'drag' && !old.locked;
  if (moving) {
    expect(
      cfg.positions.length === 1 && cfg.positions[0].table === command.table,
      'wrong moved object',
    );
    if (old.zoom > 0)
      expect(
        near(cfg.x, old.x, 0.01) && near(cfg.y, old.y, 0.01),
        'drag changed the camera center',
      );
  } else
    expect(equal(old.positions, cfg.positions), 'camera gesture or lock changed a node offset');
  if (op === 'wheel') {
    expect(cfg.zoom > old.zoom && current.zoom > previous.zoom, 'wheel did not zoom in');
    const ratio = old.zoom / cfg.zoom;
    for (const [i, k] of ['x', 'y'].entries()) {
      const anchor = start[i] - center(previous.frame)[i];
      expect(
        near(old[k] + anchor / old.zoom, cfg[k] + anchor / cfg.zoom, 3 / old.zoom),
        'pointer anchor moved',
      );
    }
    expect(ratio > 0 && ratio < 1, 'invalid zoom ratio');
  } else expect(near(cfg.zoom, previous.zoom, 0.0051), 'gesture changed scale');
  // All fitted nodes are visible before the minimap click. The viewport
  // therefore defines its world bounds. The map uses eight pixels of padding.
  const scale = Math.min((164 - 16) / w, (100 - 16) / h);
  const mapDelta = [(x + w - 94 - start[0]) / scale, (y + h - 62 - start[1]) / scale];
  if (op === 'map') {
    expect(
      [...previous.cards.values()].every((node) => inside(node.rect, previous.frame)) &&
        near((old.x - cfg.x) * cfg.zoom, mapDelta[0], 3) &&
        near((old.y - cfg.y) * cfg.zoom, mapDelta[1], 3),
      'overview click disagrees with camera center',
    );
  }
  let checked = 0;
  for (const [id, node] of previous.cards) {
    if (!inside(node.rect, previous.frame, -2)) continue;
    const next = current.cards.get(id);
    const delta = op === 'map' ? mapDelta : moving && id !== command.table ? [0, 0] : command.delta;
    const ratio = op === 'wheel' ? cfg.zoom / old.zoom : 1;
    const projected = node.rect.map((value, i) => {
      if (i >= 2) return value * ratio;
      return op === 'wheel' ? start[i] + (value - start[i]) * ratio : value + delta[i];
    });
    if (!inside(projected, current.frame, -2)) continue;
    expect(
      next && projected.every((value, i) => near(next.rect[i], value, 2.5)),
      'wrong projected motion of ' + id,
    );
    checked++;
  }
  expect(checked > 0, 'no common visible cards for gesture');
}
function verifyMap(view, bytes, expect) {
  const {
    frame: [x, y, w, h],
  } = facts(view);
  const pixel = image(bytes);
  const scale = Math.min((164 - 16) / w, (100 - 16) / h);
  const cx = x + w - 94,
    cy = y + h - 62;
  for (const sign of [-1, 1]) {
    expect(
      colored(pixel, cx - 18, cy + (sign * h * scale) / 2 - 2, 36, 5, mapStroke) >= 30 &&
        colored(pixel, cx + (sign * w * scale) / 2 - 2, cy - 14, 5, 28, mapStroke) >= 22,
      'missing or misplaced minimap viewport',
    );
  }
}

function inputNames(files) {
  return files.flatMap((name) => {
    if (name === 'north' || name === 'south')
      return [1, 2].map((n) => name + '/' + name + '_' + n + '.csv');
    if (name === 'batch') return ['batch/east.csv', 'batch/west.csv'];
    return [name];
  });
}
function registration(manifest, input) {
  return Object.keys(manifest)
    .flatMap((name) => {
      if (name.endsWith('.sql') || name === 'empty.duckdb') return [];
      const path = input + '/' + name;
      if (name === 'company.xlsx')
        return ['Team', 'Office'].map((sheet) => ({ alias: 'company_' + sheet, sheet, path }));
      return [{ alias: name.split('/').at(-1).split('.')[0], sheet: '', path }];
    })
    .sort((a, b) => a.alias.localeCompare(b.alias));
}
function checkQuery(event, expect) {
  const { result, editor, command, grid, defaults, visible } = event;
  const required = command.text === shadow ? 3 : 2;
  const title =
    'Result grid. ' +
    count(result.total, 'row') +
    '. ' +
    count(result.headers.length, 'column') +
    '. Use arrow keys to select a cell.';
  expect(
    editor === command.text &&
      measured(grid) &&
      has(grid, 'READ_ONLY') &&
      grid.name === title &&
      defaults?.catalog === 'shadow' &&
      defaults.schema === 'main' &&
      defaults.search_path === 'shadow.main',
    'wrong active editor, catalog or grid',
  );
  // Read the actual rendered cells as well as the saved preview. The last
  // fields of DESCRIBE may be outside the viewport on a narrower display.
  expect(
    visible?.grid === title &&
      equal(visible.rect, grid.rect) &&
      visible.rows.length === result.total &&
      result.headers.slice(0, required).every((name, i) => {
        const header = visible.headers[i];
        return (
          header &&
          header.label === name + ', ' + result.types[i] + ', column ' + (i + 1) &&
          rect(header.rect) &&
          inside(header.rect, grid.rect) &&
          visible.rows.every((row, j) => {
            const cell = row.cells[i];
            return (
              row.index === String(j + 1) &&
              cell?.text === result.rows[j][i] &&
              rect(cell.rect) &&
              inside(cell.rect, grid.rect) &&
              cell.rect[0] === header.rect[0] &&
              cell.rect[2] === header.rect[2]
            );
          })
        );
      }),
    'live grid and persisted catalog query disagree',
  );
  if (command.text === shadow) {
    expect(
      equal(result.headers, ['db', 'sc', 'decoy']) &&
        equal(result.types, ['VARCHAR', 'VARCHAR', 'INTEGER']) &&
        result.total === 1 &&
        equal(result.rows, [['shadow', 'main', '1']]),
      'shadow.sample_data was not the current source',
    );
    return;
  }
  expect(
    equal(result.headers, ['column_name', 'column_type', 'null', 'key', 'default', 'extra']) &&
      equal(result.types, Array(6).fill('VARCHAR')) &&
      result.total === 4 &&
      equal(
        result.rows.map((row) => row.slice(0, 2)),
        csv.fields.map((value) => value.split('  ').slice(0, 2)),
      ),
    'qualified DESCRIBE returned a different file shape',
  );
}
const signature = (view) =>
  [...facts(view).cards.entries()]
    .map(([table, node]) => [table, node.name, node.rect, has(node, 'SELECTED')])
    .sort((a, b) => a[0].localeCompare(b[0]));

export function verifySchemaTrace(id, events, platform, binary, assets) {
  const sequence = plans[id];
  check(
    sequence && ['linux-x11', 'linux-wayland'].includes(platform) && hash(binary),
    'Unknown schema trace or executable',
  );
  const failures = [],
    observations = [],
    effects = [],
    hosts = [],
    pids = new Set();
  // A damaged recording cannot be scored. Product mismatches retain the
  // original evidence and return a failed result.
  const require = (ok, why) => check(ok, id + ' ' + why);
  const expect = (ok, why) => {
    if (!ok && failures.length < 8 && !failures.includes(why)) failures.push(why);
  };
  const capture = (name, digest) => {
    const bytes = assets.get(name);
    require(bytes &&
      hash(digest) &&
      sha256(bytes) === digest &&
      assets.delete(name), 'missing or changed capture ' + name);
    return bytes;
  };
  const context = {
    selection: empty,
    horizontal: false,
    locked: false,
    input: '',
    pending: false,
    denied: false,
  };
  let active,
    manifest,
    model,
    prior,
    closed,
    tab,
    directory,
    originalMode,
    described,
    interrupted = false;
  let inspections = 0,
    gestures = 0,
    links = 0;
  const diagrams = [],
    tracks = new Map();
  for (const [i, event] of events.entries()) {
    const item = sequence[i];
    require(item &&
      whole(event.ns) &&
      event.ns > (events[i - 1]?.ns ?? 0), 'unexpected or disordered event ' + i);
    const { command } = item,
      { op } = command;
    if (event.event === 'interrupted') {
      const name = sequence.slice(0, i).some((s) => s.command.frame === 'frame.png')
        ? 'interrupted.png'
        : 'frame.png';
      require(i === events.length - 1 &&
        event.step === i &&
        event.name === name &&
        typeof event.reason === 'string' &&
        event.reason.trim(), 'invalid interruption');
      capture(name, event.frame);
      interrupted = true;
      failures.push('Interrupted at ' + op + ' ' + event.reason);
      break;
    }
    require(event.event === op && equal(event.command, command), 'wrong action at step ' + i);
    const bytes = command.frame ? capture(command.frame, event.frame) : undefined;
    require(command.frame || event.frame === undefined, 'unexpected frame');
    if (item.check.model) model = item.check.model;
    verifyActions(event, { ...item.check, model }, context.input, expect);
    if (op === 'launch') {
      const files = command.files ?? [];
      require(!active &&
        whole(event.pid) &&
        !pids.has(event.pid) &&
        event.binary === binary &&
        event.display === platform.slice(6) &&
        event.arch === 'x86_64' &&
        /^Linux \S+/.test(event.os) &&
        typeof event.cpu === 'string' &&
        event.cpu.trim() &&
        /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
        event.cwd.startsWith('/') &&
        event.cwd.endsWith('/' + event.display + '-schema') &&
        event.lock === true &&
        hash(event.owner) &&
        equal(event.files, files), 'invalid installed process, ownership or input paths');
      directory ??= event.cwd;
      require(directory === event.cwd, 'profile path changed');
      context.input = directory + '/inputs/' + id;
      pids.add(event.pid);
      active = event;
      if (files.length) {
        require(!i &&
          event.previous === null &&
          sameMembers(Object.keys(event.inputs), inputNames(files)) &&
          Object.values(event.inputs).every(hash), 'missing original input manifest');
        manifest = event.inputs;
        if (files.includes(file))
          expect(
            manifest[file] ===
              sha256(
                'id,name,age,city\n1,Alice,25,New York\n2,Bob,30,San Francisco\n3,Charlie,35,Chicago\n',
              ),
            'unexpected schema CSV fixture',
          );
        if (files.includes('empty.duckdb'))
          expect(
            measured(event.skipped) &&
              event.skipped.name === 'Skipped empty database   empty.duckdb',
            'the empty attachment was not explicitly skipped',
          );
        continue;
      }
      require(closed &&
        event.previous === closed.workspace &&
        equal(event.inputs, manifest), 'wrong workspace or inputs on restart');
      expect(
        equal(event.state.config, closed.closed.config) &&
          event.state.tab === closed.closed.tab &&
          equal(event.state.diagrams, closed.closed.diagrams),
        'diagram state changed across restart',
      );
      if (id === 'd4436ef076cddd60' || prior.event === 'refresh')
        expect(
          equal(signature(prior.view), signature(event.view)),
          'reopened diagram geometry or selection changed',
        );
      effects.push(
        'Restored tab ' + event.state.tab + ' at ' + event.state.config.zoom.toFixed(3) + '×',
      );
    } else if (op === 'write') {
      const writer = event.writer;
      require(!active &&
        closed &&
        event.lock === false &&
        whole(writer?.pid) &&
        !pids.has(writer.pid) &&
        writer.engine === 'v2.0.1' &&
        writer.sql ===
          'BEGIN; DROP TABLE obsolete; CREATE TABLE replacement(id BIGINT, note VARCHAR); COMMIT;' &&
        event.exit === 0 &&
        equal(event.before, manifest) &&
        equal(Object.keys(event.after), ['evolving.duckdb']) &&
        hash(event.after['evolving.duckdb']) &&
        event.after['evolving.duckdb'] !==
          manifest['evolving.duckdb'], 'missing detached independent DuckDB rewrite');
      pids.add(writer.pid);
      manifest = event.after;
      effects.push('Separate DuckDB ' + writer.engine + ' writer replaced obsolete while detached');
      continue;
    } else require(active, 'input without a running installed process');
    if (op === 'quit') {
      require(active.pid === event.pid &&
        event.driver === active.driver &&
        event.lock === false &&
        event.owner === false &&
        event.exit === 0 &&
        hash(event.workspace) &&
        hash(event.database), 'process failed to exit cleanly or retained ownership');
      expect(equal(event.inputs, manifest), 'source contents changed');
      expect(
        prior && equal(event.state, prior.state) && equal(event.closed, event.state),
        'final saved diagram disagrees with visible state',
      );
      hosts.push(installedHost(active, event, platform));
      closed = event;
      active = undefined;
      continue;
    }
    if (op === 'permission') {
      const grant = command.grant;
      if (!grant) originalMode = event.before;
      require(event.file === command.target &&
        originalMode > 0 &&
        event.before === (grant ? 0 : originalMode) &&
        event.mode === (grant ? originalMode : 0) &&
        event.readable === grant, 'source permission was not changed as requested');
      effects.push(grant ? 'Original file mode restored' : 'Access withdrawn with chmod 000');
      continue;
    }
    if (op === 'delay') {
      // A pending read requests a downgrade of the writer's lease (Linux F_RDLCK).
      require(event.pending === true &&
        event.lease === 0 &&
        event.path === context.input + '/slow' &&
        sameMembers(Object.keys(event.inputs), [
          ...Object.keys(manifest),
          'slow/buffer.csv',
          'slow/large_schema.duckdb',
        ]) &&
        Object.values(event.inputs).every(hash) &&
        Object.keys(manifest).every(
          (key) => event.inputs[key] === manifest[key],
        ), 'missing pending file read or wrong delayed catalog');
      context.pending = true;
      continue;
    }
    if (op === 'query') {
      checkQuery(event, expect);
      if (command.text === describe) {
        described = event.result.rows.map((row) => row.slice(0, 2));
        observations.push(
          'Qualified DESCRIBE returned ' + described.map((pair) => pair.join(' ')).join(', '),
        );
      } else
        observations.push(
          'Current catalog and decoy sample_data row ' + event.result.rows[0]?.join(' / '),
        );
      continue;
    }
    if (op === 'release') {
      require(context.pending &&
        event.released === true &&
        Array.isArray(event.handles) &&
        event.handles.length <= 1 &&
        event.handles.every(
          (name) => name === 'large_schema.duckdb',
        ), 'reader still held a scan or lease');
      context.pending = false;
      manifest = events.find((entry) => entry.event === 'delay').inputs;
      expect(
        equal(signature(event.first), signature(event.view)) &&
          !event.first.some((node) => node.name.startsWith('Loading')),
        'a stale spinner or late node replaced the completed scope',
      );
      effects.push(
        'Completed delayed 60-table registration, released the lease and sampled the settled diagram twice',
      );
    }
    if (op === 'open' || op === 'selected' || op === 'scope' || op === 'mark') {
      context.selection = empty;
      expect(
        event.state.config.zoom === 0 && event.state.config.positions.length === 0,
        'a new scope inherited a stale viewport or dragged table',
      );
      if (op === 'selected' || op === 'open') {
        expect(
          !tab || event.state.tab !== tab,
          'context action did not open the requested diagram',
        );
        tab = event.state.tab;
        diagrams.push(tab);
      }
    }
    if (op === 'click') {
      if (command.target === '→  Horizontal' || command.target === '↓  Vertical') {
        expect(
          event.state.config.zoom === 0 && !event.state.config.positions.length,
          'layout change did not restore automatic placement',
        );
      }
      if (command.target === '→  Horizontal') context.horizontal = true;
      if (command.target === '↓  Vertical') context.horizontal = false;
      if (command.target === 'Lock') context.locked = true;
      if (command.target === 'Fit') {
        expect(
          event.state.config.zoom === 0 && equal(signature(event.view), signature(events[1].view)),
          'Fit did not recover the initial bounds',
        );
      }
    }
    if (op === 'refresh') {
      expect(equal(event.state.config, prior.state.config), 'refresh reset diagram state');
      context.denied = !!item.check.denied;
      if (id === 'schema.denied')
        expect(
          event.readable === !context.denied &&
            Array.isArray(event.handles) &&
            (!context.denied || !event.handles.includes('single_table.duckdb')),
          'unavailable catalog retained a live handle or regained access',
        );
      if (id === 'schema.refresh')
        expect(
          equal(event.state.config, closed.closed.config) &&
            event.state.config.positions.length === 1,
          'the surviving table lost its position or selection',
        );
    }
    if (op === 'key') {
      context.selection =
        command.key === 'Escape'
          ? empty
          : selectedTable(layout, command.key === 'Down' ? 'id' : '');
      expect(
        has(facts(event.view).find(canvasPrefix), 'FOCUSED'),
        'lost keyboard focus after ' + command.key,
      );
      observations.push(
        command.key + ' ' + facts(event.view).find(canvasPrefix)?.name.split('. Left')[0],
      );
    }
    if (op === 'inspect') {
      context.selection = selectedTable(item.check.table);
      inspections++;
      if (described)
        expect(
          equal(
            described,
            event.columns.map((n) => n.name.split('  ').slice(0, 2)),
          ),
          'file columns differ from the qualified DESCRIBE',
        );
    }
    if (op === 'link') {
      context.selection = selectedLink(item.check.edge, command.side);
      if (command.side === 'link') {
        links++;
        observations.push(facts(event.view).find(canvasPrefix)?.name.split('. Left')[0]);
      }
      if (command.fit) {
        expect(event.state.config.zoom === 0, 'relationship was not fitted');
        verifyEdgePixels(event.view, item.check.edge, bytes, tracks, expect);
      }
    }
    if (['drag', 'wheel', 'pan', 'map'].includes(op)) {
      if (op === 'drag' && !context.locked) context.selection = selectedTable(item.check.table);
      verifyPointer(event, prior, expect);
      gestures++;
      if (op === 'drag' && id === 'schema.camera' && !context.locked)
        verifyMap(event.view, bytes, expect);
    }
    require(model &&
      event.state &&
      whole(event.state.tab) &&
      event.state.config &&
      Array.isArray(event.view) &&
      event.view.every(measured) &&
      Array.isArray(event.state.sources), 'incomplete live diagram measurements');
    expect(
      event.state.kind === 'schema' &&
        event.state.tab === tab &&
        sameMembers(event.state.diagrams, diagrams) &&
        new Set(event.state.diagrams).size === diagrams.length,
      'wrong, missing or duplicated schema tab',
    );
    if (id === 'schema.refresh' && ['launch', 'refresh'].includes(op)) {
      const current = facts(event.view).cards;
      const moved = events.find((entry) => entry.event === 'drag');
      expect(
        sameMembers(
          [...current.keys()],
          after.tables.map((table) => table.id),
        ) && equal(current.get(evolving.id)?.rect, facts(moved.view).cards.get(evolving.id)?.rect),
        'replacement missing or surviving card moved after the independent write',
      );
    }
    const actual = [...event.state.sources].sort((a, b) => a.alias.localeCompare(b.alias));
    expect(
      equal(actual, registration(manifest, context.input)),
      'workspace registered the wrong files or aliases',
    );
    expect(
      context.pending === !!item.check.pending && (!context.pending || event.pending === true),
      'a scope switch was observed outside the delayed read',
    );
    if (id === '554191df182b3fdd')
      expect(
        event.tree.every(
          (name) =>
            !name.startsWith('Actions for ') && !/^Database actions for (?!pondpilot$)/.test(name),
        ),
        'empty file leaked into explorer',
      );
    if (op === 'release') {
      require(Array.isArray(event.first) &&
        event.first.every(measured), 'missing first settled diagram');
      checkGraph({ ...event, view: event.first }, model, context, expect);
    }
    checkGraph(event, model, context, expect);
    if (
      op === 'open' &&
      model.tables.length &&
      model.tables.every((table) =>
        sequence.some((step) => step.command.op === 'inspect' && step.check.table === table),
      )
    ) {
      verifyCardPixels(event.view, model.tables, bytes, expect);
    }
    if (item.check.model || op === 'click' || op === 'refresh') {
      const { cards, zoom, find } = facts(event.view);
      const tableNames =
        cards.size > 10
          ? cards.size + ' visible cards'
          : [...cards.keys()].join(', ') || 'no cards';
      const action =
        op === 'click' || op === 'refresh'
          ? command.target
          : op === 'selected'
            ? 'Ctrl+click ' + command.targets.join(' + ')
            : op;
      if (context.pending)
        observations.push(find('Loading schema…')?.name ?? find('Loading…')?.description);
      if (context.denied)
        observations.push(
          find('Incomplete metadata')?.name + ' with ' + find('Retry')?.description,
        );
      if (find('Large schema')) observations.push(find('Large schema').name);
      if (!cards.size && !context.pending)
        observations.push(find('No tables')?.name ?? find('Could not load schema')?.name);
      observations.push(action + ' ' + tableNames + ' at ' + Math.round(100 * zoom) + '%');
    }
    prior = event;
  }
  require((interrupted || (!active && events.length === sequence.length && hosts.length > 0)) &&
    !assets.size, 'incomplete actions, process lifetime or extra evidence');
  require(hosts.every((host) => equal(host, hosts[0])), 'host changed within a schema case');
  if (!interrupted) {
    if (inspections) observations.push(inspections + ' complete column lists');
    if (links) observations.push(count(links, 'directed link') + ' inspected');
    if (id === 'schema.edges')
      observations.push(
        'A–B–C undirected triangle, A → A, two B → A links and isolated. DuckDB cannot add a closing foreign key to create A → B → C → A.',
      );
    if (gestures) observations.push(gestures + ' pointer transforms measured');
    effects.push(
      count(hosts.length, 'clean exit') +
        ', ' +
        count(Object.keys(manifest).length, 'source file') +
        ' matched final hashes, workspace ownership released',
    );
  }
  return {
    host: hosts[0],
    result: failures.length
      ? { status: 'failed', reason: failures.join(' | ') }
      : { status: 'passed', observed: observations.join(' | '), effects: effects.join(' | ') },
  };
}

export function schemaResults(dir, platform, binary, ids = schemaIds) {
  const base = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(base)), new Set(ids), 'Installed schema case folders');
  const cases = [];
  let host;
  for (const id of ids) {
    const folder = join(base, id);
    const [header, ...events] = artifact(folder, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    check(
      header.id === id && header.platform === platform && header.installedSha256 === binary,
      'Mismatched installed schema trace ' + id,
    );
    const assets = new Map(
      readdirSync(folder)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, artifact(folder, name)]),
    );
    const actual = verifySchemaTrace(id, events, platform, binary, assets);
    if (actual.host) {
      host ??= actual.host;
      check(equal(actual.host, host), 'Mixed installed schema hosts');
    }
    cases.push(actual.result);
  }
  check(host, 'No complete installed schema lifetimes on ' + platform);
  return { host, cases };
}
