// Only SQL and UI inputs cross the installation boundary. Replay expected
// row values, tab identities, ownership and cleanup on the host.
import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { file, installedHost } from './installed.mjs';
import { check, duckdb, root, sameSet, sha256 } from './source.mjs';

const step = (op, args = {}, expect = {}) => ({ command: { op, ...args }, expect });
const frame = (step, name = 'frame.png') => ({
  ...step,
  command: { ...step.command, frame: name },
});
const launch = (cores) => step('launch', cores ? { cores } : {});
const quit = (phase) => step('quit', phase ? { phase } : {});
const tab = (target, expect) => step('tab', { target }, expect);
const create = () => tab('Create new query');
const close = (target, phase) =>
  step('close', { target: 'Close ' + target, ...(phase ? { phase } : {}) });
const cancel = (phase) => step('cancel', { phase, target: 'Cancel' });
const refresh = (table) => step('refresh', { table });
const query = (text, expect) => step('query', { text }, expect);
const row = (headers, types, ...values) => ({
  headers: headers.split(' '),
  types: types.split(' '),
  rows: [values.map(String)],
  total: 1,
});
const single = (name, value) => row(name, 'INTEGER', value);
const answer = (value) => query('SELECT ' + value + ' AS answer', single('answer', value));
const pending = (text) => step('query', { text, phase: 'pending' });
const aggregate = 'SELECT sum(hash(i)) AS blocked FROM range(1000000000000) t(i)';
// The first page is cheap. The bounded tail provides a real, cancellable
// reader without any timing switches or delays in the application.
const stream = ({ cancel = false, overlap = false } = {}) =>
  step('query', {
    text:
      "SELECT i AS id, CASE WHEN i < 15000 THEN '' " +
      (overlap ? 'WHEN i < 500000 THEN md5(i::VARCHAR) ' : '') +
      'ELSE list_reduce(list_transform(range(' +
      (overlap ? 512 : 96) +
      '), lambda k: k::VARCHAR), lambda a,b: md5(a||b), i::VARCHAR) ' +
      'END AS digest FROM range(1000000) t(i)',
    phase: 'stream',
    ...(cancel ? { cancel } : {}),
  });
const numbers = (digest = false) => ({
  headers: digest ? ['id', 'digest'] : ['id'],
  types: digest ? ['BIGINT', 'VARCHAR'] : ['BIGINT'],
  total: 1000000,
  rows: Array.from({ length: 40 }, (_, i) => (digest ? [String(i), ''] : [String(i)])),
});
const million = () => query('SELECT i AS id FROM range(1000000) t(i)', numbers());
const marker = 'SELECT value FROM marker';
const keep = (value) => query(marker, single('value', value));
const keepDefaults = () =>
  query('SELECT value, current_database() AS db, current_schema() AS ns FROM marker', {
    ...row('value db ns', 'INTEGER VARCHAR VARCHAR', 73, 'pondpilot', 'reporting'),
    schema: 'reporting',
  });
const pool = (mode) =>
  query(
    "SELECT count(*) AS n, current_setting('threads') AS workers, version() AS abi FROM range(1000000)",
    { mode },
  );
const threadCase = 'duck.thread-selection';
const claim = 'session.claim-failure';
const replacement =
  'CREATE TABLE claim_probe AS SELECT 42 AS answer; SELECT answer FROM claim_probe';
const plans = {
  [claim]: [
    launch(),
    query(
      'CREATE SCHEMA reporting; USE pondpilot.reporting; SET VARIABLE marker = 17; ' +
        "SELECT getvariable('marker') AS n",
      { ...single('n', 17), schema: 'reporting' },
    ),
    frame(step('summary', { col: 1 }), 'summary.png'),
    ...Array.from({ length: 43 }, (_, i) => [create(), answer(100 + i)]).flat(),
    create(),
    query("SET VARIABLE marker = 73; SELECT getvariable('marker') AS n", single('n', 73)),
    frame(stream({ overlap: true }), 'reader.png'),
    create(),
    frame(step('query', { text: replacement, reject: true }), 'rejected.png'),
    tab('query_43'),
    frame(cancel('stream'), 'cancelled.png'),
    query("SELECT getvariable('marker') AS n", single('n', 73)),
    tab('query_44'),
    query(replacement, single('answer', 42)),
    close('query_44'),
    step('tab', { target: 'Session', shortcut: 'ctrl+Tab' }),
    frame(
      query("SELECT current_schema() AS ns, getvariable('marker') IS NULL AS expired", {
        ...row('ns expired', 'VARCHAR BOOLEAN', 'reporting', 'true'),
        schema: 'reporting',
      }),
    ),
    quit(),
  ],
  'session.busy': [
    launch(),
    query(
      'CREATE TABLE metadata_probe AS SELECT 17 AS value; SELECT value FROM metadata_probe',
      single('value', 17),
    ),
    pending(aggregate),
    create(),
    stream({ overlap: true }),
    refresh('metadata_probe'),
    tab('Session'),
    frame(cancel('pending'), 'cancelled.png'),
    answer(42),
    tab('query'),
    frame(step('finish', {}, numbers(true)), 'settled.png'),
    tab('Session', single('answer', 42)),
    frame(
      query(
        'SELECT value, 42 AS answer FROM metadata_probe',
        row('value answer', 'INTEGER INTEGER', 17, 42),
      ),
    ),
    quit(),
  ],
  'session.close': [
    launch(),
    query(
      'CREATE TABLE write_audit AS SELECT 10 AS value; SELECT value FROM write_audit',
      single('value', 10),
    ),
    pending('INSERT INTO write_audit VALUES (81); ' + aggregate),
    create(),
    stream(),
    close('query', 'stream'),
    frame(cancel('pending'), 'cancelled.png'),
    query('SELECT value FROM write_audit', single('value', 10)),
    pending('INSERT INTO write_audit VALUES (93); ' + aggregate),
    quit('pending'),
    launch(),
    frame(
      query(
        'SELECT count(*) AS n, sum(value) AS total FROM write_audit',
        row('n total', 'BIGINT HUGEINT', 1, 10),
      ),
    ),
    quit(),
  ],
  'duck.pending': [
    launch(),
    query('CREATE TEMP TABLE marker AS SELECT 73 AS value; ' + marker, single('value', 73)),
    pending(aggregate),
    frame(cancel('pending'), 'pre-row.png'),
    keep(73),
    answer(42),
    frame(stream({ cancel: true }), 'first-batch.png'),
    keep(73),
    frame(answer(42)),
    quit(),
  ],
  'duck.reader': [
    launch(),
    query('CREATE TEMP TABLE marker AS SELECT 73 AS value; ' + marker, single('value', 73)),
    stream({ overlap: true }),
    create(),
    answer(17),
    tab('Session'),
    cancel('stream'),
    keep(73),
    million(),
    keep(73),
    tab('query', single('answer', 17)),
    answer(17),
    tab('Session'),
    stream(),
    close('Session', 'stream'),
    frame(answer(17), 'reader-closed.png'),
    create(),
    million(),
    answer(19),
    close('query_1'),
    frame(answer(17)),
    quit(),
  ],
  'duck.session': [
    launch(),
    query(
      'CREATE TABLE shared_probe AS SELECT 17 AS value; CREATE SCHEMA reporting; ' +
        'USE pondpilot.reporting; CREATE TEMP TABLE marker AS SELECT 73 AS value; ' +
        marker,
      { ...single('value', 73), schema: 'reporting' },
    ),
    million(),
    keepDefaults(),
    create(),
    query('SELECT value FROM pondpilot.main.shared_probe', single('value', 17)),
    close('query'),
    refresh('shared_probe'),
    frame(keepDefaults()),
    create(),
    answer(17),
    tab('Session'),
    close('Session'),
    frame(answer(17), 'released.png'),
    quit(),
  ],
  [threadCase]: [
    launch(1),
    frame(pool('single'), 'single.png'),
    quit(),
    launch(4),
    pool('multiple'),
    query(
      'CREATE TABLE scan_data AS SELECT i FROM range(1000000) t(i); SELECT count(*) AS n FROM scan_data',
      row('n', 'BIGINT', 1000000),
    ),
    pending('SELECT sum(hash(a.i + b.i)) AS blocked FROM scan_data a CROSS JOIN scan_data b'),
    create(),
    answer(17),
    tab('Session'),
    frame(cancel('pending'), 'cancelled.png'),
    frame(pool('multiple')),
    quit(),
  ],
};

export const sessionIds = Object.keys(plans);
export function sessionInputs(ids = sessionIds) {
  check(
    ids.length && new Set(ids).size === ids.length && ids.every((id) => sessionIds.includes(id)),
    'Unknown, missing or repeated session procedures',
  );
  return Object.fromEntries(
    ids.map((id) => [id, structuredClone(plans[id].map((item) => item.command))]),
  );
}

// Resolve branch fixtures using the reviewed branch module. These are URL
// strings only. Neither the reference nor the installed app fetches a bundle.
const bundleFile = 'src/features/duckdb-context/duckdb-bundles.ts';
const bundleHash = '50d6b3242dc513dfc6a614d9f89776a38b8f33c69b5a6f115f7abb1ec22df598';
const library = '8c21ed8e6016bda56658332f00cc3c36c9fe37950a18ce5fd25d963d848e2b8b';
const dist = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev110.0/dist/';
const base = {
  mainModule: dist + 'duckdb-base.wasm',
  mainWorker: dist + 'duckdb-browser-base.worker.js',
};
const override = {
  mainModule: 'https://example.com/duckdb-base.wasm',
  mainWorker: 'https://example.com/duckdb-browser-base.worker.js',
};
const nonstandard = { ...base, mainModule: dist + 'renamed.wasm' };
const threads = {
  mainModule: dist + 'duckdb-threads.wasm',
  mainWorker: dist + 'duckdb-browser-threads.worker.js',
  pthreadWorker: dist + 'duckdb-browser-threads.pthread.worker.js',
};
const expectedReference = {
  defaults: { base },
  optedIn: { base, threads },
  override: { base: override },
  moduleOnly: { base: { ...base, mainModule: override.mainModule } },
  workerOnly: { base: { ...base, mainWorker: override.mainWorker } },
  nonstandard: { base: nonstandard },
  noPath: true,
  renamed: true,
  selection: [true, false, false],
  fallback: { base },
  workers: [2, 2, 2, 2, 3, 4, 4, 4],
};

export function sessionReference() {
  const source = execFileSync('git', ['--no-lazy-fetch', 'show', duckdb + ':' + bundleFile], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 65536,
  });
  check(sha256(source) === bundleHash, 'Unreviewed reference bundle module');
  const input =
    stripTypeScriptTypes(source) +
    '\nconst {base,override,nonstandard}=' +
    JSON.stringify({ base, override, nonstandard }) +
    ';' +
    [
      'const defaults=resolveDuckDBBundles({base});',
      'const options={enableThreads:true};',
      'const optedIn=resolveDuckDBBundles(defaults,options);',
      'console.log(JSON.stringify({defaults, optedIn,',
      'override:resolveDuckDBBundles(defaults,{...options,...override}),',
      'moduleOnly:resolveDuckDBBundles(defaults,{...options,mainModule:override.mainModule}),',
      'workerOnly:resolveDuckDBBundles(defaults,{...options,mainWorker:override.mainWorker}),',
      'nonstandard:resolveDuckDBBundles({base:nonstandard},options),',
      'noPath:deriveThreadsBundle("duckdb-base.wasm")===undefined,',
      'renamed:deriveThreadsBundle(nonstandard.mainModule)===undefined,',
      'selection:[isThreadsBundleSelection(optedIn.threads,optedIn),',
      'isThreadsBundleSelection(base,optedIn),isThreadsBundleSelection(base,defaults)],',
      'fallback:withoutThreadsBundle(optedIn),',
      'workers:[NaN,0,1,2,4,5,16,32].map(recommendedThreadCount)}));',
    ].join('\n');
  const rows = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-'], {
      input,
      timeout: 10000,
      maxBuffer: 65536,
      encoding: 'utf8',
    }),
  );
  return { commit: duckdb, source: bundleHash, rows };
}

export function recordSessionReferences(stage, platform, ids) {
  if (!ids.includes(threadCase)) return;
  check(['linux-x11', 'linux-wayland'].includes(platform), 'Unknown session reference platform');
  const folder = join(stage, 'artifacts', platform, threadCase);
  const log = file(folder, 'input.log');
  if (JSON.parse(log.toString('utf8').trimEnd().split('\n').at(-1)).event === 'interrupted') return;
  const recorded = { input: sha256(log), ...sessionReference() };
  writeFileSync(join(folder, 'reference.json'), JSON.stringify(recorded) + '\n', { flag: 'wx' });
}

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const seed = sha256('SELECT 0 AS waiting');
const blank = { headers: [], types: [], rows: [], total: 0, offset: 0 };
const mapped = ['avro', 'ducklake', 'httpfs', 'iceberg', 'quack'].map(
  (name) => name + '.duckdb_extension',
);
const count = (n) => n.toLocaleString('en-US');

function progress(phase, during, expect) {
  const { controls, grid, progress } = during;
  expect(
    controls.includes('Query running') &&
      controls.includes('Cancel') &&
      !controls.includes('Run all') &&
      // Both the toolbar and the empty loading area expose pending progress.
      progress.length === (phase === 'pending' ? 2 : 1) &&
      new Set(progress).size === 1,
    'active query did not expose progress and cancellation',
  );
  if (phase === 'pending') {
    expect(
      !grid && /^Running(?:…|\s+\d+%)$/.test(progress[0]),
      'query was not awaiting its first row',
    );
    return 'pending before the first row';
  }
  const n = Number(grid?.match(/out of ([\d,]+)\+ rows/)?.[1].replaceAll(',', ''));
  expect(
    n > 100 &&
      n < 1000000 &&
      grid ===
        'Result grid. 1-100 out of ' +
          count(n) +
          '+ rows. 2 columns. Use arrow keys to select a cell.' &&
      /^Reading rows(?:…|\s+\d+%)$/.test(progress[0]),
    'reader was not active on a partial result',
  );
  return count(n) + '+ rows';
}

function result(want, state, visible, cpus, expect) {
  const { mode, schema, ...table } = want;
  if (mode) {
    const workers = Number(state.cache.rows[0]?.[1]);
    expect(
      Number.isInteger(workers) &&
        workers <= cpus.length &&
        (mode === 'single' ? workers === 1 : workers >= 2 && workers <= 4),
      'unexpected worker count ' + workers + ' for ' + cpus.length + ' allowed CPUs',
    );
    Object.assign(table, row('n workers abi', 'BIGINT BIGINT VARCHAR', 1000000, workers, 'v2.0.1'));
  }
  if (schema) {
    const path = 'pondpilot.' + schema;
    expect(
      equal(state.defaults, { catalog: 'pondpilot', schema, search_path: path }) &&
        visible.selector.some(
          (name) => name === 'Session database and schema ' + path || name === path + '  ▾',
        ),
      'wrong catalog, schema or search path',
    );
  }
  const n = table.total,
    columns = table.headers.length;
  const label =
    (n > 100 ? '1-100 out of ' : '') +
    count(n) +
    (n === 1 ? ' row. ' : ' rows. ') +
    columns +
    (columns === 1 ? ' column. ' : ' columns. ');
  expect(
    equal(state.cache, { ...table, offset: 0 }),
    'wrong saved result for ' + state.name + ' ' + JSON.stringify(state.cache.rows[0]),
  );
  expect(
    visible.grid === 'Result grid. ' + label + 'Use arrow keys to select a cell.' &&
      visible.controls.includes('Run all') &&
      !visible.controls.some((name) =>
        ['Cancel', 'Saved preview', 'Session reset', 'Query cancelled.'].includes(name),
      ) &&
      !visible.progress.length,
    'missing or stale settled result for ' + state.name,
  );
  return state.name + ' ' + state.cache.total + ' rows, ' + JSON.stringify(state.cache.rows[0]);
}

// Replay the exact script and actions. An inconsistent input, process or
// capture invalidates the report. A different UI or query result fails the case.
// The loader shim assigns a never-reused ordinal to each UI-thread handle.
// A recycled pointer must not let an old tab close the replacement session.
export function verifyClaimLeases(events) {
  const owners = new Map();
  let next = 0;
  let rejected = false;
  let restored = false;
  for (const [i, event] of events.entries()) {
    const { op, reject } = event.command;
    const { tab, name } = event.state;
    const expected = [];
    if (op === 'launch') {
      // The initial function lookup finishes before the first edit.
      if (event.leases?.length) expected.push('opened ' + ++next, 'closed ' + next);
    } else if (reject) {
      check(
        !rejected && owners.size === 45 && owners.has('Session') && !owners.has(name),
        'Claim must exhaust 45 live sessions before failing',
      );
      expected.push('closed ' + owners.get('Session'), 'failed');
      owners.delete('Session');
      rejected = true;
    } else if (op === 'query' && !owners.has(name)) {
      check(owners.size < 45, 'Opened a connection above capacity');
      if (name === 'Session' && rejected) {
        check(
          events[0].state.tab === tab &&
            events[i - 1].visible.controls.includes('Session reset') &&
            events[i - 1].visible.controls.includes('Saved preview'),
          'Missing evicted session warning',
        );
        restored = true;
      }
      owners.set(name, ++next);
      expected.push('opened ' + next);
    } else if (op === 'close') {
      const closed = events[i - 1].state.name;
      check(owners.has(closed), 'Closed a released connection');
      expected.push('closed ' + owners.get(closed));
      owners.delete(closed);
    } else if (op === 'quit') {
      expected.push(...Array.from(owners.values(), (id) => 'closed ' + id));
      owners.clear();
    }
    check(
      Array.isArray(event.leases) &&
        equal([...event.leases].sort(), expected.sort()) &&
        (!reject || event.leases.at(-1) === 'failed'),
      'Unexpected connection ownership at step ' + i,
    );
  }
  check(rejected && restored && owners.size === 0, 'Missing failed acquisition, retry or cleanup');
}

export function verifySessionTrace(id, events, platform, binary, frames) {
  const commands = sessionInputs([id])[id];
  const failures = [],
    observed = [],
    effects = [],
    hosts = [];
  const pids = new Set(),
    ids = new Set(),
    jobs = new Map();
  let launch,
    prior,
    interrupted = false,
    created = 0;
  const require = (ok, reason) => check(ok, id + ' ' + reason);
  const capture = (name, value) =>
    require(hash(value) &&
      frames.get(name) === value &&
      frames.delete(name), 'missing or changed ' + name);
  for (const [i, event] of events.entries()) {
    const command = commands[i];
    const expect = (ok, reason) => {
      if (!ok && failures.length < 8) failures.push(i + ' ' + reason);
    };
    require(command &&
      Number.isSafeInteger(event.ns) &&
      event.ns > (events[i - 1]?.ns ?? 0), 'missing or unordered event ' + i);
    if (event.event === 'interrupted') {
      require(i === events.length - 1 &&
        event.step === i &&
        typeof event.reason === 'string' &&
        event.reason &&
        event.name ===
          (commands.slice(0, i).some((c) => c.frame === 'frame.png')
            ? 'interrupted.png'
            : 'frame.png'), 'invalid interruption');
      capture(event.name, event.frame);
      failures.push('Interrupted at ' + command.op + ' ' + event.reason);
      interrupted = true;
      break;
    }
    const { op, phase } = command;
    const { state, visible } = event;
    require(event.event === op && equal(event.command, command), 'unexpected input ' + i);
    if (command.frame) capture(command.frame, event.frame);
    else require(event.frame === undefined, 'unrequested capture');
    const { tabs, cache, ...active } = state;
    require(Array.isArray(tabs) &&
      tabs.some((tab) => equal(tab, active)) &&
      new Set(tabs.map((t) => t.tab)).size === tabs.length &&
      new Set(tabs.map((t) => t.name)).size === tabs.length &&
      tabs.every(
        (t) =>
          Number.isSafeInteger(t.tab) &&
          t.tab > 0 &&
          t.name &&
          hash(t.document) &&
          /^\d+$/.test(t.recent) &&
          Number.isSafeInteger(t.runs) &&
          t.runs >= 0,
      ) &&
      Array.isArray(cache.rows), 'invalid active tab or saved rows');
    if (op !== 'quit')
      require(Array.isArray(visible?.controls) &&
        Array.isArray(visible?.progress), 'missing visible controls');
    if (phase) {
      if (op !== 'query')
        expect(jobs.get(prior.tab) === phase, 'cancelled or closed the wrong job');
      const name = op === 'query' ? state.name : prior.name;
      observed.push(name + ' ' + progress(phase, event.during, expect));
    } else require(!event.during, 'unexpected progress capture');
    if (op === 'launch') {
      const { available, engine } = event;
      require(!launch &&
        event.binary === binary &&
        hash(binary) &&
        event.display === platform.slice(6) &&
        ['linux-x11', 'linux-wayland'].includes(platform) &&
        event.arch === 'x86_64' &&
        event.os &&
        event.cpu &&
        Number.isSafeInteger(event.pid) &&
        event.pid > 0 &&
        !pids.has(event.pid) &&
        equal(event.files, i ? [] : ['Session.sql']), 'wrong installed process, display or inputs');
      pids.add(event.pid);
      require(available.length > 0 &&
        available.every((n, i) => Number.isInteger(n) && n > (available[i - 1] ?? -1)) &&
        equal(
          engine.cpus,
          command.cores ? available.slice(0, command.cores) : available,
        ), 'wrong CPU fixture');
      expect(
        event.lock === true &&
          event.seed === seed &&
          equal(engine.libraries, [library]) &&
          equal(engine.extensions, { mapped, files: {} }),
        'opening, engine or extension mismatch',
      );
      if (!prior) {
        expect(
          tabs.length === 1 &&
            active.name === 'Session' &&
            active.runs === 0 &&
            active.document === seed &&
            equal(cache, blank),
          'wrong fresh workspace',
        );
        ids.add(active.tab);
      } else expect(equal(state, prior), 'relaunch changed or replayed the saved script');
      launch = event;
      effects.push(
        'PID ' +
          event.pid +
          ' on ' +
          engine.cpus.length +
          ' of ' +
          available.length +
          ' available CPUs',
      );
    } else {
      require(launch && prior, 'missing installed launch');
      const create = op === 'tab' && command.target === 'Create new query';
      const oldTabs = prior.tabs.filter((t) => op !== 'close' || t.tab !== prior.tab);
      expect(
        tabs.length === oldTabs.length + Number(create) &&
          oldTabs.every((t, n) => t.tab === tabs[n]?.tab && t.name === tabs[n]?.name),
        'lost or replaced tab',
      );
      for (const previous of oldTabs) {
        const tab = tabs.find((t) => t.tab === previous.tab);
        if (!tab || (op === 'query' && tab.tab === prior.tab)) continue;
        // Closing the active tab records a visit to its surviving neighbor.
        const selected = (op === 'tab' || op === 'close') && tab.tab === active.tab;
        expect(
          tab.document === previous.document &&
            tab.runs === previous.runs &&
            (selected
              ? BigInt(tab.recent) > BigInt(previous.recent)
              : tab.recent === previous.recent),
          'unexpected edit, replay or visit on ' + tab.name,
        );
      }
      if (op === 'tab') {
        require(event.button === (command.shortcut ?? command.target), 'wrong tab action');
        if (create) {
          const name = created ? 'query_' + created : 'query';
          created++;
          expect(
            !ids.has(active.tab) &&
              active.name === name &&
              active.document === sha256('') &&
              active.runs === 0 &&
              equal(cache, blank),
            'new tab reused content or identity',
          );
          ids.add(active.tab);
        } else
          expect(active.name === command.target && active.tab !== prior.tab, 'wrong tab selected');
      } else if (op === 'close') {
        require(event.button === command.target &&
          event.button === 'Close ' + prior.name, 'wrong tab close');
        expect(
          active.tab !== prior.tab && !tabs.some((t) => t.tab === prior.tab),
          'closed tab still active',
        );
        jobs.delete(prior.tab);
        effects.push('Closed ' + prior.name + ' with ' + active.name + ' still open');
      } else {
        expect(active.tab === prior.tab && active.name === prior.name, 'unexpected tab switch');
      }
      if (op === 'quit') {
        require(/^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
          hash(event.database) &&
          hash(event.workspace), 'missing driver or shutdown files');
        expect(
          event.exit === 0 &&
            event.lock === false &&
            equal(event.spill, []) &&
            event.seed === seed &&
            equal(event.engine, launch.engine),
          'abnormal shutdown, lock, spill, engine or source change',
        );
        expect(
          equal(cache, phase ? blank : prior.cache),
          'shutdown saved an incorrect or partial result',
        );
        jobs.clear();
        hosts.push(installedHost(launch, event, platform));
        launch = undefined;
        effects.push('Clean exit with released lock, no spill and unchanged input');
      }
      if (op === 'query' && command.reject) {
        require(event.editor === command.text && event.button === 'Run all', 'wrong rejected SQL');
        // Both editors deduplicate an identical autosave before Run. Record
        // which won, and require the failed acquisition to leave recency alone.
        expect(
          active.document === sha256(command.text) &&
            active.recent === prior.recent &&
            ['auto', 'run'].includes(event.version) &&
            active.runs === prior.runs + Number(event.version === 'run') &&
            equal(cache, blank) &&
            !visible.grid &&
            visible.controls.includes('Could not open DuckDB.') &&
            visible.controls.includes('Run all') &&
            !visible.controls.includes('Cancel'),
          'failed claim was not reported or executed SQL',
        );
      } else if (op === 'summary') {
        const [x, y, width, height] = event.header.rect;
        const [sx, sy] = event.start;
        expect(
          event.header.label === 'n, INTEGER, column 1' &&
            event.end === null &&
            sx >= x &&
            sx < x + width &&
            sy >= y &&
            sy < y + height &&
            visible.grid === event.summary &&
            event.summary.endsWith('Column 1. COUNT: 1 SUM: 17 AVG: 17 MIN: 17 MAX: 17'),
          'wrong selection, column or summary',
        );
      } else if (op === 'query') {
        require(event.editor === command.text &&
          event.button === 'Run all', 'wrong SQL editor input');
        expect(
          active.document === sha256(command.text) &&
            BigInt(active.recent) > BigInt(prior.recent) &&
            (active.runs === prior.runs || active.runs === prior.runs + 1),
          'missing new execution',
        );
        if (phase) jobs.set(active.tab, phase);
        if (command.cancel) require(event.stop === 'Cancel', 'wrong first-batch control');
      }
      if (op === 'cancel' || command.cancel) {
        if (op === 'cancel') require(event.button === 'Cancel', 'wrong cancellation control');
        jobs.delete(active.tab);
        expect(
          visible.controls.includes('Query cancelled.') &&
            visible.controls.includes('Run all') &&
            !visible.controls.includes('Cancel') &&
            !visible.grid &&
            !visible.progress.length &&
            equal(cache, blank),
          'missing cancellation or stale result',
        );
        effects.push('Cancelled ' + active.name + ' before reuse');
      }
      if (op === 'refresh') {
        require(event.button === 'Refresh data explorer' &&
          (event.expand === null || event.expand === '›  pondpilot'), 'wrong metadata refresh');
        expect(
          visible.explorer.includes('Toggle columns for ' + command.table),
          'missing refreshed table',
        );
        if (jobs.get(active.tab) === 'stream')
          observed.push('Refreshed at ' + progress('stream', visible, expect));
        effects.push('Explorer showed ' + command.table);
      }
      if (op === 'finish') {
        expect(jobs.get(active.tab) === 'stream', 'wrong reader finished');
        jobs.delete(active.tab);
      }
      if (jobs.size && (op === 'cancel' || op === 'refresh' || op === 'close' || op === 'query')) {
        expect(
          visible.controls.includes('Query running'),
          'background query ended or was cancelled',
        );
      }
      const want = plans[id][i].expect;
      if (want.headers || want.mode)
        observed.push(result(want, state, visible, launch.engine.cpus, expect));
    }
    prior = state;
  }
  require((interrupted || (!launch && events.length === commands.length)) &&
    !frames.size, 'missing steps or unmatched artifacts');
  require(hosts.every((host) => equal(host, hosts[0])), 'mixed installed hosts');
  if (id === claim && !interrupted) {
    verifyClaimLeases(events);
    effects.push(
      'Released the idle session, rejected replacement, retained the reader and closed each connection once',
    );
  }
  return {
    host: hosts[0],
    result: failures.length
      ? { status: 'failed', reason: failures.join(' | ') }
      : { status: 'passed', observed: observed.join(' | '), effects: effects.join(' | ') },
  };
}

export function sessionResults(dir, platform, binary, ids = sessionIds) {
  const folder = join(dir, 'artifacts', platform);
  sessionInputs(ids);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed session case folders');
  const cases = [];
  let host;
  for (const id of ids) {
    const path = join(folder, id);
    const log = file(path, 'input.log');
    const [header, ...events] = log
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    check(
      header.id === id && header.platform === platform && header.installedSha256 === binary,
      'Mismatched session trace ' + id,
    );
    const names = readdirSync(path).filter((name) => name !== 'input.log');
    const frames = new Map(names.map((name) => [name, sha256(file(path, name))]));
    let reference;
    if (id === threadCase && events.at(-1)?.event !== 'interrupted') {
      reference = JSON.parse(file(path, 'reference.json').toString('utf8'));
      check(
        reference.input === sha256(log) &&
          reference.commit === duckdb &&
          reference.source === bundleHash &&
          frames.delete('reference.json'),
        'Mismatched thread selection reference',
      );
    }
    const actual = verifySessionTrace(id, events, platform, binary, frames);
    if (reference) {
      if (!equal(reference.rows, expectedReference))
        actual.result = { status: 'failed', reason: 'Branch bundle selection changed' };
      else if (actual.result.status === 'passed')
        actual.result.effects +=
          ' | Branch defaults, overrides, fallback and worker counts ' +
          reference.rows.workers.join(',');
    }
    if (actual.host) {
      host ??= actual.host;
      check(equal(actual.host, host), 'Mixed installed session hosts');
    }
    cases.push(actual.result);
  }
  check(host, 'No complete installed session lifetimes on ' + platform);
  return { host, cases };
}
