import { isDeepStrictEqual as equal } from 'node:util';
import { check, sha256 } from './source.mjs';
import { crop } from './editor-display-installed.mjs';

const original = '!α🦆\n!ββé\n!三四五六';
const lines = 'A\nBB\nCCC';
const split = '!A\n!BB\n!CCC';
const committed = '!Ax\n!BBx\n!CCCx';
const copied = 'α🦆\nββé\n三四五六';
const unicode = "SELECT 'é🦆'\n-- 漢字";
const changed = "SELECT 'かな'\n-- 漢字";
const neighbor = 'SELECT 91 AS unmodified';
const denied = 'Clipboard unavailable. Check permissions and retry.';
const count = (text) => [...text].length;
// Adding a cursor retains Monaco's first selection as the primary one.
const range = [1, count(original.split('\n')[0])];

export function inputActions({ edit, click, focus, key, frame }) {
  const select = focus('ctrl+Home Right ctrl+shift+Down ctrl+shift+Down shift+End', {
    frame: 'selection.png',
  });
  const copy = { op: 'copy', key: 'ctrl+c' };
  const owner = (denied) => ({ op: 'provider', text: lines, denied });
  const read = { op: 'paste-lines', allow: true, flush: 'sql', frame: 'pasted.png' };
  const keys = (shortcut) => key(shortcut, { readClipboard: true });
  const multi = { 'Neighbor.sql': neighbor, 'Probe.sql': original };
  return {
    'editor.multiple': edit(
      multi,
      select,
      copy,
      owner(false),
      read,
      keys('F1 f o c u s space n e x t Return'),
      keys('x'),
      keys('ctrl+z'),
      keys('ctrl+z'),
      keys('ctrl+y'),
      keys('ctrl+z'),
      copy,
      key(
        'F1 f o c u s space p r e v i o u s Return End ' + Array(7).fill('shift+Left').join(' '),
        { frame: 'overlap.png' },
      ),
      key('q', { ...frame, flush: 'sql' }),
      key('ctrl+z', { flush: 'sql' }),
      copy,
      click('Neighbor', { flush: 'tab', name: 'Neighbor' }),
    ),
    'editor.clipboard': edit(
      multi,
      select,
      owner(true),
      { op: 'paste-lines', wait: denied, ...frame },
      read,
      key('ctrl+z', { readClipboard: true, flush: 'sql' }),
      copy,
      { op: 'quit' },
      { op: 'launch', denyCut: true },
      { ...select, frame: 'cut-selection.png' },
      { op: 'cut-unavailable', wait: denied, frame: 'denied-cut.png' },
      key('ctrl+z'),
    ),
    'editor.ime': edit(
      { 'Neighbor.sql': neighbor, 'Probe.sql': unicode },
      focus('ctrl+Home End Left shift+Left shift+Left', { frame: 'before.png' }),
      { op: 'compose', keys: [...'nihonn'], begin: true, frame: 'preedit.png' },
      { op: 'compose', keys: ['Escape'], frame: 'cancel.png' },
      { op: 'compose', keys: [...'kana', 'Return'], end: true, flush: 'sql', ...frame },
      key('ctrl+z', { flush: 'sql', frame: 'undo.png' }),
      key('ctrl+z'),
      click('Neighbor', { flush: 'tab', name: 'Neighbor' }),
      click('Probe', { flush: 'tab', name: 'Probe' }),
    ),
  };
}

export function inputScenarios({ active, shows, receipt }) {
  function field(event, text, caret, selection = null) {
    check(
      event.editor?.focused &&
        event.editor.text === text &&
        event.editor.caret === caret &&
        equal(event.editor.selection, selection),
      'Unexpected text, focus, caret or selection during ' + JSON.stringify(event.command),
    );
  }
  function unchanged(events) {
    for (const event of events) {
      const other = event.state?.tabs.find((t) => t.name === 'Neighbor');
      check(
        other?.sql === neighbor && !other.versions.length,
        'An edit leaked into another document',
      );
    }
  }
  function pasted(owner, read) {
    check(
      owner.pid > 0 &&
        owner.pid === read.pid &&
        equal(owner.audit, ['owned']) &&
        read.mode === 0o600 &&
        read.audit.includes('sent ' + sha256(lines)) &&
        read.clipboard === lines,
      'The independent owner did not serve an approved multiline paste',
    );
    field(read, split, count('!A'));
    check(active(read).sql === split, 'Pasted SQL was not saved');
  }
  function clipboard(events) {
    const [
      open,
      selected,
      owner,
      refusal,
      read,
      undo,
      copy,
      closed,
      restart,
      selection,
      cut,
      noUndo,
      exit,
    ] = events;
    unchanged(events);
    for (const event of [selected, owner, refusal, undo, copy])
      field(event, original, range[1], range);
    check(
      owner.mode === 0 &&
        refusal.mode === 0 &&
        refusal.pid === owner.pid &&
        refusal.audit.includes('refused 13') &&
        !refusal.audit.some((s) => s.startsWith('sent ')) &&
        shows(refusal, denied) &&
        equal(active(selected), active(refusal)),
      'Read permission failure changed the script or lacked feedback',
    );
    pasted(owner, read);
    const refusalLabel =
      open.display === 'x11'
        ? 'editor test: rejecting selection ownership'
        : 'editor test: clipboard manager unavailable';
    for (const event of [selection, cut, noUndo]) field(event, original, range[1], range);
    check(
      open.noSelection === false &&
        restart.noSelection === true &&
        equal(cut.fault, [refusalLabel]) &&
        cut.before === 'prior clipboard' &&
        cut.after === cut.before &&
        shows(cut, denied) &&
        [restart, selection, cut, noUndo, exit].every((e) => equal(active(e), active(closed))),
      'The refused cut changed the selection, clipboard or history, or did not encounter the expected host failure',
    );
    check(
      !shows(read, denied) &&
        undo.clipboard === lines &&
        copy.plain === copied &&
        active(exit).sql === original,
      'The retry left a stale message, changed the clipboard or dropped a cursor during undo',
    );
    return receipt(
      'The external provider refused access with EACCES. The editor preserved the three selected strings and showed the retry guidance.',
      'The same owner served ' +
        sha256(lines) +
        ' after permission was restored. Undo restored the selection. A separate cut with no system clipboard preserved both SQL and the prior clipboard.',
    );
  }
  function multiple(events) {
    const [
      ,
      selected,
      copy,
      owner,
      read,
      first,
      suffix,
      back,
      undo,
      redo,
      secondUndo,
      restored,
      overlap,
      merged,
      reverted,
      combined,
      other,
      exit,
    ] = events;
    unchanged(events);
    for (const event of [selected, copy, owner, undo, secondUndo, restored])
      field(event, original, range[1], range);
    check(
      copy.plain === copied && restored.plain === copied,
      'The three original selections did not round-trip',
    );
    pasted(owner, read);
    const second = count('!A\n!BB');
    field(first, split, second);
    field(suffix, committed, count('!Ax\n!BBx'));
    field(back, split, second);
    field(redo, split, second);
    for (const event of [first, suffix, back, undo, redo, secondUndo])
      check(event.clipboard === lines, 'An edit changed the clipboard');
    check(
      overlap.editor.selection?.[0] > 0 && overlap.editor.selection[1] === count(original),
      'Missing backwards cross-line selection',
    );
    field(merged, 'q', 1);
    check(
      reverted.editor.text === original &&
        equal(reverted.editor.selection, overlap.editor.selection) &&
        reverted.editor.caret === overlap.editor.caret &&
        combined.plain === original,
      'Overlaps did not merge or undo lost the source spans',
    );
    check(
      active(other).sql === neighbor &&
        exit.state.tabs.find((t) => t.name === 'Probe')?.sql === original,
      'The wrong SQL persisted after a tab change',
    );
    return receipt(
      'Three unequal Unicode selections copied ' +
        Buffer.byteLength(copied) +
        ' bytes and received one line each. A shared suffix followed the switch to the second cursor.',
      'Undo and redo restored the original spans. The overlapping ranges collapsed into one replacement and a final undo recovered all ' +
        Buffer.byteLength(original) +
        ' bytes.',
    );
  }
  function ime(events, readFrame) {
    const [, before, preedit, cancel, commit, undo, again, other, back, exit] = events;
    unchanged(events);
    const selection = [8, 11];
    for (const e of [before, preedit, cancel, undo, again]) field(e, unicode, 8, selection);
    for (const e of [preedit, cancel, commit])
      check(
        e.pid > 0 &&
          e.pid === preedit.pid &&
          e.engine === 'mozc' &&
          e.modules.some((name) => name.includes('mozc')),
        'The desktop input engine was not active',
      );
    const image = (e) => sha256(crop(e, readFrame, before.editor.rect));
    check(
      image(preedit) !== image(before) && image(cancel) === image(before),
      'The preedit was invisible or left pixels after cancellation',
    );
    check(
      [before, preedit, cancel].every(
        (e) => !active(e).versions.length && active(e).sql === unicode,
      ),
      'Preedit changed or versioned the buffer',
    );
    field(commit, changed, 10);
    check(
      active(commit).sql === changed &&
        active(undo).sql === unicode &&
        active(other).sql === neighbor &&
        back.editor.text === unicode &&
        active(exit).sql === unicode &&
        !active(exit).versions.some((v) => ![unicode, changed].includes(v.content)),
      'The committed composition or its undo leaked text into history or the other script',
    );
    return receipt(
      'Mozc drew preedit over the selected combining character and emoji, then cancellation restored the exact editor pixels.',
      'The commit inserted かな once. A single undo restored the Unicode selection and further undo found no provisional edits.',
    );
  }
  return { 'editor.clipboard': clipboard, 'editor.multiple': multiple, 'editor.ime': ime };
}
