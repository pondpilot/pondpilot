import { isDeepStrictEqual as equal } from 'node:util';
import { rangeLabel } from './editor-flow-installed.mjs';
import { check, read, sha256 } from './source.mjs';

const pinned = JSON.parse(read('native/tests/editor-format.json'));
const fixtures = JSON.parse(read('native/tests/editor-cases.json'));
const fixes = JSON.parse(read('native/tests/editor-fixes.json'));
const sample = (id) => fixtures.find((f) => f.id === id).sql;
const valid = pinned.find((f) => f.sql.startsWith('select date '));
const invalid = pinned.find((f) => f.sql === "select 'unterminated");
const setup = 'SELECT region, order_month FROM data';
const regions = 'region,order_month\nEast,2025-05-01\n';
const source =
  "WITH recent AS (SELECT region, order_month FROM data)\nSELECT '🦆', d. FROM recent d\n-- d.";
const statements = [
  'WITH "order summary" AS (SELECT 1 AS n)\nSELECT n FROM "order summary";',
  'CREATE TABLE "book sales" (n INTEGER);',
  'INSERT INTO "book sales" VALUES (1);',
  'SELECT n FROM "book sales";',
];
const outline = statements.join('\n');
const nested = "SELECT substr(lower('A,B'), 2, 3)";
const filter = 'Filter statements, prefix with : to group';
const lint = sample('lint');
const malformed = sample('malformed');
const contract = '41f6cfca022aaefc';
const unicode = fixtures.find((f) => f.id === 'utf8-offset');
const formatUnicode = pinned.find((f) => f.sql.includes('🦆'));
const fixAll = { sql: 'SELECT 1+2 AS x', all: 'SELECT 1 + 2 AS x\n' };

export function analysisInputs({ key, focus, paste, click, bindData, edit, start, stop, frame }) {
  const settings = (section, target) => [
    click('Settings', { wait: 'Search settings' }),
    click(section),
    click(target, { flush: 'preferences' }),
    click('Close   Esc', { wait: 'SQL editor' }),
  ];
  const severity = (target) => settings('SQL Linting', target);
  const left = 'Left '.repeat(' FROM recent d'.length).trim();
  return {
    [contract]: edit(
      { 'regions.csv': regions, 'Probe.sql': unicode.sql },
      click('Set data  ▾', { wait: 'Source for the data alias' }),
      bindData('regions'),
      focus('ctrl+End' + ' Left'.repeat(' FROM data d'.length) + ' ctrl+space', {
        wait: 'Resize suggestions',
        frame: 'completion.png',
      }),
      key('x', { settle: 460, frame: 'revision.png' }),
      key('Escape ctrl+z'),
      key('ctrl+space', { wait: 'Resize suggestions' }),
      key('Tab', { flush: 'sql' }),
      key('ctrl+z'),
      paste(lint, 'SQL editor', { settle: 450 }),
      focus('ctrl+Home', { wait: '3 info' }),
      click('3 info', { wait: 'Fix', frame: 'marker.png' }),
      click('Fix', { wait: 'Applied fixes', ...frame }),
      focus('ctrl+z'),
      paste(formatUnicode.sql),
      click('Format', { wait: 'SQL formatted', frame: 'formatted.png' }),
      focus('ctrl+z'),
      paste(invalid.sql),
      click('Format', { wait: 'Unclosed string', frame: 'malformed.png' }),
      focus('ctrl+z', { flush: 'sql' }),
    ),
    'editor.completion': edit(
      { 'regions.csv': regions, 'Probe.sql': setup },
      click('Set data  ▾', { wait: 'Source for the data alias' }),
      bindData('regions'),
      { op: 'run', target: 'Run all', wait: 'Refresh' },
      paste(source),
      focus('ctrl+Home Down End ' + left),
      key('r e g', { settle: 400, ...frame }),
      key('Escape'),
      key('ctrl+space', { settle: 300, frame: 'manual.png' }),
      key('Tab'),
      key('ctrl+End r e g', { settle: 400 }),
      key('ctrl+space', { settle: 300, frame: 'comment.png' }),
      key('Escape'),
    ),
    'editor.format-run': edit(
      { 'Probe.sql': valid.sql },
      ...settings('SQL Editor', 'Format on run'),
      { op: 'run', target: 'Run all', wait: 'Refresh', ...frame },
      focus('ctrl+z'),
      paste(invalid.sql),
      click('Format', { frame: 'malformed.png' }),
      focus('ctrl+z'),
    ),
    'editor.functions': edit(
      { 'Probe.sql': nested },
      focus('ctrl+Home' + ' Right'.repeat(9)),
      key('F1'),
      paste('Show hover', 'Search editor commands'),
      key('Return', { frame: 'hover.png' }),
      key('Escape'),
      focus('ctrl+End Left Left Left Left Left ctrl+shift+space', {
        wait: 'Next overload',
        ...frame,
      }),
      click('Next overload', { wait: '2/2', frame: 'alternate.png' }),
      click('Previous overload', { wait: '1/2' }),
      click('Next overload', { wait: '2/2' }),
      focus('Right Right Right', { frame: 'last.png' }),
      key('Escape'),
    ),
    'editor.outline': edit(
      { 'Probe.sql': outline },
      focus('ctrl+Home ctrl+shift+o', { wait: filter, ...frame }),
      key('Down Right'),
      key('Down Right'),
      key('Down Right'),
      paste(':order summary', filter),
      key('Return'),
      focus('Right Right Right Right Right Right Right', { wait: '1 reference' }),
      click('1 reference', { wait: 'Dismiss references', frame: 'references.png' }),
      key('Escape'),
      focus('ctrl+End'),
      key('F1'),
      key('Escape'),
      focus('ctrl+g'),
      paste('2:3', 'Line or line:column'),
      key('Return'),
      focus('ctrl+shift+o', { wait: filter }),
      paste('insert', filter),
      key('Return', { frame: 'target.png' }),
      focus('shift+End'),
    ),
    'editor.lint': edit(
      { 'Probe.sql': lint },
      focus('ctrl+Home', { settle: 350 }),
      click('3 info', { wait: 'Fix', ...frame }),
      click('Fix'),
      focus('ctrl+z'),
      paste(fixAll.sql, 'SQL editor', { settle: 300 }),
      click('3 info', { wait: 'Fix all' }),
      click('Fix all', { wait: 'Applied fixes' }),
      focus('ctrl+z'),
      paste(malformed, 'SQL editor', { settle: 300 }),
      ...severity('Errors only'),
      click('1 error', { wait: 'PARSE_ERROR' }),
      key('Escape'),
      paste(sample('alias'), 'SQL editor', { settle: 300 }),
      ...severity('Errors & Warnings'),
      click('1 warning', { wait: 'LINT_AL_001' }),
      key('Escape'),
      ...severity('All'),
      click('1 warning · 1 info', { wait: 'LINT_AL_001' }),
      click('Disable rule'),
      stop,
      start,
      focus('ctrl+Home', { settle: 350, frame: 'restored.png' }),
    ),
  };
}
export function analysisScenarios({ active, shows, receipt }) {
  function ranOnce(events, index, sql, headers, rows) {
    const before = events.slice(0, index);
    const result = events[index];
    check(
      before.every(
        (e) =>
          !active(e).rows.length &&
          !active(e).versions.length &&
          active(e).recent === active(events[0]).recent &&
          !e.view.some((n) => n.startsWith('Result grid.')),
      ),
      'The seed script ran before the explicit command',
    );
    check(
      active(result).recent !== active(events[0]).recent &&
        events.slice(index).every(
          (e) =>
            active(e).id === active(events[0]).id &&
            active(e).recent === active(result).recent &&
            equal(active(e).headers, headers) &&
            equal(active(e).rows, rows) &&
            equal(
              active(e)
                .versions.filter((v) => v.kind === 'run')
                .map((v) => v.content),
              [sql],
            ),
        ),
      'The deliberate run did not produce the expected result, or a later edit executed',
    );
  }

  function formatOnRun(events) {
    const [open, , , , enabled, ran, undo, invalidInput, rejected, restored, exit] = events;
    check(
      !open.state.prefs.format_on_run &&
        open.editor.text === valid.sql &&
        enabled.editor.text === valid.sql &&
        events.slice(4).every((e) => e.state.prefs.format_on_run),
      'Format on run was not enabled for both inputs',
    );
    const timestamp = '2024-01-02 00:00:00';
    ranOnce(events, 5, valid.result, ['dt'], [[timestamp]]);
    check(
      ran.editor.text === valid.result &&
        shows(ran, 'dt, TIMESTAMP, column 1', timestamp) &&
        undo.editor.text === valid.sql &&
        invalidInput.editor.text === invalid.sql &&
        rejected.editor.text === invalid.sql &&
        shows(rejected, 'Unclosed string') &&
        restored.editor.text === valid.sql &&
        active(exit).sql === valid.sql,
      'The pinned formatter, malformed input or grouped undo differed from the original bytes',
    );
    return receipt(
      'Formatted and executed the pinned date expression once. DuckDB returned ' + timestamp + '.',
      'Undo restored SHA-256 ' +
        sha256(valid.sql) +
        '. The malformed input was rejected without another run.',
    );
  }

  function statementsInOutline(events) {
    const names = [
      'WITH "order summary"',
      'CREATE TABLE "book sales"',
      'INSERT INTO "book sales"',
      'SELECT FROM "book sales"',
    ];
    const lines = [1, 3, 4, 5];
    const label = (i) => {
      const start = outline.indexOf(statements[i]);
      return (
        names[i] +
        '    Line ' +
        lines[i] +
        '    Statement ' +
        (i + 1) +
        '    ' +
        rangeLabel(outline, { start, end: start + statements[i].length - 1 })
      );
    };
    for (const [i, line] of lines.entries()) {
      const entry = events[i + 1];
      check(
        entry.symbols.includes(label(i)) &&
          shows(
            entry,
            filter,
            i + 1 + ' of 4',
            'Line ' + line + '    Column 1    Right to open and keep searching',
            'Ln ' + line + ', Col 1',
          ) &&
          !entry.editor.focused,
        'The picker did not reveal the correct original statement ' + (i + 1),
      );
    }
    const [
      grouped,
      cte,
      link,
      panel,
      ,
      ending,
      picker,
      back,
      ,
      ,
      jump,
      ,
      filtered,
      navigated,
      selected,
      quit,
    ] = events.slice(5);
    const location = outline.indexOf('\n') + 3;
    check(
      shows(link, '1 reference') &&
        shows(panel, '1 of 2', 'Reference preview', 'Ln 1, Col 6', 'Ln 2, Col 15') &&
        [ending, picker, back].every((e) => e.editor.caret === outline.length) &&
        !picker.editor.focused &&
        back.editor.focused &&
        jump.editor.caret === location &&
        shows(jump, 'Ln 2, Col 3'),
      'CTE reference action or accessible cursor changed across a focus transfer',
    );
    const begin = outline.indexOf(statements[2]);
    const end = begin + statements[2].length;
    check(
      shows(grouped, '1 of 1') &&
        grouped.symbols.includes(label(0)) &&
        cte.editor.focused &&
        cte.editor.caret === 0 &&
        shows(filtered, '1 of 1') &&
        filtered.symbols.includes(label(2)) &&
        navigated.editor.focused &&
        navigated.editor.caret === begin &&
        equal(selected.editor.selection, [begin, end]) &&
        shows(selected, Array.from(statements[2]).length + ' selected') &&
        events.slice(0, -1).every((e) => e.editor.text === outline) &&
        active(quit).sql === outline &&
        !active(quit).versions.length,
      'The group filter, activated range or original SQL changed',
    );
    return receipt(
      'Revealed all four quoted statement names on lines 1, 3, 4 and 5. Enter opened the filtered CTE and INSERT.',
      'Selected only characters ' +
        begin +
        '–' +
        end +
        '. No statement was run or saved as a new version.',
    );
  }

  function diagnostics(events) {
    const [open, , issue, one, undo, beforeAll, panel, all, revert, bad] = events;
    const patch = fixes.find((item) => item.sql === lint && item.filter === 'all').actions[0];
    const code = patch.fixes[0].code;
    const span = [patch.span.start, patch.span.end];
    check(
      open.editor.text === lint &&
        equal(open.state.prefs.disabled, ['LINT_AM_004']) &&
        shows(issue, 'INFO', code, '1 of 3') &&
        equal(issue.editor.selection, span) &&
        shows(issue, 'Fix all') &&
        one.editor.text === patch.fixes[0].edit &&
        shows(one, 'Applied fixes') &&
        undo.editor.text === lint &&
        equal(undo.editor.selection, span),
      'The single lint marker, Fix all offer, patch or undo range changed',
    );
    check(
      beforeAll.editor.text === fixAll.sql &&
        shows(panel, 'INFO', 'LINT_LT_012', '3 of 3') &&
        all.editor.text === fixAll.all &&
        shows(all, 'Applied fixes') &&
        revert.editor.text === fixAll.sql &&
        revert.editor.caret === beforeAll.editor.caret &&
        bad.editor.text === malformed &&
        shows(bad, '1 error · 1 info'),
      'Fix all did not apply the full pinned patch as one undo group, or the malformed fixture was misclassified',
    );
    const [error, , quiet, , , , , warning, , , , , , full, , quit, relaunch, clean, exit] =
      events.slice(14);
    check(
      error.state.prefs.severity === 0 &&
        shows(error, '1 error', 'ERROR', 'PARSE_ERROR', '1 of 1') &&
        equal(error.editor.selection, [0, malformed.length]) &&
        !shows(error, 'Disable rule') &&
        quiet.editor.text === sample('alias') &&
        shows(quiet, 'No problems') &&
        warning.state.prefs.severity === 1 &&
        shows(warning, '1 warning', 'WARNING', 'LINT_AL_001', '1 of 1') &&
        equal(warning.editor.selection, [23, 24]) &&
        full.state.prefs.severity === 2 &&
        shows(full, '1 warning · 1 info', 'WARNING', 'LINT_AL_001', '1 of 2'),
      'Severity, warning range or parse-error controls did not follow the selected filter',
    );
    check(
      [quit, relaunch, clean, exit].every(
        (e) =>
          e.state.prefs.lint &&
          equal(e.state.prefs.disabled, ['LINT_AM_004', 'LINT_AL_001']) &&
          active(e).sql === sample('alias'),
      ) &&
        shows(clean, '1 info') &&
        !clean.view.some((n) => n.includes('LINT_AL_001')),
      'Disabled rules or SQL did not survive restart',
    );
    return receipt(
      'Applied ' +
        code +
        ' at ' +
        span.join('–') +
        ' and the pinned Fix all edit. Undo reversed each change. The filters showed one error, one warning and two issues.',
      'Restart kept AM_004 and AL_001 disabled while retaining one informational issue on the unedited alias query.',
    );
  }

  function completion(events) {
    const [
      open,
      ,
      bound,
      ran,
      pasted,
      caret,
      automatic,
      dismiss,
      manual,
      accept,
      comment,
      request,
      cancel,
      quit,
    ] = events;
    const start = source.indexOf(' FROM recent d');
    const typed = source.slice(0, start) + 'reg' + source.slice(start);
    const expected = typed.replace('d.reg', 'd.region');
    const after = expected + 'reg';
    const offset = Array.from(source.slice(0, start)).length;
    ranOnce(events, 3, setup, ['region', 'order_month'], [['East', '2025-05-01']]);
    check(
      open.editor.text === setup &&
        shows(bound, 'data  ·  regions  ▾') &&
        active(ran).binding === 'regions' &&
        shows(ran, 'region, VARCHAR, column 1', 'order_month, DATE, column 2') &&
        pasted.editor.text === source &&
        caret.editor.caret === offset,
      'Missing registered CSV, type information or initial Unicode position',
    );
    for (const hint of [automatic, manual]) {
      check(
        hint.editor.text === typed &&
          hint.editor.caret === offset + 3 &&
          shows(hint, 'Resize suggestions', 'region  column') &&
          hint.view.some((n) => /^1\/1 .*Tab to accept$/.test(n)) &&
          !hint.view.some((n) => n.endsWith('  function') || n.endsWith('  schema table')),
        'Expected one matching CTE column in the completion popup',
      );
    }
    check(
      dismiss.editor.text === typed &&
        !shows(dismiss, 'Resize suggestions') &&
        accept.editor.text === expected &&
        accept.editor.caret === offset + 6 &&
        [comment, request, cancel].every(
          (e) => e.editor.text === after && !shows(e, 'Resize suggestions'),
        ) &&
        shows(request, 'No suggestions') &&
        !shows(cancel, 'No suggestions') &&
        active(quit).sql === after,
      'Acceptance changed the wrong bytes or suggestions modified the comment',
    );
    return receipt(
      'Automatic and manual suggestion lists each offered only region. Acceptance began at UTF-8 byte ' +
        Buffer.byteLength(source.slice(0, start)) +
        '.',
      'The comment kept d.reg and the registered CSV kept its original digest. Only the explicit schema check executed.',
    );
  }

  function functions(events) {
    const [open, at, , , hover, , second, next, prev, again, third, dismiss, quit] = events;
    const contains = (e, prefix, argument) =>
      e.view.some(
        (n) =>
          n.startsWith(prefix) &&
          n.includes(argument) &&
          n.includes('Extracts substring starting from character'),
      );
    const short = 'substr(string, start)\n(VARCHAR, BIGINT) → VARCHAR\n';
    const long = 'substr(string, start, length)\n(VARCHAR, BIGINT, BIGINT) → VARCHAR\n';
    check(
      open.editor.text === nested &&
        at.editor.caret === 9 &&
        contains(hover, short, "substring('Hello', 2)") &&
        hover.editor.caret === 9 &&
        [second, prev].every(
          (e) =>
            contains(e, short, 'Argument 2    start') &&
            shows(e, '1/2', 'Next overload', 'Previous overload'),
        ) &&
        [next, again].every((e) => contains(e, long, 'Argument 2    start') && shows(e, '2/2')) &&
        [second, prev, next, again].every((e) => e.editor.caret === nested.indexOf('2')) &&
        contains(third, long, 'Argument 3    length') &&
        third.editor.caret === nested.indexOf('3'),
      'Hover, actual DuckDB signature, overload, type or active argument changed',
    );
    check(
      dismiss.editor.caret === third.editor.caret &&
        !shows(dismiss, 'Next overload') &&
        !dismiss.view.some((n) => n.startsWith('substr(')) &&
        events.slice(0, -1).every((e) => e.editor.text === nested) &&
        active(quit).sql === nested &&
        !active(quit).versions.length,
      'Escaping the argument hint changed the caret or document',
    );
    return receipt(
      'DuckDB supplied two substr overloads. The nested lower call and quoted comma left argument 2 active. Moved to argument 3 and confirmed length.',
      'Closing the hint left the caret at ' + third.editor.caret + ' with no run or text change.',
    );
  }

  function combined(events) {
    const [
      open,
      ,
      bound,
      menu,
      stale,
      restored,
      retry,
      accepted,
      undo,
      raw,
      ,
      marker,
      applied,
      unfixed,
      source,
      formatted,
      unformatted,
      bad,
      rejected,
      recovered,
      quit,
    ] = events;
    const prefix = Buffer.from(unicode.sql).subarray(0, unicode.cursor).toString('utf8');
    const caret = Array.from(prefix).length;
    const changed = prefix + 'x' + unicode.sql.slice(prefix.length);
    check(
      active(bound).binding === 'regions' &&
        [menu, restored, retry, undo].every(
          (e) => e.editor.text === unicode.sql && e.editor.caret === caret && !e.editor.selection,
        ) &&
        [menu, retry].every((e) =>
          shows(e, 'Resize suggestions', 'region  column', '1/1    VARCHAR    Tab to accept'),
        ) &&
        stale.editor.text === changed &&
        stale.editor.caret === caret + 1 &&
        !shows(stale, 'Resize suggestions') &&
        accepted.editor.text === unicode.edit &&
        active(accepted).sql === unicode.edit,
      'An edit reused the previous completion or did not restore the Unicode cursor',
    );
    const fix = fixes.find((f) => f.sql === lint && f.filter === 'all').actions[0];
    check(
      [raw, marker, unfixed].every((e) => e.editor.text === lint) &&
        shows(marker, fix.fixes[0].code, 'INFO', '1 of 3') &&
        equal(marker.editor.selection, [fix.span.start, fix.span.end]) &&
        applied.editor.text === fix.fixes[0].edit &&
        equal(unfixed.editor.selection, marker.editor.selection),
      'The selected lint fix did not round-trip its marker and original bytes',
    );
    check(
      [source, unformatted, recovered].every((e) => e.editor.text === formatUnicode.sql) &&
        formatted.editor.text === formatUnicode.result &&
        bad.editor.text === invalid.sql &&
        rejected.editor.text === invalid.sql &&
        active(quit).sql === formatUnicode.sql &&
        events.every(
          (e) => active(e).id === active(open).id && active(e).recent === active(open).recent,
        ),
      'Format, malformed SQL or undo changed the saved query or its execution timestamp',
    );
    return receipt(
      'After an edit at UTF-8 byte ' +
        unicode.cursor +
        ' the stale menu closed. Reopening completion replaced only d.reg. A lint fix and a formatter pass matched the web fixtures.',
      'Undo restored each preceding selection or text. An unclosed quote produced no partial edit. SQL SHA-256 ' +
        sha256(active(quit).sql) +
        '.',
    );
  }
  return {
    [contract]: combined,
    'editor.functions': functions,
    'editor.completion': completion,
    'editor.format-run': formatOnRun,
    'editor.outline': statementsInOutline,
    'editor.lint': diagnostics,
  };
}
