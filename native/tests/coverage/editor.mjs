import { check, coverage, read, sameSet, short, tsv, unique } from './source.mjs';

const source = 'src/features/editor/sql-editor.tsx';
const definitions = 'native/tests/editor-commands.tsv';
const document =
  'A 200-line SQL document with multiline comments, indents, wrapped lines, café, e + U+0301 and 🦆. Begin mid-document.';
const search =
  'Two selected lines and a third outside with sales, SALES, Sales and sales_total, earlier searches for region and month';
const lint =
  'Two editor models with fixable lint errors and a parse error, focused on the first actionable issue';
const completion =
  'Schema data(region, order_month), SELECT d.reg FROM data d with caret after reg, plus a prefix with several alternatives';
const move = 'visible layout shares shaped stops with wrapped caret, hit tests and selection';
const find = 'find commands keep the primary fixed and wrap the newest selection both ways';
const edits =
  'Undo and redo one group, compare exact text, line endings, insertion points and the independent tab.';
const retain = 'The SQL bytes, undo stack, last result and other tabs remain unchanged.';
const hints = 'completion uses schema aliases, suppresses comments and opens DuckDB signatures';
const groups = {
  move: [document, move],
  column: [
    document + ' Enable Toggle column selection from F1, then extend across unequal line lengths.',
    'column selection by keyboard grows, reverses and pages through jagged rows',
  ],
  edit: [
    document + ' Prepare paired brackets, prefixed comments and one undone edit as applicable.',
    'undo restores insertion points after pair deletion, overwrite and multiple cursors',
    edits,
  ],
  multi: [
    'Three occurrences of sales over four unequal lines and two existing carets. Start on the middle occurrence.',
    'multiple selections keep their primary cursor on movement, undo and redo',
    'Type one replacement, verify every targeted range changes once and undo restores the primary and secondary selections.',
  ],
  clipboard: [
    'Select the SQL fragment SELECT \'<a>&🦆\' AS "display" and prepare rich and plain clipboard recipients',
    'copy with syntax highlighting escapes SQL and preserves UTF-8 selection bounds',
  ],
  pair: [
    "Caret on the outer bracket of SELECT (1 + (2+3)), '('; -- )",
    'matched pairs and folding skip SQL literals',
  ],
  find: [search, find],
  replace: [
    search + '. Use (sales) and region_$1 as search and replacement.',
    'find literal punctuation, regex capture groups, restricted replace and undo',
    edits,
  ],
  fold: [
    'Seven nested multiline scopes, an adjacent block, region markers, block comments and one manual range. Set the inverse fold state before each operation.',
    'editor commands cover block comments, manual folds and selected line cursors',
  ],
  diff: [
    'Version history with two modified blocks, a moved clause and an unchanged line in the middle',
    'library persists closed scripts, selects across both lists and restores a version without running it',
  ],
  occurrence: [
    'A repeated bound CTE identifier and one identically spelled quoted literal',
    'region folds, word occurrence navigation and bracket actions',
  ],
  lint: [lint, 'late lint cannot replace diagnostics after an edit or tab change'],
  fix: [lint, 'lint patches preserve UTF-8, undo as one operation and reject invalid spans', edits],
  reference: [
    'Nested CTEs with a shadowed name, several references and a quoted literal, plus another script',
    'recursive CTE, materialization, qualified names and self-references resolve to the right binding',
  ],
  hover: [
    'An overloaded function with a long signature, a small viewport and a focused hover with scrollable content',
    hints,
  ],
  signature: [
    'SQL call substr(name, 2, 3) with a single provider signature and the caret in the second argument',
    'single SQL signature leaves Up and Down available and Escape closes hints in place',
  ],
  suggest: [
    completion +
      '. Open the suggestion list, resize it and focus a nonterminal item where required.',
    hints,
  ],
  completion: [completion, hints, edits],
  snippet: [
    'Insert a SQL completion marked Snippet by the provider. Its insertText is literal. Keep editor focus and suggestions closed.',
    'web SQL snippet completions insert literally and leave Tab and Escape in document mode',
  ],
  quick: [
    'A grouped command picker with a full page of results, separators, an input and a focused nonterminal result',
    'manual',
  ],
  format: [
    'A selected lowercase query with quoted text and a second unselected statement',
    'format matches DuckDB web examples without changing literals and selected statements',
    edits,
  ],
  run: [
    'SELECT 11 AS n; SELECT 22 AS n; with the caret in the first SELECT and no selection',
    'current statement prefers selection and respects semicolons in strings and comments',
    'Confirm the selected result belongs to this tab and the editor and other session are unchanged.',
  ],
  font: [document, 'settings font preview tracks point size dragging and exact font weights'],
};

// A Monaco contribution can remain in the registry even when the SQL editor
// supplies no provider, leaves an option off or overrides the same chord.
function guard({ command, shortcut, when }, expected) {
  if (
    when === 'comparingMovedCode' ||
    when === 'hasSymbols' ||
    command.endsWith('HoverVerbosityLevel')
  )
    return expected;
  if (when.includes('inSnippetMode') && !when.includes('!inSnippetMode')) return expected;
  if (when.includes('parameterHintsMultipleSignatures')) return expected;
  if (when.includes('editorHasImplementationProvider')) {
    return command === 'editor.action.goToImplementation'
      ? 'SQL has no implementation provider. The Ctrl+F12 web definition binding reaches the bound CTE and opens no unrelated implementation.'
      : 'SQL has no implementation provider. No implementation peek opens and the caret stays put.';
  }
  if (when.includes("config.editor.tabCompletion == 'on'")) {
    return 'With default tab completion off and suggestions hidden, Tab indents or Shift+Tab outdents. No hidden suggestion is inserted.';
  }
  if (command === 'focusSuggestion') {
    return shortcut === 'Ctrl+I'
      ? expected +
          '. The SQL override prevents global import. Ctrl+Space still requests completions.'
      : expected;
  }
  if (shortcut === 'Ctrl+I') {
    return 'The focused SQL shortcut overrides the default suggestion command. No global file import or document edit occurs. Ctrl+Space can still request SQL completions.';
  }
}

export function bindings(
  web = tsv(definitions, 'command label shortcut when', true),
  actions = tsv(coverage + 'editor-actions.tsv', 'command group expected'),
) {
  const probes = unique(actions, 'command', 'command probe');
  sameSet(
    new Set(web.map((row) => row.command)),
    new Set(probes.keys()),
    'Monaco commands and SQL overrides',
  );
  const overrides = new Map(
    web
      .filter((row) => row.command.startsWith('pondpilot.'))
      .map((row) => [row.shortcut, row.command]),
  );
  return web.map((binding) => {
    const { command, label, shortcut, when } = binding;
    const { group, expected } = probes.get(command);
    check(Object.hasOwn(groups, group), 'Unknown editor fixture ' + group);
    const [fixture, fallback, effects = retain] = groups[group];
    let regression = fallback;
    if (command.startsWith('editor.action.marker.')) {
      regression =
        'problem navigation distinguishes F8 across scripts and Alt F8 in the current script';
    }
    if (when.includes('editorHasImplementationProvider')) {
      regression = 'SQL provider guards preserve Ctrl F12 definitions without implementation peeks';
    }
    if (command === 'editor.action.triggerParameterHints') {
      regression =
        'SQL signature highlights the active parameter of nested calls and clamps excess arguments';
    }
    const accept = ['acceptSelectedSuggestion', 'acceptAlternativeSelectedSuggestion'].includes(
      command,
    );
    const guarded = guard(binding, expected);
    const override = overrides.get(shortcut);
    const conflict = override && override !== command;
    const condition = guarded
      ? 'the standard SQL settings, checking the guard ' + when
      : when || 'active SQL editor';
    const action = command.endsWith('HoverVerbosityLevel')
      ? 'Open the focused function hover and check availability of ' + label
      : shortcut
        ? 'Send ' + shortcut + ' with real platform modifiers'
        : 'Invoke ' + (label || command) + ' by name from its enabled action surface';
    return {
      id: 'binding.' + short([command, shortcut, when].join('\n')),
      task: '10',
      source:
        when === 'comparingMovedCode'
          ? 'src/features/script-editor/components/version-history/components/version-diff-editor.tsx'
          : command.startsWith('pondpilot.') || guarded || conflict
            ? source
            : 'src/features/editor/monaco-setup.ts',
      behavior: command + (shortcut ? ' / ' + shortcut : ''),
      state: guarded ? 'denied' : 'main',
      fixture: accept
        ? 'Schema data(order_month), SELECT d.order_x FROM data d, caret after d.orde. Focus the order_month suggestion.'
        : fixture,
      steps:
        action +
        ' under ' +
        condition +
        (conflict
          ? '. Compare key dispatch with ' + override + ' while the SQL editor owns focus'
          : '') +
        '. Repeat outside that context with focus in a different surface and verify which command wins.',
      expected: guarded ?? expected,
      effects:
        (guarded
          ? 'No unintended edit or query execution, switching focus preserves the prior result.'
          : effects) + ' A disabled binding must not capture input outside its context.',
      regression: accept
        ? 'completion consumes suffixes on normal and alternate acceptance and preserves an existing call'
        : regression,
      binding: { ...binding, registry: definitions },
    };
  });
}

function flowScope() {
  const file = 'native/tests/editor-cases.json';
  const fixtures = JSON.parse(read(file));
  unique(fixtures, 'id', 'FlowScope fixture');
  return fixtures.map(({ id, sql, cursor, statements, diagnostics, edit }) => {
    const hasCursor = cursor !== undefined;
    check(
      sql &&
        Array.isArray(statements) &&
        Array.isArray(diagnostics) &&
        (!hasCursor ||
          (Number.isSafeInteger(cursor) &&
            cursor >= 0 &&
            cursor <= Buffer.byteLength(sql) &&
            typeof edit === 'string')),
      'Incomplete FlowScope fixture ' + id,
    );
    return {
      id: 'flowscope.' + id,
      task: '10',
      source,
      behavior: 'FlowScope ' + id,
      state: id === 'malformed' ? 'error' : 'main',
      fixture:
        file +
        ' with DuckDB dialect, data(region, order_month), lint enabled except LINT_AM_004. SQL = ' +
        sql,
      steps:
        'Load exact UTF-8 text, wait for the same document and catalog revision and inspect statement spans and lint.' +
        (hasCursor
          ? ' At UTF-8 offset ' + cursor + ', request completion and accept the first item.'
          : ''),
      expected:
        'Exact byte spans, ordered issue codes, severity and completion text match ' +
        JSON.stringify({ statements, diagnostics, edit }),
      effects: hasCursor
        ? 'Undo restores the original SQL and caret and the replacement affects only the active token.'
        : 'Analysis does not alter or run the query and no stale result overwrites the current diagnostics.',
      regression:
        "pinned FlowScope matches the web editor's spans, diagnostics and completion edits",
    };
  });
}

function format() {
  const file = 'native/tests/editor-format.json';
  return JSON.parse(read(file)).map(({ sql, success, result }) => {
    check(
      sql &&
        typeof success === 'boolean' &&
        typeof result === 'string' &&
        (success || result === sql),
      'Incomplete formatter fixture ' + sql,
    );
    return {
      id: 'formatter.' + short(sql),
      task: '10',
      source: 'src/utils/sql-formatter.ts',
      state: success ? 'main' : 'error',
      behavior: 'DuckDB formatter / ' + sql,
      fixture: file + ' exact input ' + JSON.stringify(sql),
      steps:
        'Paste the exact input, clear selection, invoke Format SQL and compare the resulting document byte for byte.',
      expected: success
        ? 'Successful formatting yields ' + JSON.stringify(result)
        : 'The formatter reports failure and the original input stays ' + JSON.stringify(result),
      effects: success
        ? 'A second format is idempotent. Undo recovers the unformatted input without execution.'
        : 'No partial edit, spurious undo record or execution is introduced.',
      regression: 'formatting matches native and web DuckDB dialect fixtures',
    };
  });
}

export function editorCases() {
  return [...bindings(), ...flowScope(), ...format()];
}
