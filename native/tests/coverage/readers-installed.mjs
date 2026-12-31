// Host-side replay. The installed desktop receives only fixture bytes, names and SQL.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import * as XLSX from 'xlsx';
import { file, installedHost } from './installed.mjs';
import { verifyProvenance } from './provenance.mjs';
import { check, sameSet, sha256 } from './source.mjs';
import { dataFor, knownInput } from './sources.mjs';

const readstat = ['dta', 'sas7bdat', 'sav', 'zsav', 'xpt', 'por'];
const sheets = ['First', 'Second'];

function markers() {
  const book = XLSX.utils.book_new();
  for (const [i, name] of sheets.entries()) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[7 + i]]), name);
  }
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

const source = (file, alias, sheet = '') => [file, alias, sheet ? 'markers' : '', sheet];
const select = (alias) => 'SELECT * FROM "pondpilot"."main"."' + alias + '" ORDER BY 1';
const plans = {
  'library-probe.json': {
    files: { 'numbers.json': sha256('[{"number":7},{"number":8}]') },
    sources: [source('numbers.json', 'numbers')],
    sql: [select('numbers')],
    tables: [{ headers: ['number'], types: ['BIGINT'], rows: [['7'], ['8']] }],
    observed: 'The two JSON objects yielded integers 7 and 8.',
  },
  'library-probe.parquet': {
    // Pinned DuckDB 2.0.1 output of remote.py's test-bucket/data.parquet writer.
    files: { 'data.parquet': '61b6a664d3cf3c7760a28b07fc46e1684d3b901535261866a1c85be24703b034' },
    sources: [source('data.parquet', 'data')],
    sql: [
      'SELECT i, revenue, SUM(revenue) OVER () AS total FROM "pondpilot"."main"."data" ORDER BY i',
    ],
    tables: [
      {
        headers: ['i', 'revenue', 'total'],
        types: ['BIGINT', 'BIGINT', 'HUGEINT'],
        rows: Array.from({ length: 10 }, (_, i) => [String(i), String(i * 2), '90']),
      },
    ],
    observed: 'The loopback Parquet object yielded ten rows with total revenue 90.',
  },
  'library-probe.excel': {
    files: { 'markers.xlsx': sha256(markers()) },
    sources: sheets.map((name) => source('markers.xlsx', 'markers_' + name, name)),
    sql: sheets.map((name) => select('markers_' + name)),
    tables: ['7.0', '8.0'].map((value) => ({
      headers: ['A1'],
      types: ['DOUBLE'],
      rows: [[value]],
    })),
    observed: 'The two Excel worksheet views returned markers 7 and 8 in separate queries.',
  },
  'library-probe.readstat': {
    files: Object.fromEntries(
      readstat.map((ext) => ['sample_' + ext + '.' + ext, knownInput(ext).sha256]),
    ),
    sources: readstat.map((ext) => source('sample_' + ext + '.' + ext, 'sample_' + ext)),
    sql: readstat.map((ext) => select('sample_' + ext)),
    tables: readstat.map(dataFor),
    observed:
      'DTA and SAS7BDAT returned five rows each. SAV, compressed ZSAV, XPT and POR each returned three.',
  },
};

export const readersIds = Object.keys(plans);
export function readersInputs(ids = readersIds) {
  check(
    ids.length && new Set(ids).size === ids.length && ids.every((id) => Object.hasOwn(plans, id)),
    'Unknown or duplicate local reader case',
  );
  return Object.fromEntries(
    ids.map((id) => {
      const { files, sql } = plans[id];
      const input = { files: Object.keys(files), sql: sql.slice() };
      if (id === 'library-probe.excel') input.workbook = markers().toString('base64');
      return [id, input];
    }),
  );
}

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const stamp = (value) => typeof value === 'string' && /^\d+$/.test(value);
const count = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');
const frame = (n, i) => (n === 1 && i === 0 ? 'frame.png' : 'grid-' + n + '-' + i + '.png');
function displayed(value) {
  if (value === null) return 'NULL';
  if (!/^-?\d+(?:\.\d+)?$/.test(value)) return value;
  const [integer, decimal] = value.split('.');
  return integer.replace(/\B(?=(\d{3})+$)/g, ',') + (decimal ? '.' + decimal : '');
}

function matches(event, table) {
  const { headers, rows } = table;
  const width = event.columns.length;
  const title =
    'Result grid. ' + count(rows.length, 'row') + '. ' + count(headers.length, 'column') + '.';
  return (
    equal(event.result, { ...table, total: rows.length, offset: 0 }) &&
    event.grid.startsWith(title) &&
    // GridApp samples the first five rows and the last visible row. The
    // seven-column statistical samples can extend beyond the viewport.
    width >= Math.min(3, headers.length) &&
    equal(event.columns, headers.slice(0, width)) &&
    event.rendered.length === Math.min(6, rows.length) &&
    event.rendered.every(
      ([index, cells], i) =>
        (i === 5 ? /^(?:[6-9]|10)$/.test(index) : index === String(i + 1)) &&
        equal(cells, rows[Number(index) - 1].slice(0, width).map(displayed)),
    )
  );
}

export function verifyReadersTrace(id, header, events, platform, binary, artifacts) {
  const plan = plans[id];
  check(
    plan &&
      header.id === id &&
      header.installedSha256 === binary &&
      header.platform === platform &&
      hash(header.packageSha256),
    'Wrong local reader trace header',
  );
  const library = id.split('.')[1];
  const files = { ...plan.files, [library + '.sql']: sha256(plan.sql[0]) };
  const records = [];
  const captures = new Set();
  const steps = ['launch', ...plan.sql.map(() => 'query'), 'quit', 'uninstall'];
  const failures = [];
  let host;
  let start;
  let recent;
  const expect = (ok, reason) => {
    if (!ok) failures.push(reason);
  };
  for (const [index, event] of events.entries()) {
    const step = index % steps.length;
    const n = Math.floor(index / steps.length) + 1;
    const op = steps[step];
    const i = step - 1;
    check(
      n <= 2 && Number.isSafeInteger(event.ns) && event.ns > (events[index - 1]?.ns ?? 0),
      'Unordered or extra local reader action',
    );
    if (event.event === 'interrupted' || op === 'query') {
      const failure = captures.size ? 'interrupted.png' : 'frame.png';
      const name = event.event === 'interrupted' ? failure : frame(n, i);
      check(
        event.name === name &&
          !captures.has(name) &&
          artifacts.has(name) &&
          event.frame === sha256(artifacts.get(name)),
        'Changed or missing reader display capture ' + name,
      );
      captures.add(name);
    } else check(!event.frame, 'Unrequested local reader capture');
    if (event.event === 'interrupted') {
      check(
        index === events.length - 1 && typeof event.reason === 'string' && event.reason.length,
        'Invalid local reader interruption',
      );
      failures.push('Interrupted on install ' + n + ' during ' + op + '. ' + event.reason);
      break;
    }
    check(event.event === op, 'Expected local reader action ' + op);
    if (op === 'launch') {
      check(
        event.n === n &&
          event.fresh === true &&
          event.lock === true &&
          event.owner === true &&
          event.binary === binary &&
          event.arch === 'x86_64' &&
          platform === 'linux-' + event.display &&
          /^Linux /.test(event.os) &&
          event.cpu?.trim() &&
          stamp(event.recent) &&
          Number.isSafeInteger(event.pid) &&
          event.pid > 0 &&
          Number.isSafeInteger(event.id) &&
          event.id > 0 &&
          event.cwd.startsWith('/') &&
          event.cwd.endsWith('/' + event.display + '-readers') &&
          equal(event.inputs, files) &&
          equal(event.files, Object.keys(files)),
        'Invalid installed reader launch or fixture bytes',
      );
      const sources = plan.sources.map(([file, ...rest]) => [join(event.cwd, file), ...rest]);
      expect(
        equal(event.sources, sources) && equal(event.headers, []),
        'Unexpected cold source registration or cached result',
      );
      start = event;
      recent = event.recent;
    } else if (op === 'query') {
      check(
        event.target === 'Run all' &&
          event.entered === plan.sql[i] &&
          event.id === start.id &&
          event.previous === recent &&
          stamp(event.recent) &&
          BigInt(event.recent) > BigInt(recent),
        'Missing fresh execution of the reader probe',
      );
      expect(
        event.sql === plan.sql[i] && matches(event, plan.tables[i]),
        'Wrong installed grid, values or types for ' + plan.sources[i][1] + ' on install ' + n,
      );
      recent = event.recent;
    } else if (op === 'quit') {
      check(
        event.pid === start.pid &&
          event.exit === 0 &&
          event.lock === false &&
          event.owner === false &&
          hash(event.workspace) &&
          hash(event.database) &&
          /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver),
        'Incomplete local reader exit audit',
      );
      const observed = installedHost(start, event, platform);
      host ??= observed;
      check(equal(host, observed), 'Installed reader host changed');
      start = undefined;
    } else {
      const { record } = event;
      check(
        record.launches.length === 1 &&
          record.launches[0].pid === events[index - 1].pid &&
          record.launches[0].missing === false &&
          (n === 1) === (record.missing === null),
        'Reader evidence detached from the installed process or missing dependency',
      );
      expect(
        equal(event.inputs, files) && equal(event.touched, []),
        'Reader fixture was changed or opened for writing',
      );
      records.push(record);
    }
  }
  sameSet(captures, new Set(artifacts.keys()), 'Local reader captures');
  check(captures.has('frame.png'), 'Missing local reader frame');
  let provenance;
  if (events.at(-1)?.event !== 'interrupted') {
    check(!start && records.length === 2, 'Missing second complete local reader install');
    provenance = verifyProvenance(library, binary, records);
  }
  const result = failures.length
    ? { status: 'failed', reason: failures.join(' | ') }
    : {
        status: 'passed',
        observed:
          plan.observed +
          ' ' +
          provenance +
          ' This linked reader has no separate extension signature.',
        effects:
          'Both launches used new workspaces. All inputs retained their SHA-256 digests with no observed writes. Both private installations were removed.',
      };
  return { host, result };
}

export function readersResults(dir, platform, binary, ids = readersIds) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Local reader case folders');
  let host;
  const cases = ids.map((id) => {
    const location = join(folder, id);
    const [header, ...events] = file(location, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const artifacts = new Map(
      readdirSync(location)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, file(location, name)]),
    );
    const actual = verifyReadersTrace(id, header, events, platform, binary, artifacts);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Local reader desktop changed');
    }
    return actual.result;
  });
  check(host, 'No complete installed local reader process');
  return { host, cases };
}
