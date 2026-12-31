// The isolated runner receives fixture data and actions, never expected rows.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { inflateSync } from 'node:zlib';
import { PNG } from 'playwright-core/lib/utilsBundle';
import { file, installedHost } from './installed.mjs';
import { check, root, sameSet, sha256 } from './source.mjs';

const csv = 'id,name,age\n1,John,30\n2,Jane,25';
const sample = 'name,age\nJohn,25\nJane,30';
const people = [
  { id: 1, name: 'Alice', department: 'Engineering' },
  { id: 2, name: 'Bob', department: 'Marketing' },
  { id: 3, name: 'Charlie', department: 'Sales' },
];
const products = 'id,product,price\n1,Widget,19.99\n2,Gadget,29.99';
const users = JSON.stringify({ users: [{ name: 'Alice' }, { name: 'Bob' }] });
const paste = (name, text, format = 'CSV', headers = true) => ({
  kind: 'paste',
  name,
  text,
  format,
  headers,
});
const plans = {
  '1e32f8a971dab1fd': paste('test_clipboard_data', csv),
  d3b35466447f1ce8: paste('test_json_data', JSON.stringify(people, null, 2), 'JSON', null),
  '0751f099ed8ba262': paste('test_no_headers', '1,John,30\n2,Jane,25\n3,Mike,35', 'CSV', false),
  b8f0a5825574eabb: paste('test_tsv_data', csv.replaceAll(',', '\t')),
  '310b122331769a1b': { kind: 'permission', text: csv, denied: false },
  '67adf37c5ab3d80d': { kind: 'permission', text: csv, denied: true },
  '836994062b952ef4': { kind: 'cancel', files: { 'test-data.csv': sample } },
  c928a7d9a0495e37: { kind: 'drop', files: { 'test-data.csv': sample } },
  f336ffdd809d29d7: {
    kind: 'folder',
    files: { 'test-folder/products.csv': products, 'test-folder/users.json': users },
  },
  'duck.readstat': { kind: 'readstat', readers: ['sample.zsav', 'sample.sav'] },
  'duck.readstat-unavailable': {
    kind: 'unavailable',
    readers: ['sample.dta'],
    files: { 'valid.csv': csv },
  },
  'host.clipboard': {
    kind: 'roundtrip',
    text: "SELECT 'café e\u0301 中文 日本語 한글 👨‍👩‍👧‍👦',\n       'مرحبا, שלום 🦆';",
    sql: "SELECT * FROM (VALUES ('A',10),('B',2),('C',20)) t(x,y)",
  },
  'host.ime': {
    kind: 'ime',
    text: '-- Latin 日本語 e\u0301 👨‍👩‍👧‍👦\n-- ',
  },
  'host.shaping': {
    kind: 'shaping',
    // Comments and a final newline keep lint underlines out of the measured glyphs.
    text: '-- café e\u0301 中文\n-- 日本語 한글 שלום 👨‍👩‍👧‍👦\n',
    clusters: ['é', 'e\u0301', '中', '日', '한', 'ל', '👨‍👩‍👧‍👦'],
    scales: [100, 150, 200],
  },
};
export const clipboardIds = Object.keys(plans);
export function clipboardInputs(ids) {
  check(
    Array.isArray(ids) &&
      ids.length &&
      ids.length === new Set(ids).size &&
      ids.every((id) => clipboardIds.includes(id)),
    'Unknown or duplicate installed clipboard case',
  );
  return Object.fromEntries(ids.map((id) => [id, structuredClone(plans[id])]));
}

const seed = sha256('SELECT 99 AS unexecuted');
const catalog =
  "SELECT count(*) AS objects, coalesce(string_agg(table_name, ',' ORDER BY table_name), '(none)') AS names " +
  "FROM information_schema.tables WHERE table_schema = 'main'";
const access =
  'Clipboard access blocked or no text received. Check desktop permissions and try again.';
const failure = 'Could not load the ReadStat reader.';
const detection = 'Data detected on your clipboard';
const overlay = 'Drop your files here!';
const checked = '☑  First row contains headers';
const unchecked = '☐  First row contains headers';
const hash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const fixture = (name) => readFileSync(join(root, 'tests/fixtures/readstat', name));
const raw = (headers, types, rows) => ({ headers, types, rows });
const orders = raw(
  ['id', 'name', 'age'],
  ['BIGINT', 'VARCHAR', 'BIGINT'],
  [
    ['1', 'John', '30'],
    ['2', 'Jane', '25'],
  ],
);
const sales = raw(
  ['name', 'age'],
  ['VARCHAR', 'BIGINT'],
  [
    ['John', '25'],
    ['Jane', '30'],
  ],
);
const dta = raw(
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

// Independent, deliberately narrow SPSS system-file reader for the committed
// three-column pair. Decode the original dictionary and the records without
// calling the native ReadStat adapter, DuckDB or a reader built from ReadStat.
export function spssReference(data, compressed) {
  const word = (p) => data.readInt32LE(p);
  const wide = (p) => Number(data.readBigUInt64LE(p));
  const valid = (ok) => check(ok, 'Unexpected SPSS fixture structure');
  valid(data.toString('ascii', 0, 4) === (compressed ? '$FL3' : '$FL2'));
  valid(word(64) === 2 && word(68) === 3 && word(72) === (compressed ? 2 : 0) && word(80) === 3);
  const bias = data.readDoubleLE(84);
  const headers = [],
    types = [];
  let offset = 176;
  for (let i = 0; i < word(68); i++, offset += 32) {
    valid(word(offset) === 2 && word(offset + 8) === 0 && word(offset + 12) === 0);
    const width = word(offset + 4);
    valid(width === (i === 0 ? 5 : 0));
    headers.push(
      data
        .toString('ascii', offset + 24, offset + 32)
        .trimEnd()
        .toLowerCase(),
    );
    types.push(width ? 'VARCHAR' : 'DOUBLE');
  }
  while (word(offset) === 7) {
    const size = word(offset + 8),
      count = word(offset + 12);
    valid(size > 0 && count >= 0 && size * count <= data.length - offset - 16);
    offset += 16 + size * count;
  }
  valid(word(offset) === 999);
  offset += 8;
  let cells = data.subarray(offset);
  if (compressed) {
    const end = wide(offset + 8);
    valid(wide(offset) === offset && end > offset + 24 && end + wide(offset + 16) === data.length);
    cells = inflateSync(data.subarray(offset + 24, end), { maxOutputLength: 1024 });
  }
  let pos = 0;
  const rows = [];
  for (let r = 0; r < word(80); r++) {
    const controls = compressed ? cells.subarray(pos, (pos += 8)) : null;
    if (controls)
      valid(
        controls[3] === (r === word(80) - 1 ? 252 : 0) && controls.subarray(4).every((n) => !n),
      );
    rows.push(
      types.map((type, i) => {
        const code = controls?.[i] ?? 253;
        if (code === 255) return null;
        if (code === 253) {
          const block = cells.subarray(pos, (pos += 8));
          valid(block.length === 8);
          if (type === 'VARCHAR') return block.toString('utf8').trimEnd();
          const v = block.readDoubleLE(0);
          return Number.isInteger(v) ? v.toFixed(1) : String(v);
        }
        valid(code >= 1 && code <= 251 && type === 'DOUBLE');
        return (code - bias).toFixed(1);
      }),
    );
  }
  valid(pos === cells.length);
  return raw(headers, types, rows);
}

function expectedPaste(plan) {
  if (plan.format === 'JSON')
    return raw(
      ['id', 'name', 'department'],
      ['BIGINT', 'VARCHAR', 'VARCHAR'],
      people.map(({ id, name, department }) => [String(id), name, department]),
    );
  if (plan.headers === false)
    return raw(['column0', 'column1', 'column2'], orders.types, [
      ...orders.rows,
      ['3', 'Mike', '35'],
    ]);
  return orders;
}

function display(value, type) {
  if (value === null) return 'NULL';
  if (type === 'DOUBLE') return value.replace(/^(-?\d)(\d{3})\./, '$1,$2.');
  return value;
}

function validateGrid(event, expected, expect) {
  const { headers, types, rows } = expected;
  const view = event.view;
  expect(
    equal(raw(event.headers, event.types, event.rows), expected) && event.total === rows.length,
    'Saved schema, order, values or NULLs differ in ' + event.label,
  );
  const count = rows.length + (rows.length === 1 ? ' row' : ' rows');
  expect(
    view.grid.startsWith('Result grid. ' + count + '. ' + headers.length + ' columns.') &&
      view.footer.includes(count) &&
      view.controls.includes('Copy table') &&
      !view.controls.includes('Saved preview'),
    'Grid count or live controls differ in ' + event.label,
  );
  // A seven-column Stata result may clip the far edge. The persisted snapshot
  // above still checks all values and NULLs, including the hidden columns.
  const n = view.headers.length;
  expect(
    n >= Math.min(headers.length, 4) && n <= headers.length && view.rows.length === rows.length,
    'Incomplete grid viewport in ' + event.label,
  );
  for (const [c, column] of view.headers.entries()) {
    expect(
      column.title === headers[c] &&
        column.label === headers[c] + ', ' + types[c] + ', column ' + (c + 1) &&
        column.rect[2] >= 80 &&
        column.rect[3] === 42 &&
        column.rect[1] === view.rect[1],
      'Column ' + (c + 1) + ' heading differs',
    );
  }
  for (const [i, row] of view.rows.entries()) {
    expect(
      row.index === String(i + 1) &&
        row.cells.length === n &&
        row.rect[1] === view.rect[1] + 42 + i * 28,
      'Row index or geometry differs in ' + event.label,
    );
    for (const [c, cell] of row.cells.entries()) {
      const column = view.headers[c];
      const value = display(rows[i]?.[c], types[c]);
      const clipped =
        typeof value === 'string' &&
        cell.text.length > 2 &&
        cell.text.endsWith('…') &&
        value.startsWith(cell.text.slice(0, -1));
      expect(
        (cell.text === value || clipped) &&
          equal(cell.rect, [column?.rect[0], row.rect[1], column?.rect[2], 28]),
        'Visible cell ' + (i + 1) + ',' + (c + 1) + ' differs in ' + event.label,
      );
    }
  }
}

function checkInputs(plan, data) {
  const files = { ...plan.files };
  for (const name of plan.readers ?? []) files[name] = fixture(name);
  sameSet(new Set(Object.keys(data)), new Set(Object.keys(files)), 'Clipboard fixture names');
  for (const [name, contents] of Object.entries(files)) {
    const current = data[name];
    check(
      current.sha256 === sha256(contents) &&
        Number.isSafeInteger(current.inode) &&
        current.inode > 0 &&
        Number.isSafeInteger(current.device) &&
        current.device >= 0,
      'Wrong clipboard fixture ' + name,
    );
  }
}

function decode(bytes) {
  check(
    bytes.length > 32 &&
      bytes.readUInt32BE(16) > 0 &&
      bytes.readUInt32BE(16) <= 4096 &&
      bytes.readUInt32BE(20) > 0 &&
      bytes.readUInt32BE(20) <= 4096 &&
      bytes[24] === 8 &&
      [2, 6].includes(bytes[25]) &&
      bytes[28] === 0,
    'Invalid clipboard PNG',
  );
  return PNG.sync.read(bytes, { checkCRC: true });
}

function difference(a, b, x, y) {
  const i = (y * a.width + x) * 4;
  return Math.max(...[0, 1, 2].map((k) => Math.abs(a.data[i + k] - b.data[i + k])));
}

// Read the bars from the pasted chart independently of its query grid.
// Ignore antialiasing by measuring the longest solid blue column per bar.
function chartBars({ width, height, data }) {
  const bars = [];
  let current = 0;
  for (let x = 0; x < width; x += 4) {
    let blue = 0;
    for (let y = 0; y < height; y++) {
      const i = (y * width + x) * 4;
      if (data[i] === 0x49 && data[i + 1] === 0x57 && data[i + 2] === 0xc1 && data[i + 3] === 255)
        blue++;
    }
    if (!blue && current) {
      bars.push(current);
      current = 0;
    }
    current = Math.max(current, blue);
  }
  if (current) bars.push(current);
  return bars;
}

// These cases start with the default 14 pt editor and a fresh profile. At
// native scale the three hiragana have a 42 px advance on a 22 px line.
// Locate the two-pixel underline independently of the input method's menu.
function composition(before, editing, converting, cancelled, rect, row, expect) {
  const [x, y, width, height] = rect;
  const top = y + row * 22;
  check(
    rect.every(Number.isSafeInteger) &&
      x >= 0 &&
      y >= 0 &&
      width > 100 &&
      height >= 44 &&
      x + width <= before.width &&
      y + height <= before.height &&
      [editing, converting, cancelled].every(
        (frame) => frame.width === before.width && frame.height === before.height,
      ),
    'Invalid editor geometry or composition frame sizes',
  );
  // Starting composition also removes the occurrence highlight to the
  // left of the caret. Only a solid stroke in the original caret's color
  // can be the underline, even when the changed regions touch.
  const pixel = (frame, i, j) => frame.data.readUInt32BE(4 * (j * frame.width + i));
  function caretAt(frame, x, accent) {
    let stroke = 0;
    for (let j = top + 2; j < top + 20; j++) if (pixel(frame, x, j) === accent) stroke++;
    return stroke >= 16;
  }
  const mark = [];
  for (let i = x; i < x + width; i++) {
    const color = pixel(editing, i, top + 20);
    if (
      color === pixel(editing, i, top + 21) &&
      (mark.length ? color === pixel(editing, mark[0], top + 20) : caretAt(before, i, color)) &&
      difference(before, editing, i, top + 20) > 32 &&
      difference(before, editing, i, top + 21) > 32
    )
      mark.push(i);
  }
  const left = mark[0],
    right = mark.at(-1) + 1;
  if (!(
    mark.length >= 40 &&
    mark.length <= 44 &&
    right - left === mark.length &&
    right + 2 < x + width
  )) {
    expect(false, 'Missing or misplaced inline Japanese preedit underline');
    return { caret: NaN, top };
  }
  const accent = pixel(editing, left, top + 20);
  let ink = 0,
    leftover = 0;
  for (let j = top + 2; j < top + 20; j++)
    for (let i = left + 2; i < right; i++) if (difference(before, editing, i, j) > 32) ink++;
  for (let j = top; j < top + 22; j++)
    for (let i = left; i < right + 2; i++) if (difference(before, cancelled, i, j) > 20) leftover++;
  expect(
    caretAt(before, left, accent) && caretAt(editing, right, accent) && ink >= 65 && leftover === 0,
    'Inline Japanese text did not follow the caret or was not cancelled',
  );
  // Mozc moves the conversion caret back to the start with XIM and
  // leaves it at the end with text-input-v3. Measure the actual caret
  // in the conversion frame so a popup on the wrong edge cannot pass.
  const anchors = [left, right].filter((i) => caretAt(converting, i, accent));
  expect(anchors.length === 1, 'Missing or ambiguous Japanese conversion caret');
  return { caret: anchors[0], top };
}

// Ignore status-bar updates when locating the floating conversion panel.
// Its continuous block of changed pixels is distinct from the thin inline
// composition underline and the caret above it.
function panel(before, after, rect) {
  const [x, y, w] = rect;
  let left = Infinity,
    top = Infinity,
    right = 0,
    bottom = 0,
    count = 0;
  for (let j = y; j < Math.min(y + 445, before.height); j++) {
    let start = Infinity,
      end = 0,
      changed = 0;
    for (let i = x; i < Math.min(x + w, before.width); i++) {
      if (difference(before, after, i, j) < 32) continue;
      start = Math.min(start, i);
      end = i;
      changed++;
    }
    if (changed < 70) continue;
    left = Math.min(start, left);
    right = Math.max(end, right);
    top = Math.min(j, top);
    bottom = j;
    count += changed;
  }
  return { left, top, width: right - left, height: bottom - top, count };
}

// Cosine similarity is independent of theme and antialiasing contrast. Allow
// a small translation for pixel snapping and differing glyph bearings. The
// normalization includes all ink, including that outside the overlap.
export function glyphScore(ink, w, h, { width, height, pixels }) {
  check(
    [w, h, width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 72) &&
      ink.length === w * h &&
      typeof pixels === 'string' &&
      pixels.length === width * height * 2 &&
      /^[0-9a-f]+$/.test(pixels),
    'Invalid reference glyph',
  );
  const mask = Buffer.from(pixels, 'hex');
  const energy = (p) => p.reduce((s, v) => s + v * v, 0);
  const norm = Math.sqrt(energy(ink) * energy(mask));
  if (!norm) return 0;
  let best = 0;
  for (let dy = -3; dy <= 3; dy++) {
    const y0 = Math.floor((h - height) / 2) + dy;
    for (let dx = -3; dx <= 3; dx++) {
      const x0 = Math.floor((w - width) / 2) + dx;
      let dot = 0;
      for (let y = Math.max(0, -y0); y < Math.min(height, h - y0); y++)
        for (let x = Math.max(0, -x0); x < Math.min(width, w - x0); x++)
          dot += ink[(y + y0) * w + x + x0] * mask[y * width + x];
      best = Math.max(dot, best);
    }
  }
  return best / norm;
}

function checkStroke(a, b, step, scale, expect) {
  const { start, end, cluster, reference } = step;
  const [x0, y0] = start,
    [x1, y1] = end;
  check(
    equal([a.width, a.height], [b.width, b.height]) &&
      [x0, y0, x1, y1].every(Number.isSafeInteger) &&
      Math.min(x0, x1) > 0 &&
      Math.max(x0, x1) < a.width &&
      Math.min(y0, y1) > 0 &&
      Math.max(y0, y1) < a.height,
    'Caret outside captured surface',
  );
  const s = scale / 100;
  const width = Math.abs(x0 - x1);
  expect(Math.abs(y0 - y1) < 4 * s && width >= 3 * s && width <= 34 * s, 'Invalid cluster advance');
  for (const [x, y] of [start, end]) {
    let changed = 0;
    for (
      let j = Math.max(0, y - Math.round(12 * s));
      j < Math.min(a.height, y + Math.round(12 * s));
      j++
    ) {
      if (difference(a, b, x, j) > 22) changed++;
    }
    expect(changed >= 10 * s, 'Pointer missed a measured caret');
  }
  // Exclude the blink/caret by intersecting the ink in both frames. Compare
  // with independent Pillow layout of the actual grapheme and the same
  // face's missing-glyph box. A visible rectangle alone proves very little.
  const family = cluster.includes('\u200d')
    ? ['Noto Emoji']
    : cluster === 'ל'
      ? ['Noto Sans Hebrew']
      : ['中', '日', '한'].includes(cluster)
        ? ['Noto Sans Mono CJK JP', 'Noto Sans CJK JP', 'Noto Sans CJK SC']
        : [
            'JetBrains Mono',
            'JetBrainsMono NF',
            'JetBrainsMono Nerd Font',
            'Noto Sans Mono',
            'DejaVu Sans Mono',
          ];
  check(family.includes(reference.family), 'Wrong reference face for ' + cluster);
  const row = Math.round(10 * s),
    center = x0 < x1 ? y0 : y1;
  check(
    width > 1 && width <= 34 * s && center - row >= 0 && center + row <= a.height,
    'Invalid glyph capture geometry',
  );
  const luma = (p, i) => Math.round(0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2]);
  const colors = new Uint32Array(256);
  const samples = [];
  for (let y = center - row; y < center + row; y++)
    for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) {
      const i = 4 * (y * a.width + x);
      colors[luma(a.data, i)]++;
      if (x !== x0 && x !== x1) samples.push(i);
    }
  const bg = colors.indexOf(Math.max(...colors));
  const ink = samples.map((i) =>
    Math.min(Math.abs(luma(a.data, i) - bg), Math.abs(luma(b.data, i) - bg)),
  );
  const score = (mask) => glyphScore(ink, width - 1, row * 2, mask);
  const match = score(reference.glyph),
    missing = score(reference.missing);
  expect(
    match >= 0.62 && match > missing + 0.12 && ink.some((v) => v >= 32),
    'Missing or incorrect glyph for ' + cluster + ' at ' + scale + '%',
  );
  return width;
}

function verifyEnvelope(id, events, platform, binary, artifacts) {
  const plan = plans[id];
  const names = new Set();
  let ns = 0;
  let host;
  for (const event of events) {
    check(
      Number.isSafeInteger(event.ns) && event.ns > ns,
      'Out-of-order installed clipboard trace ' + id,
    );
    ns = event.ns;
    if (event.event === 'launch') {
      check(
        event.binary === binary &&
          event.display === platform.slice(6) &&
          /^Linux \S/.test(event.os) &&
          event.arch === 'x86_64' &&
          typeof event.cpu === 'string' &&
          event.cpu.trim() &&
          event.driver === 'libvulkan_lvp.so' &&
          Number.isSafeInteger(event.pid) &&
          event.pid > 1 &&
          event.lock === true &&
          hash(event.owner) &&
          event.seed === seed &&
          equal(event.routes, []) &&
          event.root.startsWith('/') &&
          event.root.endsWith('/' + event.display + '-clipboard/' + id),
        'Wrong installed clipboard launch ' + id,
      );
      checkInputs(plan, event.inputs);
      const actual = installedHost(event, event, platform);
      host ??= actual;
      check(equal(host, actual), 'Mixed devices within ' + id);
    }
    if (event.event === 'frame' || event.event === 'interrupted' || event.event === 'image') {
      const bytes = artifacts.get(event.name);
      check(
        !names.has(event.name) &&
          /^[a-z0-9-]+\.png$/.test(event.name) &&
          bytes &&
          sha256(bytes) === event.sha256 &&
          bytes.length > 33 &&
          bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
        'Invalid or reused clipboard capture ' + event.name,
      );
      names.add(event.name);
    }
  }
  sameSet(new Set(artifacts.keys()), names, 'Clipboard artifacts');
  check(names.has('frame.png'), 'Missing clipboard frame ' + id);
  return host;
}

export function verifyClipboardTrace(id, events, platform, binary, artifacts) {
  check(
    clipboardIds.includes(id) && ['linux-x11', 'linux-wayland'].includes(platform) && hash(binary),
    'Unknown clipboard case or binary',
  );
  const plan = plans[id];
  const host = verifyEnvelope(id, events, platform, binary, artifacts);
  if (events.at(-1)?.event === 'interrupted') {
    const reason = events.at(-1).reason;
    check(typeof reason === 'string' && reason.trim(), 'Unexplained clipboard interruption');
    return { host, result: { status: 'failed', reason: 'Interrupted ' + id + ' | ' + reason } };
  }
  const failures = [],
    observations = [],
    effects = [];
  function expect(condition, detail) {
    if (!condition) failures.push(detail);
  }
  let index = 0;
  function take(kind) {
    const entry = events[index++];
    check(entry?.event === kind, 'Expected ' + kind + ' at clipboard step ' + index + ' of ' + id);
    return entry;
  }
  const click = (label) =>
    check(take('click').target === label, 'Wrong clipboard control ' + label);
  const frame = (name = 'frame.png') =>
    check(take('frame').name === name, 'Wrong clipboard frame ' + name);
  const edit = (field, text) => {
    const entry = take('edit');
    check(entry.field === field && entry.text === text, 'Wrong clipboard input for ' + field);
  };
  let installed;
  let activeSources = [];
  function state(event) {
    const s = event.state;
    const sources = s.sources.map(({ path, alias, folder }) => [path, alias, folder]).sort();
    const expected = activeSources
      .map(([name, alias]) => [
        join(installed.root, name),
        alias,
        name.includes('/') ? join(installed.root, name.split('/')[0]) : '',
      ])
      .sort();
    expect(
      equal(sources, expected) &&
        equal(s.folders, [...new Set(expected.map((s) => s[2]).filter(Boolean))]),
      'Unexpected alias, path or parent after ' + event.event,
    );
    expect(equal(s.stage, []), 'Leaked clipboard staging file after ' + event.event);
    return s;
  }
  function launch(fault = false) {
    const last = installed;
    installed = take('launch');
    check(
      installed.fault === fault &&
        installed.withheld === Number(fault) &&
        equal(installed.files, [fault ? 'sample.dta' : 'Start.sql']),
      'Wrong reader or startup arguments',
    );
    if (last)
      check(
        installed.pid !== last.pid &&
          equal(installed.inputs, last.inputs) &&
          installed.root === last.root,
        'Expected a fresh process on the original inputs',
      );
    state(installed);
  }
  function quit() {
    const entry = take('quit');
    check(
      entry.pid === installed.pid && entry.driver === installed.driver && entry.seed === seed,
      'Wrong installed process exit',
    );
    expect(
      entry.exit === 0 &&
        !entry.lock &&
        !entry.owner &&
        hash(entry.workspace) &&
        (installed.fault ? entry.database === null : hash(entry.database)),
      'Unclean workspace or partial database',
    );
    expect(equal(entry.inputs, installed.inputs), 'Input modified or replaced');
    state(entry);
  }
  function grid(label, expected, name) {
    const entry = take('grid');
    check(
      entry.label === label && Number.isSafeInteger(entry.tab) && entry.tab > 0,
      'Missing clipboard grid for ' + label,
    );
    expect(
      entry.kind === (label === 'query' ? 'script' : 'file') && (!name || entry.name === name),
      'Unexpected result tab ' + entry.name,
    );
    validateGrid(entry, expected, expect);
    state(entry);
    return entry;
  }
  function query(sql, expected) {
    click('Create new query');
    edit('SQL editor', sql);
    click('Run all');
    return grid('query', expected);
  }
  function objects(name) {
    query(
      catalog,
      raw(['objects', 'names'], ['BIGINT', 'VARCHAR'], [[name ? '1' : '0', name ?? '(none)']]),
    );
  }
  function wizard() {
    click('Add data source');
    const entry = take('wizard');
    const controls = entry.labels;
    expect(
      [
        'Add data source',
        'Import from clipboard',
        'Check clipboard',
        'Paste CSV',
        'Paste TSV',
        'Paste JSON',
      ].every((n) => controls.includes(n)) &&
        !controls.some(
          (n) =>
            n === detection ||
            n === access ||
            n.includes('John') ||
            n.includes('Alice') ||
            n.startsWith('Preview of '),
        ),
      'Wizard exposed data, claimed denial or omitted the explicit clipboard choice',
    );
    state(entry);
  }
  function paste() {
    check(take('offered').sha256 === sha256(plan.text), 'Wrong desktop clipboard input');
    wizard();
    click('Check clipboard');
    const detected = take('detected');
    expect(
      detected.labels.includes(detection) && !detected.labels.includes('Check clipboard'),
      'Missing user-approved detection',
    );
    state(detected);
    click('Paste ' + plan.format);
    const preview = take('preview');
    check(
      preview.clipboard === sha256('replaced,clipboard\n0,different'),
      'Clipboard replacement was not exercised',
    );
    const count =
      'Preview of ' + Buffer.byteLength(plan.text) + ' bytes. Import uses the complete text.';
    const dialog = 'Import ' + plan.format + ' from clipboard';
    const controls = preview.labels;
    const first = controls.indexOf(plan.text.split('\n')[0]);
    expect(
      [dialog, count, 'Import', 'Table name'].every((label) => controls.includes(label)) &&
        first >= 0 &&
        equal(controls.slice(first, first + plan.text.split('\n').length), plan.text.split('\n')),
      'Preview does not match the originally approved bytes',
    );
    expect(
      controls.includes(checked) === (plan.headers !== null) && !controls.includes(unchecked),
      'Wrong initial header choice',
    );
    edit('Table name', plan.name);
    if (plan.headers === false) click(checked);
    const ready = take('ready');
    expect(
      ready.labels.includes(checked) === (plan.headers === true) &&
        ready.labels.includes(unchecked) === (plan.headers === false),
      'Wrong final header choice',
    );
    state(ready);
    frame('preview.png');
    click('Import');
    const created = take('created');
    expect(
      created.message === "Table '" + plan.name + "' has been created successfully" &&
        created.labels.includes(created.message) &&
        !created.labels.includes(dialog) &&
        !created.labels.includes('Table name'),
      'Success notification or modal dismissal missing',
    );
    const expected = expectedPaste(plan);
    const table = grid('created', expected, plan.name);
    frame();
    const result = query('SELECT * FROM pondpilot.main.' + plan.name + ' ORDER BY 1', expected);
    expect(table.tab !== result.tab, 'Result was not queried independently');
    objects(plan.name);
    observations.push(
      'Approved ' +
        Buffer.byteLength(plan.text) +
        ' bytes, kept preview after clipboard changed, ' +
        created.message,
    );
    effects.push(
      expected.rows.length +
        ' queried rows in ' +
        expected.headers.join(', ') +
        ', exactly one table, no staging files',
    );
  }
  function permission() {
    wizard();
    frame('before.png');
    const before = take('before');
    check(
      before.pid > 1 &&
        before.pid !== installed.pid &&
        (plan.denied ? before.mode === 0 : (before.mode & 256) !== 0),
      'Invalid external clipboard provider permissions',
    );
    expect(equal(before.audit, ['owned']), 'Clipboard was read before approval');
    click('Check clipboard');
    const checked = take('checked'),
      sent = 'sent ' + sha256(plan.text);
    state(checked);
    const audit = checked.audit;
    expect(
      audit[0] === 'owned' &&
        audit.length > 1 &&
        audit.slice(1).every((event) => event === (plan.denied ? 'refused 13' : sent)),
      'Missing OS EACCES or approved provider transfer',
    );
    expect(
      checked.labels.includes(plan.denied ? access : detection) &&
        !checked.labels.includes(plan.denied ? detection : access) &&
        !checked.labels.includes('Check clipboard') &&
        checked.labels.includes('Try again') === plan.denied &&
        !checked.labels.some((n) => n.includes('John') || n.startsWith('Preview of ')),
      'Incorrect access guidance or exposed content',
    );
    frame();
    if (plan.denied) {
      const action = take('click').target;
      expect(action === 'Try again', 'Denied clipboard did not offer a retry');
      const retry = take('retry');
      expect(
        retry.mode === 384 &&
          equal(retry.audit.slice(0, audit.length), audit) &&
          retry.audit.length > audit.length &&
          retry.audit.slice(audit.length).every((event) => event === sent) &&
          retry.labels.includes(detection) &&
          !retry.labels.some(
            (n) =>
              n === access ||
              n === 'Try again' ||
              n === 'Check clipboard' ||
              n.includes('John') ||
              n.startsWith('Preview of '),
          ),
        'Permission recovery failed',
      );
    }
    const closed = take('closed');
    expect(
      closed.retained === false &&
        closed.labels.includes('SQL editor') &&
        !closed.labels.some(
          (n) =>
            n === detection ||
            n === access ||
            n.includes('John') ||
            n === 'Try again' ||
            n === 'Check clipboard' ||
            n.startsWith('Preview of '),
        ),
      'Clipboard text retained after dismissal',
    );
    state(closed);
    objects();
    observations.push(
      plan.denied
        ? 'Provider received OS EACCES, desktop guidance shown, retry succeeded after permission restored'
        : 'No conversions on open, Check clipboard authorized a real transfer',
    );
    effects.push('No preview disclosure, staging file, alias or table after dismissal');
  }
  function drag(name, cancel) {
    const source = take('source'),
      key = name ? 'file' : 'text',
      row = source.row;
    check(
      source.pid > 1 &&
        source.pid !== installed.pid &&
        row.widget === (name ? 'FileChooserWidget' : 'EventBox') &&
        row.file === name &&
        row.directory === (name === 'test-folder') &&
        equal(source.start, [source.origin[0] + row.x, source.origin[1] + row.y]) &&
        source.target[0] < source.origin[0] &&
        source.target[1] < source.origin[1],
      'Missing independent GTK drag source',
    );
    state(source);
    const entry = take('enter');
    check(
      equal(entry.begin.targets, [name ? 'text/uri-list' : 'text/plain']),
      'Wrong native drag offer',
    );
    state(entry);
    expect(
      equal(entry.pressed, { event: 'pressed', button: 1 }),
      'Missing primary button press on GTK drag source',
    );
    expect(
      source.overlay === false && entry.labels.includes(overlay) === Boolean(name),
      'Drag overlay ignores file MIME type',
    );
    frame(key + '-enter.png');
    if (cancel) {
      const leave = take('leave');
      expect(!leave.labels.includes(overlay), 'Overlay remained after drag leave');
      state(leave);
      frame(key + '-leave.png');
    }
    const release = take('release');
    expect(release.overlay === false, 'Overlay remained after release');
    if (cancel) {
      // Wayland may retain the last negotiated COPY action after cancellation.
      // GTK's failure signal and zero conversions determine the outcome.
      expect(
        ['no-target', 'error', 'user-cancelled'].includes(release.failed?.why) &&
          !release.transfers.length,
        'Cancelled drag still transferred data',
      );
    } else {
      const uri = pathToFileURL(join(installed.root, name)).href;
      expect(
        release.end.action === 2 &&
          !release.failed &&
          release.transfers.length === 1 &&
          release.transfers[0].target === 'text/uri-list' &&
          equal(release.transfers[0].uris, [uri]),
        'Drag failed or wrong URI received',
      );
    }
  }
  function drops() {
    if (plan.kind === 'cancel') {
      drag(null, true);
      drag('test-data.csv', true);
      objects();
      observations.push(
        'GTK plain-text and file drags entered and left, overlay only on file entry',
      );
      effects.push('Neither cancelled drag transferred data or created a catalog entry');
    } else if (plan.kind === 'drop') {
      drag('test-data.csv', false);
      activeSources = [['test-data.csv', 'test-data']];
      const tree = take('tree');
      state(tree);
      expect(
        tree.labels.includes('Toggle columns for test-data'),
        'Dropped CSV missing from explorer',
      );
      click('Actions for test-data');
      click('Open in tab');
      grid('test-data.csv', sales, 'test-data');
      observations.push('Opened test-data from the file explorer after a real GTK drop');
      effects.push('One unchanged CSV source, John 25 and Jane 30');
    } else {
      drag('test-folder', false);
      activeSources = [
        ['test-folder/products.csv', 'products'],
        ['test-folder/users.json', 'users'],
      ];
      const node = 'Folder ' + join(installed.root, 'test-folder');
      if (events[index]?.event === 'click') click('⌄   test-folder');
      const closed = take('collapsed');
      state(closed);
      click('›   test-folder');
      const open = take('tree');
      state(open);
      expect(
        closed.label === '›   test-folder' &&
          closed.expanded === false &&
          open.label === '⌄   test-folder' &&
          open.expanded === true &&
          [closed, open].every((e) => e.description === node && e.labels.includes(e.label)) &&
          ['products', 'users'].every(
            (n) =>
              !closed.labels.includes('Toggle columns for ' + n) &&
              open.labels.includes('Toggle columns for ' + n),
          ),
        'Incorrect children after expanding dropped directory',
      );
      observations.push('Dropped test-folder through GTK and expanded it in Local Files');
      effects.push('Two unchanged sources under their original parent, products and users');
    }
    frame();
  }
  function path(name) {
    click('Add data source');
    click('Open by path');
    edit('File or folder path', join(installed.root, name));
    click('Open');
  }
  function read(name, alias, expected) {
    path(name);
    activeSources.push([name, alias]);
    grid(name, expected, alias);
  }
  function readstat() {
    const zsav = spssReference(fixture('sample.zsav'), true);
    const sav = spssReference(fixture('sample.sav'), false);
    check(equal(zsav, sav), 'SPSS fixture pair no longer matches');
    read('sample.zsav', 'sample', zsav);
    frame('compressed.png');
    read('sample.sav', 'sample_1', sav);
    frame();
    observations.push(
      'Opened packaged ZSAV and SAV offline, independently decoded both SPSS dictionaries and data records',
    );
    effects.push(
      'All ordered rows, NULLs and types agree, both input identities and hashes unchanged',
    );
  }
  function unavailable() {
    const reference = take('reference');
    check(
      reference.version.startsWith('v2.0.1 ') &&
        Number.isSafeInteger(reference.exit) &&
        reference.exit > 0 &&
        reference.command ===
          "SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; LOAD './missing/read_stat.duckdb_extension'" &&
        reference.error.includes('read_stat.duckdb_extension" not found'),
      'Missing offline DuckDB reference failure',
    );
    expect(take('startup').error === failure, 'Unavailable native reader not identified');
    path('sample.dta');
    frame('failure.png');
    const rejected = take('rejected');
    const after = state(rejected);
    expect(
      equal(after.tabs, installed.state.tabs) &&
        rejected.labels.includes(failure) &&
        !rejected.labels.includes('Toggle columns for sample') &&
        !rejected.labels.includes('Copy table'),
      'Failed DTA import exposed a result or hid the reader failure',
    );
    quit();
    const fresh = take('reinstall');
    check(
      fresh.removed === true && fresh.binary === binary && fresh.database === null,
      'Required clean reinstall not observed',
    );
    launch();
    objects();
    read('sample.dta', 'sample', dta);
    frame();
    read('valid.csv', 'valid', orders);
    frame('csv.png');
    observations.push(
      'Offline DuckDB extension startup failed, native registration failed without its reader callback and identified ReadStat',
    );
    effects.push(
      'No partial alias or table, fresh install read five Stata rows and two CSV rows from unchanged files',
    );
  }
  function roundtrip() {
    const text = plan.text;
    const receive = take('receive');
    check(
      receive.peer > 1 &&
        receive.peer !== installed.pid &&
        receive.editor === 'GtkTextView' &&
        receive.copy === 'ctrl+c' &&
        receive.paste === 'ctrl+v',
      'Missing independent editor clipboard transfer',
    );
    expect(
      receive.source === text &&
        receive.clipboard === text &&
        receive.editorText === text &&
        receive.after === text,
      'External editor to PondPilot changed Unicode or multiline content',
    );
    frame('editor.png');
    const send = take('send');
    check(
      send.editor === 'GtkTextView' && send.keys.join(' ') === 'Home ctrl+a ctrl+c',
      'Missing text selection and copy',
    );
    expect(
      send.before === 'Waiting for explicit copy' &&
        send.selected === send.before &&
        send.clipboard === text &&
        send.pasted === text &&
        send.after === text,
      'Explicit copy round-trip or unchanged selection clipboard failed',
    );
    query(
      plan.sql,
      raw(
        ['x', 'y'],
        ['VARCHAR', 'INTEGER'],
        [
          ['A', '10'],
          ['B', '2'],
          ['C', '20'],
        ],
      ),
    );
    click('Chart');
    const plot = take('chart');
    expect(
      plot.label === 'Bar chart, 3 points. Use arrow keys to inspect values.' &&
        plot.before === 'Waiting for explicit image copy' &&
        plot.after === plot.before,
      'No live chart or clipboard changed on chart open',
    );
    frame('chart.png');
    click('Copy PNG');
    const image = take('image');
    check(
      image.name === 'copied.png' && image.viewer === 'GtkImage',
      'External image viewer missing',
    );
    const bytes = artifacts.get(image.name);
    const decoded = decode(bytes);
    const heights = chartBars(decoded);
    expect(
      heights.length === 3 &&
        heights[2] >= 100 &&
        [10, 2, 20].every((n, i) => Math.abs(heights[i] - (heights[2] * n) / 20) < 3),
      'Pasted bars differ from the query values 10, 2 and 20',
    );
    expect(
      image.notice === 'PNG copied' &&
        image.targets.includes('image/png') &&
        decoded.width === 2 * plot.rect[2] &&
        decoded.height === 2 * plot.rect[3] &&
        decoded.width === image.width &&
        decoded.height === image.height &&
        sha256(decoded.data) === image.pixels,
      'Desktop image paste does not match the chart or exported PNG',
    );
    frame();
    observations.push(
      'Real GTK text editor exchanged ' +
        Buffer.byteLength(text) +
        ' UTF-8 bytes, image viewer pasted ' +
        decoded.width +
        '×' +
        decoded.height +
        ' chart',
    );
    effects.push(
      'Unchanged clipboard through navigation and selection, exact Unicode and RGBA round-trips',
    );
  }
  function ime() {
    const text = plan.text;
    edit('SQL editor', text);
    const engine = take('engine');
    check(
      engine.name === 'mozc' &&
        engine.pid > 1 &&
        engine.pid !== installed.pid &&
        [
          'fcitx5-mozc.so',
          'libclassicui.so',
          platform === 'linux-x11' ? 'libxim.so' : 'libwaylandim.so',
        ].every((k) => engine.modules.includes(k)),
      'Expected a real Japanese input engine and desktop frontend',
    );
    const positions = [];
    for (let i = 0; i < 2; i++) {
      const pos = take('position');
      check(equal(pos.keys, i ? ['ctrl+End'] : ['ctrl+Home', 'End']), 'Wrong IME caret action');
      const caret = i ? [...text].length : [...text.split('\n')[0]].length;
      expect(
        pos.editor.text === text && pos.editor.caret === caret && !pos.editor.selection,
        'Wrong IME caret offset',
      );
      frame('before-' + i + '.png');
      const preedit = take('preedit');
      frame('preedit-' + i + '.png');
      frame('candidates-' + i + '.png');
      const candidate = take('candidate');
      const cancel = take('cancel');
      frame('cancel-' + i + '.png');
      check(
        preedit.keys.join('') === 'nihonn' &&
          equal(candidate.keys, ['space', 'space']) &&
          equal(cancel.keys, ['Escape', 'Escape', 'Escape']),
        'Missing compose, conversion or cancellation',
      );
      for (const stage of [preedit, candidate, cancel])
        expect(
          stage.editor.text === text && !stage.editor.selection && stage.editor.caret === caret,
          'Preedit mutated the SQL buffer',
        );
      const before = decode(artifacts.get('before-' + i + '.png'));
      const converting = decode(artifacts.get('candidates-' + i + '.png'));
      const cancelled = decode(artifacts.get('cancel-' + i + '.png'));
      const inline = composition(
        before,
        decode(artifacts.get('preedit-' + i + '.png')),
        converting,
        cancelled,
        pos.rect,
        i,
        expect,
      );
      const shown = panel(before, converting, pos.rect);
      const dismissed = panel(before, cancelled, pos.rect);
      expect(
        shown.count >= 4000 &&
          shown.width >= 70 &&
          shown.height >= 40 &&
          Math.abs(shown.left - inline.caret) <= 6 &&
          shown.top >= inline.top + 22 &&
          shown.top <= inline.top + 38 &&
          dismissed.count < shown.count / 5,
        'Japanese conversion window missing or not dismissed',
      );
      positions.push(shown);
    }
    expect(
      positions[0].left > positions[1].left + 80 && positions[1].top > positions[0].top + 12,
      'Candidate window did not move with the caret',
    );
    const commit = take('commit');
    check(equal(commit.keys, ['k', 'a', 'n', 'a', 'Return']), 'Wrong IME commit action');
    expect(
      commit.editor.text === text + 'かな' && commit.editor.caret === [...(text + 'かな')].length,
      'Japanese sequence did not commit exactly once',
    );
    frame();
    const undo = take('undo');
    expect(
      equal(undo.keys, ['ctrl+z']) && undo.editor.text === text,
      'Undo failed to restore pre-composition SQL',
    );
    click('Create new query');
    expect(take('other').editor.text === '', 'Composition leaked into another editor');
    click('Start');
    expect(
      take('return').editor.text === text,
      'Returning to the original tab changed the cancelled composition',
    );
    observations.push(
      'Mozc conversion window followed two shaped carets, Escape preserved the buffer, Enter committed かな once',
    );
    effects.push('Single undo restored the original SQL, second tab stayed empty');
  }
  function shaping() {
    const text = plan.text,
      widths = new Map();
    const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
    for (const scale of plan.scales) {
      const setting = take('scale');
      check(
        setting.percent === scale &&
          (platform === 'linux-x11'
            ? setting.measured.includes('Xft.dpi: ' + (96 * scale) / 100)
            : setting.measured === scale / 100),
        'Wrong desktop display scale',
      );
      launch();
      edit('SQL editor', text);
      for (const [index, cluster] of plan.clusters.entries()) {
        const a = 'start-' + scale + '-' + index + '.png',
          b = 'end-' + scale + '-' + index + '.png';
        frame(a);
        frame(b);
        const step = take('cluster');
        const prefix = text.slice(0, text.indexOf(cluster));
        check(
          step.cluster === cluster && step.steps === [...segmenter.segment(prefix)].length,
          'Wrong shaped SQL input',
        );
        const left = [...prefix].length,
          right = left + [...cluster].length;
        const span = checkStroke(
          decode(artifacts.get(a)),
          decode(artifacts.get(b)),
          step,
          scale,
          expect,
        );
        if (scale === 100) widths.set(cluster, span);
        else
          expect(
            Math.abs(span - (widths.get(cluster) * scale) / 100) <= 4,
            'Inconsistent scaled advance for ' + cluster,
          );
        expect(
          step.start[0] > step.end[0] === (cluster === 'ל'),
          'Bidirectional caret order differs',
        );
        for (const state of [step.before, step.clicked, step.back])
          expect(
            state.text === text && state.caret === left && !state.selection,
            'Pointer or left arrow split ' + cluster,
          );
        for (const state of [step.after, step.forward])
          expect(
            state.text === text && state.caret === right && !state.selection,
            'Right arrow split ' + cluster,
          );
        expect(
          step.dragged.text === text &&
            equal(step.dragged.selection, [left, right]) &&
            step.dragged.copied === cluster,
          'Pointer selection split ' + cluster,
        );
      }
      const result = take('roundtrip');
      expect(
        result.editor.text === text &&
          equal(result.editor.selection, [0, [...text].length]) &&
          result.editor.copied === text &&
          result.pasted === text,
        'Code points changed during desktop round-trip',
      );
      frame(scale === 200 ? 'frame.png' : 'scale-' + scale + '.png');
      quit();
    }
    observations.push(
      'Compared seven painted graphemes to reference and missing glyphs at 100%, 150% and 200%',
    );
    effects.push(
      'Arrow stops, pointer hits and GTK clipboard round-trips matched the original Unicode scalars',
    );
  }
  if (plan.kind === 'shaping') shaping();
  else {
    launch(plan.kind === 'unavailable');
    if (plan.kind === 'paste') paste();
    else if (plan.kind === 'permission') permission();
    else if (plan.kind === 'readstat') readstat();
    else if (plan.kind === 'unavailable') unavailable();
    else if (plan.kind === 'roundtrip') roundtrip();
    else if (plan.kind === 'ime') ime();
    else drops();
    quit();
  }
  check(index === events.length, 'Unexpected clipboard events after exit');
  return {
    host,
    result: failures.length
      ? { status: 'failed', reason: [...new Set(failures)].join(' | ') }
      : { status: 'passed', observed: observations.join(' | '), effects: effects.join(' | ') },
  };
}

export function clipboardResults(dir, platform, binary, ids = clipboardIds) {
  clipboardInputs(ids);
  const root = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(root)), new Set(ids), 'Installed clipboard case folders');
  const cases = [];
  let host, run, archive;
  for (const id of ids) {
    const folder = join(root, id);
    const [header, ...events] = file(folder, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    run ??= header.run;
    archive ??= header.packageSha256;
    check(
      header.id === id &&
        header.platform === platform &&
        header.installedSha256 === binary &&
        header.revision &&
        header.run === run &&
        run &&
        header.packageSha256 === archive &&
        hash(archive),
      'Mismatched clipboard trace ' + id,
    );
    const artifacts = new Map(
      readdirSync(folder)
        .filter((n) => n !== 'input.log')
        .map((n) => [n, file(folder, n)]),
    );
    const actual = verifyClipboardTrace(id, events, platform, binary, artifacts);
    if (actual.host) {
      host ??= actual.host;
      check(equal(actual.host, host), 'Mixed installed clipboard hosts');
    }
    cases.push(actual.result);
  }
  check(host, 'No installed clipboard process on ' + platform);
  return { host, cases };
}
