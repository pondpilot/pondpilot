import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'playwright-core/lib/utilsBundle';
import {
  compareIds,
  compareInputs,
  compareResults,
  verifyCompareTrace,
} from './compare-installed.mjs';
import { read, sha256 } from './source.mjs';

const create = '58cdc6052cd1ab88',
  webJoin = 'fb09a7c8e5716093',
  restore = '1cf87ebfa3777cbe';
const binary = sha256('installed comparison binary');
const platform = 'linux-x11';
const sourceTables = ['"pondpilot"."main"."source_a"', '"pondpilot"."main"."source_b"'];
const original = {
  'source_a.csv':
    'id,name,score,legacy\n1,Alice,10,alpha\n2,Bob,20,beta\n3,Carol,30,gamma\n4,Dan,40,delta',
  'source_b.csv':
    'id,name,score,current\n1,Alice,10,one\n2,Bobby,20,two\n3,Carol,35,three\n5,Eve,50,five',
  'Probe.sql': 'SELECT 0 AS waiting',
};
const rect = [320, 220, 136, 24];
const button = (name, checked = null, enabled = true) => ({
  name,
  checked,
  enabled,
  rect,
  selected: false,
});
const preview = {
  total: 4,
  headers: [
    'Status',
    'Key · id',
    'A · name',
    'B · name',
    'Δ · name',
    'A · score',
    'B · score',
    'Δ · score',
  ],
  types: ['ENUM', 'BIGINT', 'VARCHAR', 'VARCHAR', 'VARCHAR', 'BIGINT', 'BIGINT', 'VARCHAR'],
  rows: [
    ['Modified', '2', 'Bob', 'Bobby', 'Modified', '20', '20', 'Unchanged'],
    ['Modified', '3', 'Carol', 'Carol', 'Unchanged', '30', '35', 'Modified'],
    ['Removed', '4', 'Dan', null, 'Removed', '40', null, 'Removed'],
    ['Added', '5', null, 'Eve', 'Added', null, '50', 'Added'],
  ],
};
const comparison = {
  left: sourceTables[0],
  right: sourceTables[1],
  keys: ['id'],
  query_a: false,
  query_b: false,
  data_a: '',
  data_b: '',
  manual_keys: false,
  mappings: [],
  excluded: [],
  algorithm: 'auto',
  differences: true,
  coerce: false,
  separate: false,
  common_filter: '',
  filter_a: '',
  filter_b: '',
  count_a: 4,
  count_b: 4,
  columns_a: ['id', 'name', 'score', 'legacy'].map((name) => ({ name })),
  columns_b: ['id', 'name', 'score', 'current'].map((name) => ({ name })),
  summary: { available: false },
};
const summary = {
  available: true,
  algorithm: 'join',
  added: 1,
  removed: 1,
  modified: 2,
  unchanged: 0,
  changes: [1, 1],
  sample: 0,
  completed: 0,
  buckets: 0,
  partial: false,
  at: '2026-12-26T12:00:00.000Z',
  elapsed_ms: 34,
  display: { statuses: [true, true, true, false], hidden: [], filters: [], raw: false },
};
const ready = {
  fields: {},
  cells: [],
  labels: [
    'Configure comparison',
    'Schema Comparison',
    'pondpilot.main.source_a',
    'pondpilot.main.source_b',
    '3 exact matches    ·    0 type mismatches    ·    1 only in A    ·    1 only in B',
    'Only in Source A',
    'legacy',
    'Only in Source B',
    'current',
  ],
  buttons: [
    button('Run Comparison'),
    button('id', true),
    button('pondpilot.main.source_a'),
    button('pondpilot.main.source_b'),
  ],
};
function resultView(stale) {
  return {
    labels: [
      'Comparison Summary',
      'Light mode',
      'A · pondpilot.main.source_a',
      'B · pondpilot.main.source_b',
      'Strict · Keys id',
      'Showing 4 of 4 rows    ·    Full outer join    ·    34 ms',
      'name. Differences 75% of 4 rows on this page. 1 added, 1 removed, 1 modified, 1 unchanged.',
      'score. Differences 75% of 4 rows on this page. 1 added, 1 removed, 1 modified, 1 unchanged.',
      ...(stale ? ['Saved snapshot · Refresh to run again.', 'Saved preview'] : []),
    ],
    buttons: [
      button('Refresh'),
      button('Clear'),
      button('Export Report'),
      ...['Added (1)   25.0%', 'Removed (1)   25.0%', 'Modified (2)   50.0%'].map((s) =>
        button((stale ? '' : '✓  ') + s, true, !stale),
      ),
    ],
    fields: {},
    cells: preview.rows.flatMap((row, i) =>
      row.map((value, j) => {
        const description =
          'Row ' +
          (i + 1) +
          ', ' +
          preview.headers[j] +
          ', ' +
          (value ?? 'SQL NULL') +
          '. ' +
          row[0] +
          ' row';
        if (![2, 3, 5, 6].includes(j)) return description;
        if (value === null) return description + '. No matching row in ' + preview.headers[j][0];
        return description + '. ' + row[j < 5 ? 4 : 7] + ' value';
      }),
    ),
    grid: {
      grid:
        'Result grid. ' +
        (stale ? '1-4 out of ' : '') +
        '4 rows. 8 columns. Use arrow keys to select a cell.',
      rect,
      headers: preview.headers.map((name, i) => ({
        label: name + ', ' + preview.types[i] + ', column ' + (i + 1),
        rect,
      })),
      rows: preview.rows.map((row, i) => ({
        index: String(i + 1),
        cells: row.map((v, j) => ({ text: v ?? 'NULL', rect: [48 * j, 24 * i, 48, 24] })),
      })),
    },
  };
}

// A small, independent installed trace for host-side mutation tests. Never
// use these fixtures as recorded evidence for a package.
function highlightFixture(erasedRow = -1, erasedColumn = -1) {
  const image = new PNG({ width: 48 * 8, height: 24 * 4 });
  const colors = [
    [0x584e49, 0x766255, [2, 3]],
    [0x584e49, 0x766255, [5, 6]],
    [0x573d4c, 0x754759, [2, 5]],
    [0x385045, 0x44664f, [3, 6]],
  ];
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) {
      const row = Math.floor(y / 24),
        col = Math.floor(x / 48);
      const [base, accent, changed] = colors[row];
      const fill =
        changed.includes(col) && !(row === erasedRow && col === erasedColumn) ? accent : base;
      image.data.writeUInt32BE(fill * 256 + 255, (y * image.width + x) * 4);
    }
  return PNG.sync.write(image);
}
const referenceFrame = highlightFixture();

function recording(id) {
  const files = new Map();
  const initial = {
    active: 0,
    tabs: [
      { id: 2, kind: 'script', name: 'Probe', sql: original['Probe.sql'], binding: '', runs: 0 },
    ],
    sources: [
      ['source_a', 'source_a.csv'],
      ['source_b', 'source_b.csv'],
    ],
    cache: { headers: [], types: [], rows: [], total: 0 },
  };
  const inputs = Object.fromEntries(
    Object.entries(original).map(([name, value]) => [name, sha256(value)]),
  );
  let state = structuredClone(initial);
  const events = compareInputs([id])[id].map((command, i) => {
    const event = { ns: i + 1, event: command.op, command };
    switch (command.op) {
      case 'launch':
        Object.assign(event, {
          pid: 100 + i,
          binary,
          display: 'x11',
          os: 'Linux 6.18',
          arch: 'x86_64',
          cpu: 'Test',
          files: i ? [] : Object.keys(original),
          original: inputs,
          state,
        });
        break;
      case 'quit':
        Object.assign(event, {
          driver: 'libvulkan_lvp.so',
          exit: 0,
          lock: false,
          workspace: sha256('workspace'),
          database: sha256('database'),
          state,
          closed: state,
          original: inputs,
        });
        break;
      case 'select':
        Object.assign(event, {
          target: button(command.label),
          at: [388, 232],
          selected: { ...button(command.label), selected: true },
        });
        break;
      case 'scroll':
        Object.assign(event, { at: [750, 515], control: 'Full outer join', rect });
        break;
      case 'click':
        Object.assign(event, { target: button(command.label), context: command.dialog ?? null });
        break;
      case 'inspect': {
        const panel = command.panel;
        if (panel === 'config')
          state = {
            ...initial,
            active: 1,
            tabs: [
              ...initial.tabs,
              { id: 3, name: 'Comparison', kind: 'comparison', sql: '', binding: '', runs: 0 },
            ],
            config: comparison,
          };
        if (panel === 'result')
          state = {
            ...state,
            cache: preview,
            config: { ...comparison, algorithm: id === webJoin ? 'join' : 'auto', summary },
          };
        event.ui =
          panel === 'config'
            ? ready
            : panel === 'confirm'
              ? { ...ready, labels: ['Run comparison without filters?'] }
              : resultView(panel === 'restored');
        event.state = state;
        if (command.frame) {
          files.set(
            command.frame,
            id === webJoin && panel === 'result' ? referenceFrame : Buffer.from(command.frame),
          );
          event.frame = sha256(files.get(command.frame));
        }
        break;
      }
      default:
        throw new Error(command.op);
    }
    // The wire format has no object aliases between successive observations.
    return JSON.parse(JSON.stringify(event));
  });
  return { events, files };
}
function replay(id, mutate = () => {}) {
  const { events, files } = recording(id);
  const panel = (name) => events.find((e) => e.command.panel === name);
  mutate({ events, files, panel });
  return verifyCompareTrace(id, events, platform, binary, files).result;
}

test('comparison inputs cover each pinned task 15 control and web case, without passing outcomes to the sandbox', () => {
  const entries = ['native/tests/coverage/controls.tsv', 'native/tests/web-cases.tsv'].flatMap(
    (path) =>
      read(path)
        .split('\n')
        .map((line) => line.split('\t'))
        .filter((r) => r[1] === '15')
        .map(([id]) => id),
  );
  assert.deepEqual(new Set(compareIds), new Set(entries));
  assert.equal(compareIds.length, 26);
  const plans = compareInputs(compareIds);
  for (const [id, commands] of Object.entries(plans)) {
    assert.equal(commands[0].op, 'launch', id);
    assert.equal(commands.at(-1).op, 'quit', id);
    assert.equal(commands.filter((c) => c.frame === 'frame.png').length, 1, id);
    assert.ok(
      !commands.some((c) => 'expected' in c || 'summary' in c || 'rows' in c || 'status' in c),
      id,
    );
  }
  const spec = read('tests/integration/comparison/comparison.spec.ts');
  const rows = [...spec.matchAll(/content: \[([\s\S]*?)\]\.join\('\\n'\)/g)].map((block) =>
    [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).join('\n'),
  );
  assert.deepEqual(rows, [original['source_a.csv'], original['source_b.csv']]);
  assert.deepEqual(plans[create][0].files, original);
  plans[create][0].files['source_a.csv'] = 'other';
  assert.deepEqual(compareInputs([create])[create][0].files, original);
  for (const ids of [[], [create, create], ['compare.unknown']])
    assert.throws(() => compareInputs(ids));
});

test('comparison trace binds real targets, ordered input, executable, capture hashes and clean exits', () => {
  for (const id of [create, webJoin, restore]) assert.equal(replay(id).status, 'passed');
  for (const change of [
    ({ events }) => (events[0].binary = sha256('different')),
    ({ events }) => (events[1].ns = events[0].ns),
    ({ events }) => (events[1].selected.name = 'source_b'),
    ({ events }) => (events[1].at = []),
    ({ events }) => (events[1].selected.rect = [-1, 0, 10, 10]),
    ({ events }) => (events[2].target.selected = true),
    ({ events }) => (events.find((e) => e.event === 'scroll').at = [0, 0]),
    ({ events }) => (events[2].selected.selected = false),
    ({ events }) => (events[3].command.label = 'Open'),
    ({ events }) => (events.find((e) => e.command.dialog).context = 'Refresh comparison?'),
    ({ events }) =>
      (events.find((e) => e.command.label === 'Run Comparison').target.enabled = false),
    ({ events }) => (events.at(-1).lock = true),
    ({ events }) => events.pop(),
    ({ files }) => files.set('frame.png', Buffer.from('substituted')),
    ({ files }) => files.set('unexpected.tsv', Buffer.from('extra')),
  ])
    assert.throws(() => replay(webJoin, change));
});

test('comparison oracle rejects changed config, swapped data, wrong classifications, hidden controls and fabricated totals', () => {
  for (const change of [
    ({ panel }) => (panel('config').ui.buttons[0].enabled = false),
    ({ panel }) => (panel('config').state.config.left = sourceTables[1]),
    ({ panel }) => (panel('config').state.config.keys = ['name']),
    ({ panel }) => (panel('config').ui.buttons[1].checked = false),
    ({ panel }) => (panel('result').state.config.algorithm = 'sampling'),
    ({ panel }) => (panel('result').state.config.summary.modified = 0),
    ({ panel }) => (panel('result').state.config.summary.partial = true),
    ({ panel }) => (panel('result').state.config.summary.changes = [2, 0]),
    ({ panel }) => (panel('result').ui.buttons[3].checked = false),
    ({ panel }) => (panel('result').ui.grid.rows[0].cells[3].text = 'Bob'),
    ({ panel }) => panel('result').ui.cells.pop(),
    ({ panel }) =>
      (panel('result').ui.labels = panel('result').ui.labels.map((s) => s.replace('75%', '25%'))),
    ({ panel }) => (panel('result').state.cache.rows[0][3] = 'Bob'),
    ({ panel }) => panel('result').state.cache.rows.reverse(),
    ({ events }) => (events.at(-1).original['source_b.csv'] = sha256('mutated')),
  ])
    assert.equal(replay(webJoin, change).status, 'failed');
});

test('a recomputed capture digest cannot hide missing cell highlights', () => {
  for (const [row, col] of [
    [0, 2],
    [1, 6],
    [2, 5],
    [3, 3],
  ]) {
    const result = replay(webJoin, ({ files, panel }) => {
      const frame = highlightFixture(row, col);
      files.set('frame.png', frame);
      panel('result').frame = sha256(frame);
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /cell backgrounds/);
  }
});

test('reopened comparison requires a stale, unchanged preview and a separate process', () => {
  assert.throws(() =>
    replay(
      restore,
      ({ events }) => (events.findLast((e) => e.event === 'launch').pid = events[0].pid),
    ),
  );
  for (const change of [
    ({ panel }) => panel('restored').ui.labels.push('Schema Comparison'),
    ({ panel }) => panel('restored').ui.labels.pop(),
    ({ panel }) => (panel('restored').state.config.summary.at = '2026-12-27T12:00:00Z'),
    ({ panel }) => (panel('restored').ui.buttons[4].enabled = true),
    ({ events }) => events.findLast((e) => e.event === 'launch').state.tabs[0].runs++,
  ])
    assert.equal(replay(restore, change).status, 'failed');
});

test('interrupted comparisons retain their artifact and cannot earn a passing disposition', () => {
  const result = replay(webJoin, ({ events, files }) => {
    const step = events.findIndex((e) => e.command.panel === 'result');
    events.splice(step, events.length - step, {
      ns: step + 1,
      event: 'interrupted',
      step,
      reason: 'window closed',
      partial: {},
      name: 'frame.png',
      frame: sha256(files.get('frame.png')),
    });
  });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Interrupted at inspect window closed/);
});

test('installed comparison replay binds each case to its package, desktop and file inventory', () => {
  const root = mkdtempSync(join(tmpdir(), 'pondpilot-compare-'));
  try {
    const ids = [create, webJoin, restore];
    const write = (id, editHeader = {}, editLaunch = {}) => {
      const { events, files } = recording(id);
      const folder = join(root, 'artifacts', platform, id);
      mkdirSync(folder, { recursive: true });
      const records = [{ id, platform, installedSha256: binary, ...editHeader }, ...events];
      Object.assign(records[1], editLaunch);
      writeFileSync(
        join(folder, 'input.log'),
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );
      for (const [name, bytes] of files) writeFileSync(join(folder, name), bytes);
    };
    const replay = () => compareResults(root, platform, binary, ids);
    for (const id of ids) write(id);
    assert.deepEqual(
      replay().cases.map((result) => result.status),
      ['passed', 'passed', 'passed'],
    );
    for (const invalid of [
      { id: create },
      { platform: 'linux-wayland' },
      { installedSha256: sha256('different') },
    ]) {
      write(webJoin, invalid);
      assert.throws(replay, /Mismatched comparison trace/);
    }
    write(webJoin, {}, { cpu: 'different machine' });
    assert.throws(replay, /Mixed installed comparison hosts/);
    write(webJoin);
    writeFileSync(join(root, 'artifacts', platform, restore, 'unexpected.tsv'), 'unrequested text');
    assert.throws(replay, /unmatched artifacts/);
    mkdirSync(join(root, 'artifacts', platform, 'unrequested'));
    assert.throws(replay, /Installed comparison case folders/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
