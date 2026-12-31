// Desktop input goes into the sandbox. Expected results, fixture hashes and
// comparisons between independent observations stay on the host.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { file, installedHost } from './installed.mjs';
import { check, read, sameSet, sha256 } from './source.mjs';

const editor = 'SQL editor';
const home = 'Search or go to…';
const queries = 'Search queries';
const sources = 'Search data sources';
const guide = 'Start data analysis with quick actions';
const newQuery = 'New Query, Ctrl Alt N';
const newPrql = 'New PRQL Query';
const newComparison = 'New Comparison, Ctrl Alt C';
const format = 'Format SQL, Ctrl Shift F';
const remote = 'Add Remote Database, Ctrl Alt D';
const sale = 'sales (sales.csv)';
const sales = 'select 17 as revenue';
const other = 'select 21 as forecast';
const longName = 'ThisIsAVeryLongActionNameThatShouldBeTruncatedInTheSpotlightSearchResults12';
const sample = read('docs/sample-data/regional_sales_metrics_2024.csv');
const hash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const tab = (e) => e.state.tabs[e.state.active];
const library = (e) => [...e.state.tabs, ...e.state.closed].filter((t) =>
  ['script', 'comparison'].includes(t.kind),
);
const names = (items) => items.map((t) => t.name);
const sorted = (items) => [...items].sort();
const focused = (e, name) => equal(names(e.controls.filter((c) => c.focused)), [name]);
const selected = (e, name) => e.controls.some((c) => c.name === name && c.selected);
const visible = (e, name) => e.view.includes(name);
const cases = new Map();
const frame = { frame: 'frame.png' };
const saved = { flush: true };
const grid = { flush: 'grid' };
const settle = { flush: 'sql' };
const step = (command, expect = {}) => ({ command, expect });
const launch = (files = [], expect = {}, opts = {}) => step({ op: 'launch', files, ...opts }, expect);
const quit = (expect = {}) => step({ op: 'quit' }, expect);
const key = (key, expect, opts) => step({ op: 'key', key, ...opts }, expect);
const click = (target, expect, opts) => step({ op: 'click', target, ...opts }, expect);
const paste = (field, text, expect, opts) => step({ op: 'paste', field, text, ...opts }, expect);
const windowSize = (width, height, expect) => step({ op: 'window', size: [width, height] }, expect);
const observe = (expect, opts) => step({ op: 'observe', ...opts }, expect);
const register = (id, files, steps) => {
  check(!cases.has(id), 'Repeated navigation case ' + id);
  const path = steps.flat(Infinity);
  check(path.at(-1).command.op === 'quit', 'Missing installed exit for ' + id);
  check(path.filter((s) => s.command.frame === 'frame.png').length === 1, 'Missing frame for ' + id);
  cases.set(id, { files, path });
};

const atGuide = {
  tabs: ['Start'], active: 'Start', kind: 'guide', show: [guide, 'New Query', 'Go to anything'],
  hide: [editor, home], sources: [],
};
const welcome = (expect, opts) => [
  launch([], { show: ['Get started'], hide: [editor] }),
  click('Get started', { ...atGuide, library: [], ...expect }, { wait: guide, ...saved, ...opts }),
];
const doc = (active, sql, extra) => ({ active, kind: 'script', editor: sql, focus: editor, ...extra });
const create = (name = 'query', opts) =>
  click(name === 'query' ? 'New Query' : 'Create new query', doc(name, ''), { wait: editor, ...saved, ...opts });
const edit = (name, sql, extra, opts) => paste(editor, sql, doc(name, sql, extra), { ...settle, ...opts });
const open = (pointer = false, opts) => {
  const expected = { field: [home, ''], selected: newQuery, show: ['HOME', 'Close Spotlight'] };
  return pointer ? click('Go to anything', expected, opts) : key('ctrl+k', expected, opts);
};
const search = (value, selected, extra, opts) =>
  paste(home, value, { field: [home, value], selected, ...extra }, opts);
const choose = (label, expect, opts = {}, pointer = false) => [
  open(pointer),
  search(label.split(', ')[0], label),
  pointer ? click(label, expect, opts) : key('Return', expect, opts),
];
const runQuery = (headers, rows, extra, opts) =>
  key('ctrl+Return', { result: { headers, rows }, ...extra }, { ...grid, ...opts });
const withPicker = (selection, name, opts) => ({ picker: { response: selection, frame: name + '.png' }, ...saved, ...opts });
const newFromMenu = (name) => [
  open(true), click(newQuery, doc(name, ''), { ...saved, wait: editor }),
];
const switchTo = (name, sql, extra, opts) =>
  click(name, doc(name, sql, { selected: name, ...extra }), { ...saved, ...opts });
const closeToGuide = (name, library, opts) =>
  click('Close ' + name, { ...atGuide, library }, { ...saved, wait: guide, ...opts });
const sameDocument = (prior, name, sql) => (e, marks) => {
  const old = library(marks[prior]).find((t) => t.name === name);
  const actual = library(e).find((t) => t.id === old?.id);
  check(old && actual?.name === name && actual.sql === sql && old.sql === sql, 'Lost ' + name + ' identity or SQL');
  check(actual.runs === old.runs && equal(actual.cache, old.cache), 'Reran or lost the result of ' + name);
};

// Reproduce the actual tab-strip and explorer paths in tab-navigation.spec.
register('08d656182c986532', {}, [
  welcome(), create(), edit('query', 'select 1', { mark: 'original' }),
  closeToGuide('query', ['query'], { frame: 'closed.png' }),
  click('query.sql', doc('query', 'select 1', {
    tabs: ['query'], library: ['query'], verify: sameDocument('original', 'query', 'select 1'),
  }), { ...saved, ...frame }),
  quit({ library: ['query'], active: 'query', unrun: true, verify: sameDocument('original', 'query', 'select 1') }),
]);
register('cce0aee24e5989cb', {}, [
  welcome(), create(), edit('query', 'select 1', { mark: 'original' }),
  create('query_1', { frame: 'empty.png' }),
  switchTo('query', 'select 1', { tabs: ['query', 'query_1'], verify: sameDocument('original', 'query', 'select 1') }, frame),
  quit({ tabs: ['query', 'query_1'], active: 'query', scripts: { query: 'select 1', query_1: '' }, unrun: true }),
]);
for (const [id, viaMenu, first, second] of [
  ['c9092a61fcfd724d', false, 'select 1 as first_query', 'select 2 as second_query'],
  ['1065dc9e1c9d3c8a', true, 'select 3 as spotlight_query_1', 'select 4 as spotlight_query_2'],
]) {
  const make = viaMenu ? newFromMenu : create;
  const both = { tabs: ['query', 'query_1'], scripts: { query: first, query_1: second }, unrun: true };
  register(id, {}, [
    welcome(), make('query'), edit('query', first, { mark: 'first' }),
    make('query_1'), edit('query_1', second, { mark: 'second' }),
    switchTo('query', first, { ...both, verify: sameDocument('first', 'query', first) }, { frame: 'first.png' }),
    switchTo('query_1', second, { ...both, verify: sameDocument('second', 'query_1', second) }, frame),
    quit({ ...both, active: 'query_1' }),
  ]);
}

const guideActions = [
  'New Query', 'Import Queries', 'Add File', 'Add Folder', 'Add Remote Database', 'Go to anything',
];
register('9cceecc0acb2882c', {}, [
  welcome({ show: [guide, ...guideActions], buttons: guideActions }, { ...frame, measure: guideActions }),
  quit({ library: [], tabs: ['Start'], sources: [], unrun: true }),
]);
register('4789baa560866973', {}, [
  welcome(), click('New Query', doc('query', '', { hide: [guide], mark: 'created' }), { ...saved, frame: 'opened.png' }),
  closeToGuide('query', ['query'], frame),
  quit({ tabs: ['Start'], closed: ['query'], unrun: true, verify: sameDocument('created', 'query', '') }),
]);
// The modal deliberately removes the underlying widgets from the accessible
// tree. Compare the actual text strokes on the exposed side of the guide.
function guideBackdrop(e, marks, images) {
  const before = PNG.sync.read(images.get('guide.png'));
  const after = PNG.sync.read(images.get('frame.png'));
  const { rect } = marks.guide.controls.find((c) => c.role === 'button' && c.name === 'Documentation');
  const [x, y, w, h] = rect;
  check(equal(e.window, marks.guide.window) && x > e.window[0] + e.window[2] / 2 + 230 &&
    before.width === after.width && before.height === after.height &&
    x + w <= before.width && y + h <= before.height, 'Guide link is not exposed alongside Spotlight');
  let norm = 0, product = 0, shaded = 0;
  for (let row = y; row < y + h; row++) {
    for (let col = x + 1; col < x + w; col++) {
      const offset = 4 * (row * before.width + col);
      const a = before.data[offset] - before.data[offset - 4];
      const b = after.data[offset] - after.data[offset - 4];
      norm += a * a;
      product += a * b;
      shaded += b * b;
    }
  }
  check(norm > 10_000 && product > 0.9 * Math.sqrt(norm * shaded) &&
    shaded > norm * 0.03 && shaded < norm * 0.85, 'Guide text missing or not dimmed behind Spotlight');
}
register('317888795ab6a996', {}, [
  welcome(), windowSize(1280, 760),
  observe({ mark: 'guide', buttons: ['Documentation', 'Go to anything'] },
    { frame: 'guide.png', measure: ['Documentation', 'Go to anything'] }),
  click('Go to anything', { field: [home, ''], selected: newQuery, hide: [guide, 'Welcome tour', 'Release notes', 'Documentation'],
    tabs: ['Start'], verify: guideBackdrop },
    { index: 1, ...frame }),
  key('Escape', { ...atGuide, focus: 'Go to anything', verify: (e) =>
    check(onlyFocus(e, /^Go to anything$/, 'button').rect[1] - e.window[1] >= 100, 'Focus missed the guide link') }),
  quit({ tabs: ['Start'], library: [], sources: [], unrun: true }),
]);
register('55bce356657c8d11', {}, [
  welcome({ mark: 'guide' }),
  click('Release notes', {
    show: ["What's New", 'PondPilot on your desktop', 'Close   Esc'],
    verify: (e) => {
      check(e.view.some((v) => v.startsWith('Bundled release notes')), 'No offline release notes');
      check(e.view.some((v) => v.startsWith('Each script tab has its own DuckDB session.')), 'Missing release detail');
      check(e.controls.some((c) => c.selected && c.focused && c.name.startsWith('v' + read('native/VERSION').trim())), 'Missing release focus');
    },
  }, { ...frame }),
  click('Got it!', { ...atGuide, focus: 'Release notes', hide: ["What's New", editor] },
    { frame: 'back.png' }),
  quit({ tabs: ['Start'], library: [], sources: [], unrun: true }),
]);

register('557e787167a34ae9', {}, [
  welcome(), windowSize(850, 550), open(true),
  search('&' + longName, 'Create "' + longName + '" query'), key('Return', doc(longName, ''), saved),
  edit(longName, 'select 7', { mark: 'original' }), closeToGuide(longName, [longName]), open(true),
  search('&' + longName, longName + '.sql', {
    verify: (e) => {
      const row = e.controls.find((c) => c.selected && c.name === longName + '.sql');
      check(row?.visible?.endsWith('…') && row.visible.length < longName.length && longName.startsWith(row.visible.slice(0, -1)),
        'Missing visual ellipsis or full accessible name');
      check(row.rect[0] + row.rect[2] <= e.window[0] + e.window[2], 'Row clipped by window');
    },
  }, frame),
  click(longName + '.sql', doc(longName, 'select 7', { verify: sameDocument('original', longName, 'select 7') }), saved),
  quit({ tabs: [longName], library: [longName], unrun: true }),
]);

const three = ['query', 'query_1', 'query_2'];
const scriptTabs = (tabs) => [
  welcome(), tabs.map((name, i) => [create(name), edit(name, 'select ' + (i + 1))]),
  observe({ tabs, active: tabs.at(-1), closeControls: tabs, mark: 'before', unrun: true }, { frame: 'before.png' }),
];
const preserveScripts = (tabs) => (e, marks) => {
  for (const [i, name] of tabs.entries()) sameDocument('before', name, 'select ' + (i + 1))(e, marks);
};
for (const [id, keyboard] of [['d1e3626b410207cd', false], ['9531e6648a31bd8b', true]]) {
  const tabs = three.slice(0, keyboard ? 2 : 3);
  const empty = { ...atGuide, closed: tabs, closeControls: [], hide: [editor, home, 'Tab actions', 'Move Start'],
    verify: preserveScripts(tabs) };
  register(id, {}, [
    scriptTabs(tabs),
    keyboard ? [
      open(), key('Down', { selected: 'Close All Tabs', focus: home }, { repeat: 8 }),
      key('Return', empty, { ...saved, ...frame }),
    ] : choose('Close All Tabs', empty, { ...saved, ...frame }, true),
    quit({ tabs: ['Start'], closed: tabs, unrun: true, verify: preserveScripts(tabs) }),
  ]);
}
for (const [id, index] of [['984d7ace7a760bc5', 0], ['b08661f85a1760cf', 1]]) {
  const name = three[index];
  const text = 'select ' + (index + 1);
  const kept = {
    tabs: [name], active: name, closed: three.filter((n) => n !== name), unrun: true, verify: preserveScripts(three),
  };
  register(id, {}, [
    scriptTabs(three), switchTo(name, text, { tabs: three, closeControls: three }),
    choose('Close All But Active Tab', doc(name, text, { ...kept, selected: name, closeControls: [name] }),
      { ...saved, ...frame }, true),
    quit(kept),
  ]);
}

register('nav.spotlight-create', {}, [
  welcome(), open(), search('&forecast', 'Create "forecast" query', { library: [] }, { frame: 'fallback.png' }),
  key('Return', doc('forecast', '', { tabs: ['forecast'], library: ['forecast'], show: ['forecast.sql'] }),
    { ...frame, ...saved }),
  quit({ active: 'forecast', tabs: ['forecast'], library: ['forecast'], scripts: { forecast: '' }, unrun: true }),
]);
register('nav.spotlight-missing', { 'sales.csv': 'id,value\n1,31\n' }, [
  launch(['sales.csv']), observe({ active: 'sales', kind: 'file', sources: ['sales'], mark: 'source' }, grid),
  choose(format, { active: 'sales', kind: 'file', hide: [editor], show: ['Format SQL is only available in SQL script tabs'] },
    { frame: 'warning.png' }),
  click('Create new query', doc('query', ''), saved), edit('query', 'select 1'),
  choose(format, doc('query', 'SELECT\n  1', { show: ['SQL formatted'], unrun: true }), { ...settle, ...frame }),
  quit({ tabs: ['sales', 'query'], scripts: { query: 'SELECT\n  1' }, unrun: true,
    verify: (e, marks) => check(equal(e.state.tabs[0].cache, tab(marks.source).cache), 'File result changed') }),
]);

// Independent two-sheet OpenXML fixture. Keep zip metadata stable across
// diagnostic runs so command plans and original-byte checks are reproducible.
function workbook() {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const sheets = ['Budget', 'Q4'];
  const xml = {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="' + mime + 'sheet.main+xml"/>' +
      sheets.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="' +
        mime + 'worksheet+xml"/>').join('') + '</Types>',
    '_rels/.rels': '<Relationships xmlns="' + rels + '"><Relationship Id="rId1" Type="' + office +
      '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<workbook xmlns="' + main + '" xmlns:r="' + office + '"><sheets>' +
      sheets.map((name, i) => '<sheet name="' + name + '" sheetId="' + (i + 1) +
        '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="' + rels + '">' +
      sheets.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + office +
        '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '</Relationships>',
  };
  for (const [i, value] of [12, 27].entries()) {
    xml['xl/worksheets/sheet' + (i + 1) + '.xml'] =
      '<worksheet xmlns="' + main + '"><dimension ref="A1:A2"/><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>amount</t></is></c></row>' +
      '<row r="2"><c r="A2" t="n"><v>' + value + '</v></c></row></sheetData></worksheet>';
  }
  const entries = Object.fromEntries(Object.entries(xml).map(([name, text]) => [name, strToU8(text)]));
  return { base64: Buffer.from(zipSync(entries, { mtime: new Date(2024, 0, 1) })).toString('base64') };
}

const data = { 'sales.csv': 'id,value\n1,31\n' };
const mixed = { ...data, 'sales.sql': sales };
const registered = {
  ...data, 'book.xlsx': workbook(), 'rates.duckdb': { from: 'rates.duckdb' },
  'sales.sql': sales, 'forecast.sql': other,
};
const originals = ['sales', 'book_Budget', 'book_Q4', 'rates'];
const tabPair = ['sales', 'forecast'];
const scripts = { sales, forecast: other };
const comparison = 'Comparison';
const menuFixture = { tabs: tabPair, active: 'forecast', closed: [comparison], sources: originals, scripts, unrun: true };
const blank = { left: '', right: '', query_a: false, query_b: false, available: false };
const emptyComparison = {
  kind: 'comparison', comparison: blank, show: ['Select a file or table', 'Run Comparison'],
  hide: ['Comparison Summary', 'Query running', editor],
};
const wizard = {
  show: ['Add files', 'Files & URLs', 'Close'], hide: ['Connecting…', home],
};
const openComparison = (extra, opts) =>
  key('ctrl+alt+c', { ...emptyComparison, ...extra }, { ...saved, ...opts });
const accept = (label, expected, opts) => [
  open(), search(label.split(', ')[0], label), key('Return', expected, { ...saved, ...opts }),
];
const restoreEditor = (extra, opts) => key('Escape', doc('forecast', other, extra), { ...saved, ...opts });
const fixture = [
  launch(Object.keys(registered), {}, { wait: editor }),
  observe({ tabs: tabPair, active: 'forecast', scripts, sources: originals, unrun: true, mark: 'documents' },
    { wait: 'Database actions for rates', ...saved }),
  openComparison({ active: comparison, mark: 'comparison' }),
  click('Close Comparison', { ...menuFixture, editor: other, focus: editor, mark: 'fixture' }, saved),
];
const menu = (id, steps, files = {}) => register('spotlight.' + id, { ...registered, ...files }, [fixture, steps]);
const byName = (e, name, kind) => library(e).find((t) => t.name === name && (!kind || t.kind === kind));
const registration = (state) => state.sources.map(({ recent: _recent, ...source }) => source);
const sameSources = (e, marks) => check(equal(registration(e.state), registration(marks.fixture.state)), 'Changed source file, sheet or folder');
const sameLibrary = (e, marks) => {
  sameSources(e, marks);
  for (const [name, text] of Object.entries(scripts)) sameDocument('fixture', name, text)(e, marks);
  check(byName(e, comparison)?.id === tab(marks.comparison).id, 'Comparison replaced');
};
const closeFixture = (extra) => quit({ ...menuFixture, verify: sameLibrary, ...extra });

menu('script-create-new', [
  open(), search('&quarter totals', 'Create "quarter totals" query', { ...menuFixture }, { frame: 'create.png' }),
  key('Return', doc('quarter totals', '', {
    tabs: [...tabPair, 'quarter totals'], scripts: { ...scripts, 'quarter totals': '' },
    show: ['quarter totals.sql'], mark: 'new',
  }), { ...frame, ...saved }),
  click('Close quarter totals', { tabs: tabPair, closed: [comparison, 'quarter totals'], show: ['quarter totals.sql'] }, saved),
  quit({ tabs: tabPair, active: 'forecast', closed: [comparison, 'quarter totals'], scripts: { ...scripts, 'quarter totals': '' },
    unrun: true, verify: (e, marks) => { sameLibrary(e, marks); sameDocument('new', 'quarter totals', '')(e, marks); } }),
]);
menu('add-remote-database', [
  accept(remote, wizard, frame), restoreEditor({ ...menuFixture, hide: ['Files & URLs'] }), closeFixture(),
]);
menu('add-file', [
  accept('Add File, Ctrl D', doc('forecast', other, { ...menuFixture, verify: sameLibrary }), withPicker('cancel', 'cancel')),
  accept('Add File, Ctrl D', { active: 'approved', kind: 'file', sources: [...originals, 'approved'],
    result: { headers: ['id'], rows: [['91']] } }, withPicker('all', 'choose', { ...grid, ...frame })),
  quit({ tabs: [...tabPair, 'approved'], scripts, sources: [...originals, 'approved'], unrun: true }),
], { 'pick/approved.csv': 'id\n91\n' });
const portfolio = '›   Portfolio';
const quarter = '›   Q4';
menu('add-folder', [
  accept('Add Folder, Ctrl Alt F', { sources: [...originals, 'orders'], hide: ['ignored', '.git'],
    verify: (e) => check(e.view.some((label) => label.startsWith('Actions for /') &&
      label.endsWith('/spotlight.add-folder/pick/Portfolio')), 'Wrong root directory') },
    withPicker('folder', 'choose', { wait: portfolio })),
  click(portfolio, { show: ['⌄   Portfolio', quarter], hide: ['ignored', '.git'] }, { wait: quarter }),
  click(quarter, { show: ['⌄   Q4', 'orders', 'Actions for orders'], hide: ['ignored', '.git'] }, { wait: 'orders', ...frame }),
  quit({ sources: [...originals, 'orders'], scripts, unrun: true,
    verify: (e) => {
      const orders = e.state.sources.find((s) => s.alias === 'orders');
      check(orders?.folder === 'Portfolio' && orders.file === 'orders.csv' &&
        equal(e.state.folders, ['Portfolio']), 'Lost folder registration or nested file');
    } }),
], { 'pick/Portfolio/Q4/orders.csv': 'id\n91\n', 'pick/Portfolio/.git/ignored.csv': 'id\n92\n' });
const imported = { North: 'select 71 as standalone;\n', '東京': "select '東京' as city;\n" };
menu('import-script', [
  accept('Import Queries, Ctrl I', { scripts: { ...scripts, ...imported }, show: ['North.sql', '東京.sql'], unrun: true },
    withPicker('all', 'queries', frame)),
  quit({ scripts: { ...scripts, ...imported }, closed: [comparison], unrun: true, verify: sameLibrary }),
], { 'pick/North.sql': imported.North, 'pick/東京.sql': imported['東京'] });
const shared = { name: 'With tabs', content: "SELECT\t'\\n', '\"', '\\', '$';\n" };
const sharedUrl = 'https://app.pondpilot.io/shared-script/' +
  Buffer.from(gzipSync(strToU8(JSON.stringify(shared)), { mtime: 0 })).toString('base64url');
const linkField = 'Paste a PondPilot link';
menu('import-script-from-url', [
  accept('Import From URL', { ...menuFixture, focus: linkField, show: ['Open shared query', 'Review imported SQL before running it.'] }),
  paste(linkField, sharedUrl, { ...menuFixture, focus: linkField, verify: sameLibrary }, { frame: 'review.png' }),
  click('Open', doc(shared.name, shared.content, { tabs: [...tabPair, shared.name], unrun: true }), { ...saved, ...frame }),
  quit({ scripts: { ...scripts, [shared.name]: shared.content }, closed: [comparison], unrun: true, verify: sameLibrary }),
]);
for (const [id, command, url] of [
  ['documentation', 'Documentation', 'https://github.com/pondpilot/pondpilot/blob/main/README.md'],
  ['report-issue', 'Report an Issue', 'https://github.com/pondpilot/pondpilot/issues'],
]) {
  menu(id, [
    open(), search(command, command, {}, frame),
    key('Return', doc('forecast', other, { ...menuFixture, links: [url], hide: ['Description'], verify: sameLibrary }), saved),
    closeFixture({ links: [url] }),
  ]);
}
menu('keyboard-shortcuts', [
  accept('Keyboard Shortcuts', { ...menuFixture, field: ['Search keyboard shortcuts', ''],
    show: ['KEYBOARD SHORTCUTS', newQuery, newComparison, 'Add File, Ctrl D', remote],
    hide: ['Documentation', 'Report an Issue'] }, frame),
  key('Escape', { field: [home, ''], selected: newQuery, show: ['HOME'] }),
  restoreEditor(menuFixture), closeFixture(),
]);

const pickerData = { 'pick/local.duckdb': { from: 'rates.duckdb' } };
const unicodeSale = '東京 orders';
register('host.file-picker', {
  'pick/private.csv': 'id\n77\n',
  ['pick/approved/' + unicodeSale + '.csv']: 'id\n83\n',
}, [
  welcome(),
  key('ctrl+d', { ...atGuide, verify: (e) => {
    check(!e.handles.length && !e.state.folders.length, 'Denied picker retained a directory or document');
    // The window regains its width as the chooser closes, so the room for the
    // message can differ between the two observations. Both show its start.
    const refusal = e.picker.notice.replaceAll('\n', ' ');
    const shows = (text) => text.startsWith('Cannot read private.csv.') && refusal.startsWith(text.replace(/…$/, ''));
    check(shows(e.picker.visible) && e.view.some(shows), 'Missing visible refusal after the chooser closed');
  } }, withPicker('deny', 'denied', { frame: 'refused.png' })),
  key('ctrl+d', { sources: [unicodeSale], result: { headers: ['id'], rows: [['83']] },
    verify: (e) => check(e.state.sources[0].file === unicodeSale + '.csv',
      'Picker changed the selected Unicode path') }, withPicker('approved', 'selected', { ...grid, ...frame })),
  quit({ sources: [unicodeSale], unrun: true }),
]);
register('nav.ctrl-d', pickerData, [
  welcome(), key('ctrl+d', { ...atGuide, hide: ['Files & URLs'] }, withPicker('cancel', 'local')),
  open(), search('Add Remote Database', remote, { show: ['Ctrl Alt D'] }, { frame: 'hint.png' }),
  key('Return', wizard, frame), key('Escape', atGuide, { wait: guide }),
  key('ctrl+alt+d', wizard), key('Escape', atGuide, { wait: guide }),
  quit({ tabs: ['Start'], library: [], sources: [], unrun: true }),
]);
register('nav.shortcuts', {}, [
  welcome(),
  key('ctrl+f', atGuide, withPicker('cancel', 'files')),
  key('ctrl+alt+f', atGuide, withPicker('cancel', 'folders')),
  key('ctrl+i', atGuide, withPicker('cancel', 'imports')),
  key('ctrl+alt+n', doc('query', '', { tabs: ['query'] }), saved),
  edit('query', 'select 1', { mark: 'query' }), openComparison({ tabs: ['query', comparison] }),
  switchTo('query', 'select 1'), key('ctrl+f', { show: ['Replace', editor], hide: ['Files & URLs'] }, frame),
  key('Escape', doc('query', 'select 1')),
  quit({ tabs: ['query', comparison], sources: [], unrun: true, verify: sameDocument('query', 'query', 'select 1') }),
]);
register('nav.guide-actions', {}, [
  welcome(), create(), edit('query', 'select 99', { mark: 'original' }), closeToGuide('query', ['query']),
  ...['Add File', 'Add Folder', 'Import Queries'].map((label, i) =>
    click(label, { ...atGuide, closed: ['query'], verify: sameDocument('original', 'query', 'select 99') },
      withPicker('cancel', ['files', 'folders', 'queries'][i]))),
  click('Add Remote Database', wizard, { frame: 'remote.png' }), key('Escape', atGuide, { wait: guide }),
  click('New Comparison', emptyComparison, saved), closeToGuide(comparison, ['query', comparison]),
  click('New Query', doc('query_1', ''), saved), closeToGuide('query_1', ['query', 'query_1', comparison]),
  click('Go to anything', { field: [home, ''], selected: newQuery }, { index: 1, ...frame }), key('Escape', atGuide),
  quit({ tabs: ['Start'], sources: [], unrun: true, closed: ['query', 'query_1', comparison],
    verify: sameDocument('original', 'query', 'select 99') }),
]);


const queryField = { field: [queries, ''], show: ['QUERIES', 'Back to Spotlight home'] };
const sourceField = { field: [sources, ''], show: ['DATA SOURCES', 'Back to Spotlight home'] };
const filesPage = () => choose('Data Sources', sourceField);
const scriptsPage = () => choose('Queries', queryField);
const sourceSearch = (name, target, extra, opts) =>
  paste(sources, name, { field: [sources, name], selected: target, ...extra }, opts);
const scriptSearch = (name, target, extra, opts) =>
  paste(queries, name, { field: [queries, name], selected: target, ...extra }, opts);
const preview = (name, headers, rows, extra) =>
  ({ active: name, kind: 'file', result: { headers, rows }, hide: [editor, home], ...extra });
const salesTable = { headers: ['id', 'value'], rows: [['1', '31']] };
const selectSales = [
  open(), search('/sales', sale, { show: ['/  Files'], hide: ['sales.sql'] }),
  key('Return', preview('sales', salesTable.headers, salesTable.rows), grid),
];
const q4 = 'book_Q4 (book.xlsx::Q4)';
const budget = 'book_Budget (book.xlsx::Budget)';
const chooseSheet = [
  filesPage(),
  sourceSearch('book.xlsx', budget, { show: [budget, q4] }, { frame: 'sheets.png' }),
  click(q4, preview('book_Q4', ['amount'], [['27.0']], { mark: 'sheet' }), { ...grid, frame: 'q4.png' }),
];
const bOnly = { ...blank, right: '"pondpilot"."main"."sales"' };
const pickB = [
  click('Select a file or table', { show: ['Choose Source B', 'Spotlight'] }, { index: 1 }),
  click('Spotlight', { field: [sources, ''], show: ['Choose Source B'] }),
  sourceSearch('/sales', sale, { hide: ['sales.sql'], show: ['Choose Source B', '/  Files'] }, { frame: 'source-b.png' }),
  click(sale, { kind: 'comparison', comparison: bOnly, hide: [sources, 'Query running', 'Comparison Summary'] }, saved),
];
function visitedOnly(before, after, name, group = 'file') {
  const times = (e) => {
    if (group === 'table') return { ...e.state.tableAccess };
    const rows = group === 'file' ? e.state.sources : library(e);
    return Object.fromEntries(rows.map((row) => [row.alias ?? row.name, row.recent]));
  };
  const initial = times(before);
  const changed = times(after);
  check(BigInt(changed[name] ?? 0) > BigInt(initial[name] ?? 0), 'No recency update for ' + name);
  delete initial[name];
  delete changed[name];
  check(equal(initial, changed), 'Another ' + group + ' gained recency');
}
const mode = (prefix, extra) => {
  const script = prefix === '&';
  const target = script ? 'Search for Queries, &' : 'Search for Files, /';
  const searchLabel = script ? 'sales.sql' : sale;
  const hide = script ? sale : 'sales.sql';
  return [
    click(target, { field: [home, prefix], show: ['Back to Spotlight home', script ? '&  Queries' : '/  Files'] }),
    paste(home, 'sales', { field: [home, prefix + 'sales'], selected: searchLabel,
      show: [searchLabel], hide: [hide, comparison], ...extra }, { append: true, ...frame }),
  ];
};
const modes = {
  field: [home, '?'], selected: 'Search for Queries, &', show: ['?  Modes', 'Search for Files, /'],
};
for (const [id, prefix] of [['search-scripts', '&'], ['search-data-sources', '/']]) {
  menu(id, [
    open(), click('Show search modes', modes),
    mode(prefix, { ...menuFixture, verify: (e, marks) => check(equal(e.state, marks.fixture.state), 'Search mutated the workspace') }),
    prefix === '&' ? [
      restoreEditor({ ...menuFixture, hide: [home], verify: sameLibrary }),
      open(), restoreEditor(menuFixture), closeFixture(),
    ] : [
      key('Return', preview('sales', salesTable.headers, salesTable.rows, {
        tabs: [...tabPair, 'sales'], verify: (e, marks) => {
          visitedOnly(marks.fixture, e, 'sales');
          check(tab(e).binding === 'sales' && !tab(e).preview && equal(library(e), library(marks.fixture)),
            'Wrong file, preview mode or query activity');
        },
      }), { ...grid, frame: 'opened.png' }),
      quit({ tabs: [...tabPair, 'sales'], active: 'sales', kind: 'file', scripts, unrun: true, verify: sameLibrary }),
    ],
  ]);
}

menu('data-sources', [
  chooseSheet, filesPage(), sourceSearch('rates.main.prices', 'prices, rates.main', { hide: [budget, q4] }, { frame: 'table.png' }),
  key('Return', preview('prices', ['id', 'multiplier'], [['1', '10'], ['2', '20'], ['3', '30']], {
    tabs: [...tabPair, 'book_Q4', 'prices'], verify: (e, marks) => {
      check(tab(e).object === '"rates"."main"."prices"' && !tab(e).preview, 'Wrong qualified relation');
      check(tab(marks.sheet).binding === 'book_Q4' && equal(e.state.tabs[2], tab(marks.sheet)), 'Worksheet preview replaced');
    },
  }), { ...grid, ...frame }),
  quit({ tabs: [...tabPair, 'book_Q4', 'prices'], closed: [comparison], scripts, unrun: true, verify: sameLibrary }),
]);
menu('scripts', [
  scriptsPage(), scriptSearch('Comparison', comparison, { show: ['Comparisons'], hide: ['sales.sql'] }),
  key('Return', emptyComparison, saved), pickB, click('Close Comparison', menuFixture, saved),
  click('Close sales', { tabs: ['forecast'], closed: ['sales', comparison] }, saved),
  scriptsPage(), scriptSearch('sales', 'sales.sql', { hide: [sale, comparison] }, { frame: 'query.png' }),
  key('Return', doc('sales', sales, { verify: sameDocument('fixture', 'sales', sales) }), saved),
  scriptsPage(), scriptSearch('Comparison', comparison, { show: ['Comparisons'] }, { frame: 'comparison.png' }),
  key('Return', { active: comparison, comparison: bOnly, show: ['Run Comparison'], hide: ['Query running', 'Comparison Summary'] },
    { ...saved, ...frame }),
  quit({ tabs: ['forecast', 'sales', comparison], closed: [], scripts, comparison: bOnly, unrun: true, verify: sameLibrary }),
]);

const forecastResult = { headers: ['forecast'], rows: [['21']] };
const populated = runQuery(forecastResult.headers, forecastResult.rows, { mark: 'result', active: 'forecast' });
const unsaved = other + '\n-- unsaved change';
const preservedResult = (e, marks) => {
  const before = tab(marks.result);
  const actual = byName(e, 'forecast');
  check(before.id === actual?.id && equal(before.cache, actual.cache) && actual.runs === before.runs,
    'Prior query ran again or lost its cached result');
  sameDocument('fixture', 'sales', sales)(e, marks);
  sameSources(e, marks);
};
menu('settings', [
  populated, edit('forecast', unsaved, { mark: 'edited' }),
  accept('Settings, Ctrl ,', { focus: 'Search settings', show: ['Back to workspace'], hide: [editor], verify: preservedResult },
    { frame: 'settings.png' }),
  click('Back to workspace', doc('forecast', unsaved, { tabs: tabPair, result: forecastResult, verify: preservedResult }),
    { ...frame, ...saved }),
  quit({ tabs: tabPair, active: 'forecast', scripts: { ...scripts, forecast: unsaved }, verify: preservedResult }),
]);
menu('create-new-script', [
  populated, accept(newQuery, doc('query', '', { tabs: [...tabPair, 'query'], verify: preservedResult }), frame),
  quit({ active: 'query', tabs: [...tabPair, 'query'], scripts: { ...scripts, query: '' },
    verify: (e, marks) => {
      preservedResult(e, marks);
      check(!tab(e).runs && !tab(e).cache.headers.length && tab(e).id !== tab(marks.result).id, 'New query inherited prior results');
    } }),
]);
menu('create-new-prql-script', [
  populated, accept(newPrql, doc('query', '', { tabs: [...tabPair, 'query'], hide: ['Downloading PRQL support'], verify: preservedResult }), frame),
  quit({ active: 'query', tabs: [...tabPair, 'query'], scripts: { ...scripts, query: '' },
    verify: (e, marks) => {
      preservedResult(e, marks);
      check(tab(e).language === 'prql' && !byName(e, 'forecast').language, 'New query is not in PRQL, or the prior one is');
      check(!tab(e).runs && !tab(e).cache.headers.length && tab(e).id !== tab(marks.result).id, 'New query inherited prior results');
    } }),
]);
menu('create-new-comparison', [
  selectSales, observe({ mark: 'source' }, { frame: 'source.png' }),
  accept(newComparison, { ...emptyComparison, active: 'Comparison_1', tabs: [...tabPair, 'sales', 'Comparison_1'],
    closed: [comparison], hide: [...emptyComparison.hide, home] }, frame),
  quit({ kind: 'comparison', comparison: blank, active: 'Comparison_1', tabs: [...tabPair, 'sales', 'Comparison_1'],
    closed: [comparison], unrun: true, scripts,
    verify: (e, marks) => {
      sameLibrary(e, marks);
      check(equal(e.state.tabs[2], tab(marks.source)), 'Active table preview replaced');
    } }),
]);
menu('format-sql', [
  edit('forecast', 'select 1'), choose(format, doc('forecast', 'SELECT\n  1', { show: ['SQL formatted'], unrun: true }),
    { ...settle, frame: 'formatted.png' }),
  key('ctrl+z', doc('forecast', 'select 1', { unrun: true }), settle),
  selectSales, observe({ mark: 'sales' }),
  choose(format, { active: 'sales', kind: 'file', show: ['Format SQL is only available in SQL script tabs'],
    verify: (e, marks) => check(equal(tab(e), tab(marks.sales)), 'Formatted a source') }, frame),
  quit({ tabs: [...tabPair, 'sales'], scripts: { ...scripts, forecast: 'select 1' }, unrun: true, verify: sameSources }),
]);

const noJobs = (e) => {
  check(!visible(e, 'Query running') && !visible(e, 'Cancel') && !e.spill.length &&
    !e.handles.some((n) => n.endsWith('.csv') || n.endsWith('.xlsx')), 'Abandoned jobs, spill files or source readers');
};
menu('close-all-tabs', [
  click('Close sales', { tabs: ['forecast'], closed: ['sales', comparison] }, saved),
  selectSales, choose('Explore schema', { active: 'Schema', kind: 'schema', tabs: ['forecast', 'sales', 'Schema'] }, saved),
  scriptsPage(), scriptSearch('Comparison', comparison),
  key('Return', { ...emptyComparison, tabs: ['forecast', 'sales', 'Schema', comparison] }, { ...saved, frame: 'four.png' }),
  choose('Close All Tabs', { active: 'Start', tabs: ['Start'], kind: 'guide', show: [guide], closeControls: [],
    closed: ['forecast', 'sales', comparison], verify: noJobs }, { ...saved, ...frame }, true),
  quit({ tabs: ['Start'], closed: ['forecast', 'sales', comparison], scripts, unrun: true, verify: sameLibrary }),
]);
menu('close-all-but-active-tab', [
  openComparison({ active: 'Comparison_1' }), switchTo('forecast', other),
  key('ctrl+Home'), key('shift+End', { focus: editor, mark: 'selection',
    verify: (e) => check(equal(e.fields[editor].selection, [0, other.length]), 'No initial selection') },
    { ...saved, frame: 'selection.png' }),
  choose('Close All But Active Tab', doc('forecast', other, {
    tabs: ['forecast'], closed: ['sales', comparison, 'Comparison_1'], closeControls: ['forecast'],
    verify: (e, marks) => {
      noJobs(e);
      check(equal(e.fields[editor], marks.selection.fields[editor]), 'Lost caret or selection');
    },
  }), { ...saved, ...frame }, true),
  quit({ tabs: ['forecast'], scripts, closed: ['sales', comparison, 'Comparison_1'], unrun: true, verify: sameLibrary }),
]);

register('nav.spotlight-mode', mixed, [
  launch(Object.keys(mixed), {}, { wait: editor }),
  observe({ active: 'sales', tabs: ['sales'], sources: ['sales'], editor: sales, mark: 'initial' }, saved),
  open(), search('?', 'Search for Queries, &', modes), mode('&'),
  click('Back to Spotlight home', { field: [home, ''], selected: newQuery }),
  search('sales?', 'Search for Queries, &', { show: ['Search for Files, /'] }),
  click('Search for Files, /', { field: [home, '/'], show: ['/  Files'] }),
  paste(home, 'sales', { field: [home, '/sales'], selected: sale, hide: ['sales.sql'] }, { append: true, frame: 'files.png' }),
  click('Back to Spotlight home', { field: [home, ''], selected: newQuery }),
  search('Queries', 'Queries'), key('Return', queryField),
  key('Escape', { field: [home, ''], show: ['HOME'], hide: [queries, 'Choose Source A', 'Choose Source B'] }),
  key('Escape', doc('sales', sales, { hide: [home] })),
  open(), key('Escape', doc('sales', sales)),
  quit({ tabs: ['sales'], library: ['sales'], sources: ['sales'], unrun: true,
    verify: sameDocument('initial', 'sales', sales) }),
]);

register('nav.spotlight-compare', mixed, [
  launch(Object.keys(mixed), {}, { wait: editor }), observe({ sources: ['sales'], mark: 'initial' }, saved),
  openComparison({ active: comparison, mark: 'comparison' }),
  click('Select a file or table', { show: ['Choose Source A', 'Spotlight'] }),
  click('Spotlight', { field: [sources, ''], show: ['Choose Source A'] }),
  sourceSearch('/sales', sale, { hide: ['sales.sql'] }, { frame: 'source-a.png' }),
  click('Close Spotlight', { comparison: blank, focus: 'Spotlight', show: ['Choose Source A', 'Back'], hide: [sources],
    verify: sameDocument('comparison', comparison, '') }),
  click('Back', emptyComparison), pickB,
  open(), search('&sales', 'sales.sql', { hide: [sale, 'Choose Source A', 'Choose Source B'], comparison: bOnly }, frame),
  key('Return', doc('sales', sales), saved),
  quit({ tabs: ['sales', comparison], unrun: true, sources: ['sales'], verify: (e, marks) => {
    sameDocument('initial', 'sales', sales)(e, marks);
    sameDocument('comparison', comparison, '')(e, marks);
    check(equal(e.state.tabs[1].comparison, bOnly), 'Ordinary Spotlight wrote to the comparison');
  } }),
]);
register('nav.spotlight-actions', registered, [
  fixture, chooseSheet, scriptsPage(), scriptSearch('Comparison', comparison),
  key('Return', { ...emptyComparison, active: comparison }, saved),
  switchTo('forecast', other), choose('Show Minimap', doc('forecast', other, { minimap: true }), saved),
  choose('Hide Minimap', doc('forecast', other, { minimap: false }), saved),
  edit('forecast', 'select 1'),
  choose(format, doc('forecast', 'SELECT\n  1', { show: ['SQL formatted'], minimap: false }), { ...frame, ...settle }),
  quit({ active: 'forecast', tabs: [...tabPair, 'book_Q4', comparison], unrun: true, closed: [],
    scripts: { ...scripts, forecast: 'SELECT\n  1' }, verify: (e, marks) => {
      sameSources(e, marks);
      check(byName(e, comparison).id === tab(marks.comparison).id, 'Duplicated comparison');
      check(equal(e.state.tabs[2], tab(marks.sheet)), 'Changed sheet result');
    } }),
]);

const sampleName = 'regional_sales_metrics_2024';
const [columns, ...csvRows] = sample.trimEnd().split(/\r?\n/).map((line) => line.split(','));
const sampleTable = { headers: columns, rows: csvRows.map((row) => row.map((value, i) => i === 4 ? String(Number(value)) : value)) };
// With the explorer open at 1280px, only four whole 200px columns fit.
// Check the full saved relation and every header in its actual viewport.
const sampleWindow = (left) => ({
  kind: 'file', active: sampleName, result: sampleTable, columns: [left, left + 4],
  tabs: [sampleName], sources: [sampleName],
});
const sampleGrid = 'Result grid. 36 rows. 8 columns. Use arrow keys to select a cell.';
const panRight = (expect, opts) => step({ op: 'pan', target: sampleGrid, ...opts }, expect);
const sampleQuery = 'SELECT region, sum(total_revenue) AS revenue FROM pondpilot.main.' + sampleName + ' GROUP BY 1 ORDER BY 1';
const totals = { headers: ['region', 'revenue'], rows: [['North', '799080'], ['South', '664680'], ['West', '719220']] };
register('nav.sample', {}, [
  welcome(), windowSize(1280, 720),
  click('Try sample sales data', { ...sampleWindow(0), mark: 'sample',
    show: ['2024-01', 'North', '54,774', '653'] }, { ...grid, frame: 'source.png' }),
  choose('Open sample data', { ...sampleWindow(0),
    verify: (e, marks) => check(tab(e).id === tab(marks.sample).id, 'Sample opened a second time') }, grid),
  [1, 2, 3].map((left) => panRight(sampleWindow(left))),
  panRight({ ...sampleWindow(4), show: ['83.88', '81', '15,974', '46'] },
    { frame: 'right.png' }),
  click('Create new query', doc('query', ''), saved), edit('query', sampleQuery),
  runQuery(totals.headers, totals.rows, { active: 'query', sources: [sampleName] }, frame),
  quit({ active: 'query', tabs: [sampleName, 'query'], sources: [sampleName], result: totals,
    verify: (e) => check(e.state.sources[0].file === sampleName + '.csv' && e.state.tabs[0].cache.total === 36,
      'Missing offline sample') }),
]);

const longSql = '-- ' + 'W'.repeat(270) + '\n' +
  Array.from({ length: 147 }, (_, i) => 'SELECT ' + i + ' AS row_' + i + ';').join('\n');
const mapScript = { ...scripts, forecast: longSql };
const mapped = (minimap, extra) => doc('forecast', longSql, { minimap, unrun: true, ...extra });
const firstLineEnd = (minimap, mark, verify) => [
  key('ctrl+Home', mapped(minimap, { verify: (e) => check(e.fields[editor].caret === 0, 'Missing document start') })),
  key('End', mapped(minimap, { mark, verify }), { frame: mark + '.png' }),
];
menu('toggle-minimap', [
  edit('forecast', longSql), firstLineEnd(false, 'wide', (e) =>
    check(e.fields[editor].caret > 20 && e.fields[editor].caret < 270, 'First line did not wrap')),
  choose('Show Minimap', mapped(true), saved),
  firstLineEnd(true, 'narrow', (e, marks) => {
    const difference = marks.wide.fields[editor].caret - e.fields[editor].caret;
    check(difference >= 5 && difference <= 12, 'Minimap did not reserve its column');
  }),
  step({ op: 'map', target: editor, ...frame }, mapped(true, {
    verify: (e, marks) => check(e.fields[editor].caret === marks.narrow.fields[editor].caret,
      'Minimap changed the insertion point'),
  })),
  step({ op: 'point', target: editor, ...saved }, mapped(true, {
    verify: (e) => {
      const row = longSql.slice(0, e.fields[editor].caret).split('\n').length;
      check(row >= 105 && row <= 118, 'Minimap did not navigate to the selected line');
    },
  })),
  quit({ ...menuFixture, scripts: mapScript, minimap: true }),
  launch([], { ...menuFixture, scripts: mapScript, minimap: true, editor: longSql }, { wait: editor }),
  choose('Hide Minimap', mapped(false), saved),
  firstLineEnd(false, 'restored', (e, marks) =>
    check(e.fields[editor].caret === marks.wide.fields[editor].caret, 'Minimap did not return the text column')),
  quit({ ...menuFixture, scripts: mapScript, minimap: false, verify: (e, marks) => {
    sameSources(e, marks);
    sameDocument('narrow', 'forecast', longSql)(e, marks);
  } }),
]);

const ctrl = (e, name) => e.controls.find((c) => c.name === name);
const editorRect = (e) => ctrl(e, editor).rect;
const model = 'select 13 as margin';
const modelFiles = { ...data, 'Model.sql': model };
const margin = { headers: ['margin'], rows: [['13']] };
const modelTabs = { tabs: ['Model', 'sales'], active: 'Model', scripts: { Model: model }, sources: ['sales'], result: margin };
const layout = (extra) => ({ ...modelTabs, editor: model, selected: 'Model', ...extra });
const stillModel = (e, marks) => {
  sameDocument('initial', 'Model', model)(e, marks);
  const previous = marks.initial.state.tabs[1];
  check(equal(e.state.tabs[1], previous) && equal(previous.cache, { ...salesTable, total: 1 }), 'File result or identity changed');
};
const resized = (e, marks) => {
  stillModel(e, marks);
  check(e.state.sidebar === marks.resized.state.sidebar && e.state.prefs.lines === marks.resized.state.prefs.lines,
    'Explorer or editor dimension was not restored');
};
register('nav.layout', modelFiles, [
  launch(Object.keys(modelFiles), {}, { wait: editor }), windowSize(1280, 720), selectSales, switchTo('Model', model),
  runQuery(margin.headers, margin.rows, layout({ mark: 'initial' }), { frame: 'reference.png' }),
  step({ op: 'drag', target: 'Resize explorer with the left and right arrows', by: [40, 0], ...saved },
    layout({ mark: 'sidebar', verify: (e, marks) => {
      stillModel(e, marks);
      const before = editorRect(marks.initial);
      const after = editorRect(e);
      check(e.state.sidebar === marks.initial.state.sidebar + 40 && after[0] === before[0] + 40 &&
        after[2] === before[2] - 40, 'Explorer resize did not reflow the editor');
    } })),
  step({ op: 'drag', target: 'Resize SQL editor', by: [0, -44], ...saved },
    layout({ mark: 'resized', verify: (e, marks) => {
      stillModel(e, marks);
      check(e.state.prefs.lines === marks.sidebar.state.prefs.lines - 2 &&
        editorRect(e)[3] === editorRect(marks.sidebar)[3] - 44, 'Editor resize did not move the divider by two lines');
    } })),
  key('ctrl+b', layout({ hide: ['Search explorer'], verify: (e, marks) => {
    stillModel(e, marks);
    check(e.state.sidebar === 0 && editorRect(e)[2] > editorRect(marks.initial)[2], 'Explorer did not collapse');
  } }), { ...saved, frame: 'collapsed.png' }),
  key('ctrl+b', layout({ show: ['Search explorer'], verify: resized }), saved),
  windowSize(850, 550), switchTo('Model', model, layout({ verify: (e, marks) => {
    stillModel(e, marks);
    check(editorRect(e)[2] >= 500 && editorRect(e)[3] >= 22, 'Editor inaccessible at minimum size');
  } }), { frame: 'minimum.png' }),
  windowSize(1280, 720, layout({ verify: resized })),
  quit({ ...modelTabs, verify: resized }),
  launch([], {}, { wait: editor }), windowSize(1280, 720),
  switchTo('Model', model, layout({ verify: (e, marks) => {
    resized(e, marks);
    check(equal(editorRect(e), editorRect(marks.resized)), 'Wrong editor bounds after relaunch');
  } }), frame),
  quit({ ...modelTabs, verify: resized }),
]);

const months = { 'January.csv': 'month\n1\n', 'February.csv': 'month\n2\n', 'March.csv': 'month\n3\n', 'Model.sql': model };
const permanent = ['Model', comparison, 'Schema'];
const showSchema = (extra, opts) => choose('Explore schema', { active: 'Schema', kind: 'schema', ...extra }, { ...saved, ...opts });
const openPreview = (name, month, tabs, extra, opts) =>
  click(name, preview(name, ['month'], [[month]], { tabs, preview: true, mark: name, ...extra }),
    { region: 'explorer', ...grid, ...opts });
const keepTabs = (e, marks) => {
  const rows = e.state.tabs;
  const expected = marks.permanent.state.tabs;
  check(rows.slice(0, 3).every((t, i) => equal(t, expected[i]) && !t.preview), 'Replaced a permanent tab');
  check(new Set(rows.map((t) => t.id)).size === rows.length &&
    rows.every((t, i) => t.preview === (i === rows.length - 1)), 'Incorrect preview ownership');
};
const pinnedTabs = [...permanent, 'February', 'March'];
function tabIcons(e, marks, images) {
  keepTabs(e, marks);
  const image = PNG.sync.read(images.get('frame.png'));
  const masks = [];
  for (const name of pinnedTabs.slice(0, 4)) {
    const title = e.controls.find((c) => c.name === name && c.rect[1] - e.window[1] < 100);
    const glyph = ctrl(e, 'Move ' + name);
    check(title?.role === 'button' && title.rect[2] > 0 && glyph?.role === 'button', 'Missing tab controls for ' + name);
    const [x, y, w, h] = glyph.rect;
    check(x >= 0 && x + w <= title.rect[0] && y === title.rect[1] && y + h <= image.height && w > 0 && h > 0,
      'Missing visible tab glyph for ' + name);
    const mask = [];
    for (let row = y; row < y + h; row++) {
      const i = 4 * (image.width * row + x);
      for (let col = 0; col < w; col++) {
        const j = i + 4 * col;
        mask.push([0, 1, 2].some((n) => Math.abs(image.data[j + n] - image.data[i + n]) > 30));
      }
    }
    check(mask.filter(Boolean).length >= 8 && masks.every((prev) =>
      prev.filter((bit, i) => mask[i] !== bit).length > 8), 'Missing or duplicate tab glyph ' + name);
    masks.push(mask);
  }
}
register('nav.preview', months, [
  launch(Object.keys(months), {}, { wait: editor }), windowSize(1280, 720), openComparison(),
  showSchema({ tabs: permanent, mark: 'permanent' }),
  openPreview('January', '1', [...permanent, 'January'], { verify: keepTabs }, { frame: 'first.png' }),
  openPreview('February', '2', [...permanent, 'February'], { verify: (e, marks) => {
    keepTabs(e, marks);
    check(tab(e).id !== tab(marks.January).id && !e.state.closed.length, 'Previous preview survived');
  } }),
  step({ op: 'double', target: 'February', region: 'tab', ...saved, frame: 'pinned.png' },
    preview('February', ['month'], [['2']], { preview: false, mark: 'pin',
      verify: (e, marks) => check(tab(e).id === tab(marks.February).id, 'Pin replaced the file') })),
  openPreview('March', '3', pinnedTabs, { verify: tabIcons },
    { ...frame, measure: pinnedTabs.flatMap((name) => [name, 'Move ' + name]) }),
  quit({ tabs: pinnedTabs, active: 'March', preview: true, closed: [], verify: (e, marks) => {
    keepTabs(e, marks);
    check(equal(e.state.tabs[3], tab(marks.pin)) && equal(tab(e), tab(marks.March)), 'Saved pin or preview changed');
  } }),
]);

const abc = { 'A.sql': 'select 1 as a', 'B.sql': 'select 2 as b', 'C.sql': 'select 3 as c' };
const bResult = { headers: ['b'], rows: [['2']] };
const onB = (tabs, extra) => doc('B', abc['B.sql'], { tabs, selected: 'B', ...extra });
const move = (target, to, expect, opts, op = 'drag') =>
  step({ op, target: 'Move ' + target, to: 'Move ' + to, region: 'tab', ...saved, ...opts }, expect);
function tabStrip(e) {
  const order = names(e.state.tabs);
  const handles = e.controls.filter((c) => c.role === 'button' && c.name.startsWith('Move ') &&
    c.rect[1] - e.window[1] < 100 && c.rect[2] > 0 && c.rect[3] > 0).sort((a, b) => a.rect[0] - b.rect[0]);
  const visibleTabs = handles.map((c) => c.name.slice(5));
  const start = order.indexOf(visibleTabs[0]);
  check(start >= 0 && visibleTabs.includes(tab(e).name) &&
    equal(order.slice(start, start + handles.length), visibleTabs), 'Displayed tabs disagree with saved order');
  if (order.length === 3) check(equal(order, visibleTabs), 'Some tabs were hidden after the drag');
}
const savedOrder = (e, marks) => {
  if (e.command.op !== 'quit') tabStrip(e);
  const previous = marks.order.state.tabs;
  for (const t of e.state.tabs) {
    const before = previous.find((v) => v.id === t.id);
    check(before && t.name === before.name && t.kind === before.kind && t.sql === before.sql &&
      equal(t.cache, before.cache) && t.runs === before.runs && t.caret === before.caret &&
      t.anchor === before.anchor, 'Document no longer follows its tab ' + t.name);
  }
};
function cancelledDrag(e, marks, images) {
  savedOrder(e, marks);
  const indicator = (image, [x, y, w]) => {
    check(x >= 0 && y >= 14 && x + w <= image.width && y < image.height, 'Off-screen drag indicator');
    for (let row = y - 14; row < y; row++) {
      let gold = 0;
      for (let col = x; col < x + w; col++) {
        const color = image.data.readUIntBE(4 * (row * image.width + col), 3);
        if (color === 0xf7b987 || color === 0x9d500e) gold++;
      }
      if (gold >= w * 0.9) return true;
    }
    return false;
  };
  for (const name of ['before.png', 'dragging.png', 'frame.png']) {
    const image = PNG.sync.read(images.get(name));
    check(!indicator(image, e.button.rect) && indicator(image, e.to.rect) === (name === 'dragging.png'),
      'Wrong tab drop indicator in ' + name);
  }
}
register('nav.drag-cancel', abc, [
  launch(Object.keys(abc), {}, { wait: editor }),
  switchTo('B', abc['B.sql'], { tabs: ['A', 'B', 'C'], mark: 'order' }, { frame: 'before.png' }),
  move('B', 'C', onB(['A', 'B', 'C'], { unrun: true, verify: cancelledDrag }), frame, 'abort'),
  move('B', 'C', onB(['A', 'C', 'B'], { unrun: true, verify: savedOrder }), { frame: 'dropped.png' }),
  quit({ active: 'B', tabs: ['A', 'C', 'B'], unrun: true, verify: savedOrder }),
]);

const many = { ...data, ...abc, 'D.sql': 'select 4', 'E.sql': 'select 5', 'F.sql': 'select 6' };
const rest = ['E', 'F', 'sales', comparison, 'Schema'];
const moved = ['A', 'C', 'D', 'B', ...rest];
const orderedB = (tabs, extra) => onB(tabs, { result: bResult, verify: (e, marks) => {
  savedOrder(e, marks);
  check(equal(e.fields[editor], marks.order.fields[editor]), 'Reorder lost the editor selection');
}, ...extra });
register('nav.reorder', many, [
  launch(Object.keys(many), {}, { wait: editor }), windowSize(1280, 720),
  selectSales, openComparison({ comparison: { ...blank, left: '"pondpilot"."main"."sales"' } }),
  showSchema({ hide: ['Close A'] }),
  key('ctrl+2', onB(['A', 'B', 'C', 'D', ...rest], { hide: ['Close Schema'] }), saved),
  runQuery(bResult.headers, bResult.rows), key('ctrl+Home'), key('Right', {}, { repeat: 2 }),
  key('shift+End', onB(['A', 'B', 'C', 'D', ...rest], {
    mark: 'order', verify: (e) => check(equal(e.fields[editor].selection, [2, abc['B.sql'].length]), 'No initial selection'),
  }), { ...saved, frame: 'before.png' }),
  move('B', 'C', orderedB(['A', 'C', 'B', 'D', ...rest]), { frame: 'pointer.png' }),
  key('ctrl+shift+Page_Down', orderedB(moved), { ...saved, frame: 'keyboard.png' }),
  key('ctrl+9', { active: 'Schema', selected: 'Schema', hide: ['Close A'], verify: savedOrder }, saved),
  key('ctrl+1', doc('A', abc['A.sql'], { selected: 'A', hide: ['Close Schema'], verify: savedOrder }), saved),
  key('ctrl+4', orderedB(moved), saved), quit({ tabs: moved, active: 'B', verify: savedOrder, mark: 'shutdown' }),
  launch([], { focus: editor }, { wait: editor }), observe({ tabs: moved, selected: 'B', active: 'B', focus: editor, result: bResult,
    verify: (e, marks) => {
      savedOrder(e, marks);
      check(equal(e.state.tabs.map((t) => t.recent), marks.shutdown.state.tabs.map((t) => t.recent)),
        'Restoring focus recorded a spurious visit');
      check(equal(e.fields[editor], marks.order.fields[editor]), 'Caret or selection not restored');
    } }, { ...saved, ...frame }),
  key('ctrl+9', { active: 'Schema', selected: 'Schema' }, saved), key('ctrl+4', orderedB(moved), saved),
  quit({ tabs: moved, active: 'B', verify: savedOrder }),
]);

const editedA = abc['A.sql'] + '\n-- edited before close';
const contextB = step({ op: 'context', target: 'B' },
  { show: ['Close tabs to the left', 'Close tabs to the right', 'Close tab'], active: 'B' });
const savedA = sameDocument('edited', 'A', editedA);
register('nav.close', { ...data, 'A.sql': abc['A.sql'], 'B.sql': abc['B.sql'] }, [
  launch(['sales.csv', 'A.sql', 'B.sql'], {}, { wait: editor }), selectSales, switchTo('A', abc['A.sql']),
  edit('A', editedA, { mark: 'edited' }), switchTo('B', abc['B.sql'], { tabs: ['A', 'B', 'sales'] }),
  contextB, click('Close tabs to the left', onB(['B', 'sales'], { closed: ['A'], verify: savedA }),
    { ...saved, frame: 'left.png' }),
  contextB, click('Close tabs to the right', onB(['B'], { closed: ['A'], verify: (e, marks) => {
    savedA(e, marks);
    noJobs(e);
  } }), { ...saved, frame: 'right.png' }),
  contextB, click('Close tab', { tabs: ['Start'], active: 'Start', closed: ['A', 'B'], show: [guide], verify: savedA },
    { ...saved, frame: 'empty.png' }),
  click('A.sql', doc('A', editedA, { tabs: ['A'], closed: ['B'], verify: savedA }), { ...saved, ...frame }),
  quit({ tabs: ['A'], active: 'A', closed: ['B'], unrun: true,
    scripts: { A: editedA, B: abc['B.sql'] }, verify: savedA }),
]);

// Fail the exclusive workspace acquisition before the main view mounts.
// Keep a valid, saved script on disk. A second attempt can then exercise
// the actual recovery button after the transient lock is released.
const healthy = 'select 42 as recovered';
const recovery = 'PondPilot is already open';
const recoveryActions = ['Close this window', 'Take over'];
const refused = 'Cannot request a handoff. Close the first window or check permissions.';
const blocked = (e, marks) => {
  check(e.workspace === marks.original.workspace && equal(e.state, marks.original.state),
    'A failed startup modified the original workspace');
};
register('5b96cabb40419db1', {
  'Recovery.sql': healthy, 'unrelated/workspace.json': '{"preserve":"unrelated"}\n',
}, [
  launch(['Recovery.sql'], {}, { wait: editor }),
  observe({ active: 'Recovery', editor: healthy }, saved), quit({ mark: 'original', unrun: true }),
  launch([], {
    mark: 'blocked', show: [recovery, 'Taking over saves the other window’s work and pauses it here.'],
    buttons: recoveryActions, hide: [guide, editor, 'Send report'], verify: blocked,
  }, { blocked: true, wait: recovery, measure: recoveryActions, frame: 'fallback.png' }),
  click('Take over', { show: [recovery, refused, ...recoveryActions], hide: [editor, guide],
    verify: (e, marks) => { blocked(e, marks); check(e.lock, 'Startup failure was not reproduced'); } },
    { wait: refused, ...frame }),
  step({ op: 'unlock' }, { show: [refused, 'Take over'], verify: (e, marks) => {
    blocked(e, marks);
    check(e.lock === false, 'Workspace contention persisted');
  } }),
  click('Take over', { tabs: ['Recovery'], active: 'Recovery', editor: healthy, hide: [recovery, refused], unrun: true,
    verify: (e, marks) => {
      check(e.lock && e.pid === marks.blocked.pid, 'A different process recovered the workspace');
      sameDocument('original', 'Recovery', healthy)(e, marks);
    } }, { recover: true, wait: editor, frame: 'recovered.png' }),
  quit({ tabs: ['Recovery'], closed: [], scripts: { Recovery: healthy }, unrun: true,
    verify: sameDocument('original', 'Recovery', healthy) }),
]);

const orderLibrary = {
  orders_south: 'select 4 as south', orders_north: 'select 3 as north',
  orders: 'select 1 as current_order', orders_archive: 'select 2 as old_order',
};
const setup = [
  'CREATE TABLE pondpilot.main.orders AS SELECT 901 AS id;',
  'CREATE TABLE pondpilot.main.orders_archive AS SELECT 902 AS id;',
  'SELECT 1 AS ready;',
].join('\n');
const orderTable = (name) => name + ', pondpilot.main';
const qualified = (name) => '"pondpilot"."main"."' + name + '"';
const originalQueries = ['orders.sql', 'orders_archive.sql', 'orders_north.sql', 'orders_south.sql'];
const originalTables = ['orders', 'orders_archive'].map(orderTable);
const reversedPair = ([first, second, ...tail]) => [second, first, ...tail];
const visibleButtons = (e) => e.controls.filter((c) => c.role === 'button' && c.rect[2] > 0 && c.rect[3] > 0)
  .sort((a, b) => a.rect[1] - b.rect[1]);
function inOrder(e, options) {
  const buttons = visibleButtons(e);
  const rows = buttons.filter((c) => options.includes(c.name));
  check(equal(names(rows), options) && rows.every((c, i) => !i || c.rect[1] > rows[i - 1].rect[1]),
    'Incorrect order for ' + options.join(' > '));
  check(selected(e, options[0]), 'First result not selected');
}
const queryHit = (chosen, order, before) => [
  open(), search('&ord', order[0], { mark: before, hide: originalTables, verify: (e) => inOrder(e, order) }),
  click(chosen + '.sql', doc(chosen, orderLibrary[chosen], { verify: (e, marks) => {
    visitedOnly(marks[before], e, chosen, 'query');
    check(equal(e.state.tableAccess, marks[before].state.tableAccess), 'Opening a query changed table recency');
  } }), saved),
];
const tableHit = (chosen, order, before) => [
  open(), search('/ord', order[0], { mark: before, hide: originalQueries, verify: (e) => inOrder(e, order) }),
  click(orderTable(chosen), preview(chosen, ['id'], [[chosen === 'orders' ? '901' : '902']], {
    verify: (e, marks) => {
      check(tab(e).object === qualified(chosen), 'Wrong qualified table');
      visitedOnly(marks[before], e, qualified(chosen), 'table');
      check(equal(library(e), library(marks[before])), 'Table selection changed a saved query');
    },
  }), grid),
];
const recentOrder = reversedPair(originalQueries);
const recentTables = reversedPair(originalTables);
const orderSession = {
  scripts: { Setup: setup, ...orderLibrary }, closed: ['orders_north', 'orders_south'],
  tabs: ['Setup', 'orders', 'orders_archive', 'orders', 'orders_archive'],
};
register('nav.spotlight-lru', { 'Setup.sql': setup }, [
  launch(['Setup.sql'], { closed: Object.keys(orderLibrary) }, { closed: orderLibrary, wait: editor }),
  runQuery(['ready'], [['1']], { active: 'Setup' }, { objects: '2 objects' }),
  queryHit('orders', originalQueries, 'queries'), queryHit('orders_archive', originalQueries, 'again'),
  tableHit('orders', originalTables, 'tables'), tableHit('orders_archive', originalTables, 'more'),
  quit({ ...orderSession, mark: 'prior' }),
  launch([], { ...orderSession, verify: (e, marks) => {
    check(equal(e.state.tableAccess, marks.prior.state.tableAccess) &&
      equal(library(e), library(marks.prior)), 'Relaunch changed document recency');
  } }, { objects: '2 objects' }),
  open(), search('&ord', recentOrder[0], { mark: 'queryOrder', hide: originalTables,
    verify: (e) => {
      inOrder(e, recentOrder);
      check(['orders_north', 'orders_south'].every((n) => byName(e, n).recent === '0'), 'Unopened tie was not preserved');
    } }, { frame: 'queries.png' }),
  key('Down', { selected: 'orders.sql' }),
  key('Return', doc('orders', orderLibrary.orders, { verify: (e, marks) => {
    visitedOnly(marks.queryOrder, e, 'orders', 'query');
    check(equal(e.state.tableAccess, marks.prior.state.tableAccess), 'Query selection changed table recency');
  } }), saved),
  open(), search('/ord', recentTables[0], { mark: 'tableOrder', hide: originalQueries,
    verify: (e) => inOrder(e, recentTables) }, frame),
  key('Down', { selected: orderTable('orders') }),
  key('Return', preview('orders', ['id'], [['901']], { verify: (e, marks) => {
    visitedOnly(marks.tableOrder, e, qualified('orders'), 'table');
    check(equal(library(e), library(marks.tableOrder)), 'Table selection changed query recency');
  } }), grid),
  open(), search('&ord', originalQueries[0], { verify: (e) => inOrder(e, originalQueries) }),
  search('/ord', originalTables[0], { verify: (e) => inOrder(e, originalTables) }), key('Escape'),
  quit({ ...orderSession, active: 'orders', kind: 'file', verify: sameDocument('prior', 'Setup', setup) }),
]);

const unicode = ('Résumé Profit Trend — 東京 ' + 'édition trimestrielle '.repeat(3)).slice(0, 75).trimEnd().padEnd(75, 'é');
const competitor = 'Regional Portfolio Target';
const full = unicode + '.sql';
const manyQueries = {
  ...Object.fromEntries(Array.from({ length: 112 }, (_, i) => ['Ledger ' + String(i).padStart(3, '0'), 'select ' + i])),
  [unicode]: 'select 701 as exact_name', [competitor]: 'select 702 as alternate',
};
const lineName = (n) => 'Ledger ' + String(n).padStart(3, '0') + '.sql';
const last = Object.keys(manyQueries).length;
const readSelection = (e, name, count) => {
  const on = e.controls.filter((c) => c.selected);
  check(on.length === 1 && on[0].name === name && on[0].rect[3] > 0 &&
    on[0].rect[1] + on[0].rect[3] <= e.window[1] + e.window[3], 'Hidden or ambiguous Spotlight selection');
  check(e.announcements.some((text) => text.includes(name) && text.endsWith(count)), 'Missing full announcement for ' + name);
};
const longResult = (position) => (e) => {
  readSelection(e, full, position);
  const row = ctrl(e, full);
  check(row.visible?.endsWith('…') && row.visible.length < full.length && full.startsWith(row.visible.slice(0, -1)),
    'Long Unicode label lost display truncation or accessible name');
};
const scrollSpotlight = (delta, mark, verify, name) =>
  step({ op: 'wheel', target: 'Scroll Spotlight results', delta, frame: name + '.png' },
    { mark, focus: home, field: [home, '&'], verify });
const firstRow = (e) => Number(names(visibleButtons(e)).find((name) => /^Ledger \d{3}\.sql$/.test(name))?.slice(7, 10));
register('nav.spotlight-long', {}, [
  launch([], { ...atGuide, library: Object.keys(manyQueries), mark: 'unopened' },
    { closed: manyQueries, listen: true, wait: guide }),
  windowSize(850, 550), open(),
  key('Down', { selected: 'Data Sources', show: ['Navigate'], focus: home,
    verify: (e) => check(e.announcements.some((text) => text.startsWith('Navigate, Data Sources ')),
      'Group change was not announced') }, { repeat: 11, frame: 'heading.png' }),
  search('&', lineName(0), { show: ['Queries', last + ' results'], mark: 'start',
    verify: (e) => {
      readSelection(e, lineName(0), '1 of ' + last);
      check(firstRow(e) === 0 && !visible(e, lineName(30)), 'Results are not windowed');
    } }),
  key('Up', { selected: full, focus: home, verify: longResult(last + ' of ' + last) }, { frame: 'last.png' }),
  key('Down', { selected: lineName(0), focus: home, verify: (e) => readSelection(e, lineName(0), '1 of ' + last) }),
  key('Page_Down', { selected: lineName(7), focus: home, verify: (e) => readSelection(e, lineName(7), '8 of ' + last) }),
  key('Page_Up', { selected: lineName(0), focus: home }),
  scrollSpotlight(6, 'lower', (e) => check(firstRow(e) > 0, 'No downward pointer scroll'), 'lower'),
  scrollSpotlight(-6, 'upper', (e, marks) =>
    check(firstRow(e) < firstRow(marks.lower), 'No upward pointer scroll'), 'upper'),
  search('&rpt', competitor + '.sql', { show: [full, '2 results'], verify: (e) => inOrder(e, [competitor + '.sql', full]) }),
  key('Down', { selected: full, verify: longResult('2 of 2') }, { frame: 'acronym.png' }),
  search('&resume', full, { show: ['1 result'], hide: [competitor + '.sql'], verify: longResult('1 of 1') }, frame),
  key('Return', doc(unicode, manyQueries[unicode], { tabs: [unicode], verify: (e, marks) => {
    visitedOnly(marks.unopened, e, unicode, 'query');
    sameDocument('unopened', unicode, manyQueries[unicode])(e, marks);
  } }), saved),
  quit({ active: unicode, scripts: manyQueries, unrun: true, verify: (e, marks) =>
    visitedOnly(marks.unopened, e, unicode, 'query') }),
]);

// A real broken result tab. The sequence distinguishes a second read from
// redisplaying the first error and does not depend on the UI's error wording.
const brokenSetup = [
  'CREATE SEQUENCE pondpilot.main.attempts;',
  "CREATE VIEW pondpilot.main.damaged AS SELECT error('damaged result attempt ' || " +
    "nextval('pondpilot.main.attempts'))::INTEGER AS id;",
  'SELECT 42 AS healthy;',
].join('\n');
const revisedSetup = brokenSetup + '\n-- Keep this draft';
const intactResult = { headers: ['healthy'], rows: [['42']] };
const intact = (extra) => doc('Healthy', revisedSetup, {
  hide: ['Retry', 'Show in editor'], result: intactResult, verify: sameDocument('draft', 'Healthy', revisedSetup), ...extra,
});
const damaged = (attempt) => ({
  kind: 'file', active: 'damaged', tabs: ['Healthy', 'damaged'], show: ['Retry', 'Close damaged'], hide: [editor],
  verify: (e, marks) => {
    sameDocument('draft', 'Healthy', revisedSetup)(e, marks);
    check(e.view.some((text) => text.includes('Invalid Input Error: damaged result attempt ' + attempt)) &&
      !e.view.some((text) => text.startsWith('Result grid.')), 'Missing error or stale damaged view attempt ' + attempt);
  },
});
register('nav.tab-error', { 'Healthy.sql': brokenSetup }, [
  launch(['Healthy.sql'], {}, { wait: editor }),
  runQuery(intactResult.headers, intactResult.rows, { active: 'Healthy' }, { objects: '1 object' }),
  edit('Healthy', revisedSetup, { mark: 'draft', result: intactResult }),
  open(), search('/damaged', orderTable('damaged')),
  key('Return', damaged(1), { wait: 'Retry', ...saved, ...frame }),
  switchTo('Healthy', revisedSetup, intact({ verify: (e, marks) => {
    sameDocument('draft', 'Healthy', revisedSetup)(e, marks);
    check(!e.view.some((text) => text.includes('damaged result attempt 1')), 'Failure leaked onto the healthy result');
  } }), { frame: 'healthy.png' }),
  click('damaged', damaged(1), { region: 'tab', wait: 'Retry', ...saved }),
  click('Retry', damaged(2), { wait: 'Retry', ...saved, frame: 'retried.png' }),
  click('Close damaged', intact({ tabs: ['Healthy'] }), { wait: editor, ...saved, frame: 'restored.png' }),
  key('ctrl+Home', intact({ verify: (e, marks) => {
    sameDocument('draft', 'Healthy', revisedSetup)(e, marks);
    check(e.fields[editor].caret === 0, 'Healthy tab ignored navigation');
  } })),
  quit({ tabs: ['Healthy'], active: 'Healthy', closed: [], result: intactResult,
    verify: sameDocument('draft', 'Healthy', revisedSetup) }),
]);

const cancelSql = 'SELECT sum(i + j) FROM range(10000000) a(i), range(500000) b(j)';
const completeSql = 'SELECT sum(i % 5) AS checksum FROM range(7500000000) AS t(i)';
const jobs = { 'Complete.sql': completeSql, 'CancelMe.sql': cancelSql };
const completeResult = { headers: ['checksum'], rows: [['15000000000']] };
const renderedChecksum = '15,000,000,000';
const cancelled = 'Query cancelled.';
const running = (active) => ({
  active, show: ['Query running', 'Cancel'], selected: active,
  verify: (e) => check(e.view.some((t) => /^Running(?:…| +\d+%)$/.test(t)), 'Missing active progress for ' + active),
});
const finished = (e) => {
  const stopped = byName(e, 'CancelMe');
  check(stopped?.runs === 1 && equal(stopped.cache, { headers: [], rows: [], total: 0 }) &&
    byName(e, 'Complete')?.runs === 1, 'Unexpected rerun or partial cancelled result');
};
register('nav.notification', jobs, [
  launch(Object.keys(jobs), {}, { wait: editor }),
  key('ctrl+Return', running('CancelMe'), { wait: 'Cancel' }),
  click('Complete', doc('Complete', completeSql, { show: ['Query running'], hide: ['Cancel'] }), { region: 'tab', ...saved }),
  key('ctrl+Return', running('Complete'), { wait: 'Cancel', frame: 'running.png' }),
  click('CancelMe', running('CancelMe'), { region: 'tab', wait: 'Cancel', ...saved }),
  click('Cancel', { active: 'CancelMe', show: [cancelled, 'Query running'], hide: ['Cancel'] },
    { wait: cancelled, frame: 'cancelled.png' }),
  click(cancelled, { show: ['Workspace status', cancelled, 'Copy details'], hide: ['Cancel'] },
    { wait: 'Workspace status', frame: 'notice.png' }),
  key('Escape', { show: [cancelled, 'Query running'], hide: ['Workspace status', 'Copy details', 'Cancel'],
    active: 'CancelMe', selected: 'CancelMe' },
    { wait: editor }),
  // The other query must still be running when the notice closes. It can
  // finish between that observation and the switch back to its tab.
  click('Complete', { active: 'Complete', selected: 'Complete', verify: (e) => {
    if (visible(e, 'Query running')) {
      check(visible(e, 'Cancel'), 'Surviving query lost its Cancel control');
      running('Complete').verify(e);
    } else {
      check(!visible(e, 'Cancel') && visible(e, renderedChecksum) &&
        equal(tab(e).cache, { ...completeResult, total: 1 }), 'Surviving query stopped without its result');
    }
  } }, { region: 'tab', ...saved }),
  observe({ active: 'Complete', result: completeResult, show: [renderedChecksum], hide: ['Cancel', 'Query running', cancelled],
    verify: (e) => { finished(e); noJobs(e); } }, { flush: 'done', ...frame }),
  open(), key('Escape', doc('Complete', completeSql, { result: completeResult, verify: finished })),
  quit({ tabs: ['Complete', 'CancelMe'], active: 'Complete', result: completeResult,
    scripts: { Complete: completeSql, CancelMe: cancelSql }, verify: finished }),
]);

const regular = { motion: true, contrast: false, scale: 1 };
const contrast = { motion: true, contrast: true, scale: 1.5 };
const reduced = { motion: false, contrast: false, scale: 1 };
const textContrast = (image, rect) => {
  const [x, y, w, h] = rect;
  check(x >= 0 && y >= 0 && x + w <= image.width && y + h <= image.height, 'Control clipped by display');
  const level = (byte) => {
    const v = byte / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const light = [];
  for (let row = y + 2; row < y + h - 2; row++) {
    for (let col = x + 4; col < x + w - 4; col++) {
      const i = 4 * (row * image.width + col);
      light.push(0.2126 * level(image.data[i]) + 0.7152 * level(image.data[i + 1]) + 0.0722 * level(image.data[i + 2]));
    }
  }
  light.sort((a, b) => a - b);
  // Require multiple foreground pixels so a lone caret cannot stand in
  // for a readable label. Avoid borders and edge antialiasing.
  check(light.length > 50 && (light.at(-15) + 0.05) / (light[14] + 0.05) >= 4.5, 'Insufficient rendered text contrast');
};
const onlyFocus = (e, regex, role) => {
  const targets = e.controls.filter((c) => c.focused);
  const c = targets[0];
  check(targets.length === 1 && regex.test(c.name) && (!role || c.role === role) &&
    c.rect[2] > 0 && c.rect[3] > 0 && c.rect[0] >= e.window[0] &&
    c.rect[0] + c.rect[2] <= e.window[0] + e.window[2] && c.rect[1] >= e.window[1] &&
    c.rect[1] + c.rect[3] <= e.window[1] + e.window[3], 'Wrong or hidden keyboard focus ' + regex);
  return c;
};
function outlined(e, images, control) {
  const image = PNG.sync.read(images.get(e.command.frame));
  const [x, y, w, h] = control.rect;
  check(x >= 0 && y >= 0 && w > 10 && h > 2 && x + w <= image.width && y + h <= image.height,
    'Clipped focus indicator for ' + control.name);
  for (const row of [y, y + h - 1]) {
    let accent = 0;
    for (let col = x; col < x + w; col++) {
      const color = image.data.readUIntBE(4 * (row * image.width + col), 3);
      if (color === 0xa2afff || color === 0x4957c1) accent++;
    }
    check(accent > 0.85 * w, 'Missing rendered outline for ' + control.name);
  }
}
function tabFocus(images, previous, current, [x, y, w, h]) {
  // The active tab stays selected in both images. Keyboard focus adds
  // the toolkit ring around its title, distinct from the selection stripe.
  const before = PNG.sync.read(images.get(previous));
  const after = PNG.sync.read(images.get(current));
  check(before.width === after.width && before.height === after.height &&
    y >= 4 && y + h + 4 <= after.height && x >= 0 && x + w <= after.width, 'Clipped tab title');
  for (const row of [y - 3, y + h + 2]) {
    let changed = 0;
    for (let col = x; col < x + w; col++) {
      const offset = 4 * (row * after.width + col);
      if ([0, 1, 2].some((c) => Math.abs(before.data[offset + c] - after.data[offset + c]) > 45)) changed++;
    }
    check(changed > 0.7 * w, 'Tab title did not gain a visible keyboard focus ring');
  }
  textContrast(after, [x, y, w, h]);
}
// Verify the exact visible line in the composited image, independently of
// the reported AT-SPI selection. A line at this zoom has 8 px of leading.
function paintedSelection(e, images, high = false, row = 0) {
  const image = PNG.sync.read(images.get(e.command.frame));
  const [x, top, w] = editorRect(e);
  const [first, last] = e.fields[editor].selection;
  const size = e.state.prefs.font_size;
  const y = top + row * (size + 8);
  const color = (col, row) => {
    const offset = 4 * (row * image.width + col);
    return image.data.readUIntBE(offset, 3);
  };
  const palette = high ? [0x122f5b, 0xc5dbff] : [0x35416b, 0xe1e6ff];
  const selected = color(x + 70, y + 1);
  check(palette.includes(selected), 'Selected SQL was not highlighted in the requested palette');
  const band = (row) => {
    let width = 0;
    for (let col = x + 32; col < x + w; col++) {
      if (color(col, row) === selected) width++;
    }
    return width;
  };
  const width = band(y + 1);
  check(width >= (last - first) * size * 0.5 && width <= (last - first) * size * 0.7 &&
    band(y + size + 9) < 3, 'Painted selection did not cover the chosen line');
  check(color(x + w - 31, y + 1) !== color(x + w - 31, y + size + 9), 'No active line focus indicator');
  textContrast(image, [x + 52, y, width, size + 6]);
}
const traverse = (seek, backwards, verify, opts) =>
  step({ op: 'traverse', key: backwards ? 'shift+Tab' : 'Tab', seek, ...opts }, {
    verify: (e, marks, images) => {
      const c = onlyFocus(e, new RegExp(seek));
      check(e.traversed.length > 0 && e.traversed.at(-1).name === c.name && e.traversed.every((s) =>
        s.focused && s.name && s.role && s.rect[2] > 0 && s.rect[3] > 0), 'Missing keyboard traversal');
      verify?.(e, marks, images);
    },
  });
const a11yFiles = { 'sales.csv': 'region,revenue\nNorth,12\nWest,38\n', 'Model.sql': model };
const salesResult = { headers: ['region', 'revenue'], rows: [['North', '12'], ['West', '38']] };
const gridFocus = /^Result grid\./;
const chartFocus = /^.+ chart, 2 points\./;
const diagramFocus = /^Schema diagram,/;
const stripFocus = /^Open tabs\. sales selected\./;
const contrastSwitch = 'High contrast SQL colors';
const highContrastKeys = [
  key('ctrl+comma', { focus: 'Search settings', hide: [editor] }, { wait: 'Search settings' }),
  paste('Search settings', 'high contrast', { field: ['Search settings', 'high contrast'],
    show: [contrastSwitch], selected: 'SQL Editor' }),
  traverse('^' + contrastSwitch + '$', false, (e) => {
    check(onlyFocus(e, /^High contrast SQL colors$/, 'check box').checked === false &&
      e.state.prefs.high_contrast === false, 'High contrast must start disabled');
  }),
  key('Return', { focus: contrastSwitch, verify: (e) =>
    check(ctrl(e, contrastSwitch).checked === true && e.state.prefs.high_contrast === true,
      'High contrast SQL switch did not take effect') }, { ...saved, frame: 'contrast-settings.png' }),
  key('Escape', { field: ['Search settings', ''] }),
  key('Escape', doc('Model', model), { wait: editor }),
];
const accessibleRun = (high) => {
  const suffix = high ? 'contrast' : 'standard';
  const reference = (name) => ({ frame: suffix + '-' + name + '.png' });
  const typeSize = high ? 18 : 14;
  return [
    launch(high ? [] : Object.keys(a11yFiles), { active: 'Model', editor: model, focus: editor, mark: suffix },
      { reader: true, listen: true, desktop: high ? contrast : regular, wait: 'Actions for sales' }),
    windowSize(1280, 720),
    high ? highContrastKeys : [],
    choose('Filter explorer', { focus: 'Filter by name', show: ['Actions for sales'], verify: (e, marks, images) =>
      outlined(e, images, onlyFocus(e, /^Filter by name$/, 'entry')) }, { wait: 'Filter by name', ...reference('filter') }),
    traverse('^sales$', false, (e, marks, images) => {
      const c = onlyFocus(e, /^sales$/, 'button');
      check(c.rect[0] < e.state.sidebar, 'Focus missed the explorer');
      textContrast(PNG.sync.read(images.get(e.command.frame)), c.rect);
    }, reference('explorer')),
    key('Return', { active: 'sales', selected: 'sales', tabs: ['Model', 'sales'], result: salesResult }, grid),
    traverse(stripFocus.source, false, (e, marks, images) => {
      const strip = onlyFocus(e, stripFocus, 'panel');
      check(strip.rect[1] - e.window[1] < 100 && selected(e, 'sales'), 'Missing active tab or visible tab strip');
      outlined(e, images, strip);
    }, reference('strip')),
    traverse('^sales$', false, (e, marks, images) => {
      const c = onlyFocus(e, /^sales$/, 'button');
      check(c.selected && c.rect[1] - e.window[1] < 100, 'Keyboard did not reach the selected tab');
      tabFocus(images, reference('strip').frame, e.command.frame, c.rect);
    }, reference('tab')),
    traverse(gridFocus.source, false, (e) => onlyFocus(e, gridFocus, 'panel')),
    key('Right', { verify: (e, marks, images) => {
      const c = onlyFocus(e, gridFocus, 'panel');
      const cell = ctrl(e, '12');
      check(/Row 1 +· +Column 2/.test(c.name) && c.name.includes('revenue, BIGINT. 12') &&
        cell?.selected && cell.role === 'panel', 'Missing focused grid cell');
      outlined(e, images, cell);
    } }, reference('grid')),
    traverse('^Chart$', true, (e) => onlyFocus(e, /^Chart$/, 'button')),
    key('Return', { show: ['Chart settings', '‹ Table'] }, { wait: 'Chart settings', ...saved }),
    traverse(chartFocus.source, true, (e) => onlyFocus(e, chartFocus, 'panel')),
    key('Right', { verify: (e) => {
      onlyFocus(e, chartFocus, 'panel');
      check(e.announcements.some((text) => /North, revenue 12/.test(text)), 'No chart point announcement');
    } }, reference('chart')),
    showSchema({ tabs: ['Model', 'sales', 'Schema'] }),
    traverse(diagramFocus.source, true),
    key('Right', { verify: (e) => {
      check(onlyFocus(e, diagramFocus, 'panel').name.includes('sales'), 'Missing diagram table');
      check(e.announcements.some((text) => /^Schema diagram, sales +· +2 columns$/.test(text)),
        'Missing diagram table announcement');
    } }),
    key('Down', { verify: (e, marks, images) => {
      const diagram = onlyFocus(e, diagramFocus, 'panel');
      check(diagram.name.includes('region'), 'Missing diagram column');
      check(e.announcements.some((text) => /^Schema diagram, region +VARCHAR +Nullable$/.test(text)),
        'Missing diagram column announcement');
      outlined(e, images, diagram);
    } }, reference('schema')),
    key('ctrl+1', doc('Model', model, { selected: 'Model', unrun: true }), saved),
    high ? key('ctrl+equal', doc('Model', model), { repeat: 4, ...saved }) : [],
    key('ctrl+Home'), key('shift+End', doc('Model', model, { mark: suffix + 'Selection', verify: (e, marks, images) => {
      onlyFocus(e, /^SQL editor$/, 'entry');
      check(e.state.prefs.high_contrast === high && e.state.prefs.font_size === typeSize &&
        e.view.filter((s) => s === editor).length === 1 &&
        equal(e.fields[editor].selection, [0, model.length]), 'Wrong text scale, selection or editor count');
      paintedSelection(e, images, high);
    } }), { ...saved, ...reference('editor') }),
    open(), key('Down', { selected: newComparison, field: [home, ''], hide: [editor, 'Chart', 'Search explorer'],
      verify: (e, marks, images) => {
        outlined(e, images, onlyFocus(e, /^Search or go to…$/, 'entry'));
        check(e.dialogs === 1 && ctrl(e, newComparison)?.role === 'button' &&
          e.announcements.some((message) => message.startsWith('Quick Actions, New Comparison')),
          'Missing modal role or announcement');
        textContrast(PNG.sync.read(images.get(e.command.frame)), ctrl(e, newComparison).rect);
      } }, high ? frame : reference('dialog')),
    key('ctrl+Return', { field: [home, ''], selected: newComparison, unrun: true, hide: [editor, 'Query running'] }),
    key('Escape', doc('Model', model, { selected: 'Model', unrun: true, verify: (e, marks) => {
      check(e.dialogs === 0 && equal(e.fields[editor], marks[suffix + 'Selection'].fields[editor]),
        'Modal dismissed onto a different selection');
    } }), { wait: editor }),
    choose('Close All But Active Tab', doc('Model', model, { tabs: ['Model'], unrun: true }), saved),
    quit({ tabs: ['Model'], active: 'Model', scripts: { Model: model }, unrun: true,
      verify: sameDocument(suffix, 'Model', model) }),
  ];
};
register('nav.accessibility', a11yFiles, [accessibleRun(false), accessibleRun(true)]);

const scrollSql = Array.from({ length: 155 }, (_, i) =>
  'SELECT ' + i + ' AS row_' + i + ', ' + (i * i) + ' AS square;').join('\n') + '\nSEL';
const scrollDoc = (extra) => doc('Scroll', scrollSql, { unrun: true, ...extra });
function changedPixels(a, b) {
  check(a.width === b.width && a.height === b.height, 'Inconsistent editor sample sizes');
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if ([0, 1, 2].some((channel) => Math.abs(a.data[i + channel] - b.data[i + channel]) > 12)) diff++;
  }
  return diff;
}
function instant(e, marks, images) {
  const snapshots = e.samples.map(({ name }) => PNG.sync.read(images.get(name)));
  const first = snapshots[0], last = snapshots.at(-1);
  const [,, width, height] = editorRect(e);
  check(first.width === width && first.height === height && changedPixels(first, last) > 500,
    'Scrolling did not change the visible editor rows');
  check(e.samples[1].ns - e.keyNs < 150_000_000 && e.samples.at(-1).ns - e.keyNs > 300_000_000,
    'No early and settled motion samples');
  // A blinking caret can change up to two columns of pixels. An intermediate
  // scrolling frame changes glyph positions across multiple lines.
  for (const current of snapshots.slice(1, -1)) {
    check(Math.min(changedPixels(first, current), changedPixels(current, last)) < 150,
      'Intermediate scrolling or caret travel in reduced-motion mode');
  }
}
const movement = (plain) => {
  const name = plain ? 'ordinary' : 'reduced';
  const position = (key, stage, validate) =>
    step({ op: 'sample', key, sample: name + '-' + stage }, scrollDoc({ verify: (e, marks, images) => {
      check(e.state.prefs.font_size === 16, 'Zoom changed while navigating');
      check(validate(e.fields[editor].caret), 'Wrong keyboard position after ' + key);
      if (!plain) instant(e, marks, images);
    } }));
  return [
    key('ctrl+Home', scrollDoc()), position('ctrl+End', 'end', (at) => at === scrollSql.length),
    key('ctrl+space', scrollDoc({ show: ['Resize suggestions', '1/1    SELECT    Tab to accept'],
      verify: (e) => check(e.controls.some((c) => c.selected && c.role === 'button' &&
        c.name === 'SELECT  keyword' && c.rect[2] > 0 && c.rect[3] > 0), 'No visible SELECT suggestion') }),
      { frame: name + '-suggestions.png' }),
    key('Escape', scrollDoc({ hide: ['Resize suggestions'] })),
    position('Page_Up', 'page', (at) => at > scrollSql.length / 2 && at < scrollSql.length - 10),
    key('Home', scrollDoc()), key('shift+End', scrollDoc({ mark: name, verify: (e, marks, images) => {
      const range = e.fields[editor].selection;
      check(range && /^SELECT \d+ AS row_\d+, \d+ AS square;$/.test(scrollSql.slice(...range)), 'Missing visible selection');
      // Page Up from the bottom retains two lines of context, so the
      // caret lands one line below the first visible line.
      paintedSelection(e, images, false, 1);
    } }), { ...saved, frame: plain ? 'ordinary.png' : 'frame.png' }),
    open(), key('Escape', scrollDoc({ verify: (e, marks) =>
      check(equal(e.fields[editor], marks[name].fields[editor]), 'Focus change lost the selected line') })),
  ];
};
register('nav.animation', { 'Scroll.sql': scrollSql }, [
  launch(['Scroll.sql'], {}, { wait: editor, desktop: reduced }), windowSize(1280, 720),
  open(), key('Escape', scrollDoc()), key('ctrl+equal', scrollDoc(), { repeat: 2, ...saved }),
  movement(false),
  observe(scrollDoc({ verify: (e, marks) => {
    check(equal(e.state.prefs, marks.reduced.state.prefs) && equal(e.fields[editor], marks.reduced.fields[editor]),
      'Host motion change altered text, selection or settings');
  } }), { desktop: regular }),
  movement(true),
  quit({ tabs: ['Scroll'], scripts: { Scroll: scrollSql }, unrun: true, verify: (e, marks) => {
    check(equal(e.state.prefs, marks.reduced.state.prefs), 'Host motion change reset preferences');
    sameDocument('reduced', 'Scroll', scrollSql)(e, marks);
  } }),
]);

export const navigationIds = [...cases.keys()];

export function navigationInputs(ids = navigationIds) {
  check(ids.length > 0 && new Set(ids).size === ids.length, 'Missing or repeated navigation IDs');
  return Object.fromEntries(ids.map((id) => {
    check(cases.has(id), 'Unknown navigation case ' + id);
    const { files, path } = cases.get(id);
    return [id, structuredClone({ files, commands: path.map((s) => s.command) })];
  }));
}

function checkOutcome(e, want, marks, images) {
  const s = e.state;
  if (want.tabs) check(equal(names(s.tabs), want.tabs), 'Wrong open tabs ' + names(s.tabs));
  if (want.closed) check(equal(sorted(names(s.closed)), sorted(want.closed)), 'Wrong closed documents ' + names(s.closed));
  if (want.library) check(equal(sorted(names(library(e))), sorted(want.library)), 'Wrong saved library ' + names(library(e)));
  if (want.active) check(tab(e).name === want.active, 'Expected ' + want.active + ', active ' + tab(e).name);
  if (want.kind) check(tab(e).kind === want.kind, 'Wrong document type ' + tab(e).kind);
  if (want.sources) check(equal(sorted(s.sources.map((x) => x.alias)), sorted(want.sources)), 'Unexpected registered sources');
  if (want.minimap !== undefined) check(s.prefs.minimap === want.minimap, 'Wrong saved minimap preference');
  if (want.preview !== undefined) check(tab(e).preview === want.preview, 'Wrong preview or pin state');
  if (want.comparison) check(equal(tab(e).comparison, want.comparison), 'Wrong comparison inputs or unexpected execution');
  if (want.result) {
    const { headers, rows } = want.result;
    check(equal(tab(e).cache, { headers, rows, total: rows.length }), 'Wrong preview schema, values or count');
    if (e.command.op !== 'quit') {
      check(e.view.some((name) => name.startsWith('Result grid.')), 'No rendered result');
      const [first, end] = want.columns ?? [0, headers.length];
      for (let i = first; i < end; i++) {
        check(e.view.some((v) => v.startsWith(headers[i] + ', ') && v.endsWith(', column ' + (i + 1))),
          'Missing rendered result column ' + headers[i]);
      }
    }
  }
  if (want.unrun) {
    for (const t of library(e)) {
      check(t.runs === 0 && !t.cache.headers.length && !t.cache.rows.length && t.cache.total === 0, 'Unexpected result in ' + t.name);
    }
  }
  if (want.scripts) {
    const actual = library(e).filter((t) => t.kind === 'script');
    check(actual.length === Object.keys(want.scripts).length &&
      equal(Object.fromEntries(actual.map((t) => [t.name, t.sql])), want.scripts), 'Unexpected script names or text');
  }
  if (want.closeControls) {
    const labels = e.view.filter((n) => /^Close /.test(n) && !n.startsWith('Close tab for '));
    check(equal(labels, want.closeControls.map((n) => 'Close ' + n)), 'Wrong tab close controls ' + labels);
  }
  for (const name of want.show ?? []) check(visible(e, name), 'Missing ' + name);
  for (const name of want.hide ?? []) check(!visible(e, name), 'Unexpected ' + name);
  for (const name of want.buttons ?? []) {
    check(e.controls.some((c) => c.name === name && c.role === 'button' && c.rect[2] > 0 && c.rect[3] > 0),
      'Missing button ' + name);
  }
  if (want.focus) check(focused(e, want.focus), 'Expected focus on ' + want.focus);
  if (want.selected) check(selected(e, want.selected), 'Expected selection on ' + want.selected);
  if (want.field) {
    const [name, text] = want.field;
    check(focused(e, name) && e.fields[name]?.text === text, 'Wrong search mode, focus or text in ' + name);
  }
  if (want.editor !== undefined) {
    check(e.fields[editor]?.text === want.editor && tab(e).sql === want.editor, 'Displayed or saved SQL differs in ' + want.active);
  }
  want.verify?.(e, marks, images);
}

function checkGesture(e, command) {
  if (command.target) {
    check(e.button?.name === command.target && e.button.role, 'Wrong navigation action target');
    const [x, y, w, h] = e.button.rect;
    check(w > 0 && h > 0, 'Invalid target bounds');
    if (command.target === 'Go to anything' && command.index === 1) {
      check(y - e.window[1] >= 100, 'Used the header instead of the guide button');
    }
    if (command.region) check((y - e.window[1] < 100) === (command.region === 'tab'), 'Wrong tab or explorer control');
    const center = [x + Math.floor(w / 2), y + Math.floor(h / 2)];
    if (command.op === 'click' || command.op === 'double' || command.op === 'action') {
      check(e.button.role === 'button', 'Wrong navigation button role');
    }
    if (command.to) {
      check(e.button.role === 'button' && e.to?.name === command.to && e.to.role === 'button' &&
        e.to.rect[2] > 0 && e.to.rect[3] > 0 && y === e.to.rect[1] && x !== e.to.rect[0], 'Wrong reorder destination');
      check(equal(e.end, [e.to.rect[0] + Math.floor(e.to.rect[2] / 2), e.to.rect[1] + Math.floor(e.to.rect[3] / 2)]),
        'Wrong reorder drop position');
    } else if (command.by) {
      check(equal(e.end, center.map((n, i) => n + command.by[i])), 'Wrong resize distance');
    } else if (command.op === 'map') {
      center[0] = x + w - 18;
      center[1] = y + Math.floor(h * 3 / 4);
    } else if (command.op === 'wheel' && command.target === 'Scroll Spotlight results') {
      center[0] -= 60;
    }
    if (command.op !== 'action') check(equal(e.point, center), 'Pointer missed measured control');
  }
  if (command.op === 'paste') {
    check(e.focus?.focused && e.focus.name === command.field && e.focus.role === 'entry' &&
      e.focus.rect[2] > 0 && e.focus.rect[3] > 0 && typeof e.pasted === 'string' &&
      (command.append ? e.pasted.endsWith(command.text) : e.pasted === command.text),
      'Missing focused input or incorrect paste');
  }
  if (command.op === 'window') check(equal(e.window.slice(2), command.size), 'Wrong navigation window bounds');
}

function checkLiveText(e) {
  check(e.controls.filter((c) => c.focused).length <= 1, 'Several keyboard targets have focus');
  for (const [name, field] of Object.entries(e.fields)) {
    check(e.controls.some((c) => c.name === name && c.role === 'entry'), 'Detached text for ' + name);
    check(typeof field.text === 'string', 'Missing text for ' + name);
    // AT-SPI offsets count Unicode code points. JS string indices count
    // UTF-16 code units, which differ for supplementary characters.
    const length = [...field.text].length;
    const span = field.selection;
    check(Number.isSafeInteger(field.caret) && field.caret >= 0 && field.caret <= length, 'Invalid caret in ' + name);
    if (span !== null) {
      check(Array.isArray(span) && span.length === 2 && span.every(Number.isSafeInteger) &&
        span[0] >= 0 && span[0] < span[1] && span[1] <= length, 'Invalid selection in ' + name);
    }
  }
}

function checkPicker(command, picker, launch, files) {
  const folder = command.target === 'Add Folder' || command.key === 'ctrl+alt+f' ||
    Object.keys(files).some((name) => name.startsWith('pick/Portfolio/'));
  const scripts = command.target === 'Import Queries' || command.key === 'ctrl+i' || Object.hasOwn(files, 'pick/North.sql');
  const title = folder ? 'Add folder' : scripts ? 'Import queries' : 'Add data files';
  const response = command.picker.response;
  const root = response === 'approved' ? 'pick/approved/' : 'pick/';
  const entries = new Set(Object.keys(files).filter((name) => name.startsWith(root)).map((name) => name.slice(root.length).split('/')[0]));
  check(picker.owner === launch.pid && Number.isSafeInteger(picker.pid) && picker.pid > 0 && picker.pid !== launch.pid &&
    picker.backend === 'xdg-desktop-portal-gtk', 'Picker did not belong to this app and isolated GTK portal');
  check(picker.title === title && picker.dialog === title && picker.parented && picker.closed &&
    picker.directory === folder && picker.multiple === !folder, 'Wrong picker type, parent, title or dismissal');
  if (response === 'deny') {
    const advice = 'Cannot read private.csv. Check the path and permissions.';
    check(picker.refused === 'private.csv' && picker.error === 'Permission denied' &&
      picker.action === 'Open' && equal(picker.selected, ['private.csv']) &&
      picker.visible?.startsWith(advice) && picker.notice?.startsWith(advice + '\n/') &&
      picker.notice.endsWith('/pick/private.csv'),
      'Missing real chooser refusal');
    return;
  }
  if (response === 'approved') check(picker.location === 'approved', 'Did not change picker directory');
  const cancel = response === 'cancel';
  check((cancel ? picker.action === 'Cancel' : ['Open', 'Select'].includes(picker.action)) &&
    equal(picker.selected, cancel ? [] : sorted(entries)) && equal(picker.rows, sorted(entries)),
    'Unexpected chooser contents, selection or response');
}

function observed(events, frames) {
  const shown = events.filter((e) => e.command.frame).map((e) => {
    const focus = names(e.controls.filter((c) => c.focused));
    const selected = names(e.controls.filter((c) => c.selected));
    return [e.command.frame, tab(e).name, ...focus, ...selected].join(' · ');
  });
  const done = events.at(-1);
  const sessions = events.filter((e) => e.command.op === 'quit').length;
  return {
    status: 'passed',
    observed: events.length + ' ordered inputs and observations | ' + shown.join(' | '),
    effects: sessions + ' clean exits with original fixture bytes, ' + frames.size + ' captures, saved tabs ' +
      names(done.state.tabs).join(', ') + ', ' + done.state.closed.length + ' closed documents, ' +
      done.state.sources.length + ' sources, ' + library(done).reduce((n, t) => n + t.runs, 0) + ' script runs',
  };
}

function missingSpeech(utterances) {
  // Orca may finish speaking a focused object on the next input tick. The
  // order of these milestones within a launch must still follow navigation.
  const expected = [
    ['the explorer item', /^sales button$/i],
    ['the tab strip', /^Open tabs\. sales selected\./i],
    ['the result cell', /^Result grid\..*Row 1 +· +Column 2\. revenue, BIGINT\. 12$/i],
    ['the chart point', /^North, revenue 12$/i],
    ['the diagram', /^Schema diagram,/i],
    ['the script', /^SQL editor entry\b/i],
    ['the selected command', /^Quick Actions, New Comparison .*2 of \d+$/i],
  ];
  let from = 0;
  for (const [name, pattern] of expected) {
    while (from < utterances.length && !pattern.test(utterances[from])) from++;
    if (from === utterances.length) return name;
    from++;
  }
}

// A malformed trace cannot qualify a candidate. A complete trace that
// demonstrates a wrong product response reports a failed case instead.
export function verifyNavigationTrace(id, header, events, frames, platform, binary, images = new Map()) {
  const procedure = cases.get(id);
  check(procedure && hash(binary) && header.id === id && header.platform === platform &&
    ['linux-x11', 'linux-wayland'].includes(platform) && header.installedSha256 === binary &&
    hash(header.revision) && hash(header.packageSha256) && header.run && events.length,
    'Wrong installed navigation trace header');
  const inputs = Object.fromEntries(Object.entries(procedure.files).map(([k, value]) => {
    if (value.from === 'rates.duckdb') {
      const digest = events[0].inputs?.[k];
      check(events[0].interrupted || hash(digest), 'Missing DuckDB fixture digest');
      return [k, digest];
    }
    return [k, sha256(value.base64 ? Buffer.from(value.base64, 'base64') : value)];
  }));
  const usesPortal = procedure.path.some((s) => s.command.picker);
  if (images.size) {
    sameSet(new Set(images.keys()), new Set(frames.keys()), 'Raw navigation images');
    for (const [name, bytes] of images) check(frames.get(name) === sha256(bytes), 'Changed navigation image ' + name);
  }
  const pids = new Set();
  const seen = new Set();
  const marks = {};
  const failures = [];
  let launch;
  let speech = [];
  let identity;
  let host;
  let interrupted = false;
  for (const [i, e] of events.entries()) {
    const current = procedure.path[i];
    check(current && equal(e.command, current.command) &&
      Number.isSafeInteger(e.ns) && e.ns > (events[i - 1]?.ns ?? 0), 'Wrong navigation step ' + id + ' at ' + i);
    const { command, expect } = current;
    const capture = e.interrupted ? e.name : command.frame;
    if (capture) {
      check(!seen.has(capture) && hash(e.frame) && e.frame === frames.get(capture), 'Missing or changed capture ' + capture);
      seen.add(capture);
    } else check(!e.frame, 'Unrequested navigation frame');
    if (e.interrupted) {
      const allowed = new Set([command.frame, command.picker?.frame].filter(Boolean));
      if (command.op === 'abort') allowed.add('dragging.png');
      if (command.op === 'sample') {
        for (let j = 0; j < 10; j++) allowed.add(command.sample + '-' + j + '.png');
      }
      for (const [name, digest] of Object.entries(e.partial ?? {})) {
        check(allowed.has(name) && !seen.has(name) && hash(digest) && frames.get(name) === digest,
          'Invalid interrupted capture ' + name);
        seen.add(name);
      }
      check(i === events.length - 1 && ['frame.png', 'interrupted.png'].includes(capture) &&
        typeof e.interrupted === 'string', 'Invalid navigation interruption');
      failures.push('Step ' + (i + 1) + ' interrupted. ' + e.interrupted);
      interrupted = true;
      break;
    }
    check(!e.partial && !e.name, 'Unexpected partial navigation capture');
    if (command.picker) {
      const name = command.picker.frame;
      check(!seen.has(name) && hash(e.picker?.frame) && frames.get(name) === e.picker.frame, 'Missing GTK chooser capture');
      seen.add(name);
    } else check(!e.picker, 'Unexpected picker event');
    if (command.op === 'abort') {
      check(!seen.has('dragging.png') && hash(e.dragging) && frames.get('dragging.png') === e.dragging,
        'Missing mid-drag capture');
      seen.add('dragging.png');
    } else check(!e.dragging, 'Unexpected mid-drag capture');
    if (command.op === 'sample') {
      check(Number.isSafeInteger(e.keyNs) && e.samples?.length === 10 && e.samples[0].ns < e.keyNs && e.keyNs < e.samples[1].ns,
        'Invalid motion sample count or input time');
      for (const [j, sample] of e.samples.entries()) {
        const name = command.sample + '-' + j + '.png';
        check(Number.isSafeInteger(sample.ns) && sample.name === name && !seen.has(name) &&
          hash(sample.sha256) && sample.sha256 === frames.get(name) &&
          sample.ns > (e.samples[j - 1]?.ns ?? events[i - 1].ns) && sample.ns < e.ns, 'Wrong motion sample ' + name);
        seen.add(name);
      }
    } else check(!e.samples, 'Unexpected motion samples');
    if (command.op === 'launch') {
      if (command.closed) {
        const closed = Object.entries(command.closed).map(([name, sql], i) =>
          ({path: '', sql, info: {id: i + 1, name, kind: 'script', recent: 0}}));
        const seed = { version: 1, onboarded: true, managed_catalog: 'pondpilot', tabs: [], closed, next_id: closed.length + 1 };
        check(e.seed === sha256(JSON.stringify(seed)), 'Wrong initial query library');
      } else check(!e.seed, 'Unexpected preloaded navigation state');
      check(!launch && e.binary === binary && Number.isSafeInteger(e.pid) && e.pid > 0 && !pids.has(e.pid) &&
        e.arch === 'x86_64' && /^Linux /.test(e.os) && e.cpu && 'linux-' + e.display === platform &&
        e.lock === true && equal(e.files, command.files) && equal(e.inputs, inputs) && e.sample === sha256(sample),
        'Wrong installed process, display, lock or initial fixtures for ' + id);
      pids.add(e.pid);
      launch = e;
      speech = [];
    } else check(launch, 'Navigation action outside a running session');
    if (launch.command.reader) {
      check(Array.isArray(e.speech) && e.speech.every((t) => typeof t === 'string'), 'Missing reader transcript');
      speech.push(...e.speech);
      const reader = launch.reader;
      if (!reader?.available) {
        if (command.op === 'launch') failures.push('Orca unavailable. ' + (reader?.reason ?? 'No reader'));
      } else {
        check(Number.isSafeInteger(reader.pid) && reader.pid > 0 && !pids.has(reader.pid) &&
          /^Orca version \d+.*AT-SPI2 version: \d+/.test(reader.version) &&
          reader.version.endsWith('Session: ' + launch.display) &&
          hash(reader.binary) && hash(reader.presenter) && reader.binary !== reader.presenter,
          'Invalid screen reader identity');
        const observedReader = [reader.version, reader.binary, reader.presenter];
        identity ??= observedReader;
        check(equal(identity, observedReader), 'Changed screen reader between modes');
        if (reader.pid !== e.readerPid) failures.push('Screen reader stopped during keyboard test');
        if (command.op === 'quit') {
          const missing = missingSpeech(speech);
          if (missing) failures.push('Orca did not read ' + missing + ' in navigation order');
        }
      }
    } else check(!e.reader && !e.readerPid && !e.speech, 'Unexpected screen reader');
    if (command.op === 'quit') {
      check(e.pid === launch.pid && e.exit === 0 && e.lock === false && /^libvulkan_lvp\.so(?:\.\d+)*$/.test(e.driver) &&
        hash(e.workspace) && hash(e.database) && equal(e.inputs, launch.inputs) && e.sample === launch.sample,
        'Wrong navigation exit, renderer or modified fixture');
      const currentHost = installedHost(launch, e, platform);
      host ??= currentHost;
      check(equal(host, currentHost), 'Navigation host changed across launches');
      launch = undefined;
    } else {
      check(Array.isArray(e.view) && e.view.length && Array.isArray(e.controls) && e.fields && e.window?.length === 4 &&
        Array.isArray(e.handles) && Array.isArray(e.spill), 'Missing navigation live controls');
      check(e.view.every((text) => typeof text === 'string') &&
        e.controls.every((c) => typeof c.name === 'string' && c.name && typeof c.role === 'string' && c.role &&
          Array.isArray(c.rect) && c.rect.length === 4 &&
          c.rect.every(Number.isSafeInteger) && typeof c.selected === 'boolean' && typeof c.focused === 'boolean') &&
        e.window.every(Number.isSafeInteger) && e.window[2] > 0 && e.window[3] > 0, 'Invalid navigation live controls');
      checkGesture(e, command);
    }
    if (e.state) {
      const all = [...e.state.tabs, ...e.state.closed];
      check(tab(e) && new Set(all.map((t) => t.id)).size === all.length &&
        all.every((t) => Number.isSafeInteger(t.id) && t.id > 0 && t.name && t.kind && typeof t.sql === 'string' &&
          Array.isArray(t.cache?.headers) && Array.isArray(t.cache.rows) &&
          Number.isSafeInteger(t.cache.total) && t.cache.total >= 0 &&
          typeof t.recent === 'string' && /^\d+$/.test(t.recent) && Number.isSafeInteger(t.runs) && t.runs >= 0),
        'Invalid saved navigation documents');
    } else check(i === 0 && !command.files.length, 'Missing saved workspace in ' + id);
    if (expect.mark) marks[expect.mark] = e;
    try {
      if (e.controls) {
        checkLiveText(e);
        check(e.controls.every((c) => visible(e, c.name)), 'Detached focus or selection');
        if (command.target && i) check(visible(events[i - 1], e.button.name), 'Action target not visible before input');
        if (command.to && i) check(visible(events[i - 1], e.to.name), 'Drop target not visible before drag');
      }
      if (command.desktop) check(equal(e.desktop, command.desktop), 'Wrong host settings');
      check(e.state?.remoteCount === 0 || !e.state, 'Unexpected saved connection');
      if (usesPortal) check(e.pending === 0, 'Unsolicited picker request');
      if (command.picker) checkPicker(command, e.picker, launch, procedure.files);
      check(equal(e.links, expect.links ?? []), 'Unexpected host link');
      checkOutcome(e, expect, marks, images);
    } catch (error) {
      if (error.constructor !== Error) throw error;
      failures.push('Step ' + (i + 1) + ' ' + error.message);
    }
  }
  sameSet(seen, new Set(frames.keys()), 'Navigation artifacts for ' + id);
  check(seen.has('frame.png'), 'Missing navigation frame');
  check(interrupted || (!launch && pids.size && events.length === procedure.path.length), 'Truncated navigation trace');
  const result = failures.length ? { status: 'failed', reason: failures.join(' | ') } : observed(events, frames);
  return { host, result };
}

export function navigationResults(dir, platform, binary, ids = navigationIds) {
  const folder = join(dir, 'artifacts', platform);
  check(ids.length && ids.every((id) => cases.has(id)) && new Set(ids).size === ids.length, 'Wrong navigation cases');
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed navigation case folders');
  let host;
  const results = ids.map((id) => {
    const path = join(folder, id);
    const [header, ...events] = file(path, 'input.log').toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    const names = readdirSync(path).filter((name) => name !== 'input.log');
    const images = new Map(names.map((name) => [name, file(path, name)]));
    const frames = new Map([...images].map(([name, bytes]) => [name, sha256(bytes)]));
    const checked = verifyNavigationTrace(id, header, events, frames, platform, binary, images);
    if (checked.host) {
      host ??= checked.host;
      check(equal(host, checked.host), 'Mixed installed navigation hosts');
    }
    return checked.result;
  });
  check(host, 'No complete installed navigation lifetimes on ' + platform);
  return { host, cases: results };
}
