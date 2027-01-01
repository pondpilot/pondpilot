import { coverage, sameSet, tsv, unique } from './source.mjs';
import { registries, sources, statementCases } from './registries.mjs';
import { connectors } from './connectors.mjs';
import { editorCases } from './editor.mjs';

const fixture = 'SELECT i AS id, i*2 AS amount FROM range(205) t(i) ORDER BY i';
const sales = 'SELECT i%3 AS x, i+1 AS y, (i%2)::VARCHAR AS g FROM range(300) t(i) ORDER BY i';
const readstat = (ext) => 'tests/fixtures/readstat/sample.' + ext;
const catalog =
  'catalog joins two files, changes a quoted alias, recovers missing paths and never repeats writes on restore';
const importFolders =
  'folder import filters ignored directories and unsupported files and disambiguates names';
const routine = 'manual';

function entry(
  id,
  task,
  source,
  fixture,
  steps,
  expected,
  effects,
  regression = routine,
  state = 'main',
) {
  return { id, task: String(task), source, fixture, steps, expected, effects, regression, state };
}

function menus(web) {
  const rows = tsv(coverage + 'menus.tsv', 'control action expected effects');
  const actual = ['settings', 'spotlight'].flatMap((group) =>
    web[group].map((id) => group + '.' + id),
  );
  sameSet(
    new Set(actual),
    new Set(unique(rows, 'control', 'menu control').keys()),
    'Menu commands',
  );
  return rows.map(({ control, action, expected, effects }) => {
    const group = control.split('.')[0];
    const fixture =
      group === 'settings'
        ? 'Disposable workspace with two queries, one managed table and an unrelated workspace'
        : 'Spotlight with sales.csv, sales.sql, saved comparison, workbook, database and a second editor tab';
    return entry(control, 9, sources[group], fixture, action, expected, effects);
  });
}

function imports(web) {
  const result = [];
  for (const ext of [...web.files, 'tsv', 'db']) {
    const statistical = web.readstat.includes(ext);
    const large = ['dta', 'sas7bdat'].includes(ext);
    const database = ['duckdb', 'db'].includes(ext);
    const input = statistical
      ? readstat(ext)
      : 'A disposable .' +
        ext +
        ' copy of ' +
        fixture +
        (database
          ? ' as main.t, plus schema s and view s.v'
          : ext === 'xlsx'
            ? ' on Sales and a second sheet with a single marker value 42'
            : '');
    const expected = statistical
      ? large
        ? 'Five rows, seven columns, including 1880-05-06 10:10:10, 16:10:10 and a NULL date in the last row'
        : 'Three rows for Alice, Bob and Carol with scores 95.5, 87.3 and 91 and source-specific header case'
      : '205 rows with ids 0–204 and amount sum 41820' +
        (database
          ? ', both schemas and the view visible'
          : ext === 'xlsx'
            ? ', second sheet contains only 42'
            : '');
    result.push(
      entry(
        'file.' + ext,
        6,
        sources.files,
        input,
        'Register through Add File, open every leaf, compare ordered rows, headers and inferred types, restart and reopen',
        expected,
        'Source digest and alias stay stable and removal revokes further reads',
        statistical ? routine : catalog,
      ),
    );
  }
  for (const folder of web.ignored) {
    result.push(
      entry(
        'ignore.' + folder.toLowerCase().replace(/[^a-z]+/g, ''),
        6,
        sources.files,
        'Folder with visible.csv and an otherwise valid hidden.csv below ' + folder,
        'Import the parent recursively and repeat in separate roots using lower and mixed case spellings',
        'Only visible.csv is registered and ' + folder + ' produces no descendants or aliases',
        'The ignored file and folder are untouched and no permission for hidden.csv is retained',
        importFolders,
      ),
    );
  }
  for (const alias of [...web.reserved, 'view', 'regular']) {
    const display = web.reserved.includes(alias) ? alias + '_1 (' + alias + ')' : alias;
    result.push(
      entry(
        'database.' + alias,
        6,
        sources.identifiers,
        alias + '.duckdb containing CREATE VIEW test_view AS SELECT 1 AS value',
        'Add the file, expand main, copy the qualified view identifier and run it in a different tab',
        'Explorer shows ' +
          display +
          ' and the quoted reference returns one column value containing 1',
        'No system catalog is shadowed and the file digest remains unchanged',
      ),
    );
  }
  return result;
}

function exportsAndConversions(web) {
  const rows = [];
  const verification = {
    csv: 'Use a CSV parser and check comma, quotes, multiline data and header selection.',
    tsv: 'Use a TSV parser and check tabs, quotes, multiline data and header selection.',
    xlsx: 'Open the workbook with an independent reader and verify the sheet name and cell types.',
    sql: 'Execute the script in a new disposable database and compare table schema and values.',
    xml: 'Parse XML, verify root, row names and escaped text and count all records.',
    md: 'Compare Markdown headers, alignment, pipe escape and body against a reference rendering.',
    parquet: 'Inspect the Parquet footer and read each row group and logical type independently.',
    json: 'Use a JSON parser and check the key order, numbers, NULL values and escaped text of every row object.',
    ndjson: 'Parse each line as JSON and check the key order, numbers, NULL values and escaped text.',
  };
  sameSet(
    new Set(web.formats.map((f) => f.key)),
    new Set(Object.keys(verification)),
    'Format verifiers',
  );
  for (const { key, extension, label, defaults } of web.formats) {
    rows.push(
      entry(
        'format.' + key,
        12,
        sources.formats,
        fixture +
          ' plus a text column alternating NULL and a quoted multiline value containing tabs, commas, pipes and XML delimiters',
        'Open the options for ' +
          label +
          ', inspect defaults ' +
          JSON.stringify(defaults) +
          ', export the whole ordered result to .' +
          extension +
          '. ' +
          verification[key],
        'All 205 rows appear once in result order, the amount total is 41820 and text respects ' +
          label +
          ' escaping and NULL rules',
        'No source overwrite or leftover partial file and no change of page or selection',
        'manual export confirms replacement and keeps options after going back',
      ),
    );
    for (const from of [...web.files.filter((ext) => ext !== 'duckdb'), 'tsv', 'table', 'view']) {
      const same = from === key;
      const statistical = web.readstat.includes(from);
      const expected = statistical
        ? ['dta', 'sas7bdat'].includes(from)
          ? 'five rows, seven fields'
          : 'three rows, three fields'
        : '205 rows and amount sum 41820';
      rows.push(
        entry(
          'convert.' + from + '.' + key,
          12,
          'src/features/data-explorer/utils/convert-to-menu-items.ts',
          statistical ? readstat(from) : 'A ' + from + ' source containing ' + fixture,
          'Open Convert To on the ' +
            from +
            ' leaf. ' +
            (same
              ? 'Inspect available formats and cancel.'
              : 'Select ' + label + ' and export. ' + verification[key]),
          same
            ? 'The source format ' + label + ' is absent, all other output types remain available'
            : 'The correct tab opens with ' +
                label +
                ' preselected, resulting .' +
                extension +
                ' has ' +
                expected,
          'No selection leaks into a second tab and the original source stays byte-identical',
        ),
      );
    }
  }
  for (const compression of web.compression) {
    rows.push(
      entry(
        'parquet.' + compression,
        12,
        sources.options,
        fixture,
        'Export Parquet with ' +
          compression +
          ', inspect all column chunks and read the file independently',
        'Every chunk reports ' +
          compression +
          ' and all 205 integer pairs match the ordered result',
        'The destination is finalized once with no partial sibling or changes to the grid',
      ),
    );
  }
  return rows;
}

function charts(web) {
  const rows = [];
  const aggregates = {
    none: '300 source pairs without aggregation',
    sum: '14950, 15050, 15150',
    avg: '149.5, 150.5, 151.5',
    count: '100, 100, 100',
    min: '1, 2, 3',
    max: '298, 299, 300',
  };
  sameSet(
    new Set(Object.keys(web.aggregates)),
    new Set(Object.keys(aggregates)),
    'Chart aggregation probes',
  );
  sameSet(new Set(Object.keys(web.palettes)), new Set(Object.keys(web.colors)), 'Chart palettes');
  for (const type of web.charts) {
    const grouped = type === 'stacked-bar' ? ' and stack by g' : '';
    rows.push(
      entry(
        'chart.type.' + type,
        13,
        sources.charts,
        sales,
        'With page one partially read, plot ' +
          type +
          ' using X=x, Y=sum(y)' +
          grouped +
          ', inspect tooltips in fullscreen, save and copy scaled PNGs in both themes and return to the grid',
        'The three categories total 14950, 15050 and 15150, sum 45150. Both images match axes or legend, title, background, scaled dimensions and marks',
        'Page, selection and reader position remain usable and the saved chart type reopens',
        'every chart family has one target for every value and no invalid geometry',
      ),
    );
    for (const [state, sql, expected] of [
      [
        'empty',
        'SELECT 1 AS x, 2 AS y WHERE false',
        'No residual marks, bogus totals or stale tooltip',
      ],
      [
        'nulls',
        'SELECT * FROM (VALUES (1,4),(1,NULL),(NULL,50),(2,9)) t(x,y)',
        'Only non-null X keys appear with sums 4 and 9',
      ],
      [
        'large',
        'SELECT i AS x, i+1 AS y FROM range(1000000) t(i)',
        'The data limit is explicit without silently losing categories or reporting partial totals as complete',
      ],
    ]) {
      rows.push(
        entry(
          'chart.type.' + type + '.' + state,
          13,
          sources.charts,
          sql,
          'Replace a populated ' +
            type +
            ' with this result using X=x, Y=sum(y), inspect labels and hover targets, then return to Table',
          expected,
          'The table retains its own data and paging, a later small chart renders normally',
          'chart keeps duplicate headings distinct and tolerates empty and non-finite results',
          state === 'empty' ? 'empty' : state === 'large' ? 'error' : 'main',
        ),
      );
    }
  }
  for (const [value, label] of Object.entries(web.aggregates)) {
    rows.push(
      entry(
        'aggregate.' + value,
        13,
        sources.charts,
        sales,
        'Select X=x and Y=y, choose ' + label + ' in a line chart and sort by X ascending',
        'The full source produces ' + aggregates[value] + ' for X=0,1,2',
        'The same values reappear after paging and returning to the chart',
        'chart aggregates exclude NULL keys and apply numeric sorts before formatting',
      ),
    );
  }
  for (const [key, label] of Object.entries(web.palettes)) {
    rows.push(
      entry(
        'palette.' + key,
        13,
        sources.colors,
        sales,
        'Group by g, choose ' +
          label +
          ', inspect the first two series, legend, tooltip, PNG and reopened chart',
        'Legend and series use the ordered palette beginning ' +
          web.colors[key].slice(0, 2).join(', ') +
          ' with readable text in both themes',
        'The color choice persists only for the edited chart',
      ),
    );
  }
  return rows;
}

export function matrix() {
  const web = registries();
  return [
    ...statementCases(),
    ...menus(web),
    ...imports(web),
    ...exportsAndConversions(web),
    ...charts(web),
    ...connectors(web),
    ...editorCases(),
  ];
}
