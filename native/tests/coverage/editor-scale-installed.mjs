import { isDeepStrictEqual as equal } from 'node:util';
import { check, sha256 } from './source.mjs';
import { rangeLabel } from './editor-flow-installed.mjs';
import { crop } from './editor-display-installed.mjs';

const layoutFirst = 'WITH item AS (\n  SELECT abs((42)) AS amount\n)\nSELECT amount FROM item;\n';
const row = '-- retained row\n';
const longLine =
  "SELECT ((length('" + '0123456789abcdefghijklmnopqrstuvwxyz'.repeat(4000) + "'))) AS total;";
const layout = layoutFirst + row.repeat(99995) + longLine;
const statement = 'WITH recent AS (\n  SELECT abs((42)) AS amount\n)\nSELECT amount FROM recent;';
const head = statement + '\nSELECT 17 AS other;\n-- ';
const payload = (n) => head + 'document-size '.repeat(Math.ceil(n / 14)).slice(0, n - head.length);
const low = payload(49999);
const above = payload(50001);
const multi = payload(2 * 1024 * 1024 + 971);
const renamed = multi.replaceAll('recent', 'updated');

const good = 'SELECT 8 AS stable;';
const probe = 'SELECT d.reg FROM data AS d';
const latest = "SELECT '🦆', d.reg FROM data AS d";
// Large enough that analysis still runs when the driver has located its status.
const old = 'SELECT d.region_old FROM data AS d;\n'.repeat(20_000) + 'SELECT (';
const after = latest.replace('d.reg', 'd.region_new');
const offset = (sql) => [...sql.split(' FROM ')[0]].length;
const time = (event) => Math.ceil((event.end - event.begin) / 1e6);
const mib = 1024 * 1024;
// Includes launching the desktop input helper and polling AT-SPI, distinct
// from the present-to-present budgets measured by tests/performance.md.
export function editorMeasurements(events) {
  const metrics = { paste: [], keys: [], hit: [], run: [], peak: 0 };
  for (const [i, e] of events.entries()) {
    const op = e.command.op;
    if (!['aim', 'load', 'timed', 'run'].includes(op)) continue;
    const prior = events[i - 1];
    const { VmRSS, VmHWM } = e.memory ?? {};
    check(
      Number.isSafeInteger(VmRSS) &&
        Number.isSafeInteger(VmHWM) &&
        VmRSS > 0 &&
        VmRSS <= VmHWM &&
        VmHWM < 1024 * mib,
      'Missing resident memory or process over the 1024 MiB ceiling',
    );
    metrics.peak = Math.max(metrics.peak, Math.ceil(VmHWM / mib));
    let previous = prior.ns;
    function interval(sample, list, limit) {
      check(
        Number.isSafeInteger(sample.begin) &&
          Number.isSafeInteger(sample.end) &&
          previous < sample.begin &&
          sample.begin < sample.end &&
          sample.end < e.ns,
        'Invalid input timing for ' + op,
      );
      const ms = time(sample);
      check(ms <= limit, op + ' took ' + ms + ' ms, exceeding ' + limit + ' ms');
      metrics[list].push(ms);
      previous = sample.end;
    }
    if (op === 'timed') {
      check(e.command.keys.length === e.samples.length, 'Missing keyboard timing');
      let at = prior.editor.caret;
      for (const sample of e.samples) {
        interval(sample, 'keys', 500);
        check(
          Number.isSafeInteger(sample.after) &&
            sample.after >= 0 &&
            at === sample.before &&
            sample.after !== sample.before,
          'A measured keystroke did not move the caret',
        );
        at = sample.after;
      }
      check(at === e.editor.caret, 'Measured and final carets disagree');
    } else if (op === 'aim') {
      interval(e, 'hit', 1500);
      const [left, top, width, height] = prior.editor.rect;
      const screen = ([x, y]) => [left + x + (x < 0 ? width : 0), top + y + (y < 0 ? height : 0)];
      check(
        equal(e.bounds, prior.editor.rect) &&
          equal(e.start, screen(e.command.start)) &&
          equal(e.finish, e.command.end ? screen(e.command.end) : null) &&
          e.offset === e.editor.caret,
        'Pointer did not reach the recorded target in the editor',
      );
    } else interval(e, op === 'run' ? 'run' : 'paste', 5000);
  }
  return metrics;
}
function lineColumn(sql, offset) {
  const lines = sql.slice(0, offset).split('\n');
  return 'Ln ' + lines.length + ', Col ' + (lines.at(-1).length + 1);
}
const moved = (event, offsets) =>
  equal(
    event.samples.map((s) => s.after),
    offsets,
  );
const snap = (text) =>
  text.length < 16384
    ? text
    : {
        bytes: Buffer.byteLength(text),
        sha256: sha256(text),
        head: text.slice(0, 60),
        tail: text.slice(-60),
      };

export function scaleInputs({ edit, click, bindData, key, focus, paste, frame }) {
  const aliases = {
    'before.csv': 'region_old\nfirst\n',
    'after.csv': 'region_new\nsecond\n',
    'Other.sql': good,
    'Probe.sql': probe,
  };
  const at = focus('ctrl+Home End' + ' Left'.repeat(' FROM data AS d'.length));
  const control = click('Set data  ▾', { wait: 'Source for the data alias' });
  const tab = (name) => click(name, { name, flush: 'tab', settle: 450 });
  const timed = (keys) => ({ op: 'timed', keys: keys.split(' ') });
  const aim = (name, start, extra = {}) => ({ op: 'aim', name, start, ...extra });
  const load = (source, extra = {}) => ({ op: 'load', source, ...extra });
  return {
    'editor.layout': edit(
      { 'Probe.sql': layout },
      focus('ctrl+Home', { frame: 'start.png' }),
      key('End Left ctrl+shift+backslash', { frame: 'partner.png' }),
      key('ctrl+Home ctrl+shift+bracketleft', { frame: 'folded.png' }),
      aim('select', [96, 11], { end: [128, 33], ...frame }),
      { op: 'copy', key: 'ctrl+c' },
      key('ctrl+Home ctrl+shift+bracketright', { frame: 'unfolded.png' }),
      { op: 'window', size: [1152, 764], frame: 'compact.png' },
      focus('ctrl+End', { frame: 'wrapped.png' }),
      key('alt+z', { flush: 'preferences', frame: 'wide.png' }),
      aim('pan', [-80, -12], { pan: -1, frame: 'pan.png' }),
      aim('hit', [-96, -12]),
      focus('ctrl+Home shift+F10', { wait: 'Minimap' }),
      click('Minimap', { flush: 'preferences' }),
      key('Escape'),
      aim('map', [-30, 88], { frame: 'middle.png' }),
      aim('row', [118, 11]),
      key('ctrl+Home' + ' ctrl+minus'.repeat(6), { flush: 'preferences', frame: 'small.png' }),
      aim('small', [130, 8]),
      focus('ctrl+Home ctrl+0', { flush: 'preferences', frame: 'regular.png' }),
      aim('regular', [130, 11]),
      focus('ctrl+Home' + ' ctrl+equal'.repeat(26), { flush: 'preferences', frame: 'large.png' }),
      aim('large', [130, 24]),
      key('ctrl+0 alt+z', { flush: 'preferences' }),
      timed('ctrl+End ctrl+Home ctrl+End ctrl+Home ctrl+End ctrl+Home'),
    ),
    'editor.large-analysis': {
      ...edit(
        { 'Other.sql': good, 'Probe.sql': 'SELECT 7' },
        focus('ctrl+Home'),
        load('low'),
        timed('x y z'),
        key('ctrl+z'),
        load('above'),
        timed('x y z'),
        key('ctrl+z'),
        load('multi', { ...frame }),
        timed('x y z'),
        key('ctrl+z', { flush: 'sql' }),
        timed('ctrl+Home ctrl+End ctrl+Home'),
        aim('click', [100, 11]),
        key('ctrl+Home' + ' Right'.repeat(7) + ' F1'),
        paste('Show hover', 'Search editor commands'),
        key('Return', { frame: 'hover.png' }),
        key('Escape'),
        focus('ctrl+Home ctrl+shift+o', {
          wait: 'Filter statements, prefix with : to group',
          frame: 'outline.png',
        }),
        key('Escape'),
        focus('ctrl+Home ctrl+shift+bracketleft Down', { frame: 'fold.png' }),
        key('ctrl+Home ctrl+shift+bracketright' + ' Right'.repeat(7) + ' F2', {
          wait: 'New CTE name',
        }),
        paste('updated', 'New CTE name'),
        key('Return', { frame: 'rename.png' }),
        focus('ctrl+z', { flush: 'sql' }),
        key('ctrl+End Return s e l ctrl+space', {
          wait: 'Resize suggestions',
          settle: 1050,
          frame: 'hint.png',
        }),
        key('x', { settle: 350, frame: 'changed.png' }),
        key('Escape ctrl+z ctrl+z ctrl+z', { flush: 'sql' }),
        tab('Other'),
        tab('Probe'),
        focus('ctrl+Home'),
        { op: 'run', target: 'Run current', frame: 'run.png' },
      ),
      payloads: { low, above, multi },
    },
    'editor.stale': {
      ...edit(
        aliases,
        control,
        bindData('before'),
        at,
        key('ctrl+space', { wait: 'Resize suggestions', frame: 'before.png' }),
        key('Escape'),
        { op: 'race', source: 'invalid', revision: latest },
        click('data  ·  before  ▾', { wait: 'Source for the data alias' }),
        bindData('after'),
        tab('Other'),
        focus('ctrl+Home', { settle: 1340, frame: 'other.png' }),
        tab('Probe'),
        at,
        key('ctrl+space', { wait: 'Resize suggestions', ...frame }),
        key('Tab', { flush: 'sql' }),
        key('ctrl+z', { flush: 'sql' }),
        key('ctrl+space', { wait: 'Resize suggestions', frame: 'again.png' }),
        key('Escape'),
        tab('Other'),
        tab('Probe'),
      ),
      payloads: { invalid: old },
    },
  };
}

export function scaleScenarios({ active, shows, receipt }) {
  function stale(events) {
    const [
      ,
      ,
      ,
      placed,
      first,
      ,
      race,
      ,
      rebound,
      other,
      stable,
      returned,
      at,
      menu,
      accepted,
      undo,
      again,
      ,
      revisit,
      back,
      exit,
    ] = events;
    const suggests = (e, name, wrong) =>
      shows(e, 'Resize suggestions') &&
      e.view.some((n) => n.includes(name)) &&
      !e.view.some((n) => n.includes(wrong));
    check(
      placed.editor.caret === offset(probe) &&
        active(first).binding === 'before' &&
        suggests(first, 'region_old', 'region_new'),
      'Missing original catalog completion',
    );
    check(
      equal(race.payload, snap(old)) &&
        race.pending === 'Checking SQL…' &&
        race.end <= race.observed &&
        race.observed < race.revision.begin &&
        race.revision.begin < race.revision.end &&
        race.revision.payload === latest &&
        race.editor.text === latest &&
        race.memory.VmRSS > 0,
      'No in-flight analysis was interrupted by the new document',
    );
    check(
      [other, stable, revisit].every(
        (e) =>
          active(e).name === 'Other' &&
          e.editor.text === good &&
          !e.view.some(
            (n) =>
              n.includes('PARSE_ERROR') || n.includes('region_old') || n.includes('region_new'),
          ),
      ),
      'A stale parse error or completion escaped into the neighboring tab',
    );
    check(
      [rebound, returned, at, menu, undo, again, back].every(
        (e) =>
          e.editor.text === latest &&
          active(e).binding === 'after' &&
          !e.view.some((n) => n.includes('PARSE_ERROR') || n.includes('region_old')),
      ) &&
        [menu, again].every(
          (e) => e.editor.caret === offset(latest) && suggests(e, 'region_new', 'region_old'),
        ) &&
        accepted.editor.text === after &&
        active(exit).sql === latest,
      'The editor used stale text, catalog or diagnostics',
    );
    return receipt(
      'Replaced ' +
        Buffer.byteLength(old) +
        ' invalid bytes while analysis was pending and changed the active binding. Reopened completion twice after switching tabs.',
      'Both lists offered region_new alone. The original tab kept SHA-256 ' +
        sha256(latest) +
        ' and the second tab remained unchanged.',
    );
  }
  function viewport(events, readFrame) {
    const [
      open,
      start,
      partner,
      folded,
      select,
      copy,
      unfolded,
      compact,
      wrapped,
      wide,
      pan,
      hit,
      ,
      ,
      dismiss,
      map,
      middle,
      smallFont,
      small,
      regularFont,
      regular,
      largeFont,
      large,
      restored,
      jumps,
      exit,
    ] = events;
    const digest = snap(layout);
    const perf = editorMeasurements(events);
    const image = (e) => sha256(crop(e, readFrame, e.editor.rect));
    const located = (e) => shows(e, lineColumn(layout, e.editor.caret));
    check(
      events.every(
        (e) =>
          active(e).id === active(open).id &&
          equal(active(e).sql, digest) &&
          (!e.editor || equal(e.editor.text, digest)) &&
          !active(e).versions.length,
      ),
      'The original 100000-line document or its history changed',
    );
    check(
      start.editor.caret === 0 &&
        partner.editor.caret === layoutFirst.indexOf('\n)') + 1 &&
        folded.editor.caret === 0 &&
        unfolded.editor.caret === 0 &&
        image(folded) !== image(unfolded) &&
        image(start) === image(unfolded),
      'Matching the outer bracket, folding or unfolding changed the initial view',
    );
    const [from, to] = select.editor.selection ?? [];
    // The statement and its CTE begin on the same line. The outer fold
    // includes the SELECT, so the next displayed line is the first comment.
    const visible = layoutFirst.length;
    check(
      from > 0 &&
        from < layoutFirst.indexOf('\n') &&
        to > visible &&
        to < visible + row.length &&
        select.editor.caret === to &&
        located(select) &&
        equal(copy.editor.selection, [from, to]) &&
        copy.plain === layout.slice(from, to) &&
        copy.plain.includes('  SELECT abs((42)) AS amount\n)\nSELECT amount FROM item;\n'),
      'Drag across the fold lost hidden SQL, indentation or range endpoints',
    );
    check(
      equal(compact.window.slice(2), compact.command.size) &&
        compact.editor.rect[2] < unfolded.editor.rect[2] &&
        [wrapped, wide, pan].every((e) => e.editor.caret === layout.length && located(e)) &&
        wrapped.state.prefs.wrap &&
        !wide.state.prefs.wrap &&
        image(wrapped) !== image(wide) &&
        image(wide) !== image(pan) &&
        hit.editor.caret > layout.length - 100 &&
        hit.editor.caret < layout.length - 4 &&
        located(hit),
      'Resizing, wrapping, horizontal pan or hit testing failed on the long final line',
    );
    const rows = map.editor.rect[3] / 22;
    const first =
      Math.floor((map.command.start[1] * 100000) / map.editor.rect[3]) - Math.floor(rows / 2);
    const begin = layoutFirst.length + (first - 4) * row.length;
    check(
      map.state.prefs.minimap &&
        map.editor.caret === dismiss.editor.caret &&
        middle.editor.caret > begin &&
        middle.editor.caret < begin + row.length &&
        located(middle),
      'The minimap did not navigate to the expected document row',
    );
    for (const [before, after, size] of [
      [smallFont, small, 8],
      [regularFont, regular, 14],
      [largeFont, large, 40],
    ]) {
      check(
        after.state.prefs.font_size === size &&
          after.editor.rect[3] % (size + 8) === 0 &&
          before.editor.caret === 0 &&
          after.editor.caret > 0 &&
          after.editor.caret < layoutFirst.indexOf('\n') &&
          located(after),
        'Wrong font, first-line hit or caret status at size ' + size,
      );
    }
    check(
      small.editor.caret > regular.editor.caret &&
        regular.editor.caret > large.editor.caret &&
        moved(jumps, [layout.length, 0, layout.length, 0, layout.length, 0]) &&
        [restored, exit].every((e) => e.state.prefs.wrap && e.state.prefs.font_size === 14),
      'Zoom stops or repeated end/home jumps disagreed with the document',
    );
    return receipt(
      'Selected characters ' +
        from +
        '–' +
        to +
        ' across the fold, navigated to line ' +
        (first + 1) +
        ' with the minimap and checked the same x coordinate at 8, 14 and 40 points.',
      'Preserved SHA-256 ' +
        digest.sha256 +
        '. End/Home latencies in ms were ' +
        perf.keys.join(', ') +
        '. Slowest pointer gesture took ' +
        Math.max(...perf.hit) +
        ' ms. Peak RSS ' +
        perf.peak +
        ' MiB.',
    );
  }
  function large(events) {
    const perf = editorMeasurements(events);
    const digest = snap(multi);
    const match = (e, sql) => equal(e.editor?.text, snap(sql));
    for (const [i, sql] of [low, above, multi].entries()) {
      const [paste, typed, undo] = events.slice(2 + i * 3);
      check(
        equal(paste.payload, snap(sql)) &&
          match(paste, sql) &&
          paste.editor.caret === sql.length &&
          moved(typed, [sql.length + 1, sql.length + 2, sql.length + 3]) &&
          match(typed, sql + 'xyz') &&
          match(undo, sql) &&
          undo.editor.caret === sql.length,
        'Paste, typing or undo failed for ' + sql.length + ' characters',
      );
    }
    const [
      jumps,
      click,
      ,
      ,
      hover,
      ,
      outline,
      ,
      fold,
      ,
      ,
      rename,
      undo,
      menu,
      revision,
      restored,
      other,
      back,
      at,
      run,
      exit,
    ] = events.slice(11);
    check(
      moved(jumps, [0, multi.length, 0]) &&
        click.editor.caret > 0 &&
        click.editor.caret < statement.indexOf('\n') &&
        shows(click, lineColumn(multi, click.editor.caret)) &&
        match(hover, multi) &&
        hover.view.some(
          (n) => n.includes('CTE  recent') && n.includes('Line 1') && n.includes('1 references'),
        ),
      'A large-document jump, hit or hover did not target the known CTE',
    );
    const second = head.indexOf('SELECT 17');
    const spans = [
      { start: 0, end: statement.length - 1 },
      { start: second, end: head.indexOf(';', second) },
    ];
    check(
      equal(outline.editor.text, digest) &&
        outline.symbols.length === 2 &&
        spans.every((span, i) =>
          outline.symbols[i].endsWith('    Statement ' + (i + 1) + '    ' + rangeLabel(head, span)),
        ) &&
        fold.editor.caret === statement.length + 1 &&
        shows(fold, 'Ln 5, Col 1') &&
        match(rename, renamed) &&
        match(undo, multi) &&
        equal(active(undo).sql, digest),
      'Outline, folding, CTE rename or grouped undo changed the wrong ranges',
    );
    check(
      match(menu, multi + '\nsel') &&
        shows(menu, 'Resize suggestions') &&
        menu.view.some((n) => n.includes('Tab to accept')) &&
        match(revision, multi + '\nselx') &&
        !shows(revision, 'Resize suggestions') &&
        !revision.view.some((n) => n.includes('Tab to accept')) &&
        [restored, back, at, run].every((e) => match(e, multi) && equal(active(e).sql, digest)) &&
        other.editor.text === good &&
        active(other).name === 'Other' &&
        at.editor.caret === 0 &&
        !at.editor.selection,
      'A stale suggestion survived typing or resuming a tab restored an obsolete document',
    );
    for (const e of events) {
      const neighbor = e.state.tabs.find((t) => t.name === 'Other');
      check(
        e.state.tabs.length === 2 &&
          neighbor?.sql === good &&
          !neighbor.versions.length &&
          !neighbor.rows.length &&
          !neighbor.headers.length,
        'Background processing touched the neighboring script',
      );
      if (e.ns >= run.ns) continue;
      check(
        e.state.tabs.every(
          (t) => !t.rows.length && !t.headers.length && !t.versions.some((v) => v.kind === 'run'),
        ) && !e.view.some((n) => n === 'Query running' || n.startsWith('Result grid.')),
        'Background analysis executed user SQL',
      );
    }
    check(
      [run, exit].every(
        (e) =>
          active(e).name === 'Probe' &&
          equal(active(e).sql, digest) &&
          equal(active(e).rows, [['42']]) &&
          equal(active(e).headers, ['amount']) &&
          equal(active(e).versions.at(-1)?.content, digest),
      ) &&
        active(run).recent !== active(at).recent &&
        shows(run, 'Result grid. 1 row. 1 column. Use arrow keys to select a cell.', '42'),
      'Run current did not return and save only the first statement result',
    );
    return receipt(
      'Measured paste times of ' +
        perf.paste.join(', ') +
        ' ms at ' +
        [low.length, above.length, multi.length].join(', ') +
        ' bytes. Key latencies in ms were ' +
        perf.keys.join(', ') +
        '. Pointer hit took ' +
        perf.hit[0] +
        ' ms. Peak RSS ' +
        perf.peak +
        ' MiB.',
      'Hover, outline, fold, rename, undo and tab changes retained SHA-256 ' +
        digest.sha256 +
        '. Only Run current executed SQL, returning 42 in ' +
        perf.run[0] +
        ' ms.',
    );
  }
  return { 'editor.stale': stale, 'editor.layout': viewport, 'editor.large-analysis': large };
}
