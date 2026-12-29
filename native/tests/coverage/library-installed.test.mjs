import assert from 'node:assert/strict';
import test from 'node:test';
import { web } from './editor-library-installed.mjs';
import { libraryIds, libraryInputs, verifyLibraryTrace } from './library-installed.mjs';
import { read, sha256 } from './source.mjs';

const binary = sha256('fixture');
const platform = 'linux-x11';
const editor = 'SQL editor';
const sql = 'SELECT 1;';
const save = 'a1ff08ece6eeeb8f';
const selection = '2461e07b3bd1c164';
const output = 'a615cc977e249adb';
const sharing = '4b1e36d08da52775';

// Minimal synthetic traces exercise replay only. Installed qualification
// always uses the private display, accessibility tree and package binary.
function trace(id) {
  const plan = libraryInputs([id])[id];
  const header = { id, platform, installedSha256: binary };
  const artifacts = new Map();
  const events = plan.commands.map((command, i) => {
    const event = {
      command,
      ns: (i + 1) * 1e9,
      observed: (i + 1) * 1e9 - 50000000,
      window: [0, 0, 1180, 768],
      fields: {},
      items: [],
      versions: [],
      view: command.wait ? [command.wait] : [],
      state: { tabs: [], active: 0, closed: [], sources: [] },
    };
    documents(event, ['']);
    if (command.op === 'launch')
      Object.assign(event, {
        pid: 123,
        binary,
        arch: 'x86_64',
        display: 'x11',
        cpu: 'test',
        os: 'Linux 7',
        files: [],
        inputs: {},
        lock: true,
      });
    if (command.op === 'quit')
      Object.assign(event, {
        pid: 123,
        exit: 0,
        lock: false,
        owner: false,
        driver: 'libvulkan_lvp.so',
        inputs: {},
        workspace: sha256('state'),
        database: sha256('database'),
      });
    if (command.target) {
      event.button = { name: command.target, role: 'button', rect: [10, 20, 90, 26] };
      event.point = [55, 33];
    }
    if (command.frame) {
      const bytes = Buffer.from(command.frame);
      artifacts.set(command.frame, bytes);
      event.frame = sha256(bytes);
    }
    if (command.op === 'paste') event.pasted = command.text;
    return event;
  });
  const verify = () => verifyLibraryTrace(id, header, events, platform, binary, artifacts).result;
  return { events, header, artifacts, verify };
}

function documents(event, texts, active = 0, selected = [active]) {
  const tabs = texts.map((text, i) => ({
    name: i ? 'query_' + i : 'query',
    id: i + 1,
    kind: 'script',
    sql: text,
    cache: { rows: [], headers: [], total: 0 },
    endings: '',
    versions: [],
  }));
  event.state = { active, tabs, closed: [], sources: [] };
  event.items = tabs.map(({ name }, i) => ({
    name: name + '.sql',
    selected: selected.includes(i),
  }));
  event.fields[editor] = { text: texts[active], focused: true, editable: true };
}

function saved(id = save) {
  const run = trace(id);
  for (const event of run.events.slice(3)) {
    documents(event, [sql]);
    event.view.push('History');
    event.state.tabs[0].versions.push({
      content: sql,
      kind: 'manual',
      time: '100',
      lines: 1,
      characters: sql.length,
    });
  }
  return run;
}

function diff() {
  const run = saved('1321acf2c70d0b99');
  const [edit, panel, select] = run.events.slice(5);
  for (const e of run.events.slice(5)) {
    e.fields[editor].text = e.state.tabs[0].sql = 'SELECT 2;';
    e.state.tabs[0].versions.push({
      content: 'SELECT 2;',
      kind: 'auto',
      time: '1100000000',
      lines: 1,
      characters: 9,
    });
  }
  for (const e of [panel, select]) {
    delete e.fields[editor];
    e.view.push(
      'Version history',
      'Working copy',
      'This version matches the working copy.',
      'Restore',
      '1 line  ·  9 characters',
    );
    e.versions = [
      {
        name: '1970-01-01 00:00:01 UTC   auto, 1 line  ·  Current, ',
        selected: e === panel,
        rect: [10, 20, 90, 26],
      },
      {
        name: '1970-01-01 00:00:00 UTC   manual, 1 line, ',
        selected: e === select,
        rect: [10, 50, 90, 26],
      },
    ];
  }
  select.view.push('Close version history', '1 change', '1−', '1+', sql, edit.fields[editor].text);
  select.button = { ...panel.versions[1], role: 'button' };
  select.point = [55, 63];
  return run;
}

function explorer() {
  const run = trace(selection);
  documents(run.events[3], ['', ''], 1);
  const expected = [[2], [1], [1], [0, 1, 2], [], [0], [0, 2], [], [2], [1], [1]];
  for (const [i, items] of expected.entries()) {
    const e = run.events[4 + i];
    documents(e, ['', '', ''], [2, 1, 1, 1, 1, 0, 0, 0, 2, 1, 1][i], items);
    if (items.length > 1) e.view.push(items.length + ' selected    •••');
  }
  return run;
}

function exported() {
  const run = trace(output);
  const [typed, menu, save, done] = run.events.slice(-4);
  const name = save.command.name;
  const bytes = Buffer.from(typed.command.text);
  for (const event of [typed, menu, save, done]) documents(event, [typed.command.text]);
  menu.view.push('Share link');
  save.picker = {
    pid: 333,
    backend: 'xdg-desktop-portal-gtk',
    suggested: 'query.sql',
    entered: '/case/' + output + '/' + name,
    action: 'Save',
    closed: true,
    sha256: sha256(bytes),
  };
  done.inputs[name] = { bytes: bytes.length, sha256: sha256(bytes) };
  run.artifacts.set(name, bytes);
  return run;
}

function shared() {
  const run = trace(sharing);
  const body = "-- café 🦆\nSELECT '🦆' AS bird;\n";
  let count = 0;
  let pid = 30;
  let url;
  for (const e of run.events) {
    const c = e.command;
    if (c.op === 'launch') e.pid = ++pid;
    if (c.op === 'quit') e.pid = pid;
    if (c.field === 'Paste a PondPilot link') {
      url ??= c.text;
      e.fields[c.field] = { text: c.text };
      e.view.push('Review imported SQL before running it.', 'Open', 'Cancel');
    }
    if (c.target === 'Open' && c.wait === editor) count++;
    if (count) {
      documents(e, Array(count).fill(body), count - 1);
      for (const tab of e.state.tabs) tab.endings = 'crlf';
    } else {
      e.state.tabs[0].kind = 'guide';
      e.items = [];
    }
    if (c.target === 'Share link')
      e.view.push(
        'Anyone with the link can read this SQL.',
        'Check for sensitive values before sharing.',
      );
    if (c.op === 'copy') Object.assign(e, { before: 'awaiting copy', copied: url });
  }
  return run;
}

test('all web script cases have isolated plans and one primary capture', () => {
  const ids = read('native/tests/web-cases.tsv')
    .trim()
    .split('\n')
    .map((s) => s.split('\t'))
    .filter((row) => row[1] === '11')
    .map((row) => row[0]);
  assert.deepEqual(libraryIds, ids);
  assert.equal(libraryIds.length, 13);
  const plans = libraryInputs();
  for (const [id, { commands }] of Object.entries(plans)) {
    assert.equal(commands[0].op, 'launch', id);
    assert.equal(commands.at(-1).op, 'quit', id);
    assert.equal(commands.filter((c) => c.frame === 'frame.png').length, 1, id);
    assert.doesNotMatch(JSON.stringify(commands), /"(?:expected|result|observed|effects|status)":/);
  }
  assert.throws(() => libraryInputs(['unknown']));
  assert.throws(() => libraryInputs([save, save]));
  plans[save].commands[0].op = 'quit';
  assert.equal(libraryInputs([save])[save].commands[0].op, 'launch');
});

test('the actual web decoder accepts both pinned emoji and CRLF fixtures', () => {
  const urls = libraryInputs([sharing])
    [sharing].commands.filter((c) => c.field === 'Paste a PondPilot link')
    .map((c) => c.text);
  assert.equal(urls.length, 3);
  assert.notEqual(urls[0], urls[1]);
  assert.ok(urls[0].startsWith(urls[2]) && urls[2].length < urls[0].length);
  const shared = { name: 'query', content: "-- café 🦆\r\nSELECT '🦆' AS bird;\r\n" };
  assert.deepEqual(web({ links: urls.slice(0, 2) }).shared, [shared, shared]);
});

test('web links must round-trip CRLF and preserve distinct scripts on denial and restart', () => {
  assert.equal(shared().verify().status, 'passed');
  for (const alter of [
    (events) => (events.find((e) => e.copied).before = ''),
    (events) => (events.find((e) => e.command.frame === 'gzip.png').state.tabs[0].endings = ''),
    (events) => (events.find((e) => e.command.frame === 'frame.png').state.active = 0),
    (events) => (events.at(-2).items[1].selected = false),
    (events) => (events.at(-2).fields[editor].text = 'different'),
    (events) => (events.at(-1).state.tabs[1].id = 9),
  ]) {
    const run = shared();
    alter(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

test('transient save has a deadline and leaves exactly one unexecuted manual version', () => {
  assert.equal(saved().verify().status, 'passed');
  for (const breakCase of [
    ([, , , event]) => (event.state.tabs[0].versions[0].kind = 'auto'),
    ([, , , event]) => (event.state.tabs[0].cache.rows = [['1']]),
    ([, , , event]) => event.view.push('Query running'),
    ([, , , event]) => event.view.push('Result grid. 1 row.'),
    ([, , , event]) => event.view.push('Line 1, statement 1\nError'),
    ([, , , event]) => (event.state.tabs[0].versions[0].lines = 2),
    ([, , , , clear]) => clear.view.push('Version saved'),
    ([, , , , clear]) => (clear.view = []),
    ([, , , , clear, done]) => {
      clear.observed += 4e9;
      clear.ns += 4e9;
      done.ns += 4e9;
    },
    ([, , , , , done]) => (done.state.tabs[0].versions = []),
  ]) {
    const run = saved();
    breakCase(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

test('query row selection is independent of the current tab and survives Ctrl-click', () => {
  assert.equal(explorer().verify().status, 'passed');
  for (const breakCase of [
    (events) => (events[7].items[2].selected = false),
    (events) => (events[8].items[1].selected = true),
    (events) => (events[10].items[0].selected = false),
    (events) => (events[11].items[0].selected = true),
    (events) => (events[12].state.active = 0),
    (events) => (events[13].state.tabs[2].id = 45),
  ]) {
    const run = explorer();
    breakCase(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

test('a history diff must bind both timestamps and compare without restoring or running', () => {
  assert.equal(diff().verify().status, 'passed');
  for (const alter of [
    (e) => (e.versions[0].name = e.versions[0].name.replace(':01 ', ':02 ')),
    (e) => (e.versions[1].selected = false),
    (e) => (e.state.tabs[0].sql = sql),
    (e) => e.view.push('Restore'),
    (e) => (e.view = e.view.filter((n) => n !== '1+')),
    (e) => e.view.push('Query running'),
  ]) {
    const run = diff();
    alter(run.events.at(-2));
    assert.equal(run.verify().status, 'failed');
  }
});

test('the real chooser must suggest the original filename and preserve byte identity', () => {
  assert.equal(exported().verify().status, 'passed');
  for (const field of ['suggested', 'entered', 'backend', 'closed']) {
    const run = exported();
    run.events.at(-2).picker[field] = field === 'closed' ? false : 'wrong';
    assert.equal(run.verify().status, 'failed');
  }
  const changed = exported();
  changed.artifacts.set('exported_script.sql', Buffer.from('SELECT 1;'));
  assert.throws(changed.verify, /changed SQL export/);
});

test('rejects changed inputs, process, frames, extra outputs and out-of-order actions', () => {
  for (const alter of [
    (run) => (run.header.platform = 'linux-wayland'),
    (run) => (run.events[0].binary = sha256('different')),
    (run) => (run.events[2].point = [-5, 0]),
    (run) => (run.events[3].pasted = 'wrong'),
    (run) => (run.events[3].observed = run.events[2].ns),
    (run) => (run.events[4].ns = run.events[3].ns),
    (run) => run.events.at(-1).pid++,
    (run) => (run.events.at(-1).inputs.extra = {}),
    (run) => run.artifacts.delete('frame.png'),
    (run) => run.artifacts.set('confirmation.png', Buffer.from('other')),
    (run) => run.artifacts.set('extra.sql', Buffer.from('unexpected')),
  ]) {
    const run = saved();
    alter(run);
    assert.throws(run.verify);
  }
});

test('an interrupted installed action records a failed case with its own frame', () => {
  const run = saved();
  run.events.splice(3);
  const frame = run.artifacts.get('frame.png');
  run.artifacts.delete('confirmation.png');
  Object.assign(run.events.at(-1), {
    interrupted: 'Missing editor',
    name: 'frame.png',
    frame: sha256(frame),
  });
  assert.match(run.verify().reason, /Step 3 interrupted.*Missing editor/);
});

test('failed exports retain the chooser and any output, each bound to the interrupted step', () => {
  const run = exported();
  run.events.pop();
  const event = run.events.at(-1);
  const failure = Buffer.from('failed after writing');
  run.artifacts.set('interrupted.png', failure);
  Object.assign(event, {
    interrupted: 'Lost focus',
    partial: { 'save.png': event.frame, 'exported_script.sql': event.picker.sha256 },
    name: 'interrupted.png',
    frame: sha256(failure),
  });
  assert.match(run.verify().reason, /interrupted.*Lost focus/);
  run.artifacts.set('save.png', Buffer.from('different'));
  assert.throws(run.verify, /changed partial script artifact/);
});
