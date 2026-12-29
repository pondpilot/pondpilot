import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { PNG } from 'playwright-core/lib/utilsBundle';

import { bindings } from './editor.mjs';
import { file, installedHost } from './installed.mjs';
import { check, coverage, read, sameSet, sha256, short, tsv } from './source.mjs';

const initial = 'SELECT 907 AS witness';
const witness = 'SELECT 123 AS untouched';
const files = { 'Witness.sql': witness, 'Binding.sql': initial };
const commandsField = 'Search editor commands';
const outlineField = 'Filter statements, prefix with : to group';
const gotoField = 'Line or line:column';
const hash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const active = (e) => e.saved.tabs[e.saved.active];
const shows = (e, ...names) => names.every((name) => e.view.includes(name));
const pick = (e, label) =>
  e.selected.some((s) => s.trim() === label || s.startsWith(label + '    '));
const present = (e, label) =>
  e.view.some((s) => s.trim() === label || s.startsWith(label + '    '));
const span = (a, b) => (a === b ? null : [Math.min(a, b), Math.max(a, b)]);
const chars = (s) => Array.from(s).length;
const offset = (sql, index) => chars(sql.slice(0, index));
const rowStart = (sql, line) =>
  sql
    .split('\n')
    .slice(0, line - 1)
    .reduce((i, s) => i + s.length + 1, 0);
const at = (sql, line, column = 1) => rowStart(sql, line) + column - 1;
const rowOf = (e) => Array.from(e.editor.text).slice(0, e.editor.caret).join('').split('\n').length;
const page = (e) => {
  const rows = e.editor.rect[3] / (e.saved.prefs.font_size + 8);
  check(Number.isInteger(rows) && rows > 1 && rows <= 12, 'Invalid visible editor height');
  return rows;
};
// Monaco's CursorConfiguration leaves two visible lines of context on
// Page Up/Down, including viewport-only and rectangular selection gestures.
const pageStep = (e) => Math.max(1, page(e) - 2);
const selectionCount = (e, n) => {
  const labels = e.view.filter((s) => /^\d+ selections$/.test(s));
  check(
    equal(labels, n > 1 ? [n + ' selections'] : []),
    'Expected ' + n + ' simultaneous selections, got ' + JSON.stringify(labels),
  );
};

function field(e, name, value) {
  const f = e.fields[name];
  check(
    f?.focused &&
      !e.editor?.focused &&
      equal(e.focus, [name]) &&
      (value === undefined || f.text === value),
    'Expected focus and text in ' + name,
  );
  return f;
}

function documentIs(e, value) {
  check(
    e.editor?.text === value,
    'Wrong SQL bytes, expected ' + short(value) + ', got ' + short(e.editor?.text ?? ''),
  );
}

// Procedures use JavaScript (UTF-16) indices into the original fixture. AT-SPI
// exposes Unicode code point offsets, including each combining character.
function caret(e, index, anchor = index) {
  const s = e.editor?.text;
  check(
    s &&
      Number.isInteger(index) &&
      Number.isInteger(anchor) &&
      index >= 0 &&
      anchor >= 0 &&
      index <= s.length &&
      anchor <= s.length,
    'Invalid expected editor position',
  );
  const end = offset(s, index),
    selection = span(end, offset(s, anchor));
  check(
    e.editor.caret === end && equal(e.editor.selection, selection),
    'Expected caret ' +
      end +
      ' and range ' +
      JSON.stringify(selection) +
      ', got ' +
      e.editor.caret +
      ' and ' +
      JSON.stringify(e.editor.selection),
  );
}

const position = (index, anchor) => (e) => caret(e, index, anchor);
// Inactive editors have no current IME cursor. Pair the live status labels
// with both byte offsets and the document digest from the saved workspace.
function searchCaret(e, index, anchor = index) {
  if (e.editor?.focused) {
    inside(e);
    return caret(e, index, anchor);
  }
  const sql = e.editor.text;
  const tab = active(e),
    rows = sql.slice(0, index).split('\n');
  const expected = [index, anchor].map((i) => Buffer.byteLength(sql.slice(0, i)));
  check(
    ['Find', 'Replace with', 'Match number (negative from end)'].some(
      (n) => e.fields[n]?.focused && equal(e.focus, [n]),
    ) &&
      tab.sql === sha256(sql) &&
      equal(tab.cursor, expected) &&
      shows(
        e,
        'Ln ' + rows.length + ', Col ' + (chars(rows.at(-1)) + 1),
        index === anchor ? 'Run current' : 'Run selection',
      ) &&
      (index === anchor ||
        shows(e, Math.abs(offset(sql, index) - offset(sql, anchor)) + ' selected')),
    'Wrong SQL range during search. Expected ' + expected + ' but observed ' + tab.cursor,
  );
}
const samePosition = (e, prior) => {
  check(
    e.editor?.caret === prior.editor?.caret && equal(e.editor?.selection, prior.editor?.selection),
    'Command moved the caret or changed the selected range',
  );
};
const inside = (e) =>
  check(
    e.editor?.focused && equal(e.focus, ['SQL editor']),
    'Editor did not regain keyboard focus',
  );

// Accessibility uses Unicode scalar offsets and a sorted range. The workspace
// stores UTF-8 byte offsets with the active end first, even for a backward drag.
function savedRange(editor) {
  const { caret, selection, text } = editor;
  const letters = Array.from(text);
  const valid = (n) => Number.isSafeInteger(n) && n >= 0 && n <= letters.length;
  check(
    valid(caret) &&
      (selection === null ||
        (Array.isArray(selection) &&
          selection.length === 2 &&
          selection.every(valid) &&
          selection[0] < selection[1] &&
          selection.includes(caret))),
    'Invalid accessibility caret or selection bounds',
  );
  const anchor = selection?.find((n) => n !== caret) ?? caret;
  return [caret, anchor].map((n) => Buffer.byteLength(letters.slice(0, n).join('')));
}
const keys = (s) => s.split(' ');
const symbols = {
  Ctrl: 'ctrl',
  Shift: 'shift',
  Alt: 'alt',
  DownArrow: 'Down',
  UpArrow: 'Up',
  LeftArrow: 'Left',
  RightArrow: 'Right',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  Enter: 'Return',
  Backspace: 'BackSpace',
  Space: 'space',
  '\\': 'backslash',
  '/': 'slash',
  '.': 'period',
  ',': 'comma',
  '=': 'equal',
  '-': 'minus',
  '[': 'bracketleft',
  ']': 'bracketright',
};
const dispatch = (binding) =>
  keys(binding.shortcut || 'F1').map((key) =>
    key
      .split('+')
      .map((part) => symbols[part] ?? (/^[A-Z]$/.test(part) ? part.toLowerCase() : part))
      .join('+'),
  );

// Only gestures and fixture inputs cross into the package sandbox. Every
// expected position, visible choice and persisted result stays on the host.
class Procedure {
  constructor(binding, sql, seeds = files, prepare = {}) {
    this.binding = binding;
    this.sql = sql;
    this.files = seeds;
    this.steps = [];
    this.act({ op: 'launch' });
    this.act({ op: 'run' });
    this.act({ op: 'outside', keys: dispatch(binding) });
    this.act({ op: 'prepare', text: sql, ...prepare });
  }

  act(command, verify, changed) {
    this.steps.push({ command, verify, changed });
    return this.steps.length - 1;
  }

  key(sequence, verify, options = {}, changed) {
    return this.act({ op: 'keys', keys: keys(sequence), ...options }, verify, changed);
  }

  paste(fieldName, text, verify) {
    return this.act({ op: 'paste', field: fieldName, text }, verify);
  }

  go(line, column = 1) {
    this.key('ctrl+g', (e) => field(e, gotoField));
    this.paste(gotoField, line + ':' + column);
    this.key('Return', (e) => {
      inside(e);
      caret(e, at(this.sql, line, column));
    });
  }

  pick(name) {
    this.key('F1', (e) => field(e, commandsField, ''));
    this.paste(commandsField, name, (e) =>
      check(pick(e, name) && present(e, name), 'Command not selected in F1 picker: ' + name),
    );
  }

  named(name, verify, changed) {
    this.pick(name);
    return this.key('Return', verify, {}, changed);
  }

  invoke(verify, changed, options = {}) {
    check(
      this.invocation === undefined && typeof verify === 'function',
      'Missing or duplicated binding oracle',
    );
    const shortcut = this.binding.shortcut;
    if (!shortcut) {
      check(options.name, 'Missing action surface for ' + this.binding.command);
      this.pick(options.name);
    }
    const { name: _name, ...extra } = options;
    this.invocation = this.key(
      shortcut ? dispatch(this.binding).join(' ') : 'Return',
      verify,
      { frame: 'frame.png', ...extra },
      changed,
    );
    return this.invocation;
  }

  // A second replacement after undo distinguishes restored secondary ranges
  // from a primary position that happens to look the same through AT-SPI.
  replaceAndUndo(ranges) {
    const before = this.steps.length - 1;
    const ordered = (events) => [...ranges(events)].sort(([a], [b]) => a - b);
    for (const text of ['~', '!']) {
      this.act(
        { op: 'type', text },
        (e, _, events) => {
          inside(e);
          const { caret: prior, selection } = events[before].editor;
          const replacements = ordered(events);
          selectionCount(events[before], replacements.length);
          let delta = 0;
          for (const [start, end = start] of replacements) {
            if (
              equal(selection, span(offset(this.sql, start), offset(this.sql, end))) &&
              [offset(this.sql, start), offset(this.sql, end)].includes(prior)
            ) {
              caret(e, start + delta + text.length);
              return;
            }
            delta += text.length - (end - start);
          }
          throw new Error('Primary range missing from the simultaneous edit');
        },
        (_, events) => replaced(this.sql, ordered(events), text),
      );
      this.key(
        'ctrl+z',
        (e, _, events) => {
          samePosition(e, events[before]);
          selectionCount(e, ordered(events).length);
        },
        {},
        this.sql,
      );
    }
  }

  undoRedo() {
    const edited = this.steps.length - 1;
    const before = edited - 1;
    this.key('ctrl+z', (e, _, events) => samePosition(e, events[before]), {}, this.sql);
    this.key(
      'ctrl+y',
      (e, _, events) => samePosition(e, events[edited]),
      {},
      (_, events) => events[edited].editor.text,
    );
  }

  intact() {
    // The only pending edit should be the original paste. Undo past it,
    // then restore the fixture before closing the app and reading the file.
    const end = this.steps.length - 1;
    this.key(
      'ctrl+z',
      (e) => {
        inside(e);
        caret(e, this.files['Binding.sql'].length, 0);
      },
      {},
      this.files['Binding.sql'],
    );
    this.key(
      'ctrl+y',
      (e, _, events) => {
        inside(e);
        samePosition(e, events[end]);
      },
      {},
      this.sql,
    );
  }

  finish() {
    check(this.invocation !== undefined, 'No invocation for ' + this.binding.command);
    this.act({ op: 'quit' });
    return this;
  }
}

function longSql(overrides = {}) {
  const lines = Array.from(
    { length: 200 },
    (_, i) => '    SELECT ' + String(i + 1).padStart(3, '0') + ' AS n;',
  );
  lines[9] = "    SELECT '" + 'long '.repeat(95) + "' AS wrapped;";
  lines[26] = '/* multiline';
  lines[27] = '   comment */';
  lines[100] = "    SELECT 'café e\u0301🦆' AS n;";
  for (const [line, text] of Object.entries(overrides)) lines[line - 1] = text;
  return lines.join('\n');
}

function move(binding) {
  const sql = longSql();
  const cmd = binding.command;
  const p = new Procedure(binding, sql);
  const start = at(sql, 101, 9);
  const shift = cmd.endsWith('Select');
  const motion = cmd.replace(/Select$/, '');
  const target = (e, n) => caret(e, n, shift ? start : n);
  if (motion === 'cursorLeft' || motion === 'cursorRight') {
    const next = motion === 'cursorRight';
    const begin = sql.indexOf('e\u0301🦆');
    const from = next ? begin : begin + 4;
    const middle = begin + 2;
    const end = next ? begin + 4 : begin;
    p.go(101, from - rowStart(sql, 101) + 1);
    p.invoke(position(middle, shift ? from : middle));
    p.key(dispatch(binding)[0], position(end, shift ? from : end));
  } else {
    p.go(101, 9);
    if (motion === 'cancelSelection' || motion === 'editor.action.showContextMenu') {
      p.key('shift+Right shift+Right', position(start + 2, start));
      if (motion === 'cancelSelection') p.invoke(position(start + 2));
      else {
        // The menu covers the editor. Its text and selection return with Escape.
        let before;
        p.invoke((e, previous) => {
          before = previous;
          check(
            ['Cut', 'Copy', 'Paste', 'Undo'].every((s) => present(e, s)),
            'Editor context menu incomplete',
          );
        }, null);
        p.key(
          'Escape',
          (e) => {
            inside(e);
            samePosition(e, before);
            check(!present(e, 'Cut'), 'Editor context menu stayed open');
          },
          {},
          () => before.editor.text,
        );
      }
    } else if (motion === 'editor.action.selectAll') {
      p.go(27);
      p.named('Fold', position(at(sql, 27)));
      p.key('Down', position(at(sql, 29)));
      p.go(101, 9);
      p.invoke(position(sql.length, 0));
    } else if (motion === 'cursorHome') {
      p.invoke((e) => target(e, at(sql, 101, 5)));
      p.key(dispatch(binding)[0], (e) => target(e, at(sql, 101)));
    } else if (motion === 'cursorEnd') {
      p.invoke((e) => target(e, at(sql, 102) - 1));
      if (!shift) {
        p.go(10, 9);
        // The beginning of the next visual row is the previous row's End.
        p.key('Down Home');
        const wrap = p.steps.length - 1;
        p.go(10, 9);
        p.key('End', (e, _, events) => {
          const edge = events[wrap].editor.caret;
          check(edge > at(sql, 10, 9) && edge < at(sql, 11) - 1, 'The long line did not wrap');
          caret(e, edge);
        });
        p.key('End', position(at(sql, 11) - 1));
      }
    } else if (motion.startsWith('scroll')) {
      const down = motion.endsWith('Down');
      const byPage = motion.includes('Page');
      const click = { op: 'point', x: 93, y: 10 };
      const top = p.act(click, inside);
      p.invoke(samePosition);
      p.act(click, (e, prev, events) => {
        check(
          rowOf(e) === rowOf(events[top]) + (down ? 1 : -1) * (byPage ? pageStep(prev) : 1),
          'Viewport moved by the wrong number of rows',
        );
      });
      if (byPage) {
        p.key(down ? 'ctrl+End' : 'ctrl+Home');
        p.key(dispatch(binding)[0] + ' ' + dispatch(binding)[0], samePosition);
        // The SQL editor sets scrollBeyondLastLine=false. A click on the
        // first visible row must still have a full page below it.
        p.act(click, (e) =>
          check(
            rowOf(e) === (down ? 201 - page(e) : 1),
            'Page scroll did not clamp to a full viewport at the document edge',
          ),
        );
      }
    } else {
      p.invoke((e, prev) => {
        const by = motion.includes('Page') ? pageStep(prev) : 1;
        const row = 101 + (motion.endsWith('Up') ? -by : by);
        const end =
          motion === 'cursorTop' ? 0 : motion === 'cursorBottom' ? sql.length : at(sql, row, 9);
        target(e, end);
      });
    }
  }
  p.intact();
  return p.finish();
}

function quick(binding) {
  const action = binding.command.slice('quickInput.'.length);
  const sql = 'SELECT 1;\nSELECT 2;\nSELECT 3;\nCREATE TABLE other(id INT);';
  const p = new Procedure(binding, sql);
  p.key('ctrl+Home', position(0));
  if (action === 'acceptInBackground') {
    const highlight = (e) => {
      field(e, outlineField, '');
      check(
        shows(e, 'SELECT', '2 of 4') && pick(e, 'SELECT (2)'),
        'Second statement is not the focused outline entry',
      );
    };
    p.key('ctrl+shift+o Down', (e) => {
      highlight(e);
      check(shows(e, 'Ln 1, Col 1'), 'Preview moved before acceptance');
    });
    p.invoke((e) => {
      highlight(e);
      check(shows(e, 'Ln 2, Col 1'), 'Outline kept the old insertion point');
    });
    p.key('Escape', (e) => {
      inside(e);
      caret(e, at(sql, 2));
    });
  } else {
    const checks = {
      first: [1, 'Find'],
      last: [76, 'Disable lint rule', 'Problems'],
      next: [8, 'Add selection to next find match'],
      previous: [6, 'Find previous'],
      pageNext: [10, 'Select all occurrences of find match'],
      pagePrevious: [4, 'Replace'],
      nextSeparator: [11, 'Format SQL', 'Editing'],
      previousSeparator: [1, 'Find'],
      nextSeparatorWithQuickAccessFallback: [11, 'Format SQL', 'Editing'],
      previousSeparatorWithQuickAccessFallback: [1, 'Find'],
    };
    const choice =
      (n, label, group = 'Find') =>
      (e) => {
        field(e, commandsField, '');
        check(
          shows(e, n + ' of 76', group) &&
            pick(e, label) &&
            present(e, label) &&
            e.selected.filter((s) => s.includes('    ')).length === 1,
          'Expected visible selected command ' + label + ' at position ' + n + ' in ' + group,
        );
        caret(e, 0);
      };
    p.key('F1', choice(1, 'Find'));
    p.key('Down Down Down Down Down Down', choice(7, 'Go to match'));
    p.invoke(choice(...checks[action]));
    if (action.endsWith('WithQuickAccessFallback')) {
      const next = action.startsWith('next');
      p.key(next ? 'ctrl+End' : 'ctrl+Home', choice(...checks[next ? 'last' : 'first']));
      p.key(
        dispatch(binding)[0],
        next ? choice(1, 'Find') : choice(67, 'Go to next problem', 'Problems'),
      );
    }
    p.key('Escape', (e) => {
      inside(e);
      caret(e, 0);
      check(!e.fields[commandsField], 'Picker remained open');
    });
  }
  p.intact();
  return p.finish();
}

function pair(binding) {
  const sql = "SELECT (1 + (2+3)), '('; -- )";
  const p = new Procedure(binding, sql);
  const open = sql.indexOf('('),
    close = sql.indexOf('))') + 1;
  const select = binding.command.endsWith('selectToBracket');
  p.go(1, open + 1);
  p.invoke(position(close, select ? open + 1 : close), undefined, { name: 'Select to bracket' });
  p.intact();
  return p.finish();
}

function edit(binding) {
  const cmd = binding.command;
  const remove = cmd.endsWith('.removeCommentLine');
  const first = "    SELECT (1 + (2+3)), '--';";
  const second = "        SELECT 'literal -- and café';";
  const prefix = (s) => s.replace(/^(\s*)/, '$1-- ');
  const plain = [first, second].join('\n');
  const commented = [first, second].map(prefix).join('\n');
  const sql = longSql({
    102: remove ? prefix(first) : first,
    103: remove ? prefix(second) : second,
  });
  const p = new Procedure(binding, sql);
  if (cmd === 'undo' || cmd === 'redo') {
    const start = at(sql, 101, 9);
    p.go(101, 9);
    p.key('shift+Right shift+Right', position(start + 2, start));
    const text = sql.slice(0, start) + 'batch_' + sql.slice(start + 2);
    const edited = position(start + 6),
      restored = position(start + 2, start);
    p.act({ op: 'type', text: 'batch_' }, edited, text);
    if (cmd === 'undo') {
      p.invoke(restored, sql);
      p.key('ctrl+y', edited, {}, text);
    } else {
      p.key('ctrl+z', restored, {}, sql);
      p.invoke(edited, text);
    }
    p.key('ctrl+z', restored, {}, sql);
    p.intact();
    return p.finish();
  }

  if (cmd === 'deleteLeft' || cmd === 'deleteRight') {
    const i = sql.indexOf('e\u0301🦆');
    p.go(101, i - rowStart(sql, 101) + (cmd === 'deleteLeft' ? 3 : 1));
    p.invoke(position(i), sql.slice(0, i) + sql.slice(i + 2));
  } else if (cmd.endsWith('removeBrackets')) {
    const open = sql.indexOf('(1 +'),
      close = sql.indexOf('))') + 1;
    p.go(102, open - rowStart(sql, 102) + 1);
    p.invoke(
      position(open),
      sql.slice(0, open) + sql.slice(open + 1, close) + sql.slice(close + 1),
    );
  } else {
    const start = at(sql, 102),
      stop = at(sql, 104) - 1;
    p.go(102);
    p.key('shift+Down shift+End', position(stop, start));
    const block = cmd.endsWith('blockComment');
    const output = block
      ? '/* ' + plain + ' */'
      : cmd === 'outdent'
        ? [first, second].map((s) => s.slice(4)).join('\n')
        : cmd === 'tab'
          ? [first, second].map((s) => '    ' + s).join('\n')
          : remove
            ? plain
            : commented;
    const padding = block ? 3 : 0;
    p.invoke(
      position(start + output.length - padding, start + padding),
      sql.slice(0, start) + output + sql.slice(stop),
    );
  }
  p.undoRedo();
  if (cmd.endsWith('blockComment') || cmd.endsWith('.commentLine')) {
    p.key(dispatch(binding).join(' '), position(at(sql, 104) - 1, at(sql, 102)), {}, sql);
  }
  return p.finish();
}

function replaced(sql, ranges, text) {
  return [...ranges]
    .sort(([a], [b]) => b - a)
    .reduce((s, [a, b = a]) => s.slice(0, a) + text + s.slice(b), sql);
}

function multi(binding) {
  const cmd = binding.command.replace('editor.action.', '');
  const long = cmd === 'selectHighlights' || cmd === 'changeAll';
  const sql = [
    'SELECT sales FROM a;',
    'SELECT sales, tax FROM b;',
    'SELECT 4 FROM c;' + (long ? ' -- ' + 'wrapped '.repeat(180) : ''),
    'SELECT sales FROM incoming;',
  ].join('\n');
  const p = new Procedure(binding, sql);
  const hits = [...sql.matchAll(/sales/g)].map((m) => [m.index, m.index + 5]);
  const select = ([start, end]) => position(end, start);
  const insertion = (line) => [at(sql, line, 8)];
  let targets;
  p.go(2, 8);
  if (cmd === 'insertCursorAtEndOfEachLineSelected') {
    p.key('ctrl+a', position(sql.length, 0));
    targets = sql.split('\n').map((line, i) => [at(sql, i + 1) + line.length]);
    p.invoke(position(targets[0][0]));
  } else if (cmd === 'addCursorsToTop' || cmd === 'addCursorsToBottom') {
    const up = cmd.endsWith('Top');
    targets = (up ? [1, 2] : [2, 3, 4]).map(insertion);
    p.invoke(position(at(sql, 2, 8)), undefined, {
      name: up ? 'Add cursors to top' : 'Add cursors to bottom',
    });
  } else if (cmd === 'insertCursorAbove' || cmd === 'insertCursorBelow') {
    const line = cmd === 'insertCursorAbove' ? 1 : 3;
    targets = [2, line].map(insertion);
    p.invoke(position(at(sql, 2, 8)));
  } else {
    // Monaco appends new matches to the selection list. The first entry
    // remains primary until an explicit focus command rotates that list.
    const primary = select(hits[1]);
    const originalWith = (n) => (e) => {
      inside(e);
      primary(e);
      selectionCount(e, n);
    };
    p.key(wordSelection, primary);
    if (cmd === 'addSelectionToNextFindMatch' || cmd === 'addSelectionToPreviousFindMatch') {
      const next = cmd === 'addSelectionToNextFindMatch' ? 2 : 0;
      targets = [hits[1], hits[next]];
      p.invoke(primary, undefined, { name: 'Add selection to previous find match' });
    } else if (cmd === 'changeAll' || cmd === 'selectHighlights') {
      targets = hits;
      p.invoke(primary);
    } else if (cmd === 'focusNextCursor' || cmd === 'focusPreviousCursor') {
      p.key('ctrl+d ctrl+d', originalWith(3));
      const next = cmd === 'focusNextCursor';
      targets = hits;
      p.invoke(select(hits[next ? 2 : 0]), undefined, {
        name: next ? 'Focus next cursor' : 'Focus previous cursor',
      });
    } else {
      const backward = cmd === 'moveSelectionToPreviousFindMatch';
      if (backward) p.named('Add selection to previous find match', originalWith(2));
      else p.key('ctrl+d', originalWith(2));
      if (cmd === 'removeSecondaryCursors') {
        targets = [hits[1]];
        p.invoke(primary);
      } else {
        targets = [hits[1], hits[backward ? 2 : 0]];
        p.invoke(primary, undefined, { name: 'Move selection to previous match' });
      }
    }
  }
  p.replaceAndUndo(() => targets);
  if (cmd.startsWith('moveSelectionTo')) {
    // Also exercise the command without a secondary range. The remaining
    // primary itself must move in the requested direction.
    p.key('Escape', select(hits[1]));
    const next = cmd === 'moveSelectionToNextFindMatch';
    const target = hits[next ? 2 : 0];
    if (next) p.key(dispatch(binding).join(' '), select(target));
    else p.named('Move selection to previous match', select(target));
    p.replaceAndUndo(() => [target]);
  }
  p.intact();
  return p.finish();
}

function format(binding) {
  const first = "select 'a;🦆',1+2 as x;",
    second = '\nselect 2 as untouched;';
  const formatted = "SELECT\n  'a;🦆',\n  1 + 2 AS x;";
  const p = new Procedure(binding, first + second);
  p.key('ctrl+Home shift+End', position(first.length, 0));
  const checkFormat = (e) => {
    caret(e, formatted.length, 0);
    check(shows(e, 'Selection formatted'), 'No selected format acknowledgement');
  };
  p.invoke(checkFormat, formatted + second);
  p.key(dispatch(binding)[0], checkFormat);
  p.key('ctrl+z', position(first.length, 0), {}, p.sql);
  p.key('ctrl+y', position(formatted.length, 0), {}, formatted + second);
  return p.finish();
}

function run(binding) {
  const sql = 'SELECT 11 AS n; SELECT 22 AS n;';
  const p = new Procedure(binding, sql);
  const current = binding.command === 'pondpilot.runCurrent';
  const verify =
    (value, ...revisions) =>
    (e, prev) => {
      inside(e);
      samePosition(e, prev);
      const tab = active(e);
      check(
        tab.recent !== active(prev).recent &&
          tab.sql === sha256(revisions.at(-1) ?? sql) &&
          equal(tab.headers, ['n']) &&
          equal(tab.rows, [[String(value)]]) &&
          equal(
            tab.versions.map(([, digest]) => digest),
            [initial, sql, ...revisions].map(sha256),
          ) &&
          shows(
            e,
            'n',
            String(value),
            'Result grid. 1 row. 1 column. Use arrow keys to select a cell.',
          ),
        'Wrong executed statement, persisted run or visible result',
      );
    };
  p.key('ctrl+Home Right Right', position(2));
  p.invoke(verify(current ? 11 : 22), undefined, { execution: true });
  if (current) {
    p.act({ op: 'focus', field: 'SQL editor' }, inside);
    p.go(1, sql.lastIndexOf('SELECT') + 1);
    p.key('shift+End', position(sql.length, sql.lastIndexOf('SELECT')));
    p.key(dispatch(binding)[0], verify(22), { execution: true });
  }
  // The value 22 alone would also be produced by an implementation which
  // blindly ran the last statement. A commented selection and a dependent
  // TEMP read distinguish selection, current statement, and whole script.
  const probe = current
    ? '-- SELECT 37 AS n\nSELECT 99 AS n;'
    : 'CREATE TEMP TABLE binding_once AS SELECT 13 AS n; SELECT n + 24 AS n FROM binding_once;';
  p.key('ctrl+a', position(sql.length, 0));
  p.act({ op: 'type', text: probe }, position(probe.length), probe);
  if (current) p.key('ctrl+Home Right Right Right shift+End', position(probe.indexOf('\n'), 3));
  else p.key('ctrl+Home', position(0));
  p.key(dispatch(binding)[0], verify(37, probe), { execution: true, frame: 'mode.png' });
  p.key('ctrl+z', position(sql.length, 0), {}, sql);
  if (current) {
    p.go(1, sql.lastIndexOf('SELECT') + 1);
    p.key('shift+End', position(sql.length, sql.lastIndexOf('SELECT')));
  } else p.key('ctrl+Home Right Right', position(2));
  p.key(dispatch(binding)[0], verify(22, probe, sql), { execution: true });
  return p.finish();
}

function font(binding) {
  const p = new Procedure(binding, longSql());
  p.go(101, 9);
  const point = { op: 'point', x: 96, y: 10 };
  const before = p.act(point, inside);
  const grow = binding.command === 'pondpilot.zoomIn';
  const size = (points) => (e, prev, events) => {
    const old = events[before];
    samePosition(e, prev);
    const prefs = old.saved.prefs;
    check(
      prefs.font_size === 14 &&
        equal({ ...e.saved.prefs, font_size: 14 }, prefs) &&
        e.editor.rect[3] === page(old) * (points + 8) &&
        equal(e.editor.rect.slice(0, 3), old.editor.rect.slice(0, 3)) &&
        old.search?.[2] > 0 &&
        equal(e.search, old.search),
      'Wrong font scale, viewport or non-editor geometry',
    );
  };
  const zoom = dispatch(binding)[0];
  p.invoke(size(grow ? 15 : 13), undefined, { settle: 380 });
  if (!grow) {
    p.key(Array(5).fill(zoom).join(' '), size(8), { settle: 400 });
    p.key(zoom, size(8), { settle: 400 });
  }
  p.key('ctrl+0', size(14), { settle: 400 });
  p.act(point, (e, prev, events) => samePosition(e, events[before]));
  p.intact();
  return p.finish();
}

function column(binding) {
  const sql = longSql({
    99: '    SELECT x;',
    100: '    SELECT yy;',
    101: '    SELECT zzz;',
    102: '    SELECT wwww;',
  });
  const p = new Procedure(binding, sql);
  const cmd = binding.command;
  const start = at(sql, 101, 9);
  const down = !cmd.endsWith('Up');
  const horizontal = cmd.endsWith('Left') || cmd.endsWith('Right');
  const step = cmd.endsWith('Left') ? -1 : 1;
  p.go(101, 9);
  p.named('Toggle column selection', (e) => {
    inside(e);
    caret(e, start);
    check(shows(e, 'Column selection    Ln 101, Col 9'), 'Column mode is off');
  });
  const lastRow = (e) => 101 + (down ? 1 : -1) * (cmd.includes('Page') ? pageStep(e) : 1);
  const rectangle = (e, width) => {
    // The origin is the first selected row even when growing upwards.
    caret(e, start + width, start);
    selectionCount(e, Math.abs(lastRow(e) - 101) + 1);
  };
  if (horizontal) p.key('shift+Down', (e) => rectangle(e, 0));
  p.invoke((e) => rectangle(e, horizontal ? step : 0));
  if (!horizontal) p.key('shift+Right', (e) => rectangle(e, 1));
  const ready = p.steps.length - 1;
  p.replaceAndUndo((events) => {
    const last = lastRow(events[ready]);
    return Array.from({ length: Math.abs(last - 101) + 1 }, (_, i) => {
      const first = at(sql, Math.min(last, 101) + i, 9) + Math.min(0, step);
      return [first, first + 1];
    });
  });
  p.intact();
  return p.finish();
}

const searchSql = 'sales, SALES, Sales, sales_total.\nsales, region, month.\nsales.';
const sales = [...searchSql.matchAll(/sales/gi)].map((m) => [m.index, m.index + 5]);
const wordSelection = 'shift+Right shift+Right shift+Right shift+Right shift+Right';
const matchAt =
  (i, total = sales.length, ordinal = i + 1) =>
  (e) => {
    searchCaret(e, sales[i][1], sales[i][0]);
    check(
      shows(e, ordinal + ' of ' + total),
      'Expected match ' + ordinal + ' of ' + total + ' with selected SQL',
    );
  };
const findField = (value) => (e) => field(e, 'Find', value);
const closeFind = (e, prior) => {
  inside(e);
  check(!e.fields.Find && !e.fields['Replace with'], 'Find or replace field stayed open');
  if (prior) {
    if (prior.editor.focused) samePosition(e, prior);
    else {
      // The Find fixtures are ASCII, so saved byte indices equal offsets.
      const [end, anchor] = active(prior).cursor;
      caret(e, end, anchor);
    }
  }
};

function history(p) {
  p.key('ctrl+Home ctrl+f', findField('sales'), { waitFocus: 'Find' });
  for (const term of ['region', 'month']) {
    const start = searchSql.indexOf(term);
    p.act({ op: 'paste', field: 'Find', text: term, settle: 560 }, (e) => {
      searchCaret(e, start + term.length, start);
      check(shows(e, '1 of 1'), 'Expected a single ' + term + ' match');
    });
  }
}

function scope(p) {
  p.key('Escape ctrl+Home shift+Down shift+End', position(at(searchSql, 3) - 1, 0));
  p.key(
    'ctrl+f',
    (e) => {
      field(e, 'Find', 'month');
      check(shows(e, 'Selection'), 'Missing search scope control');
    },
    { waitFocus: 'Find' },
  );
  p.paste('Find', 'sales', matchAt(0));
}

function find(binding) {
  const cmd = binding.command.replace('editor.action.', '');
  const p = new Procedure(binding, searchSql);
  history(p);
  if (cmd === 'editor.actions.findWithArgs') {
    // F1 invokes Monaco's argument-capable action without a new payload.
    // Seed all three flags first so resetting any one changes the match set.
    p.key('Escape ctrl+Home ctrl+f', findField('sales'), { waitFocus: 'Find' });
    p.key('alt+c alt+w alt+r');
    p.paste('Find', '(sales)', matchAt(0, 3));
    p.key('Escape ctrl+Home ' + wordSelection, position(5, 0));
    p.invoke(
      (e) => {
        field(e, 'Find', '(sales)');
        matchAt(0, 3)(e);
      },
      undefined,
      { name: 'Find with arguments' },
    );
    p.key('shift+F3', matchAt(5, 3, 3));
    p.key('shift+F3', matchAt(4, 3, 2));
    p.key('shift+F3', matchAt(0, 3));
    p.key('Escape', (e) => {
      closeFind(e);
      caret(e, 5, 0);
    });
  } else if (cmd.startsWith('history.')) {
    const next = cmd === 'history.showNext';
    const recall = (term) => (e) => {
      field(e, 'Find', term);
      const start = p.sql.indexOf(term);
      searchCaret(e, start + term.length, start);
      check(shows(e, '1 of 1'), 'Recalled search did not select its match');
    };
    if (next) p.key('Up', recall('region'));
    p.invoke(recall(next ? 'month' : 'region'));
    p.key('Escape', closeFind);
  } else if (
    ['actions.find', 'actions.findWithSelection', 'startFindReplaceAction'].includes(cmd) ||
    cmd.includes('SelectionMatchFindAction')
  ) {
    p.key('Escape ctrl+Home ' + wordSelection, position(5, 0));
    if (cmd.includes('SelectionMatchFindAction')) {
      const next = cmd.startsWith('next');
      const found = (index, total, ordinal) => (e) => {
        inside(e);
        check(
          e.fields.Find?.text === 'sales' && e.fields.Find.focused === false,
          'Selection search did not seed the visible Find field and keep editor focus',
        );
        matchAt(index, total, ordinal)(e);
      };
      p.invoke(found(next ? 1 : 5, 6));
      p.key('Escape', closeFind);
      // The selection is the needle. The existing Match Case flag still
      // controls which occurrences count, including prefix matches.
      p.key('ctrl+Home ' + wordSelection + ' ctrl+f', findField('sales'), { waitFocus: 'Find' });
      p.key('alt+c', matchAt(0, 4));
      if (!next) p.key('F3', matchAt(3, 4, 2));
      p.key('Escape', closeFind);
      p.key(dispatch(binding)[0], found(next ? 3 : 0, 4, next ? 2 : 1));
      p.key('Escape', closeFind);
    } else {
      p.invoke(
        (e) => {
          matchAt(0)(e);
          check(e.fields.Find?.text === 'sales', 'Selection did not seed the search');
          if (cmd === 'actions.findWithSelection') inside(e);
          else if (cmd === 'startFindReplaceAction') field(e, 'Replace with', '');
          else field(e, 'Find', 'sales');
        },
        undefined,
        { name: 'Find with selection' },
      );
      p.key('Escape', closeFind);
    }
  } else {
    scope(p);
    if (cmd === 'closeFindWidget') {
      p.key('F3', matchAt(1));
      p.invoke((e) => {
        closeFind(e);
        caret(e, sales[1][1], sales[1][0]);
      });
    } else if (cmd === 'goToMatchFindAction') {
      p.act({ op: 'focus', field: 'SQL editor' }, inside);
      const input = 'Match number (negative from end)';
      p.invoke((e) => field(e, input), undefined, { name: 'Go to match' });
      p.paste(input, '20');
      p.key('Return', (e) => {
        caret(e, 5, 0);
        check(shows(e, 'Enter a match from 1 to 6'), 'Out-of-range find was not rejected');
      });
      p.act({ op: 'focus', field: input });
      p.paste(input, '4');
      p.key('Return', matchAt(3));
      p.key('Escape', closeFind);
    } else if (cmd === 'selectAllMatches') {
      p.key('alt+l', matchAt(0, 5));
      p.key('F3', matchAt(1, 5));
      p.invoke((e) => {
        inside(e);
        check(
          e.fields.Find?.text === 'sales' &&
            e.fields.Find.focused === false &&
            shows(e, '5 selections'),
          'Expected visible Find and all five scoped selections',
        );
        caret(e, sales[1][1], sales[1][0]);
      });
      p.key('Escape', closeFind);
      p.replaceAndUndo(() => sales.slice(0, 5));
    } else if (cmd.startsWith('toggleFind')) {
      if (cmd === 'toggleFindRegex') {
        p.paste('Find', '(sales)', (e) =>
          check(shows(e, '0 matches'), 'Literal parentheses matched plain sales'),
        );
        p.invoke(matchAt(0));
        p.paste('Find', '(', (e) =>
          check(shows(e, 'Invalid expression'), 'Invalid pattern was accepted'),
        );
        p.key('alt+r', (e) =>
          check(
            !shows(e, 'Invalid expression') && shows(e, '0 matches'),
            'Invalid pattern error persisted in literal mode',
          ),
        );
      } else {
        const [count, next] = cmd === 'toggleFindCaseSensitive' ? [4, 3] : [5, 1];
        p.invoke(matchAt(0, count));
        p.key('F3', matchAt(next, count, 2));
        // The last scoped match is sales on line two for a selection,
        // and sales on line three in whole-word mode.
        p.key('shift+F3 shift+F3', matchAt(cmd === 'toggleFindInSelection' ? 4 : 5, count, count));
        p.key(dispatch(binding)[0], matchAt(cmd === 'toggleFindInSelection' ? 4 : 5));
      }
      p.key('Escape', closeFind);
    } else {
      const forward = cmd === 'nextMatchFindAction';
      if (forward) p.key('shift+F3', matchAt(5));
      p.invoke(matchAt(forward ? 0 : 5));
      p.key(dispatch(binding)[0], matchAt(forward ? 1 : 4));
      p.key('Escape', closeFind);
    }
  }
  p.intact();
  return p.finish();
}

function replace(binding) {
  const p = new Procedure(binding, searchSql);
  history(p);
  scope(p);
  p.key('alt+l alt+r', matchAt(0, 5));
  p.paste('Find', '(sales)', matchAt(0, 5));
  p.key('ctrl+h', (e) => field(e, 'Replace with', ''), { waitFocus: 'Replace with' });
  p.paste('Replace with', 'region_$1', matchAt(0, 5));
  const single = binding.command === 'editor.action.replaceOne';
  const preserve = binding.command === 'togglePreserveCase';
  const prefix = (text, keep) =>
    keep && text === 'SALES' ? 'REGION_' : keep && text === 'Sales' ? 'Region_' : 'region_';
  const expected = (keep) => {
    const selected = searchSql.slice(0, at(searchSql, 3));
    return (
      selected.replace(single ? /sales/ : /sales/gi, (s) => prefix(s, keep) + s) +
      searchSql.slice(at(searchSql, 3))
    );
  };
  const changed = (e) => {
    field(e, 'Replace with', 'region_$1');
    if (single) {
      const next = expected(false).indexOf('SALES');
      searchCaret(e, next + 5, next);
      check(shows(e, '2 of 5'), 'Replacement did not advance to the next scoped match');
    } else {
      searchCaret(e, sales[4][1] + 5 * 'region_'.length);
    }
  };
  if (preserve) {
    p.invoke((e) => {
      field(e, 'Replace with', 'region_$1');
      matchAt(0, 5)(e);
    });
    p.key('ctrl+alt+Return', changed, {}, expected(true));
  } else p.invoke(changed, expected(false));
  p.key('Escape', closeFind);
  p.key('ctrl+z', position(5, 0), {}, p.sql);
  if (preserve) {
    // Keep the same regex and scope on a fresh selection, disable Preserve
    // Case, and require literal prefixes for uppercase and titlecase text.
    p.key('ctrl+Home shift+Down shift+End ctrl+f', findField('(sales)'), { waitFocus: 'Find' });
    p.key('alt+l ctrl+h', (e) => field(e, 'Replace with', 'region_$1'));
    p.key('alt+p ctrl+alt+Return', changed, {}, expected(false));
    p.key('Escape', closeFind);
    p.key('ctrl+z', position(5, 0), {}, p.sql);
  }
  p.key(
    'ctrl+y',
    (e, _, events) => {
      const edited = events
        .slice(0, -2)
        .find(
          (x) => x.editor?.text === expected(false) && x.command.op === 'keys' && x.editor.focused,
        );
      check(edited, 'Missing initial replacement observation');
      samePosition(e, edited);
    },
    {},
    expected(false),
  );
  return p.finish();
}

function signature(binding) {
  const cmd = binding.command;
  const alt = binding.shortcut.startsWith('Alt+');
  const query = 'SELECT substr(name, 2, 3)';
  const sql = alt ? query : [query, query, query].join(';\n');
  const p = new Procedure(binding, sql);
  const column = query.indexOf('2') + 1;
  const line = alt ? 1 : 2;
  // The web provider exposes one keyboard signature. Native also presents
  // DuckDB overloads via buttons, which must not steal the guarded arrows.
  const hint = (e, third = false) => {
    const index = third ? 2 : 1;
    const name = third
      ? 'substr(string, start, length)\n(VARCHAR, BIGINT, BIGINT) → VARCHAR\nArgument 3    length'
      : 'substr(string, start)\n(VARCHAR, BIGINT) → VARCHAR\nArgument 2    start';
    const cards = Object.keys(e.cards).filter((s) => s.startsWith('substr('));
    return (
      cards.length === 1 &&
      cards[0].startsWith(name + '\nExtracts substring starting from character') &&
      cards[0].endsWith('\nOverload ' + index + ' of 2') &&
      shows(e, cards[0], index + '/2', 'Next overload', 'Previous overload')
    );
  };
  const show = (e) => {
    inside(e);
    caret(e, at(sql, line, column));
    check(hint(e), 'Missing substr signature or active start parameter');
  };
  const closed = (e, offset = 0) => {
    inside(e);
    caret(e, at(sql, line, column + offset));
    check(
      !e.view.some(
        (s) => s.startsWith('substr(') || s === 'Next overload' || s === 'Previous overload',
      ),
      'Signature did not dismiss',
    );
  };
  p.go(line, column);
  if (cmd === 'editor.action.triggerParameterHints') {
    p.invoke(show);
    p.key('Right Right Right', (e) => {
      caret(e, at(sql, line, column + 3));
      check(hint(e, true), 'Signature failed to advance to the third argument');
    });
    p.key('Escape', (e) => closed(e, 3));
  } else {
    p.key('ctrl+shift+space', show);
    if (cmd === 'closeParameterHints') p.invoke((e) => closed(e));
    else {
      const down = cmd === 'showNextParameterHint';
      p.invoke((e) => {
        if (alt) show(e);
        else {
          inside(e);
          caret(e, at(sql, line + (down ? 1 : -1), column));
          check(hint(e), 'Arrow movement changed the overload or argument');
        }
      });
      if (!alt) p.key(down ? 'Up' : 'Down', show);
      p.key('Escape', (e) => closed(e));
    }
  }
  p.intact();
  return p.finish();
}

const refsSql = [
  'WITH item AS (',
  '    SELECT 71 AS n',
  ')',
  "SELECT item.n, 'item' AS literal,",
  '    (WITH item AS (SELECT 99 AS n) SELECT n FROM item) AS other',
  'FROM item;',
].join('\n');
const references = [
  [1, 6],
  [4, 8],
  [6, 6],
];
const refAt = (i) => at(refsSql, ...references[i]);
const origin = refAt(1) + 1;
const refLabel = (i) => 'Ln ' + references[i][0] + ', Col ' + references[i][1];
const refList =
  (i, preview = false, region = i) =>
  (e) => {
    caret(e, origin);
    const rows = e.view.filter((s) => /^Ln \d+, Col \d+$/.test(s) && s !== 'Ln 4, Col 9');
    check(
      rows.length === 3 &&
        references.every((_, n) => rows.includes(refLabel(n))) &&
        shows(
          e,
          'References',
          'Reference preview',
          'Dismiss references',
          i + 1 + ' of 3',
          preview ? 'Focus list' : 'Focus preview',
        ) &&
        equal(
          e.selected.filter((s) => rows.includes(s)),
          [refLabel(i)],
        ),
      'Wrong scoped reference, count or preview focus at ' + refLabel(i),
    );
    // The rendered three-line window shows either the definition, the middle
    // scope (with the shadow), or the last use. A highlighted list row alone
    // cannot establish that the corresponding SQL scrolled into view.
    check(
      shows(e, 'item', 'SELECT') &&
        shows(e, '71') === (region === 0) &&
        shows(e, '99') === (region !== 0) &&
        shows(e, "'item'") === (region !== 0) &&
        shows(e, ';') === (region === 2),
      'Reference preview shows the wrong SQL around ' + refLabel(region),
    );
  };
const opened = (i) => (e) => {
  inside(e);
  caret(e, refAt(i) + 4, refAt(i));
  check(
    !shows(e, 'Dismiss references') && !shows(e, 'Reference preview'),
    'Reference list stayed open after navigation',
  );
};
const closedRefs = (e) => {
  inside(e);
  caret(e, origin);
  check(
    !shows(e, 'Dismiss references') && !shows(e, 'Reference preview'),
    'Reference list stayed open',
  );
};

function reference(binding) {
  const cmd = binding.command.replace('editor.action.', '');
  const p = new Procedure(binding, refsSql);
  p.go(4, 9);
  if (['revealDefinition', 'revealDefinitionAside', 'goToImplementation'].includes(cmd)) {
    // Standalone SQL supplies a single model URI. A side request resolves
    // to the same model, without duplicating the script or touching Witness.
    p.invoke(opened(0));
    if (cmd === 'goToImplementation') {
      // Ctrl+F12 has a definition fallback. Its implementation-only peek
      // counterpart must still be unavailable on the very same identifier.
      p.go(4, 9);
      p.key('ctrl+shift+F12', (e) => {
        closedRefs(e);
        check(
          !e.view.some((s) => s.includes('SELECT 71 AS n')),
          'Unexpected SQL implementation preview',
        );
      });
    }
  } else if (cmd === 'peekImplementation') {
    p.invoke((e) => {
      closedRefs(e);
      check(!e.view.some((s) => s.includes('SELECT 71 AS n')), 'Unexpected implementation preview');
    });
  } else if (cmd === 'peekDefinition' || cmd === 'showDefinitionPreviewHover') {
    p.invoke(
      (e) => {
        closedRefs(e);
        check(
          e.view.some(
            (s) => s.startsWith('item AS (\n    SELECT 71 AS n') && !s.includes('99 AS n'),
          ),
          'Preview resolved a shadow, a literal or the wrong SQL span',
        );
      },
      undefined,
      { name: 'Show definition preview hover' },
    );
    p.key('Escape', (e) => {
      closedRefs(e);
      check(!e.view.some((s) => s.startsWith('item AS (')), 'Definition preview still visible');
    });
  } else if (cmd === 'goToReferences') {
    p.invoke(refList(1));
    p.key('Down Return', opened(2));
  } else {
    p.key('shift+F12', refList(1), { wait: 'Dismiss references' });
    if (cmd === 'closeReferenceSearch') {
      p.key('Down', refList(2));
      if (binding.when.includes('inReferenceSearchEditor')) p.key('Tab', refList(2, true));
      p.invoke(closedRefs);
    } else if (cmd === 'togglePeekWidgetFocus') {
      p.invoke(refList(1, true));
      p.key('Down', refList(1, true, 2));
      p.key(dispatch(binding).join(' '), refList(1, false, 2));
      p.key('Down', refList(2));
      p.key('Escape', closedRefs);
    } else if (cmd === 'goToNextReference' || cmd === 'goToPreviousReference') {
      const next = cmd === 'goToNextReference' ? 2 : 0;
      p.invoke(refList(next));
      p.key('Return', opened(next));
    } else if (cmd.startsWith('editor.gotoNextSymbolFromResult')) {
      p.key('Down Return', opened(2));
      if (cmd.endsWith('cancel')) {
        p.invoke(position(refAt(2) + 4));
        p.key('F12', opened(0));
      } else p.invoke(opened(0));
    } else {
      p.key('Down', refList(2));
      p.invoke(opened(2));
    }
  }
  p.intact();
  return p.finish();
}

// The SQL editor uses Monaco's textual word highlighter. Align the four
// whole words with two negative controls in the same monospace column.
// Its decoration is a full-height band, distinct from text, lint underlines
// and the active row. The first interior pixel row sits above the caret.
function checkWordBands(e, frames) {
  const [left, top] = e.editor.rect;
  const line = e.saved.prefs.font_size + 8;
  check(page(e) >= 6 && line === 22, 'Word highlight fixture left the viewport');
  const image = imageOf(e, frames);
  let expected;
  for (let row = 0; row < 6; row++) {
    const pixels = crop(image, left + 70, top + line * row + 1, 130, 1);
    const background = pixels.readUInt32BE(0);
    const ink = [];
    for (let x = 0; x < pixels.length; x += 4)
      if (pixels.readUInt32BE(x) !== background) ink.push(70 + x / 4);
    if (row < 4) {
      expected ??= ink;
      check(
        ink.length >= 31 &&
          ink.length <= 36 &&
          ink[0] >= 106 &&
          ink[0] <= 114 &&
          ink.at(-1) - ink[0] + 1 === ink.length &&
          equal(ink, expected),
        'Missing four-character word highlight on line ' + (row + 1),
      );
    } else check(!ink.length, 'Unexpected highlight on the substring or case variant');
  }
}

function occurrence(binding) {
  const sql = [
    'WITH   item AS (SELECT 1 AS n)',
    'SELECT item.n',
    'FROM   item',
    "WHERE 'item' <> '';",
    '--     item_count',
    '--     ITEM',
  ].join('\n');
  const p = new Procedure(binding, sql);
  p.go(2, 9);
  const highlight = 'Trigger symbol highlight';
  const verify =
    (row, column = 8) =>
    (e, _, events, frames) => {
      inside(e);
      caret(e, at(sql, row, column));
      if (e.command.frame) checkWordBands(e, frames);
    };
  const trigger = binding.command.endsWith('trigger');
  const forward = !binding.command.endsWith('prev');
  if (trigger) p.invoke(verify(2, 9), undefined, { name: highlight });
  else p.named(highlight, verify(2, 9));
  const path = forward ? [3, 4, 1, 2] : [1, 4, 3, 2];
  for (const [i, row] of path.entries()) {
    if (!i && !trigger) p.invoke(verify(row));
    else p.key(forward ? 'F7' : 'shift+F7', verify(row), i === 3 ? { frame: 'wrapped.png' } : {});
  }
  p.intact();
  return p.finish();
}

const foldedSql = [
  'SELECT (',
  ...Array(6).fill('('),
  '42',
  ...Array(6).fill(')'),
  ');',
  'SELECT (',
  '7',
  ');',
  '-- #region dedicated',
  'SELECT 313;',
  'SELECT 314;',
  '-- #endregion',
  '/* block',
  'comment',
  '*/',
  'SELECT 20;',
  'SELECT 21;',
  'SELECT 22;',
  'SELECT 999;',
].join('\n');
const headers = [1, 16, 19, 23, 26];
const foldedEnd = {
  1: 15,
  2: 14,
  3: 13,
  4: 12,
  5: 11,
  6: 10,
  7: 9,
  16: 18,
  19: 22,
  23: 25,
  26: 28,
};

function fold(binding) {
  const p = new Procedure(binding, foldedSql);
  const cmd = binding.command.slice('editor.'.length);
  const home = (line) => position(at(p.sql, line));
  const walk = (collapsed) =>
    p.act({ op: 'walk' }, (e) => {
      const stops = [];
      for (let line = 1; line <= 29; line++) {
        stops.push(at(p.sql, line));
        if (collapsed.includes(line)) line = foldedEnd[line];
      }
      stops.push(p.sql.length);
      check(
        equal(e.positions, stops),
        'Expected visible fold headers ' +
          collapsed.join(',') +
          ' with offsets ' +
          stops +
          ' but reached ' +
          e.positions,
      );
      caret(e, p.sql.length);
    });
  const checkHeader = (line) => (e) => {
    inside(e);
    home(line)(e);
  };
  const manual = 'Create folding range from selection';
  const manualEnd = position(at(p.sql, 27) - 1);
  p.go(26);
  p.key('shift+Down shift+Down shift+End', position(at(p.sql, 29) - 1, at(p.sql, 26)));
  if (cmd === 'createFoldingRangeFromSelection') {
    p.invoke(manualEnd);
    walk([26]);
    p.go(26);
    p.named('Unfold', checkHeader(26));
    walk([]);
  } else {
    p.named(manual, manualEnd);
    p.key('Home Down', home(29));
    if (cmd === 'removeManualFoldingRanges') {
      p.invoke(checkHeader(29));
      p.go(26);
      p.named('Fold', checkHeader(26));
      p.go(16);
      p.named('Fold', checkHeader(16));
      walk([16]);
    } else {
      p.named('Unfold all', checkHeader(29));
      if (cmd.startsWith('goto')) {
        const [from, to, name] = {
          gotoNextFold: [2, 3, 'Go to next fold'],
          gotoPreviousFold: [3, 2, 'Go to previous fold'],
          gotoParentFold: [11, 5, 'Go to parent fold'],
        }[cmd];
        p.go(16);
        p.named('Fold', checkHeader(16));
        p.go(from);
        p.invoke(checkHeader(to), undefined, { name });
        walk([16]);
      } else if (cmd.startsWith('foldLevel')) {
        const level = Number(cmd.at(-1));
        p.key('ctrl+Home', home(1));
        p.invoke(checkHeader(1));
        walk(level === 1 ? headers : [level]);
        p.go(level);
        p.named('Unfold', checkHeader(level));
        walk(level === 1 ? headers.slice(1) : []);
      } else {
        const start = cmd.endsWith('Except') ? 16 : 1;
        if (cmd === 'unfoldAllMarkerRegions') {
          p.go(19);
          p.named('Fold', checkHeader(19));
          p.go(16);
          p.named('Fold', checkHeader(16));
        } else if (cmd.startsWith('unfold')) {
          p.key('ctrl+Home', home(1));
          p.named('Fold all', checkHeader(1));
          walk(headers);
        }
        p.go(start);
        p.invoke(checkHeader(start));
        const expected = {
          fold: [1],
          foldAll: headers,
          foldAllExcept: [1, 19, 23, 26],
          foldAllBlockComments: [23],
          foldAllMarkerRegions: [19],
          foldRecursively: [1],
          toggleFold: [1],
          toggleFoldRecursively: [1],
          unfold: [2, 16, 19, 23, 26],
          unfoldAll: [],
          unfoldAllExcept: [16],
          unfoldAllMarkerRegions: [16],
          unfoldRecursively: [16, 19, 23, 26],
        }[cmd];
        check(expected, 'Unknown fold gesture ' + cmd);
        walk(expected);
        if (cmd === 'fold' || cmd === 'foldRecursively' || cmd.startsWith('toggleFold')) {
          p.key('ctrl+Home', home(1));
          if (cmd.startsWith('toggleFold')) p.key(dispatch(binding).join(' '), checkHeader(1));
          else p.named('Unfold', checkHeader(1));
          walk(cmd === 'foldRecursively' ? [2] : []);
          if (cmd === 'toggleFoldRecursively') {
            // A plain toggle produces the same header-only first view.
            // Re-collapse and open just the parent to expose child state.
            p.key('ctrl+Home', home(1));
            p.key(dispatch(binding).join(' '), checkHeader(1));
            p.named('Unfold', checkHeader(1));
            walk([2]);
          }
        }
      }
    }
  }
  p.intact();
  return p.finish();
}

const issueModel = JSON.parse(read('native/tests/editor-cases.json')).find((f) => f.id === 'lint');
const fixes = JSON.parse(read('native/tests/editor-fixes.json')).filter((f) => f.filter === 'all');
const brokenSql = 'SELECT foo FROM (';
const issueText = [
  'Select targets should be on a new line unless there is only one select target.',
  "Expected single whitespace between comma ',' and naked identifier.",
  'Files must end with a single trailing newline.',
];
const marker = (i) => (e) => {
  const { span, code, severity } = issueModel.diagnostics[i];
  inside(e);
  caret(e, span.end, span.start);
  check(
    shows(e, code, severity.toUpperCase(), issueText[i], i + 1 + ' of 3', 'Disable rule') &&
      e.selected.includes('Binding.sql'),
    'Wrong problem, document, range, severity or description',
  );
};
const fixesClosed = (e) => {
  inside(e);
  check(
    !e.view.some((n) =>
      ['Quick fix', 'Dismiss quick fixes', 'Disable rule', 'INFO', 'ERROR'].includes(n),
    ),
    'Issue or fix panel remained open',
  );
};
// Auto Fix offers the two safe edits. Quick Fix adds Fix all.
const fixAt =
  (i, preview = false, count = 3) =>
  (e) => {
    inside(e);
    caret(e, 8);
    const issue = issueModel.diagnostics[i];
    const label = issue.code + '    ' + issueText[i];
    const patch = [
      'Ln 1, Col 7    " " → "\\n    "\nLn 1, Col 10    "" → "\\n    "\nLn 1, Col 11    " " → "\\n"',
      'Ln 1, Col 10    "" → " "',
    ][i];
    check(
      shows(
        e,
        'Quick fix',
        'Dismiss quick fixes',
        'Apply',
        i + 1 + ' of ' + count,
        preview ? 'Description' : 'Preview',
        preview ? patch : label,
      ),
      'Missing exact code action or patch for ' + issue.code,
    );
  };
const unsupportedSource = 'No SQL source actions are available here';
const unsupportedRefactor = 'No SQL refactorings are available here';
const unavailable = (message) => (e) => {
  fixesClosed(e);
  caret(e, 8);
  check(shows(e, message), 'Missing unavailable action message');
};
const lintProcedure = (b, sql = issueModel.sql, other = brokenSql) =>
  new Procedure(b, sql, { ...files, 'Witness.sql': other });

function problems(p) {
  const cmd = p.binding.command,
    back = cmd.includes('.prev');
  const across = cmd.endsWith('InFiles');
  const close = cmd === 'closeMarkersNavigation';
  const step = dispatch(p.binding)[0];
  p.key('ctrl+Home', position(0), { wait: '3 info' });
  if (close) {
    p.key('alt+F8', marker(0));
    p.invoke((e) => {
      fixesClosed(e);
      caret(e, 10, 0);
    });
  } else if (across) {
    p.key(back ? 'alt+F8' : 'alt+F8 alt+F8 alt+F8', marker(back ? 0 : 2));
    const visit = p.invoke(
      (e) => {
        inside(e);
        check(
          e.selected.includes('Witness.sql') &&
            active(e).name === 'Witness' &&
            shows(e, '1 error · 1 info', back ? '2 of 2' : '1 of 2'),
          'In-files navigation missed the second model',
        );
        if (back) {
          caret(e, brokenSql.length);
          check(
            shows(e, 'INFO', 'LINT_LT_012', issueText[2]),
            'Did not reach the last marker of the previous file',
          );
        } else {
          caret(e, brokenSql.length, 0);
          check(
            shows(
              e,
              'ERROR',
              'PARSE_ERROR',
              'Parse error: Parse error: sql parser error: Expected: identifier, found: EOF',
            ),
            'Did not reveal the exact parser diagnostic in the next file',
          );
        }
      },
      brokenSql,
      { wait: '1 error · 1 info', settle: 420 },
    );
    p.visits = new Set([visit]);
    p.key(back ? 'F8' : 'shift+F8', marker(back ? 0 : 2), { wait: '3 info', settle: 420 }, p.sql);
    p.key('Escape', fixesClosed);
  } else {
    p.key('alt+F8', marker(0));
    p.invoke(marker(back ? 2 : 1));
    p.key(step, marker(back ? 1 : 2));
    p.key(step, marker(0));
    p.key('Escape', fixesClosed);
  }
}

function lint(binding) {
  const cmd = binding.command;
  // Deliberately keep a second model busy long enough to observe an actual
  // in-flight cross-document navigation, followed by a successful retry.
  const cancel = cmd === 'editor.cancelOperation';
  const p = lintProcedure(
    binding,
    issueModel.sql,
    cancel ? brokenSql + ';\n' + 'SELECT a,b FROM t;\n'.repeat(6000) : brokenSql,
  );
  if (cancel) {
    p.key('ctrl+Home', position(0), { wait: '3 info' });
    p.key('alt+F8 alt+F8 alt+F8', marker(2));
    p.key('F8', (e) => {
      marker(2)(e);
      check(shows(e, 'Checking SQL…'), 'Failed to observe pending editor work before cancellation');
    });
    p.invoke(
      (e) => {
        fixesClosed(e);
        caret(e, p.sql.length);
        check(!shows(e, 'Checking SQL…'), 'Cancelled marker search is still active');
      },
      undefined,
      { settle: 800 },
    );
    p.key('ctrl+Home alt+F8', marker(0));
    p.key('Escape', fixesClosed);
  } else if (cmd.includes('.marker.') || cmd === 'closeMarkersNavigation') problems(p);
  else {
    p.go(1, 9);
    if (cmd === 'editor.action.sourceAction') {
      p.invoke(unavailable(unsupportedSource), undefined, { name: 'Source actions' });
      p.key('Escape', (e) => check(!shows(e, unsupportedSource), 'Message did not close'));
    } else if (cmd === 'leaveEditorMessage') {
      p.key('ctrl+shift+r', unavailable(unsupportedRefactor));
      p.invoke((e) => {
        fixesClosed(e);
        caret(e, 8);
        check(!shows(e, unsupportedRefactor), 'Refactor message did not dismiss');
      });
    } else {
      if (cmd === 'editor.action.quickFix') p.invoke(fixAt(0));
      else {
        p.key('ctrl+period', fixAt(0), { wait: 'Dismiss quick fixes' });
        if (cmd === 'previewSelectedCodeAction') {
          p.invoke(fixAt(0, true));
          p.key('Down', fixAt(1, true));
          p.key('ctrl+Return', fixAt(1));
        } else if (cmd === 'hideCodeActionWidget') {
          p.key('Down ctrl+Return', fixAt(1, true));
          p.invoke((e) => {
            fixesClosed(e);
            caret(e, 8);
          });
        } else {
          const prev = cmd === 'selectPrevCodeAction';
          if (prev) p.key('Down', fixAt(1));
          p.invoke(fixAt(prev ? 0 : 1));
          p.key('ctrl+Return', fixAt(prev ? 0 : 1, true));
        }
      }
      if (cmd !== 'hideCodeActionWidget')
        p.key('Escape', (e) => {
          fixesClosed(e);
          caret(e, 8);
        });
    }
  }
  p.intact();
  return p.finish();
}

function fix(binding) {
  const cmd = binding.command;
  const all = cmd === 'editor.action.fixAll';
  const fixture = fixes.find((f) => f.sql === (all ? 'SELECT 1+2 AS x' : issueModel.sql));
  const p = lintProcedure(binding, fixture.sql);
  p.go(1, 9);
  if (cmd === 'editor.action.refactor' || cmd === 'editor.action.organizeImports') {
    if (cmd.endsWith('refactor')) {
      p.invoke(unavailable(unsupportedRefactor));
      p.key('Escape', (e) =>
        check(!shows(e, unsupportedRefactor), 'Refactor message did not close'),
      );
    } else {
      p.invoke((e) => {
        fixesClosed(e);
        caret(e, 8);
      });
      p.named('Source actions', unavailable(unsupportedSource));
      p.key('Escape', (e) =>
        check(!shows(e, unsupportedSource), 'Source actions message did not close'),
      );
    }
    p.intact();
  } else {
    const auto = cmd === 'editor.action.autoFix';
    const expected = all ? 'SELECT 1 + 2 AS x\n' : fixture.actions[0].fixes[auto ? 0 : 1].edit;
    const end = all ? expected.length : auto ? 20 : 10;
    const applied = (e) => {
      fixesClosed(e);
      caret(e, end);
      check(shows(e, 'Applied fixes'), 'No acknowledgement for the applied edit');
    };
    if (all) p.invoke(applied, expected, { name: 'Fix all lint issues', wait: 'Applied fixes' });
    else if (auto) {
      p.invoke(fixAt(0, false, 2));
      p.key('Return', applied, {}, expected);
    } else {
      p.key('ctrl+period', fixAt(0), { wait: 'Dismiss quick fixes' });
      p.key('Down', fixAt(1));
      p.invoke(applied, expected);
    }
    p.key('ctrl+z', position(8), {}, p.sql);
    p.key(
      'ctrl+y',
      (e) => {
        inside(e);
        caret(e, end);
        check(
          shows(e, all ? 'No problems' : auto ? '1 info' : '2 info'),
          'Fixed diagnostics were not refreshed',
        );
      },
      { settle: 540 },
      expected,
    );
  }
  return p.finish();
}

function diff(binding) {
  const moved = "east AS (SELECT 'East'),";
  const unchanged = Array.from({ length: 6 }, (_, i) => 'c' + i + ' AS (SELECT ' + (i + 1) + '),');
  const removed = 'removed AS (SELECT 3)',
    added = 'replaced AS (SELECT 4)';
  const old = 'WITH earlier AS (SELECT 1),',
    next = 'WITH revised AS (SELECT 2),';
  const original = [old, ...unchanged, moved, removed, initial].join('\n');
  const sql = [next, moved, ...unchanged, added, initial].join('\n');
  const p = new Procedure(
    binding,
    sql,
    { ...files, 'Binding.sql': original },
    { commit: 'ctrl+s' },
  );
  const versions = (e) => {
    const tab = active(e);
    check(
      tab.sql === sha256(sql) &&
        equal(tab.versions, [
          ['run', sha256(original)],
          ['manual', sha256(sql)],
        ]) &&
        equal(tab.cursor, [sql.length, sql.length]),
      'Saved versions or working copy changed in history',
    );
  };
  const history = (e) => {
    versions(e);
    check(
      !e.editor &&
        shows(e, 'Version history', '10 lines', 'Current') &&
        e.view.some((n) => n.includes(' UTC   run, 10 lines,')) &&
        e.view.some((n) => n.includes(' UTC   manual, 10 lines  ·  Current,')),
      'Missing original run or current saved version',
    );
  };
  const change = (index) => (e) => {
    history(e);
    check(
      e.selected.some((n) => n.includes(' UTC   run, 10 lines,')) &&
        shows(
          e,
          index ? index + ' of 2' : '2 changes',
          'Next change',
          'Previous change',
          '+3',
          '−3',
          moved,
          removed,
          added,
          '8−',
          '9−',
          '9+',
          unchanged[5],
        ),
      'Missing changed SQL, line markers, comparison pair or current change',
    );
    if (index === 2) {
      check(
        !e.view.some((s) => [old, next, '1−', '1+', unchanged[0]].includes(s)) &&
          e.view.filter((s) => s === moved).length === 1,
        'Second change did not scroll into view',
      );
    } else
      check(
        shows(e, old, next, unchanged[0], '1−', '1+', '2+') &&
          e.view.filter((s) => s === moved).length === 2,
        'First change, moved clause or unchanged context missing',
      );
  };
  const closed = (e) => {
    versions(e);
    check(
      !shows(e, 'Version history') && shows(e, 'Ln 10, Col 22'),
      'Escape failed to restore the working editor',
    );
    documentIs(e, sql);
  };
  // The paste and first save form a single gesture. A second save must
  // acknowledge that nothing changed, without duplicating the manual version.
  p.key(
    'ctrl+s',
    (e, prepared) => {
      versions(prepared);
      versions(e);
      caret(e, sql.length);
      check(
        shows(e, 'Script saved · No changes to version history'),
        'Repeated save did not acknowledge the unchanged version',
      );
    },
    { settle: 560 },
  );
  p.act({ op: 'click', target: 'History' }, (e) => {
    history(e);
    check(
      shows(e, 'This version matches the working copy.'),
      'Freshly saved version differs from current SQL',
    );
  });
  p.act({ op: 'version', kind: 'run' }, change(0));
  if (binding.when === 'comparingMovedCode') p.invoke(closed);
  else {
    const forward = binding.shortcut === 'F7';
    p.invoke(change(forward ? 1 : 2));
    p.key(dispatch(binding)[0], change(forward ? 2 : 1));
    p.key(dispatch(binding)[0], change(forward ? 1 : 2));
    p.key('Escape', closed);
  }
  p.act({ op: 'focus', field: 'SQL editor' }, (e) => {
    inside(e);
    caret(e, sql.length);
  });
  p.intact();
  return p.finish();
}

const snippetItem = JSON.parse(read('native/tests/editor-snippets.json')).find(
  (item) => item.label === 'CAST(expr AS type)',
);
function snippet(binding) {
  const outdent = binding.shortcut === 'Shift+Tab';
  const prefix = (outdent ? '    ' : '') + 'SELECT ';
  // Snippets close the list before anything is typed.
  const p = new Procedure(binding, prefix);
  const literal = prefix + snippetItem.insertText;
  const indent = outdent ? literal.slice(4) : literal + '    ';
  const ordinary = (sql) => (e) => {
    inside(e);
    caret(e, sql.length);
    check(
      !shows(e, 'Resize suggestions') && !e.view.some((n) => n.endsWith('Tab to accept')),
      'Literal CAST completion unexpectedly kept the widget or a placeholder active',
    );
  };
  p.key('ctrl+space', (e) => {
    caret(e, p.sql.length);
    check(
      shows(e, 'Resize suggestions') && e.view.some((n) => /^1\/\d+ {4}/.test(n)),
      'No suggestions before the first letter',
    );
  });
  p.key('Up Up Up Up Up', (e) => {
    caret(e, p.sql.length);
    check(
      e.selected.includes(snippetItem.label + '  snippet') &&
        e.view.some(
          (n) => /^\d+\//.test(n) && n.endsWith('    ' + snippetItem.label + '    Tab to accept'),
        ),
      'Wrong SQL completion selected',
    );
  });
  p.key('Return', ordinary(literal), {}, literal);
  if (binding.command === 'leaveSnippet') {
    p.invoke(ordinary(literal));
    p.key('Tab', ordinary(indent), {}, indent);
  } else p.invoke(ordinary(indent), indent);
  p.key('ctrl+z', ordinary(literal), {}, literal);
  p.key('ctrl+z', ordinary(p.sql), {}, p.sql);
  p.key('ctrl+y', ordinary(literal), {}, literal);
  p.key('ctrl+y', ordinary(indent), {}, indent);
  return p.finish();
}

// The tooltip's accessible name contains all its content, including clipped
// lines. Compare a constrained viewport to the independently captured full
// card from this run. Reusing the complete label cannot prove scrolling.
const hoverCall = "SELECT time_bucket('1 day', DATE '2000-02-02')";
const hoverDoc = [hoverCall, ...Array.from({ length: 8 }, (_, i) => 'SELECT ' + (i + 1))].join(
  ';\n',
);
const hoverName = (e) => Object.keys(e.cards).find((n) => n.startsWith('time_bucket('));
// First time_bucket overload and example in the pinned DuckDB 2.0.1
// duckdb_functions() catalog, ordered by arity, parameters and types.
const hoverText = [
  'time_bucket(bucket_width, timestamp)',
  '(INTERVAL, DATE) → DATE',
  'Truncate TIMESTAMPTZ by the specified interval bucket_width. Buckets are aligned relative to origin TIMESTAMPTZ. ' +
    'The origin defaults to 2000-01-03 00:00:00+00 for buckets that do not include a month or year interval, ' +
    'and to 2000-01-01 00:00:00+00 for month and year buckets',
  "time_bucket(INTERVAL '2 weeks', TIMESTAMP '1992-04-20 15:26:00-07', TIMESTAMP '1992-04-01 00:00:00-07')",
].join('\n');
const pressHover = 'ctrl+k ctrl+i';
function imageOf(e, frames) {
  const { bytes } = frames.get(e.command.frame);
  check(
    bytes?.length > 32 &&
      bytes.readUInt32BE(16) > 0 &&
      bytes.readUInt32BE(16) <= 4096 &&
      bytes.readUInt32BE(20) > 0 &&
      bytes.readUInt32BE(20) <= 4096 &&
      bytes[24] === 8 &&
      [2, 6].includes(bytes[25]) &&
      bytes[28] === 0,
    'Invalid editor screenshot',
  );
  return PNG.sync.read(bytes, { checkCRC: true });
}
function crop(image, x, y, w, h) {
  check(
    [x, y, w, h].every(Number.isInteger) &&
      x >= 0 &&
      y >= 0 &&
      w > 0 &&
      h > 0 &&
      x + w <= image.width &&
      y + h <= image.height,
    'Editor outside the captured display',
  );
  return Buffer.concat(
    Array.from({ length: h }, (_, i) => {
      const start = 4 * ((y + i) * image.width + x);
      return image.data.subarray(start, start + w * 4);
    }),
  );
}
function hoverLines(e, frames) {
  const capture = frames.get(e.command.frame);
  if (capture.analysis) return capture.analysis;
  const image = imageOf(e, frames),
    name = hoverName(e);
  const [x, y, width, height] = e.cards[name];
  const rows = (height - 10) / 16;
  check(
    Number.isInteger(rows) && rows > 0 && rows <= 12 && width >= 280,
    'Invalid visible hover geometry',
  );
  const [left, top, , h] = e.editor.rect;
  const gutter = sha256(crop(image, left + 5, top + 2, 102, h - 4));
  const lines = Array.from({ length: rows }, (_, i) =>
    sha256(crop(image, x + 11, y + 5 + i * 16, width - 25, 16)),
  );
  check(new Set(lines).size === rows, 'Missing independent hover lines');
  capture.analysis = { lines, gutter };
  return capture.analysis;
}
const focusedTip = (e, focus = true) => {
  inside(e);
  caret(e, 11);
  const name = hoverName(e);
  check(
    name === hoverText && e.view.includes(name) && e.selected.includes(name) === focus,
    'Missing DuckDB signature, documentation, example or hover focus',
  );
};
const noHover = (e) => {
  inside(e);
  caret(e, 11);
  check(!hoverName(e), 'Hover stayed open');
};
const grip = (delta) => ({
  op: 'point',
  target: 'Resize SQL editor',
  x: 120,
  y: 2,
  delta: [0, delta],
  settle: 420,
});

function verticalHover(p) {
  const command = p.binding.command;
  const full = p.key(
    pressHover,
    (e, _, events, frames) => {
      focusedTip(e);
      check(
        hoverLines(e, frames).lines.length === 8,
        'Unconstrained hover does not show the eight source lines',
      );
    },
    { frame: 'full.png', settle: 300 },
  );
  p.key('Escape', noHover);
  p.act(grip(-88), (e) => check(page(e) === 4, 'Expected four visible SQL lines after resize'));
  p.act({ op: 'focus', field: 'SQL editor' }, inside);
  p.go(1, 12);
  const small = p.steps.length;
  const atTop = (top) => (e, _, events, frames) => {
    focusedTip(e);
    const first = events[small],
      original = events[full];
    const name = hoverName(e);
    check(
      hoverName(original) === name &&
        equal(e.cards[name], first.cards[name]) &&
        equal(e.editor.rect, first.editor.rect) &&
        page(e) === 4,
      'Hover moved or changed content while scrolling',
    );
    const visible = hoverLines(e, frames);
    const all = hoverLines(original, frames).lines;
    check(
      visible.lines.length === 3 &&
        equal(visible.lines, all.slice(top, top + 3)) &&
        visible.gutter === hoverLines(first, frames).gutter,
      'Expected visible hover lines ' +
        (top + 1) +
        ' to ' +
        (top + 3) +
        ' over a stationary editor',
    );
  };
  p.key(pressHover, atTop(0), { frame: 'top.png' });
  const up = /UpHover|TopHover/.test(command);
  const bottom = 8 - 3;
  const distance = command.includes('page') ? 3 : command.includes('scroll') ? 1 : bottom;
  if (up) p.key('End', atTop(bottom), { frame: 'bottom.png' });
  p.invoke(atTop(up ? bottom - distance : distance));
  p.key(up ? 'Home' : 'End', atTop(up ? 0 : bottom), { frame: 'edge.png' });
  p.key(dispatch(p.binding)[0], atTop(up ? 0 : bottom), { frame: 'clamped.png' });
  p.key('Escape', noHover);
  p.act(grip(88), (e) => check(page(e) === 8, 'Original editor height did not return'));
  p.act({ op: 'focus', field: 'SQL editor' }, (e) => {
    inside(e);
    caret(e, 11);
  });
}

function horizontalHover(binding) {
  // An unbroken CTE name overflows the SQL hover even when ordinary
  // function documentation wraps. Measure its real scrollbar and contents.
  const name =
    'west_sales_' +
    Array.from({ length: 11 }, (_, i) => 'department_' + i + '_').join('') +
    'total';
  const sql = 'WITH ' + name + ' AS (SELECT 1)\nSELECT * FROM ' + name;
  const p = new Procedure(binding, sql);
  p.go(2, 21);
  const caption =
    'CTE  ' +
    name +
    '    Line 1    1 references    F12 to definition\n' +
    'LINT_LT_008    Blank line expected but not found after CTE closing bracket.';
  const thumb = (e, frames) => {
    inside(e);
    caret(e, at(sql, 2, 21));
    check(
      e.cards[caption] && e.selected.includes(caption),
      'Missing focused hover for the long CTE',
    );
    const [x, y, w, h] = e.cards[caption],
      image = imageOf(e, frames);
    const bar = crop(image, x + 4, y + h - 3, w - 8, 1);
    const track = bar.subarray(bar.length - 4);
    const pixels = [];
    for (let i = 0; i < bar.length; i += 4)
      if (!bar.subarray(i, i + 4).equals(track)) pixels.push(i / 4);
    check(
      pixels.length >= 18 && pixels.length <= 22 && pixels.at(-1) - pixels[0] + 1 === pixels.length,
      'Missing horizontal overflow indicator',
    );
    return { left: pixels[0], text: sha256(crop(image, x + 10, y + 5, w - 23, h - 10)) };
  };
  const start = p.key(
    pressHover,
    (e, _, events, frames) => check(thumb(e, frames).left <= 2, 'Clipped initial left edge'),
    { frame: 'left.png' },
  );
  const moved = (e, _, events, frames) => {
    const initial = thumb(events[start], frames),
      after = thumb(e, frames);
    check(
      after.left > initial.left &&
        after.text !== initial.text &&
        equal(e.cards[caption], events[start].cards[caption]),
      'Right did not reveal different clipped content',
    );
  };
  const reset = (e, _, events, frames) =>
    check(
      equal(thumb(e, frames), thumb(events[start], frames)),
      'Left failed to restore the first hover column',
    );
  if (binding.shortcut === 'LeftArrow') {
    p.key('Right', moved, { frame: 'right.png' });
    p.invoke(reset);
  } else {
    p.invoke(moved);
    p.key('Left', reset, { frame: 'reset.png' });
  }
  p.key('Escape', (e) => {
    inside(e);
    check(!e.cards[caption], 'CTE hover stayed open');
  });
  p.intact();
  return p.finish();
}

function hover(binding) {
  const cmd = binding.command;
  if (cmd.endsWith('LeftHover') || cmd.endsWith('RightHover')) return horizontalHover(binding);
  const p = new Procedure(binding, hoverDoc);
  p.go(1, 12);
  if (cmd.endsWith('showHover')) {
    const keyboard = p.invoke((e) => focusedTip(e), undefined, { settle: 300 });
    p.key('Escape', noHover);
    p.act(
      { op: 'point', x: 145, y: 10, hover: true, settle: 930, frame: 'pointer.png' },
      (e, _, events, frames) => {
        focusedTip(e, false);
        check(
          hoverName(e) === hoverName(events[keyboard]) &&
            equal(hoverLines(e, frames).lines, hoverLines(events[keyboard], frames).lines),
          'Pointer and keyboard hovers expose different documentation',
        );
      },
    );
    p.act({ op: 'point', x: 13, y: 10, hover: true, settle: 350 }, noHover);
  } else if (cmd.endsWith('HoverVerbosityLevel')) {
    // Give the first wrapped card the same layout time as the pointer path.
    const open = p.key(pressHover, (e) => focusedTip(e), { frame: 'open.png', settle: 300 });
    p.key('F1', (e) => field(e, commandsField, ''));
    p.paste(commandsField, binding.label, (e) =>
      check(
        shows(e, '0 of 0') &&
          e.view.some((n) => n.trim() === 'No matching commands') &&
          !pick(e, binding.label),
        'Unexpected provider verbosity action',
      ),
    );
    p.invocation = p.key(
      'Return',
      (e) => {
        field(e, commandsField, binding.label);
        check(
          shows(e, '0 of 0') && !pick(e, binding.label),
          'Unavailable verbosity action accepted',
        );
      },
      { frame: 'frame.png' },
    );
    p.key('Escape', noHover);
    p.key(
      pressHover,
      (e, _, events, frames) => {
        focusedTip(e);
        check(
          hoverName(e) === hoverName(events[open]) &&
            equal(hoverLines(e, frames).lines, hoverLines(events[open], frames).lines),
          'Unavailable action changed hover details',
        );
      },
      { frame: 'retained.png' },
    );
    p.key('Escape', noHover);
  } else verticalHover(p);
  p.intact();
  return p.finish();
}

const models = JSON.parse(read('native/tests/editor-cases.json'));
const alias = models.find((model) => model.id === 'alias');
const suffix = models.find((model) => model.id === 'suffix');
const schemaFiles = { 'data.csv': 'region,order_month\nWest,2026-02\n', ...files };
const resizeKey = 'Resize suggestions';
const localCompletion = (e) =>
  !e.view.some((n) => n === 'Waiting for the file chooser' || n === 'Close Spotlight') &&
  !['File or folder path', 'Search by name', 'Search or go to…'].some((n) => e.fields[n]);
const closedList = (pos) => (e) => {
  inside(e);
  caret(e, pos);
  check(
    !shows(e, resizeKey) &&
      !e.view.some((label) => label.endsWith('Tab to accept')) &&
      localCompletion(e),
    'Expected closed suggestions and no import or global search',
  );
};
function option(e, label, pos, rank) {
  inside(e);
  caret(e, pos);
  const status = e.view.filter((n) => /^\d+\/\d+ {4}.+ {4}Tab to accept$/.test(n));
  const activeRows = e.selected.filter(
    (s) => / {2}(?:column|keyword|function|snippet|schema table)$/.test(s) && !s.includes('\n'),
  );
  check(
    status.length === 1 &&
      e.cards[resizeKey]?.[2] > 180 &&
      equal(activeRows, [label]) &&
      shows(e, resizeKey, label) &&
      localCompletion(e),
    'Missing focused SQL choice ' + label,
  );
  const [position, total] = status[0].split('    ')[0].split('/').map(Number);
  check(
    position === rank && total >= rank,
    'Expected rank ' + rank + ' for ' + label + ' but saw ' + status[0],
  );
  return { total, hint: status[0].split('    ').slice(1, -1).join('    ') };
}
const columnChoice =
  (name, cursor, rank = 1, count) =>
  (e) => {
    const { total, hint } = option(e, name + '  column', cursor, rank);
    check(
      hint === 'VARCHAR' && (count === undefined || count === total),
      'Wrong type or qualified column count for ' + name,
    );
  };

function completion(binding) {
  const cmd = binding.command;
  if (cmd.startsWith('accept')) {
    const p = new Procedure(binding, suffix.sql, {
      'data.csv': 'order_month\n2026-02\n',
      ...files,
    });
    p.go(1, suffix.cursor + 1);
    p.key('ctrl+space', columnChoice('order_month', suffix.cursor, 1, 1));
    p.invoke(closedList(suffix.edit.indexOf(' FROM')), suffix.edit);
    p.undoRedo();
    return p.finish();
  }
  const outdent = cmd === 'insertPrevSuggestion';
  const multiple = outdent || cmd === 'insertNextSuggestion';
  const indent = outdent ? '    ' : '';
  const p = new Procedure(binding, multiple ? indent + 'SELECT co' : alias.sql, schemaFiles);
  if (multiple) {
    const key = indent + 'SELECT cot()';
    const result = outdent ? key.slice(4) : key.slice(0, -1) + '    )';
    p.key('ctrl+space', (e) => option(e, 'COS  function', p.sql.length, 1));
    p.key('Down', (e) => option(e, 'COT  function', p.sql.length, 2));
    p.key('Return', closedList(key.length - 1), {}, key);
    p.invoke(closedList(result.length - 1), result);
    p.key('ctrl+z', closedList(key.length - 1), {}, key);
    p.key('ctrl+z', closedList(p.sql.length), {}, p.sql);
    p.key('ctrl+y', closedList(key.length - 1), {}, key);
    p.key('ctrl+y', closedList(result.length - 1), {}, result);
  } else {
    p.go(1, alias.cursor + 1);
    p.key('ctrl+space', columnChoice('region', alias.cursor));
    if (cmd === 'pondpilot.acceptSuggestionOrIndent') {
      const at = alias.edit.indexOf(' FROM');
      p.invoke(closedList(at), alias.edit);
      const again = alias.edit.slice(0, at) + '    ' + alias.edit.slice(at);
      p.key('Tab', closedList(at + 4), {}, again);
      p.key('ctrl+z', closedList(at), {}, alias.edit);
      p.key('ctrl+z', closedList(alias.cursor), {}, p.sql);
      p.key('ctrl+y', closedList(at), {}, alias.edit);
      p.key('ctrl+y', closedList(at + 4), {}, again);
    } else {
      p.key('Escape', closedList(alias.cursor));
      p.invoke(
        closedList(alias.cursor + 4),
        alias.sql.slice(0, alias.cursor) + '    ' + alias.sql.slice(alias.cursor),
      );
      p.undoRedo();
    }
  }
  return p.finish();
}

// The first DuckDB functions for "co" and their scores in FlowScope 0.10.0.
const coNames = [
  ['COS', 1197],
  ['COT', 1197],
  ['CORR', 1196],
  ['COSH', 1196],
  ['COUNT', 1195],
  ['CONCAT', 1194],
  ['COLUMNS', 1193],
  ['COUNTIF', 1193],
  ['COALESCE', 1192],
  ['CONTAINS', 1192],
];
const coCursor = 9;
const coChoice =
  (rank, mode = 'list') =>
  (e) => {
    const [name, score] = coNames[rank - 1];
    const { hint, total } = option(e, name + '  function', coCursor, rank);
    check(
      total >= 10 && hint.toUpperCase().startsWith(name + '('),
      'Wrong SQL function or incomplete alternatives',
    );
    const cards = Object.keys(e.cards).filter(
      (s) => s !== resizeKey && !s.startsWith('Result grid.'),
    );
    if (mode === 'list') check(!cards.length, 'Unexpected suggestion detail card');
    else {
      const explanation =
        name +
        '    function\nScore  ' +
        score +
        '    Rank  ' +
        rank +
        '/' +
        total +
        '\nPrefix  co\nInsert  ' +
        name +
        '(';
      // The card adds types, a description and an example from DuckDB.
      const documented = cards.find((s) => s.startsWith(hint + '\n(') && s.split('\n').length >= 3);
      const detail = mode === 'explain' ? explanation : (documented ?? hint);
      check(mode === 'explain' || documented, 'Missing DuckDB documentation for ' + name);
      check(
        equal(cards, [detail]) &&
          shows(e, detail) &&
          e.selected.includes(detail) === (mode === 'focus'),
        'Detail or explanation does not follow suggestion ' + rank + ' (' + name + ')',
      );
    }
  };

function resizeSuggestions(p) {
  const size = (e) => e.cards[resizeKey];
  const original = p.steps.length - 1;
  // Give the drag a visible vertical component while preserving a useful
  // number of rows for page movement. The initial width is restored by F1.
  const dragged = p.act(
    { op: 'point', target: resizeKey, x: 7, y: 3, delta: [85, -53], frame: 'resized.png' },
    (e, _, events) => {
      coChoice(1)(e);
      const [x, y, w, h] = size(events[original]);
      check(
        equal(size(e), [x, y - 50, w + 85, h]),
        'Suggestion drag failed to resize by two rows and 85 pixels',
      );
    },
  );
  p.key('Escape', closedList(coCursor));
  p.key('ctrl+space', (e, _, events) => {
    coChoice(1)(e);
    check(
      equal(size(e), size(events[dragged])),
      'Drag size lost when the suggestion list reopened',
    );
  });
  p.key('Escape', closedList(coCursor));
  p.invoke(closedList(coCursor), undefined, { name: 'Reset suggestion widget size' });
  p.key(
    'ctrl+space',
    (e, _, events) => {
      coChoice(1)(e);
      check(
        equal(size(e), size(events[original])),
        'Default size and caret attachment not restored',
      );
    },
    { frame: 'reset.png' },
  );
}

function chooseSuggestion(p) {
  const cmd = p.binding.command;
  const next = cmd.startsWith('selectNext');
  const page = cmd.includes('Page');
  p.key('Down', coChoice(2));
  p.key('ctrl+slash', coChoice(2, 'explain'));
  if (page && !next) p.key('Page_Down Page_Down', coChoice(10, 'explain'));
  else if (!next) p.key('Down', coChoice(3, 'explain'));
  const target = page ? (next ? 5 : 6) : next ? 3 : 2;
  p.invoke(coChoice(target, 'explain'));
  // A first page key reaches the displayed boundary. A second one moves
  // the full page. The explanation must follow even after the list scrolls.
  if (page) p.key(dispatch(p.binding)[0], coChoice(next ? 10 : 1, 'explain'));
  else p.key(next ? 'Up' : 'Down', coChoice(next ? 2 : 3, 'explain'));
}

function suggest(binding) {
  const cmd = binding.command,
    override = binding.shortcut === 'Ctrl+I';
  const column =
    cmd === 'editor.action.triggerSuggest' ||
    cmd === 'focusSuggestion' ||
    cmd === 'pondpilot.complete' ||
    cmd === 'hideSuggestWidget';
  const catalog = cmd === 'pondpilot.complete';
  const sql = column
    ? alias.sql + (catalog ? ';\nSELECT * FROM dat;\nSEL' : '')
    : 'SELECT co;\n' + alias.sql;
  const p = new Procedure(binding, sql, schemaFiles);
  const region = columnChoice('region', alias.cursor, 1, 1);
  const closed = closedList(alias.cursor);
  if (column) {
    p.go(1, alias.cursor + 1);
    if (cmd === 'editor.action.triggerSuggest' || catalog) {
      if (override) {
        p.invoke(closed);
        p.key('ctrl+space', region);
      } else p.invoke(region);
      p.key('Escape', closed);
      if (catalog) {
        p.go(2, 18);
        p.key('ctrl+space', (e) => {
          // FlowScope qualifies a table in the current catalog by schema.
          // A placeholder echoed from the partial FROM clause must not win.
          const { hint } = option(e, 'main.data  schema table', at(sql, 2, 18), 1);
          check(
            hint === 'main.data' && !shows(e, 'dat  table'),
            'Wrong table or unresolved FROM placeholder',
          );
        });
        p.key('Escape', closedList(at(sql, 2, 18)));
        p.go(3, 4);
        p.key('ctrl+space', (e) => {
          const { hint, total } = option(e, 'SELECT  keyword', sql.length, 1);
          check(hint === 'SELECT' && total === 1, 'Wrong keyword completion');
        });
        p.key('Escape', closedList(sql.length));
      }
    } else {
      p.key('ctrl+space', region);
      if (cmd === 'hideSuggestWidget') p.invoke(closed);
      else {
        // SQL starts with a focused item. Neither the unfocused-list
        // fallback nor Ctrl+I may accept it or open the global importer.
        p.invoke((e, previous) => {
          region(e);
          check(
            !previous.cards.VARCHAR &&
              e.cards.VARCHAR?.[2] > 0 &&
              shows(e, 'VARCHAR') &&
              !e.selected.includes('VARCHAR'),
            'The focused SQL choice did not retain focus while showing its type',
          );
        });
        p.key('Escape', closed);
        p.key('ctrl+space', (e) => {
          region(e);
          check(!e.cards.VARCHAR, 'Stale details after dismissal');
        });
        p.key('Escape', closed);
      }
    }
  } else {
    p.go(2, alias.cursor + 1);
    p.key('ctrl+space', columnChoice('region', at(sql, 2, alias.cursor + 1)));
    p.key('Escape', closedList(at(sql, 2, alias.cursor + 1)));
    p.go(1, coCursor + 1);
    p.key('ctrl+space', coChoice(1), { frame: 'options.png' });
    if (cmd === 'editor.action.resetSuggestSize') resizeSuggestions(p);
    else if (cmd.startsWith('select')) chooseSuggestion(p);
    else {
      p.key('Down', coChoice(2));
      if (cmd === 'toggleExplainMode') {
        p.invoke(coChoice(2, 'explain'));
        p.key('Down', coChoice(3, 'explain'));
        p.key('ctrl+slash', coChoice(3, 'details'));
      } else if (cmd === 'toggleSuggestionDetails') {
        // Ctrl+I cannot open the global importer while SQL has focus.
        // Keep a noninitial function selected and verify the actual details
        // continue following it before dismissing with the alternate chord.
        p.invoke(coChoice(2, 'details'));
        p.key('Down', coChoice(3, 'details'));
        p.key('ctrl+space', coChoice(3));
      } else {
        p.key('ctrl+space', coChoice(2, 'details'));
        p.invoke(coChoice(2, 'focus'));
        p.key('Page_Down', coChoice(2, 'focus'));
        p.key('ctrl+alt+space', coChoice(2, 'details'));
        p.key('Page_Down', coChoice(5, 'details'));
      }
    }
    p.key('Escape', closedList(coCursor));
  }
  p.intact();
  return p.finish();
}

const make = {
  move,
  quick,
  pair,
  edit,
  multi,
  format,
  run,
  font,
  column,
  find,
  replace,
  signature,
  reference,
  occurrence,
  fold,
  lint,
  fix,
  diff,
  snippet,
  hover,
  completion,
  suggest,
};
const groups = new Map(
  tsv(coverage + 'editor-actions.tsv', 'command group expected').map(({ command, group }) => [
    command,
    group,
  ]),
);
const plans = new Map();
for (const { id, binding } of bindings()) {
  const group = groups.get(binding.command);
  // Rich clipboard formats need independent reader applications. That
  // single binding runs in the installed editor suite instead.
  if (id === 'binding.9d5774703f59fe5e') {
    check(group === 'clipboard', 'Changed ownership of installed rich clipboard binding');
    continue;
  }
  const create = make[group];
  check(Object.hasOwn(make, group), 'No installed procedure for ' + binding.command);
  const plan = create(binding);
  check(plan && !plans.has(id), 'Missing or duplicate binding procedure ' + id);
  plan.group = group;
  plans.set(id, plan);
}

export const bindingsIds = [...plans.keys()];

export function bindingsInputs(ids = bindingsIds) {
  check(
    ids.length && ids.length === new Set(ids).size && ids.every((id) => plans.has(id)),
    'Unknown or duplicate installed binding case',
  );
  return Object.fromEntries(
    ids.map((id) => [
      id,
      structuredClone({
        files: plans.get(id).files,
        commands: plans.get(id).steps.map((s) => s.command),
      }),
    ]),
  );
}

function checkOutside(e, run, prepared) {
  const before = e.before;
  const initial = run.editor.text;
  check(
    shows(before, 'Database and schema', 'Search by name', 'Close') &&
      !before.editor?.focused &&
      e.pasted === 'zz' &&
      /^(?:Session database and schema \w+\.\w+|\w+\.\w+ {2}▾)$/.test(e.target) &&
      equal(before.focus, ['Search by name']),
    'Missing alternate database picker context',
  );
  field(before, 'Search by name', 'zz');
  const shortcut = e.sent.join(' ');
  if (shortcut === 'Escape') {
    check(
      !e.fields['Search by name'] && !shows(e, 'Database and schema') && e.editor?.focused,
      'Escape did not dismiss the alternate control',
    );
  } else {
    check(
      shows(e, 'Database and schema', 'Search by name', 'Close') &&
        !e.editor &&
        equal(Object.keys(e.fields), ['Search by name']),
      'Shortcut left the alternate control',
    );
    const input = e.fields['Search by name'];
    if (shortcut === 'Tab' || shortcut === 'shift+Tab') {
      check(!input.focused && equal(e.focus, ['Close']), 'Tab left the database picker');
    } else field(e, 'Search by name');
    const value = ['BackSpace', 'shift+BackSpace'].includes(shortcut)
      ? 'z'
      : ['ctrl+z', 'ctrl+alt+BackSpace'].includes(shortcut)
        ? ''
        : 'zz';
    check(input.text === value, 'Wrong text after the alternate gesture');
    if (shortcut === 'ctrl+a')
      check(equal(input.selection, [0, 2]), 'Select All missed the active field');
  }
  check(
    !e.fields[commandsField] &&
      !e.fields[outlineField] &&
      !e.fields[gotoField] &&
      !e.fields.Find &&
      !e.view.some((n) => n === 'Cut' || n === 'Dismiss references' || n === 'Query running'),
    'SQL command surfaced outside the editor',
  );
  if (e.editor) {
    documentIs(e, initial);
    samePosition(e, run);
  }
  check(
    prepared.before?.text === initial &&
      prepared.before.caret === run.editor.caret &&
      equal(prepared.before.selection, run.editor.selection),
    'Shortcut changed SQL in the other context',
  );
  check(
    equal(before.saved, run.saved) && equal(e.saved, run.saved),
    'Shortcut changed persisted state in the other context',
  );
}

function checkFixture(plan, events) {
  const [launch, run, outside, prepare] = events;
  const initial = plan.files['Binding.sql'],
    witness = plan.files['Witness.sql'];
  const base = active(launch);
  const other = launch.saved.tabs[1 - launch.saved.active];
  const sources = plan.files['data.csv'] ? [['data', 'data.csv']] : [];
  const validSources = (e) => equal(e.saved.sources, sources);
  check(
    launch.saved.tabs.length === 2 &&
      other &&
      base.id !== other.id &&
      [base.id, other.id].every((id) => Number.isSafeInteger(id) && id > 0) &&
      base.name === 'Binding' &&
      other.name === 'Witness' &&
      base.kind === 'script' &&
      other.kind === 'script' &&
      base.sql === sha256(initial) &&
      other.sql === sha256(witness) &&
      !base.rows.length &&
      !other.rows.length &&
      !base.history.length &&
      !other.history.length &&
      !base.versions.length &&
      !other.versions.length &&
      validSources(launch),
    'Expected two clean isolated SQL tabs',
  );
  documentIs(launch, initial);
  documentIs(run, initial);
  const baseline = active(run);
  check(
    run.target === 'Run all' &&
      equal(baseline.headers, ['witness']) &&
      equal(baseline.rows, [['907']]) &&
      equal(baseline.history, [initial]) &&
      baseline.recent !== base.recent &&
      equal(baseline.versions, [['run', sha256(initial)]]) &&
      shows(run, '907') &&
      run.view.some((n) => n.startsWith('Result grid.')),
    'Original query was not executed and displayed in the correct tab',
  );
  checkOutside(outside, run, prepare);
  documentIs(prepare, plan.sql);
  inside(prepare);
  check(
    prepare.pasted === plan.sql && !shows(prepare, 'Database and schema'),
    'Failed to establish editor fixture',
  );
  const quit = events.at(-1);
  const documents = new Set([base.sql]);
  let lastResult = baseline,
    retained = other;
  for (const [i, e] of events.entries()) {
    const tab = e.saved.tabs[launch.saved.active],
      secondary = e.saved.tabs[1 - launch.saved.active];
    const visiting = plan.visits?.has(i);
    const required = visiting ? 1 - launch.saved.active : launch.saved.active;
    if (visiting) retained = { ...other, cursor: secondary?.cursor, recent: secondary?.recent };
    check(
      e.saved.active === required &&
        e.saved.tabs.length === 2 &&
        validSources(e) &&
        equal(secondary, retained) &&
        tab.id === base.id &&
        tab.kind === base.kind &&
        tab.name === base.name &&
        tab.endings === base.endings,
      'Unrelated tab, source, line endings or active script changed at step ' + (i + 1),
    );
    if (e.editor && !visiting) documents.add(sha256(e.editor.text));
    check(
      documents.has(tab.sql) &&
        tab.versions.every(
          ([kind, digest]) =>
            documents.has(digest) &&
            ['auto', 'run', ...(plan.group === 'diff' ? ['manual'] : [])].includes(kind),
        ),
      'Unexpected persisted SQL or version at step ' + (i + 1),
    );
    const prefs =
      plan.group === 'font'
        ? { ...e.saved.prefs, font_size: launch.saved.prefs.font_size }
        : plan.group === 'hover'
          ? { ...e.saved.prefs, lines: launch.saved.prefs.lines }
          : e.saved.prefs;
    check(
      equal(prefs, launch.saved.prefs),
      'Editor command changed unrelated preferences at step ' + (i + 1),
    );
    if (!i) continue;
    check(
      equal(tab.versions[0], baseline.versions[0]) &&
        equal(
          tab.versions.filter(([kind]) => kind === 'run').map(([, digest]) => digest),
          tab.history.map(sha256),
        ),
      'Changed execution history at step ' + (i + 1),
    );
    if (e.command.execution) {
      check(plan.group === 'run' && tab.recent !== lastResult.recent, 'Missing requested run');
      lastResult = tab;
    }
    if (plan.visits?.has(i - 1)) lastResult = { ...lastResult, recent: tab.recent };
    check(
      equal(tab.headers, lastResult.headers) &&
        equal(tab.rows, lastResult.rows) &&
        equal(tab.history, lastResult.history) &&
        tab.recent === lastResult.recent,
      'Unexpected run or changed result at step ' + (i + 1),
    );
  }
  const final = events.at(-2);
  inside(final);
  check(
    active(quit).sql === sha256(final.editor.text) &&
      equal(active(quit).cursor, savedRange(final.editor)),
    'Persisted SQL or selected range differs from the editor at quit',
  );
  check(
    equal(active(quit).rows, active(events.at(-2)).rows) &&
      equal(active(quit).history, active(events.at(-2)).history) &&
      equal(quit.saved.prefs, launch.saved.prefs),
    'Result, history or preferences changed at quit',
  );
  return { base, other };
}

function evaluate(plan, events, frames) {
  const { base, other } = checkFixture(plan, events);
  // Cache each image analysis only within this replay. A later verification
  // must re-read all current bytes, even if earlier frame digests matched.
  const captures = new Map([...frames].map(([name, bytes]) => [name, { bytes }]));
  const invokedFrom = events[plan.invocation - 1];
  if (!plan.binding.shortcut) field(invokedFrom, commandsField);
  else if (plan.group === 'quick')
    field(
      invokedFrom,
      plan.binding.command === 'quickInput.acceptInBackground' ? outlineField : commandsField,
    );
  else if (plan.group === 'diff')
    check(shows(invokedFrom, 'Version history'), 'Missing diff context');
  else if (plan.group === 'replace') field(invokedFrom, 'Replace with');
  else if (plan.group === 'find' && invokedFrom.fields.Find) field(invokedFrom, 'Find');
  else inside(invokedFrom);
  for (const [i, step] of plan.steps.entries()) {
    if (i < 4 || step.command.op === 'quit') continue;
    const e = events[i],
      previous = events[i - 1];
    try {
      const expected = typeof step.changed === 'function' ? step.changed(e, events) : step.changed;
      if (plan.group === 'diff' && !e.editor) {
        check(
          shows(e, 'Version history') && active(e).sql === sha256(plan.sql),
          'Missing working copy during comparison',
        );
      } else if (step.changed === null) {
        check(!e.editor, 'The editor is still exposed behind its menu');
      } else documentIs(e, expected ?? previous.editor?.text ?? plan.sql);
      if (step.command.op === 'paste') field(e, step.command.field, step.command.text);
      step.verify?.(e, previous, events, captures);
      if (
        i === plan.invocation &&
        step.changed !== null &&
        !['quick', 'diff', 'find', 'replace'].includes(plan.group) &&
        !plan.binding.command.endsWith('HoverVerbosityLevel')
      )
        inside(e);
    } catch (error) {
      if (error.constructor !== Error) throw error;
      throw new Error(
        'Step ' + (i + 1) + ' (' + (e.sent?.join(' ') ?? step.command.op) + ') ' + error.message,
      );
    }
  }
  const event = events[plan.invocation],
    before = events[plan.invocation - 1];
  const tab = active(events.at(-1));
  const position = (e) => {
    if (!e.editor && present(e, 'Select all')) return 'the open editor menu';
    if (!e.editor)
      return 'version history ' + (e.view.find((n) => /^\d+ (?:changes|of 2)$/.test(n)) ?? '');
    if (e.editor.focused)
      return 'caret ' + e.editor.caret + ' ' + (e.editor.selection?.join('–') ?? 'collapsed');
    const status = e.view.find((n) => /^Ln \d+, Col \d+$/.test(n));
    return [...e.focus, status].filter(Boolean).join(', ') || 'editor visible';
  };
  const outcome = event.selected
    .filter((s) => !before.selected.includes(s))
    .map((s) => s.trim().split('\n')[0])
    .slice(0, 3);
  const changed = events
    .slice(4, -1)
    .filter((e) => e.editor)
    .map((e) => short(e.editor.text))
    .filter((s, i, a) => !i || s !== a[i - 1]);
  const binding = plan.binding;
  const highlights = event.view.filter(
    (s) =>
      !before.view.includes(s) &&
      s.length <= 90 &&
      /^(?:[0-9]+ of [0-9]+|[0-9]+ (?:selections|matches)|[0-9]+\/[0-9]+ +|(?:LINT_|PARSE_ERROR)|No SQL |Ln \d+, Col \d+|[+−]\d+$|Applied fixes|Selection formatted)/.test(
        s,
      ),
  );
  const labels = [...new Set([...outcome, ...highlights])].slice(0, 4);
  const traversals = events
    .filter((e) => e.command.op === 'walk')
    .map((e) => e.positions.length - 1);
  const proof = traversals.length ? ' Visible row counts ' + traversals.join(' → ') + '.' : '';
  return {
    status: 'passed',
    observed:
      binding.command +
      ' via ' +
      (binding.shortcut || binding.label || 'F1') +
      ' (' +
      event.engine +
      '), ' +
      position(before) +
      ' to ' +
      position(event) +
      (labels.length ? ', ' + labels.join(', ') : '') +
      '. Checked ' +
      (events.length - 5) +
      ' editor actions with SQL ' +
      changed.join(' → ') +
      '.' +
      proof,
    effects:
      'Search by name received the alternate gesture without changing SQL. Tab ' +
      base.id +
      ' closed with ' +
      tab.sql.slice(0, 16) +
      ', rows ' +
      JSON.stringify(tab.rows) +
      ' after ' +
      events.filter((e) => e.command.op === 'run' || e.command.execution).length +
      ' executions and ' +
      tab.history.length +
      ' run versions. Tab ' +
      other.id +
      ' retained ' +
      other.sql.slice(0, 16) +
      ' and no run.',
  };
}

function recordedInput(e, command, platform) {
  if (command.op === 'walk')
    check(
      Array.isArray(e.positions) && e.positions.length > 1 && e.positions.length <= 31,
      'Missing fold traversal',
    );
  const expected = command.commit
    ? ['ctrl+a', 'ctrl+v', command.commit]
    : command.op === 'walk'
      ? ['ctrl+Home', ...Array(e.positions.length - 1).fill('Down')]
      : command.op === 'type'
        ? ['ctrl+v']
        : command.keys;
  if (expected)
    check(
      equal(e.sent, expected) && e.engine === (platform === 'linux-x11' ? 'xdotool' : 'wtype'),
      'Missing physical dispatch or wrong keyboard backend',
    );
  if (command.op === 'paste' || command.op === 'prepare')
    check(e.pasted === command.text, 'Wrong fixture input');
  if (command.op === 'click') check(e.target === command.target, 'Wrong clicked control');
  if (command.op === 'focus') check(e.target === command.field, 'Wrong focused field');
  if (command.op === 'version')
    check(
      e.target?.includes(' UTC   ' + command.kind + ',') &&
        e.selected.includes(e.target) &&
        !e.target.includes('Current'),
      'Wrong selected SQL version',
    );
  if (command.op === 'point') {
    const [x, y, width, height] = e.rect;
    check(
      command.x >= 0 &&
        command.x < width &&
        command.y >= 0 &&
        command.y < height &&
        equal(e.point, [x + command.x, y + command.y]) &&
        equal(
          e.end,
          command.delta?.map((d, i) => d + e.point[i]),
        ),
      'Wrong pointer position',
    );
  }
}

// Reject malformed evidence outright. A complete trace with a behavioral
// mismatch, or an actual interruption, reports a failed case instead.
export function verifyBindingsTrace(id, header, events, frames, platform, binary) {
  const plan = plans.get(id);
  check(
    plan &&
      header.id === id &&
      ['linux-x11', 'linux-wayland'].includes(platform) &&
      header.platform === platform &&
      hash(binary) &&
      header.installedSha256 === binary &&
      events.length,
    'Wrong installed binding trace header',
  );
  const digests = Object.values(plan.files).map(sha256);
  const seen = new Set();
  let host, interrupted;
  for (const [i, e] of events.entries()) {
    const command = plan.steps[i]?.command;
    check(
      command &&
        equal(command, e.command) &&
        Number.isSafeInteger(e.ns) &&
        e.ns > (events[i - 1]?.ns ?? 0),
      'Missing, changed or out-of-order binding action ' + id + ' at ' + i,
    );
    const capture = (name, digest) => {
      const image = frames.get(name);
      check(
        !seen.has(name) &&
          hash(digest) &&
          Buffer.isBuffer(image) &&
          image.length > 0 &&
          digest === sha256(image),
        'Missing or changed binding frame ' + name,
      );
      seen.add(name);
    };
    if (Object.hasOwn(e, 'interrupted')) {
      check(
        i === events.length - 1 &&
          ['frame.png', 'interrupted.png'].includes(e.name) &&
          typeof e.interrupted === 'string' &&
          e.interrupted.trim(),
        'Invalid binding interruption',
      );
      for (const [name, digest] of Object.entries(e.partial ?? {})) {
        check(name === command.frame, 'Unexpected partial frame');
        capture(name, digest);
      }
      capture(e.name, e.frame);
      interrupted = 'Step ' + (i + 1) + ' interrupted. ' + e.interrupted;
      break;
    }
    if (command.frame) capture(command.frame, e.frame);
    else check(!e.frame, 'Unexpected binding frame');
    check(
      e.saved && Array.isArray(e.saved.tabs) && active(e) && e.saved.prefs,
      'Missing binding workspace observations',
    );
    if (command.op === 'launch') {
      check(
        e.binary === binary &&
          Number.isInteger(e.pid) &&
          e.pid > 0 &&
          e.arch === 'x86_64' &&
          'linux-' + e.display === platform &&
          /^Linux \S+/.test(e.os) &&
          e.cpu?.trim() &&
          e.lock === true &&
          equal(e.files, Object.keys(plan.files)) &&
          equal(e.inputs, digests),
        'Wrong installed binding process, platform, lock or input bytes',
      );
    }
    if (command.op === 'quit') {
      check(
        e.pid === events[0].pid &&
          e.exit === 0 &&
          e.lock === false &&
          /^libvulkan_lvp\.so(?:\.\d+)*$/.test(e.driver) &&
          hash(e.workspace) &&
          hash(e.database) &&
          equal(e.inputs, digests),
        'Wrong binding process exit, driver, workspace or original files',
      );
      host = installedHost(events[0], e, platform);
    } else {
      check(
        Array.isArray(e.view) && Array.isArray(e.selected) && Array.isArray(e.focus) && e.fields,
        'Missing binding accessibility observations',
      );
      recordedInput(e, command, platform);
    }
  }
  sameSet(new Set(frames.keys()), seen, 'Installed binding artifacts ' + id);
  check(seen.has('frame.png'), 'Missing installed binding frame');
  if (interrupted) return { host, result: { status: 'failed', reason: interrupted } };
  check(host && events.length === plan.steps.length, 'Incomplete installed binding trace');
  try {
    return { host, result: evaluate(plan, events, frames) };
  } catch (error) {
    if (error.constructor !== Error) throw error;
    return { host, result: { status: 'failed', reason: id + ' failed. ' + error.message } };
  }
}

export function bindingsResults(dir, platform, binary, ids = bindingsIds) {
  const root = join(dir, 'artifacts', platform);
  check(
    ids.length && ids.length === new Set(ids).size && ids.every((id) => plans.has(id)),
    'Unknown or duplicate installed binding result',
  );
  sameSet(new Set(readdirSync(root)), new Set(ids), 'Installed binding case folders');
  let host;
  const cases = ids.map((id) => {
    const folder = join(root, id);
    const [header, ...events] = file(folder, 'input.log')
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const frames = new Map(
      readdirSync(folder)
        .filter((name) => name !== 'input.log')
        .map((name) => [name, file(folder, name)]),
    );
    const actual = verifyBindingsTrace(id, header, events, frames, platform, binary);
    if (actual.host) {
      host ??= actual.host;
      check(equal(host, actual.host), 'Installed binding host mismatch on ' + platform);
    }
    return actual.result;
  });
  check(host, 'No complete installed binding process on ' + platform);
  return { host, cases };
}
