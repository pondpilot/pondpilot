// Synthetic validator fixtures only. They are deliberately independent of any
// product report and are deleted after each check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import { webDigest } from '../gallery/web-digest.mjs';
import {
  checkGroups,
  coverage,
  digest,
  platforms,
  root,
  sha256,
  short,
  sourceGroups,
  tsv,
} from './coverage/source.mjs';
import { checkDiscovery, discover, owners } from './coverage/discovery.mjs';
import { branchLinks, bridgeLinks, nativeChecks, validateRows } from './coverage/inventory.mjs';
import { sqlInputs, sqlProcedures } from './coverage/sql-plan.mjs';
import { verifySqlTrace } from './coverage/sql.mjs';
import { installedSuites } from './coverage/procedures.mjs';
import { bindings } from './coverage/editor.mjs';
import { statementCases, surfaceLinks } from './coverage/registries.mjs';
import { galleryLinks, galleryScenes } from './coverage/gallery.mjs';
import { ledgerIds, ledgerResults, linuxModes } from './coverage/installed.mjs';
import {
  checkFrame,
  galleryEvidence,
  template,
  traceHeader,
  validateReport,
  validateReports,
} from './coverage/evidence.mjs';

const specFile = 'demo.spec.ts';
const path = 'tests/integration/' + specFile;
const sample = [
  "test('first', () => { test.skip(true, 'review'); });",
  'test(\x60generated \x24{item}\x60, () => {});',
  "test('conditional', () => {});",
].join('\n');
const discoveredSample = () => ({
  errors: [],
  suites: [
    {
      specs: ['first', 'generated x', 'generated y', 'conditional'].map((title, n) => ({
        title,
        line: [1, 2, 2, 3][n],
        column: 1,
        file: specFile,
        tests: [{ expectedStatus: n === 3 ? 'skipped' : 'passed', status: 'skipped' }],
      })),
    },
  ],
});
const ownership = new Map([[specFile, '6']]);
const listing = (report) => discover(report, ownership, () => sample);

test('discovery sees inline and conditional skips and each generated title', () => {
  const all = listing(discoveredSample());
  assert.deepEqual(
    [...all.values()].map((row) => row.origin),
    ['runtime-skip', 'generated', 'generated', 'conditional-skip'],
  );
  const tree = new Map([[path, sha256(sample)]]);
  const rows = [...all.values()].map((row) => ({ ...row, digest: short(sample) }));
  checkDiscovery(all, rows, tree);
  assert.throws(() => checkDiscovery(all, rows.slice(1), tree), /Unmapped/);
  assert.throws(() => checkDiscovery(all, [...rows, rows[0]], tree), /duplicate/);
  for (const [field, value] of [
    ['task', '7'],
    ['behavior', 'renamed'],
    ['origin', 'spec'],
  ]) {
    const changed = structuredClone(rows);
    changed[0][field] = value;
    assert.throws(() => checkDiscovery(all, changed, tree), /Changed/);
  }
  assert.throws(() => checkDiscovery(all, rows, new Map([[path, sha256(sample + ' ')]])), /Stale/);
});

test('unmapped specs, empty discovery, discovery errors and duplicate IDs fail closed', () => {
  const report = discoveredSample();
  report.suites[0].specs[0].file = 'extra.spec.ts';
  assert.throws(() => listing(report), /Unmapped Playwright spec/);
  for (const invalid of [
    undefined,
    {},
    { errors: [], suites: [] },
    { ...discoveredSample(), errors: ['failed'] },
    { errors: [], suites: [{ specs: [] }] },
  ]) {
    assert.throws(() => listing(invalid), /discovery/);
  }
  const duplicate = discoveredSample();
  duplicate.suites[0].specs.push(duplicate.suites[0].specs[0]);
  assert.throws(() => listing(duplicate), /duplicate/);
  assert.throws(
    () => owners('| 6 | Files | ' + '\x60demo\x60' + ' |\n| 7 | Other | ' + '\x60demo\x60' + ' |'),
    /Duplicate plan/,
  );
});

test('source digest binds filenames, complete contents and newly registered surfaces', () => {
  const original = sourceGroups(new Map([['src/components/a.ts', sha256('click')]]));
  for (const changed of [
    [['src/components/a.ts', sha256('unclick')]],
    [['src/components/b.ts', sha256('click')]],
    [
      ['src/components/a.ts', sha256('click')],
      ['src/models/menu.ts', sha256('new')],
    ],
    [],
  ])
    assert.throws(
      () => checkGroups(sourceGroups(new Map(changed)), original, 'Feature'),
      /changed|drift/,
    );
});

test('all statement classifications compare actual web policy, including rollback and final-result flags', () => {
  const probes = tsv(coverage + 'statements.tsv', 'type group policy sql expected');
  assert.equal(statementCases(probes).length, 37);
  assert.throws(() => statementCases(probes.slice(1)), /SQL statements drift/);
  for (const [type, policy] of [
    ['COPY', 'allow'],
    ['SELECT', 'allow'],
    ['INSERT', 'result'],
  ]) {
    const bad = structuredClone(probes);
    bad.find((row) => row.type === type).policy = policy;
    assert.throws(() => statementCases(bad), /classification or policy/);
  }
});

test('unmapped web hotkeys and stale surface links fail even with valid source paths', () => {
  const hotkeys = tsv(coverage + 'surfaces.tsv', 'source kind control cases').filter(
    (r) => r.kind === 'hotkey',
  );
  const tree = new Map(hotkeys.map((r) => [r.source, 'source digest']));
  const cases = new Set(hotkeys.flatMap((r) => r.cases.split(' ')));
  assert.equal(surfaceLinks(hotkeys, tree, cases).size, cases.size);
  assert.throws(() => surfaceLinks(hotkeys.slice(1), tree, cases), /drift/);
  const removedFile = hotkeys.filter((row) => row.source !== hotkeys[0].source);
  assert.throws(() => surfaceLinks(removedFile, tree, cases), /Unmapped hotkey registration file/);
  const changed = structuredClone(hotkeys);
  changed[0].cases = 'unknown.case';
  assert.throws(() => surfaceLinks(changed, tree, cases), /Unknown case/);
});

test('missing adverse states, incomplete procedures and invented Blood regressions are rejected', () => {
  const rows = tsv(
    coverage + 'controls.tsv',
    'id task source state fixture steps expected effects regression',
  );
  const tree = new Map(rows.map((row) => [row.source, 'reviewed']));
  const tests = new Set(rows.map((row) => row.regression));
  assert.throws(
    () =>
      validateRows(
        rows.filter((row) => row.state !== 'interrupted'),
        tests,
        tree,
        {},
      ),
    /interrupted/,
  );
  const edit = (patch) => validateRows([{ ...rows[0], ...patch }], tests, tree, {});
  assert.throws(() => edit({ steps: 'TODO' }), /Missing steps/);
  assert.throws(() => edit({ regression: 'imaginary' }), /Missing Blood regression/);
  assert.throws(() => edit({ task: '17' }), /Invalid task/);
  assert.throws(() => edit({ source: 'missing.ts' }), /Missing reference/);
});

test('editor probes preserve contexts, SQL overrides and disabled providers', () => {
  const commands = tsv('native/tests/editor-commands.tsv', 'command label shortcut when', true);
  const actions = tsv(coverage + 'editor-actions.tsv', 'command group expected');
  const probes = bindings(commands, actions);
  assert.equal(probes.length, commands.length);
  assert.equal(new Set(probes.map((item) => item.id)).size, commands.length);
  const implementation = probes.find(
    (item) => item.binding.command === 'editor.action.goToImplementation',
  );
  assert.equal(implementation.state, 'denied');
  assert.match(implementation.expected, /definition binding/);
  const dispatch = probes.find((item) => item.binding.command === 'tab');
  assert.match(dispatch.steps, /pondpilot.acceptSuggestionOrIndent/);
  assert.throws(
    () =>
      bindings(
        commands.filter((item) => item.command !== 'pondpilot.runAll'),
        actions,
      ),
    /overrides drift/,
  );
  assert.throws(() => bindings(commands, actions.slice(1)), /overrides drift/);
});

test('bridge links need real recipes, invoked routines and known procedures', () => {
  const entries = tsv(coverage + 'bridge.tsv', 'recipe source routine cases');
  const cases = new Set(entries.flatMap((r) => r.cases.split(' ')));
  assert.equal(bridgeLinks(entries, cases).size, cases.size);
  const edit = (patch) => bridgeLinks([{ ...entries[0], ...patch }], cases);
  assert.throws(() => edit({ recipe: 'test-nonexistent' }), /Missing bridge recipe/);
  assert.throws(() => edit({ routine: 'nonexistent' }), /missing called bridge/);
  assert.throws(() => edit({ cases: 'unregistered' }), /Unknown bridge case/);
});

test('installed runner mappings cover both displays, exact case sets and real supporting functions', () => {
  const entries = tsv(coverage + 'native.tsv', 'recipe level targets source cases');
  const known = new Set(entries.flatMap((row) => row.cases.split(' ')));
  for (const line of readFileSync(join(root, 'native/tests/web-cases.tsv'), 'utf8').split('\n'))
    known.add(line.split('\t')[0]);
  const links = nativeChecks(entries, known);
  for (const id of ledgerIds)
    assert.ok(
      links
        .get(id)
        .some(
          (row) =>
            row.recipe === 'test-installed' &&
            row.source === 'native/tests/installed.py' &&
            row.level === 'installed',
        ),
    );
  const qualified = Object.values(installedSuites).flatMap(({ ids }) => ids);
  assert.equal(new Set(qualified).size, qualified.length);
  const clipboard = entries.find((row) => row.source.endsWith('#clipboard_imports'));
  assert.ok(links.get('source.clipboard-invalid').some((link) => link.source === clipboard.source));
  const changed = {
    ...clipboard,
    source: clipboard.source.replace('clipboard_imports', 'not_a_function'),
  };
  assert.throws(() => nativeChecks([changed], known), /routine or invocation/);
  for (const { key, source, recipe, ids } of Object.values(installedSuites)) {
    if (key === 'installed') continue;
    const entry = entries.find((row) => row.source === source);
    assert.equal(entry.recipe, recipe);
    assert.equal(entry.level, 'installed');
    assert.equal(entry.targets, 'linux-wayland,linux-x11');
    assert.deepEqual(new Set(entry.cases.split(' ')), new Set(ids));
  }
});

test('every SQL classifier uses independent comments and selection trials, including denied and rollback probes', () => {
  const plans = sqlProcedures();
  const actions = sqlInputs(plans);
  assert.equal(JSON.stringify(actions).includes('"expect":'), false);
  const procedures = statementCases();
  assert.deepEqual(
    Object.keys(plans).filter((id) => id.startsWith('statement.')),
    procedures.map((row) => row.id),
  );
  for (const { id, policy } of procedures) {
    const trials = actions[id];
    assert.equal(trials.length, policy.transactional ? 3 : 2, id);
    for (const trial of trials) {
      assert.equal(trial.commands[0].op, 'launch');
      assert.equal(trial.commands.at(-1).op, 'quit');
      assert.match(
        trial.commands[1].text,
        /CREATE TABLE q\(id INTEGER, amount INTEGER\).*VALUES \(1,10\),\(2,20\)/,
      );
      assert.ok(
        trial.commands.some(
          (c) => c.text?.includes('AS neighbors') && c.text.includes('AS objects'),
        ),
      );
    }
    const [all, selection, rollback] = trials.map((t) => t.commands.find((c) => c.frame));
    assert.match(all.text, /^-- probe\n\/\* scope \*\//);
    assert.equal(all.button, 'Run all');
    assert.equal(selection.button, 'Run selection');
    assert.match(selection.text, /^INSERT INTO sql_guard VALUES \(9\);\n/);
    if (!policy.allowed)
      for (const c of [all, selection]) assert.match(c.text, /INSERT INTO q VALUES \(77,77\); /);
    if (rollback) assert.match(rollback.text, /;\nINSERT INTO absent_target VALUES \(1\)$/);
  }
});

// Synthetic input for the checker only. The recorder uses installed processes.
function sqlFixture() {
  const platform = 'linux-x11',
    binary = digest('sql test executable');
  const input = "INSERT INTO t VALUES (9);\nSELECT '🦆' AS v";
  const frames = new Map([['frame.png', digest('frame')]]);
  const trials = [
    {
      fixture: 'script',
      commands: [
        { op: 'launch', expect: {} },
        {
          op: 'query',
          button: 'Run selection',
          text: input,
          frame: 'frame.png',
          expect: { headers: ['v'], rows: [['🦆']] },
        },
        {
          op: 'query',
          button: 'Run all',
          text: 'SELECT count(*) AS n FROM t',
          expect: { headers: ['n'], rows: [['0']] },
        },
        { op: 'quit' },
      ],
    },
  ];
  const inputs = {
    'Probe.sql': sha256('SELECT 99 AS not_run'),
    'guarded.csv': sha256('witness\n17\n'),
    'approved.duckdb': digest('approval'),
    'service0.duckdb': digest('declined'),
  };
  const info = {
    tab: 1,
    name: 'Probe',
    runs: 0,
    document: inputs['Probe.sql'],
    recent: '100',
    handles: [],
    databases: [],
    sources: [],
  };
  const launch = {
    event: 'launch',
    ns: 1,
    fresh: true,
    pid: 12,
    binary,
    display: 'x11',
    arch: 'x86_64',
    cpu: 'fixture',
    os: 'Linux 6',
    approved: '/sandbox/x11-sql/approved.duckdb',
    files: ['Probe.sql'],
    inputs,
    ...info,
    notice: [],
    grid: null,
    error: null,
    selector: 'pondpilot.main  ▾',
    cache: { headers: [], types: [], rows: [], total: 0 },
  };
  const run = { ...info, runs: 1, recent: '200', document: sha256(input) };
  const query = {
    ...run,
    event: 'query',
    ns: 2,
    before: info,
    editor: { text: input, selection: [26, 41], caret: 26, copied: "SELECT '🦆' AS v" },
    target: 'Run selection',
    notice: [],
    error: null,
    selector: launch.selector,
    grid: 'Result grid. 1 row. 1 column. Use arrow keys to select a cell.',
    cache: { headers: ['v'], types: ['VARCHAR'], rows: [['🦆']], total: 1 },
    frame: frames.get('frame.png'),
  };
  const audit = {
    ...run,
    event: 'query',
    ns: 3,
    before: run,
    recent: '300',
    runs: 2,
    document: sha256(trials[0].commands[2].text),
    editor: { text: trials[0].commands[2].text, selection: null, caret: 27 },
    target: 'Run all',
    notice: [],
    error: null,
    selector: launch.selector,
    grid: query.grid,
    cache: { headers: ['n'], types: ['BIGINT'], rows: [['0']], total: 1 },
  };
  const quit = {
    event: 'quit',
    ns: 4,
    exit: 0,
    lock: false,
    driver: 'libvulkan_lvp.so',
    workspace: digest('state'),
    database: digest('db'),
  };
  const closed = {
    event: 'closed',
    ns: 5,
    inputs: structuredClone(inputs),
    touched: [],
    output: false,
    directory: false,
  };
  const events = [launch, query, audit, quit, closed];
  return {
    events,
    frames,
    trials,
    verify: () =>
      verifySqlTrace('fixture', trials, events, platform, binary, new Map(frames)).result,
  };
}

test('installed SQL requires the exact executable, input range, case frame and complete launch lifetime', () => {
  assert.equal(sqlFixture().verify().status, 'passed');
  for (const edit of [
    ({ events }) => {
      events[0].binary = digest('other');
    },
    ({ events }) => {
      events[0].display = 'wayland';
    },
    ({ events }) => {
      events[0].fresh = false;
    },
    ({ events }) => {
      events[1].target = 'Run all';
    },
    ({ events }) => {
      events[1].editor.text = 'SELECT 1';
    },
    ({ events }) => {
      delete events[1].editor.copied;
    },
    ({ events }) => {
      events[1].editor.copied = events[1].editor.text;
    },
    ({ events }) => {
      events[1].editor.selection[0] = 0;
    },
    ({ events }) => {
      events[1].editor.selection[1]++;
    },
    ({ events }) => {
      events[1].editor.selection = null;
    },
    ({ events }) => {
      events[1].editor.caret = events[1].editor.selection[1];
    },
    ({ events }) => {
      events[2].editor.caret = 0;
    },
    ({ frames }) => {
      frames.delete('frame.png');
    },
    ({ frames }) => {
      frames.set('frame.png', digest('another'));
    },
    ({ events }) => {
      events[2].ns = 2;
    },
    ({ events }) => {
      events[2].before = {};
    },
    ({ events }) => {
      events[3].lock = true;
    },
    ({ events }) => {
      events[3].exit = 9;
    },
    ({ events }) => {
      events.pop();
    },
  ]) {
    const fixture = sqlFixture();
    edit(fixture);
    assert.throws(fixture.verify, /linux-x11\/fixture/);
  }
});

test('wrong results, stale grids, surviving writes and attempts to access an unapproved file fail the SQL case', () => {
  for (const edit of [
    (e) => {
      e[1].cache.rows = [['different']];
    },
    (e) => {
      e[1].grid = null;
    },
    (e) => {
      e[1].notice = ['Saved preview'];
    },
    (e) => {
      e[2].cache.rows = [['1']];
    },
    (e) => {
      e[2].recent = '200';
    },
    (e) => {
      e[2].tab = 42;
    },
    (e) => {
      e[2].sources = [['changed', 'unapproved.csv']];
    },
    (e) => {
      e[4].inputs['approved.duckdb'] = digest('changed');
    },
    (e) => {
      e[4].touched = [['schema.sql', 32]];
    },
    (e) => {
      e[4].directory = true;
    },
    (e) => {
      e[4].output = true;
    },
  ]) {
    const fixture = sqlFixture();
    edit(fixture.events);
    const result = fixture.verify();
    assert.equal(result.status, 'failed');
    assert.ok(result.reason.length > 10);
  }
});

test('a fresh SQL tab cannot inherit the previous session warning, history or cached results', () => {
  function fixture(update) {
    const check = sqlFixture();
    const [launch, created, audit] = check.events;
    const target = 'Create new query';
    check.trials[0].commands[1] = { op: 'tab', target, frame: 'frame.png', expect: {} };
    Object.assign(created, {
      event: 'tab',
      tab: 2,
      name: 'query',
      target,
      runs: 0,
      grid: null,
      cache: structuredClone(launch.cache),
      document: sha256(''),
      ...update,
    });
    delete created.editor;
    Object.assign(audit, { before: structuredClone(created), tab: 2, name: 'query' });
    return check.verify();
  }
  assert.equal(fixture().status, 'passed');
  for (const update of [
    { notice: ['Session reset'] },
    { notice: ['Saved preview'] },
    { runs: 1 },
    { cache: { headers: ['id'], types: ['INTEGER'], rows: [['7']], total: 1 } },
  ]) {
    assert.equal(fixture(update).status, 'failed');
  }
});

test('SQL interruptions retain a verified capture and never pass a partial trial', () => {
  const fixture = sqlFixture();
  const interrupted = {
    event: 'interrupted',
    ns: 2,
    step: 1,
    name: 'frame.png',
    frame: fixture.frames.get('frame.png'),
    reason: 'Timed out waiting for the visible grid',
  };
  fixture.events.splice(1, 3, interrupted);
  assert.deepEqual(fixture.verify(), {
    status: 'failed',
    reason: 'trial 1, step 2 interrupted. ' + interrupted.reason,
  });
  interrupted.step = 2;
  assert.throws(fixture.verify, /invalid interruption/);
  interrupted.step = 1;
  interrupted.reason = '';
  assert.throws(fixture.verify, /invalid interruption/);
  interrupted.reason = 'diagnostic';
  fixture.trials[0].commands[1].review = 'review.png';
  interrupted.partial = { 'review.png': digest('pending dialog') };
  fixture.frames.set('review.png', interrupted.partial['review.png']);
  assert.equal(fixture.verify().status, 'failed');
  fixture.frames.set('review.png', digest('changed dialog'));
  assert.throws(fixture.verify, /mismatched review.png/);
  interrupted.partial = { 'different.png': digest('unrelated') };
  assert.throws(fixture.verify, /unrelated capture/);
  fixture.frames.clear();
  assert.throws(fixture.verify, /mismatched frame.png/);
});

test('Show in editor distinguishes byte offsets from characters and verifies the selection without a rerun', () => {
  function fixture() {
    const check = sqlFixture();
    check.trials[0] = sqlProcedures()['sql.error-span'][0];
    const [launch, query, highlight] = check.events;
    const text = '-- α🦆\n/* 東京 */\nSELECT 1;\nSELECT * FROM missing_relation';
    const failing = 'SELECT * FROM missing_relation';
    check.frames.set('source.png', digest('error source'));
    Object.assign(query, {
      editor: { text, selection: [15, 55], caret: 15, copied: 'SELECT 1;\n' + failing },
      document: sha256(text),
      grid: null,
      cache: structuredClone(launch.cache),
      error: 'Line 4, statement 2\nCatalog Error: Table with name missing_relation does not exist!',
      offsets: ['Selection offset 23 bytes'],
      durations: ['71 ms'],
    });
    Object.assign(highlight, {
      ...query,
      before: structuredClone(query),
      event: 'highlight',
      target: 'Show in editor',
      editor: { text, selection: [25, 55], caret: 55, copied: failing },
      frame: check.frames.get('source.png'),
    });
    check.events.forEach((e, index) => {
      e.ns = (index + 1) * 100_000_000;
    });
    return check;
  }
  assert.equal(fixture().verify().status, 'passed');
  for (const [index, update] of [
    [1, { offsets: ['Selection offset 15 bytes'] }],
    [1, { offsets: ['Selection offset 16 bytes'] }],
    [
      1,
      {
        error:
          'Line 2, statement 2\nCatalog Error: Table with name missing_relation does not exist!',
      },
    ],
    [1, { durations: [] }],
    [1, { durations: ['1024 ms'] }],
    [2, { runs: 2 }],
    [2, { recent: '301' }],
    [2, { document: digest('changed SQL') }],
  ]) {
    const check = fixture();
    Object.assign(check.events[index], update);
    assert.equal(check.verify().status, 'failed');
  }
  const reversed = fixture();
  reversed.events[1].editor.caret = 55;
  assert.throws(reversed.verify, /wrong editor text, copied range, caret/);
  for (const update of [{ selection: [15, 55] }, { caret: 54 }, { copied: 'SELECT 1;' }]) {
    const check = fixture();
    Object.assign(check.events[2].editor, update);
    assert.equal(check.verify().status, 'failed');
  }
  const check = fixture();
  delete check.events[2].editor.copied;
  assert.throws(check.verify, /copied source/);
});

test('restored SQL verifies the session warning, selected schema, saved result and clearing after success', () => {
  function fixture() {
    const check = sqlFixture();
    const [launch, query, audit, quit] = check.events;
    const defaults = { catalog: 'pondpilot', schema: 's', search_path: 'pondpilot.s' };
    const expected = {
      selector: 'pondpilot.s',
      defaults,
      reset: true,
      used: true,
      previewRows: [['🦆']],
    };
    Object.assign(query, { selector: 'pondpilot.s  ▾', defaults, usedSessionState: true });
    const restored = {
      ...launch,
      tab: query.tab,
      document: query.document,
      runs: query.runs,
      recent: query.recent,
      cache: structuredClone(query.cache),
      defaults,
      selector: query.selector,
      files: [],
      fresh: false,
      pid: 19,
      usedSessionState: true,
      notice: ['Session reset', 'Saved preview'],
    };
    const details = {
      ...structuredClone(restored),
      event: 'explanation',
      target: 'Session reset',
      before: structuredClone(restored),
      dialog: 'Database and schema',
      current: ['pondpilot.s'],
      explanation: [
        'Temporary tables, variables and other session settings expire when a session ends. ' +
          'PondPilot restores the database, schema and search path without running your script.',
      ],
      dismiss: 'Escape',
      frame: digest('session dialog'),
    };
    check.frames.set('session.png', details.frame);
    audit.usedSessionState = false;
    const commands = check.trials[0].commands;
    Object.assign(commands[2].expect, { reset: false, used: false });
    commands.splice(
      2,
      0,
      { op: 'quit' },
      { op: 'launch', expect: expected },
      { op: 'explanation', target: 'Session reset', frame: 'session.png', expect: expected },
    );
    check.events.splice(2, 0, structuredClone(quit), restored, details);
    check.events.forEach((event, i) => {
      event.ns = i + 1;
    });
    return check;
  }
  assert.equal(fixture().verify().status, 'passed');
  for (const [index, update] of [
    [3, { notice: ['Saved preview'] }],
    [3, { usedSessionState: false }],
    [3, { defaults: { catalog: 'pondpilot', schema: 's', search_path: 'pondpilot.main' } }],
    [3, { cache: { headers: ['v'], types: ['VARCHAR'], rows: [['changed']], total: 1 } }],
    [4, { explanation: [] }],
    [4, { current: ['pondpilot.main'] }],
    [4, { dialog: 'Unrelated menu' }],
    [5, { notice: ['Session reset'] }],
    [5, { usedSessionState: true }],
  ]) {
    const check = fixture();
    Object.assign(check.events[index], update);
    assert.equal(check.verify().status, 'failed');
  }
  const check = fixture();
  check.events[4].runs++;
  check.events[5].before.runs++;
  assert.equal(check.verify().status, 'failed');
});

test('SQL approval must present the exact file, preserve pending state and leave the rejected path closed', () => {
  function fixture() {
    const check = sqlFixture();
    const [launch, query, audit] = check.events;
    const text = "ATTACH 'service0.duckdb' AS declined (READ_ONLY)";
    const expanded = text.replace('service0.duckdb', '/sandbox/x11-sql/service0.duckdb');
    check.trials[0].commands[1] = {
      op: 'query',
      text,
      approval: 'Cancel',
      button: 'Run all',
      frame: 'frame.png',
      review: 'review.png',
      expect: { declined: true },
    };
    check.frames.set('review.png', digest('review'));
    Object.assign(query, {
      target: 'Run all',
      editor: { text: expanded, selection: null, caret: expanded.length },
      document: sha256(expanded),
      runs: 0,
      recent: launch.recent,
      grid: null,
      cache: structuredClone(launch.cache),
      notice: ['Attachment cancelled. No statements ran.'],
      approval: {
        action: 'Cancel',
        path: '"declined"\n/sandbox/x11-sql/service0.duckdb',
        pending: { tab: query.tab, runs: 0, recent: launch.recent },
        frame: check.frames.get('review.png'),
      },
    });
    audit.before = {
      tab: query.tab,
      name: query.name,
      document: query.document,
      runs: query.runs,
      recent: query.recent,
    };
    return check;
  }
  assert.equal(fixture().verify().status, 'passed');
  for (const edit of [
    (q) => {
      q.approval.action = 'Attach read-only';
    },
    (q) => {
      q.approval.path = '"other"\n/sandbox/x11-sql/service0.duckdb';
    },
    (q) => {
      q.approval.pending.runs++;
    },
    (q) => {
      q.approval.pending.tab++;
    },
    (q) => {
      q.handles = ['service0.duckdb'];
    },
    (q) => {
      q.databases = ['declined'];
    },
    (q) => {
      q.notice = [];
    },
  ]) {
    const check = fixture();
    edit(check.events[1]);
    assert.equal(check.verify().status, 'failed');
  }
  const check = fixture();
  check.frames.delete('review.png');
  assert.throws(check.verify, /mismatched review.png/);
});

test('new and unmapped branch support files fail independently of the baseline', () => {
  const primary = [{ source: 'src/engine.ts' }];
  const links = [{ source: 'tests/fixture.sql', cases: 'duck.new' }];
  const blobs = { 'src/engine.ts': 'a', 'tests/fixture.sql': 'b' };
  const cases = new Set(['duck.new']);
  assert.equal(branchLinks(primary, links, blobs, cases).get('duck.new')[0].blob, 'b');
  assert.throws(() => branchLinks(primary, [], blobs, cases), /DuckDB branch coverage/);
  assert.throws(
    () => branchLinks(primary, links, { ...blobs, 'src/other.ts': 'c' }, cases),
    /other.ts/,
  );
  assert.throws(() => branchLinks(primary, links, blobs, new Set()), /Unknown DuckDB case/);
});

function png(width = 64, height = 64, blank = false) {
  function chunk(tag, data) {
    const body = Buffer.concat([Buffer.from(tag), data]);
    const bytes = Buffer.alloc(body.length + 8);
    bytes.writeUInt32BE(data.length);
    body.copy(bytes, 4);
    bytes.writeUInt32BE(crc32(body), bytes.length - 4);
    return bytes;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  if (!blank)
    for (let row = 0; row < height; row++) pixels[stride * row + 1 + (row % width) * 3] = 255;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('PNG validation checks CRC and complete frames', () => {
  const valid = png();
  checkFrame(valid, 'test');
  assert.throws(() => checkFrame(png(64, 64, true), 'test'), /Blank capture/);
  for (const size of [0, 8, 36, valid.length - 1]) {
    assert.throws(() => checkFrame(valid.subarray(0, size), 'test'), /Invalid capture/);
  }
  valid[40] ^= 1;
  assert.throws(() => checkFrame(valid, 'test'), /Invalid capture/);
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pondpilot-parity-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = {
    cases: [
      {
        id: 'fixture-ui',
        revision: digest(1),
        required: ['input', 'frame'],
        expected: 'UI expectation',
        effects: 'UI side effects',
      },
      {
        id: 'fixture-log',
        revision: digest(2),
        required: ['log'],
        expected: 'Log expectation',
        effects: 'Log side effects',
      },
    ],
  };
  const current = {
    schema: 1,
    build: digest('fixture'),
    oracle: digest(manifest),
    web: 'a'.repeat(40),
    base: 'b'.repeat(40),
    duckdb: 'c'.repeat(40),
    packages: Object.fromEntries(
      ['linux', 'macos', 'windows'].map((platform) => [
        platform,
        {
          sha256: digest(platform),
          binary: digest('binary-' + platform),
          source: digest('source-' + platform),
          version: 'fixture',
        },
      ]),
    ),
  };
  const reports = new Map();
  for (const platform of platforms) {
    const report = template(manifest, current, platform);
    Object.assign(report, {
      run: 'synthetic-' + platform,
      operator: 'unit test',
      completedAt: '2025-01-01T00:00:00Z',
      installedSha256: report.package.binary,
    });
    Object.assign(report.host, {
      os: platform.split('-')[0] + ' 1',
      cpu: 'fixture',
      gpu: 'fixture',
      renderer: 'synthetic',
    });
    for (const row of report.cases) {
      const output = join(dir, 'artifacts', platform, row.id);
      mkdirSync(output, { recursive: true });
      const name = row.id === 'fixture-ui' ? 'input.log' : 'run.log';
      writeFileSync(
        join(output, name),
        JSON.stringify(traceHeader(report, row)) + '\n' + platform + ' test-only log for ' + row.id,
      );
      if (name === 'input.log') writeFileSync(join(output, 'frame.png'), png());
      Object.assign(row, {
        status: 'passed',
        observed: 'synthetic output ' + row.id,
        effects: 'synthetic result ' + row.id,
      });
    }
    validateReport(manifest, current, dir, platform, report, { record: true });
    reports.set(platform, report);
  }
  return {
    dir,
    current,
    manifest,
    reports,
    check: (release = true) => validateReports(manifest, current, dir, reports, release),
  };
}

test('four exact report bindings can be verified, drafts contribute no passing results', (t) => {
  const context = setup(t);
  assert.equal(context.check().missing, 0);
  context.reports.set(platforms[0], template(context.manifest, context.current, platforms[0]));
  assert.equal(context.check(false).missing, 2);
  assert.throws(() => context.check(), /lack passing evidence/);
  context.reports.delete(platforms[0]);
  assert.equal(context.check(false).missing, 2);
  assert.throws(() => context.check(), /Installed target reports/);
});

test('automated failures retain the run identity, reason and full evidence', (t) => {
  const { dir, current, manifest, reports } = setup(t);
  const platform = 'linux-x11';
  const report = reports.get(platform);
  const [{ id, revision, evidence }] = report.cases;
  const reason = 'CSV bytes disagreed with the audit query';
  const failure = { id, revision, status: 'failed', reason, evidence };
  report.cases[0] = failure;
  const validate = (automated = true) =>
    validateReport(manifest, current, dir, platform, report, { automated });
  const result = validate();
  assert.equal(result.totals.failed, 1);
  assert.equal(result.totals.passed, 1);
  assert.deepEqual(
    result.gaps.map(({ id, status, reason }) => ({ id, status, reason })),
    [{ id, status: 'failed', reason }],
  );
  assert.throws(() => validate(false), /Unexpected case field/);
  for (const field of ['reason', 'evidence']) {
    report.cases[0] = { ...failure };
    delete report.cases[0][field];
    assert.throws(validate, /Supply a reason|changed evidence/);
  }
  report.cases[0] = failure;
  appendFileSync(join(dir, 'artifacts', platform, id, 'input.log'), 'modified after failure');
  assert.throws(validate, /changed evidence/);
});

// Produce an independent full-size reference for the installed export checker.
// Reuse just the compressed member across the synthetic display reports.
const exported = new Map();
function exportFixture(records, factor) {
  if (!exported.has(records)) {
    const output = Buffer.alloc(32 << 20);
    let bytes = output.write('i,amount');
    for (let i = 0; i < records; i++) bytes += output.write('\n' + i + ',' + i * factor, bytes);
    const csv = output.subarray(0, bytes);
    const gzip = gzipSync(csv, { level: 1 });
    exported.set(records, {
      gzip,
      reader: {
        event: 'reader',
        reader: 'csv',
        bytes,
        records,
        sha256: sha256(csv),
        compressed: sha256(gzip),
      },
    });
  }
  return exported.get(records);
}

function interruptedExport(folder, header, display, binary) {
  const crash = header.id === 'release.crash';
  const [records, factor, first, second, filename] = crash
    ? [1_700_019, 5, 13, 19, 'Crash.sql']
    : [2_000_003, 3, 7, 11, 'Export.sql'];
  const { gzip, reader } = exportFixture(records, factor);
  const script =
    'CREATE TABLE audit(n INTEGER); INSERT INTO audit VALUES (' + first + '); SELECT n FROM audit';
  const select = 'SELECT i, i * ' + factor + ' AS amount FROM range(' + records + ') t(i)';
  const originals = {
    'workspace.json': digest('unrelated ' + filename),
    'pondpilot.db': digest('untouched ' + filename),
    [filename]: sha256(script),
  };
  const history = digest('saved insertion ' + filename);
  const owner = (pid) => digest([filename, pid]);
  const launch = (pid, label) => ({
    event: 'launch',
    pid,
    label,
    binary,
    display,
    originals,
    lock: true,
    owner: owner(pid),
    os: 'Linux 6',
    cpu: 'fixture',
    arch: 'x86_64',
    driver: 'libvulkan_lvp.so',
    files: pid === 3 ? [filename] : [],
  });
  const quit = (pid) => ({
    event: 'exit',
    pid,
    code: pid === 3 ? -9 : 0,
    lock: false,
    marker: pid === 3 ? owner(pid) : null,
    originals,
  });
  const previous = { bytes: 18, sha256: sha256('original contents\n'), journal: false, stages: [] };
  const changed = { ...previous, sha256: sha256('modified contents\n') };
  const complete = { ...changed, bytes: reader.bytes, sha256: reader.sha256 };
  const confirm = { event: 'confirm', click: 'Replace file', target: 'previous.csv' };
  const audit = {
    event: 'audit',
    sql: 'SELECT count(*) AS n, sum(n) AS total FROM audit',
    rows: [['2', String(first + second)]],
  };
  const pending = {
    ...complete,
    sql: 'INSERT INTO audit VALUES (999)',
    history: digest('saved unexecuted SQL'),
  };
  let width = crash ? 120 : 110;
  const frame = (name) => {
    const image = png(width++);
    writeFileSync(join(folder, name), image);
    return { name, sha256: sha256(image) };
  };
  const events = [
    launch(3, 'interrupt'),
    { event: 'run', sql: script, rows: [[String(first)]], keys: ['ctrl+Return'] },
    {
      event: 'query',
      ...previous,
      sql: 'INSERT INTO audit VALUES (' + second + '); ' + select,
      rows: reader.records,
      history,
      keys: ['ctrl+s', 'ctrl+Return'],
    },
    {
      event: 'prompt',
      ...previous,
      click: 'Export',
      target: confirm.target,
      frame: frame('frame.png'),
    },
    { event: 'decline', ...previous, click: 'Go back' },
    { event: 'retry', click: 'Export' },
    {
      event: 'changed',
      ...changed,
      click: confirm.click,
      message: 'The destination changed. Confirm replacement of the new file.',
      frame: frame('changed.png'),
    },
    confirm,
    {
      event: 'stopped',
      ...changed,
      signal: 'SIGSTOP',
      partial: 100000,
      journal: true,
      owner: digest('receipt'),
      receipt: digest('receipt'),
      stages: ['.pondpilot-export-xyz'],
    },
    quit(3),
    launch(4, 'recover-export'),
    {
      event: 'recovered',
      ...changed,
      history,
      message: 'An export was interrupted.',
      frame: frame('recovery.png'),
    },
    audit,
    { event: 'rerun', sql: select, rows: reader.records, keys: ['ctrl+Return'] },
    confirm,
    {
      event: 'cancelled',
      ...changed,
      keys: ['Escape'],
      message: 'Export cancelled',
      partial: 85000,
      frame: frame('cancelled.png'),
    },
    confirm,
    { event: 'complete', ...complete },
    quit(4),
    reader,
    launch(5, 'second-recovery'),
    { event: 'reopened', ...complete, history, frame: frame('reopened.png') },
    audit,
    ...(crash
      ? [
          { event: 'saved', ...pending, keys: ['ctrl+s'] },
          quit(5),
          launch(6, 'third-recovery'),
          { event: 'restored', ...pending, frame: frame('unexecuted.png') },
          audit,
          quit(6),
        ]
      : [quit(5)]),
  ];
  const lines = [header, ...events.map((event, i) => ({ ...event, ns: i + 100 }))];
  writeFileSync(join(folder, 'input.log'), lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(join(folder, 'previous.csv.gz'), gzip);
}

// Exercise the recorder's validation and aggregation without launching any
// installed package. These data and synthetic frames stay in the test sandbox.
function ledgerFixture(t) {
  const context = setup(t);
  const { manifest, current, dir } = context;
  manifest.cases.push(
    ...ledgerIds.map((id) => ({ id, revision: digest(id), required: ['input', 'frame'] })),
  );
  const bundle = join(dir, 'installed-linux');
  const original = [
    ['East', '21'],
    ['West', '62'],
    ['South', '123'],
  ];
  const updated = [
    ['East', '31'],
    ['West', '72'],
    ['South', '133'],
  ];
  const snapshot = [
    ['Modified', '1', 'East', 'East', 'Unchanged', '2', '4', 'Modified'],
    ['Unchanged', '2', 'West', 'West', 'Unchanged', '3', '3', 'Unchanged'],
    ['Removed', '3', 'South', null, 'Removed', '4', null, 'Removed'],
    ['Added', '4', null, 'North', 'Added', null, '5', 'Added'],
  ];
  const files = ['baseline.csv', 'incoming.csv', 'rates.duckdb', 'Unrelated.sql', 'Ledger.sql'];
  const saved = [
    ...files,
    'service0.duckdb',
    'service10.duckdb',
    'Unrelated tab',
    'Ledger version',
    'workspace.json',
    'pondpilot.db',
  ];
  const chart = png(101);
  const query = (tab, rows, headers = []) => ({ event: 'query', tab, rows, headers });
  const click = (target) => ({ event: 'click', target });
  const output = (platform) => join(bundle, platform + '.json');
  for (const display of linuxModes) {
    const platform = 'linux-' + display;
    const report = template(manifest, current, platform);
    const binary = report.package.binary;
    Object.assign(report, {
      run: 'fixture-' + display,
      operator: 'unit test',
      installedSha256: binary,
      completedAt: '2025-01-01T00:00:00Z',
      cases: report.cases.slice(-ledgerIds.length),
    });
    const sums = Object.fromEntries(saved.map((file) => [file, digest(file)]));
    let ns = 0;
    for (const [i, row] of report.cases.entries()) {
      const folder = join(bundle, 'artifacts', platform, row.id);
      mkdirSync(folder, { recursive: true });
      if (i >= 2) {
        interruptedExport(folder, traceHeader(report, row), display, binary);
        continue;
      }
      const rows = i ? updated : original;
      const comparison = (event, index, unchanged) => {
        const bytes = png(105 + index);
        writeFileSync(join(folder, event + '.png'), bytes);
        const display = {
          statuses: [true, true, true, unchanged],
          raw: false,
          filters: [],
          hidden: [],
        };
        const shown = snapshot.filter((row) => unchanged || row[0] !== 'Unchanged');
        return {
          event,
          tab: 5,
          counts: [1, 1, 1, 1],
          display,
          checks: display.statuses,
          caption: 'Showing ' + shown.length + ' of 4 rows    ·    Full outer join    ·    82 ms',
          at: index < 3 ? '2025-01-01T10:05:00Z' : '2025-01-01T10:05:12Z',
          frame: sha256(bytes),
          rows: shown,
        };
      };
      const name = i ? 'refreshed.csv' : 'joined.csv';
      const bytes = ['region,total', ...rows.map((r) => r.join(','))].join('\n');
      const frame = png(75 + i);
      sums[name] = sha256(bytes);
      const connected = {
        event: 'connected',
        source: i ? 'service10.duckdb' : 'service0.duckdb',
        reconnect: Boolean(i),
        requests: [['/private.duckdb', 'Bearer']],
      };
      const events = [
        {
          event: 'launch',
          pid: i + 1,
          binary,
          display,
          files: i ? [] : files,
          cpu: 'fixture',
          arch: 'x86_64',
          os: 'Linux 6',
        },
        ...(i
          ? [
              click('Restore'),
              { event: 'restored', chart: true, requests: 0, preview: original },
              click('Comparison'),
              comparison('snapshot', 2, true),
              click('Refresh'),
              click('Refresh'),
              comparison('refreshed', 3, true),
              click('✓  Unchanged (1)   25.0%'),
              comparison('filtered', 4, false),
              query(4, [['1', '7', '0']]),
              click('Reconnect'),
              connected,
            ]
          : [
              { event: 'keys', shortcuts: ['ctrl+s'] },
              connected,
              query(3, [['11']]),
              query(4, [['22', '6']]),
              { event: 'error', position: 'Line 2, statement 2' },
              query(4, [['22', '1', '7']]),
              query(3, [['11', '7']]),
            ]),
        query(3, rows, ['region', 'total']),
        ...(i ? [] : [{ event: 'chart', sha256: sha256(chart), heights: [21, 62, 123] }]),
        click('Export'),
        { event: 'exported', name, sha256: sums[name], frame: sha256(frame) },
        ...(i
          ? []
          : [
              click('✓  Show only rows with differences'),
              click('Run Comparison'),
              click('Run comparison'),
              comparison('initial', 0, false),
              click('Unchanged (1)   25.0%'),
              comparison('compared', 1, true),
            ]),
        { event: 'quit', driver: 'libvulkan_lvp.so', exit: 0 },
        { event: 'closed', sha256: sums },
      ];
      const lines = [traceHeader(report, row), ...events.map((e) => ({ ...e, ns: ++ns }))];
      writeFileSync(
        join(folder, 'input.log'),
        lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      );
      writeFileSync(join(folder, name), bytes);
      writeFileSync(join(folder, 'frame.png'), frame);
      if (!i) writeFileSync(join(folder, 'chart.png'), chart);
    }
    const actual = ledgerResults(bundle, platform, binary);
    report.host = actual.host;
    report.cases.forEach((row, i) => Object.assign(row, { status: 'passed' }, actual.cases[i]));
    validateReport(manifest, current, bundle, platform, report, { record: true });
    writeFileSync(output(platform), JSON.stringify(report));
  }
  return { ...context, bundle, output };
}

test('installed Linux only contributes named rows per display, without masking conflicting results', (t) => {
  assert.deepEqual(ledgerIds, [
    'release.workflow',
    'release.reopen',
    'export.overwrite',
    'release.crash',
  ]);
  const { check, reports, current, manifest, dir, output } = ledgerFixture(t);
  assert.equal(check(false).missing, 2 * ledgerIds.length); // additional cases remain open on macOS and Windows
  const standalone = validateReports(manifest, current, dir, new Map(), false);
  assert.equal(standalone.missing, 8 + 2 * ledgerIds.length);
  assert.throws(
    () => validateReports(manifest, current, dir, new Map(), true),
    /Missing macos-arm64, windows-x64/,
  );
  for (const mode of linuxModes) {
    const target = standalone.targets['linux-' + mode];
    assert.deepEqual(target.installed.ids, ledgerIds);
    assert.equal(target.totals.passed, ledgerIds.length);
    assert.equal(target.totals.untested, 2);
  }
  assert.throws(() => check(), /lack passing evidence/);
  const platform = 'linux-x11';
  const report = reports.get(platform);
  report.cases.push({
    id: ledgerIds[0],
    revision: digest(ledgerIds[0]),
    status: 'failed',
    reason: 'also recorded',
  });
  assert.throws(() => check(false), /Duplicate installed Linux result/);
  report.cases.pop();
  const file = output(platform);
  const saved = JSON.parse(readFileSync(file));
  saved.cases[0].observed = 'A different observation';
  writeFileSync(file, JSON.stringify(saved));
  assert.throws(() => check(false), /Wrong installed Linux/);
  rmSync(file);
  assert.throws(() => check(false), /Installed Linux reports/);
});

test('Linux Ledger checks actual rows, actions, chart bars, process identity and preserved inputs across restart', (t) => {
  const { bundle, current } = ledgerFixture(t);
  const platform = 'linux-wayland';
  const inspect = () => ledgerResults(bundle, platform, current.packages.linux.binary);
  const file = (i, name) => join(bundle, 'artifacts', platform, ledgerIds[i], name);
  for (const [i, type, patch] of [
    [0, 'launch', { binary: digest('substituted') }],
    [0, 'keys', { shortcuts: ['ctrl+x'] }],
    [0, 'query', { rows: [['22']] }],
    [0, 'error', { position: 'Line 1, statement 1' }],
    [0, 'chart', { heights: [21, 21, 123] }],
    [0, 'initial', { checks: [true, true, true, true] }],
    [0, 'compared', { counts: [0, 0, 0, 0] }],
    [1, 'launch', { pid: 1 }],
    [1, 'restored', { requests: 1 }],
    [1, 'snapshot', { at: '2025-01-01T10:05:01Z' }],
    [1, 'snapshot', { tab: 6 }],
    [1, 'refreshed', { at: '2025-01-01T10:05:00Z' }],
    [
      1,
      'refreshed',
      { display: { statuses: [true, true, true, false], raw: false, filters: [], hidden: [] } },
    ],
    [1, 'refreshed', { caption: 'Showing 3 of 4 rows    ·    Full outer join' }],
    [1, 'refreshed', { rows: [] }],
    [1, 'filtered', { frame: digest('other') }],
    [1, 'filtered', { at: '2025-01-01T10:05:25Z' }],
    [1, 'filtered', { checks: [true, true, true, true] }],
    [1, 'connected', { source: 'service0.duckdb' }],
    [1, 'quit', { exit: 1 }],
    [1, 'closed', { sha256: {} }],
    [2, 'stopped', { partial: 0 }],
    [2, 'stopped', { owner: digest('unrelated') }],
    [2, 'exit', { code: 0 }],
    [2, 'cancelled', { journal: true }],
    [2, 'cancelled', { partial: 0 }],
    [2, 'cancelled', { keys: ['Enter'] }],
    [3, 'cancelled', { message: 'Export completed' }],
    [2, 'changed', { sha256: sha256('original contents\n') }],
    [2, 'recovered', { history: digest('replayed') }],
    [2, 'audit', { rows: [['3', '29']] }],
    [2, 'reader', { records: 2_000_002 }],
    [3, 'launch', { lock: false }],
    [3, 'exit', { marker: null }],
    [3, 'saved', { keys: ['ctrl+Return'] }],
    [3, 'restored', { history: digest('lost pending insertion') }],
    [3, 'audit', { rows: [['3', '1031']] }],
    [3, 'reader', { records: 2_000_003 }],
  ]) {
    const path = file(i, 'input.log');
    const original = readFileSync(path, 'utf8');
    const lines = original
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    Object.assign(
      lines.find((e) => e.event === type),
      patch,
    );
    writeFileSync(path, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
    assert.throws(inspect, Error, 'accepted changed ' + type);
    writeFileSync(path, original);
  }
  const log = file(1, 'input.log');
  const original = readFileSync(log, 'utf8');
  for (const [before, after] of [
    ['"target":"Refresh"', '"target":"Clear"'],
    ['"target":"✓  Unchanged (1)   25.0%"', '"target":"Unchanged (1)   25.0%"'],
    ['"South",null,"Removed"', '"South","South","Removed"'],
    ['"West","West","Unchanged"', '"West","North","Unchanged"'],
  ]) {
    const changed = original.replace(before, after);
    assert.notEqual(changed, original);
    writeFileSync(log, changed);
    assert.throws(inspect, /comparison|Unchanged/);
    writeFileSync(log, original);
  }
  appendFileSync(file(1, 'refreshed.csv'), '\nEast,999');
  assert.throws(inspect, /Wrong installed query/);
});

test('Wine and software graphics cannot satisfy native host and physical GPU requirements', (t) => {
  const context = setup(t);
  const windows = context.reports.get('windows-x64');
  windows.host.os = 'Windows 11 under Wine';
  assert.throws(() => context.check(), /native host/);
  windows.host.os = 'Windows 11';
  context.manifest.cases[0].physicalGpu = true;
  const linux = context.reports.get('linux-wayland');
  linux.host.renderer = 'Vulkan llvmpipe';
  assert.throws(() => context.check(), /Physical GPU/);
  const { id, revision } = linux.cases[0];
  linux.cases[0] = { id, revision, status: 'blocked', reason: 'No hardware GPU', owner: 'QA' };
  assert.equal(context.check(false).missing, 1);
  delete linux.cases[0].owner;
  assert.throws(() => context.check(false), /owner/);
});

test('skipped native execution and all other non-passing states block release', (t) => {
  const context = setup(t);
  const report = context.reports.get(platforms[0]);
  const { id, revision } = report.cases[0];
  for (const status of ['skipped', 'failed', 'blocked', 'partial', 'untested']) {
    report.cases[0] = { id, revision, status, reason: 'fixture only', owner: 'test runner' };
    assert.equal(context.check(false).missing, 1);
    assert.throws(() => context.check(), /lack passing evidence/);
  }
  report.cases.splice(0, 1);
  assert.throws(() => context.check(), /lack passing evidence/);
});

test('stale revision, missing observations, unknown or duplicate cases, and mismatched installed builds fail', (t) => {
  const context = setup(t);
  const platform = platforms[0];
  const original = context.reports.get(platform);
  for (const mutation of [
    (r) => {
      r.build = digest('changed');
    },
    (r) => {
      r.oracle = 'stale';
    },
    (r) => {
      r.web = '0'.repeat(40);
    },
    (r) => {
      r.platform = 'linux-x11';
    },
    (r) => {
      r.package.sha256 = digest('old archive');
    },
    (r) => {
      r.package.binary = digest('old binary');
    },
    (r) => {
      r.installedSha256 = digest('wrong installation');
    },
    (r) => {
      r.host.display = 'X11';
    },
    (r) => {
      r.host.os = 'macOS 15.3';
    },
    (r) => {
      r.host.arch = 'arm64';
    },
    (r) => {
      r.run = 'another-run';
    },
    (r) => {
      r.completedAt = '2025-02-29T00:00:00Z';
    },
    (r) => {
      r.status = 'skipped';
    },
    (r) => {
      r.completedAt = 'invalid';
    },
    (r) => {
      r.cases[0].revision = digest('obsolete');
    },
    (r) => {
      r.cases[0].status = 'PASS';
    },
    (r) => {
      r.cases[0].observed = 'as expected';
    },
    (r) => {
      delete r.cases[0].effects;
    },
    (r) => {
      r.cases[0].effects = 'UI side effects';
    },
    (r) => {
      delete r.cases[0].evidence;
    },
    (r) => {
      r.cases[0].id = 'unmapped';
    },
    (r) => {
      r.cases.push(r.cases[0]);
    },
  ]) {
    const changed = structuredClone(original);
    mutation(changed);
    context.reports.set(platform, changed);
    assert.throws(() => context.check(), Error, String(mutation));
  }
});

test('a recorded trace cannot be edited, removed, redirected or replaced by another platform’s evidence', (t) => {
  const context = setup(t);
  const folder = join(context.dir, 'artifacts', platforms[0], 'fixture-ui');
  const file = join(folder, 'input.log');
  appendFileSync(file, 'tampered');
  assert.throws(() => context.check(), /changed evidence/);
  rmSync(file);
  assert.throws(() => context.check(), /Missing input.log/);
  const another = join(context.dir, 'artifacts', platforms[1], 'fixture-ui', 'input.log');
  symlinkSync(another, file);
  assert.throws(() => context.check(), /unsafe evidence path/);
  rmSync(file);
  writeFileSync(file, readFileSync(another));
  assert.throws(() => context.check(), /mismatched trace/);
  const report = context.reports.get(platforms[0]);
  const row = report.cases[0];
  const header = JSON.stringify(traceHeader(report, row));
  writeFileSync(file, header + '\n');
  assert.throws(() => context.check(), /Missing trace/);
  writeFileSync(file, header + '\n' + platforms[1] + ' test-only log for fixture-ui');
  row.evidence['input.log'] = sha256(readFileSync(file));
  assert.throws(() => context.check(), /Reused evidence/);
});

test('gallery routes require a mapped case and fail on a new scene or duplicate mapping', () => {
  const fixture = {
    chart: { controls: ['plot'], trace: ['sales', 'chart'], evidence: { sum: 42 } },
  };
  const route = { scene: 'chart', cases: 'fixture-ui' };
  const scenes = galleryScenes(fixture, [route]);
  assert.throws(() => galleryScenes(fixture, []), /drift/);
  assert.throws(() => galleryScenes(fixture, [route, route]), /duplicate/);
  assert.throws(() => galleryLinks(scenes, new Map()), /Unmapped/);
  assert.deepEqual(galleryLinks(scenes, new Set(['fixture-ui'])).get('fixture-ui'), ['chart']);
});

test('gallery images and traces are supporting references only and cannot qualify an installed pass', (t) => {
  const { dir, current, manifest, reports } = setup(t);
  const gallery = join(dir, 'gallery');
  mkdirSync(gallery);
  const scene = {
    scene: 'chart',
    width: 850,
    height: 550,
    theme: 'light',
    trace: ['sales', 'chart'],
    controls: { plot: { x: 10, y: 20, width: 100, height: 200, role: 'img', label: 'Sales' } },
    evidence: { sum: 42 },
  };
  manifest.gallery = [
    {
      scene: 'chart',
      controls: ['plot'],
      trace: scene.trace,
      expected: scene.evidence,
      cases: ['fixture-ui'],
    },
  ];
  const check = () => galleryEvidence(manifest, gallery);
  const frame = join(gallery, 'chart-850-light.png');
  const metadata = join(gallery, 'chart-850-light.json');
  const write = (data) => writeFileSync(metadata, JSON.stringify(data));
  write(scene);
  assert.throws(check, /ENOENT/);
  writeFileSync(frame, png());
  assert.throws(check, /Wrong gallery dimensions/);
  const bytes = png(850, 550);
  writeFileSync(frame, bytes);
  const reference = check();
  assert.equal(reference.supportingOnly, true);
  assert.equal(reference.captures.length, 1);
  assert.equal(reference.capture, null);
  assert.equal(reference.missingCaptures.length, 5);
  assert.deepEqual(reference.sharedFrames, []);
  const file = join(gallery, 'capture.json');
  const sources = webDigest();
  const hashes = {
    'chart-850-light.json': sha256(readFileSync(metadata)),
    'chart-850-light.png': sha256(bytes),
  };
  writeFileSync(file, JSON.stringify({ sources, files: hashes }));
  assert.deepEqual(check().capture, { sources, sha256: sha256(readFileSync(file)) });
  for (const invalid of [
    { sources: 'invalid', files: hashes },
    { sources: digest('older web tree'), files: hashes },
    { sources, files: {} },
    { sources, files: { ...hashes, extra: digest('other') } },
    { sources, files: { ...hashes, 'chart-850-light.png': digest('another image') } },
    { sources, files: { ...hashes, 'chart-850-light.json': digest('another control') } },
  ]) {
    writeFileSync(file, JSON.stringify(invalid));
    assert.throws(check, /gallery/);
  }
  rmSync(file);
  assert.equal(validateReports(manifest, current, dir, new Map(), false, reference).missing, 8);
  assert.throws(
    () => validateReports(manifest, current, dir, new Map(), true, reference),
    /Installed target reports/,
  );
  writeFileSync(join(dir, 'artifacts', platforms[0], 'fixture-ui', 'frame.png'), bytes);
  reports.get(platforms[0]).cases[0].evidence['frame.png'] = sha256(bytes);
  assert.throws(
    () => validateReports(manifest, current, dir, reports, true, reference),
    /Web gallery frame/,
  );
  for (const edit of [
    { trace: ['chart'] },
    { evidence: { sum: 0 } },
    { controls: {} },
    { height: 1234 },
    { controls: { plot: { ...scene.controls.plot, x: 849 } } },
    { controls: { plot: { ...scene.controls.plot, width: '10' } } },
  ]) {
    write({ ...scene, ...edit });
    assert.throws(check, /gallery|Gallery/);
  }
  write(scene);
  rmSync(metadata);
  assert.throws(check, /No gallery captures/);
});

test('archive validation exercises the three platform layouts, embedded source drift and modified payloads', () => {
  execFileSync(
    'uv',
    [
      'run',
      '--offline',
      '--no-project',
      '--python',
      'python3',
      'python',
      '-B',
      coverage + 'test_packages.py',
    ],
    { cwd: root, stdio: 'pipe' },
  );
});
