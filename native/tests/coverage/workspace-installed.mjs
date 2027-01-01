// Replay the installed UI inputs and saved rows on the host. No expected
// database contents or sample traces enter the private desktop.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { file, installedHost } from './installed.mjs';
import { check, sameSet, sha256 } from './source.mjs';

const plans = {
  '3060312a149e20fe': 'iphone',
  '3fb7ceb6a085faa6': 'ipad',
  a922efbb9943ffe1: 'pixel',
  ce4f5aeb2ec0dbc7: 'resize',
  '818d174e198a2aaf': 'unsupported',
  '036cbc4140923918': 'startup',
  f7a509c31ae5acb4: 'blocked',
  dfdcdc51acf1ecef: 'takeover',
  '98644bfe914f69d1': 'return',
  'storage.stale-lock': 'stale',
  'storage.corrupt': 'corrupt',
  'storage.future': 'future',
  'storage.read-only': 'readonly',
  'storage.kill-commit': 'commit',
  'storage.fresh': 'fresh',
  'storage.live': 'live',
  'storage.disk-full': 'full',
  'storage.atomic': 'atomic',
  'storage.clear-db': 'clear-db',
  'storage.clear-app': 'clear-app',
  'duck.empty-file': 'empty',
  'duck.wal': 'wal',
  'duck.checkpoint-target': 'target',
  'duck.migrate-view': 'view',
  'duck.threads': 'threads',
  '4bd9c948214bcef4': 'migrate',
  'storage.kill-migration': 'interrupt',
};
export const workspaceIds = Object.keys(plans);
export function workspaceInputs(ids = workspaceIds) {
  return Object.fromEntries(
    ids.map((id) => {
      check(Object.hasOwn(plans, id), 'Unknown installed workspace procedure ' + id);
      return [id, plans[id]];
    }),
  );
}

const first = 'SELECT 11 AS original';
const draft = 'SELECT 275 AS before_ready';
const second = 'SELECT 22 AS from_a';
const last = 'SELECT 33 AS from_b';
const acknowledged = 'SELECT 42 AS acknowledged';
const marker = 'CREATE TABLE receipts AS SELECT 311 AS n; SELECT n FROM receipts';
const remaining =
  "SELECT count(*) AS remaining FROM duckdb_tables() WHERE database_name='pondpilot' AND table_name IN ('receipts','pasted_csv')";
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function control(button, name, enabled = true) {
  check(
    equal(button, { name, enabled, sensitive: enabled }),
    'Unexpected control state for ' + name,
  );
}

function state(event, sql) {
  const { version, tabs, active } = event.state;
  check(
    version === 1 &&
      Array.isArray(tabs) &&
      tabs.length > 0 &&
      Number.isInteger(active) &&
      tabs[active]?.sql === sql &&
      tabs.every((t) => /^[1-9]\d*$/.test(t.id)) &&
      new Set(tabs.map((t) => t.id)).size === tabs.length,
    'Wrong active script, SQL or tab identity at ' + event.event,
  );
  return tabs[active];
}

function unexecuted(event, sql) {
  const t = state(event, sql);
  check(!t.runs && equal(t.rows, []) && equal(t.headers, []), 'A draft ran without explicit input');
  return t.id;
}

function query(event, sql, headers, rows) {
  const t = state(event, sql);
  check(equal(t.headers, headers) && equal(t.rows, rows), 'Wrong restored result for ' + sql);
  return t.id;
}

function checkFixture(e, mode) {
  const s = e.state;
  const atomic = mode === 'atomic',
    paste = mode === 'clear-app';
  const script = s.tabs[s.active];
  check(
    hash(e.owner) &&
      hash(e.snapshot) &&
      e.file === sha256('amount\n17\n') &&
      s.version === 1 &&
      s.active === 0 &&
      s.tabs.length === (paste || atomic ? 2 : 1) &&
      !s.closed.length &&
      s.light === !atomic &&
      s.sidebar === (atomic ? 0 : 280) &&
      equal(s.sources, [['A.csv', 'A']]) &&
      script.name === 'Original' &&
      script.kind === 'script' &&
      script.sql === acknowledged &&
      script.history.some(([kind, sql]) => ['run', 'auto'].includes(kind) && sql === marker) &&
      equal(script.history.at(-1), ['manual', acknowledged]),
    'Missing saved source, layout, history or marked script',
  );
  if (atomic)
    check(
      s.tabs[1].kind === 'comparison' &&
        s.tabs[1].comparison.algorithm === 'auto' &&
        s.tabs[1].id !== script.id,
      'Missing comparison in acknowledged snapshot',
    );
  if (paste)
    check(
      s.tabs[1].kind === 'file' && s.tabs[1].name === 'pasted_csv',
      'Missing imported clipboard table',
    );
}

function checkView(e, legacy, index) {
  const old = '"memory"."main"."a""b"',
    other = '"memory"."main"."orders"',
    db = '"memory"."main"."events"';
  const target = '"pondpilot"."main"."a""b"',
    key = index < 0 ? old : target;
  const diagram = e.diagram,
    comparison = e.comparison;
  check(
    e.version === 1 &&
      e.catalog === (index < 0 ? '' : 'pondpilot') &&
      equal(e.ids, [1, 2, 3]) &&
      equal(e.sources, legacy.sources) &&
      e.sources.length === 2 &&
      e.sources[0] === sha256('v\n41\n') &&
      hash(e.sources[1]) &&
      e.object === key &&
      e.sql === 'SELECT * FROM ' + old &&
      e.script.name === 'Original' &&
      (e.script.versions ?? []).every((v) => v.kind === 'manual' && v.content === e.sql),
    'Migration lost an input or rewrote or executed SQL',
  );
  check(
    diagram.scope === key &&
      equal(diagram.objects, [key, other, db]) &&
      equal(diagram.positions, [{ table: key, x: 24, y: 46 }]) &&
      diagram.selected.table === key &&
      diagram.selected.target === other &&
      comparison.left === key &&
      comparison.right === old &&
      comparison.query_b &&
      comparison.data_b === key &&
      comparison.common_filter === old,
    'Migration confused a filename, database, filter, relation or query',
  );
  check(
    index < 0
      ? equal(e.access, { [old]: 50, [target]: 80 })
      : equal(Object.keys(e.access), [target]) &&
          (index === 0 ? e.access[target] === 80 : e.access[target] > 80),
    'Migration lost the newer access time or failed to track the preview',
  );
}

function replay(mode, events) {
  let at = 0;
  function next(name, pid) {
    const row = events[at++];
    check(
      row?.event === name && (pid === undefined || row.pid === pid),
      'Expected ' + name + ' at workspace step ' + at,
    );
    return row;
  }
  function launch(files = [], boundary = null) {
    const row = next('launch');
    check(
      equal(row.files, files) && row.boundary === boundary,
      'Wrong opening arguments or interruption point',
    );
    return row.pid;
  }
  function doc(name, pid, sql, request = false) {
    const e = next(name, pid);
    check(
      hash(e.owner) && e.locked && e.request === request,
      'Wrong workspace lock or request during ' + name,
    );
    state(e, sql);
    return e;
  }
  function frame(pid, name = 'frame.png') {
    check(next('frame', pid).name === name, 'Wrong workspace frame ' + name);
  }
  function exit(pid, code = 0, locked = false) {
    const e = next('exit', pid);
    check(e.code === code && e.locked === locked, 'Wrong exit or lingering writer');
  }
  function checkpoint(pid) {
    const e = next('checkpoint', pid);
    check(
      e.note === 'Workspace database checkpointed' && Number.isSafeInteger(e.bytes) && e.bytes > 0,
      'Missing successful managed checkpoint',
    );
    return e.bytes;
  }
  function size(name, pid) {
    const e = next(name, pid);
    check(
      e.state === 'Persistent' &&
        Number.isSafeInteger(e.bytes) &&
        e.bytes >= 1024 &&
        e.bytes < 1024 ** 2 &&
        e.name ===
          'Database size   ' + (Math.floor((e.bytes * 10) / 1024) / 10).toFixed(1) + ' KiB' &&
        hash(e.owner),
      'Displayed database size disagrees with the managed file',
    );
    return e;
  }
  function intact(source) {
    const e = next('intact');
    check(
      hash(e.db) && hash(e.session) && source.session === e.session && source.db === e.db,
      'Another workspace changed',
    );
  }
  const original = ['Original.sql'];
  let observed;
  let effects;
  const compact = { iphone: [369, 800], ipad: [559, 800], pixel: [362, 800], resize: [400, 600] };
  if (mode === 'unsupported') {
    const pid = launch(['Budget.unsupported']);
    const e = next('invalid', pid);
    check(
      e.notice === 'Unsupported file type   Budget.unsupported' &&
        e.before === sha256('SELECT 999 AS forbidden'),
      'Missing unsupported target indication',
    );
    frame(pid, 'notice.png');
    const empty = doc('empty', pid, '');
    check(
      empty.state.tabs.every((t) => !t.runs && !t.sql),
      'Unexpected action on unsupported input',
    );
    const id = unexecuted(empty, '');
    check(
      query(next('query', pid), acknowledged, ['acknowledged'], [['42']]) === id,
      'New query not usable',
    );
    frame(pid);
    exit(pid);
    check(next('preserved').after === e.before, 'Unsupported input changed');
    observed = e.notice + '. A new script returned 42 in the same process.';
    effects =
      'The unsupported document was unchanged and its embedded SQL did not appear in a tab.';
  } else if (Object.hasOwn(compact, mode)) {
    const pid = launch(original);
    const id = unexecuted(doc('initial', pid, first), first);
    const target = next('target', pid);
    const host = events[0];
    check(
      target.title === '# PondPilot for Linux x86-64' &&
        host.arch === 'x86_64' &&
        equal(target.launcher, ['Type=Application', 'Exec=pondpilot %F', 'Terminal=false']),
      'Missing Linux desktop package metadata',
    );
    const sizes = [];
    for (const [index, requested] of [[1280, 800], compact[mode], [1280, 800]].entries()) {
      const number = String(index + 1);
      check(
        query(next('query', pid), 'SELECT ' + number + ' AS viewport', ['viewport'], [[number]]) ===
          id,
        'Resize changed the active tab',
      );
      const e = next('window', pid);
      // A tiling compositor can assign less than the client minimum.
      // Accept only the requested or constrained size, then check the
      // controls against the window geometry actually reported by the host.
      const constrained = [Math.max(850, requested[0]), Math.max(550, requested[1])];
      const [w, h] = e.actual;
      check(
        equal(e.requested, requested) &&
          (equal(e.actual, constrained) ||
            (host.display === 'wayland' && equal(e.actual, requested))) &&
          equal(e.minimum, host.display === 'x11' ? [850, 550] : null),
        'Unexpected requested or displayed window geometry',
      );
      check(
        equal(e.explorer, [w < 700 ? 'Show explorer' : 'Collapse sidebar']),
        'Explorer obscured the compact workspace or did not return',
      );
      control(e.run, 'Run all');
      check(
        equal(e.warnings, []) &&
          e.rects.length === 3 &&
          e.rects.every(
            ([x, y, rw, rh], i) =>
              [x, y, rw, rh].every(Number.isSafeInteger) &&
              x >= 0 &&
              y >= 0 &&
              x + rw <= w &&
              y + rh <= h &&
              rw >= [300, 45, 150][i] &&
              rh >= [22, 20, 22][i],
          ),
        'Missing or clipped desktop controls',
      );
      sizes.push(e.actual.join('×'));
      frame(pid, ['initial.png', 'compact.png', 'frame.png'][index]);
    }
    exit(pid);
    observed =
      target.title.slice(2) +
      ' desktop launcher. Requested ' +
      compact[mode].join('×') +
      ' and measured ' +
      sizes.join(' → ') +
      '. The editor, Run all and result grid remained usable.';
    effects =
      'The same script returned 1, 2 and 3. No mobile warning or source modification occurred.';
  } else if (mode === 'startup') {
    const a = launch(original, 'pondpilot.db');
    const early = doc('early', a, draft);
    const id = unexecuted(early, draft);
    check(
      equal(
        early.state.tabs.map((t) => t.sql),
        [first, draft],
      ),
      'Cold-open document was replaced',
    );
    for (const enabled of [false, true]) {
      const e = next(enabled ? 'ready' : 'waiting');
      check(e.paused === !enabled && e.buttons.length === 2, 'Missing real database pause');
      control(e.buttons[0], 'Run all', enabled);
      control(e.buttons[1], 'Run options', enabled);
      if (!enabled) frame(a, 'opening.png');
    }
    const hydrated = doc('hydrated', a, draft);
    check(
      hydrated.owner === early.owner && equal(hydrated.state, early.state),
      'Database reply reset a script',
    );
    exit(a);
    const b = launch();
    const restored = doc('restored', b, draft);
    check(
      restored.owner !== early.owner && equal(restored.state, early.state),
      'Reopen lost or ran a draft',
    );
    frame(b);
    check(
      query(next('query', b), draft, ['before_ready'], [['275']]) === id,
      'Result went to a different tab',
    );
    exit(b);
    observed =
      'Both Run controls were disabled at the first database sync and enabled after it. The explicit query returned 275.';
    effects =
      'The two original script IDs and the early edit survived hydration and restart without a result or run entry.';
  } else if (['blocked', 'takeover', 'return'].includes(mode)) {
    let a = launch(original);
    const initial = doc('original', a, first);
    const id = unexecuted(initial, first);
    let b = launch();
    const blocked = next('blocked', b);
    control(blocked.button, 'Take over');
    check(
      blocked.owner === initial.owner && blocked.locked && !blocked.request,
      'Second instance acquired the writer',
    );
    let writer = doc('writer', a, second);
    check(
      writer.owner === initial.owner && unexecuted(writer, second) === id,
      'Original editor lost ownership',
    );
    frame(b);
    const transfers = ['blocked', 'takeover', 'return'].indexOf(mode);
    const owners = new Set([initial.owner]);
    for (let i = 0; i < transfers; ++i) {
      if (i === 1) {
        const edited = doc('second-writer', a, last);
        check(
          edited.owner === writer.owner && unexecuted(edited, last) === id,
          'Second workspace edit reached the wrong document',
        );
        writer = edited;
      }
      const handoff = next('handoff');
      check(handoff.source === a && handoff.destination === b, 'Wrong takeover direction');
      control(handoff.button, 'Take over');
      const received = doc('received', b, i ? last : second);
      check(
        !owners.has(received.owner) && equal(received.state, writer.state),
        'Stale owner or lost edit after handoff',
      );
      owners.add(received.owner);
      writer = received;
      frame(b, 'transfer' + i + '.png');
      [a, b] = [b, a];
    }
    exit(b, 0, true);
    exit(a);
    const reader = launch();
    const restored = doc('reopened', reader, transfers === 2 ? last : second);
    check(
      !owners.has(restored.owner) && equal(restored.state, writer.state),
      'Closing a blocked window replaced saved changes',
    );
    exit(reader);
    observed =
      'Two installed processes held one writer lock through ' + transfers + ' ownership transfers.';
    effects =
      'The blocked window stayed open and closing it left the active writer intact. Restart restored the last acknowledged edit.';
  } else if (mode === 'stale') {
    const a = launch(original);
    const prior = doc('writer', a, second);
    exit(a, -9);
    const b = launch();
    const recovered = doc('recovered', b, second);
    check(
      equal(recovered.state, prior.state) && recovered.owner !== prior.owner,
      'Stale claim or lost edit after SIGKILL',
    );
    const request = next('request');
    check(request.target === prior.owner, 'Missing obsolete handoff');
    const retained = doc('retained', b, last, true);
    check(
      retained.owner === recovered.owner &&
        unexecuted(retained, last) === unexecuted(prior, second) &&
        BigInt(retained.ns) - BigInt(request.ns) >= 2000000000n,
      'Obsolete handoff did not span two ownership checks',
    );
    frame(b);
    exit(b);
    observed =
      'SIGKILL released the lock. A fresh writer rejected an obsolete handoff for more than two seconds.';
    effects =
      'The recovered script kept its original identity and accepted another edit without replay.';
  } else if (mode === 'corrupt' || mode === 'future') {
    const a = launch(original);
    const id = query(
      next('query', a),
      'CREATE TABLE saved AS SELECT 41 AS n; SELECT * FROM saved',
      ['n'],
      [['41']],
    );
    exit(a);
    const { files } = next('damaged');
    const future = mode === 'future';
    check(
      files.length === 3 &&
        files.every(hash) &&
        files[0] === sha256(future ? '{"version":999,"tabs":[]}' : '{"tabs":['),
      'Wrong corrupt or future workspace fixture',
    );
    const b = launch();
    const isolated = next('isolated');
    check(
      isolated.warning.startsWith(
        future ? 'Newer workspace version 999.' : 'Cannot read workspace.json.',
      ) && isolated.storage.name === 'Saving disabled',
      'Workspace recovery warning was missing or ambiguous',
    );
    frame(b);
    const guard = next('guard');
    control(guard.discard, 'Discard and close');
    control(guard.cancel, 'Cancel');
    exit(b);
    check(
      equal(next('preserved').files, files),
      'Opening an incompatible workspace changed a protected file',
    );
    const c = launch();
    check(
      query(next('query', c), 'SELECT * FROM saved', ['n'], [['41']]) === id,
      'Incorrect database after restoring the backup',
    );
    exit(c);
    observed = isolated.warning + ' Exit offered both cancel and discard.';
    effects =
      'Metadata, backup and database hashes stayed intact. Reopening with the valid backup returned the original 41.';
  } else if (mode === 'readonly') {
    const a = launch(original);
    const id = unexecuted(doc('original', a, first), first);
    exit(a);
    const b = launch();
    const failed = next('failed');
    check(
      hash(failed.before) && failed.before === failed.after && failed.status.name === 'Save failed',
      'Read-only workspace changed or failed silently',
    );
    frame(b);
    const saved = next('saved', b);
    check(
      saved.locked && !saved.request && unexecuted(saved, draft) === id,
      'Retry replaced the document',
    );
    exit(b);
    const c = launch();
    check(
      equal(doc('reopened', c, draft).state, saved.state),
      'Saved retry did not survive restart',
    );
    exit(c);
    observed =
      'With the workspace directory read-only, Save failed appeared and the exit guard retained the draft.';
    effects =
      'The original snapshot stayed byte-identical. Restoring permissions allowed save and restart with the same script ID.';
  } else if (mode === 'full') {
    const a = launch(original);
    const id = query(
      next('query', a),
      'CREATE TABLE kept AS SELECT 1729 AS n; SELECT n FROM kept',
      ['n'],
      [['1729']],
    );
    const full = next('full', a);
    const changed = '-- pending edit\n'.repeat(2000) + 'SELECT n + 1 AS after_retry FROM kept';
    check(
      full.error === 28 &&
        hash(full.before) &&
        hash(full.db) &&
        Number.isSafeInteger(full.bytes) &&
        full.bytes > 0 &&
        full.bytes <= 16 * 1024 ** 2 &&
        Number.isSafeInteger(full.free) &&
        full.free >= 0 &&
        full.free < changed.length,
      'No actual storage exhaustion',
    );
    const failed = next('failed', a);
    control(failed.status, 'Save failed');
    check(
      failed.saved === false && failed.after === full.before && failed.db === full.db,
      'Save failure replaced acknowledged files',
    );
    frame(a);
    const guard = next('guard', a);
    control(guard.cancel, 'Cancel');
    control(guard.discard, 'Discard and close');
    check(guard.after === full.before, 'Exit replaced the last successful save');
    const saved = doc('saved', a, changed);
    check(state(saved, changed).id === id, 'Retry lost the original document');
    exit(a);
    const b = launch();
    const restored = doc('restored', b, changed);
    check(
      equal(restored.state, saved.state) && restored.owner !== saved.owner,
      'Restart lost the saved edit',
    );
    check(
      query(next('query', b), changed, ['after_retry'], [['1730']]) === id,
      'Retry opened another tab',
    );
    exit(b);
    observed =
      'The installed client hit ENOSPC in a 16 MiB filesystem, reported Save failed and retained the text through a cancelled exit.';
    effects =
      'The database and last good snapshot stayed unchanged. After freeing space the saved text reopened and returned 1730.';
  } else if (mode === 'fresh' || mode === 'live') {
    const a = launch(original);
    const fresh = size('fresh', a);
    const tab = query(
      next('query', a),
      'CREATE TABLE inventory AS SELECT i AS n FROM range(1024) t(i); SELECT count(*) AS items FROM inventory',
      ['items'],
      [['1024']],
    );
    const bytes = checkpoint(a);
    const grown = size('grown', a);
    check(
      grown.bytes === bytes && bytes > fresh.bytes && fresh.owner === grown.owner,
      'Wrong workspace, checkpoint or size',
    );
    exit(a);
    if (mode === 'live') {
      const other = next('other');
      const b = launch(original);
      const independent = size('isolated', b);
      check(
        independent.owner !== fresh.owner && independent.bytes === fresh.bytes,
        'Second workspace inherited the first',
      );
      query(
        next('query', b),
        "SELECT count(*) AS tables FROM duckdb_tables() WHERE database_name='pondpilot'",
        ['tables'],
        [['0']],
      );
      exit(b);
      intact(other);
    }
    const c = launch();
    const reopened = size('reopened', c);
    check(
      reopened.owner !== fresh.owner && reopened.bytes === bytes,
      'Wrong reopened size or owner',
    );
    check(
      query(
        next('query', c),
        'SELECT count(*) AS items, sum(n) AS total FROM inventory',
        ['items', 'total'],
        [['1024', '523776']],
      ) === tab,
      'Checkpoint marker lost on restart',
    );
    query(
      next('query', c),
      "SELECT table_name FROM duckdb_tables() WHERE database_name='pondpilot' ORDER BY 1",
      ['table_name'],
      [['inventory']],
    );
    frame(c);
    exit(c);
    observed =
      'Saved Data showed a persistent database that grew after checkpointing and retained 1024 rows totalling 523776 on restart.';
    effects =
      mode === 'live'
        ? 'The independent workspace had no tables. The first workspace was byte-identical before and after switching.'
        : 'The inventory table was the only table in the managed database.';
  } else if (mode === 'empty') {
    const a = launch(original);
    query(
      next('query', a),
      'CREATE TABLE keep AS SELECT 81 AS marker; SELECT * FROM keep',
      ['marker'],
      [['81']],
    );
    exit(a);
    const existing = next('existing');
    for (const mode of [0o600, 0o400]) {
      const before = next('zero');
      check(
        before.mode === mode &&
          before.bytes === 0 &&
          Number.isSafeInteger(before.inode) &&
          before.inode > 0,
        'Invalid empty database fixture',
      );
      const b = launch(original);
      if (mode === 0o400) {
        const blocked = next('readonly', b);
        check(
          blocked.bytes === 0 && blocked.inode === before.inode && blocked.repair === false,
          'Unwritable empty file was replaced or mistaken for WAL corruption',
        );
        control(blocked.retry, 'Retry opening');
      }
      query(
        next('query', b),
        "SELECT count(*) AS catalogs FROM duckdb_databases() WHERE database_name='pondpilot'",
        ['catalogs'],
        [['1']],
      );
      exit(b);
      const after = next('initialized');
      check(
        Number.isSafeInteger(after.bytes) &&
          after.bytes > 0 &&
          equal(after.originals, [[before.inode, 0]]),
        'Wrong backup or initialized database',
      );
      const c = launch();
      query(
        next('query', c),
        "SELECT count(*) AS tables FROM duckdb_tables() WHERE database_name='pondpilot'",
        ['tables'],
        [['0']],
      );
      exit(c);
    }
    intact(existing);
    const d = launch();
    query(next('query', d), 'SELECT marker FROM keep', ['marker'], [['81']]);
    frame(d);
    exit(d);
    observed =
      'A zero-byte database initialized once. A second read-only one waited for a permission change and explicit retry.';
    effects =
      'Each original empty inode was preserved. The existing database and metadata retained their digests and the marker returned 81.';
  } else if (mode === 'wal') {
    const a = launch(original, 'pondpilot.db.wal');
    const tab = query(
      next('query', a),
      'CREATE TABLE journal AS SELECT 10 AS marker; SELECT * FROM journal',
      ['marker'],
      [['10']],
    );
    checkpoint(a);
    const batch = 'INSERT INTO journal VALUES (21), (22); SELECT count(*) AS items FROM journal';
    check(state(doc('staged', a, batch), batch).id === tab, 'Wrong pending insert');
    exit(a, -9);
    const committed = next('committed');
    check(
      hash(committed.db) &&
        hash(committed.wal) &&
        Number.isSafeInteger(committed.bytes) &&
        committed.bytes > 64,
      'Expected a checkpoint and a committed log',
    );
    let broken;
    for (const kind of ['valid', 'denied', 'damaged']) {
      const files = next('input');
      const damage = kind === 'damaged';
      check(
        files.kind === kind &&
          files.db === committed.db &&
          files.bytes === committed.bytes &&
          hash(files.wal) &&
          (files.wal !== committed.wal) === damage,
        'Wrong copy of database or WAL',
      );
      const pid = launch();
      if (kind !== 'valid') {
        const decision = next('decision', pid);
        check(
          decision.repair === damage &&
            decision.damage === damage &&
            decision.denied === !damage &&
            (decision.mode === 0) === !damage,
          'Permission errors must not offer WAL recovery',
        );
        control(decision.retry, 'Retry opening');
        if (damage) {
          const warning = next('warning', pid);
          check(
            warning.text.includes('after the checkpoint may be missing') &&
              warning.text.includes('keep the original database and damaged log'),
            'Missing data-loss notice or retention promise',
          );
          control(warning.accept, 'Recover checkpoint');
          control(warning.cancel, 'Cancel');
          frame(pid, 'warning.png');
        }
        const refused = next(damage ? 'cancelled' : 'refused');
        check(
          !refused.backup && refused.db === files.db && refused.wal === files.wal,
          'Originals changed without consent',
        );
        if (damage) {
          const pair = next('pair', pid);
          check(
            pair.mode === 0o700 && pair.db === files.db && pair.wal === files.wal,
            'Missing private byte-identical backup',
          );
          broken = files;
        }
      }
      check(
        query(
          next('query', pid),
          'SELECT marker FROM journal ORDER BY marker',
          ['marker'],
          damage ? [['10']] : [['10'], ['21'], ['22']],
        ) === tab,
        'WAL replay replaced the original script',
      );
      frame(pid, damage ? 'frame.png' : kind + '.png');
      exit(pid);
    }
    const last = launch();
    query(next('query', last), 'SELECT sum(marker) AS total FROM journal', ['total'], [['10']]);
    exit(last);
    const kept = next('preserved');
    check(
      kept.db === broken.db && kept.wal === broken.wal,
      'Restart changed the retained originals',
    );
    observed =
      'A valid WAL replayed three rows. Denied access only offered retry. Corruption required confirmation and returned the checkpoint row.';
    effects =
      'Cancellation left both originals intact and accepting saved byte-identical copies in a private directory, still present after restart.';
  } else if (mode === 'target') {
    const a = launch(['rates.duckdb', ...original]);
    const id = query(
      next('query', a),
      'USE rates; SELECT current_database() AS selected',
      ['selected'],
      [['rates']],
    );
    const before = next('attachment');
    check(
      hash(before.db) && before.size > 0 && /^\d+$/.test(before.modified) && before.mode === 0o400,
      'Expected read-only attachment',
    );
    check(
      query(
        next('query', a),
        'CREATE TABLE pondpilot.main.marker AS SELECT 617 AS n; SELECT current_database() AS selected, n FROM pondpilot.main.marker',
        ['selected', 'n'],
        [['rates', '617']],
      ) === id,
      'Changed marker tab',
    );
    const pending = next('pending', a),
      automatic = next('auto', a);
    check(
      pending.bytes > 0 &&
        pending.database > 0 &&
        automatic.database > pending.database &&
        automatic.journal === false &&
        equal(pending.defaults, { catalog: 'rates', schema: 'main', search_path: 'rates.main' }) &&
        equal(pending.defaults, automatic.defaults),
      'Automatic checkpoint missed the managed log or changed the selected session',
    );
    check(
      query(
        next('query', a),
        'SELECT current_database() AS selected, sum(multiplier) AS total FROM prices',
        ['selected', 'total'],
        [['rates', '60']],
      ) === id,
      'Attachment not active after checkpoint',
    );
    frame(a);
    exit(a);
    const b = launch();
    check(
      query(
        next('query', b),
        'SELECT current_database() AS selected, n FROM pondpilot.main.marker',
        ['selected', 'n'],
        [['rates', '617']],
      ) === id,
      'Missing committed marker or selection after reopen',
    );
    exit(b);
    const end = next('unmodified');
    check(
      end.db === before.db &&
        end.size === before.size &&
        end.modified === before.modified &&
        end.journal === false &&
        equal(end.writes, []),
      'Write detected on the original database or its sidecars',
    );
    observed =
      'The managed database grew after its automatic checkpoint. The rates catalog remained selected and marker 617 survived restart.';
    effects =
      'No writes were observed on the read-only original or its sidecars. Its digest and modification time matched.';
  } else if (mode === 'view') {
    const legacy = next('legacy');
    checkView(legacy, legacy, -1);
    for (const index of [0, 1]) {
      const pid = launch();
      checkView(next('converted'), legacy, index);
      if (!index) {
        const preview = next('preview', pid);
        check(
          query(preview, '', ['v'], [['41']]) === '1' &&
            preview.state.tabs[1].sql === legacy.sql &&
            preview.state.tabs.every((t) => !t.runs),
          'Unexpected query or wrong file preview',
        );
        frame(pid);
      }
      exit(pid);
    }
    observed =
      'The linked file preview returned 41. The diagram, selection, comparison and access history used the migrated quoted identifier on both launches.';
    effects =
      'The original files, SQL text, filter, query source and unrelated database names were preserved.';
  } else if (mode === 'threads') {
    for (const count of [2, 1]) {
      const pid = launch(original);
      check(next('cores', pid).count === count, 'Wrong process CPU affinity');
      const id = query(
        next('query', pid),
        "SELECT current_setting('threads') AS threads, count(*) AS items FROM range(1000000)",
        ['threads', 'items'],
        [[String(count), '1000000']],
      );
      check(
        query(
          next('query', pid),
          "SELECT DISTINCT function_name FROM duckdb_functions() WHERE function_name IN ('read_json','read_parquet','read_stat','read_xlsx') ORDER BY 1",
          ['function_name'],
          [['read_json'], ['read_parquet'], ['read_stat'], ['read_xlsx']],
        ) === id,
        'Changed reader session',
      );
      frame(pid, count === 2 ? 'parallel.png' : 'frame.png');
      exit(pid);
    }
    const pid = launch(original, 'pondpilot.db');
    const retry = next('retry', pid),
      opening = next('initializing', pid),
      closing = next('closing', pid);
    control(retry.button, 'Retry opening');
    check(
      hash(retry.owner) &&
        retry.bytes === 0 &&
        opening.copies === 1 &&
        [opening, closing].every((e) => e.paused && e.locked && e.owner === retry.owner) &&
        closing.live &&
        closing.state.tabs.length === 1 &&
        closing.state.tabs[0].sql === draft &&
        equal(closing.state.tabs[0].history, [['auto', draft]]),
      'Retry did not drain under the original owner with the saved draft',
    );
    exit(pid);
    const drained = next('drained');
    check(drained.copies === 1 && drained.bytes > 0, 'Duplicate retry or unfinished database open');
    observed =
      'One and two CPU launches used the corresponding thread count, counted a million rows and exposed the JSON, Parquet, ReadStat and Excel readers.';
    effects =
      'Quit during the suspended retry saved the draft, retained ownership until completion and left a single backup.';
  } else if (mode === 'atomic') {
    const a = launch(['A.csv', ...original], 'workspace.json');
    query(next('query', a), marker, ['n'], [['311']]);
    const ack = next('acknowledged', a);
    checkFixture(ack, mode);
    exit(a, -9);
    const interrupted = next('interrupted');
    const staged = structuredClone(ack.state);
    staged.tabs[0].sql += 'a';
    // Auto history is coalesced for one second after a manual save.
    // Either the draft alone or that draft plus one complete entry is valid.
    if (interrupted.staged.tabs[0].history.length === staged.tabs[0].history.length + 1) {
      staged.tabs[0].history.push(['auto', staged.tabs[0].sql]);
    }
    check(
      interrupted.snapshot === ack.snapshot && equal(interrupted.staged, staged),
      'Incomplete staged or published snapshot',
    );
    for (const [index, boundary] of ['pondpilot.db.reset', 'workspace.reset', null].entries()) {
      const pid = launch([], boundary);
      const restored = next('restored', pid);
      const { closed, ...base } = restored.state;
      check(
        equal({ ...base, closed: [] }, ack.state) &&
          restored.file === ack.file &&
          equal(restored.leftovers, []) &&
          (index === 2
            ? closed.length === 1 && closed[0].sql === 'SELECT n FROM receipts'
            : !closed.length),
        'Interrupted replacement lost the acknowledged script, comparison, layout or original file',
      );
      if (index === 1) query(next('query', pid), 'SELECT n FROM receipts', ['n'], [['311']]);
      if (!boundary) {
        query(next('query', pid), remaining, ['remaining'], [['0']]);
        frame(pid);
        exit(pid);
        break;
      }
      exit(pid, -9);
      const journal = next('journal');
      check(
        journal.phase === (index === 0 ? 'prepare-db' : 'commit-db') &&
          hash(journal.staged) &&
          journal.exists === false &&
          journal.file === ack.file,
        'Reset was not interrupted at the required publication boundary',
      );
    }
    const final = launch();
    query(next('query', final), remaining, ['remaining'], [['0']]);
    exit(final);
    const settled = next('settled');
    check(settled.file === ack.file && equal(settled.leftovers, []), 'Reset did not settle once');
    observed =
      'The last acknowledged script, comparison and collapsed sidebar survived an interrupted autosave. A prepared reset rolled back to row 311. A committed reset finished once.';
    effects =
      'No staging files remained and the original CSV was unchanged through the final restart.';
  } else if (mode === 'clear-app' || mode === 'clear-db') {
    const all = mode === 'clear-app';
    const a = launch(original);
    query(
      next('query', a),
      'CREATE TABLE other AS SELECT 57 AS n; SELECT * FROM other',
      ['n'],
      [['57']],
    );
    exit(a);
    const other = next('independent');
    const pid = launch(['A.csv', ...original]);
    query(next('query', pid), marker, ['n'], [['311']]);
    if (all) {
      const pasted = next('pasted', pid);
      check(equal(pasted.columns, ['id', 'name']), 'Unexpected clipboard headers');
      query(
        pasted,
        'SELECT *\nFROM "pondpilot"."main"."pasted_csv"',
        ['id', 'name'],
        [
          ['1', 'Alice'],
          ['2', 'Bob'],
        ],
      );
    }
    const ack = next('acknowledged', pid);
    checkFixture(ack, mode);
    const bytes = checkpoint(pid),
      before = size('before', pid);
    check(
      before.bytes === bytes && before.owner === ack.owner,
      'Wrong size or workspace before reset',
    );
    let database;
    for (const cancel of [true, false]) {
      const e = next('confirmation', pid);
      database ??= e.db;
      check(
        e.title === (all ? 'Clear all PondPilot data?' : 'Clear the PondPilot database?') &&
          hash(database) &&
          e.db === database &&
          e.owner === ack.owner &&
          equal(e.state, ack.state),
        'Unexpected reset confirmation or early change',
      );
      control(e.confirm, all ? 'Clear app data' : 'Clear database');
      control(e.cancel, 'Cancel');
      if (cancel) {
        frame(pid, 'confirm.png');
        const after = next('cancelled', pid);
        check(
          after.owner === ack.owner &&
            after.locked &&
            after.db === database &&
            equal(after.state, ack.state),
          'Cancelling reset affected the database, owner or documents',
        );
      }
    }
    const owners = new Set([ack.owner]);
    let current = pid;
    for (const name of ['reset', 'reopened']) {
      if (name === 'reopened') current = launch();
      const e = next(name, current);
      check(
        hash(e.owner) &&
          !owners.has(e.owner) &&
          e.locked &&
          equal(e.leftovers, []) &&
          e.file === ack.file &&
          e.sentinel === sha256('unrelated file'),
        'Wrong owner, reset staging or unrelated file digest',
      );
      owners.add(e.owner);
      const s = e.state;
      if (all)
        check(
          s.version === 1 &&
            !s.onboarded &&
            !s.light &&
            s.active === 0 &&
            s.sidebar === 280 &&
            s.tabs.length === 1 &&
            s.tabs[0].kind === 'guide' &&
            s.tabs[0].sql === '' &&
            equal(s.tabs[0].history, []) &&
            equal(s.closed, []) &&
            equal(s.sources, []),
          'Cleared workspace did not return to first-run state',
        );
      else
        check(
          equal(s, ack.state),
          'Clearing database changed scripts, history, layout, preferences or sources',
        );
      if (name === 'reset') {
        frame(pid);
        exit(pid);
      }
    }
    query(next('query', current), remaining, ['remaining'], [['0']]);
    if (!all) query(next('query', current), 'SELECT amount FROM "A"', ['amount'], [['17']]);
    exit(current);
    intact(other);
    observed = all
      ? 'Clear all returned to first run and removed clipboard data, managed tables, preferences, scripts, versions and sources.'
      : 'Clear Database removed the managed table, preserving the saved script, history, light theme and CSV result 17.';
    effects =
      'Cancel preserved the database and workspace. The other workspace and unrelated files stayed byte-identical after confirmation and restart.';
  } else if (mode === 'commit') {
    const a = launch(original, 'pondpilot.db.wal');
    const id = query(
      next('query', a),
      'CREATE TABLE receipts AS SELECT i AS n FROM range(10) t(i); SELECT sum(n) AS total FROM receipts',
      ['total'],
      [['45']],
    );
    const batch =
      'INSERT INTO receipts SELECT i FROM range(10,1010) t(i); SELECT count(*) FROM receipts';
    check(state(doc('staged', a, batch), batch).id === id, 'Wrong script at WAL interruption');
    exit(a, -9);
    check(next('wal').bytes > 0, 'No write-ahead log after interruption');
    const b = launch();
    check(
      query(
        next('query', b),
        'SELECT count(*) AS n, sum(n) AS total FROM receipts',
        ['n', 'total'],
        [['1010', '509545']],
      ) === id,
      'Wrong script after WAL recovery',
    );
    frame(b);
    exit(b);
    check(next('settled').journal === false, 'WAL remained after checkpoint on close');
    observed =
      'SIGKILL immediately after the second batch synced its WAL. Reopening returned 1,010 rows totalling 509,545.';
    effects =
      'The first 10 rows and all 1,000 new rows survived once. Shutdown left no live journal.';
  } else if (mode === 'migrate' || mode === 'interrupt') {
    const left = 'SELECT sum(n) AS west FROM data';
    const right = 'SELECT sum(n) AS east FROM data';
    const edited = right + ' WHERE n >= 12';
    const initial = next('prototype');
    check(
      hash(initial.before) &&
        equal(initial.sources, [sha256('n\n7\n9\n'), sha256('n\n11\n12\n13\n')]),
      'Wrong migration sources',
    );
    if (mode === 'interrupt') {
      exit(launch([], 'workspace.before-v1.json'), -9);
      const e = next('interrupted');
      check(
        initial.before === e.current && initial.before === e.backup,
        'Interrupted migration replaced prototype bytes',
      );
    }
    const a = launch();
    const migrated = next('migrated');
    const tabs = migrated.state.tabs;
    state(migrated, right);
    check(
      migrated.light &&
        migrated.backup === initial.before &&
        migrated.state.active === 1 &&
        equal(
          tabs.map((t) => [t.sql, t.binding, t.runs]),
          [
            [left, 'west', 0],
            [right, 'east', 0],
          ],
        ),
      'Lost prototype bindings, theme, active tab or idle state',
    );
    const saved = doc('edited', a, edited);
    exit(a);
    const b = launch();
    const restored = doc('reopened', b, edited);
    for (const e of [saved, restored]) {
      check(
        equal(
          e.state.tabs.map((t) => [t.id, t.sql, t.binding, t.runs]),
          [
            [tabs[0].id, left, 'west', 0],
            [tabs[1].id, edited, 'east', 0],
          ],
        ),
        'Scripts duplicated, changed bindings or executed when reopening',
      );
    }
    check(
      query(next('query', b), edited, ['east'], [['25']]) === tabs[1].id &&
        query(next('query', b), left, ['west'], [['16']]) === tabs[0].id,
      'Results crossed prototype bindings',
    );
    frame(b);
    exit(b);
    const end = next('unchanged');
    check(
      end.backup === initial.before && equal(end.sources, initial.sources),
      'Backup or original files changed during migration',
    );
    observed =
      (mode === 'interrupt' ? 'Interrupted after backup. ' : '') +
      'The edited east query returned 25 and west returned 16 after restart, both through their original data references.';
    effects =
      'No script ran during migration. Both IDs, both source hashes, the backup, theme and active tab survived.';
  } else {
    throw Error('No workspace verifier for ' + mode);
  }
  const done = next('finish');
  check(
    done.locked === false &&
      done.owner === false &&
      done.request === false &&
      done.input === first &&
      at === events.length,
    'Unexpected remaining workspace owner, input write or extra action',
  );
  return { status: 'passed', observed, effects };
}

export function verifyWorkspaceTrace(id, header, events, files, platform, binary) {
  check(
    Object.hasOwn(plans, id) &&
      header.id === id &&
      header.platform === platform &&
      header.installedSha256 === binary &&
      hash(binary),
    'Wrong installed workspace identity',
  );
  const seen = new Set();
  const live = new Set();
  let previous = 0n,
    host,
    launch;
  for (const e of events) {
    check(
      typeof e.ns === 'string' && /^\d+$/.test(e.ns) && BigInt(e.ns) > previous,
      'Workspace event order changed',
    );
    previous = BigInt(e.ns);
    if (e.event === 'launch') {
      check(
        e.binary === binary &&
          'linux-' + e.display === platform &&
          Number.isInteger(e.pid) &&
          e.pid > 0 &&
          !live.has(e.pid) &&
          e.os &&
          e.cpu &&
          e.arch,
        'Unexpected installed workspace process',
      );
      launch ??= e;
      check(
        e.cpu === launch.cpu && e.os === launch.os && e.arch === launch.arch,
        'Changed workspace host',
      );
      live.add(e.pid);
    } else if (e.pid !== undefined) {
      check(live.has(e.pid), 'Event after process exit or before launch');
      if (e.event === 'exit') live.delete(e.pid);
    }
    if (e.event === 'frame' || e.event === 'failure') {
      check(
        !seen.has(e.name) && files.has(e.name) && sha256(files.get(e.name)) === e.sha256,
        'Wrong workspace image digest',
      );
      seen.add(e.name);
      if (e.event === 'frame') {
        check(launch && e.driver === 'libvulkan_lvp.so', 'Unverified installed workspace renderer');
        host = installedHost(launch, e, platform);
      } else {
        check(e === events.at(-1) && e.reason, 'Malformed interrupted workspace trace');
      }
    }
  }
  sameSet(seen, new Set(files.keys()), 'Workspace frames ' + id);
  check(seen.has('frame.png'), 'Missing installed workspace image');
  if (events.at(-1)?.event === 'failure') {
    return {
      host,
      result: {
        status: 'failed',
        reason: 'Installed ' + plans[id] + ' interrupted. ' + events.at(-1).reason,
      },
    };
  }
  check(!live.size && host, 'Unclosed workspace process or missing driver');
  return { host, result: replay(plans[id], events) };
}

export function workspaceResults(dir, platform, binary, ids = workspaceIds) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed workspace case folders');
  let host;
  const cases = ids.map((id) => {
    const base = join(folder, id);
    const [header, ...events] = file(base, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const files = new Map(
      readdirSync(base)
        .filter((n) => n !== 'input.log')
        .map((n) => [n, file(base, n)]),
    );
    const result = verifyWorkspaceTrace(id, header, events, files, platform, binary);
    if (result.host) {
      host ??= result.host;
      check(equal(host, result.host), 'Mixed workspace host');
    }
    return result.result;
  });
  check(host, 'No complete workspace run');
  return { host, cases };
}
