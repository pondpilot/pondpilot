import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { navigationIds, navigationInputs, verifyNavigationTrace } from './navigation-installed.mjs';
import { read, sha256 } from './source.mjs';

const platform = 'linux-x11';
const binary = sha256('test binary');
const sample = sha256(read('docs/sample-data/regional_sales_metrics_2024.csv'));
const search = 'Search or go to…';
const guide = 'Start data analysis with quick actions';
const editor = 'SQL editor';
const create = 'New Query, Ctrl Alt N';
const remote = 'Add Remote Database, Ctrl Alt D';
const picker = 'nav.ctrl-d';
const named = 'nav.spotlight-create';
const dragging = 'nav.drag-cancel';
const large = 'nav.spotlight-long';
const rows = (file) => read('native/tests/' + file).trimEnd().split('\n').slice(1).map((s) => s.split('\t'));

test('installed navigation covers the pinned menus, controls and Playwright cases once', () => {
  const settings = new Set([
    'nav.help', 'nav.theme', 'nav.release-offline', 'nav.report-consent', 'nav.report-send',
    'nav.report-unavailable', 'nav.reopen-onboarding',
  ]);
  const web = rows('web-cases.tsv').filter(([, task, source]) => task === '9' &&
    /^tests\/integration\/(content-view\/tab-navigation\.spec\.ts|error-fallback\.spec\.ts|spotlight\/.*|start-guide\/.*)$/.test(source));
  const controls = rows('coverage/controls.tsv').filter(([id]) => id.startsWith('nav.') && !settings.has(id));
  const menus = rows('coverage/menus.tsv').filter(([id]) => id.startsWith('spotlight.'));
  const expected = [...web, ...menus, ...controls].map(([id]) => id).concat('host.file-picker');
  assert.equal(web.length, 14);
  assert.equal(expected.length, 55);
  assert.deepEqual(navigationIds.toSorted(), expected.sort());
  assert.equal(new Set(navigationIds).size, navigationIds.length);
});

test('the desktop receives input only and every case has independent commands and captures', () => {
  const plans = navigationInputs();
  assert.deepEqual(Object.keys(plans), navigationIds);
  for (const [id, procedure] of Object.entries(plans)) {
    assert.deepEqual(Object.keys(procedure), ['files', 'commands']);
    let open = false;
    const captures = [];
    for (const command of procedure.commands) {
      assert.equal(open, command.op !== 'launch', id);
      open = command.op !== 'quit';
      for (const key of ['status', 'expect', 'expected', 'verify', 'result', 'outcome', 'selected', 'effects']) {
        assert.ok(!(key in command), id + ' sent ' + key);
      }
      if (command.op === 'launch') {
        for (const file of command.files) assert.ok(Object.hasOwn(procedure.files, file), id);
      }
      if (command.frame) captures.push(command.frame);
      if (command.picker) captures.push(command.picker.frame);
    }
    assert.equal(open, false);
    assert.equal(captures.length, new Set(captures).size, id);
    assert.ok(captures.includes('frame.png'), id);
  }
  plans[dragging].files['A.sql'] = 'replaced';
  plans[named].commands[0].files.push('A.sql');
  assert.equal(navigationInputs([dragging])[dragging].files['A.sql'], 'select 1 as a');
  assert.deepEqual(navigationInputs([named])[named].commands[0].files, []);
  for (const ids of [[], [named, named], ['nav.help'], ['other']]) assert.throws(() => navigationInputs(ids));
});

const control = (name, extra) => ({
  role: 'button', name, rect: [400, 140, 120, 30], focused: false, selected: false, ...extra,
});
const field = (name) => control(name, { role: 'entry', focused: true });
const selected = (name) => control(name, { selected: true });
const text = (text) => ({ text, selection: null, caret: text.length });
const tab = (name, id, sql = '', kind = 'script') => ({
  id, name, kind, sql, caret: 0, anchor: 0, recent: '0', runs: 0, preview: false,
  cache: { headers: [], rows: [], total: 0 },
});
const start = tab('Start', 1, '', 'guide');
const workspace = (tabs = [start], active = 0, closed = []) =>
  ({ tabs, active, closed, remoteCount: 0, tableAccess: {}, sources: [] });
const home = {
  view: [guide, 'New Query', 'Go to anything'], state: workspace(),
};
const spotlight = (value = '', label = create, other = []) => ({
  view: [search, 'HOME', label, 'Close Spotlight', ...other],
  controls: [field(search), selected(label), ...other.map((name, i) =>
    control(name, { rect: [400, 176 + i * 36, 120, 30] }))], fields: { [search]: text(value) },
});
const blank = { view: ['Get started'], state: null };

// Synthetic observations only exercise the host validator. Never emit
// them to an evidence directory or use them to qualify an installation.
function trace(id, observations) {
  const { files, commands } = navigationInputs([id])[id];
  assert.equal(observations.length, commands.length);
  const inputs = Object.fromEntries(Object.entries(files).map(([name, contents]) =>
    [name, sha256(contents.from ?? contents)]));
  const header = {
    id, run: 'unit', installedSha256: binary, platform,
    revision: sha256('revision'), packageSha256: sha256('package'),
  };
  const frames = new Map();
  const capture = (name) => {
    const digest = sha256('test image ' + name);
    frames.set(name, digest);
    return digest;
  };
  let pid = 0;
  const events = commands.map((command, i) => {
    const e = structuredClone({
      ns: 100 * (i + 1), command, view: [], controls: [], fields: {}, state: workspace(),
      handles: [], spill: [], links: [], pending: 0, announcements: [], window: [0, 0, 1260, 820],
      ...observations[i],
    });
    if (command.frame) e.frame = capture(command.frame);
    if (command.target) {
      e.button = control(command.target);
      e.point = [460, 155];
    }
    if (command.op === 'paste') {
      e.focus = field(command.field);
      e.pasted = command.text;
    }
    if (command.op === 'launch') {
      pid += 100;
      Object.assign(e, { pid, os: 'Linux 6', arch: 'x86_64', cpu: 'fixture', display: 'x11',
        binary, sample, files: [...command.files], inputs: { ...inputs }, lock: true });
      if (command.closed) {
        const closed = Object.entries(command.closed).map(([name, sql], n) =>
          ({ path: '', sql, info: { id: n + 1, name, kind: 'script', recent: 0 } }));
        e.seed = sha256(JSON.stringify({ version: 1, onboarded: true, managed_catalog: 'pondpilot',
          tabs: [], closed, next_id: closed.length + 1 }));
      }
    }
    if (command.op === 'quit') {
      Object.assign(e, { pid, exit: 0, driver: 'libvulkan_lvp.so', workspace: sha256('workspace'),
        database: sha256('database'), inputs: { ...inputs }, sample, lock: false });
    }
    if (command.picker) {
      e.picker = { pid: pid + 1, owner: pid, backend: 'xdg-desktop-portal-gtk', parented: true,
        title: 'Add data files', dialog: 'Add data files', multiple: true, directory: false,
        action: 'Cancel', closed: true, rows: ['local.duckdb'], selected: [], frame: capture(command.picker.frame) };
    }
    return e;
  });
  return { id, header, events, frames };
}

function creation() {
  const state = workspace([tab('forecast', 2)]);
  return trace(named, [
    blank, home, spotlight(), spotlight('&forecast', 'Create "forecast" query'),
    { view: ['forecast.sql', editor], state, fields: { [editor]: text('') }, controls: [field(editor)] },
    { state },
  ]);
}

function chooser() {
  const wizard = { view: ['Add files', 'Files & URLs', 'Close'] };
  return trace(picker, [
    blank, home, home, spotlight(), spotlight('Add Remote Database', remote, ['Ctrl Alt D']),
    wizard, home, wizard, home, {},
  ]);
}

function refusedFile() {
  const visible = 'Cannot read private.csv. Check the path and permissions. /very/long/…';
  const name = '東京 orders';
  const file = name + '.csv';
  const opened = { ...tab(name, 2, 'SELECT *\nFROM data', 'file'), preview: true,
    cache: { headers: ['id'], rows: [['83']], total: 1 } };
  const state = { ...workspace([opened]), sources: [{ alias: name, file }], folders: [] };
  const result = trace('host.file-picker', [
    blank, home, { view: [...home.view, visible], state: { ...workspace(), folders: [] } },
    { state, view: ['Result grid. 1 row', 'id, BIGINT, column 1'] }, { state },
  ]);
  Object.assign(result.events[2].picker, { action: 'Open', selected: ['private.csv'], rows: ['private.csv'],
    refused: 'private.csv', error: 'Permission denied', visible,
    notice: 'Cannot read private.csv. Check the path and permissions.\n/very/long/pick/private.csv' });
  Object.assign(result.events[3].picker, { action: 'Open', selected: [file], rows: [file], location: 'approved' });
  return result;
}

function reorder() {
  const a = tab('A', 2, 'select 1 as a');
  const b = tab('B', 3, 'select 2 as b');
  const c = tab('C', 4, 'select 3 as c');
  const view = (tabs, active) => ({
    view: ['A', 'B', 'C', 'Move A', 'Move B', 'Move C', editor],
    controls: [field(editor), selected('B'), ...tabs.map((t, i) =>
      control('Move ' + t.name, { rect: [252 + i * 148, 65, 24, 24] }))],
    fields: { [editor]: text(b.sql) }, state: workspace(tabs, active),
  });
  const result = trace(dragging, [
    view([a, b, c], 2), view([a, b, c], 1), view([a, b, c], 1), view([a, c, b], 2),
    { state: workspace([a, c, b], 2) },
  ]);
  for (const e of result.events.slice(2, 4)) {
    e.button.rect = [400, 65, 24, 24];
    e.to = control('Move C', { rect: [548, 65, 24, 24] });
    e.point = [412, 77];
    e.end = [560, 77];
  }
  const screen = new PNG({ width: 620, height: 100 });
  const resting = PNG.sync.write(screen);
  for (let x = 548; x < 572; x++) screen.data.writeUInt32BE(0xf7b987ff, 4 * (54 * screen.width + x));
  const moving = PNG.sync.write(screen);
  result.images = new Map([...result.frames.keys()].map((name) => [name, resting]));
  result.images.set('dragging.png', moving);
  for (const [name, bytes] of result.images) result.frames.set(name, sha256(bytes));
  for (const e of result.events) if (e.command.frame) e.frame = result.frames.get(e.command.frame);
  result.events[2].dragging = result.frames.get('dragging.png');
  return result;
}

const validate = ({ id, header, events, frames, images }) =>
  verifyNavigationTrace(id, header, events, frames, platform, binary, images);
const valid = (record) => {
  const { host, result } = validate(record);
  assert.equal(host.display, 'X11');
  assert.equal(result.status, 'passed', result.reason);
};
function fails(make, changes) {
  valid(make());
  for (const mutate of changes) {
    const t = make();
    mutate(t.events, t);
    const { result } = validate(t);
    assert.equal(result.status, 'failed', String(mutate));
    assert.ok(result.reason.length);
  }
}

test('irreconcilable process, input, pointer, sequence or frame data cannot qualify a build', () => {
  valid(creation());
  for (const mutate of [
    (t) => { t.header.installedSha256 = sha256('other'); },
    (t) => { t.header.platform = 'linux-wayland'; },
    (t) => { t.events[0].lock = false; },
    (t) => { t.events[0].sample = sha256('different sample'); },
    (t) => { t.events[0].binary = sha256('other'); },
    (t) => { t.events[1].point[0]++; },
    (t) => { t.events[2].command.key = 'ctrl+q'; },
    (t) => { t.events[3].ns = t.events[2].ns; },
    (t) => { t.events[3].pasted = 'other'; },
    (t) => { t.events[3].focus.role = 'button'; },
    (t) => { t.events[4].frame = t.events[3].frame; },
    (t) => { t.events[4].state.tabs[0].id = 0; },
    (t) => { t.events.at(-1).pid++; },
    (t) => { t.events.at(-1).exit = 13; },
    (t) => { t.events.at(-1).lock = true; },
    (t) => { t.events.at(-1).driver = 'hardware'; },
    (t) => { t.events.pop(); },
    (t) => { t.frames.set('extra.png', sha256('unrequested')); },
    (t) => { t.frames.delete('fallback.png'); },
    (t) => { t.events.at(-1).inputs.new = sha256('created SQL'); },
  ]) {
    const t = creation();
    mutate(t);
    assert.throws(() => validate(t), String(mutate));
  }
});

test('a complete trace records focus loss, incorrect fallback text and unintended side effects as failures', () => {
  fails(creation, [
    (e) => { e[2].controls[0].focused = false; },
    (e) => { e[2].controls[1].focused = true; },
    (e) => { e[3].fields[search].caret = 10; },
    (e) => { e[3].fields[search].selection = [-1, 5]; },
    (e) => { e[3].controls[0].role = 'button'; },
    (e) => { e[3].controls[1].selected = false; },
    (e) => { e[3].fields[search].text = 'forecast'; },
    (e) => { e[4].state.tabs[0].name = '&forecast'; },
    (e) => { e[4].fields[editor].text = 'select 1'; },
    (e) => { e[4].controls[0].focused = false; },
    (e) => { e[4].links.push('https://example.invalid/'); },
    (e) => { e.at(-1).state.tabs[0].runs = 1; },
    (e) => { e.at(-1).state.remoteCount = 1; },
    (e) => { e.at(-1).state.closed.push(tab('duplicate', 3)); },
  ]);
});

test('Ctrl+D needs an actual parented local chooser and an independently reachable remote wizard', () => {
  fails(chooser, [
    (e) => { e[2].picker.parented = false; },
    (e) => { e[2].picker.owner++; },
    (e) => { e[2].picker.pid = e[2].picker.owner; },
    (e) => { e[2].picker.backend = 'other'; },
    (e) => { e[2].picker.rows = []; },
    (e) => { e[2].picker.action = 'Open'; },
    (e) => { e[2].picker.selected = ['local.duckdb']; },
    (e) => { e[2].picker.directory = true; },
    (e) => { e[4].view = e[4].view.filter((s) => s !== 'Ctrl Alt D'); },
    (e) => { e[5].pending = 1; },
    (e) => { e[7].view = [guide]; },
    (e) => { e.at(-1).state.sources = [{ alias: 'local' }]; },
  ]);
  const refused = chooser();
  refused.events[2].picker.frame = sha256('other chooser');
  assert.throws(() => validate(refused), /chooser capture/);
});

test('file picker denial needs visible recovery advice and a fresh selection in the allowed directory', () => {
  fails(refusedFile, [
    (e) => { e[2].picker.error = 'Cancelled'; },
    (e) => { e[2].picker.notice = e[2].picker.visible; },
    (e) => { e[2].picker.visible = e[2].view[3] = 'Cannot read /very/long/…'; },
    (e) => { e[2].view.pop(); },
    (e) => { e[2].handles.push('private.csv'); },
    (e) => { e[2].state.folders.push('pick'); },
    (e) => { e[3].picker.location = 'pick'; },
    (e) => { e[3].picker.selected.push('private.csv'); },
    (e) => { e[3].state.tabs[0].cache.rows = [['77']]; },
  ]);
});

test('comparison dismissal restores the picker and ordinary Spotlight cannot replace the comparison', () => {
  const id = 'nav.spotlight-compare';
  const sql = navigationInputs([id])[id].files['sales.sql'];
  const source = 'sales (sales.csv)';
  const fieldName = 'Search data sources';
  const file = 'Select a file or table';
  const script = tab('sales', 2, sql);
  const comparison = tab('Comparison', 3, '', 'comparison');
  const empty = { left: '', right: '', query_a: false, query_b: false, available: false };
  const state = (active = 1, right = '') => ({
    ...workspace([script, { ...comparison, comparison: { ...empty, right } }], active),
    sources: [{ alias: 'sales' }],
  });
  const initial = { ...state(0), tabs: [script] };
  const picked = state(1, '"pondpilot"."main"."sales"');
  const blank = { state: state(), view: [file, 'Run Comparison'] };
  const picker = (side) => ({ state: state(), view: ['Choose Source ' + side, 'Spotlight', 'Back'] });
  const searchSource = (side, value) => ({
    state: state(), view: ['Choose Source ' + side, fieldName, '/  Files', source, 'Close Spotlight'],
    fields: { [fieldName]: text(value) }, controls: [field(fieldName), selected(source)],
  });
  const make = () => trace(id, [
    { state: initial, view: [editor] }, { state: initial, view: [editor] }, blank, picker('A'),
    searchSource('A', ''), searchSource('A', '/sales'),
    { ...picker('A'), controls: [control('Spotlight', { focused: true })] }, blank, picker('B'),
    searchSource('B', ''), searchSource('B', '/sales'),
    { state: picked, view: ['Run Comparison'] }, { state: picked, ...spotlight() },
    { state: picked, ...spotlight('&sales', 'sales.sql') },
    { state: { ...picked, active: 0 }, view: [editor], controls: [field(editor)], fields: { [editor]: text(sql) } },
    { state: { ...picked, active: 0 } },
  ]);
  fails(make, [
    (e) => { e[6].controls[0].focused = false; },
    (e) => { e[6].state.tabs[1].comparison.left = 'sales'; },
    (e) => { e[10].view.push('sales.sql'); },
    (e) => { e[11].state.tabs[1].comparison.right = ''; },
    (e) => { e[13].view.push('Choose Source B'); },
    (e) => { e.at(-1).state.tabs[1].comparison.query_b = true; },
    (e) => { e.at(-1).state.tabs[1].id++; },
    (e) => { e.at(-1).state.tabs[0].runs++; },
  ]);
});

test('startup recovery must keep the locked workspace intact and reopen it in the blocked process', () => {
  const id = '5b96cabb40419db1';
  const sql = navigationInputs([id])[id].files['Recovery.sql'];
  const state = workspace([tab('Recovery', 1, sql)]);
  const active = { state, view: [editor], controls: [field(editor)], fields: { [editor]: text(sql) } };
  const actions = ['Close this window', 'Take over'];
  const blocked = {
    state, lock: true, workspace: sha256('workspace'), controls: actions.map((name) => control(name)),
    view: ['PondPilot is already open', 'Taking over saves the other window’s work and pauses it here.', ...actions],
  };
  const failure = { ...blocked, view: [...blocked.view, 'Cannot request a handoff. Close the first window or check permissions.'] };
  const make = () => trace(id, [
    active, active, { state }, blocked, failure, { ...failure, lock: false }, { ...active, pid: 200, lock: true }, { state },
  ]);
  fails(make, [
    (e) => { e[3].controls.pop(); },
    (e) => { e[3].view.push('Send report'); },
    (e) => { e[4].workspace = sha256('other workspace'); },
    (e) => { e[4].state.tabs[0].sql = ''; },
    (e) => { e[4].lock = false; },
    (e) => { e[5].lock = true; },
    (e) => { e[6].pid = e[0].pid; },
    (e) => { e[6].lock = false; },
    (e) => { e[6].view.push('PondPilot is already open'); },
    (e) => { e[7].state.tabs[0].id++; },
  ]);
  const changed = make();
  changed.events.at(-1).inputs['unrelated/workspace.json'] = sha256('changed');
  assert.throws(() => validate(changed), /modified fixture/);
});

test('cancelling one query leaves the other running through dismissal and returns its exact result', () => {
  const id = 'nav.notification';
  const { files } = navigationInputs([id])[id];
  const complete = tab('Complete', 1, files['Complete.sql']);
  const cancel = tab('CancelMe', 2, files['CancelMe.sql']);
  const done = { ...complete, runs: 1, cache: { headers: ['checksum'], rows: [['15000000000']], total: 1 } };
  const working = ['Cancel', 'Query running', 'Running   20%'];
  const stopped = 'Query cancelled.';
  const result = ['Result grid. 1 row.', 'checksum, HUGEINT, column 1', '15,000,000,000'];
  const view = (active, labels, executed = complete) => {
    const state = workspace([executed, { ...cancel, runs: 1 }], active);
    const current = state.tabs[active];
    return { state, view: ['CancelMe', 'Complete', editor, ...labels],
      controls: [selected(current.name), field(editor)], fields: { [editor]: text(current.sql) } };
  };
  const completed = view(0, result, done);
  const make = (early = false) => {
    const t = trace(id, [
      view(1, []), view(1, working), view(0, ['Query running']), view(0, working), view(1, working),
      view(1, [stopped, 'Query running']), view(1, ['Workspace status', stopped, 'Copy details']),
      view(1, [stopped, 'Query running']), early ? completed : view(0, working), completed,
      { ...spotlight(), state: completed.state }, completed, { state: completed.state },
    ]);
    for (const e of t.events.filter((e) => e.command.region === 'tab')) {
      e.button.rect[1] = 65;
      e.point[1] = 80;
    }
    return t;
  };
  for (const early of [false, true]) {
    fails(() => make(early), [
      (e) => { e[5].view.push('Cancel'); },
      (e) => { e[7].view = [stopped, 'Complete']; },
      (e) => { e[8].view = ['Complete']; },
      (e) => { e[9].view.pop(); },
      (e) => { e[9].state.tabs[0].cache.rows[0][0] = '0'; },
      (e) => { e.at(-1).state.tabs[1].runs++; },
    ]);
  }
});

test('drag cancellation must preserve order, caret and focus before a second real drop', () => {
  fails(reorder, [
    (e) => { e[2].state = e[3].state; },
    (e) => { e[2].state.active = 2; },
    (e) => { e[2].controls[0].focused = false; },
    (e) => { e[2].controls[3].rect[0] = 680; },
    (e, t) => {
      t.images.set('dragging.png', t.images.get('before.png'));
      t.frames.set('dragging.png', t.frames.get('before.png'));
      e[2].dragging = t.frames.get('dragging.png');
    },
    (e, t) => {
      t.images.set('frame.png', t.images.get('dragging.png'));
      t.frames.set('frame.png', t.frames.get('dragging.png'));
      e[2].frame = t.frames.get('frame.png');
    },
    (e) => { e[3].state.tabs[2].caret++; },
    (e) => { e[3].state.tabs[2].id = 42; },
    (e) => { e[4].state.tabs[0].sql = 'changed'; },
  ]);
  const missed = reorder();
  missed.events[2].end[0] += 5;
  assert.throws(() => validate(missed), /drop position/);
  const idle = reorder();
  delete idle.events[2].dragging;
  assert.throws(() => validate(idle), /mid-drag capture/);
  const changed = reorder();
  changed.events[0].inputs['A.sql'] = sha256('different');
  assert.throws(() => validate(changed), /initial fixtures/);
});

test('an interrupted run keeps the failure capture but cannot report success or append events', () => {
  const t = creation();
  t.events.splice(4, 2, { command: t.events[4].command, ns: 500, name: 'frame.png',
    frame: t.frames.get('frame.png'), interrupted: 'Unavailable focused input' });
  const { host, result } = validate(t);
  assert.equal(host, undefined);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Unavailable focused input/);
  t.events.push(creation().events.at(-1));
  assert.throws(() => validate(t), /interruption/);
});

test('a partial step can only include its own captures and the host checks their original bytes', () => {
  const t = creation();
  const current = t.events[3];
  const partial = { 'fallback.png': t.frames.get('fallback.png') };
  t.events.splice(3, 3, { command: current.command, ns: current.ns, name: 'frame.png',
    frame: t.frames.get('frame.png'), interrupted: 'Lost AT-SPI connection', partial });
  const images = new Map([...t.frames.keys()].map((name) => [name, Buffer.from('test image ' + name)]));
  const replay = () => verifyNavigationTrace(t.id, t.header, t.events, t.frames, platform, binary, images);
  assert.match(replay().result.reason, /Lost AT-SPI connection/);
  images.set('fallback.png', Buffer.from('replaced capture'));
  assert.throws(replay, /Changed navigation image/);
  partial['fallback.png'] = sha256('replaced capture');
  assert.throws(() => validate(t), /Invalid interrupted capture/);
  partial['fallback.png'] = t.frames.get('fallback.png');
  partial['future.png'] = sha256('not requested');
  t.frames.set('future.png', partial['future.png']);
  assert.throws(() => validate(t), /Invalid interrupted capture/);
});

// Stop just after the feature under test. This must always be a failed
// observation, even if the preceding process and capture records are valid.
function interrupted(id, observations) {
  const { commands } = navigationInputs([id])[id];
  const t = trace(id, commands.map((_, i) => observations[i] ?? {}));
  const stop = t.events[observations.length];
  t.events.splice(observations.length, commands.length, {
    command: stop.command, ns: stop.ns, name: 'frame.png', frame: t.frames.get('frame.png'), interrupted: 'Stopped',
  });
  t.frames = new Map([['frame.png', t.frames.get('frame.png')]]);
  return t;
}

test('screen reader evidence requires a live process, matching display and real transcript fields', () => {
  const id = 'nav.accessibility';
  const sql = navigationInputs([id])[id].files['Model.sql'];
  const reader = { available: true, pid: 47, version: 'Orca version 51.2, AT-SPI2 version: 2.62.2, Session: x11',
    binary: sha256('orca'), presenter: sha256('presenter') };
  const make = () => interrupted(id, [{
    view: [editor], fields: { [editor]: text(sql) }, controls: [field(editor)],
    state: workspace([tab('Model', 1, sql)]), reader, readerPid: reader.pid, speech: ['Screen reader on.'],
    desktop: { motion: true, contrast: false, scale: 1 },
  }]);
  const unavailable = make();
  unavailable.events[0].reader = { available: false, reason: 'Missing reader' };
  assert.match(validate(unavailable).result.reason, /Orca unavailable/);
  const exited = make();
  exited.events[0].readerPid = null;
  assert.match(validate(exited).result.reason, /Screen reader stopped/);
  for (const mutate of [
    (e) => { delete e.speech; },
    (e) => { e.speech = [true]; },
    (e) => { e.reader.pid = e.pid; },
    (e) => { e.reader.presenter = e.reader.binary; },
    (e) => { e.reader.version = e.reader.version.replace('x11', 'wayland'); },
  ]) {
    const t = make();
    mutate(t.events[0]);
    assert.throws(() => validate(t), /reader/);
  }
  assert.equal(validate(make()).result.reason, 'Step 2 interrupted. Stopped');
});

test('motion capture requires ten timed samples around a real key event even if the test later fails', () => {
  const id = 'nav.animation';
  const { files, commands } = navigationInputs([id])[id];
  const idx = commands.findIndex((c) => c.op === 'sample');
  const sql = files['Scroll.sql'];
  const make = () => {
    const state = { ...workspace([tab('Scroll', 1, sql)]), prefs: { font_size: 16 } };
    const fieldView = { state, view: [editor], fields: { [editor]: text(sql) }, controls: [field(editor)],
      window: [0, 0, 1280, 720] };
    const t = interrupted(id, commands.slice(0, idx + 1).map((cmd) =>
      cmd.key === 'ctrl+k' ? { state, ...spotlight() } : { ...fieldView, desktop: cmd.desktop }));
    const motion = t.events[idx];
    motion.keyNs = motion.ns - 85;
    motion.samples = Array.from({ length: 10 }, (_, i) => {
      const name = motion.command.sample + '-' + i + '.png';
      const digest = sha256('motion ' + i);
      t.frames.set(name, digest);
      return { name, ns: motion.ns - 90 + i * 9, sha256: digest };
    });
    return t;
  };
  for (const mutate of [
    (e) => { e.samples.pop(); },
    (e) => { e.samples[4].ns = e.samples[3].ns; },
    (e) => { e.keyNs = e.samples[1].ns; },
    (e) => { e.samples[3].sha256 = e.samples[4].sha256; },
    (e) => { e.samples[2].name = e.samples[0].name; },
  ]) {
    const t = make();
    mutate(t.events[idx]);
    assert.throws(() => validate(t), /motion sample/);
  }
});

function longList() {
  const commands = navigationInputs([large])[large].commands;
  const scripts = Object.entries(commands[0].closed).map(([name, sql], i) => tab(name, i + 1, sql));
  const long = scripts.find((q) => q.name.startsWith('Résumé'));
  const full = long.name + '.sql';
  const competitor = 'Regional Portfolio Target.sql';
  const count = scripts.length;
  const initial = workspace([tab('Start', count + 1, '', 'guide')], 0, scripts);
  const opened = workspace([{ ...long, recent: '100' }], 0, scripts.filter((q) => q !== long));
  const ledger = (index) => 'Ledger ' + String(index).padStart(3, '0') + '.sql';
  const rows = (name, rank, groups = [], query = '&', total = count) => {
    const result = spotlight(query, name, ['Scroll Spotlight results', ...groups]);
    if (name === full) result.controls[1].visible = full.slice(0, 27) + '…';
    result.announcements = ['Queries, ' + name + ' , ' + rank + ' of ' + total];
    return result;
  };
  const observations = [
    home, home, spotlight(),
    { ...spotlight('', 'Data Sources', ['Navigate']), announcements: ['Navigate, Data Sources , 12 of 37'] },
    rows(ledger(0), 1, ['Queries', count + ' results']),
    rows(full, count), rows(ledger(0), 1), rows(ledger(7), 8), rows(ledger(0), 1),
    rows(ledger(11), 12), rows(ledger(0), 1),
    rows(competitor, 1, [full, '2 results'], '&rpt', 2),
    rows(full, 2, [], '&rpt', 2), rows(full, 1, ['1 result'], '&resume', 1),
    { view: [editor], controls: [field(editor)], fields: { [editor]: text(long.sql) } }, {},
  ];
  const result = trace(large, observations.map((entry, i) => ({
    ...entry, state: i < 14 ? initial : opened, window: [0, 0, 850, 550],
  })));
  for (const i of [9, 10]) result.events[i].point[0] -= 60;
  return result;
}

test('long-list proof requires actual scrolling, full announcements and one recency update', () => {
  fails(longList, [
    (e) => { e[3].announcements = []; },
    (e) => { e[5].controls[1].visible = e[5].controls[1].name; },
    (e) => { e[5].announcements = ['Only the truncated name…']; },
    (e) => { e[7].controls[1].selected = false; },
    (e) => { e[9].view = e[10].view; e[9].controls = e[10].controls; },
    (e) => { e[11].controls[1].rect[1] = 245; },
    (e) => { e[13].controls[1].rect[1] = 590; },
    (e) => { e[14].state.closed[0].recent = '200'; },
    (e) => { e[15].state.tabs[0].recent = '0'; },
  ]);
  const changed = longList();
  changed.events[0].seed = sha256('changed library');
  assert.throws(() => validate(changed), /initial query library/);
});

function ranked() {
  const id = 'nav.spotlight-lru';
  const { files, commands } = navigationInputs([id])[id];
  const saved = Object.entries(commands[0].closed).map(([name, sql], i) => tab(name, i + 1, sql));
  const setup = tab('Setup', 5, files['Setup.sql']);
  const state = workspace([setup], 0, saved);
  const observations = [];
  const observe = (event) => observations.push(structuredClone({ ...event, state }));
  const result = (name, value) => {
    const t = state.tabs[state.active];
    t.cache = { headers: [name], rows: [[value]], total: 1 };
    observe({ view: ['Result grid. 1 row. 1 column.', name + ', INTEGER, column 1', name, value] });
  };
  const first = 'orders';
  const second = 'orders_archive';
  const ordered = ['orders', 'orders_archive', 'orders_north', 'orders_south'].map((s) => s + '.sql');
  const tables = ['orders, pondpilot.main', 'orders_archive, pondpilot.main'];
  const reverse = ([a, b, ...rest]) => [b, a, ...rest];
  const searchFor = (query, options, next = true) => {
    if (next) observe(spotlight());
    observe(spotlight(query, options[0], options.slice(1)));
  };
  const query = (name, timestamp) => {
    if (!state.tabs.some((t) => t.name === name)) {
      state.tabs.push(state.closed.splice(state.closed.findIndex((t) => t.name === name), 1)[0]);
    }
    state.active = state.tabs.findIndex((t) => t.name === name);
    const t = state.tabs[state.active];
    t.recent = timestamp;
    observe({ view: [editor], controls: [field(editor)], fields: { [editor]: text(t.sql) } });
  };
  const table = (name, timestamp) => {
    const object = '"pondpilot"."main"."' + name + '"';
    if (!state.tabs.some((t) => t.object === object)) {
      state.tabs.push({ ...tab(name, state.tabs.length + 10, '', 'file'), object });
    }
    state.active = state.tabs.findIndex((t) => t.object === object);
    state.tableAccess[object] = timestamp;
    result('id', name === first ? '901' : '902');
  };
  observe({ view: [editor] });
  setup.runs = 1;
  result('ready', '1');
  searchFor('&ord', ordered);
  query(first, '101');
  searchFor('&ord', ordered);
  query(second, '102');
  searchFor('/ord', tables);
  table(first, '103');
  searchFor('/ord', tables);
  table(second, '104');
  observe({});
  observe({ view: ['2 objects'] });
  searchFor('&ord', reverse(ordered));
  observe(spotlight('&ord', ordered[0]));
  query(first, '105');
  searchFor('/ord', reverse(tables));
  observe(spotlight('/ord', tables[0]));
  table(first, '106');
  searchFor('&ord', ordered);
  searchFor('/ord', tables, false);
  observe({ view: ['Result grid.'] });
  observe({});
  return trace(id, observations);
}

test('query and table recency are independent, survive restart and break unopened ties by label', () => {
  fails(ranked, [
    (e) => { e[3].controls[1].rect[1] = 300; },
    (e) => { e[15].state.tableAccess = {}; },
    (e) => { e[17].controls[2].rect[1] = 120; },
    (e) => { e[17].state.closed[0].recent = '99'; },
    (e) => { e[19].state.tabs[1].recent = '101'; },
    (e) => { e[19].state.tabs[2].recent = '106'; },
    (e) => { e[21].controls[1].rect[1] = 195; },
    (e) => { e[23].state.tableAccess['"pondpilot"."main"."orders_archive"'] = '107'; },
    (e) => { e[23].state.tabs[1].recent = '108'; },
    (e) => { e.at(-1).state.tabs[0].runs++; },
  ]);
});
