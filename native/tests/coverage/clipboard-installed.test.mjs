import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { PNG } from 'playwright-core/lib/utilsBundle';
import {
  clipboardIds,
  clipboardInputs,
  glyphScore,
  spssReference,
  verifyClipboardTrace,
} from './clipboard-installed.mjs';
import { root, sha256, tsv } from './source.mjs';

// Synthetic recordings exercise the verifier only. Candidate evidence always
// comes from the independently installed desktop and its two private displays.
const binary = sha256('installed pondpilot');
const csv = '1e32f8a971dab1fd';
const denied = '67adf37c5ab3d80d';
const unknown = '310b122331769a1b';
const drop = 'c928a7d9a0495e37';
const cancel = '836994062b952ef4';
const folderDrop = 'f336ffdd809d29d7';
const readstat = 'duck.readstat';
const unavailable = 'duck.readstat-unavailable';
const roundtrip = 'host.clipboard';
const ime = 'host.ime';
const prompt = 'Data detected on your clipboard';
const warning =
  'Clipboard access blocked or no text received. Check desktop permissions and try again.';
const header = '☑  First row contains headers';
const seed = sha256('SELECT 99 AS unexecuted');

function recording(id) {
  const plan = clipboardInputs([id])[id];
  const folder = '/test/x11-clipboard/' + id;
  const state = { sources: [], folders: [], stage: [], tabs: [] };
  const inputs = Object.fromEntries(
    Object.entries(plan.files ?? {}).map(([key, body]) => [
      key,
      { sha256: sha256(body), inode: 100, device: 1 },
    ]),
  );
  for (const name of plan.readers ?? []) {
    inputs[name] = {
      sha256: sha256(readFileSync(join(root, 'tests/fixtures/readstat', name))),
      inode: 100 + Object.keys(inputs).length,
      device: 1,
    };
  }
  const events = [];
  const images = new Map();
  function event(event, fields = {}) {
    events.push(structuredClone({ event, ns: events.length + 123, state, ...fields }));
  }
  const click = (target) => event('click', { target });
  function frame(name = 'frame.png', draw) {
    const width = draw ? 420 : 64,
      height = draw ? 240 : 64;
    const pixels = Buffer.alloc(width * height * 4, 255);
    pixels[0] = events.length;
    draw?.((x, y, w, h, color = 0x121212ff) => {
      for (let j = y; j < y + h; j++)
        for (let i = x; i < x + w; i++) pixels.writeUInt32BE(color, (j * width + i) * 4);
    });
    const image = PNG.sync.write({ width, height, data: pixels });
    images.set(name, image);
    event('frame', { name, sha256: sha256(image) });
  }
  function grid(label, name, headers, types, rows) {
    const count = rows.length + (rows.length === 1 ? ' row' : ' rows');
    event('grid', {
      label,
      name,
      kind: label === 'query' ? 'script' : 'file',
      tab: events.length,
      headers,
      types,
      rows,
      total: rows.length,
      view: {
        grid:
          'Result grid. ' +
          count +
          '. ' +
          headers.length +
          ' columns. Use arrow keys to select a cell.',
        footer: [count],
        rect: [0, 50, 600, 200],
        controls: ['Copy table'],
        headers: headers.map((title, i) => ({
          title,
          label: title + ', ' + types[i] + ', column ' + (i + 1),
          rect: [40 + 140 * i, 50, 140, 42],
        })),
        rows: rows.map((row, r) => ({
          index: String(r + 1),
          rect: [0, 92 + r * 28, 40, 28],
          cells: row.map((value, i) => ({
            text:
              value === null
                ? 'NULL'
                : types[i] === 'DOUBLE' && Math.abs(Number(value)) >= 1000
                  ? Number(value).toLocaleString('en-US')
                  : value,
            rect: [40 + 140 * i, 92 + r * 28, 140, 28],
          })),
        })),
      },
    });
  }
  function query(text, ...expected) {
    click('Create new query');
    event('edit', { field: 'SQL editor', text });
    click('Run all');
    grid('query', 'Query', ...expected);
  }
  function wizard() {
    click('Add data source');
    event('wizard', {
      labels: [
        'Add data source',
        'Import from clipboard',
        'Check clipboard',
        'Paste CSV',
        'Paste TSV',
        'Paste JSON',
      ],
    });
  }
  function open(name, alias) {
    const path = join(folder, name);
    click('Add data source');
    click('Open by path');
    event('edit', { field: 'File or folder path', text: path });
    click('Open');
    if (alias) state.sources.push({ path, alias, folder: '' });
  }
  const launch = {
    binary,
    display: 'x11',
    arch: 'x86_64',
    cpu: 'Test CPU',
    os: 'Linux x',
    driver: 'libvulkan_lvp.so',
    pid: 42,
    root: folder,
    seed,
    inputs,
    files: ['Start.sql'],
    lock: true,
    owner: sha256('owner'),
    routes: [],
    fault: false,
    withheld: 0,
  };
  function quit(pid, database) {
    event('quit', {
      pid,
      database,
      seed,
      driver: launch.driver,
      exit: 0,
      owner: false,
      lock: false,
      workspace: sha256('workspace'),
      inputs,
    });
  }
  if (id === unavailable) {
    const error = 'Could not load the ReadStat reader.';
    event('launch', { ...launch, pid: 41, fault: true, withheld: 1, files: ['sample.dta'] });
    event('reference', {
      version: 'v2.0.1 (Cyanoptera)',
      command:
        "SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; LOAD './missing/read_stat.duckdb_extension'",
      exit: 1,
      error: 'IO Error: Extension "./missing/read_stat.duckdb_extension" not found.',
    });
    event('startup', { error });
    open('sample.dta');
    frame('failure.png');
    event('rejected', { labels: [error] });
    quit(41, null);
    event('reinstall', { removed: true, binary, database: null });
  }
  event('launch', launch);
  if (id === roundtrip) {
    const text = plan.text;
    event('receive', {
      peer: 210,
      editor: 'GtkTextView',
      copy: 'ctrl+c',
      paste: 'ctrl+v',
      source: text,
      clipboard: text,
      editorText: text,
      after: text,
    });
    frame('editor.png');
    const wait = 'Waiting for explicit copy';
    event('send', {
      editor: 'GtkTextView',
      keys: ['Home', 'ctrl+a', 'ctrl+c'],
      before: wait,
      selected: wait,
      clipboard: text,
      pasted: text,
      after: text,
    });
    query(
      plan.sql,
      ['x', 'y'],
      ['VARCHAR', 'INTEGER'],
      [
        ['A', '10'],
        ['B', '2'],
        ['C', '20'],
      ],
    );
    click('Chart');
    const untouched = 'Waiting for explicit image copy';
    event('chart', {
      label: 'Bar chart, 3 points. Use arrow keys to inspect values.',
      before: untouched,
      after: untouched,
      rect: [100, 300, 150, 100],
    });
    frame('chart.png');
    click('Copy PNG');
    const data = Buffer.alloc(300 * 200 * 4, 255);
    for (const [i, height] of [80, 16, 160].entries())
      for (let y = 180 - height; y < 180; y++)
        for (let x = 48; x < 94; x++) data.writeUInt32BE(0x4957c1ff, (y * 300 + x + 80 * i) * 4);
    const image = PNG.sync.write({ width: 300, height: 200, data });
    images.set('copied.png', image);
    event('image', {
      name: 'copied.png',
      viewer: 'GtkImage',
      notice: 'PNG copied',
      targets: ['image/png'],
      width: 300,
      height: 200,
      sha256: sha256(image),
      pixels: sha256(data),
    });
    frame();
  } else if (id === ime) {
    const { text } = plan;
    event('edit', { field: 'SQL editor', text });
    event('engine', {
      name: 'mozc',
      pid: 210,
      modules: ['fcitx5-mozc.so', 'libclassicui.so', 'libxim.so'],
    });
    for (const i of [0, 1]) {
      const editor = { text, caret: [...(i ? text : text.split('\n')[0])].length, selection: null };
      event('position', {
        editor,
        keys: i ? ['ctrl+End'] : ['ctrl+Home', 'End'],
        rect: [12, 30, 400, 120],
      });
      const x = i ? 50 : 210,
        y = 30 + i * 22;
      const caret = (box) => {
        // The last grapheme loses its occurrence highlight during preedit.
        if (!i) box(x - 18, y, 18, 22, 0x7788aaff);
        box(x, y + 2, 2, 18);
      };
      frame('before-' + i + '.png', caret);
      event('preedit', { keys: [...'nihonn'], editor });
      frame('preedit-' + i + '.png', (box) => {
        box(x, y + 20, 42, 2);
        box(x + 42, y + 2, 2, 18);
        box(x + 4, y + 7, 35, 4);
      });
      frame('candidates-' + i + '.png', (box) => {
        const anchor = i ? x + 42 : x;
        box(anchor, y + 2, 2, 18);
        box(anchor, y + 23, 120, 90);
      });
      event('candidate', { keys: ['space', 'space'], editor });
      event('cancel', { keys: ['Escape', 'Escape', 'Escape'], editor });
      frame('cancel-' + i + '.png', caret);
    }
    event('commit', {
      keys: ['k', 'a', 'n', 'a', 'Return'],
      editor: { text: text + 'かな', caret: [...text].length + 2 },
    });
    frame();
    event('undo', { keys: ['ctrl+z'], editor: { text } });
    click('Create new query');
    event('other', { editor: { text: '' } });
    click('Start');
    event('return', { editor: { text } });
  } else if (id === unavailable) {
    objects();
    open('sample.dta', 'sample');
    grid(
      'sample.dta',
      'sample',
      ['mychar', 'mynum', 'mydate', 'dtime', 'mylabl', 'myord', 'mytime'],
      ['VARCHAR', 'DOUBLE', 'DATE', 'TIMESTAMP', 'TINYINT', 'TINYINT', 'TIME'],
      [
        ['a', '1.1', '2018-05-06', '2018-05-06 10:10:10', '1', '1', '10:10:10'],
        ['b', '1.2', '1880-05-06', '1880-05-06 10:10:10', '2', '2', '23:10:10'],
        ['c', '-1000.3', '1960-01-01', '1960-01-01 00:00:00', '1', '3', '00:00:00'],
        ['d', '-1.4', '1583-01-01', '1583-01-01 00:00:00', '2', '1', '16:10:10'],
        ['e', '1000.3', null, null, '1', '1', null],
      ],
    );
    frame();
    open('valid.csv', 'valid');
    grid(
      'valid.csv',
      'valid',
      ['id', 'name', 'age'],
      ['BIGINT', 'VARCHAR', 'BIGINT'],
      [
        ['1', 'John', '30'],
        ['2', 'Jane', '25'],
      ],
    );
    frame('csv.png');
  } else if (id === readstat) {
    for (const [index, name] of plan.readers.entries()) {
      const alias = index ? 'sample_1' : 'sample';
      open(name, alias);
      grid(
        name,
        alias,
        ['name', 'age', 'score'],
        ['VARCHAR', 'DOUBLE', 'DOUBLE'],
        [
          ['Alice', '30.0', '95.5'],
          ['Bob', '25.0', '87.3'],
          ['Carol', '35.0', '91.0'],
        ],
      );
      frame(index ? 'frame.png' : 'compressed.png');
    }
  } else if (id === drop || id === folderDrop || id === cancel) {
    const name = id === folderDrop ? 'test-folder' : 'test-data.csv';
    function drag(file) {
      const kind = file ? 'file' : 'text';
      event('source', {
        pid: 222,
        origin: [450, 500],
        start: [700, 600],
        target: [100, 100],
        overlay: false,
        row: {
          widget: file ? 'FileChooserWidget' : 'EventBox',
          file,
          directory: id === folderDrop,
          x: 250,
          y: 100,
        },
      });
      event('enter', {
        pressed: { event: 'pressed', button: 1 },
        begin: { targets: [file ? 'text/uri-list' : 'text/plain'] },
        labels: file ? ['Drop your files here!'] : [],
      });
      frame(kind + '-enter.png');
      if (id === cancel) {
        event('leave', { labels: [] });
        frame(kind + '-leave.png');
      }
      event('release', {
        end: { action: 2 },
        overlay: false,
        failed: id === cancel ? { why: 'no-target' } : null,
        transfers:
          id === cancel
            ? []
            : [{ target: 'text/uri-list', uris: ['file://' + join(folder, name)] }],
      });
    }
    if (id === cancel) drag(null);
    drag(name);
    if (id === folderDrop) {
      const dir = join(folder, name);
      const description = 'Folder ' + dir;
      const closed = '›   test-folder',
        open = '⌄   test-folder';
      state.folders.push(dir);
      state.sources.push(
        { path: join(dir, 'products.csv'), alias: 'products', folder: dir },
        { path: join(dir, 'users.json'), alias: 'users', folder: dir },
      );
      event('collapsed', { label: closed, expanded: false, description, labels: [closed] });
      click(closed);
      event('tree', {
        label: open,
        expanded: true,
        description,
        labels: [open, 'Toggle columns for products', 'Toggle columns for users'],
      });
    } else if (id === drop) {
      state.sources.push({ path: folder + '/test-data.csv', alias: 'test-data', folder: '' });
      event('tree', { labels: ['Toggle columns for test-data'] });
      click('Actions for test-data');
      click('Open in tab');
      grid(
        'test-data.csv',
        'test-data',
        ['name', 'age'],
        ['VARCHAR', 'BIGINT'],
        [
          ['John', '25'],
          ['Jane', '30'],
        ],
      );
    } else objects();
    frame();
  } else {
    if (id === csv) {
      event('offered', { sha256: sha256(plan.text) });
      wizard();
      click('Check clipboard');
      event('detected', { labels: [prompt] });
      click('Paste CSV');
      event('preview', {
        labels: [
          'Import CSV from clipboard',
          'Table name',
          header,
          ...plan.text.split('\n'),
          'Preview of 31 bytes. Import uses the complete text.',
          'Import',
        ],
        clipboard: sha256('replaced,clipboard\n0,different'),
      });
      event('edit', { field: 'Table name', text: plan.name });
      event('ready', { labels: [header] });
      frame('preview.png');
      click('Import');
      event('created', {
        message: "Table 'test_clipboard_data' has been created successfully",
        labels: ["Table 'test_clipboard_data' has been created successfully", 'Copy table'],
      });
      const table = [
        ['id', 'name', 'age'],
        ['BIGINT', 'VARCHAR', 'BIGINT'],
        [
          ['1', 'John', '30'],
          ['2', 'Jane', '25'],
        ],
      ];
      grid('created', plan.name, ...table);
      frame();
      query('SELECT * FROM pondpilot.main.test_clipboard_data ORDER BY 1', ...table);
    } else {
      wizard();
      frame('before.png');
      event('before', { pid: 123, audit: ['owned'], mode: plan.denied ? 0 : 384 });
      click('Check clipboard');
      const sent = 'sent ' + sha256(plan.text);
      event('checked', {
        labels: plan.denied ? [warning, 'Try again'] : [prompt],
        audit: ['owned', plan.denied ? 'refused 13' : sent],
      });
      frame();
      if (plan.denied) {
        click('Try again');
        event('retry', { labels: [prompt], audit: ['owned', 'refused 13', sent], mode: 384 });
      }
      event('closed', { labels: ['SQL editor'], retained: false });
    }
    objects();
  }
  function objects() {
    query(
      "SELECT count(*) AS objects, coalesce(string_agg(table_name, ',' ORDER BY table_name), '(none)') AS names " +
        "FROM information_schema.tables WHERE table_schema = 'main'",
      ['objects', 'names'],
      ['BIGINT', 'VARCHAR'],
      [id === csv ? ['1', plan.name] : ['0', '(none)']],
    );
  }
  quit(launch.pid, sha256('db'));
  return {
    events,
    images,
    get: (name) => events.find((e) => e.event === name),
    verify: () => verifyClipboardTrace(id, events, 'linux-x11', binary, images).result,
  };
}

function rejects(id, mutations) {
  assert.equal(recording(id).verify().status, 'passed');
  for (const mutate of mutations) {
    const run = recording(id);
    mutate(run);
    assert.equal(run.verify().status, 'failed', String(mutate));
  }
}

test('all reviewed clipboard imports, file drags, reader and input controls have installed procedures', () => {
  const fields = 'state fixture steps expected effects regression';
  const web = tsv('native/tests/web-cases.tsv', 'id task source digest behavior origin ' + fields);
  const readers = tsv('native/tests/coverage/duckdb.tsv', 'id task source ' + fields);
  const controls = tsv('native/tests/coverage/controls.tsv', 'id task source ' + fields);
  const inputs = web.filter(({ source }) =>
    [
      'tests/integration/datasource-wizard/clipboard-import.spec.ts',
      'tests/integration/file-explorer/drag-drop.spec.ts',
    ].includes(source),
  );
  const reviewed = [
    ...inputs,
    ...readers.filter(({ id }) => id === readstat || id === unavailable),
    ...controls.filter(({ id }) => [ime, roundtrip, 'host.shaping'].includes(id)),
  ];
  assert.equal(inputs.length, 9);
  assert.equal(reviewed.length, 14);
  assert.deepEqual(clipboardIds.toSorted(), reviewed.map(({ id }) => id).sort());
});

test('clipboard inputs preserve the requested subset and exclude expected results', () => {
  const ids = [drop, csv, unknown];
  const input = clipboardInputs(ids);
  assert.deepEqual(Object.keys(input), ids);
  input[csv].text = 'different';
  assert.equal(clipboardInputs(ids)[csv].text, 'id,name,age\n1,John,30\n2,Jane,25');
  assert.doesNotMatch(
    JSON.stringify(clipboardInputs(clipboardIds)),
    /"(result|expected|rows|passed|status)":/,
  );
  for (const bad of [[], [csv, csv], ['wrong'], 'wrong']) assert.throws(() => clipboardInputs(bad));
});

test('glyph similarity tolerates contrast and offset, rejects empty ink and tofu', () => {
  const mask = { width: 3, height: 3, pixels: 'ff00ff00ff00ff00ff' };
  const ink = Array(5 * 5).fill(0);
  for (const i of [2, 4, 8, 12, 14]) ink[i] = 123;
  assert.equal(glyphScore(ink, 5, 5, mask), 1);
  const tofu = { width: 3, height: 3, pixels: 'ffffffff00ffffffff' };
  assert.ok(glyphScore(ink, 5, 5, tofu) < 0.65);
  assert.equal(glyphScore(Array(25).fill(0), 5, 5, mask), 0);
  for (const invalid of [
    { width: 0 },
    { width: 1000 },
    { pixels: '0' },
    { pixels: 'q'.repeat(18) },
  ])
    assert.throws(() => glyphScore(ink, 5, 5, { ...mask, ...invalid }));
});

test('IME evidence requires inline preedit at two carets, cancellation, one commit and undo', () => {
  const replace =
    (a, b) =>
    ({ events, images }) => {
      const image = images.get(b);
      images.set(a, image);
      events.find((e) => e.name === a).sha256 = sha256(image);
    };
  rejects(ime, [
    ({ get }) => get('preedit').editor.caret++,
    ({ get }) => (get('candidate').editor.text += '日本'),
    ({ get }) => (get('cancel').editor.text += 'に'),
    replace('preedit-0.png', 'before-0.png'),
    ({ events, images }) => {
      const name = 'preedit-0.png';
      const png = PNG.sync.read(images.get(name));
      // A gap in the stroke must fail even with the correct total width.
      png.data.writeUInt32BE(0xffffffff, (50 * png.width + 225) * 4);
      const image = PNG.sync.write(png);
      images.set(name, image);
      events.find((e) => e.name === name).sha256 = sha256(image);
    },
    replace('candidates-1.png', 'candidates-0.png'),
    ({ events, images }) => {
      // The popup stays at the left edge while the conversion caret
      // is on the right. Either anchor alone is plausible.
      const name = 'candidates-0.png';
      const stale = PNG.sync.read(images.get(name));
      for (let y = 32; y < 50; y++) {
        const i = 4 * (y * stale.width + 210);
        stale.data.copy(stale.data, i + 4 * 42, i, i + 8);
        stale.data.fill(255, i, i + 8);
      }
      const image = PNG.sync.write(stale);
      images.set(name, image);
      events.find((e) => e.name === name).sha256 = sha256(image);
    },
    replace('cancel-1.png', 'preedit-1.png'),
    ({ get }) => (get('commit').editor.text += 'かな'),
    ({ get }) => (get('undo').editor.text += 'かな'),
    ({ get }) => (get('other').editor.text = 'かな'),
  ]);
});

test('clipboard round-trip requires exact Unicode, opt-in changes and the correct pasted chart', () => {
  rejects(roundtrip, [
    ({ get }) => (get('receive').editorText = get('receive').editorText.normalize('NFC')),
    ({ get }) => (get('send').selected = 'oops'),
    ({ get }) => (get('send').pasted += '!'),
    ({ get }) => (get('chart').after = 'oops'),
    ({ get }) => get('chart').rect[2]++,
    ({ get }) => get('image').targets.pop(),
    ({ get }) => (get('image').pixels = sha256('different')),
    ({ images, get }) => {
      const chart = PNG.sync.read(images.get('copied.png'));
      chart.data.fill(255, 300 * 4 * 150);
      const wrong = PNG.sync.write(chart);
      images.set('copied.png', wrong);
      Object.assign(get('image'), { sha256: sha256(wrong), pixels: sha256(chart.data) });
    },
  ]);
});

test('clipboard verification binds the preview, header choice, notice, grid and independent query', () => {
  rejects(csv, [
    ({ get }) => get('wizard').labels.push('1,John,30'),
    ({ get }) => get('preview').labels.splice(3, 1, 'other,data'),
    ({ get }) => get('ready').labels.splice(0),
    ({ get }) => get('created').labels.push('Table name'),
    ({ get }) => (get('created').message = 'success'),
    ({ get }) => get('created').labels.shift(),
    ({ get }) => (get('grid').view.rows[0].cells[0].text = '9'),
    ({ events }) => events.filter((e) => e.event === 'grid')[1].rows.reverse(),
    ({ events }) => (events.filter((e) => e.event === 'grid').at(-1).rows[0][0] = '2'),
    ({ get }) => get('quit').state.stage.push('leaked.csv'),
  ]);
});

test('permission evidence requires zero early conversions and a real refusal followed by recovery', () => {
  rejects(unknown, [
    ({ get }) => get('before').audit.push('sent ' + sha256('early')),
    ({ get }) => get('checked').labels.push(warning),
    ({ get }) => get('checked').labels.push('Check clipboard'),
    ({ get }) => (get('closed').retained = true),
  ]);
  rejects(denied, [
    ({ get }) => get('checked').audit.pop(),
    ({ get }) => (get('checked').audit[1] = 'refused 2'),
    ({ get }) => get('checked').labels.push('1,John,30'),
    ({ get }) => get('checked').labels.push('Check clipboard'),
    ({ get }) => get('checked').labels.splice(0),
    ({ get }) => get('retry').audit.pop(),
    ({ get }) => get('retry').audit.splice(2, 0, 'refused 13'),
    ({ get }) => get('retry').labels.push('Try again'),
    ({ get }) => get('closed').state.sources.push({ path: 'unexpected', alias: 'stale' }),
  ]);
});

test('drag verification rejects wrong source, overlay, duplicate alias, changed file or wrong cells', () => {
  rejects(drop, [
    ({ get }) => (get('source').overlay = true),
    ({ get }) => (get('enter').pressed.button = 3),
    ({ get }) => get('enter').labels.splice(0),
    ({ get }) => get('release').transfers[0].uris.push('file:///other.csv'),
    ({ get }) => (get('release').end.action = 0),
    ({ get }) => get('tree').state.sources.push(get('tree').state.sources[0]),
    ({ get }) => get('quit').inputs['test-data.csv'].inode++,
    ({ get }) => (get('grid').types[1] = 'VARCHAR'),
  ]);
});

test('cancelled drags require file-only feedback, leave, no conversions and an empty catalog', () => {
  rejects(cancel, [
    ({ get }) => get('enter').labels.push('Drop your files here!'),
    ({ events }) =>
      events
        .filter((e) => e.event === 'enter')
        .at(-1)
        .labels.pop(),
    ({ events }) =>
      events
        .filter((e) => e.event === 'leave')
        .at(-1)
        .labels.push('Drop your files here!'),
    ({ get }) => (get('release').failed = null),
    ({ events }) =>
      events
        .filter((e) => e.event === 'release')
        .at(-1)
        .transfers.push({ target: 'text/uri-list' }),
    ({ get }) => (get('grid').rows[0][0] = '1'),
  ]);
});

test('trace validation rejects crossed sessions, missing or unbound captures and reordered controls', () => {
  for (const mutate of [
    ({ get }) => (get('launch').display = 'wayland'),
    ({ get }) => (get('launch').binary = sha256('other')),
    ({ get }) => get('launch').routes.push('external route'),
    ({ get }) => get('quit').pid++,
    ({ get }) => (get('click').target = 'Wrong control'),
    ({ events }) => events.reverse(),
    ({ images }) => images.delete('frame.png'),
    ({ images }) => images.set('extra.png', images.get('frame.png')),
    ({ images }) => images.set('frame.png', images.get('preview.png')),
  ]) {
    const run = recording(csv);
    mutate(run);
    assert.throws(run.verify, undefined, String(mutate));
  }
});

test('SPSS reader independently decodes compressed and plain fixture dictionaries, bias and literals', () => {
  for (const ext of ['sav', 'zsav']) {
    const data = readFileSync(join(root, 'tests/fixtures/readstat/sample.' + ext));
    assert.deepEqual(spssReference(data, ext === 'zsav'), {
      headers: ['name', 'age', 'score'],
      types: ['VARCHAR', 'DOUBLE', 'DOUBLE'],
      rows: [
        ['Alice', '30.0', '95.5'],
        ['Bob', '25.0', '87.3'],
        ['Carol', '35.0', '91.0'],
      ],
    });
    assert.throws(() => spssReference(data, ext === 'sav'));
    assert.throws(() => spssReference(data.subarray(0, -8), ext === 'zsav'));
  }
});

test('folder drop requires an actual directory and both original children after expansion', () => {
  rejects(folderDrop, [
    ({ get }) => get('collapsed').labels.push('Toggle columns for users'),
    ({ get }) => (get('collapsed').expanded = true),
    ({ get }) => (get('tree').description = 'Folder /other/test-folder'),
    ({ get }) => get('tree').labels.pop(),
    ({ get }) => (get('tree').state.sources[1].folder = ''),
    ({ get }) => get('quit').state.sources.pop(),
  ]);
  const run = recording(folderDrop);
  run.get('source').row.directory = false;
  assert.throws(run.verify);
});

test('both SPSS files must retain their original digests, values, types and visible grid', () => {
  rejects(readstat, [
    ({ get }) => (get('grid').rows[1][2] = null),
    ({ get }) => (get('grid').types[1] = 'INTEGER'),
    ({ events }) => (events.filter((e) => e.event === 'grid')[1].view.rows[0].cells[1].text = '31'),
    ({ get }) => (get('quit').inputs['sample.sav'].sha256 = sha256('replaced')),
    ({ get }) => (get('quit').state.sources[1].alias = 'sample'),
  ]);
});

test('ReadStat failure needs an offline reference error, no partial catalog, and a clean healthy install', () => {
  rejects(unavailable, [
    ({ get }) => (get('startup').error = 'unknown'),
    ({ get }) => get('rejected').labels.push('Copy table'),
    ({ get }) => get('rejected').state.tabs.push({ name: 'sample', kind: 'file' }),
    ({ get }) => get('rejected').state.sources.push({ alias: 'sample' }),
    ({ get }) => (get('quit').database = sha256('partial')),
    ({ get }) => (get('grid').rows[0][0] = '1'),
    ({ events }) => (events.find((e) => e.label === 'sample.dta').rows[4][2] = '1970-01-01'),
    ({ events }) => events.find((e) => e.label === 'valid.csv').rows.pop(),
  ]);
  for (const mutate of [
    ({ get }) => (get('launch').withheld = 0),
    ({ get }) => delete get('reference').exit,
    ({ get }) => (get('reference').error = 'A different failure'),
    ({ get }) => (get('reinstall').removed = false),
    ({ get }) => (get('reinstall').binary = sha256('other')),
    ({ events }) => (events.filter((e) => e.event === 'launch')[1].fault = true),
  ]) {
    const run = recording(unavailable);
    mutate(run);
    assert.throws(run.verify, undefined, String(mutate));
  }
});

test('even a late interruption stays a failure with its own bound screenshot', () => {
  const run = recording(csv);
  const last = run.events.at(-1);
  const image = run.images.get('frame.png');
  run.images.set('interrupted.png', image);
  Object.assign(last, {
    event: 'interrupted',
    reason: 'Application exited',
    name: 'interrupted.png',
    sha256: sha256(image),
  });
  assert.equal(run.verify().status, 'failed');
  run.images.delete('interrupted.png');
  assert.throws(run.verify);
});
