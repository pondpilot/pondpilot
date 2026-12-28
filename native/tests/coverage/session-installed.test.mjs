import assert from 'node:assert/strict';
import test from 'node:test';
import {
  sessionIds,
  sessionInputs,
  verifyClaimLeases,
  verifySessionTrace,
} from './session-installed.mjs';
import { sha256 } from './source.mjs';

const id = 'duck.pending';
const binary = sha256('installed binary');
const seed = sha256('SELECT 0 AS waiting');
const frames = ['pre-row.png', 'first-batch.png', 'frame.png'];
const engine = {
  libraries: ['8c21ed8e6016bda56658332f00cc3c36c9fe37950a18ce5fd25d963d848e2b8b'],
  extensions: {
    mapped: ['avro', 'ducklake', 'httpfs', 'iceberg', 'quack'].map(
      (name) => name + '.duckdb_extension',
    ),
    files: {},
  },
  cpus: [0, 1],
};
const empty = { headers: [], types: [], rows: [], total: 0, offset: 0 };
const ready = { grid: null, controls: ['Run all'], progress: [] };
const pending = {
  grid: null,
  controls: ['Query running', 'Cancel'],
  progress: ['Running…', 'Running…'],
};
const streaming = {
  ...pending,
  grid: 'Result grid. 1-100 out of 12,288+ rows. 2 columns. Use arrow keys to select a cell.',
  progress: ['Reading rows   1%'],
};
const cancelled = { ...ready, controls: ['Run all', 'Query cancelled.'] };

function recording() {
  const tab = {
    tab: 7,
    name: 'Session',
    recent: '1',
    runs: 0,
    document: seed,
    defaults: { catalog: '', schema: '', search_path: '' },
  };
  let cache = empty;
  const marker = { headers: ['value'], types: ['INTEGER'], rows: [['73']], total: 1, offset: 0 };
  const answer = { ...marker, headers: ['answer'], rows: [['42']] };
  const observations = [
    {
      binary,
      seed,
      lock: true,
      pid: 33,
      os: 'Linux 6',
      cpu: 'CPU',
      arch: 'x86_64',
      display: 'x11',
      files: ['Session.sql'],
      engine,
      available: [0, 1],
      visible: ready,
    },
    marker,
    { during: pending, visible: pending },
    { button: 'Cancel', during: pending, visible: cancelled },
    marker,
    answer,
    { during: streaming, stop: 'Cancel', visible: cancelled },
    marker,
    answer,
    {
      seed,
      lock: false,
      driver: 'libvulkan_lvp.so',
      engine,
      exit: 0,
      spill: [],
      database: sha256('db'),
      workspace: sha256('saved'),
    },
  ];
  return sessionInputs([id])[id].map((command, i) => {
    const item = { command, event: command.op, ns: i + 1 };
    if (command.frame) item.frame = sha256(command.frame);
    let step = observations[i];
    if (command.op === 'query') {
      Object.assign(tab, {
        recent: String(i + 1),
        runs: tab.runs + 1,
        document: sha256(command.text),
        defaults: {
          catalog: 'pondpilot',
          schema: 'main',
          search_path: 'pondpilot.main,memory.main',
        },
      });
      item.editor = command.text;
      item.button = 'Run all';
      cache = step.rows ? step : empty;
      if (step.rows)
        step = {
          visible: {
            ...ready,
            grid: 'Result grid. 1 row. 1 column. Use arrow keys to select a cell.',
          },
        };
    }
    return structuredClone({ ...item, ...step, state: { ...tab, tabs: [tab], cache } });
  });
}

function replay(events, names = frames) {
  return verifySessionTrace(
    id,
    events,
    'linux-x11',
    binary,
    new Map(names.map((name) => [name, sha256(name)])),
  ).result;
}

test('session procedures send only the requested UI inputs', () => {
  for (const ids of [[], ['unknown'], [id, id]]) assert.throws(() => sessionInputs(ids));
  const plan = sessionInputs();
  assert.deepEqual(Object.keys(plan), sessionIds);
  for (const commands of Object.values(plan)) {
    assert.equal(commands[0].op, 'launch');
    assert.equal(commands.at(-1).op, 'quit');
    const frames = commands.map((c) => c.frame).filter(Boolean);
    assert.ok(frames.includes('frame.png'));
    assert.equal(new Set(frames).size, frames.length);
    assert.ok(
      commands.every((c) => !('expect' in c || 'state' in c || 'during' in c || 'visible' in c)),
    );
  }
  plan[id][1].text = 'SELECT 0';
  assert.notDeepEqual(sessionInputs(), plan);
});

test('failed replacement keeps live readers, requires explicit restore and releases every generation once', () => {
  const observation = (op, tab, ...leases) => ({
    command: { op },
    state: { tab, name: tab === 1 ? 'Session' : 'reader_' + tab },
    leases,
  });
  const readers = Array.from({ length: 45 }, (_, i) =>
    observation('query', i + 1, 'opened ' + (i + 1)),
  );
  const events = [
    observation('launch', 1),
    ...readers,
    { ...observation('query', 46, 'closed 1', 'failed'), command: { op: 'query', reject: true } },
    observation('query', 45),
    observation('query', 46, 'opened 46'),
    observation('close', 45, 'closed 46'),
    { ...observation('tab', 1), visible: { controls: ['Session reset', 'Saved preview'] } },
    observation('query', 1, 'opened 47'),
    observation('quit', 1, 'closed 47', ...readers.slice(1).map((e) => 'closed ' + e.state.tab)),
  ];
  verifyClaimLeases(events);
  for (const mutate of [
    (e) => {
      e[46].leases[0] = 'closed 45';
    },
    (e) => {
      e[46].leases.reverse();
    },
    (e) => {
      e[47].leases.push('opened 46');
    },
    (e) => {
      e.at(-3).visible.controls.pop();
    },
    (e) => {
      e.at(-2).state.tab = 99;
    },
    (e) => {
      e.at(-1).leases[0] = 'closed 1';
    },
    (e) => {
      e.at(-1).leases.pop();
    },
  ]) {
    const changed = structuredClone(events);
    mutate(changed);
    assert.throws(() => verifyClaimLeases(changed));
  }
});

test('pending cancellation on a pinned session requires a partial first batch, cancellation and fresh results', () => {
  assert.equal(replay(recording()).status, 'passed');
  for (const change of [
    (steps) => {
      steps[2].during.grid = streaming.grid;
    },
    (steps) => {
      steps[3].visible.controls = ['Run all'];
    },
    (steps) => {
      steps[4].state.cache.rows = [['42']];
    },
    (steps) => {
      steps[6].during.grid = streaming.grid.replace('12,288+', '1,000,000');
    },
    (steps) => {
      steps[6].during.progress = ['Running…'];
    },
    (steps) => {
      steps[6].visible.grid = streaming.grid;
    },
    (steps) => {
      steps[7].state.recent = steps[7].state.tabs[0].recent = steps[6].state.recent;
    },
    (steps) => {
      steps[8].state.tab = steps[8].state.tabs[0].tab = 8;
    },
    (steps) => {
      steps[9].spill = ['duckdb_temp_storage.tmp'];
    },
    (steps) => {
      steps[0].engine.libraries.push(engine.libraries[0]);
    },
    (steps) => {
      steps[9].lock = true;
    },
  ]) {
    const events = recording();
    change(events);
    assert.equal(replay(events).status, 'failed', change.toString());
  }
});

test('session evidence rejects mismatched inputs, missing events and unrelated frames', () => {
  for (const change of [
    (steps) => {
      steps[1].editor = 'SELECT 1';
    },
    (steps) => {
      steps[2].command.text = 'SELECT 1';
    },
    (steps) => {
      steps[4].ns = steps[3].ns;
    },
    (steps) => {
      steps[6].frame = 'wrong';
    },
    (steps) => {
      steps[8].state.tabs[0].name = 'other';
    },
    (steps) => {
      steps[0].engine.cpus = [0];
    },
    (steps) => {
      steps.pop();
    },
  ]) {
    const events = recording();
    change(events);
    assert.throws(() => replay(events));
  }
  assert.throws(() => replay(recording(), [...frames, 'unknown.png']));
  assert.throws(() => replay(recording(), frames.slice(1)));
});

test('an interrupted session never counts as a successful cancellation', () => {
  const fault = {
    event: 'interrupted',
    ns: 4,
    step: 3,
    reason: 'reader never cancelled',
    name: 'frame.png',
    frame: sha256('frame.png'),
  };
  const before = recording().slice(0, 3);
  const result = replay([...before, fault], ['frame.png']);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /reader never cancelled/);
  assert.throws(() => replay([...before, fault, recording()[4]], ['frame.png']));
});
