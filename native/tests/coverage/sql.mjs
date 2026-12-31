// Re-evaluate the installed runner's raw observations on every --status /
// --release. A mismatched outcome is a failed case. Missing or contradictory
// inputs, frames, process identities or events invalidate the whole report.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { check, sameSet, sha256 } from './source.mjs';
import { file, installedHost } from './installed.mjs';
import { sqlProcedures } from './sql-plan.mjs';

const seed = sha256('SELECT 99 AS not_run');
const blank = { headers: [], types: [], rows: [], total: 0 };
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const short = (value) => (JSON.stringify(value) ?? 'missing').slice(0, 400);
const selected = (name) => name?.replace(/^Session database and schema /, '').replace(/ {2}▾$/, '');
const describe = (event) =>
  event.error ||
  (event.cache.rows.length && short(event.cache.rows)) ||
  event.notice.join(', ') ||
  event.target;

function validFixtures(inputs, fixture) {
  const expected = {
    'Probe.sql': seed,
    'guarded.csv': sha256('witness\n17\n'),
    'approved.duckdb': inputs['approved.duckdb'],
    'service0.duckdb': inputs['service0.duckdb'],
  };
  if (fixture === 'import') {
    expected['unapproved/schema.sql'] = sha256('CREATE TABLE should_not_load(i INTEGER);');
    expected['unapproved/load.sql'] = sha256('INSERT INTO should_not_load VALUES (77);');
  }
  return (
    hash(expected['approved.duckdb']) &&
    hash(expected['service0.duckdb']) &&
    expected['approved.duckdb'] !== expected['service0.duckdb'] &&
    equal(inputs, expected)
  );
}

// AT-SPI offsets count Unicode code points, while JS lengths count UTF-16 units.
function editorInput(command, approved) {
  const text = command.text.replace(/approved\.duckdb|service0\.duckdb/g, (file) =>
    approved.replace(/approved\.duckdb$/, file).replaceAll("'", "''"),
  );
  const points = Array.from(text);
  const start = command.multiline
    ? points.indexOf('\n', points.indexOf('\n') + 1) + 1
    : points.indexOf('\n') + 1;
  const end = command.middle ? points.lastIndexOf('\n') : points.length;
  // Shift+Home (and Shift+Up for multiline SQL) leaves the anchor at the
  // end. AT-SPI orders the range, but reports the moving caret separately.
  if (command.button === 'Run selection')
    return { text, selection: [start, end], caret: start, copied: points.slice(start, end).join('') };
  return { text, selection: null, caret: end };
}

function compare(expected, event, previous, expect) {
  const { cache, grid, error, notice } = event;
  const { headers, types, rows, total } = cache;
  if (expected.blank) expect(equal(cache, blank) && !grid && !error, 'new tab already has results');
  if (expected.selector)
    expect(selected(event.selector) === expected.selector, 'selector shows ' + event.selector);
  if (expected.persisted)
    expect(
      event.defaults?.catalog + '.' + event.defaults?.schema === expected.persisted,
      'persisted defaults are ' + short(event.defaults),
    );
  if (expected.defaults)
    expect(
      equal(event.defaults, expected.defaults),
      'saved session differs from ' + short(expected.defaults),
    );
  if (expected.used !== undefined)
    expect(event.usedSessionState === expected.used, 'wrong saved session-state marker');
  if (expected.previewRows)
    expect(
      equal(rows, expected.previewRows) && total === expected.previewRows.length,
      'saved preview differs from ' + short(expected.previewRows),
    );
  if (expected.databases)
    expect(
      equal(event.databases, expected.databases),
      'explorer catalogs are ' + short(event.databases),
    );
  if (expected.order) expect(equal(event.order, expected.order), 'wrong sort order');
  if (expected.evicted)
    expect(
      notice.includes('An idle session was released. Its temporary tables and variables expired.'),
      'no eviction notice at capacity',
    );
  if (expected.reset !== undefined)
    expect(
      notice.includes('Session reset') === expected.reset &&
        notice.includes('Saved preview') === (expected.preview ?? expected.reset),
      'wrong session reset or preview badge',
    );
  if (expected.missing)
    expect(
      !grid &&
        equal(cache, blank) &&
        error?.startsWith(
          'Catalog Error: SET schema: No catalog + schema named "ext.main" found.',
        ) &&
        !event.databases.includes('ext') &&
        !event.handles.includes('approved.duckdb'),
      'missing-catalog request did not stop at schema restore',
    );
  if (expected.noDeclinedHandle)
    expect(!event.handles.includes('service0.duckdb'), 'cancelled file is still open');
  if (expected.declined)
    expect(
      notice.includes('Attachment cancelled. No statements ran.') &&
        !error &&
        equal(cache, previous.cache) &&
        event.runs === previous.runs &&
        event.recent === previous.recent &&
        !event.handles.includes('service0.duckdb') &&
        !event.databases.includes('declined'),
      'cancelled approval changed results, ran a statement or retained the unapproved database',
    );
  if (expected.running)
    expect(notice.includes('Query running'), 'other query is no longer running');
  if (expected.cancelled) {
    expect(
      !notice.includes('Query running') &&
        notice.includes('Query cancelled.') &&
        !error &&
        !grid &&
        equal(cache, blank),
      'missing cancellation state or leaked results',
    );
  }
  if (expected.empty) {
    expect(
      notice.some((n) => /^No SQL statements found\.?$/.test(n)) &&
        !error &&
        equal(cache, previous.cache) &&
        event.runs === previous.runs &&
        event.recent === previous.recent,
      'empty input changed the result, run history or session',
    );
  }
  if (expected.error) {
    const { line, statement, reason } = expected.error;
    expect(
      !grid &&
        equal(cache, blank) &&
        error?.startsWith('Line ' + line + ', statement ' + statement + '\n') &&
        new RegExp(reason, 'i').test(error),
      'wrong or missing error for statement ' + statement + ' on line ' + line,
    );
  }
  if (expected.headers || expected.summary || expected.explain || expected.range) {
    const label =
      total.toLocaleString('en-US') +
      ' row' +
      (total === 1 ? '' : 's') +
      '. ' +
      headers.length +
      ' column' +
      (headers.length === 1 ? '' : 's') +
      '.';
    expect(
      !error &&
        grid?.startsWith('Result grid.') &&
        grid.includes(label) &&
        !notice.includes('Saved preview'),
      'missing, stale or inconsistent visible grid',
    );
    expect(
      types.length === headers.length && types.every((t) => typeof t === 'string' && t.length > 0),
      'missing result types',
    );
    if (expected.headers) {
      expect(
        equal(headers, expected.headers) &&
          total === expected.rows.length &&
          equal(rows, expected.rows) &&
          (!expected.types || equal(types, expected.types)),
        'expected ' + short(expected.headers) + ' ' + short(expected.rows),
      );
    }
    if (expected.explain)
      expect(
        equal(headers, ['explain_key', 'explain_value']) &&
          total === 1 &&
          rows[0]?.[0] === 'physical_plan' &&
          /\bTable:\s+(?:pondpilot\.main\.)?q\b/i.test(rows[0][1]),
        'no physical plan for q',
      );
    if (expected.summary) {
      const amount = rows.find((row) => row[headers.indexOf('column_name')] === 'amount');
      expect(
        total === 2 &&
          amount &&
          ['count', 'min', 'max'].every(
            (name, i) => amount[headers.indexOf(name)] === ['2', '10', '20'][i],
          ),
        'wrong amount statistics',
      );
    }
    if (expected.range)
      expect(
        equal(headers, ['value']) &&
          total === expected.range &&
          rows.length > 0 &&
          rows.length < total &&
          rows.every((row, i) => equal(row, [String(i)])),
        'first page does not match the unconsumed range',
      );
  }
}

export function verifySqlTrace(id, trials, events, platform, binary, frames) {
  const failures = [],
    observations = [],
    effects = [],
    hosts = [],
    seenPids = new Set();
  let i = 0;
  function require(value, reason) {
    check(value, platform + '/' + id + ' event ' + i + ' ' + reason);
  }
  function image(name, event) {
    require(hash(event.frame) &&
      frames.get(name) === event.frame &&
      frames.delete(name), 'missing or mismatched ' + name);
  }
  require(events.every(
    (e, n) => Number.isSafeInteger(e.ns) && e.ns > (events[n - 1]?.ns ?? 0),
  ), 'unordered events');
  for (const [index, { fixture, commands }] of trials.entries()) {
    const tabs = new Map();
    const latest = new Map();
    let launch,
      prior,
      start,
      failed = false;
    for (const [step, command] of commands.entries()) {
      const event = events[i++];
      const label = 'trial ' + (index + 1) + ', step ' + (step + 1);
      const expect = (ok, reason) => {
        if (!ok)
          failures.push(label + ' ' + reason + '. Observed ' + (describe(event) || event.event));
      };
      if (event?.event === 'interrupted') {
        require(event.step === step &&
          event.reason?.trim() &&
          ['frame.png', 'interrupted-' + index + '.png'].includes(
            event.name,
          ), 'invalid interruption');
        image(event.name, event);
        for (const [name, frame] of Object.entries(event.partial ?? {})) {
          require(name === command.frame ||
            name === command.review ||
            (command.op === 'export' &&
              name === 'snapshot.csv'), 'unrelated capture during interruption');
          image(name, { frame });
        }
        failures.push(label + ' interrupted. ' + event.reason);
        failed = true;
        break;
      }
      require(event?.event === command.op, 'expected ' + command.op);
      if (command.frame) {
        image(command.frame, event);
        observations.push(command.frame + ' ' + describe(event));
      }
      if (command.op === 'quit') {
        require(launch &&
          event.exit === 0 &&
          !event.lock &&
          /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
          hash(event.workspace) &&
          hash(event.database), 'missing clean exit, driver or state digest');
        hosts.push(installedHost(launch, event, platform));
        launch = null;
        continue;
      }
      require(Number.isSafeInteger(event.tab) &&
        event.tab > 0 &&
        event.name &&
        hash(event.document) &&
        typeof event.recent === 'string' &&
        /^\d+$/.test(event.recent) &&
        Number.isInteger(event.runs) &&
        Array.isArray(event.notice) &&
        Array.isArray(event.cache?.rows) &&
        Array.isArray(event.cache?.headers) &&
        Array.isArray(event.databases) &&
        Array.isArray(event.handles) &&
        Array.isArray(event.cache?.types) &&
        Number.isSafeInteger(event.cache?.total) &&
        event.cache.total >= 0 &&
        typeof event.selector === 'string' &&
        (event.grid === null || typeof event.grid === 'string') &&
        (event.error === null || typeof event.error === 'string'), 'incomplete UI observation');
      if (command.op === 'launch') {
        const fresh = step === 0;
        const files = fresh
          ? fixture === 'script'
            ? ['Probe.sql']
            : ['guarded.csv', 'Probe.sql']
          : [];
        require(!launch &&
          event.fresh === fresh &&
          equal(event.files, files) &&
          event.binary === binary &&
          event.display === platform.slice(6) &&
          event.arch === 'x86_64' &&
          event.cpu &&
          event.os &&
          Number.isSafeInteger(event.pid) &&
          event.pid > 0 &&
          !seenPids.has(event.pid) &&
          validFixtures(event.inputs, fixture) &&
          event.approved?.startsWith('/') &&
          event.approved.endsWith(
            '/' + event.display + '-sql/approved.duckdb',
          ), 'wrong installed process or fixture');
        seenPids.add(event.pid);
        launch = event;
        if (fresh) {
          start = event;
          tabs.set(event.name, event.tab);
          expect(
            event.document === seed &&
              event.name === 'Probe' &&
              event.runs === 0 &&
              equal(event.cache, blank),
            'profile is not fresh',
          );
        } else {
          require(equal(start.inputs, event.inputs) &&
            start.approved === event.approved, 'changed fixtures after restart');
          expect(
            event.tab === prior.tab &&
              event.document === prior.document &&
              event.recent === prior.recent &&
              event.runs === prior.runs &&
              equal(event.cache, prior.cache) &&
              (!prior.cache.headers.length || event.notice.includes('Saved preview')),
            'changed document, replay or missing saved preview after restart',
          );
        }
      } else {
        require(launch &&
          prior &&
          ['tab', 'name', 'document', 'recent', 'runs'].every(
            (key) => event.before?.[key] === prior[key],
          ), 'missing prior tab or execution state');
        if (command.op === 'tab') {
          require(event.target ===
            command.target + (command.explorer ? '.sql' : ''), 'wrong tab action');
          const create = command.target === 'Create new query';
          expect(
            event.tab !== prior.tab &&
              (create
                ? !tabs.has(event.name) &&
                  ![...tabs.values()].includes(event.tab) &&
                  !event.notice.includes('Session reset') &&
                  !event.notice.includes('Saved preview') &&
                  !event.runs &&
                  equal(event.cache, blank) &&
                  event.document === sha256('')
                : event.name === command.target && event.tab === tabs.get(command.target)),
            'wrong tab identity',
          );
          tabs.set(event.name, event.tab);
          if (command.expect.previewRows) {
            const saved = latest.get(event.tab);
            expect(
              saved &&
                event.document === saved.document &&
                event.runs === saved.runs &&
                equal(event.cache, saved.cache) &&
                equal(event.defaults, saved.defaults),
              'saved tab changed its SQL, run history, preview or defaults',
            );
          }
        } else {
          expect(prior.tab === event.tab && prior.name === event.name, 'action switched tabs');
          if (command.op === 'query') {
            const input = editorInput(command, launch.approved);
            require(event.target === command.button &&
              equal(
                event.editor,
                input,
              ), 'wrong editor text, copied range, caret, selection or action');
            expect(event.document === sha256(input.text), 'saved SQL differs from the editor');
            if (command.multiline) {
              const bytes = Buffer.byteLength(
                Array.from(input.text).slice(0, input.selection[0]).join(''),
              );
              expect(
                equal(event.offsets, ['Selection offset ' + bytes + ' bytes']),
                'wrong selection byte offset',
              );
              expect(
                Array.isArray(event.durations) &&
                  event.durations.length === 1 &&
                  event.durations.every(
                    (d) =>
                      /^\d+ ms$/.test(d) &&
                      Number.parseInt(d, 10) <= (event.ns - prior.ns) / 1e6 + 1,
                  ),
                'missing or implausible error duration',
              );
            }
            if (!command.empty && command.approval !== 'Cancel')
              expect(BigInt(event.recent) > BigInt(prior.recent), 'no fresh query execution');
            if (command.extensions)
              expect(
                event.prior?.mapped?.includes('httpfs.duckdb_extension') &&
                  event.prior.files &&
                  equal(event.prior, event.after),
                'extension mappings or installed files changed',
              );
            if (command.approval) {
              const review = event.approval;
              const cancel = command.approval === 'Cancel';
              const target = cancel
                ? '"declined"\n' + launch.approved.replace(/approved\.duckdb$/, 'service0.duckdb')
                : '"ext"\n' + launch.approved;
              if (command.review && review) image(command.review, review);
              expect(
                review?.action === command.approval &&
                  review.path === target &&
                  review.pending?.tab === prior.tab &&
                  review.pending.runs === prior.runs &&
                  review.pending.recent === prior.recent,
                'missing consent, wrong fixture path or premature query execution',
              );
            } else require(!event.approval, 'unexpected database review');
          } else if (command.op === 'choose') {
            require(equal(event.target, [prior.selector, command.target]), 'wrong selector action');
          } else if (command.op === 'explanation') {
            require(event.target === command.target &&
              event.dismiss === 'Escape', 'wrong session reset action');
            expect(
              prior.notice.includes('Session reset') &&
                event.dialog === 'Database and schema' &&
                equal(event.current, [command.expect.selector]) &&
                equal(event.explanation, [
                  'Temporary tables, variables and other session settings expire when a session ends. ' +
                    'PondPilot restores the database, schema and search path without running your script.',
                ]),
              'missing session loss explanation or wrong current schema',
            );
            expect(
              event.document === prior.document &&
                event.runs === prior.runs &&
                event.recent === prior.recent &&
                equal(event.cache, prior.cache) &&
                equal(event.defaults, prior.defaults),
              'opening session details changed the saved result, defaults or run history',
            );
            effects.push('Session reset opened ' + event.dialog + ' for ' + short(event.current));
          } else if (command.op === 'highlight') {
            require(event.target === command.target &&
              prior.error &&
              prior.editor?.selection &&
              typeof event.editor?.copied ===
                'string', 'missing editor action, selected error or copied source');
            const points = Array.from(prior.editor.text);
            const start = points.lastIndexOf('\n') + 1;
            const shown = {
              text: prior.editor.text,
              caret: points.length,
              selection: [start, points.length],
              copied: points.slice(start).join(''),
            };
            expect(
              equal(event.editor, shown) &&
                event.error === prior.error &&
                !event.grid &&
                equal(event.cache, prior.cache) &&
                event.document === prior.document &&
                event.runs === prior.runs &&
                event.recent === prior.recent,
              'wrong failing statement selected, document edited or SQL replayed',
            );
            effects.push('Show in editor selected ' + short(event.editor.copied));
          } else if (command.op === 'tree') {
            require(event.target === '⌄  ' + command.target &&
              (!event.expanded || event.expanded === '›  ' + command.target), 'wrong catalog tree');
            expect(
              event.entries?.includes('Diagram of ' + command.schema) &&
                event.entries.includes('Toggle columns for ' + command.table),
              'DDL not present in explorer',
            );
          } else {
            const expected = command.op === 'refresh' ? 'Refresh' : command.target;
            expect(
              event.target === expected,
              'requested ' + expected + ' but used ' + event.target,
            );
            if (['sort', 'refresh', 'export'].includes(command.op))
              expect(
                event.recent === prior.recent &&
                  event.runs === prior.runs &&
                  event.document === prior.document,
                command.op + ' changed the script or replayed SQL',
              );
            if (command.op === 'export') {
              require(hash(event.csv) &&
                event.csv === frames.get('snapshot.csv') &&
                frames.delete('snapshot.csv'), 'missing or changed CSV export');
              expect(event.csv === sha256('i\n1'), 'wrong snapshot export');
              effects.push('exported snapshot.csv SHA-256 ' + event.csv);
            }
          }
        }
      }
      compare(command.expect, event, prior, expect);
      // Script ATTACH never owns a managed input and cannot replace its registration.
      if (command.op === 'query' && !command.busy)
        expect(
          equal(event.sources, fixture === 'script' ? [] : [['guarded', 'guarded.csv']]),
          'managed file registration changed',
        );
      latest.set(event.tab, event);
      prior = event;
    }
    const closed = events[i++];
    require(closed?.event === 'closed' &&
      Array.isArray(closed.touched) &&
      (!launch || failed), 'missing fixture audit or quit');
    if (
      !failed &&
      (!equal(closed.inputs, start.inputs) ||
        closed.touched.length ||
        closed.output !== false ||
        closed.directory !== (fixture === 'import'))
    ) {
      failures.push(
        'Trial ' +
          (index + 1) +
          ' changed a protected source or accessed an unapproved path. ' +
          short(closed.touched),
      );
    }
    if (!failed) effects.push('trial ' + (index + 1) + ' ' + describe(prior));
  }
  require(i === events.length && !frames.size, 'unmatched events or captures');
  require(hosts.every((host) => equal(host, hosts[0])), 'mixed hosts');
  const result = failures.length
    ? { status: 'failed', reason: failures.join(' | ') }
    : {
        status: 'passed',
        observed: observations.join(' | '),
        effects: effects.join(' | ') + '. Source hashes unchanged, no unapproved file events.',
      };
  return { host: hosts[0], result };
}

export function sqlResults(dir, platform, binary, procedures = sqlProcedures()) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(
    new Set(readdirSync(folder)),
    new Set(Object.keys(procedures)),
    'Installed SQL case folders',
  );
  const cases = [];
  let host;
  for (const [id, trials] of Object.entries(procedures)) {
    const location = join(folder, id);
    const log = file(location, 'input.log').toString('utf8').trimEnd().split('\n');
    const events = log.slice(1).map((line) => JSON.parse(line));
    const captures = readdirSync(location).filter((name) => name !== 'input.log');
    const frames = new Map(captures.map((name) => [name, sha256(file(location, name))]));
    const actual = verifySqlTrace(id, trials, events, platform, binary, frames);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Changed installed SQL host ' + platform);
    }
    cases.push(actual.result);
  }
  check(host, 'No complete installed SQL lifetimes on ' + platform);
  return { host, cases };
}
