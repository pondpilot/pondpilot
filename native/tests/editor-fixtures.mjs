import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import * as web from '@pondpilot/flowscope-core/wasm/flowscope_wasm.js';
import { build } from 'esbuild';

// Use the same WASM installed for the web editor. A changed package must be
// reviewed against the native engine before accepting new fixture results.
const wasm = import.meta.resolve('@pondpilot/flowscope-core/wasm/flowscope_wasm_bg.wasm');
web.initSync({ module: readFileSync(new URL(wasm)) });
assert.equal(web.get_version(), '0.7.0');

const schema = {
  tables: [{ name: 'data', columns: [{ name: 'region' }, { name: 'order_month' }] }],
};
const cases = [
  { id: 'split', sql: "-- intro;\nSELECT 'a;🦆' AS value; /* ; */ SELECT 2;" },
  { id: 'cte', sql: 'WITH item AS (SELECT 1 AS n) SELECT item.n FROM item;' },
  { id: 'unicode', sql: "WITH café AS (SELECT '🦆' AS 名称) SELECT café.名称 FROM café;" },
  { id: 'quoted', sql: 'SELECT "a;b", "a""b" FROM "source; file";' },
  { id: 'malformed', sql: 'SELECT foo FROM (' },
  { id: 'lint', sql: 'SELECT a,b FROM t' },
  { id: 'keyword', sql: 'SELECT * FR', before: 'SELECT * FR' },
  { id: 'alias', sql: 'SELECT d.reg FROM data d', before: 'SELECT d.reg' },
  { id: 'suffix', sql: 'SELECT d.order_x FROM data d', before: 'SELECT d.orde' },
  { id: 'utf8-offset', sql: "SELECT '🦆', d.reg FROM data d", before: "SELECT '🦆', d.reg" },
  { id: 'quoted-id', sql: 'SELECT "orde" FROM data', before: 'SELECT "orde' },
  { id: 'function', sql: 'SELECT * from abs', before: 'SELECT * from abs' },
];
const fixtures = cases.map(({ id, sql, before }) => {
  const request = {
    dialect: 'duckdb',
    sql,
    options: { lint: { enabled: true, disabledRules: ['LINT_AM_004'] } },
  };
  const input = JSON.stringify(request);
  const { statements } = JSON.parse(web.split_statements_json(input));
  const { issues } = JSON.parse(web.analyze_sql_json(input));
  const diagnostics = issues
    .filter(({ code, severity }) => code.startsWith('LINT_') || severity === 'error')
    .map(({ code, severity, span }) => ({ code, severity, span: span ?? null }));
  if (!before) return { id, sql, statements, diagnostics };

  assert(sql.startsWith(before));
  const cursor = Buffer.byteLength(before);
  const { items, token } = JSON.parse(
    web.completion_items_json(JSON.stringify({ ...request, cursorOffset: cursor, schema })),
  );
  const first = items[0];
  const insert = first?.insertText;
  const edit = first
    ? Buffer.concat([
        Buffer.from(sql).subarray(0, token.span.start),
        Buffer.from(first.kind === 'keyword' ? insert.toUpperCase() : insert),
        // createCompletionRange in sql-editor.tsx supplies the whole token
        // for both normal and alternate acceptance.
        Buffer.from(sql).subarray(token.span.end),
      ]).toString()
    : sql;
  return { id, sql, statements, diagnostics, cursor, edit };
});
const target = new URL('./editor-cases.json', import.meta.url);
const output = JSON.stringify(fixtures, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(target, output);
else assert.equal(readFileSync(target, 'utf8'), output, 'Web editor fixtures changed');
console.log(
  'Verified ' + fixtures.length + ' FlowScope web fixtures with engine ' + web.get_version(),
);

const sqls = [
  'select distinct a,b from data',
  'select all 1;',
  'with recursive foo(a) as (values (1) union all select a+1 from foo where a<3) select * from foo',
  'set variable z=123; use db; reset variable z;',
  'select a, case when x=1 then case when y=0 then 2 else 5 end when x=2 then 1 else null end as z from t',
  'select count(*) over() as n, sum(v) over (partition by id) as s from t;',
  'select $1, ?;',
  'select 1 as key, 1 as value, 1 as replace;',
  'select * from t order by all;',
  'select 1; --inline',
  'select * from t where a not in (1,2,3,4,5)',
  "select date '2024-01-01' + interval '1 day' as dt;",
  'select case x when 1 then 2 else 3 end from t;',
  'insert or replace into t(a,b) values(1,2);',
  'select 1 from range(10) as t(i);',
  'select y from x where z is null and (counter>0 or counter<0)',
  'select distinct on (x) x, y from t order by x, y;',
  'select 1 as first, 2 as last, 3 as session',
  'select x as id from t where x is distinct from y;',
  'set threads=4; reset threads;',
  "select $$x';$$, 'a | b', [1,2] from foo",
  'select count(*) over (partition by region order by ts) from data;',
  'select case when active and total>0 then amount else 0 end as score from data',
  "select case when x>5 then 'hi' else 'lo' end as v from data",
  'with a as (select x from data), b as (select y from t) select a.x,b.y from a left join b on a.id=b.id and b.v=2',
  'select * from a join b using (id) where a.id in (1,2,3) and b.n between 1 and 3',
  'select x::int,sum(v) over(partition by a order by ts rows between unbounded preceding and current row) as run from t qualify rank() over(order by ts)=1',
  "select list_transform([1,2,3], x -> x * 2) as vals, {'a':42} as payload;",
  'create temp table items as select 42 as id; insert into items values (1),(2); update items set x=1,y=2 where id=1; delete from items where id=2; drop table items;',
  'create or replace view demo as select * from data;',
  "select * from read_csv('file.csv', header=true, delim=',') order by 1 limit 10 offset 2;",
  'select 1 union all select 2 except select 3',
  'select * from (select x, y from data where x>99) t',
  'select sum(x) filter (where active) from data',
  'select cast(3.14 as decimal(5,2)), -2, 1+2, (x+y)*3 from t',
  'select 1 -- hello\nfrom data; -- next\nselect 2;',
  '-- intro\nselect x, /* keep */ y from data',
  "select 'a;🦆',1+2 as x; -- then\nselect * from tbl;",
  'select 1 as value,2 as region,3 as date from data;',
  'from data select * where foo is not null',
  'select * exclude (a,b) replace (x+1 as x) from data group by all',
  'select * from data where x in (select y from other) order by y desc nulls last;',
  'create table people(id int primary key,name varchar not null);',
  'describe data; show tables; summarize select * from data;',
  'select 1;select 2;select 3;',
  'select abs(x), lower(name), coalesce(a,b,c) from sales group by 1,2,3 having x>2',
  'with item as (select 1 as n) select item.n from item',
  'select $1 as price, $x as x, ? as foo',
  "select 'unterminated",
  'select foo from (',
];
// Bundle the web helper exactly as imported by the product. Importing the
// TypeScript file directly depends on Node's package type inference.
const module = await build({
  stdin: {
    contents: [
      'export { formatSQLSafe } from "../../src/utils/sql-formatter.ts";',
      'export { getFixableIssues, collectAllFixEdits, shouldDisplayLintIssue } from "../../src/utils/lint-config.ts";',
    ].join('\n'),
    resolveDir: import.meta.dirname,
  },
  format: 'esm',
  platform: 'node',
  bundle: true,
  write: false,
});
const encoded = Buffer.from(module.outputFiles[0].contents).toString('base64');
const { formatSQLSafe, getFixableIssues, collectAllFixEdits, shouldDisplayLintIssue } =
  await import('data:text/javascript;base64,' + encoded);
const formats = sqls.map((sql) => {
  const { success, result } = formatSQLSafe(sql);
  return { sql, success, result };
});
const formatTarget = new URL('./editor-format.json', import.meta.url);
const formatOutput = JSON.stringify(formats, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(formatTarget, formatOutput);
else
  assert.equal(readFileSync(formatTarget, 'utf8'), formatOutput, 'Web formatter fixtures changed');
console.log('Verified ' + formats.length + ' web formatter fixtures');

// Load the package's own byte-offset edit implementation. Its main entry
// uses extensionless imports that need the web bundler.
const { applyEdits } = await import(
  new URL('./types.js', import.meta.resolve('@pondpilot/flowscope-core'))
);
const fixes = [
  "select '🦆',1+2 from data",
  'SELECT a,b FROM t',
  'SELECT 1+2 AS x',
  'SELECT 1,2',
  'WITH x AS (SELECT 3+4) SELECT * FROM x',
  'SELECT 1   ',
  'SELECT n+1 from t WHERE id<5',
  'SELECT 1;\n',
  // The visible warning and hidden info diagnostic share an alias span.
  { sql: 'SELECT * FROM A a JOIN B b on a.id=b.id', filter: 'errors-warnings' },
  { sql: 'select distinct a from t group by a', filter: 'errors-warnings' },
  { sql: 'SELECT a,b FROM t', filter: 'errors' },
].map((fixture) => {
  const { sql, filter = 'all' } = typeof fixture === 'string' ? { sql: fixture } : fixture;
  const request = {
    sql,
    dialect: 'duckdb',
    options: { lint: { enabled: true, disabledRules: ['LINT_AM_004'] } },
  };
  const { issues } = JSON.parse(web.analyze_sql_json(JSON.stringify(request)));
  const markers = issues.filter(
    (i) => i.code.startsWith('LINT_') && i.span && shouldDisplayLintIssue(i.severity, filter),
  );
  const actions = markers.map(({ span }) => ({
    span,
    fixes: getFixableIssues(issues, span).map((item) => ({
      code: item.code,
      safe: item.autofix.applicability === 'safe',
      edit: applyEdits(sql, item.autofix.edits),
    })),
  }));
  let all = null;
  const edits = collectAllFixEdits(issues);
  if (edits.length) {
    try {
      all = applyEdits(sql, edits);
    } catch (error) {
      // PondPilot suppresses Fix all when provider edits would overlap.
      if (!(error instanceof Error && error.message.startsWith('Overlapping edits:'))) throw error;
    }
  }
  return { sql, filter, actions, all };
});
const fixTarget = new URL('./editor-fixes.json', import.meta.url);
const fixOutput = JSON.stringify(fixes, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(fixTarget, fixOutput);
else assert.equal(readFileSync(fixTarget, 'utf8'), fixOutput, 'Web lint actions changed');
console.log('Verified ' + fixes.length + ' web lint action fixtures');

// CompletionItemKind.Snippet controls the icon. Placeholder navigation is
// only enabled for InsertAsSnippet, which this SQL provider does not set.
const provider = readFileSync(
  new URL('../../src/features/editor/sql-editor.tsx', import.meta.url),
  'utf8',
);
const mapping = provider.match(/const suggestions = result\.items\.map\([\s\S]*?\}\)\);/)?.[0];
assert.match(mapping, /insertText: item\.insertText/);
assert.doesNotMatch(mapping, /insertTextRules/);
const controller = readFileSync(
  new URL(
    import.meta.resolve('monaco-editor/esm/vs/editor/contrib/suggest/browser/suggestController.js'),
  ),
  'utf8',
);
assert.match(
  controller,
  /!\(item\.completion\.insertTextRules & [^\n]+InsertAsSnippet[^\n]+\n\s*insertText = SnippetParser\.escape\(insertText\)/,
);
const snippetRequest = JSON.stringify({ sql: 'SELECT ', cursorOffset: 7, dialect: 'duckdb' });
const snippets = JSON.parse(web.completion_items_json(snippetRequest))
  .items.filter(({ kind }) => kind === 'snippet')
  .map(({ label, insertText }) => ({ label, insertText }));
const snippetTarget = new URL('./editor-snippets.json', import.meta.url);
const snippetOutput = JSON.stringify(snippets, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(snippetTarget, snippetOutput);
else assert.equal(readFileSync(snippetTarget, 'utf8'), snippetOutput, 'Web SQL snippets changed');
console.log('Verified ' + snippets.length + ' literal SQL snippet completions');
