import { isDeepStrictEqual as equal } from 'node:util';
import { check, read } from './source.mjs';

const fixtures = JSON.parse(read('native/tests/editor-cases.json'));
const filter = 'Filter statements, prefix with : to group';
const regions = 'region,order_month\nEast,2025-05-01\n';
const codes = (text) => Array.from(text).length;
const before = (sql, byte) => Buffer.from(sql).subarray(0, byte).toString('utf8');

export function flowInputs({ focus, key, edit, click, bindData, frame }) {
  return Object.fromEntries(
    fixtures.map(({ id, sql, cursor }) => {
      const commands = [
        click('Set data  ▾', { wait: 'Source for the data alias' }),
        bindData('regions'),
        focus('ctrl+Home ctrl+shift+o', { wait: filter, frame: 'outline.png' }),
        key('Escape'),
        focus('ctrl+Home'),
        { op: 'diagnostics', ...frame },
        key('Escape'),
      ];
      if (cursor !== undefined) {
        const remaining = codes(sql) - codes(before(sql, cursor));
        commands.push(
          focus('ctrl+End' + ' Left'.repeat(remaining)),
          key('ctrl+space', { settle: 210, frame: 'suggestion.png' }),
          { op: 'accept' },
          key('ctrl+z'),
        );
      }
      return ['flowscope.' + id, edit({ 'regions.csv': regions, 'Probe.sql': sql }, ...commands)];
    }),
  );
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
function position(text, byte) {
  const lines = before(text, byte).split('\n');
  return lines.length + ', column ' + (Array.from(graphemes.segment(lines.at(-1))).length + 1);
}

export function rangeLabel(text, span) {
  return span
    ? 'Line ' + position(text, span.start) + ' to line ' + position(text, span.end)
    : 'No source range';
}

function markerOrder(diagnostics) {
  const rank = ({ severity, span }, i) => [
    ['error', 'warning', 'info'].indexOf(severity),
    span?.start ?? 0,
    span?.end ?? 0,
    i,
  ];
  return diagnostics
    .map(rank)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3])
    .map((a) => a[3]);
}

export function flowScenarios({ active, shows, receipt }) {
  return Object.fromEntries(
    fixtures.map(({ id, sql, cursor, statements, diagnostics, edit }) => [
      'flowscope.' + id,
      (events) => {
        const [open, , bound, outline, , , inspected] = events;
        check(
          open.editor.text === sql &&
            bound.editor.text === sql &&
            active(bound).binding === 'regions' &&
            bound.state.prefs.lint &&
            bound.state.prefs.severity === 2 &&
            equal(bound.state.prefs.disabled, ['LINT_AM_004']) &&
            shows(outline, filter, '1 of ' + statements.length) &&
            !outline.editor.focused,
          'Missing source, binding, defaults or statement count',
        );
        const entries = outline.symbols.filter((n) => / {4}Statement \d+ {4}Line /.test(n));
        check(
          entries.length === statements.length &&
            statements.every((span, i) =>
              entries.some((n) =>
                n.endsWith('    Statement ' + (i + 1) + '    ' + rangeLabel(sql, span)),
              ),
            ),
          'The outline does not show each statement at its original UTF-8 range',
        );
        const order = markerOrder(diagnostics);
        check(inspected.markers.length === diagnostics.length, 'Unexpected diagnostic count');
        for (const [position, n] of order.entries()) {
          const marker = inspected.markers[position];
          const { code, severity, span } = diagnostics[n];
          const start = codes(before(sql, span?.start ?? 0));
          const end = codes(before(sql, span?.end ?? 0));
          check(
            shows(
              marker,
              code,
              severity.toUpperCase(),
              position + 1 + ' of ' + diagnostics.length,
              'Diagnostic ' + (n + 1) + '    ' + rangeLabel(sql, span),
            ) &&
              marker.editor.text === sql &&
              marker.editor.caret === end &&
              equal(marker.editor.selection, start === end ? null : [start, end]),
            'Unexpected range, severity or order at ' +
              code +
              ' (provider position ' +
              (n + 1) +
              ')',
          );
        }
        check(
          [open, ...events.slice(2, 8)].every((e) => e.editor.text === sql) &&
            active(events.at(-1)).sql === sql,
          'Analysis modified the original script',
        );
        if (cursor !== undefined) {
          const [at, hint, accepted, undone] = events.slice(8);
          const caret = codes(before(sql, cursor));
          check(
            [at, hint, undone].every(
              (e) => e.editor.text === sql && e.editor.caret === caret && !e.editor.selection,
            ) &&
              // The live DuckDB catalog adds the scalar function to the reference results.
              accepted.editor.text === (id === 'function' ? edit + '()' : edit) &&
              !shows(accepted, 'Resize suggestions'),
            'Unexpected completion text, cursor or undo at byte ' + cursor,
          );
          if (id === 'quoted-id')
            check(
              shows(hint, 'No suggestions') && accepted.sent === 'Escape',
              'The quoted identifier offered an edit',
            );
          else
            check(
              shows(hint, 'Resize suggestions') &&
                hint.view.some((n) => /^1\/\d+ .*Tab to accept$/.test(n)) &&
                accepted.sent === 'Tab',
              'The first completion was not accepted',
            );
        }
        return receipt(
          'Inspected ' +
            statements.length +
            ' statement ranges and ' +
            diagnostics.length +
            ' diagnostics. Ordered codes were ' +
            diagnostics.map((d) => d.code).join(', ') +
            '.',
          cursor === undefined
            ? 'The original text remained unmodified and unexecuted.'
            : 'Requested completion at UTF-8 byte ' +
                cursor +
                '. The editor matched the pinned text and Undo preserved the exact source and caret.',
        );
      },
    ]),
  );
}
