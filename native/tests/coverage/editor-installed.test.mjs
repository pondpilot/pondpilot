import assert from 'node:assert/strict';
import test from 'node:test';
import { editorContract, editorIds, editorInputs, verifyEditorTrace } from './editor-installed.mjs';
import { web } from './editor-library-installed.mjs';
import { editorMeasurements } from './editor-scale-installed.mjs';
import { editorCases } from './editor.mjs';
import { read, sha256, short } from './source.mjs';

// Synthetic inputs exercise the host validator. Only installed_editor.py can
// produce candidate observations and the corresponding rendered screenshots.
const binary = sha256('test binary');
const platform = 'linux-x11';
const seed = 'SELECT 0 AS waiting';

function trace(id) {
  const plan = structuredClone(editorInputs([id])[id]);
  const header = { id, platform, installedSha256: binary };
  const frames = new Map();
  const inputs = Object.values(plan.files).map(sha256);
  let pid = 0;
  const events = plan.commands.map((command, i) => {
    const event = {
      command,
      ns: i + 1,
      view: command.wait ? [command.wait] : [],
      editor: { text: seed, caret: 0, selection: null, focused: true },
      state: {
        active: 0,
        closed: [],
        tabs: [{ id: 3, recent: '100', sql: seed, rows: [], headers: [], versions: [] }],
      },
    };
    if (command.frame) {
      event.frame = sha256(command.frame);
      frames.set(command.frame, event.frame);
    }
    if (command.op === 'launch') {
      Object.assign(event, {
        pid: ++pid,
        binary,
        arch: 'x86_64',
        display: 'x11',
        os: 'Linux 7',
        cpu: 'test',
        files: i ? [] : Object.keys(plan.files).map((path) => path.split('/').at(-1)),
        inputs: [...inputs],
        lock: true,
      });
    }
    if (command.op === 'quit') {
      Object.assign(event, {
        pid,
        driver: 'libvulkan_lvp.so',
        exit: 0,
        workspace: sha256('workspace'),
        database: sha256('database'),
        inputs: [...inputs],
        lock: false,
      });
    }
    if (command.target) event.target = command.target;
    if (command.op === 'paste') event.pasted = command.text;
    return event;
  });
  const verify = () => verifyEditorTrace(id, header, events, frames, platform, binary).result;
  return { events, frames, header, verify };
}

function formatted(success = true) {
  const { sql, result } = JSON.parse(read('native/tests/editor-format.json')).find((item) =>
    success ? item.success : item.sql === "select 'unterminated",
  );
  const run = trace('formatter.' + short(sql));
  const [, paste, one, two, undo, quit] = run.events;
  paste.editor.text = sql;
  paste.editor.caret = Array.from(sql).length;
  for (const event of [one, two]) {
    event.editor.text = result;
    event.view.push(success ? 'SQL formatted' : 'Unclosed string');
  }
  undo.editor.text = success ? sql : seed;
  quit.state.tabs[0].sql = undo.editor.text;
  return run;
}

function highlighted() {
  const run = trace(editorIds.find((id) => id.startsWith('binding.')));
  const [, paste, selected, picker, filtered, copy, find, outside, dismiss] = run.events;
  const sql = paste.command.text;
  const fragment = sql.split('\n')[1];
  for (const event of run.events.slice(1, -2)) event.editor.text = sql;
  for (const event of [selected, copy, dismiss]) event.editor.selection = [11, 38];
  picker.view.push('Search editor commands');
  filtered.view.push('Copy with syntax highlighting');
  copy.before = 'no copy yet';
  copy.plain = fragment;
  copy.pasted = fragment;
  copy.view.push('Copied SQL with syntax highlighting');
  copy.html =
    '<pre style="white-space:pre">' +
    ['SELECT', "'&lt;a&gt;&amp;🦆'", 'AS', '"display"']
      .map((token, i) => '<span style="color:rgb(' + (i % 2) + ',0,0)">' + token + '</span>')
      .join(' ') +
    '</pre>';
  for (const event of [find, outside]) {
    event.editor.focused = false;
    event.view.push('Replace');
  }
  return run;
}

test('installed editor plans send every pinned formatter input without its expected result', () => {
  const ids = editorCases()
    .filter((c) => c.id.startsWith('formatter.'))
    .map((c) => c.id);
  assert.deepEqual(
    editorIds.filter((id) => id.startsWith('formatter.')),
    ids,
  );
  assert.equal(new Set(editorIds).size, editorIds.length);
  const inputs = editorInputs(ids);
  assert.deepEqual(Object.keys(inputs), ids);
  for (const [id, plan] of Object.entries(inputs)) {
    assert.equal(id, 'formatter.' + short(plan.commands[1].text));
    assert.doesNotMatch(JSON.stringify(plan), /"(?:expect|result|success)":/);
  }
});

test('accepts grouped formatting and rejected SQL only with the correct undo semantics', () => {
  for (const success of [true, false]) {
    const run = formatted(success);
    assert.equal(run.verify().status, 'passed');
    const undo = run.events.at(-2);
    undo.editor.text = run.events[3].editor.text;
    assert.equal(run.verify().status, 'failed');
  }
  for (const alter of [
    (events) => (events[2].editor.text += ' '),
    (events) => (events[3].view = []),
    (events) => events[3].state.tabs[0].versions.push({ kind: 'run' }),
    (events) => (events[3].state.tabs[0].recent = '101'),
    (events) => (events.at(-1).state.tabs[0].sql = 'different'),
  ]) {
    const run = formatted();
    alter(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

test('rejects reordered input, wrong process, stale capture and modified source', () => {
  const invalid = [
    (run) => (run.events[3].ns = run.events[2].ns),
    (run) => (run.events[1].command.text = 'other input'),
    (run) => (run.header.installedSha256 = sha256('other')),
    (run) => (run.events[0].display = 'wayland'),
    (run) => (run.events[0].binary = sha256('other')),
    (run) => run.events.at(-1).pid++,
    (run) => (run.events.at(-1).lock = true),
    (run) => (run.events.at(-1).inputs[0] = sha256('other')),
    (run) => run.frames.set('frame.png', sha256('other')),
    (run) => run.frames.set('unused.png', sha256('unused')),
    (run) => run.events.pop(),
  ];
  for (const corrupt of invalid) {
    const run = formatted();
    corrupt(run);
    assert.throws(run.verify);
  }
});

test('an interrupted editor action retains the failing step and cannot earn a pass', () => {
  const run = formatted();
  const command = run.events[2].command;
  run.events.splice(2, 4, {
    command,
    ns: 3,
    name: 'frame.png',
    frame: run.frames.get('frame.png'),
    interrupted: 'lost focus',
  });
  const result = run.verify();
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Step 3.*lost focus/);
  run.events.push({ command, ns: 4 });
  assert.throws(run.verify, /interruption/);
});

test('requires both clipboard formats and a live selection when focus returns', () => {
  assert.equal(highlighted().verify().status, 'passed');
  for (const corrupt of [
    (events) => (events[5].pasted = 'plain copy from another owner'),
    (events) => (events[5].html = events[5].html.replace('&lt;a&gt;', '<a>')),
    (events) => (events[5].html = events[5].html.replaceAll('rgb(1', 'rgb(0')),
    (events) => (events[5].editor.selection = null),
    (events) => events[7].view.push('Search editor commands'),
    (events) => (events[8].editor.selection = [0, 27]),
  ]) {
    const run = highlighted();
    corrupt(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

function histories() {
  const run = trace('library.clear-history');
  function copy(id, name, n) {
    const query = (n) => 'SELECT ' + n + ' AS value';
    return {
      id,
      name,
      recent: String(id),
      sql: query(n + 2),
      headers: ['value'],
      rows: [[String(n + 1)]],
      versions: ['manual', 'run', 'auto'].map((kind, i) => ({ kind, content: query(n + i) })),
    };
  }
  const tabs = [copy(2, 'other', 10), copy(3, 'Probe', 1)];
  const after = structuredClone(tabs);
  after[1].versions = [];
  const last = run.events.slice(-11);
  for (const [i, event] of last.entries()) {
    event.state.tabs = structuredClone(i < 5 ? tabs : after);
    event.state.active = i < 7 ? 1 : 0;
    event.editor.text = event.state.tabs[event.state.active].sql;
  }
  last[2].view.push('Version history');
  last[8].view.push(
    'Version history',
    tabs[0].sql,
    ...tabs[0].versions.map((v) => '1 UTC   ' + v.kind),
  );
  return run;
}

test('cancelling is reversible and clearing history cannot replay SQL or touch the neighboring tab', () => {
  assert.equal(histories().verify().status, 'passed');
  for (const corrupt of [
    (events) => events[2].state.tabs[1].versions.pop(),
    (events) => (events[5].state.tabs[1].recent = '200'),
    (events) => events[6].state.tabs[0].versions.pop(),
    (events) => (events[6].editor.text = 'SELECT 9'),
    (events) => (events[10].state.tabs[1].rows = [['3']]),
  ]) {
    const run = histories();
    corrupt(run.events.slice(-11));
    assert.equal(run.verify().status, 'failed');
  }
  const reused = histories();
  reused.events.at(-5).pid = 1;
  assert.throws(reused.verify, /process/);
});

test('installed editor plans cover each editor and library control and each FlowScope fixture', () => {
  const ids = read('native/tests/coverage/controls.tsv')
    .split('\n')
    .map((row) => row.split('\t')[0])
    .filter((id) => /^(editor|library)\./.test(id));
  assert.deepEqual(editorIds.filter((id) => /^(editor|library)\./.test(id)).sort(), ids.sort());
  assert.deepEqual(
    editorIds.filter((id) => id.startsWith('flowscope.')),
    editorCases()
      .filter((row) => row.id.startsWith('flowscope.'))
      .map((row) => row.id),
  );
  const selected = editorIds.filter(
    (id) => !id.startsWith('formatter.') && id !== 'library.transfer',
  );
  const plans = editorInputs(selected);
  for (const [id, plan] of Object.entries(plans)) {
    assert.equal(plan.commands[0].op, 'launch', id);
    assert.equal(plan.commands.at(-1).op, 'quit', id);
    const frames = plan.commands.filter((command) => command.frame).map((command) => command.frame);
    assert.equal(new Set(frames).size, frames.length, id);
    assert.ok(frames.includes('frame.png'), id);
    assert.doesNotMatch(
      JSON.stringify(plan),
      /"(?:expect|result|success|status|diagnostics|statements)":/,
      id,
    );
  }
});

test('transfer starts with a web-exported archive containing only the two SQL files', () => {
  const plan = editorInputs(['library.transfer'])['library.transfer'];
  assert.deepEqual(plan.files, {});
  const { scripts } = web({ archive: plan.zip });
  assert.deepEqual(scripts, [
    { name: 'Total', content: 'SELECT sum(amount) AS total FROM data' },
    {
      name: 'Joined',
      content:
        'SELECT s.amount, d.city FROM data AS s INNER JOIN catalogue.main.locations AS d ON s.id = d.id ORDER BY s.id',
    },
  ]);
  assert.deepEqual(
    plan.commands.filter((c) => c.op === 'transfer').map((c) => [c.name, c.answer]),
    [
      ['queries.zip', 'Open'],
      ['sales.csv', 'Cancel'],
      ['sales.csv', 'Open'],
      ['catalogue.duckdb', 'Open'],
    ],
  );
  assert.deepEqual(
    plan.commands.filter((c) => c.op === 'run').map((c) => c.target),
    ['Run all'],
  );
});

function splitSql() {
  const run = trace('flowscope.split');
  const sql = "-- intro;\nSELECT 'a;🦆' AS value; /* ; */ SELECT 2;";
  for (const e of run.events) {
    e.editor.text = sql;
    Object.assign(e.state.tabs[0], { sql, binding: 'regions' });
  }
  const [, , bound, outline, , , issues] = run.events;
  bound.state.prefs = { lint: true, severity: 2, disabled: ['LINT_AM_004'] };
  outline.editor.focused = false;
  outline.view.push('1 of 2');
  outline.symbols = [
    'SELECT    Statement 1    Line 2, column 1 to line 2, column 22',
    'SELECT    Statement 2    Line 2, column 32 to line 2, column 40',
  ];
  issues.markers = [
    {
      view: ['LINT_RF_004', 'INFO', '1 of 2', 'Diagnostic 1    Line 2, column 17 to line 2, column 22'],
      editor: { text: sql, caret: 31, selection: [26, 31] },
    },
    {
      view: ['LINT_LT_012', 'INFO', '2 of 2', 'Diagnostic 2    Line 2, column 40 to line 2, column 41'],
      editor: { text: sql, caret: 50, selection: [49, 50] },
    },
  ];
  return run;
}

test('rejects a changed statement span, severity, selection or catalog even when the SQL is unchanged', () => {
  assert.equal(splitSql().verify().status, 'passed');
  for (const mutate of [
    (e) => e[3].symbols.pop(),
    (e) => (e[3].symbols[0] = e[3].symbols[0].replace('22', '25')),
    (e) => (e[6].markers[0].view[1] = 'WARNING'),
    (e) => (e[6].markers[0].editor.selection = [0, 1]),
    (e) => (e[2].state.tabs[0].binding = 'another_table'),
    (e) => (e[6].markers[0].view[0] = 'PARSE_ERROR'),
  ]) {
    const run = splitSql();
    mutate(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

function refusedClipboard() {
  const run = trace('editor.clipboard');
  const plan = editorInputs(['editor.clipboard'])['editor.clipboard'];
  const original = plan.files['Probe.sql'];
  const first = Array.from(original.split('\n')[0]).length;
  const rows = 'A\nBB\nCCC';
  for (const e of run.events) {
    e.state.tabs[0].sql = original;
    e.state.tabs.push({
      name: 'Neighbor',
      sql: plan.files['Neighbor.sql'],
      versions: [],
      headers: [],
      rows: [],
    });
    e.editor = { text: original, caret: first, selection: [1, first], focused: true };
  }
  const [open, , owner, denied, paste, undo, copy, , restart, , cut] = run.events;
  open.noSelection = false;
  restart.noSelection = true;
  Object.assign(cut, {
    fault: ['editor test: rejecting selection ownership'],
    before: 'prior clipboard',
    after: 'prior clipboard',
  });
  Object.assign(owner, { pid: 420, mode: 0, audit: ['owned'] });
  Object.assign(denied, { pid: 420, mode: 0, audit: ['owned', 'refused 13'] });
  Object.assign(paste, {
    pid: 420,
    mode: 0o600,
    audit: ['owned', 'refused 13', 'sent ' + sha256(rows)],
    clipboard: rows,
  });
  const sql = '!A\n!BB\n!CCC';
  paste.editor = { text: sql, caret: 2, selection: null, focused: true };
  paste.state.tabs[0].sql = sql;
  undo.clipboard = rows;
  copy.plain = 'α🦆\nββé\n三四五六';
  return run;
}

test('clipboard retry requires an actual refusal, the same external provider and intact multiselections', () => {
  assert.equal(refusedClipboard().verify().status, 'passed');
  for (const mutate of [
    (e) => e[3].audit.pop(),
    (e) => (e[3].mode = 0o600),
    (e) => e[3].audit.push('sent ' + sha256('')),
    (e) => e[4].pid++,
    (e) => (e[4].state.tabs[1].sql = 'another tab'),
    (e) => (e[4].editor.caret = e[4].editor.text.length),
    (e) => (e[5].editor.selection = null),
    (e) => (e[6].plain = 'α🦆'),
    (e) => (e[8].noSelection = false),
    (e) => (e[10].fault = []),
    (e) => (e[10].after = ''),
    (e) => (e[10].editor.text = '!!!'),
    (e) => e[10].state.tabs[0].versions.push({ kind: 'auto' }),
  ]) {
    const run = refusedClipboard();
    mutate(run.events);
    assert.equal(run.verify().status, 'failed');
  }
});

test('combined editor contract cannot pass with a missing or failed fixture replay', () => {
  const ok = { status: 'passed', observed: 'Observed edit.', effects: 'Preserved SQL.' };
  const combined = '41f6cfca022aaefc';
  const results = new Map(editorIds.map((id) => [id, ok]));
  assert.equal(editorContract(results).status, 'passed');
  for (const id of editorIds.filter(
    (id) =>
      /^(flowscope|formatter)\./.test(id) ||
      ['editor.lint', 'editor.stale', 'editor.colors'].includes(id),
  )) {
    results.delete(id);
    assert.equal(editorContract(results).status, 'failed', id);
    results.set(id, { status: 'failed', reason: 'interrupted' });
    assert.equal(editorContract(results).status, 'failed', id);
    results.set(id, ok);
  }
  results.set(combined, { status: 'failed', reason: 'lost selection' });
  assert.deepEqual(editorContract(results), results.get(combined));
  results.delete(combined);
  assert.throws(() => editorContract(results), /Missing combined editor run/);
});

test('large editor measurements require ordered input, matching hits, memory and latency within budget', () => {
  const memory = { VmRSS: 314572800, VmHWM: 419430400 };
  const events = [
    { command: { op: 'keys' }, ns: 1, editor: { caret: 0 } },
    {
      command: { op: 'timed', keys: ['x', 'y'] },
      ns: 1200000000,
      memory,
      editor: { caret: 2, rect: [200, 300, 1000, 180] },
      samples: [
        { begin: 2000000, end: 30000000, before: 0, after: 1 },
        { begin: 32000000, end: 72000000, before: 1, after: 2 },
      ],
    },
    {
      command: { op: 'aim', start: [90, 8], end: [-20, -12] },
      ns: 3300000000,
      begin: 1300000000,
      end: 1510000000,
      memory,
      editor: { caret: 9 },
      offset: 9,
      bounds: [200, 300, 1000, 180],
      start: [290, 308],
      finish: [1180, 468],
    },
  ];
  assert.deepEqual(editorMeasurements(events), {
    keys: [28, 40],
    hit: [210],
    peak: 400,
    paste: [],
    run: [],
  });
  for (const alter of [
    (e) => delete e[1].memory,
    (e) => (e[2].memory.VmHWM = 1024 ** 3),
    (e) => (e[1].samples[1].end = 600000000),
    (e) => (e[1].samples[0].end = 33000000),
    (e) => (e[1].samples[1].after = 1),
    (e) => e[1].samples.pop(),
    (e) => e[1].editor.caret++,
    (e) => e[2].finish[0]++,
    (e) => e[2].offset++,
    (e) => (e[2].end = 3000000000),
  ]) {
    const changed = structuredClone(events);
    alter(changed);
    assert.throws(() => editorMeasurements(changed));
  }
});
