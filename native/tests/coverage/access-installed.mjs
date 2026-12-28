// Replay installed actions independently. Expected values and file hashes
// stay outside the isolated desktop, which only receives procedure names.
import { readdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { file, installedHost } from './installed.mjs';
import { check, sameSet, sha256 } from './source.mjs';

const plans = {
  'access.default': 'default',
  'access.grant': 'grant',
  'access.revoke': 'revoke',
  'access.protected': 'protected',
  'access.rollback': 'rollback',
  'access.extensions': 'extensions',
  'sql.private': 'private',
};

export const accessIds = Object.keys(plans);
export function accessInputs(ids = accessIds) {
  return Object.fromEntries(
    ids.map((id) => {
      check(Object.hasOwn(plans, id), 'Unknown installed access procedure ' + id);
      return [id, plans[id]];
    }),
  );
}

const fixtures = {
  default: { 'A.csv': 'id\n71\n' },
  grant: { 'A.csv': 'id,n\n1,10\n2,20\n3,30\n', 'B.csv': 'id,m\n2,19\n3,29\n4,41\n' },
  revoke: { 'A.csv': 'id\n7\n8\n' },
  rollback: { 'A.csv': 'id\n7\n8\n' },
  protected: { 'A.csv': 'id,n\n1,20\n2,40\n' },
  extensions: {
    'orders.json': '[{"id":7},{"id":8}]',
    'unapproved.duckdb_extension': 'fixture only\n',
  },
  private: {},
};
const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const literal = (s) => "'" + s.replaceAll("'", "''") + "'";
const numericId = (id) => Number.isSafeInteger(id) && id > 0;
const seed = 'SELECT 99 AS unexecuted';
const first = [['A.csv', 'A']];
const denied = 'Line 1, statement 1\n';
const permission = (path) => denied + 'Permission Error: Cannot access file "' + path + '"';
const refused = denied + 'This statement is not permitted in a workspace script.';
const protectedView =
  denied + 'Managed sources and result objects are protected. Use the explorer to change them.';

function replay(id, events) {
  const mode = plans[id];
  const inputs = Object.fromEntries(
    Object.entries(fixtures[mode]).map(([name, text]) => [
      name,
      { bytes: Buffer.byteLength(text), sha256: sha256(text) },
    ]),
  );
  const root = events[0].cwd;
  const path = (name) => join(root, 'inputs', id, name);
  const a = path('A.csv'),
    b = path('B.csv');
  const expr = (name) => 'read_csv(' + literal(name) + ')';
  let at = 0,
    live,
    observed,
    effects,
    currentSources = [];
  function next(name, attrs = {}) {
    const e = events[at++];
    check(e?.event === name, 'Expected ' + name + ' at access step ' + at);
    for (const [key, value] of Object.entries(attrs))
      check(equal(e[key], value), 'Unexpected ' + name + ' ' + key + ' at access step ' + at);
    return e;
  }
  function launch(paths) {
    const e = next('launch', {
      cwd: root,
      files: paths.map((s) => s.split('/').at(-1)),
      arguments: paths,
      inputs,
      lock: true,
    });
    check(
      !live && hash(e.owner) && isAbsolute(root) && root.endsWith('/' + e.display + '-access'),
      'Unexpected workspace owner or access fixture',
    );
    live = e;
  }
  function quit() {
    const e = next('quit', {
      pid: live.pid,
      lock: false,
      owner: false,
      exit: 0,
      inputs,
      folders: [],
      sources: currentSources.map(([name, alias]) => ({
        path: path(name),
        alias,
        sheet: '',
        workbook: '',
        folder: '',
        identity: '',
      })),
    });
    check(hash(e.workspace) && hash(e.database), 'Missing durable workspace or database');
    live = null;
  }
  function observe(stage, sources, aliases = sources.map(([, alias]) => 'Actions for ' + alias)) {
    currentSources = sources;
    const { tabs } = next('observed', {
      stage,
      pid: live.pid,
      owner: live.owner,
      lock: true,
      sources,
      handles: [],
      aliases,
    });
    check(
      tabs.length > 0 && tabs.every(numericId) && new Set(tabs).size === tabs.length,
      'Invalid live tabs',
    );
    return tabs;
  }
  function sql(statement, headers, rows, tab) {
    const e = next('sql', { sql: statement, error: null, headers, rows, total: rows.length });
    check(numericId(e.tab) && (tab === undefined || tab === e.tab), 'Wrong query tab');
    return e.tab;
  }
  function reject(statement, error, tab) {
    const e = next('sql', { sql: statement, headers: [], rows: [], total: 0, tab });
    check(
      typeof e.error === 'string' && e.error.startsWith(error),
      'Missing or incorrect access denial',
    );
  }
  const key = (shortcut) => next('key', { shortcut });
  const click = (target) => next('click', { target });
  const edit = (field, text) => next('edit', { field, text });
  const frame = (name = 'frame.png') => next('frame', { name });
  const watch = (name) => ({ paths: [name], events: [] });
  function add(name) {
    click('+   Add data');
    click('Choose files or databases');
    edit('File or folder path', name);
    click('Open');
  }
  const startup = [join(root, 'Start.sql')];
  if (['protected', 'revoke', 'rollback'].includes(mode)) startup.unshift(a);
  if (mode === 'extensions') startup.unshift(path('orders.json'));
  launch(startup);

  if (mode === 'default') {
    const tab = sql('SELECT 42 AS answer', ['answer'], [['42']]);
    reject('SELECT id FROM ' + expr(a), permission(a), tab);
    frame('file.png');
    const url = events.find((e) => e.event === 'denials')?.url;
    check(
      /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/orders\.csv$/.test(url) && new URL(url).port,
      'Expected live loopback fixture',
    );
    reject(
      'SELECT id FROM ' + expr(url),
      'Access is restricted. Check the endpoint and allowed paths.',
      tab,
    );
    frame();
    next('denials', { watch: watch(a), requests: [], url });
    check(equal(observe('unapproved', []), [tab]), 'Unexpected implicit registration');
    observed =
      'A normal query returned 42. Both the unregistered CSV and the loopback URL were refused.';
    effects = 'The CSV was never opened and the local HTTP server received no requests.';
  } else if (mode === 'grant') {
    key('ctrl+t');
    add(a);
    const tabs = observe('first', first);
    check(tabs.length === 3, 'Expected two live editors and an A preview');
    key('ctrl+1');
    sql('SELECT sum(n) AS total FROM pondpilot.main.A', ['total'], [['60']], tabs[0]);
    key('ctrl+2');
    sql('SELECT sum(n) AS total FROM ' + expr(a), ['total'], [['60']], tabs[1]);
    reject('SELECT sum(m) AS total FROM ' + expr(b), permission(b), tabs[1]);
    frame('denied.png');
    next('denied', { watch: watch(b) });
    add(b);
    key('ctrl+1');
    sql(
      'SELECT id, n+m AS total FROM pondpilot.main.A JOIN pondpilot.main.B USING(id) ORDER BY id',
      ['id', 'total'],
      [
        ['2', '39'],
        ['3', '59'],
      ],
      tabs[0],
    );
    const after = observe('both', [...first, ['B.csv', 'B']]);
    check(equal(after.slice(0, 2), tabs.slice(0, 2)), 'Adding B replaced an existing script tab');
    frame();
    observed =
      'Both pre-existing tabs read A and returned 60. After B was approved the original tab joined both files and returned 39 and 59.';
    effects = 'Before approval B had no file opens. Both files retained their original bytes.';
  } else if (mode === 'revoke') {
    const left = sql('SELECT id FROM pondpilot.main.A ORDER BY id', ['id'], [['7'], ['8']]);
    key('ctrl+t');
    const right = sql('SELECT id FROM ' + expr(a) + ' ORDER BY id', ['id'], [['7'], ['8']]);
    const tabs = observe('open', first);
    check(equal(tabs, [left, right]), 'Expected two distinct consumers of the same file');
    click('Actions for A');
    click('Remove from workspace');
    click('Remove');
    check(equal(observe('removed', []), tabs), 'Removing a source closed a script');
    for (const [i, tab] of tabs.entries()) {
      key('ctrl+' + (i + 1));
      next('result', { index: i + 1, active: tab, preview: true, rerun: true, export: false });
      frame('old-' + (i + 1) + '.png');
      reject('SELECT count(*) AS n FROM ' + expr(a), permission(a), tab);
    }
    frame();
    sql(
      "SELECT count(*) AS views FROM duckdb_views() WHERE database_name='pondpilot' AND view_name='A'",
      ['views'],
      [['0']],
      right,
    );
    next('denied', { watch: watch(a) });
    check(equal(observe('complete', []), tabs), 'Revocation changed tab identities');
    observed =
      'The named view and explicit CSV reader each returned 7 and 8. After removal both grids became saved previews with rerun controls and no export.';
    effects = 'The view disappeared. Neither tab could reopen the file and no handle remained.';
  } else if (mode === 'rollback') {
    const tab = sql('SELECT sum(id) AS total FROM pondpilot.main.A', ['total'], [['15']]);
    click('Actions for A');
    click('Rename alias');
    edit('Name', 'Replacement');
    click('Save');
    next('error', {
      warning: 'File unavailable. Check its location and permissions or relink it.',
      missing: true,
      original: inputs['A.csv'].sha256,
    });
    frame('missing.png');
    click('Refresh data explorer');
    check(equal(observe('restored', first), [tab]), 'Failed rename replaced the editor');
    sql('SELECT id FROM pondpilot.main.A ORDER BY id', ['id'], [['7'], ['8']], tab);
    sql(
      "SELECT view_name FROM duckdb_views() WHERE database_name='pondpilot' AND NOT internal ORDER BY 1",
      ['view_name'],
      [['A']],
      tab,
    );
    frame();
    quit();
    launch([]);
    sql('SELECT count(*) AS n FROM pondpilot.main.A', ['n'], [['2']], tab);
    check(equal(observe('reopened', first), [tab]), 'Restart lost the original alias or editor');
    observed =
      'The missing input prevented a rename. The recovered view returned 7 and 8 and the reopened workspace counted two rows.';
    effects =
      'Only the original alias survived. The input digest and script identity were preserved.';
  } else if (mode === 'extensions') {
    const tab = sql('SELECT id FROM pondpilot.main.orders ORDER BY id', ['id'], [['7'], ['8']]);
    const artifact = path('unapproved.duckdb_extension');
    reject('LOAD ' + literal(artifact), refused, tab);
    frame();
    sql('SELECT 1 AS ready', ['ready'], [['1']], tab);
    reject('INSTALL ' + literal(artifact), refused, tab);
    const modules = ['avro', 'ducklake', 'httpfs', 'iceberg', 'quack'].map(
      (s) => s + '.duckdb_extension',
    );
    next('modules', {
      before: {},
      after: {},
      mapped: modules,
      current: modules,
      watch: watch(artifact),
    });
    sql('SELECT sum(id) AS total FROM pondpilot.main.orders', ['total'], [['15']], tab);
    check(
      equal(observe('rejected', [['orders.json', 'orders']]), [tab]),
      'Reader registration changed',
    );
    observed =
      'The linked JSON reader returned 7 and 8, then 15 after both LOAD and INSTALL were denied.';
    effects =
      'The unapproved extension was never opened. The module set and empty user extension cache were unchanged.';
  } else if (mode === 'private') {
    frame('prior.png');
    click('Close');
    const e = next('private', {
      safe: true,
      rows: [],
      withheld: true,
      notices: [
        'Session only',
        'This query contains connection details and stays in this session.',
        'Remove credentials from SQL. Enter them here for this session.',
      ],
    });
    check(
      e.history.at(-1) === 'manual' && e.history.every((kind) => ['manual', 'auto'].includes(kind)),
      'Unexpected private history entry',
    );
    const scan = (stage) =>
      next('scan', {
        stage,
        files: [
          'sql.private.log',
          'state/pondpilot/pondpilot.db',
          'state/pondpilot/workspace.json',
          'state/pondpilot/workspace.lock',
        ],
        clean: true,
        remotes: 0,
        stored: false,
      });
    quit();
    scan('closed');
    launch([]);
    const [tab] = observe('restored', []);
    frame();
    sql(
      "SELECT count(*) AS n FROM duckdb_databases() WHERE database_name='sample'",
      ['n'],
      [['0']],
      tab,
    );
    quit();
    scan('restart');
    observed =
      'The session-only warning preceded a review prompt. The prior safe SQL reopened and no database was attached.';
    effects =
      'The synthetic marker was absent from the process log, local database and saved workspace before and after restart.';
  } else {
    ({ observed, effects } = replayProtected(
      { next, click, key, edit, frame, observe, sql, reject },
      a,
      events,
    ));
  }
  if (live) quit();
  next('finish', { inputs, seed, locked: false, owner: false });
  check(at === events.length, 'Unexpected extra access events');
  return { status: 'passed', observed, effects };
}

export function verifyAccessTrace(id, header, events, files, platform, binary) {
  check(
    Object.hasOwn(plans, id) &&
      header.id === id &&
      header.platform === platform &&
      ['linux-x11', 'linux-wayland'].includes(platform) &&
      header.installedSha256 === binary &&
      hash(binary),
    'Wrong installed access identity',
  );
  let previous = 0n,
    host,
    pid;
  const frames = new Set();
  for (const e of events) {
    check(
      typeof e.ns === 'string' && /^\d+$/.test(e.ns) && BigInt(e.ns) > previous,
      'Access event order changed',
    );
    previous = BigInt(e.ns);
    if (e.event === 'launch') {
      check(
        !pid &&
          numericId(e.pid) &&
          e.binary === binary &&
          'linux-' + e.display === platform &&
          e.os.startsWith('Linux ') &&
          e.arch === 'x86_64' &&
          e.cpu &&
          e.driver === 'libvulkan_lvp.so',
        'Unexpected installed access process',
      );
      pid = e.pid;
      const observed = installedHost(e, e, platform);
      host ??= observed;
      check(equal(host, observed), 'Access host changed across restart');
    } else if (e.event === 'frame') {
      check(
        pid &&
          /^[\w-]+\.png$/.test(e.name) &&
          !frames.has(e.name) &&
          files.has(e.name) &&
          sha256(files.get(e.name)) === e.sha256,
        'Wrong access frame digest or duplicate frame',
      );
      frames.add(e.name);
    } else if (e.event === 'quit') {
      check(pid && pid === e.pid, 'Wrong access workspace exited');
      pid = undefined;
    } else if (e.event === 'failure') {
      check(
        e === events.at(-1) && typeof e.reason === 'string' && e.reason.trim(),
        'Incomplete access failure',
      );
    }
  }
  sameSet(frames, new Set(files.keys()), 'Access frames ' + id);
  if (events.at(-1)?.event === 'failure')
    return {
      host,
      result: {
        status: 'failed',
        reason: 'Installed ' + plans[id] + ' interrupted. ' + events.at(-1).reason,
      },
    };
  check(
    host && !pid && frames.has('frame.png'),
    'Missing installed access frame or unclosed process',
  );
  return { host, result: replay(id, events) };
}

export function accessResults(dir, platform, binary, ids = accessIds) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed access case folders');
  let host;
  const cases = ids.map((id) => {
    const base = join(folder, id);
    const [header, ...events] = file(base, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l));
    const files = new Map(
      readdirSync(base)
        .filter((n) => n !== 'input.log')
        .map((n) => [n, file(base, n)]),
    );
    const verified = verifyAccessTrace(id, header, events, files, platform, binary);
    if (verified.host) {
      host ??= verified.host;
      check(equal(host, verified.host), 'Mixed access host');
    }
    return verified.result;
  });
  check(host, 'No access process observed');
  return { host, cases };
}

function replayProtected({ next, click, key, edit, frame, observe, sql, reject }, path, events) {
  const alias = 'West "net"';
  const view = 'pondpilot.main."WeSt ""NeT"""';
  click('Actions for A');
  click('Rename alias');
  edit('Name', alias);
  click('Save');
  const renamed = next('state', {
    step: 'renamed',
    folders: [],
    sources: [{ path, alias, sheet: '', workbook: '', folder: '', identity: '' }],
  });
  check(
    renamed.tree.includes('Toggle columns for ' + alias + ' (A)'),
    'Quoted alias absent from explorer',
  );
  const tab = events.find((e) => e.event === 'sql')?.tab;
  for (const query of [
    'ALTER VIEW ' + view + ' RENAME TO changed',
    'CREATE OR REPLACE VIEW ' + view + ' AS SELECT 99 AS id',
    'DROP VIEW ' + view,
  ]) {
    reject(query, protectedView, tab);
    sql(
      'SELECT id,n FROM ' + view + ' ORDER BY id',
      ['id', 'n'],
      [
        ['1', '20'],
        ['2', '40'],
      ],
      tab,
    );
  }
  frame('alias.png');
  key('ctrl+alt+c');
  for (let i = 0; i < 2; i++) {
    click('Select a file or table');
    click('SQL query');
  }
  edit('Source A SQL', 'SELECT id::BIGINT AS id, n::VARCHAR AS note FROM ' + view);
  edit(
    'Source B SQL',
    "SELECT 1::BIGINT AS id, regexp_extract(current_query(), '__pondpilot_comparison_[0-9]+_rows') AS note",
  );
  click('Analyze schemas');
  next('key-column', { column: 'id' });
  click('Full outer join');
  click('Run Comparison');
  click('Run comparison');
  const before = next('comparison', {
    raw: false,
    keys: ['id'],
    headers: ['Status', 'Key · id', 'A · note', 'B · note', 'Δ · note'],
  });
  const table = before.rows.find((r) => r[1] === '1')?.[3];
  const ordered = (rows) => rows.toSorted((a, b) => Number(a[1]) - Number(b[1]));
  check(
    /^__pondpilot_comparison_[1-9]\d*_rows$/.test(table) &&
      equal(ordered(before.rows), [
        ['Modified', '1', '20', table, 'Modified'],
        ['Removed', '2', '40', null, 'Removed'],
      ]),
    'Missing live comparison identifier or wrong joined values',
  );
  frame('comparison.png');
  key('ctrl+1');
  const qualified = 'temp.main."' + table.toUpperCase() + '"';
  const catalog =
    "SELECT count(*) AS visible FROM duckdb_tables() WHERE starts_with(table_name, '__pondpilot_comparison_')";
  sql(catalog, ['visible'], [['0']], tab);
  for (const stmt of [
    'ALTER TABLE ' + qualified + ' RENAME TO changed',
    'DROP TABLE ' + qualified,
  ]) {
    reject(
      stmt,
      denied + 'Catalog Error: Table with name ' + table.toUpperCase() + ' does not exist!',
      tab,
    );
    sql(catalog, ['visible'], [['0']], tab);
  }
  sql(
    'CREATE OR REPLACE TEMP TABLE ' +
      qualified +
      ' AS SELECT 91 AS local_value; SELECT * FROM ' +
      qualified,
    ['local_value'],
    [['91']],
    tab,
  );
  sql('DROP TABLE ' + qualified + '; ' + catalog, ['visible'], [['0']], tab);
  sql(
    "CREATE TABLE personal AS SELECT 82 AS n; DROP TABLE personal; SELECT count(*) AS leftover FROM duckdb_tables() WHERE table_name='personal'",
    ['leftover'],
    [['0']],
    tab,
  );
  check(
    equal(
      observe(
        'intact',
        [['A.csv', alias]],
        ['Actions for ' + alias + ' (A)', 'Actions for Comparison'],
      ),
      [tab, before.tab],
    ),
    'Wrong editor or comparison tab',
  );
  key('ctrl+2');
  click('Table view');
  const after = next('comparison', {
    tab: before.tab,
    raw: true,
    keys: ['id'],
    headers: ['_row_status', '_key_id', 'note_a', 'note_b', 'note_status'],
  });
  check(
    equal(ordered(after.rows), [
      ['modified', '1', '20', table, 'modified'],
      ['removed', '2', '40', null, 'removed'],
    ]),
    'The editor changed the private comparison table',
  );
  frame();
  return {
    observed:
      'The mixed-case quoted alias survived ALTER, REPLACE and DROP. The editor could not see, alter or drop the comparison table.',
    effects:
      'A same-name temporary table held 91 only in its own session. The original comparison still returned the modified and removed rows, and an ordinary managed database table could be dropped.',
  };
}
