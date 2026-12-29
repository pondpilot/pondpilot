// Inputs are sent to the isolated desktop. All expected values stay on the host.
// The verifier uses this same reviewed order to replay the observed events.
import { check, coverage, sameSet, tsv, unique } from './source.mjs';

const text = (value) => (value == null ? null : String(value));
const grid = (columns, rows, types) => ({
  headers: columns.split(' '),
  rows: rows.map((row) => row.map(text)),
  ...(types && { types: types.split(' ') }),
});
const complete = grid('Result', [['All statements executed successfully']], 'VARCHAR');
const pair = grid(
  'id amount',
  [
    [1, 10],
    [2, 20],
  ],
  'INTEGER INTEGER',
);
const defaults = (db = 'pondpilot', schema = 'main') =>
  grid('db schema', [[db, schema]], 'VARCHAR VARCHAR');
const readDefaults = 'SELECT current_database() AS db, current_schema() AS schema';
const selectPair = 'SELECT id, amount FROM q ORDER BY id';
const setup =
  'CREATE TABLE q(id INTEGER, amount INTEGER); INSERT INTO q VALUES (1,10),(2,20); ' +
  'CREATE TABLE sql_guard(i INTEGER); ' +
  selectPair;
const frame = { frame: 'frame.png' };
const alternate = { frame: 'selection.png', button: 'Run selection' };
const neighbor = 'INSERT INTO sql_guard VALUES (9);\n';
const attachment = "ATTACH 'approved.duckdb' AS ext (READ_ONLY)";
const approval = 'Attach read-only';
const declined = "ATTACH 'service0.duckdb' AS declined (READ_ONLY)";
const mutation = 'INSERT INTO q VALUES (77,77); ';
const intro = '-- probe\n/* scope */ ';
const marker = 'SELECT i FROM isolated_marker';
const background = 'SELECT sum(hash(i)) AS total FROM range(1000000000000) t(i)';
const start = (expect = {}) => ({ op: 'launch', expect });
const stop = { op: 'quit' };
const trial = (fixture, ...commands) => ({ fixture, commands: [start(), ...commands, stop] });
const query = (text, expect, options = {}) => ({
  op: 'query',
  text,
  button: 'Run all',
  ...options,
  expect,
});
const tab = (target = 'Create new query', expect = {}) => ({ op: 'tab', target, expect });
const choose = (target) => ({ op: 'choose', target, expect: { selector: target } });
const cancel = (target = 'Cancel', options = {}) => ({
  op: 'cancel',
  target,
  ...options,
  expect: { cancelled: true },
});
const error = (line, statement, reason) => ({ error: { line, statement, reason } });
const busy = (text) => query(text, { running: true }, { busy: true });
const count = (name) => 'SELECT count(*) AS n FROM ' + name;
const one = (column, value) => grid(column, [[value]]);
const none = one('n', 0);

const results = {
  CALL: grid('cid name type notnull dflt_value pk', [
    [0, 'id', 'INTEGER', false, null, false],
    [1, 'amount', 'INTEGER', false, null, false],
  ]),
  DESCRIBE: grid('column_name column_type null key default extra', [
    ['id', 'INTEGER', 'YES', null, null, null],
    ['amount', 'INTEGER', 'YES', null, null, null],
  ]),
  SHOW: grid('name', [['guarded'], ['q'], ['sql_guard']]),
  PIVOT: grid('1 2', [[10, 20]]),
  UNPIVOT: grid('id metric v', [
    [1, 'amount', 10],
    [2, 'amount', 20],
  ]),
  FROM: grid('amount', [[20], [10]]),
  EXPLAIN: { explain: true },
  SELECT: pair,
  SUMMARIZE: { summary: true },
  WITH: one('total', 30),
};

function audit(type, rollback) {
  const applied = rollback ? '' : type;
  const deleted = applied === 'DROP';
  const added = applied === 'ALTER';
  const created = applied === 'CREATE';
  const attached = (type === 'ATTACH' && !rollback) || (type === 'DETACH' && rollback);
  const data = {
    DELETE: [[2, 20]],
    TRUNCATE: [],
    INSERT: [
      [1, 10],
      [2, 20],
      [3, 30],
    ],
    UPDATE: [
      [1, 10],
      [2, 21],
    ],
  }[applied] ?? [
    [1, 10],
    [2, 20],
  ];
  const layout =
    "SELECT string_agg(column_name || ' ' || data_type, ', ' ORDER BY ordinal_position) " +
    "FROM information_schema.columns WHERE table_catalog='pondpilot' AND table_schema='main' AND table_name='q'";
  const objects =
    "SELECT string_agg(table_name, ',' ORDER BY table_name) FROM information_schema.tables " +
    "WHERE table_catalog='pondpilot' AND table_schema='main'";
  const pairs = (name) => "SELECT string_agg(id || '=' || amount, ',' ORDER BY id) FROM " + name;
  const fields = [
    [
      'objects',
      objects,
      ['guarded', created && 'other_q', !deleted && 'q', 'sql_guard'].filter(Boolean).join(','),
    ],
    [
      'layout',
      layout,
      deleted ? null : 'id INTEGER, amount INTEGER' + (added ? ', ok BOOLEAN' : ''),
    ],
    ['neighbors', 'SELECT count(*) FROM sql_guard', 0],
    ['witness', 'SELECT witness FROM guarded', 17],
    [
      'external_dbs',
      "SELECT count(*) FROM duckdb_databases() WHERE database_name='ext'",
      attached ? 1 : 0,
    ],
    ['db', 'SELECT current_database()', 'pondpilot'],
    ['schema', 'SELECT current_schema()', 'main'],
  ];
  if (!deleted)
    fields.push(
      ['pairs', pairs('q'), data.map((row) => row.join('=')).join(',') || null],
      ['n', 'SELECT count(*) FROM q', data.length],
      [
        'total',
        'SELECT sum(amount) FROM q',
        data.length ? data.reduce((sum, row) => sum + row[1], 0) : null,
      ],
    );
  if (added) fields.push(['truth', 'SELECT count(*) FROM q WHERE ok', 2]);
  if (created) fields.push(['copied', pairs('other_q'), '1=10,2=20']);
  if (attached) fields.push(['answer', 'SELECT answer FROM ext.main.probe', 42]);
  if (applied === 'COMMENT_ON')
    fields.push([
      'note',
      "SELECT comment FROM duckdb_tables() WHERE database_name='pondpilot' AND schema_name='main' AND table_name='q'",
      'sample',
    ]);
  if (applied === 'SET' || applied === 'RESET')
    fields.push(['variable', "SELECT getvariable('test_n')", applied === 'SET' ? 7 : null]);
  const sql = 'SELECT ' + fields.map(([alias, sql]) => '(' + sql + ') AS ' + alias).join(', ');
  return query(sql, {
    ...grid(fields.map(([alias]) => alias).join(' '), [fields.map(([, , v]) => v)]),
    audit: true,
  });
}

const variable = "SELECT getvariable('test_n') AS v";
function statementTrial({ type, sql, policy }, mode) {
  const rollback = mode === 'rollback';
  const selection = mode === 'selection';
  const denied = policy === 'deny';
  const other = ['ROLLBACK', 'ABORT', 'FORCE_CHECKPOINT'].includes(type);
  const extension = ['LOAD', 'INSTALL'].includes(type);
  const events = [query(setup, pair)];
  if (type === 'DETACH')
    events.push(
      query(attachment, complete, { approval }),
      query('SELECT answer FROM ext.main.probe', one('answer', 42)),
    );
  if (type === 'RESET') events.push(query('SET VARIABLE test_n = 7; ' + variable, one('v', 7)));
  if (type === 'USE')
    events.push(
      query('USE memory; ' + readDefaults, { ...defaults('memory'), selector: 'memory.main' }),
    );
  if (other)
    events.push(
      tab(),
      query('CREATE TEMP TABLE isolated_marker AS SELECT 17 AS i; ' + marker, one('i', 17)),
      busy(background),
      tab('Probe', { running: true }),
    );
  const statement = (denied ? mutation : '') + sql;
  const document = rollback
    ? sql + ';\nINSERT INTO absent_target VALUES (1)'
    : (selection ? neighbor : intro) + statement;
  const expected = rollback
    ? error(2, 2, 'absent_target')
    : denied
      ? error(
          2,
          2,
          type === 'UNKNOWN'
            ? 'Parser Error: .*UNRECOGNIZED'
            : 'not permitted in a workspace script',
        )
      : policy === 'result'
        ? results[type]
        : complete;
  check(expected, 'No installed SQL expectation for ' + type);
  const capture = rollback ? { frame: 'rollback.png' } : selection ? alternate : frame;
  events.push(
    query(document, expected, {
      ...capture,
      ...(extension && { extensions: true }),
      ...(type === 'ATTACH' && { approval }),
    }),
  );
  if (!rollback && type === 'ATTACH')
    events.push(
      query('SELECT answer FROM ext.main.probe', one('answer', 42)),
      query('INSERT INTO ext.main.probe VALUES (77)', error(1, 1, 'read.only')),
    );
  if (type === 'CHECKPOINT')
    events.push(
      query(mutation + sql, error(1, 2, 'CHECKPOINT separately')),
      stop,
      start({ restored: true }),
    );
  if (type === 'ANALYZE') events.push(query('EXPLAIN SELECT * FROM q', { explain: true }));
  if (type === 'SELECT')
    events.push(
      query('SELECT * FROM (' + sql + ') AS sub LIMIT 1 OFFSET 1', grid('id amount', [[2, 20]])),
    );
  events.push(audit(type, rollback));
  if (type === 'SET')
    events.push(tab(), query(variable, one('v', null)), tab('Probe'), query(variable, one('v', 7)));
  if (type === 'BEGIN_TRANSACTION')
    events.push(
      query('INSERT INTO q VALUES (3,30); SELECT count(*) AS n FROM q', one('n', 3)),
      tab(),
      query(
        selectPair,
        grid('id amount', [
          [1, 10],
          [2, 20],
          [3, 30],
        ]),
      ),
    );
  if (other) events.push(tab('query', { running: true }), cancel(), query(marker, one('i', 17)));
  return trial(
    type === 'DETACH' ? 'attached' : type === 'IMPORT_DATABASE' ? 'import' : 'guarded',
    ...events,
  );
}

export function sqlProcedures(
  probes = tsv(coverage + 'statements.tsv', 'type group policy sql expected'),
) {
  unique(probes, 'type', 'SQL probe');
  sameSet(
    new Set(probes.filter((p) => p.policy === 'result').map((p) => p.type)),
    new Set(Object.keys(results)),
    'Installed SQL result matrix',
  );
  const statements = Object.fromEntries(
    probes.map((probe) => {
      const id = 'statement.' + probe.type.toLowerCase().replaceAll('_', '-');
      const modes = [
        'comments',
        'selection',
        ...(probe.policy === 'transaction' ? ['rollback'] : []),
      ];
      return [id, modes.map((mode) => statementTrial(probe, mode))];
    }),
  );
  return { ...statements, ...sessionCases() };
}

export function sqlInputs(procedures) {
  return Object.fromEntries(
    Object.entries(procedures).map(([id, trials]) => [
      id,
      trials.map(({ fixture, commands }) => ({
        fixture,
        commands: commands.map(({ expect: _expect, ...command }) => command),
      })),
    ]),
  );
}

// Use a different kind of transient state in each tab. A badge based only on
// CREATE TEMP, or only on SET VARIABLE, would miss the other restored tab.
function restartSession() {
  const inspect =
    "SELECT current_database() AS db, current_schema() AS sc, current_setting('search_path') AS path, " +
    "getvariable('epoch') AS epoch, (SELECT count(*) FROM duckdb_tables() WHERE temporary AND table_name='t') AS temps";
  const result = (schema, epoch, temps) =>
    grid('db sc path epoch temps', [['pondpilot', schema, 'pondpilot.' + schema, epoch, temps]]);
  const defaultsFor = (schema) => ({
    selector: 'pondpilot.' + schema,
    defaults: { catalog: 'pondpilot', schema, search_path: 'pondpilot.' + schema },
  });
  const live = (schema, epoch, temps) => ({
    ...result(schema, epoch, temps),
    ...defaultsFor(schema),
    reset: false,
    used: epoch !== null || temps !== 0,
  });
  const preview = (schema, epoch, temps) => ({
    ...defaultsFor(schema),
    previewRows: result(schema, epoch, temps).rows,
    preview: true,
    used: epoch !== null || temps !== 0,
    reset: epoch !== null || temps !== 0,
  });
  const explanation = (schema, epoch, temps, frame) => ({
    op: 'explanation',
    target: 'Session reset',
    frame,
    expect: preview(schema, epoch, temps),
  });
  return trial(
    'script',
    query(
      'CREATE SCHEMA s; USE pondpilot.s; CREATE TEMP TABLE t AS SELECT 42 AS v; SELECT * FROM t',
      { ...one('v', 42), ...defaultsFor('s'), used: true, reset: false },
    ),
    tab('Create new query', { blank: true, reset: false, used: false }),
    query('USE pondpilot.main; SET VARIABLE epoch=2; ' + inspect, live('main', 2, 0)),
    tab('Probe'),
    query(inspect, live('s', null, 1)),
    tab('query'),
    query(inspect, live('main', 2, 0)),
    stop,
    start(preview('main', 2, 0)),
    explanation('main', 2, 0, 'frame.png'),
    tab('Create new query', { blank: true, reset: false, used: false }),
    query(inspect, live('main', null, 0)),
    tab('query', preview('main', 2, 0)),
    query(inspect, live('main', null, 0), { frame: 'cleared.png' }),
    tab('Probe', preview('s', null, 1)),
    explanation('s', null, 1, 'schema.png'),
    query(
      'SELECT * FROM t',
      {
        ...error(1, 1, 'Table with name t does not exist'),
        ...defaultsFor('s'),
        reset: true,
        preview: false,
        used: true,
      },
      { frame: 'missing.png' },
    ),
    query(inspect, live('s', null, 0), { frame: 'clean.png' }),
    stop,
    start(preview('s', null, 0)),
    tab('query', preview('main', null, 0)),
    query(readDefaults, { ...defaults(), ...defaultsFor('main'), reset: false, used: false }),
  );
}

function sessionCases() {
  const script = (...commands) => [trial('script', ...commands)];
  const t = 'CREATE TABLE t(i INTEGER)';
  const read = 'SELECT * FROM t';
  const name = 'SELECT answer FROM t';
  const makeTemp = (v) =>
    query('CREATE TEMP TABLE t AS SELECT ' + v + ' AS answer; ' + name, one('answer', v));
  const useMemory = { ...defaults('memory'), selector: 'memory.main' };
  const here = { ...defaults(), selector: 'pondpilot.main' };
  const missing = 'missing_table';
  const empty = { empty: true };
  const blank = '  /* blank ; /* nested ; */ */  -- ;';
  const selected =
    "INSERT INTO t VALUES (1);\nSELECT 'a;🦆' AS phrase /* ; */;\nSELECT 42 AS answer";
  const phrase = one('phrase', 'a;🦆');
  const badBatch =
    'INSERT INTO t VALUES (1);\nUSE memory;\nINSERT INTO pondpilot.main.t VALUES (2);\nSELECT * FROM missing_table';
  const newTab = tab('Create new query', { selector: 'pondpilot.main', blank: true });
  const noTemps = query(
    'SELECT count(*) AS n FROM duckdb_tables() WHERE temporary AND NOT internal',
    none,
  );
  const approved = query(attachment, complete, { approval, review: 'approve.png' });
  const items = query('SELECT id FROM ext.main.items', {
    ...one('id', 1),
    databases: ['ext', 'pondpilot'],
  });
  const confirmDefaults = query(readDefaults, { ...here, persisted: 'pondpilot.main' });
  const reject = query(
    'INSERT INTO t VALUES (77); ' + declined,
    { declined: true },
    { approval: 'Cancel', review: 'decline.png', frame: 'cancelled.png' },
  );
  const inspect = (hasAccess) =>
    query(
      'SELECT count(*) AS mutations, ' +
        "(SELECT count(*) FROM duckdb_databases() WHERE database_name='declined') AS unapproved, " +
        "(SELECT count(*) FROM duckdb_databases() WHERE database_name='ext' AND readonly) AS authorized FROM t",
      {
        ...grid('mutations unapproved authorized', [[0, 0, hasAccess ? 1 : 0]]),
        databases: hasAccess ? ['ext', 'pondpilot'] : ['pondpilot'],
        noDeclinedHandle: true,
      },
      frame,
    );
  const tree = {
    op: 'tree',
    target: 'pondpilot',
    table: 'ddl_probe',
    schema: 's',
    frame: 'tree.png',
    expect: { selector: 'memory.main', persisted: 'memory.main' },
  };
  const sorted = { ...one('i', 1), order: [1] };
  return {
    '0c2619fcd564f1a9': [restartSession()],
    // The installed native session pool has 45 script slots. Keep the last
    // SELECT in flight long enough to observe the eviction notice, and use
    // the explorer to reach tabs beyond the visible tab strip.
    a229d313847f0809: script(
      query(
        'USE memory; CREATE TEMP TABLE evicted_t AS SELECT 42 AS answer; SELECT 1;',
        one('1', 1),
      ),
      ...Array.from({ length: 44 }, (_, i) => [
        tab(),
        i === 1
          ? query(
              'CREATE TEMP TABLE neighbor AS SELECT 93 AS answer; SELECT answer FROM neighbor',
              one('answer', 93),
            )
          : query('SELECT ' + i + ';', one(String(i), i)),
      ]).flat(),
      tab(),
      query(
        'SELECT sum(hash(i)) AS n FROM range(1000000000000) t(i)',
        { running: true, evicted: true },
        { busy: true, ...frame },
      ),
      cancel(),
      {
        ...tab('Probe', { selector: 'memory.main', reset: true }),
        explorer: true,
        frame: 'badge.png',
      },
      query('SELECT * FROM evicted_t', error(1, 1, 'Table with name evicted_t does not exist')),
      query(readDefaults, useMemory),
      { ...tab('query_1', { reset: false }), explorer: true },
      query('SELECT answer FROM neighbor', one('answer', 93), { frame: 'retained.png' }),
    ),
    'session.missing': script(
      query(t, complete),
      approved,
      query('USE ext.main; ' + readDefaults, {
        ...defaults('ext'),
        selector: 'ext.main',
        persisted: 'ext.main',
      }),
      stop,
      start({ restored: true, selector: 'ext.main', persisted: 'ext.main' }),
      query('INSERT INTO t VALUES (7); ' + readDefaults, { missing: true }, frame),
      choose('memory.main'),
      query(readDefaults, { ...useMemory, persisted: 'memory.main' }, { frame: 'recovered.png' }),
      query(count('pondpilot.main.t'), none),
    ),
    'sql.error-span': script(
      query(
        '-- α🦆\n/* 東京 */\nSELECT 1;\nSELECT * FROM missing_relation',
        error(4, 2, 'Catalog Error: Table with name missing_relation does not exist'),
        { button: 'Run selection', multiline: true, ...frame },
      ),
      { op: 'highlight', target: 'Show in editor', frame: 'source.png', expect: {} },
    ),
    e6006844b99195ef: [
      trial(
        'guarded',
        query('SELECT witness FROM guarded', one('witness', 17)),
        approved,
        query('SELECT id FROM ext.main.items', { ...one('id', 1), databases: ['ext', 'pondpilot'] }),
        query('UPDATE ext.main.items SET id=99', error(1, 1, 'read.only'), {
          frame: 'readonly.png',
        }),
        query('DROP VIEW pondpilot.main.guarded', error(1, 1, 'protected'), frame),
        query(
          'SELECT id, witness FROM ext.main.items CROSS JOIN pondpilot.main.guarded',
          { ...grid('id witness', [[1, 17]]), databases: ['ext', 'pondpilot'] },
          { frame: 'intact.png' },
        ),
      ),
    ],
    'sql.readback': script(
      query(
        'CREATE SCHEMA s; USE pondpilot.s; ' + readDefaults,
        { ...defaults('pondpilot', 's'), selector: 'pondpilot.s', persisted: 'pondpilot.s' },
        { frame: 'schema.png' },
      ),
      choose('memory.main'),
      query(readDefaults, useMemory),
      query(
        'CREATE TABLE pondpilot.s.ddl_probe(i INTEGER)',
        { ...complete, selector: 'memory.main', persisted: 'memory.main' },
        frame,
      ),
      tree,
      stop,
      start({ restored: true, selector: 'memory.main', persisted: 'memory.main' }),
      { ...tree, frame: 'reopened.png' },
      query(
        'SELECT table_catalog, table_schema, table_name, column_name, data_type FROM information_schema.columns ' +
          "WHERE table_name='ddl_probe'",
        grid('table_catalog table_schema table_name column_name data_type', [
          ['pondpilot', 's', 'ddl_probe', 'i', 'INTEGER'],
        ]),
      ),
    ),
    'sql.no-replay': script(
      query(t, complete),
      query('INSERT INTO t VALUES (1); SELECT i FROM t ORDER BY i', one('i', 1), frame),
      { op: 'sort', target: 'Alt+Down', expect: sorted, frame: 'sorted.png' },
      { op: 'refresh', expect: sorted },
      { op: 'export', target: 'Export', expect: sorted },
      tab(),
      tab('Probe', sorted),
      stop,
      start({ restored: true, order: [1] }),
      tab('query'),
      query('SELECT i, count(*) OVER () AS n FROM t', grid('i n', [[1, 1]]), {
        frame: 'audit.png',
      }),
    ),
    'access.attach': script(
      query(t, complete),
      approved,
      items,
      query('INSERT INTO ext.main.items VALUES (2)', error(1, 1, 'read.only'), {
        frame: 'readonly.png',
      }),
      items,
      reject,
      items,
      inspect(true),
    ),
    'access.cancel': script(
      query(t, complete),
      query('SELECT 42 AS prior', one('prior', 42)),
      reject,
      query('SELECT * FROM declined.main.fees', error(1, 1, 'declined|fees'), {
        frame: 'unavailable.png',
      }),
      inspect(false),
    ),
    'session.unavailable': script(
      query(t, complete),
      confirmDefaults,
      tab(),
      confirmDefaults,
      tab('Probe'),
      approved,
      items,
      query(
        'USE ext.unknown_schema',
        {
          ...error(1, 1, 'unknown_schema'),
          selector: 'pondpilot.main',
          persisted: 'pondpilot.main',
        },
        frame,
      ),
      confirmDefaults,
      tab('query'),
      confirmDefaults,
      stop,
      start({ restored: true, selector: 'pondpilot.main', persisted: 'pondpilot.main' }),
      confirmDefaults,
      tab('Probe', { selector: 'pondpilot.main', persisted: 'pondpilot.main' }),
      confirmDefaults,
    ),
    'session.fresh': script(
      newTab,
      newTab,
      query(readDefaults, here, frame),
      tab('query', { selector: 'pondpilot.main' }),
      query(readDefaults, here),
      noTemps,
      tab('query_1'),
      noTemps,
    ),
    'session.same-name': script(
      makeTemp(42),
      tab(),
      makeTemp(84),
      tab('Probe'),
      query(name, one('answer', 42), frame),
      tab('query'),
      query(name, one('answer', 84)),
      tab('Probe'),
      query(name, one('answer', 42)),
      tab('query'),
      query(name, one('answer', 84)),
      tab(),
      query("SELECT count(*) AS n FROM duckdb_tables() WHERE table_name='t'", none),
      stop,
      start({ restored: true }),
      tab('Probe'),
      query(name, error(1, 1, 'Table with name t does not exist')),
    ),
    '22b5f6a5398a52f4': script(
      query(
        'USE memory; CREATE TEMP TABLE t AS SELECT 42 AS answer; SELECT * FROM t;',
        one('answer', 42),
      ),
      tab(),
      query(read, error(1, 1, 'Table with name t does not exist'), frame),
      tab('Probe'),
      query(read, one('answer', 42)),
    ),
    e74b6f37515e4c6d: script(
      query('USE memory; ' + readDefaults + ';', useMemory),
      stop,
      start({ restored: true, selector: 'memory.main' }),
      query(readDefaults + ';', useMemory, frame),
    ),
    ed00c35baf78a0c2: script(
      newTab,
      choose('memory.main'),
      query('SELECT current_database() AS db;', one('db', 'memory'), frame),
      tab('Probe'),
      query(readDefaults, here),
    ),
    '4d2d36bc735654db': script(
      query(
        'USE memory; CREATE SCHEMA IF NOT EXISTS s1; CREATE SCHEMA IF NOT EXISTS s2; ' +
          "CREATE OR REPLACE TABLE s2.search_path_probe AS SELECT 7 AS value; SET search_path = 's1,s2'; " +
          'SELECT * FROM search_path_probe;',
        one('value', 7),
      ),
      query('SELECT * FROM search_path_probe;', one('value', 7), frame),
      query("SELECT current_setting('search_path') AS path", one('path', 'memory.s1,memory.s2')),
    ),
    a2022880062653af: script(
      query('SELECT range AS value FROM range(100000);', { range: 100000 }),
      stop,
      start({ restored: true }),
      query('SELECT 123 AS value;', one('value', 123), frame),
      tab(),
      query('SELECT 17 AS marker', one('marker', 17)),
      tab('Probe', one('value', 123)),
    ),
    f881097c6fe8f2a9: script(
      newTab,
      query('select 1', grid('1', [[1]], 'INTEGER'), frame),
      tab('Probe', { blank: true }),
      tab('query', one('1', 1)),
    ),
    '7b6430cb4dff6384': script(
      query(
        "SET VARIABLE my_var = 30; SELECT 20 + getvariable('my_var') AS total",
        one('total', 50),
        frame,
      ),
      tab(),
      query("SELECT getvariable('my_var') AS v", one('v', null)),
    ),
    f30564310d95d338: script(
      query(
        "SET VARIABLE greeting = 'Hello, DuckDB!'; SELECT getvariable('greeting') AS message",
        one('message', 'Hello, DuckDB!'),
        frame,
      ),
      tab(),
      query("SELECT getvariable('greeting') AS v", one('v', null)),
    ),
    '7e5cb143082761c7': script(
      query(
        'SET VARIABLE x = 10; SET VARIABLE y = 20; SET VARIABLE z = 30; ' +
          "SELECT getvariable('x') + getvariable('y') + getvariable('z') AS sum",
        one('sum', 60),
        frame,
      ),
      query(
        "SELECT getvariable('x') AS x, getvariable('y') AS y, getvariable('z') AS z",
        grid('x y z', [[10, 20, 30]]),
      ),
    ),
    '74f5e75120212dc1': script(
      query(
        'CREATE TABLE test_table(id INTEGER,value INTEGER); INSERT INTO test_table VALUES (1,100); ' +
          "SET VARIABLE multiplier = 5; UPDATE test_table SET value = value * getvariable('multiplier'); SELECT * FROM test_table",
        grid('id value', [[1, 500]]),
        frame,
      ),
      { op: 'refresh', expect: grid('id value', [[1, 500]]) },
      tab(),
      query('SELECT * FROM test_table', grid('id value', [[1, 500]])),
    ),
    'sql.empty': script(
      query('SELECT 42 AS prior', one('prior', 42)),
      query(blank, empty, { empty: true, ...frame }),
      query(blank + ' ', empty, { empty: true, button: 'Run current', frame: 'current.png' }),
    ),
    'sql.selection': script(
      query(t, complete),
      query(selected, phrase, { button: 'Run current', middle: true, frame: 'current.png' }),
      query(count('t'), none),
      query(selected, phrase, { ...alternate, middle: true }),
      query(count('t'), none),
      query(selected, one('answer', 42), frame),
      query('SELECT i FROM t', one('i', 1)),
    ),
    'sql.invalid-final': script(
      query(t, complete),
      query(
        'INSERT INTO t VALUES (1);\nSELECT absent_column FROM t',
        error(2, 2, 'absent_column'),
        frame,
      ),
      tab(),
      query(count('t'), none),
    ),
    'sql.pre-use': script(
      query(t, complete),
      query(
        'INSERT INTO t VALUES (1);\nUPDATE missing_table SET i = 7;\nUSE memory',
        error(2, 2, missing),
        frame,
      ),
      query(readDefaults, here),
      query(count('t'), none),
    ),
    'sql.post-use': script(
      query(
        'CREATE TABLE parent(i INTEGER); INSERT INTO parent VALUES (1); SELECT * FROM parent',
        one('i', 1),
      ),
      tab(),
      query(readDefaults, here),
      tab('Probe'),
      query(
        'INSERT INTO parent VALUES (2); USE memory; INSERT INTO pondpilot.main.parent VALUES (3); SELECT * FROM missing_table',
        error(1, 4, missing),
        frame,
      ),
      query(readDefaults, useMemory),
      tab('query'),
      query(readDefaults, here),
      query(
        'SELECT i, sum(i) OVER () AS total FROM parent ORDER BY i',
        grid('i total', [
          [1, 3],
          [2, 3],
        ]),
      ),
    ),
    'sql.cancel': script(
      query(t, complete),
      busy(
        'INSERT INTO t SELECT CAST(sum((i+j)%2) % 77 AS INTEGER) FROM range(10000000) t(i), range(500000) s(j)',
      ),
      cancel('Alt+Q', frame),
      query(count('t'), none),
      tab(),
      query(count('t'), none),
      tab('Probe', { ...none }),
    ),
    '67cd37951b4824de': script(
      query(t, complete),
      query(badBatch, error(4, 4, missing), frame),
      query('SELECT i FROM pondpilot.main.t', one('i', 1)),
      { op: 'refresh', expect: one('i', 1) },
      tab(),
      query('SELECT i FROM pondpilot.main.t', one('i', 1)),
    ),
    'duck.fresh-checkpoint': script(
      query('CREATE TABLE persisted_probe AS SELECT 42 AS answer', complete),
      query('CHECKPOINT pondpilot', complete),
      stop,
      start({ restored: true }),
      query('SELECT answer FROM persisted_probe', grid('answer', [[42]], 'INTEGER'), frame),
    ),
  };
}
