// The host readers validate every value, then append their observations to
// the corresponding installed case. Check the actual files and interactions
// again when constructing a report and each time it is reopened.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { file, installedHost } from './installed.mjs';
import { check, digest, sha256 } from './source.mjs';

const readers = {
  csv: 'csv',
  tsv: 'csv',
  sql: 'DuckDB 2.0.1',
  xml: 'ElementTree',
  md: 'markdown-it-py',
  xlsx: 'openpyxl',
  parquet: 'pyarrow',
  json: 'json',
  ndjson: 'json',
};
const codecs = ['snappy', 'gzip', 'zstd', 'uncompressed'];
const sources = [
  'csv',
  'tsv',
  'json',
  'parquet',
  'xlsx',
  'table',
  'view',
  'dta',
  'sas7bdat',
  'sav',
  'zsav',
  'por',
  'xpt',
];
const formats = Object.keys(readers);
const semicolonCsv = ['custom.csv', 'web2.csv', 'single.csv'];

// Counts include column headings for physical records in CSV, TSV and Excel.
const outputs = {
  ae9a9888c788e8c3: { 'web.csv': 2, 'web2.csv': 1 },
  a25c0bd835258a7c: { 'web.tsv': 2, 'web2.tsv': 1 },
  '0b23efb66994a8ae': { 'web.xlsx': 2 },
  '808b384596657cfb': { 'web.sql': 1 },
  dde8939292c29278: { 'web.xml': 1 },
  '4e6f43bd51c7f8df': { 'web.md': 1, 'web2.md': 1 },
  '0fe870c4816472bf': {},
  '5c5e8ebe89a6580a': {},
  '9a36631fd08d2285': { 'roundtrip.csv': 2 },
  ebf35e4e3106cb4f: {},
  a4d73a9dd0fd48f8: {
    'single.csv': 1,
    'single.tsv': 2,
    'single.xlsx': 2,
    'single.xml': 1,
    'single.sql': 1,
    'single.md': 1,
    ...Object.fromEntries(codecs.map((codec) => ['single.' + codec + '.parquet', 1])),
  },
  'export.quick': { 'quick.csv': 2059 },
  'export.empty': { 'empty.csv': 1 },
  'export.validation': { 'corrected.xml': 1 },
  'export.convert': Object.fromEntries(
    ['csv', 'xlsx', 'table', 'view'].map((src) => ['retry.' + src + '.parquet', 205]),
  ),
  'export.xlsx-limit': { 'small.xlsx': 1 },
  'export.sql-options': { 'typed.sql': 1, 'strings.sql': 1, 'insert.sql': 1 },
  'export.xml-options': { 'custom.xml': 1 },
  'export.markdown': { 'standard.md': 205, 'github.md': 205 },
  'export.no-space': { 'resumed.csv': 40001 },
  'export.input': {},
  'export.reopen': { 'reopened.csv': 2059 },
};

function sourceCount(from) {
  if (['dta', 'sas7bdat'].includes(from)) return 5;
  if (['sav', 'zsav', 'por', 'xpt'].includes(from)) return 3;
  return 205;
}

for (const ext of formats) {
  const heading = Number(['csv', 'tsv', 'xlsx'].includes(ext));
  const defaults = { [ext]: 205 + heading };
  if (heading) defaults['custom.' + ext] = 205;
  outputs['format.' + ext] = defaults;
  for (const src of sources) {
    const id = 'convert.' + src + '.' + ext;
    outputs[id] = src === ext ? {} : { [id]: sourceCount(src) + heading };
  }
}
for (const codec of codecs) outputs['parquet.' + codec] = { [codec + '.parquet']: 205 };

export const formatIds = Object.keys(outputs);

// Recompute the ordered fixtures in the same representation the independent
// readers returned. Retain both file and value digests. For example the four
// Parquet streams have different bytes but must decode to the same rows.
function checkRows(id, kind, ext, read, bytes) {
  const fail = 'Wrong decoded values for ' + id + '/' + kind;
  if (['quick.csv', 'reopened.csv', 'empty.csv', 'resumed.csv'].includes(kind)) {
    const rows =
      kind === 'empty.csv'
        ? [['n']]
        : kind === 'resumed.csv'
          ? [['id'], ...Array.from({ length: 40000 }, (_, i) => [String(i)])]
          : [
              ['i', 'label'],
              ...Array.from({ length: 2058 }, (_, index) => {
                const i = 2057 - index;
                return [String(i), i % 3 ? '東京, ' + i : ''];
              }),
            ];
    const expected = rows
      .map((row) => row.map((cell) => (cell.includes(',') ? '"' + cell + '"' : cell)).join(','))
      .join('\n');
    check(read.values === digest(rows) && bytes.equals(Buffer.from(expected)), fail);
    return;
  }
  if (kind === 'small.xlsx') check(read.values === digest([[7]]), fail);
  const labels = id.startsWith('format.') || id === 'export.markdown';
  const single = kind.startsWith('single.') || kind === 'custom.xml';
  const paired =
    id.startsWith('parquet.') ||
    /^(?:retry|convert)\.(?:csv|tsv|json|parquet|table|view)\./.test(kind);
  if (!labels && !paired && !single) return;
  const headers = paired ? ['id', 'amount'] : ['id', 'amount', 'label'];
  const data = single
    ? [[17, null, '東京, "P&L" | <2>\tnext']]
    : Array.from({ length: 205 }, (_, i) =>
        paired ? [i, i * 2] : [i, i * 2, i % 2 ? 'O\'Brien, "東京" & <2> | \tnext\n' + i : null],
      );
  const typed = ['xlsx', 'parquet', 'sql', 'json', 'ndjson'].includes(ext);
  const rows = data.map((row) => {
    if (ext === 'sql') return Object.fromEntries(headers.map((key, i) => [key, row[i]]));
    return typed ? row : row.map((value) => String(value ?? ''));
  });
  if (read.records === rows.length + 1) rows.unshift(headers);
  check(
    read.values === digest(rows) &&
      (read.headers ? equal(read.headers, headers) : read.width === headers.length),
    fail,
  );
  if (ext === 'parquet' || ext === 'sql') {
    const schema =
      ext === 'parquet' ? ['int64', 'int64', 'string'] : ['BIGINT', 'BIGINT', 'VARCHAR'];
    check(equal(read.schema, schema.slice(0, headers.length)), fail);
  }
}

function output(folder, id, kind, writes, results) {
  const name = 'exported.' + kind;
  const ext = kind.split('.').at(-1);
  const saved = writes.find((event) => event.name === name);
  const read = results.find((event) => event.name === name);
  const bytes = file(folder, name);
  check(
    saved &&
      read &&
      saved.ns < read.ns &&
      bytes.length === saved.bytes &&
      saved.sha256 === sha256(bytes) &&
      saved.sha256 === read.sha256 &&
      read.reader === readers[ext] &&
      read.records === outputs[id][kind] &&
      /^[a-f0-9]{64}$/.test(read.values),
    'Missing or changed installed output or reader summary ' + id + '/' + name,
  );
  checkRows(id, kind, ext, read, bytes);
  if (ext === 'parquet') {
    const codec =
      codecs.find((c) => kind === c + '.parquet' || kind === 'single.' + c + '.parquet') ??
      'snappy';
    check(
      read.codec === codec.toUpperCase() &&
        read.groups > 0 &&
        read.headers.length === read.schema.length,
      'Parquet metadata mismatch ' + id,
    );
  } else if (ext === 'xlsx') {
    const sheet = { 'custom.xlsx': 'P&L 2024', 'single.xlsx': 'Orders' }[kind] ?? 'Sheet1';
    check(read.sheet === sheet && read.width > 0, 'Wrong spreadsheet sheet or width ' + id);
  } else if (ext === 'csv' || ext === 'tsv') {
    const delimiter = ext === 'tsv' ? '\t' : semicolonCsv.includes(kind) ? ';' : ',';
    check(
      read.delimiter === delimiter && read.width > 0,
      'Delimiter or column count mismatch ' + id,
    );
  } else if (ext === 'xml') {
    const custom = ['custom.xml', 'corrected.xml', 'single.xml'].includes(kind);
    check(
      read.root === (custom ? 'orders' : 'data') && read.row === (custom ? 'order' : 'row'),
      'Wrong XML elements ' + id,
    );
  } else if (ext === 'sql') {
    const custom = ['typed.sql', 'strings.sql', 'insert.sql', 'single.sql'].includes(kind);
    check(
      read.table === (custom ? 'orders_2' : 'exported_table') &&
        read.schema.length === read.headers.length &&
        read.precreated === (kind === 'insert.sql'),
      'Wrong SQL target ' + id,
    );
  } else if (ext === 'md') {
    const aligned = !['web2.md', 'standard.md', 'single.md'].includes(kind);
    check(
      read.aligned === aligned &&
        read.standard === (kind === 'standard.md') &&
        read.widths.length === read.headers.length &&
        Math.max(...read.widths) > 3 === aligned,
      'Wrong Markdown style ' + id,
    );
    if (kind.startsWith('web'))
      check(bytes.toString().includes('md \\| pipe'), 'Unescaped Markdown pipe');
  }
  return (
    kind +
    ' ' +
    read.reader +
    ' ' +
    read.records +
    (read.records === 1 ? ' record' : ' records') +
    (read.codec ? ' ' + read.codec : '')
  );
}

function procedure(id, events) {
  const all = (type) => events.filter((event) => event.event === type);
  const seen = (type, name) => all(type).some((event) => event.name === name);
  const selected = (name) => seen('selected', name);
  const clicked = (name) => all('click').some((event) => event.target === name);
  const edited = (field, value) =>
    all('edit').some((event) => event.field === field && event.text === value);
  const options = all('options');
  const menus = all('menu');
  const after = all('after').at(-1);
  const before = all('before')[0];
  const problems = all('error').map((event) => event.message);
  const [action, source, target] = id.split('.');
  const fail = 'Unexpected installed format actions for ' + id;
  for (const menu of menus) {
    const choices = formats
      .filter((ext) => ext !== menu.original)
      .map((ext) => ext.toUpperCase())
      .sort();
    const label = menu.original === 'xlsx' ? 'Sales' : menu.source;
    const [action, submenu] = events.slice(events.indexOf(menu) - 2);
    check(
      equal(choices, menu.choices) &&
        action.event === 'click' &&
        action.target === 'Actions for ' + label &&
        submenu.event === 'click' &&
        submenu.target === 'Convert to',
      fail,
    );
  }
  for (const opt of options) {
    const label =
      { xlsx: 'Excel', md: 'Markdown', parquet: 'Parquet' }[opt.format] ?? opt.format.toUpperCase();
    const index = events.indexOf(opt);
    const choice = events[index - 1];
    check(
      opt.suggested.endsWith('.' + opt.format) &&
        readers[opt.format] &&
        choice.event === 'selected' &&
        choice.name === label,
      fail,
    );
    const switches = {
      sql: ['Include DROP and CREATE TABLE', 'Preserve column types', 'Include header comments'],
      xml: ['Include empty elements for NULL values'],
      parquet: [],
      json: [],
      ndjson: [],
    }[opt.format] ?? ['Include header row'];
    for (const [i, name] of switches.entries()) {
      const initial = events[index + i + 1];
      check(initial.event === 'switch' && initial.name === name && initial.checked, fail);
    }
    if (opt.format === 'parquet') check(selected('Snappy'), fail);
    if (opt.format === 'md')
      check(
        selected('GitHub') && all('switch').some((e) => e.name === 'Align columns' && e.checked),
        fail,
      );
  }
  if (action === 'convert') {
    const name = source === 'xlsx' ? 'in_xlsx_Sales' : 'in_' + source;
    check(menus.length === 1 && menus[0].original === source && menus[0].source === name, fail);
    if (source === target) {
      check(options.length === 0 && all('keys').some((e) => equal(e.shortcuts, ['Escape'])), fail);
      return (
        name + ' menu excluded ' + source + ' and offered ' + menus[0].choices.join(', ') + '.'
      );
    }
    check(
      options.length === 1 &&
        options[0].convert &&
        options[0].format === target &&
        options[0].suggested === name + '.' + target &&
        clicked(target.toUpperCase()) &&
        after.kind === 'file' &&
        after.name === name &&
        after.rows === sourceCount(source),
      fail,
    );
    return (
      'Selected ' + options[0].suggested + ' on tab ' + after.tab + ' with ' + after.rows + ' rows.'
    );
  }
  if (action === 'format') {
    const page = all('page')[0];
    check(
      options.length &&
        options.every((e) => e.format === source && !e.convert && !e.quick) &&
        before.rows === 205 &&
        before.offset === 100 &&
        equal(before.headers, ['id', 'amount', 'label']) &&
        after.tab === before.tab &&
        after.offset === before.offset &&
        after.sql === before.sql &&
        page?.first === 101 &&
        page.last === 200 &&
        page.total === 205,
      fail,
    );
    return 'Exported the ordered 205-row query from page ' + page.first + '–' + page.last + '.';
  }
  if (action === 'parquet') {
    const label = { snappy: 'Snappy', gzip: 'Gzip', zstd: 'Zstd', uncompressed: 'None' }[source];
    check(
      clicked(label) &&
        selected(label) &&
        before.rows === 205 &&
        after.rows === 205 &&
        equal(after.headers, ['id', 'amount']) &&
        before.offset === after.offset,
      fail,
    );
    return 'Selected ' + label + ' and read every Parquet column chunk.';
  }
  switch (id) {
    case 'export.validation':
      check(
        equal(problems, [
          'Enter a file name.',
          'Enter a file name.',
          'Enter one delimiter other than a quote or line break.',
          'A sheet name must have 1 to 31 characters.',
          'Use a valid Excel sheet name of 1 to 31 characters',
          'Table names must start with a letter or underscore and contain only letters, numbers or underscores',
          'Use valid XML names for the root and row elements',
          'Use valid XML names for the root and row elements',
        ]) &&
          edited('Delimiter', '||') &&
          edited('Sheet name', 's'.repeat(32)) &&
          edited('Sheet name', 'Sales?') &&
          edited('Table name', '2orders') &&
          edited('Root element', 'XmlRoot') &&
          edited('Row element', 'xmlRow') &&
          edited('Root element', 'orders') &&
          edited('Row element', 'order'),
        fail,
      );
      return problems.length + ' blocked submissions followed by a corrected XML save.';
    case 'export.input': {
      const protectedFiles = all('protected')[0];
      check(
        problems.length === 3 &&
          problems[0] === problems[1] &&
          problems[0].includes('input files') &&
          problems[2] === 'Permission denied' &&
          protectedFiles?.linked &&
          !protectedFiles.denied.length &&
          protectedFiles.original === protectedFiles.alias &&
          protectedFiles.original === events[0].inputs['pairs.csv'],
        fail,
      );
      return (
        'Source and hard link kept SHA-256 ' +
        protectedFiles.original +
        '. Denied directory remained empty.'
      );
    }
    case 'export.no-space':
    case 'export.xlsx-limit': {
      const full = id === 'export.no-space';
      const preserved = all('preserved')[0];
      check(
        preserved?.before === preserved?.after &&
          /^[a-f0-9]{64}$/.test(preserved.before) &&
          clicked('Replace file') &&
          problems.length === 1 &&
          (full
            ? problems[0] === 'No space left on device' &&
              preserved.before === sha256('original\n') &&
              all('query')[0].rows === 40000 &&
              all('click').filter((e) => e.target === 'Replace file').length === 2 &&
              preserved.bytesFree <= 65536 &&
              preserved.bytesFree > 8192
            : problems[0].includes('1,048,576') && all('query')[0].rows === 1048577),
        fail,
      );
      return problems[0] + '. Previous SHA-256 ' + preserved.before + ' survived the failed save.';
    }
    case 'export.empty':
      check(
        options[0].quick && clicked('Cancel') && after.rows === 0 && equal(after.headers, ['n']),
        fail,
      );
      break;
    case 'export.quick':
      check(
        options[0].quick &&
          options[0].suggested === 'Orders.csv' &&
          clicked('Next page') &&
          after.rows === 2058 &&
          after.offset === 100,
        fail,
      );
      break;
    case 'export.reopen':
      check(
        options[0].convert &&
          options[0].format === 'parquet' &&
          clicked('Cancel') &&
          equal(all('audit')[0]?.rows, [['1']]) &&
          all('stale')[0]?.quick === false &&
          all('stale')[0].advanced === false &&
          options.at(-1).format === 'csv' &&
          after.rows === 2058,
        fail,
      );
      return 'The saved preview had no export action. The audit showed one execution before the manual rerun.';
    case 'export.convert':
      check(
        equal(
          menus.map((e) => e.original),
          ['csv', 'csv', 'xlsx', 'xlsx', 'table', 'table', 'view', 'view'],
        ) &&
          all('click').filter((e) => e.target === 'Cancel').length === 4 &&
          selected('XML') &&
          options.length === 8 &&
          options.every((e) => e.convert && e.format === 'parquet'),
        fail,
      );
      return 'Cancelled XML and retried Parquet on each of four separate explorer entries.';
    case 'export.sql-options':
      check(
        edited('Table name', 'orders_2') &&
          clicked('Include DROP and CREATE TABLE') &&
          clicked('Preserve column types'),
        fail,
      );
      break;
    case 'export.xml-options':
      check(edited('Root element', 'orders') && edited('Row element', 'order'), fail);
      break;
    case 'export.markdown':
      check(selected('Standard') && clicked('Align columns') && selected('GitHub'), fail);
      break;
    case '0fe870c4816472bf':
      check(
        menus[0].source === 'convert_test' &&
          options[0].convert &&
          selected('Parquet') &&
          clicked('Cancel'),
        fail,
      );
      return 'convert_test opened with Parquet preselected and was cancelled.';
    case '5c5e8ebe89a6580a':
      check(
        menus[0].source === 'filter_test' && menus[0].original === 'csv' && !options.length,
        fail,
      );
      return 'filter_test offered ' + menus[0].choices.join(', ') + ' and no CSV command.';
    case 'ebf35e4e3106cb4f':
      check(
        options[0].quick &&
          clicked('Cancel') &&
          menus[0].source === 'pairs' &&
          formats.every((ext) => seen('extension', 'Orders.' + ext)) &&
          after.offset === 100,
        fail,
      );
      return 'Quick CSV, seven matching filename extensions and the pairs conversion menu left page two active.';
    case 'a4d73a9dd0fd48f8':
      check(
        edited('Delimiter', ';') &&
          edited('Sheet name', 'Orders') &&
          clicked('Align columns') &&
          after.rows === 1,
        fail,
      );
      break;
    case '4e6f43bd51c7f8df':
      check(clicked('Align columns'), fail);
      return 'Both renderings preserved the embedded pipe using a backslash. The web byte fixture uses a raw pipe.';
    case '9a36631fd08d2285':
      check(options[0].quick && after.name === 'test_file', fail);
      return 'The displayed doubled quotes and multiline cell matched the web round-trip bytes.';
    default:
      check(options.length && after.rows === 1, fail);
  }
  return (
    'Tab ' +
    after.name +
    ' contained ' +
    after.rows +
    (after.rows === 1 ? ' row in ' : ' rows in ') +
    after.headers.length +
    (after.headers.length === 1 ? ' column.' : ' columns.')
  );
}

function readCase(folder, id, platform, binary) {
  const [header, ...events] = file(folder, 'input.log')
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const all = (type) => events.filter((event) => event.event === type);
  const runs = all('launch');
  const exits = all('quit');
  const writes = all('written');
  const results = all('reader');
  const frames = all('frame');
  const before = all('before');
  const after = all('after');
  const kinds = Object.keys(outputs[id]);
  const fail = 'Incomplete or inconsistent installed export evidence for ' + id;
  check(
    header.id === id &&
      header.platform === platform &&
      header.installedSha256 === binary &&
      events.every(
        (event, i) => Number.isSafeInteger(event.ns) && event.ns > (events[i - 1]?.ns ?? 0),
      ) &&
      events[0] === runs[0] &&
      runs.length === (id === 'export.reopen' ? 2 : 1) &&
      runs.length === exits.length &&
      new Set(runs.map((run) => run.pid)).size === runs.length &&
      before.length === (id === 'export.reopen' ? 2 : id === 'export.convert' ? 4 : 1) &&
      before.length === after.length &&
      all('click').length &&
      after.every(
        (state, i) =>
          state.ns > before[i].ns &&
          state.ns < (before[i + 1]?.ns ?? exits.at(-1).ns) &&
          !state.journal &&
          !state.stages.length,
      ),
    fail,
  );
  const host = installedHost(runs[0], exits[0], platform);
  for (const [index, run] of runs.entries()) {
    const stop = exits[index];
    check(
      run.pid > 0 &&
        run.pid === stop.pid &&
        run.binary === binary &&
        run.arch === 'x86_64' &&
        platform === 'linux-' + run.display &&
        /^libvulkan_lvp\.so(?:\.\d+)*$/.test(run.driver) &&
        run.driver === stop.driver &&
        equal(host, installedHost(run, stop, platform)) &&
        run.ns < stop.ns &&
        stop.exit === 0 &&
        !stop.lock &&
        (index === 0 ? run.files.length > 0 : run.files.length === 0 && exits[0].ns < run.ns) &&
        equal(run.files, Object.keys(run.inputs)) &&
        equal(run.inputs, stop.inputs) &&
        [...Object.values(run.inputs), stop.workspace, stop.database].every((value) =>
          /^[a-f0-9]{64}$/.test(value),
        ),
      fail,
    );
  }
  check(
    frames.length > 0 &&
      frames.every(
        (frame, i) =>
          frame.name === (i ? 'step-' + i + '.png' : 'frame.png') &&
          sha256(file(folder, frame.name)) === frame.sha256 &&
          frame.ns < exits.at(-1).ns,
      ) &&
      writes.length === kinds.length &&
      results.length === writes.length &&
      writes.every((e, i) => {
        const steps = events.filter(
          (other) => other.ns > (writes[i - 1]?.ns ?? 0) && other.ns < e.ns,
        );
        const field = steps.findLast(
          (other) => other.event === 'edit' && other.field === 'Destination',
        );
        const target = id === 'export.no-space' ? 'previous.csv' : e.name;
        return (
          e.ns < exits.at(-1).ns &&
          field?.text.endsWith('/' + target) &&
          steps.some((other) => other.event === 'frame' && other.ns > field.ns) &&
          steps.some(
            (other) => other.event === 'click' && other.target === 'Export' && other.ns > field.ns,
          )
        );
      }) &&
      results.every((e) => e.ns > exits.at(-1).ns) &&
      equal(
        readdirSync(folder).sort(),
        ['input.log', ...frames.map((e) => e.name), ...kinds.map((k) => 'exported.' + k)].sort(),
      ),
    fail,
  );
  const summary = kinds.map((kind) => output(folder, id, kind, writes, results));
  const note = procedure(id, events);
  const printed = writes.length
    ? writes.length +
      (writes.length === 1 ? ' file, SHA-256 ' : ' files, first SHA-256 ') +
      writes[0].sha256
    : 'No file created';
  return {
    host,
    result: {
      observed: [note, ...summary].join(' '),
      effects:
        printed +
        '. ' +
        runs[0].files.length +
        ' input digests matched on exit. No stage or export journal remained.',
    },
  };
}

export function formatResults(dir, platform, binary) {
  const folder = join(dir, 'artifacts', platform);
  check(
    equal(readdirSync(folder).sort(), [...formatIds].sort()),
    'Wrong format evidence folders for ' + platform,
  );
  const results = formatIds.map((id) => readCase(join(folder, id), id, platform, binary));
  const host = results[0].host;
  check(
    results.every((row) => equal(row.host, host)),
    'Format evidence spans different hosts',
  );
  return { host, cases: results.map((row) => row.result) };
}
