import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { check, sha256 } from './source.mjs';

const first = 'SELECT 1 AS value';
const second = 'SELECT 2 AS value';
const archived = "SELECT '🦆' AS name,\n       7 AS count";
const third = 'SELECT 3 AS value';
const hidden = "SELECT * FROM read_csv('https://files.invalid/sales.csv?sig=test-only')";
const origin = 'https://app.pondpilot.io/shared-script/';
const shared = "SELECT '🦆', 42;";
const gzip =
  origin + 'H4sIAKXTL2sAA6tWykvMTVWyUipPTVLSUUrOzytJzSsB8oNdfVydQxTUP8xf1qauo2BiZK1UCwAbW6_TLQAAAA';
const legacy =
  origin +
  'JTdCJTIybmFtZSUyMiUzQSUyMndlYiUyMiUyQyUyMmNvbnRlbnQlMjIlM0ElMjJTRUxFQ1QlMjAnJUYwJTlGJUE2JTg2JyUyQyUyMDQyJTNCJTIyJTdE';
const scripts = [
  "CREATE TABLE first_table AS SELECT '🦆' AS name;\r\n-- one\r\n",
  "CREATE TABLE second_table AS SELECT '鴨' AS name;\r\n-- two 🦆\r\n",
];
const zipPayload = [
  { name: 'a_b', content: scripts[0] },
  { name: 'a/b', content: scripts[1] },
  { name: "reader's note", content: "-- café\r\nSELECT '🦆';\r\n" },
];
const fromWeb = (doc) => origin + gzipSync(Buffer.from(JSON.stringify(doc))).toString('base64url');
const validSql = "CREATE TABLE note AS SELECT '🦆' AS name;";
const notice = 'Anyone with the link can read this SQL.';
const warning = 'Delete selected queries and comparisons?';
const unchanged = 'Script saved · No changes to version history';

export function scriptInputs({
  key,
  focus,
  paste,
  click,
  edit,
  start,
  stop,
  frame,
  blank,
  history,
  save,
  manual,
}) {
  const share = click('Share', { wait: notice });
  const link = (url) => [
    click('Add data source', { wait: 'Open a shared query link' }),
    click('Open a shared query link', { wait: 'Paste a PondPilot link' }),
    paste(url, 'Paste a PondPilot link'),
  ];
  const openFile = (name, bytes, wait, extra = {}) => ({
    op: 'open-file',
    name,
    bytes: Buffer.from(bytes).toString('base64'),
    wait,
    ...extra,
  });
  const saveFile = (name, extra = {}) => ({ op: 'save-file', name, ...extra });
  const saveAs = (name) => [
    click('Query actions'),
    click('Export query', { wait: 'Destination' }),
    saveFile(name),
  ];
  const select = 's e l e c t';
  const activate = (name) => click(name, { flush: 'tab', name });
  return {
    '75dfe42589e28fa7': blank(
      focus(select),
      key('ctrl+space', { wait: 'No suggestions', frame: 'complete.png' }),
      key('Escape'),
      key('BackSpace BackSpace BackSpace ctrl+space', { settle: 300, ...frame }),
      key('Return'),
      key('ctrl+z'),
    ),
    f83febea5178974e: blank(
      focus(select + ' ctrl+s', { wait: 'Version saved', ...frame }),
      history,
      key('Escape'),
    ),
    '4a953f465aeb2d55': blank(
      paste('SELECT * from abs'),
      key('ctrl+space', { settle: 300, frame: 'choices.png' }),
      key('Return'),
      { op: 'type', text: '(', settle: 300, ...frame },
      key('Escape'),
    ),
    'library.named': edit(
      { 'Probe.sql': archived },
      save,
      paste(second, 'SQL editor', { commit: 'ctrl+Return', wait: 'Refresh' }),
      paste(third, 'SQL editor', { flush: 'auto' }),
      stop,
      { ...start, history: 'yesterday' },
      history,
      manual,
      click('Name'),
      paste('Day one', 'Name'),
      paste('Original totals', 'Description'),
      click('Save', { wait: 'Rename' }),
      key('Escape'),
      stop,
      start,
      history,
      { op: 'version', kind: 'Day one', ...frame },
      click('Restore', { wait: 'Restore this version?' }),
      click('Restore', { wait: 'Version restored', frame: 'restored.png' }),
      focus('ctrl+z'),
    ),
    'library.retention': edit(
      { 'Probe.sql': 'SELECT 503 AS value' },
      save,
      stop,
      { ...start, history: 'retention' },
      history,
      { op: 'version', kind: 'First release', oldest: true, ...frame },
      { op: 'version', kind: 'Obsolete' },
      click('Delete', { wait: 'Delete this version?' }),
      click('Delete version', { wait: 'Version deleted' }),
      key('Escape'),
      save,
      stop,
      start,
      history,
      { op: 'version', kind: 'Second release', oldest: true, frame: 'survivor.png' },
      key('Escape'),
    ),
    'library.import-sql': edit(
      { 'one/load.sql': scripts[0], 'two/load.sql': scripts[1] },
      activate('load'),
      ...saveAs('load.sql'),
      activate('load_1'),
      click('Query actions'),
      click('Export query', { wait: 'Destination', ...frame }),
      saveFile('load_1.sql'),
    ),
    'library.zip': edit(
      { 'a_b.sql': scripts[0] },
      ...link(fromWeb(zipPayload[1])),
      click('Open', { flush: 'tab', name: 'a/b' }),
      ...link(fromWeb(zipPayload[2])),
      click('Open', { flush: 'tab', name: "reader's note" }),
      key('ctrl+w', { flush: 'tab', name: 'a/b' }),
      click('Settings'),
      click('Saved Data', { wait: 'Export All', ...frame }),
      click('Export All', { wait: 'Destination' }),
      saveFile('queries.zip'),
      click('Close   Esc', { wait: 'SQL editor' }),
    ),
    'library.malformed': edit(
      { 'Probe.sql': first },
      ...link(origin + 'incomplete-!'),
      click('Open', { wait: 'Enter a valid PondPilot script link.', ...frame }),
      click('Cancel'),
      openFile(
        'bad/note.zip',
        [80, 75, 3, 4, 20, 0, 0, 0],
        'Invalid archive or no SQL files found',
      ),
      openFile(
        'bad/note.sql',
        [83, 69, 76, 69, 67, 84, 32, 255],
        'SQL files must contain valid UTF-8',
        { frame: 'encoding.png' },
      ),
      openFile('good/note.sql', validSql, 'Imported note.sql', { flush: 'sql' }),
    ),
    'library.delete': edit(
      { 'other.sql': first, 'old.sql': second, 'drop.sql': third },
      save,
      activate('other'),
      save,
      activate('old'),
      save,
      key('ctrl+w'),
      activate('drop'),
      { op: 'point', target: 'old.sql', mod: 'ctrl', wait: '2 selected    •••' },
      click('2 selected    •••'),
      click('Delete selected…', { wait: warning, ...frame }),
      click('Cancel', { wait: '2 selected    •••' }),
      click('2 selected    •••'),
      click('Delete selected…', { wait: warning }),
      click('Delete', { flush: 'tab', name: 'other' }),
      stop,
      start,
      key('ctrl+w', { wait: 'other.sql' }),
      click('other.sql', { wait: 'SQL editor' }),
      { ...history, frame: 'retained.png' },
      key('Escape'),
    ),
    'library.debounce': edit(
      { 'Probe.sql': 'SELECT 0' },
      save,
      key('ctrl+End'),
      { op: 'burst', key: '1', pause: 1050 },
      { op: 'burst', key: '2' },
      { op: 'burst', key: '3', pause: 1050 },
      key('ctrl+s', { wait: unchanged }),
      key('ctrl+s', { wait: unchanged, ...frame }),
      { op: 'interrupt', key: '4' },
      start,
      { ...history, frame: 'recovered.png' },
      key('Escape'),
    ),
    'library.share': edit(
      { 'web.sql': shared },
      { ...share, ...frame },
      { op: 'cancel', target: 'Cancel' },
      share,
      { op: 'copy', target: 'Copy link', wait: 'Copied share link' },
      ...link(gzip),
      click('Open', { flush: 'tab', name: 'web_1' }),
      ...link(legacy),
      click('Open', { flush: 'tab', name: 'web_2', frame: 'imported.png' }),
    ),
    'library.denied': edit(
      { 'Probe.sql': first },
      save,
      ...link(gzip),
      { op: 'cancel', target: 'Cancel' },
      paste(hidden, 'SQL editor', { settle: 400 }),
      key('ctrl+s', { wait: 'This query contains connection details and stays in this session.' }),
      click('Share', { wait: 'Remove connection secrets before sharing.', ...frame }),
      click('Query actions'),
      click('Export query', { frame: 'declined.png' }),
      stop,
      start,
    ),
  };
}

export function web(payload) {
  const module = fileURLToPath(new URL('./editor-web-installed.mjs', import.meta.url));
  return JSON.parse(
    execFileSync(process.execPath, [module], { input: JSON.stringify(payload), encoding: 'utf8' }),
  );
}

export function scriptScenarios({ active, shows, versions, receipt, sameScript }) {
  function keyword(events) {
    const [created, typed, hint, dismiss, choices, accepted, undo, quit] = events.slice(-8);
    check(
      created.editor.text === '' &&
        [typed, hint, dismiss].every((e) => e.editor.text === 'select' && e.editor.caret === 6) &&
        shows(hint, 'No suggestions') &&
        !shows(dismiss, 'No suggestions') &&
        choices.editor.text === 'sel' &&
        shows(choices, 'SELECT  keyword', 'Resize suggestions') &&
        accepted.editor.text === 'SELECT' &&
        accepted.editor.caret === 6 &&
        undo.editor.text === 'sel' &&
        undo.editor.caret === 3 &&
        active(quit).sql === 'sel',
      'Dismissing an exact keyword, accepting a prefix, or undo altered the wrong bytes',
    );
    return receipt(
      'The exact keyword select had no suggestions. The prefix sel offered SELECT.',
      'Escape kept the original lowercase text. One undo restored sel and neither gesture ran SQL.',
    );
  }

  function notification(events) {
    const [blank, saved, pane, back, quit] = events.slice(-5);
    check(
      blank.editor.text === '' &&
        saved.editor.text === 'select' &&
        shows(saved, 'Version saved', 'History') &&
        pane.view.filter((n) => n.includes(' UTC   manual, 1 line  ·  Current')).length === 1 &&
        shows(pane, 'This version matches the working copy.', '1 line  ·  6 characters') &&
        [saved, pane, back, quit].every(
          (e) => versions(active(e), ['manual', 'select']) && active(e).sql === 'select',
        ),
      'Save failed to show a notification or created missing, duplicate or automatic entries',
    );
    return receipt(
      'Mod+S showed Version saved and a one-line, six-character current version.',
      'Only one manual version of select persisted and no result was produced.',
    );
  }

  function parentheses(events) {
    const [blank, pasted, hint, accept, paired, dismiss, quit] = events.slice(-7);
    const sql = 'SELECT * from abs';
    const tip = paired.view.find((n) => n.startsWith('abs(x)\n'));
    check(
      blank.editor.text === '' &&
        [pasted, hint].every(
          (e) => e.editor.text === sql && e.editor.caret === sql.length,
        ) &&
        shows(hint, 'Resize suggestions') &&
        hint.view.some((n) => /^1\/\d+ +abs\(x\) +Tab to accept$/i.test(n)) &&
        tip?.includes('Absolute value') &&
        tip.includes('Argument 1    x') &&
        // Typing the bracket after accepting must not add a second pair.
        [accept, paired, dismiss].every(
          (e) => e.editor.text === sql + '()' && e.editor.caret === sql.length + 1,
        ) &&
        !shows(dismiss, tip) &&
        active(quit).sql === sql + '()',
      'The chosen abs entry, parentheses, signature, description or caret are incorrect',
    );
    return receipt(
      'Accepted abs and typed an opening parenthesis. The hint showed abs(x) and Absolute value.',
      'Escape closed the hint and the caret remained between a single pair of parentheses.',
    );
  }

  function deletion(events) {
    const [
      selected,
      menu,
      prompt,
      cancel,
      ,
      retry,
      deleted,
      quit,
      reopen,
      ,
      restore,
      pane,
      ,
      exit,
    ] = events.slice(8);
    const [keeper, dropped] = selected.state.tabs;
    const [closed] = selected.state.closed;
    check(
      keeper.name === 'other' &&
        versions(keeper, ['manual', first]) &&
        dropped.name === 'drop' &&
        versions(dropped, ['manual', third]) &&
        closed.name === 'old' &&
        versions(closed, ['manual', second]) &&
        selected.state.closed.length === 1 &&
        selected.state.tabs.length === 2 &&
        shows(menu, 'Export selected queries', 'Delete selected…') &&
        shows(prompt, warning, 'Their saved versions will also be deleted.') &&
        shows(cancel, '2 selected    •••') &&
        [menu, prompt, cancel, retry].every((e) => equal(e.state, selected.state)),
      'The two selected scripts, closed tab or cancellation failed to preserve their distinct histories',
    );
    check(
      [deleted, quit, reopen, exit].every(
        (e) => e.state.tabs.length === 1 && !e.state.closed.length && sameScript(active(e), keeper),
      ) &&
        [deleted, reopen, restore].every(
          (e) =>
            e.editor.text === first &&
            shows(e, 'other.sql') &&
            !e.view.some((n) => n === 'drop.sql' || n === 'old.sql'),
        ) &&
        shows(pane, 'This version matches the working copy.', first) &&
        sameScript(active(pane), keeper),
      'Deletion lost an unrelated script or restored a deleted one',
    );
    return receipt(
      'Ctrl selected the closed old.sql and the open drop.sql. Cancelling preserved all three manual versions.',
      'Confirmation removed only the selected IDs. The other script ' +
        keeper.id +
        ' reopened after restart with its saved SQL and history.',
    );
  }

  function debounce(events) {
    const [open, saved, , a, b, c, one, two, lost, restart, pane, back, quit] = events;
    const original = 'SELECT 0';
    const first = original + '111';
    const second = first + '222';
    const last = second + '333';
    check(
      open.editor.text === original && versions(active(saved), ['manual', original]),
      'The original manual save was missing',
    );
    for (const [event, expected] of [
      [a, first],
      [b, second],
      [c, last],
    ]) {
      check(
        event.editor.text === expected &&
          active(event).sql === expected &&
          event.begin < event.end &&
          event.end - event.begin < 300e6 &&
          event.flush - event.begin >= 300e6 &&
          event.flush < event.ns,
        'A rapid typing burst was not durably acknowledged after the debounce',
      );
    }
    const initial = [
      ['manual', original],
      ['auto', first],
    ];
    const final = [...initial, ['auto', last]];
    check(
      versions(active(a), ...initial) &&
        equal(active(a).versions, active(b).versions) &&
        b.flush - a.flush < 1e9 &&
        versions(active(c), ...final) &&
        BigInt(active(c).versions[2].time) - BigInt(active(c).versions[1].time) >= 1000000000n &&
        [one, two].every((e) => shows(e, unchanged) && equal(active(e), active(c))),
      'The one-second autosave interval or unchanged manual-save suppression failed',
    );
    check(
      lost.live === last + '4' &&
        lost.begin < lost.killed &&
        lost.killed - lost.begin < 300e6 &&
        lost.killed < lost.ns &&
        lost.pending === lost.workspace &&
        lost.exit === -9 &&
        [lost, restart, pane, back, quit].every((e) => sameScript(active(e), active(c))) &&
        restart.editor.text === last &&
        shows(pane, last, 'This version matches the working copy.'),
      'The interrupted edit replaced an acknowledged version or claimed a successful save',
    );
    return receipt(
      'Three bursts flushed. The middle burst changed the working copy within one second and the other two created automatic versions.',
      'Two unchanged saves added no versions. SIGKILL after ' +
        Math.round((lost.killed - lost.begin) / 1e6) +
        ' ms left the last acknowledged SQL and all three versions intact.',
    );
  }

  function sharing(events) {
    const [
      open,
      review,
      declined,
      confirmed,
      copy,
      ,
      gzipDialog,
      ,
      compressed,
      ,
      legacyDialog,
      ,
      old,
      quit,
    ] = events;
    const script = { name: 'web', content: shared };
    check(
      open.editor.text === shared &&
        [review, confirmed].every((e) =>
          shows(
            e,
            notice,
            'The link includes the query text and name. Your files stay on this device.',
            'Check for sensitive values before sharing.',
            'Copy link',
          ),
        ) &&
        declined.before === 'clipboard unchanged' &&
        declined.after === declined.before &&
        copy.before === 'no copy yet' &&
        copy.plain.startsWith(origin) &&
        equal(web({ links: [copy.plain, gzip, legacy] }).shared, [script, script, script]),
      'The share notice, declined clipboard or web decoding failed',
    );
    check(
      [gzipDialog, legacyDialog].every((e) => shows(e, 'Review imported SQL before running it.')) &&
        [compressed, old].every(
          (e, i) => e.editor.text === shared && active(e).name === 'web_' + (i + 1),
        ) &&
        new Set(quit.state.tabs.map((t) => t.id)).size === 3 &&
        quit.state.tabs.length === 3 &&
        quit.state.tabs.every(
          (t, i) => t.name === ['web', 'web_1', 'web_2'][i] && t.sql === shared && versions(t),
        ),
      'Web links did not create three independent scripts or an import created history',
    );
    return receipt(
      'The web decoder read the native clipboard URL and both web fixtures as the same Unicode document.',
      'Cancel kept the clipboard unchanged. Gzip and legacy imports created web_1 and web_2 with no versions or runs.',
    );
  }

  function denied(events) {
    const [, saved, , prompt, , declined, edit, manual, share, , output, quit, reopened, exit] =
      events;
    check(
      shows(prompt, 'Open shared query', 'Review imported SQL before running it.') &&
        declined.before === declined.after &&
        declined.before === 'clipboard unchanged' &&
        equal(declined.state, saved.state) &&
        [edit, manual, share, output].every(
          (e) => e.editor.text === hidden && shows(e, 'Session only'),
        ) &&
        shows(output, 'Remove connection secrets from Probe before export.') &&
        !events.some((e) =>
          e.view?.some((n) => n === 'Copy link' || n.startsWith(origin) || n === 'Destination'),
        ),
      'Declined import, session-only notice or export refusal was missing',
    );
    check(
      events
        .slice(6)
        .every(
          (e) =>
            e.state.tabs.length === 1 &&
            !e.state.closed.length &&
            active(e).sql === first &&
            versions(active(e), ['manual', first]) &&
            !JSON.stringify(e.state).includes('test-only'),
        ) &&
        [quit, reopened, exit].every((e) => active(e).withheld) &&
        reopened.editor.text === first &&
        shows(reopened, 'Private edits omitted'),
      'Session-only text reached storage or displaced the last approved version',
    );
    return receipt(
      'The shared import was cancelled. Save, Share and Export each explained the session-only restriction.',
      'Restart reopened the previously saved SQL and its one manual version without the temporary URL.',
    );
  }

  function named(events) {
    const [
      open,
      save,
      run,
      auto,
      closed,
      restart,
      ,
      manual,
      ,
      ,
      ,
      applied,
      ,
      saved,
      again,
      ,
      selected,
      prompt,
      restored,
      undo,
      quit,
    ] = events;
    check(
      open.editor.text === archived &&
        versions(active(save), ['manual', archived]) &&
        versions(active(run), ['manual', archived], ['run', second]) &&
        versions(active(auto), ['manual', archived], ['run', second], ['auto', third]) &&
        equal(active(auto), active(closed)) &&
        active(run).recent !== active(save).recent,
      'Manual, run and typing entries were not created in the expected order',
    );
    const prior = structuredClone(active(closed));
    prior.versions[0].time = String(BigInt(prior.versions[0].time) - 86400000000000n);
    check(
      equal(active(restart), prior) &&
        shows(
          manual,
          '2 lines  ·  ' + archived.length + ' characters',
          'Name',
          archived.split('\n')[0],
        ),
      'Adjusting the first timestamp changed another version or its line and character count',
    );
    Object.assign(prior.versions[0], {
      kind: 'named',
      name: 'Day one',
      description: 'Original totals',
    });
    check(
      shows(applied, 'Day one', 'Rename', 'Original totals') &&
        [saved, again, selected, prompt].every((e) => equal(active(e), prior)),
      'The name, description or version identity changed across restart',
    );
    const groups = selected.view.filter(
      (label) => label === 'Today' || label === 'Yesterday' || label.includes(' UTC   '),
    );
    const utc = (i) =>
      new Date(Number(BigInt(prior.versions[i].time) / 1000000n))
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ') + ' UTC   ';
    check(
      equal(groups, [
        'Today',
        utc(2) + 'auto, 1 line  ·  Current, ',
        utc(1) + 'run, 1 line, ',
        'Yesterday',
        utc(0) + 'Day one, 2 lines, Original totals',
      ]) &&
        shows(
          selected,
          'Original totals',
          '2 lines  ·  ' + archived.length + ' characters',
          archived.split('\n')[0],
        ) &&
        shows(prompt, 'The working copy is saved in history before replacement.'),
      'Expected newest-first date groups, version metadata and a working-copy protection prompt',
    );
    const restoredHistory = [
      ['named', archived],
      ['run', second],
      ['auto', third],
      ['restored', archived],
    ];
    check(
      restored.editor.text === archived &&
        undo.editor.text === third &&
        active(quit).sql === third &&
        versions(active(quit), ...restoredHistory, ['auto', third]) &&
        equal(active(quit).versions[0], prior.versions[0]) &&
        events
          .slice(2)
          .every(
            (e) =>
              active(e).recent === active(run).recent &&
              equal(active(e).rows, [['2']]) &&
              equal(active(e).headers, ['value']) &&
              active(e).versions.filter((v) => v.kind === 'run').length === 1,
          ),
      'Restore or undo lost a version or changed the single deliberate result',
    );
    return receipt(
      'Saved three distinct versions, named the prior-day version and confirmed Today, Yesterday, two lines and ' +
        archived.length +
        ' UTF-16 units after restart.',
      'Restore and Undo preserved the prior name, description, version identities and the one-row result of the original run.',
    );
  }

  function retention(events) {
    const [
      ,
      ,
      original,
      restored,
      ,
      firstRow,
      obsolete,
      prompt,
      deleted,
      ,
      ,
      closed,
      restart,
      ,
      survivor,
      ,
      exit,
    ] = events;
    const originalTab = active(original);
    const loaded = active(restored);
    const history = loaded.versions;
    const newest = originalTab.versions[0];
    const old = ['First release', 'Obsolete', 'Second release'];
    check(
      originalTab.versions.length === 1 &&
        newest.kind === 'manual' &&
        newest.content === 'SELECT 503 AS value' &&
        equal(newest, history[503]) &&
        history.length === 504 &&
        history.slice(0, 503).every((v, i) => {
          const content = 'SELECT ' + i + ' AS value';
          const time = String(BigInt(newest.time) - BigInt(503 - i) * 3600000000000n);
          const name = old[i] ?? '';
          return equal(v, {
            ...newest,
            time,
            name,
            content,
            kind: name ? 'named' : 'manual',
            lines: 1,
            characters: content.length,
          });
        }),
      'The 504-version workspace did not span the full retention interval or match the original manual version',
    );
    for (const [i, row] of [firstRow, obsolete, survivor].entries()) {
      check(
        row.selected &&
          row.rect[1] > 0 &&
          row.rect[1] + row.rect[3] <= 1440 &&
          (i === 1 || row.initial[1] > row.rect[1]) &&
          shows(row, old[i], 'Rename', 'SELECT ' + i + ' AS value', 'SELECT 503 AS value') &&
          row.view.filter((n) => n === old[i]).length >= 2,
        'Missing selected historical row or side-by-side original at ' + i,
      );
    }
    check(
      shows(prompt, 'The working copy will be unchanged.') && equal(active(prompt), loaded),
      'Delete changed the script before confirmation',
    );
    const expected = structuredClone(loaded);
    expected.versions.splice(1, 1);
    check(
      [deleted, closed, restart, survivor, exit].every((e) => equal(active(e), expected)) &&
        !survivor.view.some((label) => label.includes('Obsolete')) &&
        shows(survivor, 'First release', 'Second release'),
      'Deleting one named item changed another timestamp, content, working text or script identity',
    );
    return receipt(
      'Inspected and selected the oldest named version in a 504-entry history spanning 503 hours. Deleted only Obsolete.',
      'Restart preserved all 503 surviving entries, including every timestamp and both other named versions.',
    );
  }

  const local = (content) => content.replaceAll('\r\n', '\n');
  const onlyScripts = (event) =>
    [...event.state.tabs, ...event.state.closed].map(({ name, sql }) => ({ name, content: sql }));
  function output(event, filename) {
    check(
      event.proposed === filename &&
        event.action === 'Save' &&
        event.output === sha256(Buffer.from(event.bytes, 'base64')) &&
        shows(event, 'Saved ' + event.command.name),
      'Missing filename, saved bytes or digest for ' + filename,
    );
    return event.bytes;
  }

  function importing(events) {
    const [open, firstTab, , , firstFile, secondTab, , , secondFile, quit] = events;
    const expected = scripts.map((content, i) => ({
      name: i ? 'load_1' : 'load',
      content: local(content),
    }));
    check(
      events.every(
        (e) =>
          equal(onlyScripts(e), expected) &&
          !e.state.closed.length &&
          e.state.tabs.every((t) => !t.versions.length),
      ) &&
        open.editor.text === expected[1].content &&
        firstTab.editor.text === expected[0].content &&
        secondTab.editor.text === expected[1].content &&
        active(quit).name === 'load_1',
      'Duplicate file names merged, the wrong tab was exported or a query ran',
    );
    const files = [firstFile, secondFile].map((e, i) => {
      const name = expected[i].name + '.sql';
      const bytes = output(e, name);
      check(
        bytes === Buffer.from(scripts[i]).toString('base64'),
        'CRLF or Unicode bytes changed in ' + name,
      );
      return { name, bytes };
    });
    check(
      equal(
        web({ files }).scripts,
        scripts.map((content, i) => ({ name: expected[i].name, content })),
      ),
      'The web importer failed to reopen both original files under distinct names',
    );
    return receipt(
      'Imported both load.sql files, opened each normalized document and exported load.sql and load_1.sql.',
      'The web importer reopened both original CRLF and Unicode texts. Neither CREATE statement ran.',
    );
  }

  function archive(events) {
    const [closed, , panel, , saved, back, quit] = events.slice(-7);
    const expected = zipPayload.map(({ name, content }) => ({ name, content: local(content) }));
    check(
      shows(panel, 'Export All') &&
        [closed, saved, back, quit].every(
          (e) =>
            e.state.tabs.length === 2 &&
            e.state.closed.length === 1 &&
            equal(onlyScripts(e), expected),
        ) &&
        equal(active(closed), active(quit)) &&
        back.editor.text === expected[1].content,
      'The two open scripts, closed script or active SQL changed during export',
    );
    const archive = output(saved, 'queries.zip');
    check(
      equal(
        web({ archive }).scripts,
        zipPayload.map((entry, i) => (i === 1 ? { ...entry, name: 'a_b_1' } : entry)),
      ),
      'The ZIP did not import all three exact scripts under distinct, safe names',
    );
    return receipt(
      'Exported the two open scripts and one closed script. JSZip validated the archive, names and member CRCs.',
      'The web importer recovered a_b, a_b_1 and the apostrophe in the third name with the original UTF-8 CRLF bytes.',
    );
  }

  function malformed(events) {
    const [open, , , , rejected, , zip, sql, recovered, exit] = events;
    check(
      shows(rejected, 'Enter a valid PondPilot script link.') &&
        events
          .slice(0, 8)
          .every(
            (e) =>
              equal(onlyScripts(e), [{ name: 'Probe', content: first }]) &&
              sameScript(active(e), active(open)),
          ),
      'Invalid input created a script or changed the existing document',
    );
    const files = ['Probe.sql'];
    for (const event of [zip, sql, recovered]) {
      files.push(event.command.name);
      check(
        equal(event.files, files.toSorted()) &&
          event.button === 'Import SQL or ZIP' &&
          event.action === 'Open' &&
          event.before === sha256(Buffer.from(event.command.bytes, 'base64')) &&
          event.before === event.after,
        'The input digest or file list changed during malformed import',
      );
    }
    check(
      recovered.editor.text === validSql &&
        equal(onlyScripts(exit), [
          { name: 'Probe', content: first },
          { name: 'note', content: validSql },
        ]) &&
        active(exit).name === 'note' &&
        !active(exit).versions.length,
      'Valid import retained a partial script, collided with an abandoned name or ran SQL',
    );
    return receipt(
      'Rejected the malformed link, truncated ZIP and invalid UTF-8 SQL file without creating queries.',
      'The following valid note.sql opened as note. Input hashes stayed intact and no statement ran.',
    );
  }

  return {
    'library.named': named,
    'library.retention': retention,
    'library.import-sql': importing,
    'library.zip': archive,
    'library.malformed': malformed,
    '75dfe42589e28fa7': keyword,
    f83febea5178974e: notification,
    '4a953f465aeb2d55': parentheses,
    'library.delete': deletion,
    'library.debounce': debounce,
    'library.share': sharing,
    'library.denied': denied,
  };
}
