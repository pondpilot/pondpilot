// Synthetic traces here are validator unit fixtures only.
// Installed runs get separate captures from the isolated desktop recorder.
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PNG } from 'playwright-core/lib/utilsBundle';

import {
  bindingsIds,
  bindingsInputs,
  bindingsResults,
  verifyBindingsTrace,
} from './bindings-installed.mjs';
import { bindings } from './editor.mjs';
import { sha256 } from './source.mjs';

const others = 'binding.9d5774703f59fe5e';
const inventory = bindings();
const binary = sha256('test executable');
const command = (name, keys) =>
  inventory.find(
    ({ binding: b }) => b.command === name && (keys === undefined || b.shortcut === keys),
  ).id;
const end = command('cursorBottomSelect');
const quick = command('quickInput.first', 'Ctrl+Home');
const manual = command('acceptAlternativeSelectedSuggestion', 'Shift+Enter');
const find = command('actions.find');
const findArgs = command('editor.actions.findWithArgs');
const findNext = command('editor.action.nextSelectionMatchFindAction');
const findPrevious = command('editor.action.previousSelectionMatchFindAction');
const allMatches = command('editor.action.selectAllMatches');
const pageDown = command('cursorPageDown');
const columnPage = command('cursorColumnSelectPageDown');
const fold = command('editor.createFoldingRangeFromSelection');
const scroll = command('editor.action.scrollDownHover');
const signature = command('editor.action.triggerParameterHints');
const guarded = command('showNextParameterHint', 'Alt+DownArrow');
const refs = command('goToNextReference', 'F4');
const highlight = command('editor.action.wordHighlight.trigger');
const multi = command('editor.action.addSelectionToNextFindMatch');
const runAll = command('pondpilot.runAll');
const picker = 'Search editor commands',
  location = 'Line or line:column';
const watched = 'Search by name';
const characters = (s) => Array.from(s).length;

test('all reviewed SQL gestures except the separately installed rich-copy action are dispatched', () => {
  assert.equal(bindingsIds.length, 251);
  assert.deepEqual(
    bindingsIds,
    inventory.map((r) => r.id).filter((id) => id !== others),
  );
  assert.throws(() => bindingsInputs([others]), /Unknown/);
  assert.throws(() => bindingsInputs([end, end]), /duplicate/);
  assert.throws(() => bindingsInputs([]), /Unknown/);
  const inputs = bindingsInputs();
  assert.equal(new Set(Object.values(inputs).map((p) => JSON.stringify(p))).size, 251);
  for (const { id, binding } of inventory.filter((r) => r.id !== others)) {
    const p = inputs[id];
    assert.deepEqual(Object.keys(p), ['files', 'commands']);
    const commands = p.commands;
    assert.deepEqual(
      commands.slice(0, 4).map((c) => c.op),
      ['launch', 'run', 'outside', 'prepare'],
    );
    assert.equal(commands.at(-1).op, 'quit');
    const alternate = commands[2],
      target = commands.filter((c) => c.frame === 'frame.png');
    assert.equal(target.length, 1, id);
    assert.equal(target[0].op, 'keys');
    if (binding.shortcut) assert.deepEqual(target[0].keys, alternate.keys, id);
    else {
      assert.deepEqual(alternate.keys, ['F1']);
      assert.deepEqual(target[0].keys, ['Return']);
      const previous = commands[commands.indexOf(target[0]) - 1];
      assert.equal(previous.field, picker, id);
      assert.ok(previous.text, id);
    }
    for (const step of commands) {
      for (const key of [
        'expected',
        'result',
        'effects',
        'verify',
        'status',
        'observed',
        'reason',
        'revision',
      ])
        assert(!Object.hasOwn(step, key), id + ' disclosed ' + key);
    }
  }
  inputs[end].commands[2].keys[0] = 'ctrl+home';
  assert.deepEqual(bindingsInputs([end])[end].commands[2].keys, ['ctrl+shift+End']);
});

test('physical key variants, conflicting overrides and option guards have distinct procedures', () => {
  const gesture = (name, shortcut) =>
    bindingsInputs([command(name, shortcut)])[command(name, shortcut)].commands[2].keys;
  assert.deepEqual(gesture('editor.action.addCommentLine'), ['ctrl+k', 'ctrl+c']);
  assert.deepEqual(gesture('editor.action.revealDefinitionAside', 'Ctrl+K F12'), ['ctrl+k', 'F12']);
  assert.deepEqual(gesture('editor.action.revealDefinitionAside', 'Ctrl+K Ctrl+F12'), [
    'ctrl+k',
    'ctrl+F12',
  ]);
  assert.deepEqual(gesture('editor.action.jumpToBracket'), ['ctrl+shift+backslash']);
  assert.deepEqual(gesture('editor.action.autoFix'), ['alt+shift+period']);
  assert.deepEqual(gesture('acceptAlternativeSelectedSuggestion', 'Shift+Tab'), ['shift+Tab']);
  const focus = inventory.filter((r) => r.binding.command === 'focusSuggestion');
  assert.equal(focus.length, 2);
  assert(
    focus.every(
      (r) => r.state === 'denied' && r.binding.when.includes('!suggestWidgetHasFocusedSuggestion'),
    ),
  );
  const cases = bindingsInputs();
  for (const row of inventory.filter((r) => r.binding.shortcut === 'Ctrl+I')) {
    assert.equal(row.state, 'denied');
    const keys = cases[row.id].commands.filter((c) => c.op === 'keys').map((c) => c.keys.join(' '));
    assert(keys.includes('ctrl+space') && keys.includes('ctrl+i'));
  }
  for (const name of [
    'jumpToNextSnippetPlaceholder',
    'jumpToPrevSnippetPlaceholder',
    'leaveSnippet',
  ]) {
    for (const row of inventory.filter((r) => r.binding.command === name)) {
      assert.equal(row.state, 'denied');
      const steps = cases[row.id].commands;
      assert(
        steps.findIndex((c) => c.keys?.includes('Return')) <
          steps.findIndex((c) => c.frame === 'frame.png'),
      );
    }
  }
});

function recording(id = end, platform = 'linux-x11') {
  const { files, commands } = bindingsInputs([id])[id];
  const names = Object.keys(files),
    inputs = Object.values(files).map(sha256);
  const initial = files['Binding.sql'],
    sql = commands[3].text;
  const header = { id, platform, installedSha256: binary };
  const frames = new Map();
  const tab = (name, id) => ({
    name,
    id,
    kind: 'script',
    sql: sha256(files[name + '.sql']),
    cursor: [0, 0],
    recent: '1',
    versions: [],
    history: [],
    endings: '',
    headers: [],
    rows: [],
  });
  const original = {
    active: 1,
    tabs: [tab('Witness', 2), tab('Binding', 3)],
    prefs: { font_size: 14, lines: 8 },
    sources: files['data.csv'] ? [['data', 'data.csv']] : [],
  };
  const result = structuredClone(original);
  Object.assign(result.tabs[1], {
    recent: '2',
    history: [initial],
    versions: [['run', sha256(initial)]],
    headers: ['witness'],
    rows: [['907']],
  });
  const engine = platform === 'linux-x11' ? 'xdotool' : 'wtype';
  const events = commands.map((command, i) => {
    const e = {
      ns: 1000 + i,
      command,
      saved: structuredClone(i === 0 ? original : result),
      view: [],
      fields: {},
      selected: [],
      focus: ['SQL editor'],
      cards: {},
      editor: {
        focused: true,
        rect: [284, 130, 976, 176],
        caret: 0,
        selection: null,
        text: i < 3 ? initial : sql,
      },
    };
    if (command.keys) {
      e.engine = engine;
      e.sent = [...command.keys];
    }
    if (command.op === 'paste' || command.op === 'prepare') e.pasted = command.text;
    if (command.frame) {
      const image = new PNG({ width: 72, height: 72 });
      image.data.fill(255);
      image.data[0] = 19;
      const bytes = PNG.sync.write(image);
      frames.set(command.frame, bytes);
      e.frame = sha256(bytes);
    }
    return e;
  });
  const [launch, run, outside, prepare] = events;
  Object.assign(launch, {
    binary,
    pid: 121,
    lock: true,
    display: platform.slice(6),
    os: 'Linux test',
    cpu: 'test CPU',
    arch: 'x86_64',
    files: names,
    inputs,
  });
  run.target = 'Run all';
  run.view.push('907', 'Result grid. 1 row. 1 column. Use arrow keys to select a cell.');
  const modal = {
    editor: null,
    focus: [watched],
    view: ['Database and schema', watched, 'Close'],
    fields: { [watched]: { focused: true, text: 'zz', selection: null, caret: 2 } },
    saved: structuredClone(result),
  };
  Object.assign(outside, structuredClone(modal), {
    pasted: 'zz',
    target: 'pondpilot.main  ▾',
    before: modal,
  });
  prepare.before = { text: initial, caret: 0, selection: null };
  prepare.editor.caret = characters(sql);
  const quit = events.at(-1);
  Object.assign(quit, {
    pid: 121,
    exit: 0,
    lock: false,
    driver: 'libvulkan_lvp.so',
    workspace: sha256('state'),
    database: sha256('database'),
    inputs: [...inputs],
  });
  function entry(i, name, text) {
    const e = events[i];
    e.editor.focused = false;
    e.focus = [name];
    e.fields[name] = { focused: true, text };
  }
  function go(i, caret) {
    entry(i, location, '');
    entry(i + 1, location, commands[i + 1].text);
    events[i + 2].editor.caret = caret;
  }
  function range(i, start, end) {
    Object.assign(events[i].editor, { caret: end, selection: [start, end] });
  }
  function typed(i, text, caret) {
    Object.assign(events[i], { engine, sent: ['ctrl+v'] });
    Object.assign(events[i].editor, { text, caret, selection: null });
  }
  const undo = events.at(-3);
  Object.assign(undo.editor, {
    text: initial,
    caret: initial.length,
    selection: [0, initial.length],
  });
  if (id === end || id === manual) {
    entry(4, location, '');
    entry(5, location, commands[5].text);
    if (id === end) {
      const start = characters(sql.split('\n').slice(0, 100).join('\n')) + 9;
      events[6].editor.caret = start;
      Object.assign(events[7].editor, {
        caret: characters(sql),
        selection: [start, characters(sql)],
      });
    } else {
      for (const i of [6, 7, 9]) events[i].editor.caret = 13;
      const list = events[7];
      list.cards['Resize suggestions'] = [427, 177, 358, 6];
      list.view = ['Resize suggestions', 'order_month  column', '1/1    VARCHAR    Tab to accept'];
      list.selected = ['order_month  column'];
      for (const i of [8, 10])
        Object.assign(events[i].editor, { text: 'SELECT d.order_month FROM data d', caret: 20 });
      Object.assign(events[9].editor, { text: sql, caret: 13, selection: null });
    }
  } else if (id === quick) {
    for (const [i, choice, count] of [
      [5, 'Find    Ctrl+F', 1],
      [6, 'Go to match    ', 7],
      [7, 'Find    Ctrl+F', 1],
    ]) {
      const e = events[i];
      entry(i, picker, '');
      e.view = ['Find', choice, count + ' of 76'];
      e.selected = [choice];
    }
  } else if ([find, findArgs, findNext, findPrevious, allMatches].includes(id)) {
    entry(4, 'Find', 'sales');
    const matches = [
      [5, 'region', '1 of 1'],
      [6, 'month', '1 of 1'],
    ];
    if (id === find) matches.push([8, 'sales', '1 of 6']);
    else if (id === allMatches) {
      const start = sql.lastIndexOf('\n');
      range(7, 0, start);
      entry(8, 'Find', 'month');
      events[8].view = ['Selection'];
      matches.push(
        [9, 'sales', '1 of 6'],
        [10, 'sales', '1 of 5'],
        [11, 'SALES', '2 of 5', 7, 'sales'],
      );
      events[12].fields.Find = { focused: false, text: 'sales' };
      for (const i of [12, 13, 15, 17]) {
        range(i, 7, 12);
        events[i].view = ['5 selections'];
      }
      for (const [i, mark] of [
        [14, '~'],
        [16, '!'],
      ]) {
        typed(i, sql.slice(0, start).replace(/sales/gi, mark) + sql.slice(start), 4);
      }
    } else if (id === findArgs) {
      entry(7, 'Find', 'sales');
      entry(8, 'Find', 'sales');
      entry(11, picker, '');
      entry(12, picker, 'Find with arguments');
      events[12].selected = events[12].view = ['Find with arguments    '];
      const hits = [...sql.matchAll(/\bsales\b/g)];
      for (const [i, n] of [
        [9, 0],
        [13, 0],
        [14, 2],
        [15, 1],
        [16, 0],
      ])
        matches.push([i, 'sales', n + 1 + ' of 3', hits[n].index, '(sales)']);
    } else {
      const next = id === findNext;
      const hits = [...sql.matchAll(/sales/gi)].map((m) => m.index);
      const found = (i, n, counter) => {
        range(i, hits[n], hits[n] + 5);
        events[i].view = [counter];
        events[i].fields.Find = { focused: false, text: 'sales' };
        range(i + 1, hits[n], hits[n] + 5);
      };
      range(7, 0, 5);
      found(8, next ? 1 : 5, next ? '2 of 6' : '6 of 6');
      entry(10, 'Find', 'sales');
      matches.push([11, 'sales', '1 of 4']);
      if (!next) matches.push([12, 'sales', '2 of 4', hits[3]]);
      const start = next ? 0 : hits[3];
      range(next ? 12 : 13, start, start + 5);
      found(next ? 13 : 14, next ? 3 : 0, next ? '2 of 4' : '1 of 4');
    }
    for (const [i, word, counter, start = sql.indexOf(word), value = word] of matches) {
      const after = start + word.length;
      const rows = sql.slice(0, after).split('\n');
      entry(i, 'Find', value);
      const e = events[i];
      // A stale zero reported for the inactive editor must never stand in
      // for the selected match in the independent workspace and status row.
      e.view = [
        'Run selection',
        counter,
        word.length + ' selected',
        'Ln ' + rows.length + ', Col ' + (rows.at(-1).length + 1),
      ];
      Object.assign(e.saved.tabs[1], { sql: sha256(sql), cursor: [after, start] });
    }
    if (id === find || id === findArgs)
      for (const i of id === find ? [7, 9] : [10, 17]) range(i, 0, 5);
  } else if (id === refs) {
    const origin = sql.indexOf('item.n') + 1;
    go(4, origin);
    const locations = ['Ln 1, Col 6', 'Ln 4, Col 8', 'Ln 6, Col 6'];
    for (const i of [7, 8]) {
      const e = events[i];
      e.editor.caret = origin;
      e.selected = [locations[i - 6]];
      e.view = [
        ...locations,
        'References',
        'Reference preview',
        'Dismiss references',
        i - 5 + ' of 3',
        'Focus preview',
        'item',
        'SELECT',
        '99',
        "'item'",
      ];
    }
    events[8].view.push(';');
    const at = sql.lastIndexOf('item');
    range(9, at, at + 4);
  } else if (id === highlight) {
    const [first, second, third, literal] = [...sql.matchAll(/\bitem\b/g)].map((m) => m.index);
    go(4, second + 1);
    entry(7, picker, '');
    entry(8, picker, 'Trigger symbol highlight');
    events[8].view = events[8].selected = ['Trigger symbol highlight    '];
    for (const [i, offset] of [second + 1, third, literal, first, second].entries()) {
      const e = events[i + 9];
      e.editor.caret = offset;
      if (!e.command.frame) continue;
      const image = new PNG({ width: 520, height: 320 });
      image.data.fill(255);
      for (let row = 0; row < 4; row++) {
        const start = 4 * ((131 + 22 * row) * image.width + 394);
        image.data.fill(40 + row, start, start + 4 * 34);
      }
      const bytes = PNG.sync.write(image);
      e.frame = sha256(bytes);
      frames.set(e.command.frame, bytes);
    }
  } else if (id === signature || id === guarded) {
    const at = sql.indexOf('2', id === guarded ? 0 : sql.indexOf('\n'));
    go(4, at);
    for (const i of [7, 8]) {
      const third = i === 8 && id === signature;
      const e = events[i],
        index = third ? 2 : 1;
      const syntax = third
        ? 'substr(string, start, length)\n(VARCHAR, BIGINT, BIGINT) → VARCHAR'
        : 'substr(string, start)\n(VARCHAR, BIGINT) → VARCHAR';
      const name = [
        syntax,
        third ? 'Argument 3    length' : 'Argument 2    start',
        'Extracts substring starting from character `start`.',
        'Overload ' + index + ' of 2',
      ].join('\n');
      e.view = [name, index + '/2', 'Previous overload', 'Next overload'];
      e.cards[name] = [500, 156, 430, 138];
      e.editor.caret = at + (third ? 3 : 0);
    }
    events[9].editor.caret = events[8].editor.caret;
  } else if (id === pageDown || id === columnPage) {
    const lines = sql.split('\n');
    const cell = (n) => characters(lines.slice(0, n - 1).join('\n')) + 9;
    go(4, cell(101));
    if (id === pageDown) events[7].editor.caret = cell(107);
    else {
      entry(7, picker, '');
      entry(8, picker, 'Toggle column selection');
      events[8].selected = events[8].view = ['Toggle column selection    '];
      events[9].view = ['Column selection    Ln 101, Col 9'];
      events[9].editor.caret = events[10].editor.caret = cell(101);
      events[10].view = ['7 selections'];
      for (const i of [11, 13, 15]) {
        range(i, cell(101), cell(101) + 1);
        events[i].view = ['7 selections'];
      }
      for (const [i, mark] of [
        [12, '~'],
        [14, '!'],
      ]) {
        const result = lines.map((line, r) =>
          r >= 100 && r < 107 ? line.slice(0, 8) + mark + line.slice(9) : line,
        );
        typed(i, result.join('\n'), cell(101) + 1);
      }
    }
  } else if (id === multi) {
    const [, middle, last] = [...sql.matchAll(/sales/g)].map((hit) => hit.index);
    go(4, middle);
    range(7, middle, middle + 5);
    for (const i of [8, 10, 12]) {
      range(i, middle, middle + 5);
      events[i].view.push('2 selections');
    }
    for (const [i, mark] of [
      [9, '~'],
      [11, '!'],
    ]) {
      const edited =
        sql.slice(0, middle) + mark + sql.slice(middle + 5, last) + mark + sql.slice(last + 5);
      typed(i, edited, edited.indexOf(mark) + 1);
    }
  } else if (id === runAll) {
    for (const i of [4, 5, 11, 12]) events[i].editor.caret = 2;
    const probe = commands[7].text;
    for (const i of [6, 10]) range(i, 0, sql.length);
    typed(7, probe, probe.length);
    for (const i of [8, 9]) events[i].editor.text = probe;
    events[11].editor.selection = null;
    events[11].editor.text = sql;
    const history = [initial];
    for (const [i, value, document] of [
      [5, '22', sql],
      [9, '37', probe],
      [12, '22', sql],
    ]) {
      history.push(document);
      events[i].view = [
        'n',
        value,
        'Result grid. 1 row. 1 column. Use arrow keys to select a cell.',
      ];
      for (const e of events.slice(i)) {
        Object.assign(e.saved.tabs[1], {
          sql: sha256(document),
          recent: String(i),
          headers: ['n'],
          rows: [[value]],
          history: [...history],
          versions: history.map((text) => ['run', sha256(text)]),
        });
      }
    }
  } else if (id === fold) {
    const lines = sql.split('\n');
    const starts = lines.map((_, i) =>
      lines.slice(0, i).reduce((sum, line) => sum + line.length + 1, 0),
    );
    for (const i of [4, 10]) {
      entry(i, location, '');
      entry(i + 1, location, '26:1');
      events[i + 2].editor.caret = starts[25];
    }
    Object.assign(events[7].editor, {
      caret: starts[28] - 1,
      selection: [starts[25], starts[28] - 1],
    });
    events[8].editor.caret = starts[26] - 1;
    for (const i of [9, 16]) {
      const positions = starts
        .filter((_, index) => i !== 9 || (index !== 26 && index !== 27))
        .concat(sql.length);
      Object.assign(events[i], {
        engine,
        positions,
        sent: ['ctrl+Home', ...positions.slice(1).map(() => 'Down')],
      });
      events[i].editor.caret = sql.length;
    }
    entry(13, picker, '');
    entry(14, picker, 'Unfold');
    events[14].view = ['Unfold    Ctrl+Shift+]'];
    events[14].selected = [...events[14].view];
    events[15].editor.caret = starts[25];
  } else if (id === scroll) {
    const name = [
      'time_bucket(bucket_width, timestamp)',
      '(INTERVAL, DATE) → DATE',
      'Truncate TIMESTAMPTZ by the specified interval bucket_width. Buckets are aligned relative to origin TIMESTAMPTZ. ' +
        'The origin defaults to 2000-01-03 00:00:00+00 for buckets that do not include a month or year interval, ' +
        'and to 2000-01-01 00:00:00+00 for month and year buckets',
      "time_bucket(INTERVAL '2 weeks', TIMESTAMP '1992-04-20 15:26:00-07', TIMESTAMP '1992-04-01 00:00:00-07')",
    ].join('\n');
    for (const i of [4, 11]) {
      entry(i, location, '');
      entry(i + 1, location, '1:12');
    }
    for (let i = 6; i <= 20; i++) {
      events[i].editor.caret = 11;
      if (i >= 9 && i < 19) events[i].editor.rect[3] = 88;
    }
    for (const i of [9, 19]) {
      const e = events[i];
      e.rect = [284, 300, 976, 8];
      e.point = [404, 302];
      e.end = [404, 302 + e.command.delta[1]];
    }
    for (const i of [10, 20]) events[i].target = 'SQL editor';
    for (const [i, first, rows] of [
      [7, 0, 8],
      [14, 0, 3],
      [15, 1, 3],
      [16, 5, 3],
      [17, 5, 3],
    ]) {
      const e = events[i];
      e.view = e.selected = [name];
      e.cards[name] = [426, 155, 340, rows * 16 + 10];
      const image = new PNG({ width: 800, height: 360 });
      image.data.fill(255);
      for (let line = 0; line < rows; line++) {
        const start = 4 * ((163 + line * 16) * image.width + 445);
        image.data.fill(25 + line + first, start, start + 124);
      }
      const pixels = PNG.sync.write(image);
      e.frame = sha256(pixels);
      frames.set(e.command.frame, pixels);
    }
  } else throw Error('No unit fixture for ' + id);
  if (![manual, runAll].includes(id)) events.at(-2).editor = structuredClone(events.at(-4).editor);
  const final = events.at(-2).editor;
  quit.saved.tabs[1].sql = sha256(final.text);
  quit.saved.tabs[1].cursor = [final.caret, final.selection?.[0] ?? final.caret].map((n) =>
    Buffer.byteLength(Array.from(final.text).slice(0, n).join('')),
  );
  return { id, header, events, frames, platform, binary };
}
function replay({ id, header, events, frames, platform, binary }) {
  return verifyBindingsTrace(id, header, events, frames, platform, binary).result;
}
function mismatches(id, changes) {
  const positive = replay(recording(id));
  assert.equal(positive.status, 'passed', positive.reason);
  for (const mutate of changes) {
    const trace = recording(id);
    mutate(trace.events);
    const result = replay(trace);
    assert.equal(result.status, 'failed', String(mutate));
    assert(result.reason.includes(id));
  }
}
test('end-selection proof binds both Unicode offsets, editor focus, undo range and restored SQL', () => {
  mismatches(end, [
    (e) => e[7].editor.caret--,
    (e) => e[7].editor.selection[0]--,
    (e) => (e[7].editor.selection = null),
    (e) => (e[7].editor.text = e[7].editor.text.replace('🦆', 'x')),
    (e) => (e[6].editor.focused = false),
    (e) => (e[8].editor.selection = null),
    (e) => e[9].editor.caret--,
    (e) => (e[9].editor.text += 'x'),
    (e) => (e.at(-1).saved.tabs[1].sql = sha256('stale')),
    (e) => e.at(-1).saved.tabs[1].cursor.reverse(),
    (e) => (e.at(-1).saved.tabs[1].cursor[0] = e.at(-2).editor.caret),
  ]);
});
test('alternate context, result witness, query history and sibling tab cannot be skipped', () => {
  mismatches(end, [
    (e) => (e[2].before.focus = ['SQL editor']),
    (e) => (e[6].focus = ['Search by name']),
    (e) => (e[2].before.fields[watched].text = ''),
    (e) => (e[2].fields[watched].focused = false),
    (e) => (e[2].editor = e[1].editor),
    (e) => e[2].view.push('Query running'),
    (e) => (e[3].before.selection = [0, 1]),
    (e) => (e[1].view = []),
    (e) => (e[7].saved.tabs[0].sql = sha256('sibling edit')),
    (e) => (e[7].saved.tabs[1].rows = [['999']]),
    (e) => e[7].saved.tabs[1].history.push('SELECT 1'),
    (e) => (e[7].saved.tabs[1].recent = '3'),
    (e) => (e[7].saved.tabs[1].endings = 'CRLF'),
    (e) => (e[7].saved.prefs.font_size = 19),
    (e) => (e[7].saved.active = 0),
    (e) => e[7].saved.sources.push(['secret', 'other.csv']),
    (e) => e[7].saved.tabs[1].versions.push(['auto', sha256('not typed')]),
  ]);
});
test('Find must select the right bytes, counter and range before and after the field loses focus', () => {
  mismatches(find, [
    (e) => (e[5].saved.tabs[1].cursor = [0, 0]),
    (e) => e[5].saved.tabs[1].cursor.reverse(),
    (e) => e[6].view.pop(),
    (e) => (e[8].fields.Find.text = 'Sales'),
    (e) => (e[8].view[1] = '2 of 6'),
    (e) => (e[8].view[2] = '4 selected'),
    (e) => (e[9].editor.caret = 0),
  ]);
});
test('the named Find action reuses the expression and all three options across wraparound', () => {
  mismatches(findArgs, [
    (e) => (e[12].selected = ['Find    Ctrl+F']),
    (e) => (e[13].fields.Find.text = 'sales'),
    (e) => (e[13].view[1] = '1 of 4'),
    (e) => (e[14].saved.tabs[1].cursor = [12, 7]),
    (e) => (e[15].saved.tabs[1].cursor = e[14].saved.tabs[1].cursor),
    (e) => (e[16].view[1] = '3 of 3'),
    (e) => (e[17].editor.selection = null),
  ]);
});
test('F4 must scroll the actual reference preview and open only the chosen occurrence', () => {
  mismatches(refs, [
    (e) => e[7].view.push(';'),
    (e) => (e[8].selected = e[7].selected),
    (e) => e[8].view.pop(),
    (e) => e[8].view.push('71'),
    (e) => e[9].editor.selection[0]++,
    (e) => e[9].view.push('Reference preview'),
  ]);
});
test('symbol navigation preserves a collapsed caret and paints only whole-word hits, including quoted text', () => {
  mismatches(highlight, [
    (e) => e[9].editor.caret++,
    (e) => (e[10].editor.selection = [e[10].editor.caret, e[10].editor.caret + 4]),
    (e) => (e[11].editor.caret = e[12].editor.caret),
    (e) => (e[12].editor.caret = e[12].editor.text.indexOf('item_count')),
  ]);
  for (const row of [3, 4, 5]) {
    const trace = recording(highlight);
    const key = 'frame.png',
      image = PNG.sync.read(trace.frames.get(key));
    const start = 4 * ((131 + 22 * row) * image.width + 394);
    image.data.fill(row === 3 ? 255 : 40, start, start + 4 * 34);
    const modified = PNG.sync.write(image);
    trace.frames.set(key, modified);
    trace.events[9].frame = sha256(modified);
    const result = replay(trace);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /highlight/);
  }
});
test('the active DuckDB argument advances on cursor movement, with guarded overload keys left alone', () => {
  mismatches(signature, [
    (e) => e[7].view.pop(),
    (e) => (e[7].cards = {}),
    (e) => (e[8].view = e[7].view),
    (e) => (e[8].editor.caret = e[7].editor.caret),
    (e) => e[9].view.push('Next overload'),
  ]);
  mismatches(guarded, [
    (e) => (e[8].view[1] = '2/2'),
    (e) => e[8].editor.caret++,
    (e) => (e[8].cards = recording(signature).events[8].cards),
  ]);
});
test('selection search keeps editor focus, wraps and respects the active Match Case flag', () => {
  for (const id of [findNext, findPrevious]) {
    const second = id === findNext ? 13 : 14;
    mismatches(id, [
      (e) => (e[8].fields = {}),
      (e) => (e[8].fields.Find.focused = true),
      (e) => (e[8].fields.Find.text = 'month'),
      (e) => (e[8].editor = e[7].editor),
      (e) => (e[8].view = ['2 of 4']),
      (e) => (e[9].fields = e[8].fields),
      (e) => (e[second].view = e[8].view),
      (e) => (e[second].editor = e[8].editor),
    ]);
  }
});
test('Alt+Enter retains the active match, open Find and the five scoped replacement ranges', () => {
  mismatches(allMatches, [
    (e) => (e[12].fields = {}),
    (e) => (e[12].editor = { ...e[12].editor, caret: 39, selection: [34, 39] }),
    (e) => (e[12].view = ['6 selections']),
    (e) => (e[13].fields = e[12].fields),
    (e) => (e[14].editor.text = e[14].editor.text.replace('sales.', '~.')),
    (e) => (e[15].view = []),
  ]);
});
test('Page Down keeps two context lines and column selection keeps the origin as primary', () => {
  mismatches(pageDown, [
    (e) => (e[7].editor.caret += 2 * (e[7].editor.text.split('\n')[107].length + 1)),
    (e) => (e[7].editor.caret = e[6].editor.caret),
    (e) => (e[6].editor.rect[3] = 154),
  ]);
  mismatches(columnPage, [
    (e) => (e[10].view = ['9 selections']),
    (e) => (e[10].editor.caret += e[10].editor.text.split('\n')[100].length + 1),
    (e) => (e[11].editor.selection = null),
    (e) => (e[12].editor.text = e[12].editor.text.replace('~', 'C')),
    (e) => (e[13].view = ['6 selections']),
  ]);
});
test('both cursors must replace the intended spans again after undo', () => {
  mismatches(multi, [
    (e) => {
      const last = e[8].editor.text.lastIndexOf('sales');
      Object.assign(e[8].editor, { caret: last + 5, selection: [last, last + 5] });
    },
    (e) => (e[8].view = ['3 selections']),
    (e) => (e[9].editor.text = e[9].editor.text.replace('~', 'sales')),
    (e) => (e[9].editor.caret = e[9].editor.text.lastIndexOf('~') + 1),
    (e) => (e[10].editor.selection = null),
    (e) => (e[10].view = []),
    (e) => (e[11].editor.text = e[11].editor.text.replace('sales', '!')),
    (e) => (e[11].editor.selection = [0, 1]),
    (e) => e[12].editor.caret--,
  ]);
});
test('Run All checks the dependent TEMP read and the restored query, rejecting extra executions', () => {
  mismatches(runAll, [
    (e) => (e[4].saved.tabs[1].recent = '9'),
    (e) => (e[5].saved.tabs[1].rows = [['11']]),
    (e) => (e[7].saved.tabs[1].headers = ['stale']),
    (e) => e[9].saved.tabs[1].history.pop(),
    (e) => (e[9].view[1] = '22'),
    (e) => (e[9].saved.tabs[1].rows = [['22']]),
    (e) => (e[10].editor.text = e[9].editor.text),
    (e) => (e[12].saved.tabs[1].recent = '9'),
  ]);
});
test('a fold must change the exact set of reachable rows and leave it restored after unfolding', () => {
  mismatches(fold, [
    (e) => e[9].positions[26]--,
    (e) => e[16].positions[27]++,
    (e) => e[9].positions.reverse(),
  ]);
  const trace = recording(fold);
  trace.events[9].sent.pop();
  assert.throws(() => replay(trace), /physical dispatch/);
});
test('a full accessibility label cannot establish which lines of a hover are actually visible', () => {
  const trace = recording(scroll);
  const positive = replay(trace);
  assert.equal(positive.status, 'passed', positive.reason);
  for (const key of ['top.png', 'edge.png']) {
    const changed = recording(scroll);
    const substituted = changed.frames.get(key);
    changed.frames.set('frame.png', substituted);
    changed.events[15].frame = sha256(substituted);
    const result = replay(changed);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /visible hover lines/);
  }
  mismatches(scroll, [
    (e) => e[15].editor.caret++,
    (e) => (e[15].selected = []),
    (e) => (e[16].editor.rect[3] = 0),
  ]);
});
test('picker proof needs the target, active row, position, section and editor after dismissal', () => {
  mismatches(quick, [
    (e) => (e[6].selected = e[7].selected),
    (e) => (e[7].selected = []),
    (e) => (e[7].view = ['Find', '76 of 76']),
    (e) => (e[7].view = ['Editing', 'Find    Ctrl+F', '1 of 76']),
    (e) => (e[7].fields[picker].focused = false),
    (e) => (e[8].editor.focused = false),
  ]);
});
test('alternative acceptance consumes the entire token, preserves the dataset, and redoes the same edit', () => {
  mismatches(manual, [
    (e) => (e[7].selected = ['region  column']),
    (e) => (e[7].view[2] = '1/2    VARCHAR    Tab to accept'),
    (e) => (e[7].cards = {}),
    (e) => (e[8].saved.sources[0][0] = 'other'),
    (e) => (e[8].editor.text = 'SELECT d.order_monthr_x FROM data d'),
    (e) => (e[8].editor.caret = 13),
    (e) => (e[9].editor.text = e[8].editor.text),
    (e) => (e[10].editor.caret = 13),
  ]);
});
test('a complete Wayland trace requires wtype, a matching binary and the original isolated files', () => {
  const fresh = () => recording(end, 'linux-wayland');
  assert.equal(replay(fresh()).status, 'passed');
  for (const mutate of [
    (r) => (r.header.id = manual),
    (r) => (r.binary = sha256('different build')),
    (r) => (r.header.platform = 'linux-x11'),
    (r) => (r.events[0].display = 'x11'),
    (r) => (r.events[0].binary = sha256('different launch')),
    (r) => (r.events[0].lock = false),
    (r) => r.events[0].files.reverse(),
    (r) => r.events[0].inputs.reverse(),
    (r) => (r.events[7].sent = ['ctrl+End']),
    (r) => (r.events[7].engine = 'xdotool'),
    (r) => (r.events[7].ns = r.events[6].ns),
    (r) => (r.events[7].command.op = 'paste'),
    (r) => r.events.splice(6, 1),
    (r) => r.frames.set('frame.png', Buffer.from('changed')),
    (r) => r.frames.delete('frame.png'),
    (r) => r.frames.set('spurious.png', Buffer.from('extra')),
    (r) => r.events.at(-1).pid++,
    (r) => (r.events.at(-1).driver = 'other.so'),
    (r) => (r.events.at(-1).lock = true),
    (r) => (r.events.at(-1).inputs[0] = sha256('file changed')),
    (r) => r.events.pop(),
  ]) {
    const trace = fresh();
    mutate(trace);
    assert.throws(() => replay(trace), Error, String(mutate));
  }
});
test('a captured interruption is a failure even after the expected result was visible', () => {
  const trace = recording();
  const { events, frames } = trace;
  const original = events[8];
  const bytes = Buffer.from('interruption');
  frames.set('interrupted.png', bytes);
  events.splice(8, events.length - 8, {
    ns: original.ns,
    command: original.command,
    interrupted: 'lost focus',
    name: 'interrupted.png',
    frame: sha256(bytes),
  });
  assert.deepEqual(replay(trace), { status: 'failed', reason: 'Step 9 interrupted. lost focus' });
  events.push(original);
  assert.throws(() => replay(trace), /interruption/);
});
test('an interrupted observation must identify the exact partial frame and a reason', () => {
  const trace = recording();
  const { events, frames } = trace;
  const original = events[7];
  const bytes = Buffer.from('interrupted after the screenshot');
  frames.set('interrupted.png', bytes);
  const failure = {
    ns: original.ns,
    command: original.command,
    interrupted: 'AT-SPI unavailable',
    name: 'interrupted.png',
    frame: sha256(bytes),
    partial: { 'frame.png': original.frame },
  };
  events.splice(7, events.length - 7, failure);
  assert.equal(replay(trace).status, 'failed');
  for (const fields of [
    { partial: {} },
    { partial: { 'other.png': original.frame } },
    { interrupted: ' ' },
    { frame: original.frame },
    { name: 'frame.png' },
  ]) {
    events[7] = { ...failure, ...fields };
    assert.throws(() => replay(trace), /frame|artifacts|interruption/);
  }
});
test('folder replay matches the requested cases and host, and retains a behavioral failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pondpilot-bindings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const platform = 'linux-x11';
  const root = join(dir, 'artifacts', platform);
  const write = ({ id, header, events, frames }) => {
    const folder = join(root, id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'input.log'),
      [header, ...events].map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
    for (const [name, bytes] of frames) writeFileSync(join(folder, name), bytes);
  };
  const a = recording(end),
    b = recording(manual);
  b.events[8].editor.caret--;
  write(a);
  const replayFolder = (ids = [manual, end]) => bindingsResults(dir, platform, binary, ids);
  assert.throws(() => replayFolder(), /Missing/);
  write(b);
  assert.throws(() => replayFolder([end]), /Unmapped/);
  assert.throws(() => replayFolder([manual, manual]), /duplicate/);
  const { host, cases } = replayFolder();
  assert.equal(host.display, 'X11');
  assert.deepEqual(
    cases.map((c) => c.status),
    ['failed', 'passed'],
  );
  assert(cases[0].reason.includes(manual));
  b.events[0].cpu = 'another processor';
  write(b);
  assert.throws(() => replayFolder(), /host mismatch/);
  write({ ...b, header: a.header });
  assert.throws(() => replayFolder(), /header/);
  write(recording(manual));
  writeFileSync(join(root, end, 'other.png'), a.frames.get('frame.png'));
  assert.throws(() => replayFolder(), /Unmapped/);
  rmSync(join(root, end, 'other.png'));
  rmSync(join(root, end, 'frame.png'));
  assert.throws(() => replayFolder(), /frame/);
});
