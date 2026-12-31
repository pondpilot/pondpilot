// The private Ledger and crash workflows use independent profiles on the
// same software-rendered desktop. Keep physical-GPU measurements separate.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { check, sha256 } from './source.mjs';
import { overwriteResult } from './overwrite.mjs';

export const linuxModes = ['x11', 'wayland'];
export const ledgerIds = [
  'release.workflow',
  'release.reopen',
  'export.overwrite',
  'release.crash',
];
const documents = ['baseline.csv', 'incoming.csv', 'rates.duckdb', 'Unrelated.sql', 'Ledger.sql'];
const preserved = [
  ...documents,
  'service0.duckdb',
  'service10.duckdb',
  'joined.csv',
  'Unrelated tab',
  'Ledger version',
];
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
const comparisonRows = [
  ['Modified', '1', 'East', 'East', 'Unchanged', '2', '4', 'Modified'],
  ['Unchanged', '2', 'West', 'West', 'Unchanged', '3', '3', 'Unchanged'],
  ['Removed', '3', 'South', null, 'Removed', '4', null, 'Removed'],
  ['Added', '4', null, 'North', 'Added', null, '5', 'Added'],
];

function one(events, name) {
  const matches = events.filter((e) => e.event === name);
  check(matches.length === 1, 'Expected one installed ' + name + ' event');
  return matches[0];
}

export function file(folder, name) {
  const path = join(folder, name);
  const info = lstatSync(path);
  check(
    info.isFile() && info.size > 0 && info.size <= 16 << 20,
    'Invalid installed artifact ' + path,
  );
  return readFileSync(path);
}

export function installedHost(launch, quit, platform) {
  return {
    os: launch.os,
    arch: launch.arch,
    cpu: launch.cpu,
    display: platform === 'linux-x11' ? 'X11' : 'Wayland',
    gpu: 'Mesa lavapipe (software)',
    renderer: 'Vulkan ' + quit.driver,
  };
}

function session(folder, platform, binary, reopen) {
  const log = file(folder, 'input.log').toString('utf8').trimEnd().split('\n');
  // The general evidence validator checks the complete traceHeader separately.
  const events = log.slice(1).map((line) => JSON.parse(line));
  const launch = one(events, 'launch');
  const quit = one(events, 'quit');
  const sums = one(events, 'closed').sha256;
  const csv = one(events, 'exported');
  const remote = one(events, 'connected');
  const queries = events.filter((e) => e.event === 'query');
  const expected = reopen ? updated : original;
  const name = reopen ? 'refreshed.csv' : 'joined.csv';
  const bytes = file(folder, name);
  check(
    events.every((e, i) => e.ns > (events[i - 1]?.ns ?? 0)) &&
      events[0] === launch &&
      events.at(-2) === quit &&
      events.at(-1).event === 'closed' &&
      remote.ns < queries.at(-1)?.ns &&
      queries.at(-1).ns < csv.ns,
    'Missing or unordered installed events',
  );
  check(
    launch.binary === binary &&
      launch.pid > 0 &&
      launch.arch === 'x86_64' &&
      platform === 'linux-' + launch.display &&
      equal(launch.files, reopen ? [] : documents) &&
      quit.exit === 0 &&
      /^libvulkan_lvp\.so(?:\.\d+)*$/.test(quit.driver),
    'Wrong installed executable, display, files or exit',
  );
  check(
    remote.reconnect === reopen &&
      remote.source === (reopen ? 'service10.duckdb' : 'service0.duckdb') &&
      remote.requests.some((r) => equal(r, ['/private.duckdb', 'Bearer'])),
    'Wrong loopback fixture or missing explicit connection',
  );
  check(
    [...preserved, 'workspace.json', 'pondpilot.db'].every((key) =>
      /^[a-f0-9]{64}$/.test(sums[key]),
    ),
    'Missing installed state or input digest',
  );
  check(
    csv.name === name &&
      csv.sha256 === sums[name] &&
      sha256(bytes) === csv.sha256 &&
      sha256(file(folder, 'frame.png')) === csv.frame &&
      bytes.equals(
        Buffer.from(['region,total', ...expected.map((row) => row.join(','))].join('\n')),
      ) &&
      equal(queries.at(-1).headers, ['region', 'total']) &&
      equal(queries.at(-1).rows, expected),
    'Wrong installed query, CSV or grid capture',
  );
  const host = installedHost(launch, quit, platform);
  return { events, queries, host, launch, sums, csv, remote };
}

function comparisonResults(a, b, folders) {
  function stage(session, name, unchanged) {
    const record = one(session.events, name);
    const statuses = [true, true, true, unchanged];
    const rows = comparisonRows.filter((row) => unchanged || row[0] !== 'Unchanged');
    check(
      equal(record.counts, [1, 1, 1, 1]) &&
        equal(record.display, { statuses, raw: false, filters: [], hidden: [] }) &&
        equal(record.checks, statuses) &&
        equal(record.rows, rows) &&
        record.caption.startsWith(
          'Showing ' + rows.length + ' of 4 rows    ·    Full outer join',
        ) &&
        record.frame === sha256(file(folders[session === a ? 0 : 1], name + '.png')),
      'Wrong installed comparison rows, switches or capture at ' + name,
    );
    return record;
  }
  const initial = stage(a, 'initial', false);
  const compared = stage(a, 'compared', true);
  const snapshot = stage(b, 'snapshot', true);
  const refreshed = stage(b, 'refreshed', true);
  const filtered = stage(b, 'filtered', false);
  const stages = [initial, compared, snapshot, refreshed, filtered];
  check(
    Number.isInteger(initial.tab) &&
      initial.tab > 0 &&
      stages.every(
        (event, i) =>
          event.tab === initial.tab &&
          (i === 0 || (event.ns > stages[i - 1].ns && event.frame !== stages[i - 1].frame)),
      ) &&
      initial.at === compared.at &&
      compared.at === snapshot.at &&
      Date.parse(refreshed.at) > Date.parse(snapshot.at) &&
      refreshed.at === filtered.at,
    'Expected a saved comparison and exactly one new run on refresh',
  );
  function clicks(session, before, after) {
    return session.events
      .filter((e) => e.event === 'click' && e.ns > before.ns && e.ns < after.ns)
      .map((e) => e.target);
  }
  const unchanged = 'Unchanged (1)   25.0%';
  check(
    equal(clicks(a, a.csv, initial).slice(-3), [
      '✓  Show only rows with differences',
      'Run Comparison',
      'Run comparison',
    ]) &&
      equal(clicks(a, initial, compared), [unchanged]) &&
      equal(clicks(b, snapshot, refreshed), ['Refresh', 'Refresh']) &&
      equal(clicks(b, refreshed, filtered), ['✓  ' + unchanged]),
    'Missing installed comparison, explicit refresh or Unchanged toggle',
  );
  return { compared, snapshot, refreshed, filtered };
}

export function ledgerResults(dir, platform, binary) {
  const folders = ledgerIds.map((id) => join(dir, 'artifacts', platform, id));
  const a = session(folders[0], platform, binary, false);
  const b = session(folders[1], platform, binary, true);
  const chart = one(a.events, 'chart');
  const { compared, snapshot, refreshed, filtered } = comparisonResults(a, b, folders);
  const restored = one(b.events, 'restored');
  const problem = one(a.events, 'error');
  const [first, second, rollback, back, joined] = a.queries;
  const [audit, rejoined] = b.queries;
  check(
    equal(a.host, b.host) &&
      a.launch.pid !== b.launch.pid &&
      a.events.at(-1).ns < b.launch.ns &&
      a.csv.frame !== b.csv.frame,
    'Expected a fresh process and distinct result captures on the same host',
  );
  check(
    a.events.some((e) => e.event === 'keys' && equal(e.shortcuts, ['ctrl+s'])) &&
      [a, b].every(({ events }) =>
        events.some((e) => e.event === 'click' && e.target === 'Export'),
      ) &&
      b.events.some((e) => e.event === 'click' && e.target === 'Restore') &&
      b.events.some((e) => e.event === 'click' && e.target === 'Reconnect'),
    'Missing installed save, export, restore or reconnect input',
  );
  check(
    a.queries.length === 5 &&
      b.queries.length === 2 &&
      first.tab !== second.tab &&
      first.tab === back.tab &&
      first.tab === joined.tab &&
      first.tab === rejoined.tab &&
      second.tab === rollback.tab &&
      second.tab === audit.tab &&
      equal(
        [first.rows, second.rows, rollback.rows, back.rows, audit.rows],
        [[['11']], [['22', '6']], [['22', '1', '7']], [['11', '7']], [['1', '7', '0']]],
      ) &&
      problem.position === 'Line 2, statement 2' &&
      second.ns < problem.ns &&
      problem.ns < rollback.ns,
    'Installed isolation, rollback or restart audit mismatch',
  );
  check(
    joined.ns < chart.ns &&
      chart.ns < a.csv.ns &&
      chart.sha256 === sha256(file(folders[0], 'chart.png')) &&
      chart.heights.length === 3 &&
      chart.heights.every(
        (h, i) =>
          Number.isInteger(h) &&
          h > 0 &&
          Math.abs(h - (chart.heights[2] * Number(original[i][1])) / 123) < 3,
      ),
    'Installed chart does not represent the joined values',
  );
  check(
    restored.ns < snapshot.ns &&
      filtered.ns < audit.ns &&
      audit.ns < b.remote.ns &&
      restored.chart === true &&
      restored.requests === 0 &&
      equal(restored.preview, original),
    'Changed comparison, missing offline preview or premature remote access',
  );
  for (const key of preserved)
    check(a.sums[key] === b.sums[key], 'Changed installed input or history ' + key);
  return {
    host: a.host,
    cases: [
      {
        observed:
          `Tab values ${first.rows[0][0]} and ${second.rows[0][0]}. ${problem.position} rolled back to ${rollback.rows[0][2]}. ` +
          `Joined totals ${joined.rows.map((r) => r[1]).join('/')}, bar heights ${chart.heights.join('/')}, comparison counts ${compared.counts.join('/')}.`,
        effects:
          `Recorded ${Object.keys(a.sums).length} file and state digests. joined.csv SHA-256 ${a.csv.sha256}. ` +
          `Unrelated tab SHA-256 ${a.sums['Unrelated tab']}.`,
      },
      {
        observed:
          `Saved chart and comparison restored with ${restored.requests} initial requests. ` +
          `Refresh retained ${refreshed.rows.length} rows. Hiding Unchanged left ${filtered.rows.length} changes. ` +
          `${b.remote.source} yielded ${rejoined.rows.map((r) => r[1]).join('/')}.`,
        effects:
          `Audit count, total and unexpected tables ${audit.rows[0].join('/')}. Session-token scan clean. ` +
          `${preserved.length} original digests matched. refreshed.csv SHA-256 ${b.csv.sha256}.`,
      },
      ...ledgerIds
        .slice(2)
        .map((id, i) =>
          overwriteResult(id, (name) => file(folders[i + 2], name), a.host, platform, binary),
        ),
    ],
  };
}
