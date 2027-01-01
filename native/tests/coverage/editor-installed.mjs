import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { analysisInputs, analysisScenarios } from './editor-analysis-installed.mjs';
import { displayInputs, displayScenarios } from './editor-display-installed.mjs';
import { flowInputs, flowScenarios } from './editor-flow-installed.mjs';
import { inputActions, inputScenarios } from './editor-input-installed.mjs';
import { scriptInputs, scriptScenarios } from './editor-library-installed.mjs';
import {
  transferInputs,
  transferScenarios,
  transferArchive,
} from './editor-transfer-installed.mjs';
import { scaleInputs, scaleScenarios } from './editor-scale-installed.mjs';
import { bindings } from './editor.mjs';
import { file, installedHost } from './installed.mjs';
import { check, read, sameSet, sha256, short } from './source.mjs';

const format = JSON.parse(read('native/tests/editor-format.json'));
const rich = bindings().find(
  ({ binding }) => binding.command === 'editor.action.clipboardCopyWithSyntaxHighlightingAction',
).id;
const seed = 'SELECT 0 AS waiting';
const first = 'SELECT 1 AS value';
const second = 'SELECT 2 AS value';
const batch = first + ';\n' + second;
const fragment = 'SELECT \'<a>&🦆\' AS "display"';
const search = 'sales, SALES, Sales, sales_total.\nsales, SALES, Sales.';
const counted =
  'WITH item AS (SELECT 1 AS n) SELECT a.n, b.n FROM item a JOIN item b ON a.n=b.n;\n' +
  "SELECT 'item', 99 AS item";
const recursive =
  'WITH RECURSIVE node(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM node WHERE n<2)\n' +
  "SELECT node.n, 'node' AS label FROM node;\n" +
  'SELECT * FROM (WITH node AS (SELECT 3 AS n) SELECT n FROM node) AS sub';

const start = { op: 'launch' };
const stop = { op: 'quit' };
const frame = { frame: 'frame.png' };
const key = (keys, extra = {}) => ({ op: 'keys', keys: keys.split(' '), ...extra });
const focus = (keys, extra = {}) => key(keys, { focus: true, ...extra });
const paste = (text, field = 'SQL editor', extra = {}) => ({ op: 'paste', field, text, ...extra });
const click = (target, extra = {}) => ({ op: 'click', target, ...extra });
const bindData = (name) => click(name, { wait: 'data  ·  ' + name + '  ▾', flush: 'binding' });
const history = click('History', { wait: 'Close version history' });
const manual = { op: 'version', kind: 'manual' };
const edit = (files, ...commands) => ({ files, commands: [start, ...commands, stop] });
const script = (...commands) => edit({ 'Probe.sql': seed }, ...commands);
const blank = (...commands) =>
  edit(
    {},
    click('Get started', { wait: 'Start data analysis with quick actions' }),
    click('New query', { wait: 'SQL editor' }),
    ...commands,
  );
const save = focus('ctrl+s', { wait: 'History' });
const revise = paste(second, 'SQL editor', { commit: 'ctrl+s' });
const changed = [save, revise, history];

const inputs = {
  ...scaleInputs({ edit, click, bindData, key, focus, paste, frame }),
  ...transferInputs({ click, edit, frame, focus }),
  ...inputActions({ edit, click, focus, key, frame }),
  ...scriptInputs({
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
  }),
  ...displayInputs({ key, focus, paste, click, edit, start, stop, frame }),
  ...flowInputs({ focus, key, edit, click, bindData, frame }),
  ...analysisInputs({ key, focus, paste, click, bindData, edit, start, stop, frame }),
  'editor.blank': blank(
    focus('ctrl+f', { wait: 'Replace' }),
    key('Escape'),
    focus('ctrl+z'),
    key('ctrl+y'),
    key('ctrl+space', frame),
    key('Escape'),
  ),
  'editor.run-mode': edit(
    { 'Probe.sql': batch },
    focus('ctrl+Home shift+End', { wait: `${first.length + 1} selected` }),
    click('Run options'),
    click('Run current by default', { flush: 'preferences' }),
    stop,
    start,
    focus('ctrl+Home shift+End', { wait: `${first.length + 1} selected` }),
    { op: 'run', target: 'Run selection', ...frame },
    { op: 'run', target: 'Run all', frame: 'all.png' },
    click('Run options', { wait: 'Run current by default' }),
  ),
  'editor.find': edit(
    { 'Probe.sql': search },
    focus('ctrl+Home shift+End ctrl+f', { wait: 'Selection' }),
    paste('sales', 'Find'),
    click('Word'),
    click('Aa'),
    click('Aa'),
    click('Selection'),
    click('.*'),
    paste('(sales)', 'Find'),
    key('F3'),
    key('shift+F3'),
    key('ctrl+h'),
    paste('region_$1', 'Replace with'),
    click('Preserve case', frame),
    click('Replace all'),
    key('Escape'),
    focus('ctrl+z'),
  ),
  'editor.references': edit(
    { 'Probe.sql': recursive },
    focus('ctrl+Home Down Right Right Right Right Right Right Right'),
    key('F12'),
    key('shift+F12', { wait: 'Dismiss references', ...frame }),
    key('Escape'),
    focus('Right'),
    key('BackSpace'),
    key('ctrl+z'),
  ),
  'editor.cte-count': edit(
    { 'Probe.sql': counted },
    focus('ctrl+Home Right Right Right Right Right Right Right Right Right'),
    key('F1'),
    paste('Show hover', 'Search editor commands'),
    key('Return', { frame: 'count.png' }),
    key('Escape'),
    click('2 references', { wait: 'Dismiss references', ...frame }),
    key('Escape'),
    focus('BackSpace'),
    key('ctrl+z'),
  ),
  'library.empty': blank(
    click('Query actions'),
    click('Version history', { wait: 'No versions yet', ...frame }),
    key('Escape'),
    key('ctrl+w', { wait: 'Start data analysis with quick actions' }),
  ),
  'library.rename': edit(
    { 'totals.sql': first },
    save,
    revise,
    click('Query actions'),
    { op: 'copy', target: 'Copy name' },
    click('Query actions'),
    click('Rename'),
    paste('sales', 'Name'),
    click('Save', { wait: 'sales.sql' }),
    click('Query actions'),
    click('Duplicate', { wait: 'sales_1.sql' }),
    paste('SELECT 22 AS duplicate', 'SQL editor', { flush: 'auto' }),
    key('ctrl+s'),
    click('Query actions'),
    click('Rename'),
    paste('sales', 'Name'),
    click('Save', { wait: 'That name is already taken.', ...frame }),
    key('Escape'),
  ),
  'library.diff-close': edit(
    { 'other.sql': 'SELECT 99 AS untouched', 'Probe.sql': first },
    click('other', { flush: 'tab', name: 'other' }),
    save,
    click('Probe', { flush: 'tab', name: 'Probe' }),
    ...changed,
    { ...manual, ...frame },
    key('ctrl+w', { flush: 'tab', name: 'other' }),
    key('ctrl+shift+t', { flush: 'tab', name: 'Probe' }),
    click('other', { flush: 'tab', name: 'other' }),
    { ...history, frame: 'other.png' },
    key('Escape'),
  ),
  'library.modal-focus': edit(
    { 'Probe.sql': first },
    ...changed,
    manual,
    click('Name'),
    paste('Before changes', 'Name'),
    click('Save', { wait: 'Rename' }),
    click('Rename'),
    paste('Do not save', 'Name', frame),
    key('Escape', { wait: 'Close version history' }),
    key('Escape', { wait: 'SQL editor' }),
  ),
  'library.clear-history': edit(
    { 'other.sql': 'SELECT 10 AS value', 'Probe.sql': first },
    click('other', { flush: 'tab', name: 'other' }),
    save,
    paste('SELECT 11 AS value', 'SQL editor', { commit: 'ctrl+Return', wait: 'Refresh' }),
    paste('SELECT 12 AS value', 'SQL editor', { flush: 'auto' }),
    click('Probe', { flush: 'tab', name: 'Probe' }),
    save,
    paste(second, 'SQL editor', { commit: 'ctrl+Return', wait: 'Refresh' }),
    paste('SELECT 3 AS value', 'SQL editor', { flush: 'auto' }),
    history,
    click('Clear all', { wait: 'Clear version history?', ...frame }),
    click('Cancel', { wait: 'Close version history' }),
    click('Clear all', { wait: 'Clear version history?' }),
    click('Clear all', { wait: 'SQL editor' }),
    stop,
    start,
    click('other', { flush: 'tab', name: 'other' }),
    { ...history, frame: 'other.png' },
    key('Escape'),
  ),
  [rich]: script(
    paste('-- preface\n' + fragment + '\n-- outside'),
    focus('ctrl+Home Down shift+End', { wait: `Ln 2, Col ${Array.from(fragment).length + 1}` }),
    key('F1'),
    paste('syntax highlighting', 'Search editor commands'),
    { op: 'copy', key: 'Return', rich: true, ...frame },
    focus('ctrl+f', { wait: 'Replace' }),
    key('F1'),
    key('Escape'),
    focus('ctrl+z'),
  ),
  ...Object.fromEntries(
    format.map(({ sql }) => [
      'formatter.' + short(sql),
      script(paste(sql), click('Format', frame), click('Format'), focus('ctrl+z')),
    ]),
  ),
};

export const editorIds = Object.keys(inputs);

export function editorInputs(ids = editorIds) {
  return Object.fromEntries(
    ids.map((id) => [
      id,
      id === 'library.transfer' ? { ...inputs[id], zip: transferArchive() } : inputs[id],
    ]),
  );
}

const hash = (value) => /^[a-f0-9]{64}$/.test(value);
const active = ({ state }) => state.tabs[state.active];
const shows = (event, ...labels) => labels.every((label) => event.view.includes(label));
const sameScript = ({ recent: _a, ...a }, { recent: _b, ...b }) => equal(a, b);
const versions = (tab, ...expected) =>
  equal(
    tab.versions.map((v) => [v.kind, v.content]),
    expected,
  );
const receipt = (observed, effects) => ({ status: 'passed', observed, effects });
const diagnostic = new Map([
  ['select $1 as price, $x as x, ? as foo', 'Unsupported named parameter'],
  ["select 'unterminated", 'Unclosed string'],
  ['select foo from (', 'Unclosed bracket'],
]);

function formatter(id, events) {
  const { sql, success, result } = format.find((f) => 'formatter.' + short(f.sql) === id);
  const [open, paste, first, second, undo, quit] = events;
  const feedback = success ? 'SQL formatted' : diagnostic.get(sql);
  check(
    open.editor.text === seed &&
      paste.editor.text === sql &&
      paste.editor.selection === null &&
      paste.editor.caret === Array.from(sql).length,
    'The editor did not receive the exact input with an empty selection',
  );
  for (const action of [first, second]) {
    check(
      action.editor.text === result && shows(action, feedback),
      'Incorrect formatter text or feedback at step ' +
        (action === first ? 1 : 2) +
        '. Observed ' +
        JSON.stringify(action.editor.text),
    );
  }
  // A rejected or unchanged operation must not push an undo record. With
  // malformed SQL the only edit to undo is the paste over the seed script.
  const restored = success ? sql : seed;
  check(
    undo.editor.text === restored &&
      active(quit).sql === restored &&
      events.every(
        (e) => active(e).id === active(open).id && active(e).recent === active(open).recent,
      ),
    'Formatting altered the undo group, script identity, execution time or saved SQL',
  );
  return receipt(
    feedback +
      ' twice. ' +
      Buffer.byteLength(first.editor.text) +
      ' UTF-8 bytes, SHA-256 ' +
      sha256(first.editor.text) +
      '.',
    'One undo restored ' +
      Buffer.byteLength(restored) +
      ' bytes on tab ' +
      active(quit).id +
      '. The saved SQL SHA-256 is ' +
      sha256(active(quit).sql) +
      '. No run or result.',
  );
}

function blankEditor(events) {
  const editor = events.slice(2, -1);
  const [created, find, , , redo, complete, dismiss] = editor;
  const saved = active(events.at(-1));
  check(
    editor.every(
      (e) =>
        e.editor.text === '' &&
        e.editor.caret === 0 &&
        e.editor.selection === null &&
        !e.view.some((n) => /^\d+ (?:error|warning|info)/.test(n)),
    ) &&
      shows(created, 'Ln 1, Col 1') &&
      shows(find, '0 matches') &&
      !find.editor.focused &&
      redo.editor.focused &&
      shows(complete, 'No suggestions') &&
      !shows(dismiss, 'No suggestions') &&
      dismiss.editor.focused &&
      saved.sql === '' &&
      !saved.versions.length,
    'Phantom text, selection, history, diagnostic or completion on the empty editor',
  );
  return receipt(
    'Empty Find reported 0 matches. Undo, redo, completion and Escape left the caret at 0.',
    'Query ' + saved.id + ' closed with no SQL, history, run or result.',
  );
}

function runMode(events) {
  const [open, initial, , toggle, quit, restart, selection, one, all, menu, close] = events;
  const span = [0, first.length + 1];
  check(
    !open.state.current &&
      toggle.state.current &&
      [initial, selection, one, all].every(
        (e) => equal(e.editor.selection, span) && e.editor.text === batch,
      ) &&
      [quit, restart, selection, one, all, menu, close].every(
        (e) => e.state.current && active(e).id === active(open).id,
      ),
    'Default run, statement selection or script identity changed after restart',
  );
  for (const [event, value] of [
    [one, '1'],
    [all, '2'],
  ]) {
    const primary = event.buttons['Run selection'];
    const secondary = event.buttons['Run options'];
    check(
      primary[0] + primary[2] <= secondary[0] &&
        primary[2] > 0 &&
        secondary[2] > 0 &&
        equal(active(event).headers, ['value']) &&
        equal(active(event).rows, [[value]]) &&
        shows(event, 'Result grid. 1 row. 1 column. Use arrow keys to select a cell.', value),
      'Wrong primary run action, visible result or saved result for ' + event.target,
    );
  }
  check(
    active(selection).recent !== active(one).recent &&
      active(one).recent !== active(all).recent &&
      shows(menu, 'Run current by default') &&
      equal(active(close).rows, [['2']]) &&
      versions(active(close), ['run', batch]),
    'Run all changed the preference or appended a duplicate version',
  );
  return receipt(
    'Selected characters 0–' +
      span[1] +
      ' on both launches. The primary action returned 1 and Run all returned 2.',
    'The current statement preference survived both exits. Tab ' +
      active(close).id +
      ' retained one run version.',
  );
}

function findAndReplace(events) {
  const counts = [
    '1 of 7',
    '1 of 6',
    '1 of 2',
    '1 of 6',
    '1 of 3',
    '1 of 3',
    '1 of 3',
    '2 of 3',
    '1 of 3',
  ];
  const [open, selection] = events;
  check(
    equal(selection.editor.selection, [0, search.indexOf('\n')]) &&
      counts.every((count, i) => shows(events[i + 2], count)) &&
      events.slice(0, 14).every((e) => e.editor.text === search),
    'Incorrect search scope, literal, whole-word, case, regex or F3 direction',
  );
  const [replace, dismiss, undo, quit] = events.slice(-4);
  const expected = 'region_sales, REGION_SALES, Region_Sales, sales_total.\nsales, SALES, Sales.';
  check(
    shows(replace, '0 matches') &&
      [replace, dismiss].every((e) => e.editor.text === expected) &&
      undo.editor.text === search &&
      undo.editor.focused &&
      active(quit).sql === search &&
      active(quit).id === active(open).id,
    'Replacement crossed the selected line, lost case or broke undo',
  );
  return receipt(
    'Match counters ' + counts.join(', ') + '. Three capture substitutions preserved case.',
    'The suffixed identifier and second line stayed intact. One undo restored SHA-256 ' +
      sha256(search) +
      '.',
  );
}

function references(id, events) {
  const cte = id === 'editor.cte-count';
  const source = cte ? counted : recursive;
  const panel = events.find((e) => e.command.wait === 'Dismiss references');
  const [changed, undo, quit] = events.slice(-3);
  const expected = cte
    ? counted.replace(/item/g, (name, offset) => (offset < counted.indexOf(';') ? 'ite' : name))
    : recursive.replace(/node/g, (name, offset) =>
        [15, 62, 85, recursive.indexOf('node;')].includes(offset) ? 'nod' : name,
      );
  if (cte) {
    check(
      events.some((e) => e.view?.some((label) => label.includes('2 references'))) &&
        shows(panel, '1 of 3', 'Ln 1, Col 6', 'Ln 1, Col 51', 'Ln 1, Col 63'),
      'The CTE count or references included a literal, alias or another statement',
    );
  } else {
    check(
      events[1].editor.caret === 85 &&
        equal(events[2].editor.selection, [15, 19]) &&
        shows(panel, '1 of 4', 'Ln 1, Col 16', 'Ln 1, Col 63', 'Ln 2, Col 8'),
      'F12 did not find the recursive definition or the reference locations are wrong',
    );
  }
  check(
    shows(panel, 'Reference preview') &&
      panel.editor.text === source &&
      changed.editor.text === expected &&
      undo.editor.text === source &&
      undo.editor.caret === (cte ? 9 : 19) &&
      active(quit).sql === source,
    'Linked edit changed the wrong references, literal, alias or inner definition, or undo failed',
  );
  return receipt(
    'Located ' +
      (cte ? 'two references plus the definition' : 'four recursive CTE sites') +
      '. The linked edit produced SHA-256 ' +
      sha256(changed.editor.text) +
      '.',
    'One undo returned the caret to ' +
      undo.editor.caret +
      ' and restored both statements without a run.',
  );
}

function clipboard(events) {
  const [open, paste, selected, picker, filtered, copy, find, outside, dismiss, undo, quit] =
    events;
  const sql = '-- preface\n' + fragment + '\n-- outside';
  const range = [11, 11 + Array.from(fragment).length];
  check(
    selected.editor.focused &&
      equal(selected.editor.selection, range) &&
      shows(picker, 'Search editor commands') &&
      filtered.view.some((n) => n.trim() === 'Copy with syntax highlighting') &&
      shows(copy, 'Copied SQL with syntax highlighting') &&
      copy.before === 'no copy yet' &&
      copy.plain === fragment &&
      copy.pasted === fragment,
    'The focused selection, Copy command or independent GTK paste did not match the SQL fragment',
  );
  const syntax = [
    ...copy.html.matchAll(/<span style="color:(rgb\(\d+,\d+,\d+\))">([^<>]*)<\/span>/g),
  ];
  check(
    /^<pre style="[^"]+">.*<\/pre>$/.test(copy.html) &&
      equal(
        syntax.map((match) => match[2]),
        ['SELECT', "'&lt;a&gt;&amp;🦆'", 'AS', '"display"'],
      ) &&
      syntax[0][1] === syntax[2][1] &&
      syntax[0][1] !== syntax[1][1] &&
      copy.html
        .replace(/<[^>]*>/g, '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&') === fragment,
    'The rich recipient did not receive escaped SQL with distinct keyword and string colors',
  );
  check(
    [paste, selected, picker, filtered, copy, find, outside, dismiss].every(
      (e) => e.editor.text === sql,
    ) &&
      [copy, dismiss].every((e) => e.editor.focused && equal(e.editor.selection, range)) &&
      [find, outside].every(
        (e) => shows(e, 'Replace') && !e.editor.focused && !shows(e, 'Search editor commands'),
      ) &&
      open.editor.text === seed &&
      undo.editor.text === seed &&
      active(quit).sql === seed,
    'Copy changed the document, AT-SPI selection or undo history, or captured F1 outside the editor',
  );
  return receipt(
    'GTK pasted ' +
      Buffer.byteLength(copy.pasted) +
      ' bytes. The HTML clipboard supplied ' +
      syntax.length +
      ' highlighted spans.',
    'The selection stayed at ' +
      range.join('–') +
      ' and F1 left focus in Find. One undo restored the pre-paste SQL.',
  );
}

function emptyLibrary(events) {
  const [, welcome, created, menu, empty, back, closed, quit] = events;
  check(
    shows(welcome, 'New query') &&
      !welcome.view.some((n) => n.endsWith('.sql')) &&
      created.editor.text === '' &&
      shows(menu, '0 versions') &&
      shows(
        empty,
        'Version history',
        'No versions yet',
        'Save named version',
        'Close version history',
      ) &&
      !empty.view.some((n) => ['Name', 'Description', 'Restore', 'Clear all'].includes(n)) &&
      back.editor.text === '' &&
      shows(closed, 'query.sql') &&
      !closed.editor,
    'History did not show an empty library or opened an unintended save or restore prompt',
  );
  const [saved] = quit.state.closed;
  check(
    quit.state.closed.length === 1 &&
      saved.name === 'query' &&
      saved.sql === '' &&
      versions(saved) &&
      versions(active(quit)),
    'Missing closed query or fabricated history',
  );
  return receipt(
    'The new query showed 0 versions and an empty history pane.',
    'Closed query ' + saved.id + ' remained in the library with empty SQL and no versions.',
  );
}

const manualPair = (tab) => versions(tab, ['manual', first], ['manual', second]);

function renameScript(events) {
  const [open, , before, , copy, , , , renamed, , duplicate] = events;
  const [collision, back, quit] = events.slice(-3);
  const [sales, other] = quit.state.tabs;
  const [x, y, w, h] = copy.rect;
  check(
    active(open).name === 'totals' &&
      manualPair(active(before)) &&
      copy.before === 'no copy yet' &&
      copy.plain === 'totals.sql' &&
      equal(copy.point, [x + Math.floor(w / 2), y + Math.floor(h / 2)]) &&
      w > 0 &&
      h > 0 &&
      shows(renamed, 'sales', 'sales.sql') &&
      !shows(renamed, 'totals.sql') &&
      duplicate.editor.text === second &&
      shows(duplicate, 'sales_1', 'sales_1.sql') &&
      shows(collision, 'That name is already taken.') &&
      back.editor.text === 'SELECT 22 AS duplicate',
    'Wrong script copy, rename, duplicate or collision response',
  );
  check(
    quit.state.tabs.length === 2 &&
      sales.id === active(open).id &&
      sales.name === 'sales' &&
      equal(sales.versions, active(before).versions) &&
      sales.sql === second &&
      sales.id !== other.id &&
      other.name === 'sales_1' &&
      other.sql === back.editor.text &&
      versions(other, ['auto', other.sql]),
    'Duplicate shared the original identity, history or SQL',
  );
  return receipt(
    'Copied ' +
      copy.plain +
      ' and renamed tab ' +
      sales.id +
      ' to sales. The duplicate rejected the conflicting name.',
    'Two manual versions survived. Tab ' + other.id + ' kept one independent edit.',
  );
}

function reviewDiff(event) {
  check(
    shows(event, 'Version history', 'Working copy', '1 change', '1−', first, '1+', second) &&
      manualPair(active(event)),
    'The selected history entry did not display the expected two-sided diff',
  );
}

function diffClose(events) {
  const [diff, closed, reopened, , neighbor, , quit] = events.slice(-7);
  reviewDiff(diff);
  const original = active(diff);
  const other = diff.state.tabs[0];
  check(
    closed.state.closed.length === 1 &&
      sameScript(closed.state.closed[0], original) &&
      sameScript(active(closed), other) &&
      closed.editor.text === other.sql &&
      !shows(closed, 'Working copy') &&
      reopened.state.closed.length === 0 &&
      sameScript(active(reopened), original) &&
      reopened.editor.text === second &&
      !shows(reopened, 'Version history'),
    'Closing or reopening a diff altered the working copy, its ID or versions',
  );
  check(
    shows(neighbor, other.sql, 'This version matches the working copy.') &&
      !neighbor.view.some((v) => [first, second, '1 change'].includes(v)) &&
      sameScript(active(quit), other) &&
      sameScript(quit.state.tabs[1], original),
    'Diff leaked to the neighboring tab or its saved versions changed',
  );
  return receipt(
    'Closed a one-line diff and reopened script ' +
      original.id +
      ' with both manual versions intact.',
    'Tab ' + other.id + ' showed only its matching working copy. Neither query executed.',
  );
}

function modalFocus(events) {
  reviewDiff(events.find((e) => e.command.op === 'version'));
  const [dialog, history, editor, quit] = events.slice(-4);
  const saved = active(dialog);
  check(
    shows(dialog, 'Name this version', 'Cancel', 'Save') &&
      dialog.pasted === 'Do not save' &&
      shows(history, 'Before changes', 'Working copy', '1 change', first, second) &&
      !shows(history, 'Name this version') &&
      !history.editor &&
      editor.editor.text === second &&
      !shows(editor, 'Version history') &&
      versions(saved, ['named', first], ['manual', second]) &&
      saved.versions[0].name === 'Before changes' &&
      [history, editor, quit].every((e) => equal(active(e), saved)),
    'Escape changed the version name, SQL or history, or dismissed the wrong layer',
  );
  return receipt(
    'First Escape returned to the selected Before changes diff. Second Escape returned to the editor.',
    'Tab ' + saved.id + ' kept its named and manual versions without restoring or running the SQL.',
  );
}

function clearHistory(events) {
  const [review, prompt, declined, retry, confirmed, quit, reopen, , other, , closed] =
    events.slice(-11);
  const [untouched, target] = review.state.tabs;
  const complete = (tab, n) =>
    versions(
      tab,
      ['manual', 'SELECT ' + n + ' AS value'],
      ['run', 'SELECT ' + (n + 1) + ' AS value'],
      ['auto', 'SELECT ' + (n + 2) + ' AS value'],
    ) &&
    equal(tab.rows, [[String(n + 1)]]) &&
    tab.sql === tab.versions.at(-1).content;
  check(
    complete(untouched, 10) &&
      complete(target, 1) &&
      target.id === active(review).id &&
      [prompt, declined, retry].every((e) => equal(e.state, review.state)) &&
      shows(declined, 'Version history') &&
      confirmed.editor.text === target.sql &&
      !shows(confirmed, 'Version history'),
    'The manual, run and automatic versions were missing or cancel changed them',
  );
  const cleared = { ...target, versions: [] };
  check(
    [quit, reopen, other, closed].every(
      (e) => equal(e.state.tabs[1], cleared) && sameScript(e.state.tabs[0], untouched),
    ) &&
      reopen.editor.text === target.sql &&
      shows(other, 'Version history', untouched.sql) &&
      other.view.filter((n) => n.includes(' UTC   ')).length === 3,
    'Clear all lost the working copy, replayed a query or touched the neighboring history',
  );
  return receipt(
    'Cancelling retained both sets of three versions. Confirmation cleared only tab ' +
      target.id +
      '.',
    'The restart kept grid values 2 and 11, both working copies and all three versions of tab ' +
      untouched.id +
      '.',
  );
}

const scenarios = {
  ...scaleScenarios({ active, shows, receipt }),
  ...transferScenarios({ active, shows, versions, receipt }),
  ...inputScenarios({ active, shows, receipt }),
  ...displayScenarios({ active, shows, receipt }),
  ...flowScenarios({ active, shows, receipt }),
  ...scriptScenarios({ active, shows, versions, receipt, sameScript }),
  ...analysisScenarios({ active, shows, versions, receipt }),
  'editor.blank': blankEditor,
  'editor.run-mode': runMode,
  'editor.find': findAndReplace,
  'editor.references': (events) => references('editor.references', events),
  'editor.cte-count': (events) => references('editor.cte-count', events),
  'library.empty': emptyLibrary,
  'library.rename': renameScript,
  'library.diff-close': diffClose,
  'library.modal-focus': modalFocus,
  'library.clear-history': clearHistory,
  [rich]: clipboard,
};

function evaluate(id, events, readFrame) {
  if (
    ![
      'editor.run-mode',
      'editor.format-run',
      'editor.completion',
      'library.named',
      'library.clear-history',
      'library.transfer',
      'editor.large-analysis',
    ].includes(id)
  ) {
    for (const { state, view } of events) {
      if (state)
        check(
          [...state.tabs, ...state.closed].every(
            (tab) =>
              !tab.versions.some((v) => v.kind === 'run') &&
              !tab.headers.length &&
              !tab.rows.length,
          ),
          'Unexpected persisted run or result',
        );
      check(
        !view?.some((n) => n === 'Query running' || n.startsWith('Result grid.')),
        'Unexpected visible run or result',
      );
    }
  }
  if (id.startsWith('formatter.')) return formatter(id, events);
  return scenarios[id](events, readFrame);
}

// Reject malformed evidence. A real candidate that shows a different
// outcome or interrupts a scenario gets an explicit failed result.
export function verifyEditorTrace(id, header, events, frames, platform, binary, readFrame) {
  const procedure = inputs[id];
  check(
    procedure &&
      header.id === id &&
      header.platform === platform &&
      header.installedSha256 === binary &&
      hash(binary) &&
      events.length,
    'Wrong installed editor trace header',
  );
  const initial = Object.values(procedure.files).map(sha256);
  const pids = new Set();
  const seen = new Set();
  let host;
  let launch;
  let interrupted;
  for (const [i, event] of events.entries()) {
    const command = procedure.commands[i];
    check(
      command &&
        equal(command, event.command) &&
        Number.isSafeInteger(event.ns) &&
        event.ns > (events[i - 1]?.ns ?? 0),
      'Missing or out-of-order editor input ' + id + ' at ' + i,
    );
    const capture = event.interrupted ? event.name : command.frame;
    if (capture) {
      check(
        !seen.has(capture) && hash(event.frame) && event.frame === frames.get(capture),
        'Missing, reused or changed editor capture ' + capture,
      );
      seen.add(capture);
    } else check(!event.frame, 'Unrequested editor frame');
    if (event.interrupted) {
      check(
        i === events.length - 1 &&
          ['interrupted.png', 'frame.png'].includes(capture) &&
          typeof event.interrupted === 'string',
        'Invalid editor interruption',
      );
      interrupted = 'Step ' + (i + 1) + ' interrupted. ' + event.interrupted;
      break;
    }
    if (command.op === 'launch') {
      check(
        !launch &&
          event.binary === binary &&
          event.pid > 0 &&
          !pids.has(event.pid) &&
          event.arch === 'x86_64' &&
          'linux-' + event.display === platform &&
          event.lock === true &&
          equal(
            event.files,
            i ? [] : Object.keys(procedure.files).map((name) => name.split('/').at(-1)),
          ) &&
          equal(event.inputs, initial),
        'Wrong installed editor process, platform, lock or input bytes',
      );
      if (command.history) {
        const prior = events[i - 1];
        check(
          prior?.command.op === 'quit' &&
            event.seeded?.previous === prior.workspace &&
            hash(event.seeded.fixture) &&
            event.seeded.fixture !== prior.workspace &&
            equal(event.seeded.state, event.state),
          'Historical fixture differs from the launched workspace',
        );
      } else check(!event.seeded, 'Unexpected historical fixture');
      pids.add(event.pid);
      launch = event;
    } else check(launch, 'Editor action outside the installed lifetime');
    if (command.op === 'quit' || command.op === 'interrupt') {
      check(
        event.pid === launch.pid &&
          event.exit === (command.op === 'interrupt' ? -9 : 0) &&
          event.lock === false &&
          /^libvulkan_lvp\.so(?:\.\d+)*$/.test(event.driver) &&
          hash(event.workspace) &&
          hash(event.database) &&
          equal(event.inputs, initial),
        'Wrong editor exit, driver or original files',
      );
      const actual = installedHost(launch, event, platform);
      host ??= actual;
      check(equal(host, actual), 'Installed editor host changed across relaunch');
      launch = undefined;
    } else {
      check(
        Array.isArray(event.view) && (event.state || (!i && !initial.length)),
        'Missing editor or saved-state observations',
      );
      if (command.target) check(event.target === command.target, 'Unexpected editor action target');
      if (command.op === 'version')
        check(
          event.target.includes(' UTC   ' + command.kind + ', ') &&
            !event.target.includes('Current'),
          'Wrong historical diff source',
        );
      if (command.op === 'paste')
        check(event.pasted === command.text, 'Input text did not reach the specified field');
      if (command.wait)
        check(shows(event, command.wait), 'Missing acknowledged editor control ' + command.wait);
    }
  }
  sameSet(seen, new Set(frames.keys()), 'Installed editor artifacts ' + id);
  check(seen.has('frame.png'), 'Missing installed editor frame');
  if (interrupted) return { host, result: { status: 'failed', reason: interrupted } };
  check(
    !launch && pids.size > 0 && events.length === procedure.commands.length,
    'Incomplete editor actions',
  );
  try {
    return { host, result: evaluate(id, events, readFrame) };
  } catch (error) {
    if (error.constructor !== Error) throw error;
    return { host, result: { status: 'failed', reason: id + ' failed. ' + error.message } };
  }
}

// This web contract spans the pinned fixture sets. Its dedicated installed
// sequence exercises their interaction. Require every independent desktop
// replay from this binary and display as well, including the in-flight edit.
const contractId = '41f6cfca022aaefc';
export function editorContract(results) {
  const own = results.get(contractId);
  check(own, 'Missing combined editor run');
  if (own.status !== 'passed') return own;
  const flow = editorIds.filter((id) => id.startsWith('flowscope.'));
  const formatted = editorIds.filter((id) => id.startsWith('formatter.'));
  const required = [...flow, ...formatted, 'editor.lint', 'editor.stale', 'editor.colors'];
  const missing = required.filter((id) => results.get(id)?.status !== 'passed');
  if (missing.length)
    return {
      status: 'failed',
      reason: 'Editor contract has incomplete or failing observations for ' + missing.join(', '),
    };
  return receipt(
    own.observed +
      ' Replayed ' +
      flow.length +
      ' FlowScope inputs and ' +
      formatted.length +
      ' formatting inputs on this installation.',
    own.effects + ' Lint, stale diagnostics and syntax colors also passed.',
  );
}

export function editorResults(dir, platform, binary) {
  const root = join(dir, 'artifacts', platform);
  sameSet(new Set(readdirSync(root)), new Set(editorIds), 'Installed editor case folders');
  let host;
  const cases = editorIds.map((id) => {
    const folder = join(root, id);
    const [header, ...events] = file(folder, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const frames = new Map(
      readdirSync(folder)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, sha256(file(folder, name))]),
    );
    const actual = verifyEditorTrace(id, header, events, frames, platform, binary, (name) =>
      file(folder, name),
    );
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Installed editor host mismatch on ' + platform);
    }
    return actual.result;
  });
  check(host, 'No complete installed editor process on ' + platform);
  const byId = new Map(editorIds.map((id, index) => [id, cases[index]]));
  cases[editorIds.indexOf(contractId)] = editorContract(byId);
  return { host, cases };
}
