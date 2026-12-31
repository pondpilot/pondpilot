import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { provenanceFixture } from './provenance-fixture.mjs';
import { readersIds, readersInputs, verifyReadersTrace } from './readers-installed.mjs';
import { sha256 } from './source.mjs';

const binary = sha256('test build');
const platform = 'linux-x11';
const id = 'library-probe.json';
const cwd = '/private/x11-readers';
const sql = 'SELECT * FROM "pondpilot"."main"."numbers" ORDER BY 1';

// Independent observations for rejection tests. Only the installed desktop
// records real evidence and supplies the two process IDs.
function trace() {
  const header = { id, platform, installedSha256: binary, packageSha256: sha256('archive') };
  const artifacts = new Map();
  const events = [];
  const inputs = { 'numbers.json': sha256('[{"number":7},{"number":8}]'), 'json.sql': sha256(sql) };
  for (const record of provenanceFixture('json', binary)) {
    const {
      number: n,
      launches: [{ pid }],
    } = record;
    const name = n === 1 ? 'frame.png' : 'grid-2-0.png';
    const bytes = Buffer.from(name);
    artifacts.set(name, bytes);
    events.push(
      {
        event: 'launch',
        pid,
        binary,
        n,
        fresh: true,
        lock: true,
        owner: true,
        arch: 'x86_64',
        display: 'x11',
        os: 'Linux 7',
        cpu: 'test',
        id: 2,
        cwd,
        files: ['numbers.json', 'json.sql'],
        inputs: { ...inputs },
        headers: [],
        recent: '100',
        sources: [[cwd + '/numbers.json', 'numbers', '', '']],
      },
      {
        event: 'query',
        name,
        frame: sha256(bytes),
        target: 'Run all',
        id: 2,
        sql,
        entered: sql,
        previous: '100',
        recent: '120',
        result: {
          headers: ['number'],
          types: ['BIGINT'],
          rows: [['7'], ['8']],
          total: 2,
          offset: 0,
        },
        grid: 'Result grid. 2 rows. 1 column. Use arrow keys to select a cell.',
        columns: ['number'],
        rendered: [
          ['1', ['7']],
          ['2', ['8']],
        ],
      },
      {
        event: 'quit',
        pid,
        exit: 0,
        lock: false,
        owner: false,
        workspace: sha256('state'),
        database: sha256('database'),
        driver: 'libvulkan_lvp.so',
      },
      { event: 'uninstall', record, inputs: { ...inputs }, touched: [] },
    );
  }
  events.forEach((event, i) => {
    event.ns = i + 1;
  });
  return {
    events,
    artifacts,
    verify: () => verifyReadersTrace(id, header, events, platform, binary, artifacts).result,
  };
}

test('local reader inputs name every sample, both sheet views and the exact SQL', () => {
  assert.deepEqual(
    readersIds,
    ['json', 'parquet', 'excel', 'readstat'].map((key) => 'library-probe.' + key),
  );
  const inputs = readersInputs();
  assert.throws(() => readersInputs([id, id]), /duplicate/);
  assert.throws(() => readersInputs(['library-probe.invalid']), /Unknown/);
  assert.throws(() => readersInputs([]), /Unknown/);
  assert.deepEqual(inputs[id], { files: ['numbers.json'], sql: [sql] });
  inputs[id].sql[0] = 'SELECT 1';
  assert.deepEqual(readersInputs([id])[id].sql, [sql]);
  const parquet = inputs['library-probe.parquet'];
  assert.deepEqual(parquet.files, ['data.parquet']);
  assert.match(parquet.sql[0], /SUM\(revenue\) OVER \(\)/);
  const stats = inputs['library-probe.readstat'];
  assert.deepEqual(
    stats.files,
    ['dta', 'sas7bdat', 'sav', 'zsav', 'xpt', 'por'].map((ext) => 'sample_' + ext + '.' + ext),
  );
  assert.deepEqual(
    stats.sql.map((q) => q.match(/"(sample_\w+)"/)[1]),
    stats.files.map((f) => f.split('.')[0]),
  );
  const excel = inputs['library-probe.excel'];
  const book = XLSX.read(excel.workbook, { type: 'base64' });
  assert.deepEqual(book.SheetNames, ['First', 'Second']);
  assert.deepEqual(
    book.SheetNames.map((name) => book.Sheets[name].A1.v),
    [7, 8],
  );
  assert.deepEqual(
    excel.sql.map((q) => q.match(/"markers_(\w+)"/)[1]),
    book.SheetNames,
  );
  assert.equal(
    excel.workbook,
    readersInputs(['library-probe.excel'])['library-probe.excel'].workbook,
  );
});

test('replay binds the installed package, two clean PIDs and the restored dependency', () => {
  const result = trace().verify();
  assert.equal(result.status, 'passed');
  assert.match(result.observed, /libduckdb\.so/);
  assert.match(result.observed, /unsigned/i);
  for (const mutate of [
    (e) => {
      e[4].fresh = false;
    },
    (e) => {
      e[4].binary = sha256('different');
    },
    (e) => {
      e[4].inputs['numbers.json'] = sha256('different');
    },
    (e) => {
      e[7].record.launches[0].pid = 999;
    },
    (e) => {
      e[7].record.instance = e[3].record.instance;
    },
    (e) => {
      e[7].record.missing = null;
    },
    (e) => {
      e[7].record.missing.restored = sha256('other library');
    },
    (e) => {
      for (const { record } of [e[3], e[7]]) {
        record.sums = record.sums.replace(/^[a-f0-9]{64} {2}\.\/README\.md\n/m, '');
        record.manifest = sha256(record.sums);
      }
    },
    (e) => {
      e[7].record.removed = false;
    },
    (e) => {
      e.splice(4);
    },
    (e) => {
      e[5].previous = '120';
    },
    (e) => {
      e[5].ns = e[4].ns;
    },
    (e) => {
      e[5].entered = 'SELECT 7';
    },
  ]) {
    const { verify, events } = trace();
    mutate(events);
    assert.throws(verify);
  }
});

test('a cached launch, mismatched cells or even temporary writes fail a reader case', () => {
  for (const mutate of [
    (e) => {
      e[0].headers = ['old'];
    },
    (e) => {
      e[0].sources[0][0] = '/another/numbers.json';
    },
    (e) => {
      e[1].rendered[1][1][0] = '7';
    },
    (e) => {
      e[5].result.rows.reverse();
    },
    (e) => {
      e[5].result.types[0] = 'VARCHAR';
    },
    (e) => {
      e[5].result.total = 3;
    },
    (e) => {
      e[7].inputs['numbers.json'] = sha256('changed');
    },
    (e) => {
      e[7].touched.push(['numbers.json', 0x8]);
    },
  ]) {
    const { verify, events } = trace();
    mutate(events);
    assert.equal(verify().status, 'failed');
  }
});

test('a reader interruption remains a failure and every capture is bound to its step', () => {
  const { events, verify, artifacts } = trace();
  const event = events[5];
  events.splice(5, 3, {
    event: 'interrupted',
    ns: event.ns,
    reason: 'Reader error',
    frame: event.frame,
    name: 'interrupted.png',
  });
  artifacts.set('interrupted.png', artifacts.get(event.name));
  assert.throws(verify, /captures/);
  artifacts.delete(event.name);
  assert.equal(verify().status, 'failed');
  assert.match(verify().reason, /Reader error/);
  artifacts.set('frame.png', Buffer.from('changed'));
  assert.throws(verify, /capture/);
});
