import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { chartIds, chartInputs, pieShapeError, verifyChartTrace } from './chart-installed.mjs';
import { matrix } from './matrix.mjs';
import { read, sha256, tsv } from './source.mjs';

const settled = '56e2686b07d14b49';
const paged = '32ff8ac66c94383c';
const denied = 'chart.image-denied';

test('the pie silhouette includes labels and separators and detects missing or distorted area', () => {
  function error(mode) {
    return pieShapeError(
      {
        at(x, y) {
          const dx = x - 160,
            dy = y - 160;
          if (mode === 'hole' && dx ** 2 + dy ** 2 < 40 ** 2) return 0x242b35;
          if (mode === 'clipped' && dx > 110) return 0x242b35;
          if (dx ** 2 + (dy * (mode === 'ellipse' ? 1.2 : 1)) ** 2 > 150 ** 2) return 0x242b35;
          if (Math.abs(dy) < 6 || Math.abs(dx) <= 1) return 0xffffff;
          return dx < 0 ? 0x4957c1 : 0x4cae4f;
        },
      },
      160,
      160,
      150,
    );
  }
  assert.equal(error('whole'), 0);
  for (const mode of ['hole', 'clipped', 'ellipse']) assert(error(mode) > 0.035, mode);
});

test('each chart control, matrix row, integration test and contract gets its own installed procedure', () => {
  const controls = tsv(
    'native/tests/coverage/controls.tsv',
    'id task source state fixture steps expected effects regression',
  );
  const web = tsv(
    'native/tests/web-cases.tsv',
    'id task source digest behavior origin state fixture steps expected effects regression',
  );
  const rows = [...controls, ...matrix(), ...web].filter((row) => row.task === '13');
  assert.equal(rows.length, 54);
  assert.deepEqual(chartIds.toSorted(), rows.map((row) => row.id).toSorted());
  const plan = chartInputs(chartIds);
  const source = read('tests/integration/data-viewer/chart-view.spec.ts').match(
    /const LARGE_SOURCE_QUERY =\s*'([^']+)'/,
  )[1];
  for (const { id, fixture } of rows) {
    const actions = plan[id];
    assert.equal(actions[0].op, 'launch', id);
    assert.equal(actions.at(-1).op, 'quit', id);
    assert.equal(actions.filter((a) => a.frame === 'frame.png').length, 1, id);
    if (id === settled || id === paged) assert.equal(actions[1].sql, source, id);
    if (/^(chart\.type\.|aggregate\.|palette\.)/.test(id))
      assert(
        actions.some((a) => a.sql === fixture),
        id,
      );
    if (id.endsWith('.nulls')) {
      const pointer = actions.find((a) => a.op === 'hover');
      assert.equal(pointer.frame, 'finite-hover.png');
      for (const mode of ['x11', 'wayland']) {
        assert.equal(pointer[mode].length, 2);
        assert(pointer[mode].every(Number.isInteger));
      }
      assert(actions.some((a) => a.op === 'points' && a.frame === 'frame.png' && a.count === 2));
    }
    if (id.startsWith('palette.') || /^chart\.type\.[a-z-]+$/.test(id)) {
      for (const op of ['copy', 'save'])
        assert.deepEqual(
          actions.filter((a) => a.op === op).map((a) => a.name),
          ['dark-' + op + '.png', 'light-' + op + '.png'],
          id,
        );
    }
    for (const action of actions) {
      assert(
        !['expect', 'points', 'settings', 'rows', 'totals', 'colors', 'result', 'status'].some(
          (key) => key in action,
        ),
      );
    }
  }
  assert.deepEqual(
    plan['aggregate.none'].filter((a) => a.op === 'points').map((a) => a.count),
    [300, 300],
  );
  assert.equal(plan['669b2fb1787763fd'].filter((a) => a.op === 'save').length, 7);
  const cancel = plan['chart.cancel'];
  const at = cancel.findIndex((a) => a.op === 'interrupt');
  assert.deepEqual(
    cancel.slice(at - 3, at + 3).map((a) => a.op),
    ['filter', 'page', 'cell', 'interrupt', 'tab', 'points'],
  );
  assert.equal(cancel[at - 3].text, 'active');
  assert.equal(cancel[at].value, 'bucket');
  assert.equal(cancel.filter((a) => a.op === 'settle').length, 1);
  plan[settled][1].sql = 'SELECT 1';
  assert.equal(chartInputs([settled])[settled][1].sql, source);
  for (const ids of [[], [settled, settled], ['chart.invalid'], ['constructor'], null])
    assert.throws(() => chartInputs(ids));
});

// In-memory unit fixtures only. Exercise the independent replay including its
// pixel checks. Never produce an installed input log or candidate report here.
const binary = sha256('unit binary');
const seed = sha256('SELECT 0 AS waiting');
const sample = sha256(read('docs/sample-data/regional_sales_metrics_2024.csv'));
const chart = {
  kind: 'Bar',
  x: '',
  y: '',
  group_by: '',
  aggregation: 'Sum',
  sort: 'Default',
  title: '',
  x_label: '',
  y_label: '',
  scheme: 'Default',
  additional_y: [],
  configured: false,
};
const cache = {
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
};
const empty = {
  tab: 2,
  name: 'Plot',
  recent: '1',
  runs: 0,
  document: seed,
  mode: false,
  chart,
  cache,
};
const plotRect = [284, 430, 976, 360],
  fullRect = [0, 42, 1260, 778];
const colors = { background: 0x242b35ff, axis: 0xa8b3c4ff, blue: 0x4957c1ff, ink: 0xfdfdfdff };
const images = new Map();
function picture({
  full = false,
  scale = 1,
  tooltip = false,
  missing = false,
  wrongColor = false,
} = {}) {
  const key = JSON.stringify({ full, scale, tooltip, missing, wrongColor });
  if (images.has(key)) return images.get(key);
  const [x, y, w, h] = full ? fullRect : plotRect;
  const image = new PNG({
    width: scale === 1 ? 1320 : w * scale,
    height: scale === 1 ? 860 : h * scale,
  });
  function rect(left, top, width, height, rgba) {
    const a = Math.round(scale * (left + (scale === 1 ? x : 0))),
      b = Math.round(scale * (top + (scale === 1 ? y : 0)));
    for (let i = b; i < b + height * scale; i++) {
      const row = image.data.subarray(
        (i * image.width + a) * 4,
        (i * image.width + a + Math.round(width * scale)) * 4,
      );
      row.writeUInt32BE(rgba);
      row.fill(row.subarray(0, 4));
    }
  }
  rect(0, 0, w, h, colors.background);
  const values = full ? [7, 3] : [24750, 24850, 24950, 25050, 25150];
  const top = full ? 28 : 24,
    bottom = full ? 678 : 286,
    step = (w - 126) / values.length;
  rect(88, top, 1, bottom - top, colors.axis);
  rect(88, bottom, w - 126, 1, colors.axis);
  for (let i = 0; i <= 4; i++) rect(56, top - 3 + ((bottom - top) * i) / 4, 18, 6, colors.axis);
  for (const [i, value] of values.entries()) {
    const height = Math.round(((bottom - top) * value) / (full ? 8 : 30000));
    rect(85 + step * (i + 0.5), bottom + 7, 6, 9, colors.axis);
    if (!missing || i !== 1)
      rect(
        88 + step * (i + 0.1),
        bottom - height,
        step * 0.8,
        height,
        wrongColor ? 0x4cae4fff : colors.blue,
      );
  }
  if (tooltip) {
    rect(707, 382, 185, 59, colors.background);
    rect(719, 389, 8, 12, colors.ink);
    rect(719, 416, 9, 9, colors.blue);
    rect(868, 416, 10, 9, colors.ink);
  }
  const png = PNG.sync.write(image, { deflateLevel: 1 });
  images.set(key, png);
  return png;
}

function recording(id = settled) {
  const small = id === denied;
  const commands = chartInputs([id])[id];
  const total = small ? 2 : 500,
    count = small ? 2 : 5;
  const headers = small ? ['x', 'y'] : ['category', 'amount'];
  const types = small ? ['INTEGER', 'INTEGER'] : ['VARCHAR', 'BIGINT'];
  const rows = small
    ? [
        ['1', '7'],
        ['2', '3'],
      ]
    : Array.from({ length: 40 }, (_, i) => [String(i % 5), String(i)]);
  const result = {
    ...empty,
    recent: '2',
    runs: 1,
    document: sha256(commands[1].sql),
    cache: { ...cache, headers, types, rows, total, widths: [0, 0] },
  };
  const c = { ...chart, configured: true, x: headers[0], y: headers[1] };
  const plotted = { ...result, mode: true, chart: c };
  const returned = { ...plotted, mode: false };
  const surface = 'Bar chart, ' + count + ' points. Use arrow keys to inspect values.';
  const controls = [
    '‹ Table',
    'X-axis  ' + c.x,
    'Y-axis  ' + c.y,
    'Aggregation · Sum',
    'Sort · Default order',
    'Copy PNG',
    'Export PNG',
    surface,
  ];
  const footer = small ? '2 rows' : '1-100 out of 500 rows';
  const grid = {
    grid: 'Result grid. ' + footer + '. 2 columns. Use arrow keys.',
    rect: [284, 424, 976, 302],
    footer: [footer],
    controls: small ? [] : ['Next page'],
    headers: headers.map((name, i) => ({
      label: name + ', ' + types[i] + ', column ' + (i + 1),
      order: '↕',
    })),
    rows: rows
      .slice(0, 5)
      .map((row, i) => ({ index: String(i + 1), cells: row.map((text) => ({ text })) })),
  };
  const permissions = { xclip: '0o600', 'wl-copy': '0o600', destination: '0o500' };
  const files = new Map();
  const bus = ':1.5',
    pid = 9;
  const store = (name, bytes) => {
    files.set(name, bytes);
    return sha256(bytes);
  };
  let tab = empty,
    full = false;
  const events = commands.map((command, i) => {
    const op = command.op,
      ns = (i + 1) * 3e9;
    const e = { command, event: op, ns };
    if (op === 'launch')
      Object.assign(e, {
        binary,
        pid,
        bus,
        os: 'Linux 6',
        cpu: 'test CPU',
        display: 'x11',
        files: ['Plot.sql'],
        arch: 'x86_64',
        lock: true,
        seed,
        sample,
        labels: [],
        permissions,
      });
    if (op === 'query') {
      tab = result;
      Object.assign(e, { editor: command.sql, button: 'Run all', grid, labels: ['Chart'] });
    }
    if (op === 'open') {
      tab = plotted;
      e.button = 'Chart';
    }
    if (op === 'click') {
      full = true;
      e.button = command.target;
    }
    if (tab.mode)
      Object.assign(e, {
        rect: full ? fullRect : plotRect,
        labels: [...controls, full ? 'Exit fullscreen' : 'Fullscreen'],
      });
    if (op === 'choose')
      Object.assign(e, {
        button: command.target + '  ' + command.value,
        option: command.value,
        menu: [command.value],
        start: ns - 2e9,
        settled: ns - 1e9,
        visible: surface,
      });
    if (op === 'points') {
      const names = small
        ? ['1, y 7', '2, y 3']
        : [
            '0, amount 24,750',
            '1, amount 24,850',
            '2, amount 24,950',
            '3, amount 25,050',
            '4, amount 25,150',
          ];
      e.focused = true;
      e.details = names.map((text, j) => ({
        key: j ? 'Right' : 'Home',
        start: ns - 200 + j * 2,
        ns: ns - 199 + j * 2,
        source: bus,
        text,
      }));
    }
    if (op === 'settle') {
      e.samples = Array.from({ length: 21 }, (_, j) => ({
        ns: ns - 22e8 + j * 1e8,
        plots: [['/surface', surface]],
        loading: false,
      }));
      e.changes = [];
    }
    if (op === 'denyCopy' || op === 'copy') {
      const notice =
        op === 'copy' ? 'PNG copied' : 'Clipboard unavailable. Check wl-copy or xclip.';
      e.labels.push(notice);
      Object.assign(e, {
        button: 'Copy PNG',
        before: 'no image',
        after: 'no image',
        notice,
        permissions,
        targets: op === 'copy' ? ['image/png'] : ['UTF8_STRING'],
      });
    }
    if (op === 'denySave' || op === 'save') {
      const notice =
        op === 'save'
          ? 'PNG saved'
          : 'Could not confirm the save. Check the destination and try again.';
      if (op === 'save') e.labels.push(notice);
      Object.assign(e, {
        button: 'Export PNG',
        confirm: 'Save',
        destination: '/run/x11-chart/destination/retry-save.png',
        notice,
        permissions,
        dialog: [notice],
        cancel: 'Cancel',
        mode: '0o600',
        files: op === 'save' ? [command.name] : [],
      });
    }
    if (op === 'restore')
      e.permissions = { xclip: '0o700', 'wl-copy': '0o700', destination: '0o700' };
    if (command.frame) e.frame = store(command.frame, picture({ full, tooltip: op === 'points' }));
    if (command.name) e.image = store(command.name, picture({ full, scale: 2 }));
    if (op === 'table') {
      tab = returned;
      delete e.rect;
      Object.assign(e, { button: '‹ Table', labels: ['Chart'], grid });
    }
    if (op === 'quit')
      Object.assign(e, {
        pid,
        driver: 'libvulkan_lvp.so',
        lock: false,
        exit: 0,
        seed,
        sample,
        database: sha256('database'),
        workspace: sha256('workspace'),
      });
    e.state = { light: false, active: 0, tabs: [tab], sources: [] };
    return structuredClone(e);
  });
  const verify = () => verifyChartTrace(id, events, 'linux-x11', binary, new Map(files)).result;
  return { events, files, verify, store };
}

test('the replay rejects stale, incomplete or altered series, chart lifetimes and result tables', () => {
  assert.equal(recording().verify().status, 'passed');
  for (const change of [
    (e) => {
      e[5].details[1].text = '1, amount 985';
    },
    (e) => {
      e[7].details.splice(3, 1);
    },
    (e) => {
      e[7].focused = false;
    },
    (e) => {
      e[5].details[3].source = ':1.6';
    },
    (e) => {
      e[5].details.reverse();
    },
    (e) => {
      e[4].visible = 'Loading chart data…';
    },
    (e) => {
      e[6].samples.splice(5, 10);
    },
    (e) => {
      e[6].samples[4].loading = true;
    },
    (e) => {
      e[6].samples[3].plots[0][0] = '/replacement';
    },
    (e) => {
      e[6].changes = Array(3).fill({
        event: 'object:children-changed:add',
        path: '/surface',
        ns: e[6].samples[1].ns,
      });
    },
    (e) => {
      e[6].samples.pop();
    },
    (e) => {
      e[5].state.tabs[0].chart.aggregation = 'Average';
    },
    (e) => {
      e[8].state.tabs[0].cache.rows[0][1] = '1';
    },
    (e) => {
      e[8].grid.rows[2].cells[1].text = '2,001';
    },
    (e) => {
      e[8].grid.controls = [];
    },
    (e) => {
      e[8].state.tabs[0].runs++;
    },
  ]) {
    const { events, verify } = recording();
    change(events);
    assert.equal(verify().status, 'failed', String(change));
  }
});

test('chart frames, installed process identity, input order and clean exit are required', () => {
  for (const change of [
    (e) => {
      e[0].display = 'wayland';
    },
    (e) => {
      e[0].binary = sha256('different build');
    },
    (e) => {
      e[0].arch = 'aarch64';
    },
    (e) => {
      e[1].editor = 'SELECT 1';
    },
    (e) => {
      e[4].command.value = 'other';
    },
    (e) => {
      e[4].ns = e[3].ns;
    },
    (e) => {
      e.at(-1).driver = 'software';
    },
    (e) => {
      e.at(-1).lock = true;
    },
    (e) => {
      e.pop();
    },
    (_, files) => {
      files.delete('frame.png');
    },
    (_, files) => {
      files.set('more.png', picture());
    },
    (_, files) => {
      files.set('frame.png', Buffer.from('png'));
    },
  ]) {
    const { events, files, verify } = recording();
    change(events, files);
    assert.throws(verify, String(change));
  }
  const { events, verify } = recording();
  events.splice(2, events.length - 2, {
    event: 'interrupted',
    step: 2,
    ns: events[2].ns,
    partial: {},
    name: 'frame.png',
    reason: 'lost chart',
    frame: events[6].frame,
  });
  assert.match(verify().reason, /lost chart/);
});

test('failed outputs must leave no partial file or clipboard image, and retry must render real marks', () => {
  assert.equal(recording(denied).verify().status, 'passed');
  for (const change of [
    (e) => {
      e[5].targets.push('image/png');
    },
    (e) => {
      e[5].labels.push('PNG copied');
    },
    (e) => {
      e[5].after = '';
    },
    (e) => {
      e[6].files.push('retry-save.png');
    },
    (e) => {
      e[6].notice = 'PNG saved';
    },
    (e) => {
      e[10].targets = [];
    },
    (e) => {
      e[11].files.push('temporary.png');
    },
    (e) => {
      e[11].mode = '0o644';
    },
  ]) {
    const { events, verify } = recording(denied);
    change(events);
    assert.equal(verify().status, 'failed', String(change));
  }
  for (const mutation of [
    { scale: 1 },
    { scale: 2, missing: true },
    { scale: 2, wrongColor: true },
  ]) {
    const { events, store, verify } = recording(denied);
    // Replace both artifacts and both recorded hashes. A matching hash or
    // matching clipboard/file payload must not substitute for a real plot.
    for (const e of events.filter((e) => e.image))
      e.image = store(e.command.name, picture({ full: true, ...mutation }));
    assert.equal(verify().status, 'failed');
  }
});

test('a cancellation trace must restore the original CPU mask, even if input then fails', () => {
  const id = 'chart.cancel';
  const { events, files } = recording();
  const launch = {
    ...events[0],
    command: chartInputs([id])[id][0],
    originalCpus: [0, 3],
    cpus: [3],
    restoredCpus: [0, 3],
  };
  const stopped = {
    event: 'interrupted',
    ns: events[1].ns,
    step: 1,
    reason: 'missing chart query',
    name: 'frame.png',
    frame: events[6].frame,
    partial: {},
  };
  const verify = (changes) =>
    verifyChartTrace(id, [{ ...launch, ...changes }, stopped], 'linux-x11', binary, new Map(files))
      .result;
  assert.equal(verify({}).status, 'failed');
  assert.match(verify({}).reason, /missing chart query/);
  for (const changes of [
    { cpus: [0, 3] },
    { cpus: [1] },
    { restoredCpus: [3] },
    { originalCpus: undefined },
    { originalCpus: [3, 3], restoredCpus: [3, 3] },
  ])
    assert.throws(() => verify(changes), /affinity/);
});
