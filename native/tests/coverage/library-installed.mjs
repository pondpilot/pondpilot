// Run the shipping script-explorer, sharing and history scenarios independently
// of the editor controls. Only fixtures and gestures go into the private session.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { web } from './editor-library-installed.mjs';
import { file, installedHost } from './installed.mjs';
import { check, sameSet, sha256 } from './source.mjs';

const first = 'SELECT 1;';
const second = 'SELECT 2;';
const original = 'SELECT * FROM test';
const changed = 'SELECT * FROM test2';
const greeting = "SELECT 'hello' as greeting, 42 as answer;";
const exported = 'exported_script.sql';
const source = 'unique_selection_test';
const csv = source + '.csv';
const shared = { name: 'query', content: "-- café 🦆\r\nSELECT '🦆' AS bird;\r\n" };
const origin = 'https://app.pondpilot.io/shared-script/';
// Frozen output from createShareableScriptUrl (gzip mtime set to zero)
// and the URI-encoded legacy payload. The pinned web decoder verifies both.
const gzip =
  origin +
  'H4sIAAAAAAAAA6tWykvMTVWyUiosTS2qVNJRSs7PK0nNKwGK6OoqJCemHV6p8GH-sraYopi8YFcfV-cQBXUQX13BMVghKbMoxRoko1QLAFb7t5BIAAAA';
const legacy = origin + encodeURIComponent(btoa(encodeURIComponent(JSON.stringify(shared))));
const truncated = gzip.slice(0, -19);
const editor = 'SQL editor';
const history = 'Close version history';
const notice = 'Version saved';
const field = 'Paste a PondPilot link';
const welcome = 'Start data analysis with quick actions';
const frame = { frame: 'frame.png' };
const launch = (files = [], extra = {}) => ({ op: 'launch', files, ...extra });
const quit = { op: 'quit' };
const click = (target, extra = {}) => ({ op: 'click', target, ...extra });
const key = (key, extra = {}) => ({ op: 'key', key, ...extra });
const paste = (text, field = editor, extra = {}) => ({ op: 'paste', field, text, ...extra });
const context = (target, extra = {}) => ({ op: 'context', target, ...extra });
const create = (opts = {}) => click('New query', { wait: editor, flush: true, ...opts });
const fresh = [launch(), click('Get started', { wait: welcome, flush: true }), create()];
const save = paste(first, editor, { commit: 'ctrl+s', wait: notice });
const cleared = { op: 'observe', gone: notice };
const revisions = [save, cleared, paste(second, editor, { flush: true })];
const sidebar = (extra = {}) => click('History', { wait: history, ...extra });
const manual = { op: 'version', kind: 'manual' };
const copy = [
  context('query.sql', { wait: 'Share link' }),
  click('Share link', { wait: 'Copy link' }),
  { op: 'copy', target: 'Copy link', wait: 'Copied share link' },
];
const review = (url) => [
  key('ctrl+k', { wait: 'Search or go to…' }),
  paste('shared', 'Search or go to…', { wait: 'Import From URL' }),
  click('Import From URL', { wait: field }),
  url ? paste(url, field) : { op: 'paste-copy', field },
];
const accept = (opts = {}) => click('Open', { wait: editor, flush: true, ...opts });
const exercise = (files, ...commands) => ({ files, commands: [...commands.flat(Infinity), quit] });
const query = (...commands) => exercise({}, fresh, ...commands);
const plans = {
  '774375dfa88781bf': query(
    paste('select 1', editor, { flush: true }),
    create({ frame: 'empty.png' }),
    click('query.sql', { flush: true, ...frame }),
  ),
  '2461e07b3bd1c164': query(
    create(),
    create(),
    click('query_1.sql', { flush: true }),
    click('query_1.sql'),
    key('ctrl+a', { frame: 'all.png' }),
    key('Escape', { frame: 'none.png' }),
    click('query.sql', { flush: true }),
    click('query_2.sql', { modifier: 'ctrl', ...frame }),
    key('Escape', { frame: 'cleared.png' }),
    click('query_2', { flush: true }),
    click('query_1', { flush: true }),
  ),
  '28f2dc8d8e8709cf': query(
    paste('select', editor, { flush: true, frame: 'focused.png' }),
    key('ctrl+alt+n', { flush: true, ...frame }),
  ),
  faacecf2d17014a5: exercise(
    { [csv]: 'col\ntest_value' },
    launch([csv], { wait: 'Copy table', flush: true }),
    create({ frame: 'script.png' }),
    click(source, { row: 'file', wait: 'Copy table', flush: true, frame: 'file.png' }),
    click('query.sql', { wait: editor, flush: true, ...frame }),
  ),
  a615cc977e249adb: query(
    paste(greeting, editor, { flush: true }),
    context('query.sql', { wait: 'Export query', ...frame }),
    { op: 'export', target: 'Export query', name: exported, frame: 'save.png' },
  ),
  d896096c82eccae8: query(
    paste(original, editor, { flush: true }),
    copy,
    context('query.sql', { wait: 'Delete…' }),
    click('Delete…', { wait: 'Delete selected queries and comparisons?' }),
    click('Delete', { wait: welcome, flush: true, frame: 'deleted.png' }),
    review(),
    accept({ frame: 'restored.png' }),
    paste(changed, editor, { flush: true }),
    review(),
    accept({ ...frame }),
    click('query.sql', { flush: true }),
    click('query_1.sql', { flush: true }),
  ),
  a1ff08ece6eeeb8f: query({ ...save, frame: 'confirmation.png' }, { ...cleared, ...frame }),
  '16177c420d5e3ffa': query(
    save,
    cleared,
    paste(second, editor, {
      commit: 'ctrl+Return',
      wait: 'Copy table',
      flush: true,
      frame: 'result.png',
    }),
    sidebar(frame),
  ),
  '1321acf2c70d0b99': query(revisions, sidebar(), { ...manual, ...frame }),
  '6e514b9ad3ade286': query(
    revisions,
    sidebar({ frame: 'history.png' }),
    key('Escape', { wait: editor, ...frame }),
  ),
  '96401cf5a287d198': query(
    revisions,
    sidebar({ frame: 'history.png' }),
    click(history, { wait: editor, ...frame }),
  ),
  '20796430479dc3cf': query(
    save,
    cleared,
    paste(second, editor, { switch: 'New query', frame: 'other.png' }),
    click('query', { flush: true, ...frame }),
    quit,
    launch([], { wait: editor, frame: 'reopened.png' }),
  ),
  '4b1e36d08da52775': exercise(
    {},
    launch(),
    click('Get started', { wait: welcome, flush: true }),
    review(gzip),
    accept({ frame: 'gzip.png' }),
    copy,
    review(legacy),
    accept({ frame: 'legacy.png' }),
    review(truncated),
    click('Open', { wait: 'Enter a valid PondPilot script link.', ...frame }),
    click('Cancel', { wait: editor }),
    quit,
    launch([], { wait: editor, frame: 'reopened.png' }),
  ),
};

export const libraryIds = Object.keys(plans);
export function libraryInputs(ids = libraryIds) {
  check(
    ids.length && new Set(ids).size === ids.length && ids.every((id) => plans[id]),
    'Unknown or duplicate installed script case',
  );
  return structuredClone(Object.fromEntries(ids.map((id) => [id, plans[id]])));
}

const active = (e) => e.state.tabs[e.state.active];
const scripts = (e) => e.state.tabs.filter((t) => t.kind === 'script');
const names = (rows) => rows.map((row) => row.name);
const shown = (e, ...items) => items.every((name) => e.view.includes(name));
const receipt = (observed, effects) => ({ status: 'passed', observed, effects });
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const versionPairs = (tab) => tab.versions.map((v) => [v.kind, v.content]);
const manualOnly = [['manual', first]];
const revisionPair = [...manualOnly, ['auto', second]];
const snapshot = (e, name, sql) => {
  const t = active(e);
  check(
    t.kind === 'script' && t.name === name && t.sql === sql && e.fields[editor]?.text === sql,
    'Editor and saved script disagree for ' + name,
  );
  return t;
};

function selection(event, selected) {
  const expected = names(scripts(event))
    .map((n) => n + '.sql')
    .sort();
  check(
    equal(names(event.items), expected) &&
      equal(
        event.items.flatMap((row, i) => (row.selected ? [i] : [])),
        selected,
      ),
    'Unexpected query rows or selection ' +
      JSON.stringify(event.items.map((r) => [r.name, r.selected])),
  );
}

function assertTabs(e, ...texts) {
  check(
    e.state.closed.length === 0 &&
      equal(
        e.state.tabs.map((t) => [t.kind, t.name, t.sql]),
        texts.map((sql, i) => ['script', i ? 'query_' + i : 'query', sql]),
      ),
    'Unexpected tab count, aliases, SQL or closed documents',
  );
}

function validateState(id, events) {
  const run = id === '16177c420d5e3ffa';
  for (const [i, e] of events.entries()) {
    if (!i && !e.state) continue;
    const docs = [...e.state.tabs, ...e.state.closed];
    const ids = docs.map((t) => t.id);
    check(
      ids.length &&
        ids.every((v) => Number.isSafeInteger(v) && v > 0) &&
        new Set(ids).size === ids.length &&
        active(e),
      'Invalid or duplicate document identity',
    );
    const current = active(e);
    if (e.view && current.kind === 'script' && (!run || current.sql !== second))
      check(
        !e.view.some((n) => /^(?:Result grid\.|Query running$|Line \d+, statement \d+\n)/.test(n)),
        'Unexpected query execution in the visible script',
      );
    for (const tab of docs) {
      if (tab.kind !== 'script') continue;
      if (!run || tab.sql !== second)
        check(
          !tab.cache.rows.length && !tab.cache.headers.length && !tab.cache.total,
          'Unexpected execution of ' + tab.name,
        );
      let last = 0n;
      for (const v of tab.versions) {
        check(
          typeof v.time === 'string' &&
            /^\d+$/.test(v.time) &&
            BigInt(v.time) > last &&
            v.lines === v.content.split('\n').length &&
            v.characters === v.content.length &&
            !v.name &&
            !v.description &&
            (v.kind === 'manual' ||
              v.kind === 'auto' ||
              (run && v.kind === 'run' && v.content === second)),
          'Unexpected version, metadata, restore or execution of ' + tab.name,
        );
        last = BigInt(v.time);
      }
    }
    if (id !== 'faacecf2d17014a5') check(!e.state.sources.length, 'Unexpected source registration');
  }
}

function explorerCase(id, events) {
  const [initial, last, end] = [events[2], events.at(-2), events.at(-1)];
  if (id === 'faacecf2d17014a5') {
    const [open, created, file, query] = events;
    const preview = active(open);
    const tab = snapshot(created, 'query', '');
    selection(created, [0]);
    selection(file, []);
    selection(query, [0]);
    check(
      !created.source.selected &&
        file.source.selected &&
        !query.source.selected &&
        file.button.name === source &&
        equal(file.button.rect, created.source.rect) &&
        preview.kind === 'file' &&
        preview.name === source &&
        equal(active(file), preview) &&
        equal(preview.cache.rows, [['test_value']]) &&
        equal(preview.cache.headers, ['col']) &&
        equal(end.state.sources, [[source, csv]]) &&
        equal(end.state.tabs, [preview, tab]) &&
        equal(active(end), tab) &&
        !end.state.closed.length,
      'Switching between a file and script lost an item or left both rows selected',
    );
    return receipt(
      'Selected ' + source + ' and returned to ' + tab.name + '.sql.',
      'Preview ' +
        preview.id +
        ' retained test_value. Script ' +
        tab.id +
        ' remained empty and unexecuted.',
    );
  }
  const firstTab = snapshot(initial, 'query', '');
  selection(initial, [0]);
  if (id === '2461e07b3bd1c164') {
    const [two, three, secondClick, repeated, all, none, one, pair, clear, thirdTab, secondTab] =
      events.slice(3);
    selection(two, [1]);
    const path = [three, secondClick, repeated, all, none, one, pair, clear, thirdTab, secondTab];
    const expected = [[2], [1], [1], [0, 1, 2], [], [0], [0, 2], [], [2], [1]];
    const originalTabs = three.state.tabs;
    for (const [i, e] of path.entries()) {
      selection(e, expected[i]);
      assertTabs(e, '', '', '');
      check(
        equal(e.state.tabs, originalTabs),
        'Explorer selection changed document identity or history',
      );
    }
    check(
      active(secondClick).id === originalTabs[1].id &&
        shown(all, '3 selected    •••') &&
        shown(pair, '2 selected    •••') &&
        !none.view.includes('3 selected    •••') &&
        !clear.view.includes('2 selected    •••') &&
        active(thirdTab).id === originalTabs[2].id &&
        active(secondTab).id === originalTabs[1].id &&
        equal(end.state, secondTab.state),
      'Select All, Escape, modified click or tab selection affected the wrong script',
    );
    return receipt(
      'Selected script indices ' + JSON.stringify(expected) + '.',
      'All three empty tabs survived with IDs ' + originalTabs.map((t) => t.id).join(', ') + '.',
    );
  }
  const text = id === '28f2dc8d8e8709cf' ? 'select' : 'select 1';
  const original = snapshot(events[3], 'query', text);
  check(
    original.id === firstTab.id && events[3].fields[editor].focused,
    'Initial SQL editor was not focused',
  );
  assertTabs(events[4], text, '');
  const other = snapshot(events[4], 'query_1', '');
  selection(events[4], [1]);
  check(
    other.id !== firstTab.id && other.versions.length === 0 && events[4].fields[editor].focused,
    'New query did not open a distinct empty editor',
  );
  if (text === 'select 1') {
    check(equal(snapshot(last, 'query', text), original), 'Reopening a script created a new tab');
    selection(last, [0]);
  }
  assertTabs(end, text, '');
  check(
    equal(end.state, last.state) && equal(end.state.tabs, [original, other]),
    'Original script or new tab changed on exit',
  );
  return receipt(
    'Opened query_1.sql, then observed ' +
      active(last).name +
      '.sql with ' +
      active(last).sql.length +
      ' characters.',
    'IDs ' +
      firstTab.id +
      ' and ' +
      other.id +
      ' retained distinct saved documents without execution.',
  );
}

function exportCase(events, artifacts) {
  const [typed, menu, saved, closed] = events.slice(-4);
  const before = snapshot(typed, 'query', greeting);
  const after = snapshot(saved, 'query', greeting);
  const picker = saved.picker;
  const bytes = artifacts.get(exported);
  check(
    menu.button.name === 'query.sql' &&
      shown(menu, 'Export query', 'Share link') &&
      picker.pid > 0 &&
      picker.pid !== events[0].pid &&
      picker.backend === 'xdg-desktop-portal-gtk' &&
      picker.suggested === 'query.sql' &&
      picker.action === 'Save' &&
      picker.closed &&
      picker.entered.endsWith('/a615cc977e249adb/' + exported) &&
      bytes?.equals(Buffer.from(greeting)) &&
      picker.sha256 === sha256(bytes) &&
      equal(after, before) &&
      equal(closed.state, typed.state),
    'Incorrect context action, suggested filename, exported SQL bytes or document identity',
  );
  const incoming = web({ files: [{ name: exported, bytes: bytes.toString('base64') }] });
  check(
    equal(incoming.scripts, [{ name: 'exported_script', content: greeting }]),
    'Web SQL importer changed the saved query',
  );
  return receipt(
    'GTK suggested ' +
      picker.suggested +
      ' and saved ' +
      bytes.length +
      ' bytes as ' +
      exported +
      '.',
    'Only the chosen file was written. Its SHA-256 is ' +
      picker.sha256 +
      ' and query ' +
      before.id +
      ' retained its SQL.',
  );
}

function sharedCase(id, events) {
  const contract = id === '4b1e36d08da52775';
  const copy = events.find((e) => e.command.op === 'copy');
  const privacy = events[events.indexOf(copy) - 1];
  const outgoing = contract ? shared : { name: 'query', content: original };
  check(
    shown(
      privacy,
      'Anyone with the link can read this SQL.',
      'Check for sensitive values before sharing.',
    ) &&
      copy.before === 'awaiting copy' &&
      copy.copied.startsWith(origin) &&
      /^[\w-]+$/.test(copy.copied.slice(origin.length)) &&
      equal(
        web({ links: contract ? [copy.copied, gzip, legacy] : [copy.copied] }).shared,
        contract ? [outgoing, shared, shared] : [outgoing],
      ),
    'Missing privacy notice or web failed to decode the copied query',
  );
  const reviews = events.filter((e) => e.command.field === field);
  const accepted = events.filter((e) => e.command.target === 'Open');
  check(
    equal(
      reviews.map((e) => e.fields[field]?.text),
      contract ? [gzip, legacy, truncated] : [copy.copied, copy.copied],
    ) && reviews.every((e) => shown(e, 'Review imported SQL before running it.', 'Open', 'Cancel')),
    'Spotlight did not receive the exact shared script payload',
  );
  const firstSql = outgoing.content.replaceAll('\r\n', '\n');
  const imported = snapshot(accepted[0], 'query', firstSql);
  assertTabs(accepted[0], firstSql);
  selection(accepted[0], [0]);
  const other = snapshot(accepted[1], 'query_1', firstSql);
  selection(accepted[1], [1]);
  const final = events.at(-1);
  const retained = contract ? firstSql : changed;
  assertTabs(accepted[1], retained, firstSql);
  assertTabs(final, retained, firstSql);
  check(
    imported.versions.length === 0 &&
      other.versions.length === 0 &&
      final.state.tabs[0].id === imported.id &&
      equal(final.state.tabs[1], other),
    'Import overwrote an existing query, created history or reused a document ID',
  );
  if (contract) {
    const rejected = accepted[2];
    const reopened = events.at(-2);
    selection(reopened, [1]);
    check(
      imported.endings === 'crlf' &&
        other.endings === 'crlf' &&
        equal(final.state.tabs, [imported, other]) &&
        shown(rejected, 'Enter a valid PondPilot script link.') &&
        equal(rejected.state, accepted[1].state) &&
        equal(snapshot(reopened, 'query_1', firstSql), other) &&
        equal(reopened.state, accepted[1].state) &&
        equal(final.state, accepted[1].state),
      'Legacy, CRLF, malformed-link handling or restart did not preserve both available queries',
    );
    return receipt(
      'Web gzip and URI links yielded query.sql and query_1.sql. The truncated link triggered a validation error.',
      'The web decoder recovered ' +
        Buffer.byteLength(shared.content) +
        ' bytes including CRLF and 🦆. Both IDs survived restart without versions.',
    );
  }
  const removed = events.find((e) => e.command.target === 'Delete' && e.command.wait === welcome);
  const [one, two] = events.slice(-3);
  check(
    removed.items.length === 0 &&
      !scripts(removed).length &&
      !removed.state.closed.length &&
      imported.id !== active(copy).id &&
      equal(snapshot(one, 'query', changed), final.state.tabs[0]) &&
      equal(snapshot(two, 'query_1', original), other) &&
      equal(versionPairs(active(one)), [['auto', changed]]),
    'Delete, edit or second Spotlight import lost the working copy, history or generated suffix',
  );
  return receipt(
    'Deleted query ' + active(copy).id + ', imported its link twice and reopened both rows.',
    'Script ' +
      imported.id +
      ' retained test2. Script ' +
      other.id +
      ' retained test and no saved or run versions.',
  );
}

function historyCase(id, events) {
  const [saved, clear] = events.slice(3);
  const doc = snapshot(saved, 'query', first);
  const after = snapshot(clear, 'query', first);
  // Measure the notice state before either screenshot, independent of PNG encoding time.
  const elapsed = (clear.observed - saved.observed) / 1e6;
  check(
    shown(saved, notice, 'History') &&
      !shown(clear, notice) &&
      shown(clear, 'History') &&
      elapsed > 0 &&
      elapsed < 5000 &&
      equal(after, doc) &&
      equal(versionPairs(doc), manualOnly),
    'Ctrl+S did not create one manual version and leave History visible when the notice cleared',
  );
  const final = events.at(-1);
  if (id === 'a1ff08ece6eeeb8f') {
    check(equal(final.state, clear.state), 'Exiting replaced a saved manual version');
    return receipt(
      'The save notice cleared after ' + elapsed.toFixed() + ' ms. History remained visible.',
      'Query ' + doc.id + ' retained exactly one manual version of ' + first,
    );
  }
  const edit = events[5];
  if (id === '20796430479dc3cf') {
    const [, returned, quit, restart] = events.slice(5);
    check(
      equal(edit.beforeSwitch, clear.state) && snapshot(edit, 'query_1', '').versions.length === 0,
      'The test missed the unsaved edit or a new tab inherited history',
    );
    assertTabs(edit, second, '');
    check(
      equal(snapshot(returned, 'query', second), edit.state.tabs[0]) &&
        equal(snapshot(restart, 'query', second), edit.state.tabs[0]) &&
        equal(quit.state, returned.state) &&
        equal(restart.state, returned.state) &&
        equal(final.state, restart.state) &&
        equal(versionPairs(active(restart)), revisionPair) &&
        active(restart).id === doc.id &&
        equal(active(restart).versions[0], doc.versions[0]),
      'Switching tabs or restarting lost a version, edit or tab identity',
    );
    return receipt(
      'Reopened both documents with ' + second + ' in query.sql.',
      'The working copy retained its automatic version and manual version ' +
        doc.versions[0].time +
        '.',
    );
  }
  const next = snapshot(edit, 'query', second);
  const run = id === '16177c420d5e3ffa';
  const panel = events[6];
  const versions = run ? [...manualOnly, ['run', second]] : revisionPair;
  const dates = next.versions.toReversed().map((v, i) => {
    const stamp = new Date(Number(BigInt(v.time) / 1000000n))
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    return stamp + ' UTC   ' + v.kind + ', 1 line' + (i ? '' : '  ·  Current') + ', ';
  });
  check(
    next.id === doc.id &&
      equal(versionPairs(next), versions) &&
      equal(next.versions[0], doc.versions[0]) &&
      equal(active(panel), next) &&
      shown(panel, 'Version history', 'This version matches the working copy.', history, 'Restore') &&
      !panel.fields[editor] &&
      equal(names(panel.versions), dates) &&
      panel.versions[0].selected &&
      !panel.versions[1].selected &&
      panel.versions[0].rect[1] < panel.versions[1].rect[1] &&
      equal(final.state, edit.state),
    'History does not present the two expected snapshots in newest-first order',
  );
  if (run) {
    check(
      equal(next.cache, { headers: ['2'], rows: [['2']], total: 1 }) &&
        edit.view.some((n) => n.startsWith('Result grid.')) &&
        shown(edit, 'Copy table'),
      'Only the second query should have produced a result',
    );
    return receipt(
      'History showed the run of SELECT 2; above the manual SELECT 1;.',
      'Only the run produced the single cell ' +
        next.cache.rows[0][0] +
        ' in query ' +
        next.id +
        '.',
    );
  }
  const result = events[7];
  if (id === '1321acf2c70d0b99') {
    check(
      equal(result.state, edit.state) &&
        !result.fields[editor] &&
        equal(names(result.versions), dates) &&
        result.versions[1].selected &&
        !result.versions[0].selected &&
        result.button.name === panel.versions[1].name &&
        shown(result, first, second, '1 change', '1−', '1+', '1 line  ·  9 characters') &&
        ['Working copy', 'Restore', history].every(
          (label) => result.view.filter((n) => n === label).length === 1,
        ),
      'Selecting the manual version did not show one diff and one Restore button',
    );
    return receipt(
      'One changed line compared ' + first + ' with ' + second + ' and exposed Restore.',
      'The working SQL and both saved versions remained unchanged on tab ' + next.id + '.',
    );
  }
  check(
    equal(snapshot(result, 'query', second), next) &&
      result.fields[editor].editable &&
      !result.view.some((n) => [history, 'Working copy', 'Restore'].includes(n)) &&
      shown(result, 'History'),
    'Closing history did not restore the editable current query and its history button',
  );
  return receipt(
    'Closed history with ' +
      (result.command.key ?? result.command.target) +
      ' and returned to ' +
      second,
    'Query ' + next.id + ' retained both snapshots without a restore or execution.',
  );
}

function evaluate(id, events, artifacts) {
  validateState(id, events);
  if (id === 'a615cc977e249adb') return exportCase(events, artifacts);
  if (['d896096c82eccae8', '4b1e36d08da52775'].includes(id)) return sharedCase(id, events);
  if (events.some((e) => e.command.commit === 'ctrl+s')) return historyCase(id, events);
  return explorerCase(id, events);
}

function pointer(event, name, window) {
  const { button, point } = event;
  check(
    button.name === name && button.role === 'button' && button.rect.every(Number.isSafeInteger),
    'Incorrect pointer control ' + name,
  );
  const [x, y, w, h] = button.rect;
  const [left, top, width, height] = window;
  check(
    w > 0 &&
      h > 0 &&
      equal(point, [x + Math.floor(w / 2), y + Math.floor(h / 2)]) &&
      point[0] >= left &&
      point[1] >= top &&
      point[0] < left + width &&
      point[1] < top + height,
    'Action did not hit the visible control ' + name,
  );
}

function manifest(files) {
  return Object.fromEntries(
    Object.entries(files).map(([name, content]) => [
      name,
      { bytes: Buffer.byteLength(content), sha256: sha256(content) },
    ]),
  );
}

export function verifyLibraryTrace(id, header, events, platform, binary, artifacts) {
  const plan = plans[id];
  check(
    plan &&
      header.id === id &&
      header.platform === platform &&
      header.installedSha256 === binary &&
      digest(binary) &&
      events.length &&
      events.length <= plan.commands.length,
    'Wrong script trace header, binary or event count',
  );
  const pids = new Set();
  const files = new Set();
  const inputs = manifest(plan.files);
  let start;
  let host;
  let interrupted;
  for (const [index, e] of events.entries()) {
    const step = plan.commands[index];
    const previous = events[index - 1];
    check(
      equal(e.command, step) && Number.isSafeInteger(e.ns) && e.ns > (previous?.ns ?? 0),
      'Missing or out-of-order script input ' + id + ' at ' + index,
    );
    const capture = e.interrupted ? e.name : step.frame;
    if (capture) {
      check(
        !files.has(capture) && artifacts.has(capture) && e.frame === sha256(artifacts.get(capture)),
        'Missing, repeated or changed script capture ' + capture,
      );
      files.add(capture);
    } else check(!e.frame, 'Unrequested script capture');
    if (e.interrupted) {
      for (const [name, hash] of Object.entries(e.partial ?? {})) {
        check(
          (name === step.frame || (step.op === 'export' && name === step.name)) &&
            !files.has(name) &&
            artifacts.has(name) &&
            hash === sha256(artifacts.get(name)),
          'Unrequested or changed partial script artifact ' + name,
        );
        files.add(name);
      }
      check(
        index === events.length - 1 &&
          typeof e.interrupted === 'string' &&
          ['frame.png', 'interrupted.png'].includes(capture),
        'Invalid script interruption',
      );
      interrupted = 'Step ' + (index + 1) + ' interrupted. ' + e.interrupted;
      break;
    }
    if (step.op === 'launch') {
      check(
        !start &&
          e.binary === binary &&
          e.pid > 0 &&
          !pids.has(e.pid) &&
          e.arch === 'x86_64' &&
          'linux-' + e.display === platform &&
          e.lock === true &&
          equal(e.files, step.files) &&
          equal(e.inputs, inputs),
        'Incorrect script launch, arguments, lock or original bytes',
      );
      pids.add(e.pid);
      start = e;
    } else check(start, 'Script action outside an installed lifetime');
    if (step.op === 'quit') {
      check(
        e.pid === start.pid &&
          e.exit === 0 &&
          e.lock === false &&
          e.owner === false &&
          /^libvulkan_lvp\.so(?:\.\d+)*$/.test(e.driver) &&
          digest(e.workspace) &&
          digest(e.database) &&
          equal(e.inputs, inputs),
        'Incorrect script exit, persisted files or installed driver',
      );
      const actual = installedHost(start, e, platform);
      host ??= actual;
      check(equal(host, actual), 'Installed host changed on relaunch');
      start = undefined;
      continue;
    }
    check(
      Number.isSafeInteger(e.observed) &&
        e.observed > (previous?.ns ?? 0) &&
        e.observed <= e.ns &&
        Array.isArray(e.view) &&
        Array.isArray(e.items) &&
        Array.isArray(e.versions) &&
        e.fields &&
        e.window?.length === 4 &&
        e.window.every(Number.isSafeInteger) &&
        (e.state || (!index && !step.files.length)),
      'Missing installed editor, library controls or persisted state',
    );
    if (step.target) pointer(e, step.target, previous.window);
    if (step.op === 'version') {
      check(
        e.button.name.includes(' UTC   ' + step.kind + ', ') && !e.button.name.includes('Current'),
        'Wrong historical version target',
      );
      pointer(e, e.button.name, previous.window);
    }
    if (step.switch) pointer(e.switch, step.switch, previous.window);
    if (step.op === 'paste') check(e.pasted === step.text, 'Wrong field bytes');
    if (step.op === 'paste-copy')
      check(
        e.pasted === events.find((v) => v.copied)?.copied,
        'Did not paste the native share link',
      );
    if (step.wait) check(shown(e, step.wait), 'Missing acknowledged script control ' + step.wait);
    if (step.op === 'export') {
      const output = artifacts.get(step.name);
      check(output && sha256(output) === e.picker.sha256, 'Missing or changed SQL export');
      files.add(step.name);
      inputs[step.name] = manifest({ [step.name]: output })[step.name];
    }
  }
  sameSet(files, new Set(artifacts.keys()), 'Installed script artifacts ' + id);
  check(files.has('frame.png'), 'Missing primary script capture');
  if (interrupted) return { host, result: { status: 'failed', reason: interrupted } };
  check(
    !start && pids.size && events.length === plan.commands.length,
    'Incomplete script lifetime',
  );
  try {
    return { host, result: evaluate(id, events, artifacts) };
  } catch (error) {
    if (error.constructor !== Error) throw error;
    return { host, result: { status: 'failed', reason: id + ' failed. ' + error.message } };
  }
}

export function libraryResults(dir, platform, binary, ids = libraryIds) {
  const folder = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(folder)), new Set(ids), 'Installed script case folders');
  let host;
  const cases = ids.map((id) => {
    const location = join(folder, id);
    const [header, ...events] = file(location, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const artifacts = new Map(
      readdirSync(location)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, file(location, name)]),
    );
    const actual = verifyLibraryTrace(id, header, events, platform, binary, artifacts);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Installed script host mismatch on ' + platform);
    }
    return actual.result;
  });
  check(host, 'No complete installed script process on ' + platform);
  return { host, cases };
}
