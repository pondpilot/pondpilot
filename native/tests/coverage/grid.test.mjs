import assert from 'node:assert/strict';
import test from 'node:test';
import { gridIds, gridInputs, verifyGridTrace } from './grid.mjs';
import { read, sha256 } from './source.mjs';

const id = 'b652d077cc525538';
const sql = 'select 42 as answer';
const binary = sha256('installed binary');
const frame = sha256('frame');
const files = {
  seed: sha256('SELECT 0 AS waiting'),
  sample: sha256(read('docs/sample-data/regional_sales_metrics_2024.csv')),
};
const payload = (text) => ({ text, bytes: Buffer.byteLength(text), sha256: sha256(text) });

function recording() {
  const commands = gridInputs([id])[id];
  const fresh = {
    tab: 2,
    name: 'Grid',
    defaults: { catalog: '', schema: '', search_path: '' },
    recent: '1',
    runs: 0,
    document: files.seed,
    tabs: [2],
    sources: [],
    cache: {
      headers: [],
      types: [],
      rows: [],
      offset: 0,
      top: 0,
      left: 0,
      total: 0,
      filter: '',
      order: [],
      widths: [],
    },
  };
  const state = {
    ...fresh,
    defaults: { catalog: 'pondpilot', schema: 'main', search_path: 'pondpilot.main,memory.main' },
    recent: '2',
    runs: 1,
    document: sha256(sql),
    cache: {
      ...fresh.cache,
      headers: ['answer'],
      types: ['INTEGER'],
      rows: [['42']],
      total: 1,
      widths: [0],
    },
  };
  const view = {
    grid: 'Result grid. 1 row. 1 column. Use arrow keys to select a cell.',
    summary: [],
    tips: [],
    footer: ['1 row'],
    controls: ['Filter rows', 'Refresh', 'Copy table'],
    rect: [284, 424, 976, 302],
    focused: false,
    headers: [
      {
        label: 'answer, INTEGER, column 1',
        rect: [336, 424, 200, 42],
        title: 'answer',
        order: '↕',
      },
    ],
    rows: [
      { index: '1', rect: [284, 466, 52, 28], cells: [{ rect: [336, 466, 200, 28], text: '42' }] },
    ],
  };
  const selected = {
    ...view,
    grid: 'Result grid. 1 row. 1 column. Row 1   ·   Column 1. answer, INTEGER. 42',
    focused: true,
  };
  const copy = { before: payload('copy-pending'), trigger: 'ctrl+c', pasted: null };
  const observations = [
    {
      ...files,
      binary,
      pid: 32,
      os: 'Linux 6',
      cpu: 'local CPU',
      arch: 'x86_64',
      display: 'x11',
      files: ['Grid.sql'],
      state: fresh,
      view: null,
    },
    { editor: sql, button: 'Run all', view },
    { start: [436, 480], end: null, view: selected },
    { ...copy, clipboard: payload('42'), view: selected },
    { ...copy, clipboard: payload(sql), view: { ...selected, focused: false }, frame },
    {
      ...files,
      exit: 0,
      spill: [],
      driver: 'libvulkan_lvp.so',
      lock: false,
      workspace: sha256('workspace'),
      database: sha256('db'),
      closed: state,
    },
  ];
  return observations.map((data, i) =>
    structuredClone({ event: commands[i].op, command: commands[i], ns: i + 1, state, ...data }),
  );
}

function replay(events, frames = new Map([['frame.png', frame]])) {
  return verifyGridTrace(id, events, 'linux-x11', binary, frames).result;
}

test('installed grid sends private desktop only the requested inputs', () => {
  for (const ids of [[], ['unknown'], [id, id]]) assert.throws(() => gridInputs(ids));
  const inputs = gridInputs(gridIds);
  assert.deepEqual(Object.keys(inputs), gridIds);
  for (const steps of Object.values(inputs)) {
    assert.equal(steps[0].op, 'launch');
    assert.equal(steps.at(-1).op, 'quit');
    assert.ok(
      steps.every((s) => !('expect' in s || 'state' in s || 'view' in s || 'clipboard' in s)),
    );
    const frames = steps.map((s) => s.frame).filter(Boolean);
    assert.ok(frames.includes('frame.png'));
    assert.equal(frames.length, new Set(frames).size);
  }
  const resize = Object.values(inputs)
    .flat()
    .find((c) => c.op === 'window');
  resize.size[0] = 0;
  assert.notDeepEqual(inputs, gridInputs(gridIds));
});

test('an exact first total cannot satisfy the web lower bound even if both page transitions work', () => {
  const overlap = '4b0e9e44485578fc';
  const steps = gridInputs([overlap])[overlap];
  const frames = new Map();
  const base = recording();
  const state = base[1].state;
  state.document = sha256('SELECT * FROM UNNEST(GENERATE_SERIES(1, 101)) AS numbers;');
  let first = 1,
    row = 1,
    selected = false;
  const events = steps.map((command, i) => {
    const event = command.op;
    const item = { event, command, ns: i + 1 };
    if (command.frame) {
      item.frame = sha256(command.frame);
      frames.set(command.frame, item.frame);
    }
    if (event === 'launch') return { ...base[0], ...item };
    if (event === 'quit') return structuredClone({ ...base.at(-1), ...item, state, closed: state });
    if (event === 'query') {
      item.editor = 'SELECT * FROM UNNEST(GENERATE_SERIES(1, 101)) AS numbers;';
      item.button = 'Run all';
    } else if (event === 'click') {
      item.button = command.target;
      first = command.target === 'Next page' ? 2 : 1;
      row = first;
    } else if (event === 'point') {
      item.start = [152, 56];
      item.end = null;
      selected = true;
    } else if (event === 'copy') {
      item.before = payload('copy-pending');
      item.trigger = 'ctrl+c';
      item.clipboard = payload(String(row));
      item.pasted = null;
    } else if (command.key === 'ctrl+End') {
      row = 101;
    } else if (command.key === 'Escape') {
      selected = false;
    }
    const range = first + '-' + (first + 99) + ' out of 101 rows';
    const caption = 'Result grid. ' + range + '. 1 column. ';
    const label = selected
      ? 'Row ' + row + '   ·   Column 1. numbers, BIGINT. ' + row
      : 'Use arrow keys to select a cell.';
    const view = {
      grid: caption + label,
      footer: [range],
      focused: true,
      summary: [],
      tips: [],
      rect: [0, 0, 264, 82],
      controls: [
        'Filter rows',
        'Refresh',
        'Copy table',
        first === 1 ? 'Next page' : 'Previous page',
      ],
      headers: [
        {
          label: 'numbers, BIGINT, column 1',
          title: 'numbers',
          rect: [52, 0, 200, 42],
          order: '↕',
        },
      ],
      rows: [
        {
          index: String(row),
          rect: [0, 42, 52, 28],
          cells: [{ text: String(row), rect: [52, 42, 200, 28] }],
        },
      ],
    };
    if (event === 'query') item.first = { grid: view.grid, footer: view.footer };
    state.cache = {
      ...state.cache,
      headers: ['numbers'],
      types: ['BIGINT'],
      total: 101,
      offset: row - 1,
      top: row - 1,
      rows: Array.from({ length: Math.min(40, 102 - row) }, (_, j) => [String(row + j)]),
    };
    return structuredClone({ ...item, state, view });
  });
  const check = () => verifyGridTrace(overlap, events, 'linux-x11', binary, new Map(frames)).result;
  assert.deepEqual(check(), {
    status: 'failed',
    reason:
      'Expected a first range of 1-100 out of 101+ rows. Observed 1-100 out of 101 rows → 2-101 out of 101 rows → 1-100 out of 101 rows',
  });
  const preview = events.find((event) => event.first).first;
  preview.grid = preview.grid.replace('101 rows', '101+ rows');
  preview.footer = ['1-100 out of 101+ rows'];
  assert.equal(check().status, 'failed');
  preview.progress = [];
  assert.equal(check().status, 'failed');
  preview.next = true;
  assert.equal(check().status, 'passed');
  preview.progress = ['Reading rows…'];
  assert.equal(check().status, 'passed');
  preview.progress = ['Running…'];
  assert.equal(check().status, 'failed');
});

test('installed grid binds focused control, measured cell, private workspace and exact clipboard bytes', () => {
  const result = replay(recording());
  assert.equal(result.status, 'passed');
  assert.match(result.effects, /ctrl\+c editor 19 bytes/);
  for (const mutate of [
    (e) => {
      e[0].seed = sha256('changed');
    },
    (e) => {
      e[1].state.cache.rows[0][0] = '41';
    },
    (e) => {
      e[1].view.headers[0].label = 'answer, VARCHAR, column 1';
    },
    (e) => {
      e[2].view.rows[0].cells[0].rect[0]++;
    },
    (e) => {
      e[2].view.rows[0].cells[0].text = '43';
    },
    (e) => {
      e[2].view.grid = e[1].view.grid;
    },
    (e) => {
      e[3].state.recent = '3';
    },
    (e) => {
      e[3].state.runs++;
    },
    (e) => {
      e[3].clipboard.bytes++;
    },
    (e) => {
      e[3].clipboard.text = '41';
    },
    (e) => {
      e[3].clipboard.sha256 = sha256('41');
    },
    (e) => {
      e[4].view.focused = true;
    },
    (e) => {
      e[4].clipboard = payload('42');
    },
    (e) => {
      e[5].closed = { ...e[5].closed, document: sha256('replayed') };
    },
  ]) {
    const events = recording();
    mutate(events);
    assert.equal(replay(events).status, 'failed', String(mutate));
  }
});

test('incomplete or unrelated installed grid evidence cannot be credited', () => {
  for (const mutate of [
    (e) => {
      e[0].display = 'wayland';
    },
    (e) => {
      e[0].binary = sha256('other');
    },
    (e) => {
      e[1].editor = 'select 42';
    },
    (e) => {
      e[2].start[0] += 200;
    },
    (e) => {
      e[2].command.col = 2;
    },
    (e) => {
      e[3].before = payload('42');
    },
    (e) => {
      e[3].ns = e[2].ns;
    },
    (e) => {
      e[5].driver = 'unrelated.so';
    },
    (e) => {
      e[5].lock = true;
    },
    (e) => {
      e.splice(2, 0, e[2]);
    },
    (e) => {
      e.pop();
    },
  ]) {
    const events = recording();
    mutate(events);
    assert.throws(() => replay(events), String(mutate));
  }
  for (const files of [
    [],
    [['frame.png', sha256('changed')]],
    [
      ['frame.png', frame],
      ['other.png', frame],
    ],
  ]) {
    assert.throws(() => replay(recording(), new Map(files)));
  }
  const interrupted = {
    event: 'interrupted',
    ns: 3,
    step: 2,
    reason: 'window closed',
    name: 'frame.png',
    frame,
  };
  assert.match(replay([...recording().slice(0, 2), interrupted]).reason, /Interrupted at point/);
});

test('the initial lower bound may predate a wider gutter, but layout must match its own live count', () => {
  const scenario = 'grid.first-paint';
  const commands = gridInputs([scenario])[scenario];
  const base = recording();
  const digest = '3111c21c1702591da69e04d3cd0eae65';
  const hint = 'Use arrow keys to select a cell.';
  const title = (range) => 'Result grid. ' + range + '. 2 columns. ';
  const partial = (count) => title('1-100 out of ' + count + '+ rows') + hint;
  const state = (end) => ({
    ...base[1].state,
    document: sha256(commands[1].sql),
    cache: {
      ...base[1].state.cache,
      total: 1000000,
      widths: [0, 0],
      offset: end ? 999999 : 0,
      top: end ? 999999 : 0,
      headers: ['id', 'digest'],
      types: ['BIGINT', 'VARCHAR'],
      rows: end ? [['999999', digest]] : Array.from({ length: 40 }, (_, i) => [String(i), '']),
    },
  });
  const view = (end, streaming = false) => {
    const gutter = streaming ? 68 : 76;
    const range = end ? '999,901-1,000,000 out of 1,000,000 rows' : '1-100 out of 1,000,000 rows';
    const cell = 'Row 1000000   ·   Column 2. digest, VARCHAR. ' + digest;
    return {
      grid: streaming ? partial('133,120') : title(range) + (end ? cell : hint),
      footer: [streaming ? '1-100 out of 133,120+ rows' : range],
      focused: true,
      summary: [],
      tips: [],
      rect: [0, 0, gutter + 412, 82],
      controls: streaming
        ? []
        : [
            'Filter rows',
            'Refresh',
            'Copy table',
            'Go',
            'Row #',
            end ? 'Previous page' : 'Next page',
          ],
      headers: ['id', 'digest'].map((name, i) => ({
        label: name + ', ' + ['BIGINT', 'VARCHAR'][i] + ', column ' + (i + 1),
        title: name,
        order: '↕',
        rect: [gutter + i * 200, 0, 200, 42],
      })),
      rows: [
        {
          index: end ? '1000000' : '1',
          rect: [0, 42, gutter, 28],
          cells: (end ? ['999,999', digest] : ['0', '""']).map((text, i) => ({
            text,
            rect: [gutter + i * 200, 42, 200, 28],
          })),
        },
      ],
    };
  };
  const stream = {
    first: partial('71,680'),
    view: view(false, true),
    after: partial('200,704'),
    progress: ['Reading rows   14%'],
    frame: sha256('stream'),
  };
  const observations = [
    base[0],
    {
      editor: commands[1].sql,
      button: 'Run all',
      stream,
      state: state(false),
      view: view(false),
      rss: 493492,
    },
    { state: state(true), view: view(true) },
    { ...base[3], state: state(true), view: view(true), frame, clipboard: payload(digest) },
    { ...base.at(-1), state: state(true), closed: state(true) },
  ];
  const events = observations.map((data, i) => ({
    ...data,
    event: commands[i].op,
    command: commands[i],
    ns: i + 1,
  }));
  const verify = (items) =>
    verifyGridTrace(
      scenario,
      items,
      'linux-x11',
      binary,
      new Map([
        ['stream.png', stream.frame],
        ['frame.png', frame],
      ]),
    ).result;
  assert.equal(verify(events).status, 'passed');
  for (const mutate of [
    (e) => {
      e.stream.first = e.view.grid;
    },
    (e) => {
      e.stream.progress = [];
    },
    (e) => {
      e.stream.view.footer = e.view.footer;
    },
    (e) => {
      e.stream.view.controls = ['Next page'];
    },
    (e) => {
      e.stream.after = partial('107,520');
    },
    (e) => {
      e.stream.view.headers[0].rect[0] = 60;
    },
    (e) => {
      e.stream.view.grid = partial('81,920');
    },
    (e) => {
      e.stream.after = e.view.grid;
    },
    (e) => {
      e.rss = 1024 * 1024;
    },
  ]) {
    const edited = structuredClone(events);
    mutate(edited[1]);
    assert.equal(verify(edited).status, 'failed', String(mutate));
  }
});
