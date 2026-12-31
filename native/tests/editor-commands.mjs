// Enumerate the loaded Monaco editing actions and default keybindings directly
// from its contribution registry. No web server, layout or network is needed.
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const base = 'monaco-editor/esm/vs/';
const bundle = await build({
  stdin: {
    contents: [
      "import { monaco } from '../../src/features/editor/monaco-setup.ts';",
      "import { EditorExtensionsRegistry } from '" + base + "editor/browser/editorExtensions.js';",
      "import { KeybindingsRegistry } from '" +
        base +
        "platform/keybinding/common/keybindingsRegistry.js';",
      "import { KeyCodeUtils } from '" + base + "base/common/keyCodes.js';",
      "import { DiffEditorOptions } from '" +
        base +
        "editor/browser/widget/diffEditor/diffEditorOptions.js';",
      "import { EditorOptions } from '" + base + "editor/common/config/editorOptions.js';",
      "import { SuggestController } from '" +
        base +
        "editor/contrib/suggest/browser/suggestController.js';",
      "import { SymbolNavigationAction } from '" +
        base +
        "editor/contrib/gotoSymbol/browser/goToCommands.js';",
      "import { MarkdownHoverParticipant } from '" +
        base +
        "editor/contrib/hover/browser/markdownHoverParticipant.js';",
      "import { HoverVerbosityAction } from '" + base + "editor/common/languages.js';",
      "import { Range } from '" + base + "editor/common/core/range.js';",
      "import { TextualMultiDocumentHighlightFeature } from '" +
        base +
        "editor/contrib/wordHighlighter/browser/textualHighlightProvider.js';",
      "import { WordHighlighterContribution } from '" +
        base +
        "editor/contrib/wordHighlighter/browser/wordHighlighter.js';",
      "import { CommonFindController } from '" +
        base +
        "editor/contrib/find/browser/findController.js';",
      "import { MultiCursorSelectionController } from '" +
        base +
        "editor/contrib/multicursor/browser/multicursor.js';",
      "import { CoreNavigationCommands } from '" + base + "editor/browser/coreCommands.js';",
      "import { CodeEditorWidget } from '" +
        base +
        "editor/browser/widget/codeEditor/codeEditorWidget.js';",
      "import { CursorCollection } from '" + base + "editor/common/cursor/cursorCollection.js';",
      "import { CursorConfiguration } from '" + base + "editor/common/cursorCommon.js';",
      "import { ViewModelLinesFromModelAsIs } from '" +
        base +
        "editor/common/viewModel/viewModelLines.js';",
      "import { ViewLayout } from '" + base + "editor/common/viewLayout/viewLayout.js';",
      'globalThis.monacoInventory = { monaco, TextualMultiDocumentHighlightFeature, WordHighlighterContribution, EditorExtensionsRegistry, KeybindingsRegistry, KeyCodeUtils, DiffEditorOptions, EditorOptions, SuggestController, SymbolNavigationAction, MarkdownHoverParticipant, HoverVerbosityAction, Range };',
      'globalThis.selectionRuntime = { CommonFindController, MultiCursorSelectionController, CoreNavigationCommands, CodeEditorWidget, CursorCollection, CursorConfiguration, ViewModelLinesFromModelAsIs, ViewLayout };',
    ].join('\n'),
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  write: false,
  format: 'iife',
  loader: { '.css': 'empty', '.ttf': 'empty' },
});
const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only' });
const window = dom.window;
window.matchMedia = () => ({ matches: false, addEventListener() {} });
window.document.queryCommandSupported = (op) => ['cut', 'copy', 'paste'].includes(op);
window.eval(bundle.outputFiles[0].text);
const { EditorExtensionsRegistry, KeybindingsRegistry, KeyCodeUtils } = window.monacoInventory;
const actions = EditorExtensionsRegistry.getEditorActions();
const bindings = KeybindingsRegistry.getDefaultKeybindings();
const rows = [];
const seen = new Set();
const key = (c) =>
  [
    c.ctrlKey && 'Ctrl',
    c.altKey && 'Alt',
    c.shiftKey && 'Shift',
    c.metaKey && 'Meta',
    KeyCodeUtils.toString(c.keyCode),
  ]
    .filter(Boolean)
    .join('+');
for (const binding of bindings) {
  if (!binding.command || !binding.keybinding?.chords.length) continue;
  const action = actions.find((candidate) => candidate.id === binding.command);
  const shortcut = binding.keybinding.chords.map(key).join(' ');
  rows.push([binding.command, action?.label ?? '', shortcut, binding.when?.serialize() ?? '']);
  seen.add(binding.command);
}
for (const action of actions) {
  if (!seen.has(action.id)) {
    rows.push([action.id, action.label, '', action.precondition?.serialize() ?? '']);
  }
}
// PondPilot installs these commands after Monaco initializes. Keep their
// assignment explicit because they override built-in bindings when focused.
const source = readFileSync(
  new URL('../../src/features/editor/sql-editor.tsx', import.meta.url),
  'utf8',
);
// Execute the registered provider and its cursor helper from the product.
// The generic Monaco overload bindings only participate when this provider
// returns several signatures for the active call.
const tree = ts.createSourceFile('sql-editor.tsx', source, ts.ScriptTarget.Latest, true);
let helper;
let options;
const providers = [];
const hoverProviders = [];
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'getFunctionCallContext') {
    helper = node.getText(tree);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'createSqlEditorOptions') {
    options = node.initializer.getText(tree);
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.arguments[0]?.text === 'sql'
  ) {
    const method = node.expression.name.text;
    if (method === 'registerSignatureHelpProvider') providers.push(node.arguments[1].getText(tree));
    if (method === 'registerHoverProvider') hoverProviders.push(node.arguments[1].getText(tree));
  }
  ts.forEachChild(node, visit);
}
visit(tree);
assert(helper);
assert(options);
assert.equal(providers.length, 1);
assert.equal(hoverProviders.length, 1);
const diffSource = readFileSync(
  new URL(
    '../../src/features/script-editor/components/version-history/components/version-diff-editor.tsx',
    import.meta.url,
  ),
  'utf8',
);
const diffTree = ts.createSourceFile(
  'version-diff-editor.tsx',
  diffSource,
  ts.ScriptTarget.Latest,
  true,
);
const diffSettings = diffTree.statements
  .filter(ts.isVariableStatement)
  .flatMap((s) => s.declarationList.declarations)
  .find((d) => d.name.getText(diffTree) === 'EDITOR_OPTIONS')
  ?.initializer.getText(diffTree);
assert(diffSettings);
assert.equal(diffSource.match(/<DiffEditor\b[^>]*\boptions=\{EDITOR_OPTIONS\}/g)?.length, 2);
const scriptTree = ts.createSourceFile(
  'script-editor.tsx',
  readFileSync(
    new URL('../../src/features/script-editor/script-editor.tsx', import.meta.url),
    'utf8',
  ),
  ts.ScriptTarget.Latest,
  true,
);
const historyKeys = [];
function findHistoryKeys(node) {
  if (
    ts.isVariableDeclaration(node) &&
    node.name.getText(scriptTree) === 'handleKeyDown' &&
    node.initializer?.getText(scriptTree).includes('handleExitHistoryMode(')
  )
    historyKeys.push(node.initializer.getText(scriptTree));
  ts.forEachChild(node, findHistoryKeys);
}
findHistoryKeys(scriptTree);
assert.equal(historyKeys.length, 1);
assert.doesNotMatch(source, /\b(?:gotoLocation|multipleReferences|multipleDefinitions)\s*:/);
const signatures = await build({
  stdin: {
    loader: 'ts',
    contents: [
      'import { convertFunctionsToTooltips } from "../../src/utils/convert-functions-to-tooltip.tsx";',
      helper,
      'export function provider(metadata) {',
      'const functionTooltips = convertFunctionsToTooltips(metadata);',
      'return (' + providers[0] + ');',
      '}',
      'export const sqlOptions = ' + options + ';',
      'export const diffOptions = ' + diffSettings + ';',
      'export const historyKey = (document,handleExitHistoryMode) => (' + historyKeys[0] + ');',
      'export function hover(metadata,monacoInstance) {',
      'const functionTooltips = convertFunctionsToTooltips(metadata);',
      'return (' + hoverProviders[0] + ');',
      '}',
    ].join('\n'),
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const encoded = Buffer.from(signatures.outputFiles[0].contents).toString('base64');
const { provider, hover, sqlOptions, diffOptions, historyKey } = await import(
  'data:text/javascript;base64,' + encoded
);
const metadata = [
  { function_name: 'substr', parameters: ['string', 'start', 'length'], description: 'Substring' },
];
const sql = provider(metadata);
for (const [before, index] of [
  ['SELECT substr(', 0],
  ['SELECT substr(lower(name), ', 1],
  ['SELECT substr(lower(name), greatest(2, 4), ', 2],
  ['SELECT substr(name, 2, 3, ', 2],
]) {
  const report = await sql.provideSignatureHelp(
    { getLineContent: () => before },
    { lineNumber: 1, column: before.length + 1 },
  );
  assert.equal(report.value.signatures.length, 1);
  assert.equal(report.value.activeSignature, 0);
  assert.equal(report.value.activeParameter, index);
  assert.equal(
    report.value.signatures[0].parameters[index].label,
    ['string', 'start', 'length'][index],
  );
  report.dispose();
}
for (const command of ['showNextParameterHint', 'showPrevParameterHint']) {
  const bindings = rows.filter(([name]) => name === command);
  assert(bindings.length > 0);
  for (const [, , , when] of bindings) assert.match(when, /\bparameterHintsMultipleSignatures\b/);
}
console.log('Verified the SQL signature provider, active parameter and overload keybinding guards');

// Resolve options with the same Monaco classes that install the shortcuts.
// A wide side-by-side diff isolates the showMoves flag from compact layout.
const {
  monaco,
  TextualMultiDocumentHighlightFeature,
  WordHighlighterContribution,
  DiffEditorOptions,
  EditorOptions,
  SuggestController,
  SymbolNavigationAction,
  MarkdownHoverParticipant,
  HoverVerbosityAction,
  Range,
} = window.monacoInventory;
const diff = new DiffEditorOptions(diffOptions, {
  onDidChangeScreenReaderOptimized: () => ({ dispose() {} }),
  isScreenReaderOptimized: () => false,
});
diff.setWidth(1600);
assert.equal(diff.renderSideBySide.get(), true);
assert.equal(diff.showMoves.get(), false);
diff.updateOptions({ experimental: { showMoves: true } });
assert.equal(diff.showMoves.get(), true);
assert(
  rows.some(
    ([id, , , when]) => id === 'diffEditor.exitCompareMove' && when === 'comparingMovedCode',
  ),
);
const modal = window.document.createElement('div');
modal.className = 'mantine-Modal-root';
window.document.body.append(modal);
let exits = 0,
  consumed = 0;
const handle = historyKey(window.document, () => exits++);
for (const [key, target] of [
  ['F7', window.document.body],
  ['Escape', modal],
  ['Escape', window.document.body],
]) {
  handle({
    key,
    target,
    preventDefault() {
      consumed++;
    },
  });
  assert.equal(exits, key === 'Escape' && target !== modal ? 1 : 0);
  assert.equal(consumed, exits);
}

// A multi-result peek does not populate the keyboard-only symbol iterator.
// Check the competing goto mode as a positive control with the same actions.
for (const name of ['editor.action.revealDefinition', 'editor.action.goToReferences']) {
  const action = [...SymbolNavigationAction.all()].find((a) => a.desc.id === name);
  assert(action, name);
  for (const mode of [undefined, 'goto']) {
    const settings = EditorOptions.gotoLocation.validate(
      mode
        ? { multipleDefinitions: mode, multipleReferences: mode }
        : sqlOptions(false).gotoLocation,
    );
    const editor = {
      getOption: (id) => {
        assert.equal(id, EditorOptions.gotoLocation.id);
        return settings;
      },
    };
    const calls = [];
    const spy = Object.assign(Object.create(action), {
      _openInPeek() {
        calls.push('peek');
      },
      _openReference() {
        calls.push('open');
      },
    });
    await spy._onResult(
      {},
      {
        put() {
          calls.push('iterate');
        },
      },
      editor,
      {
        references: [1, 2],
        firstReference() {
          return 1;
        },
        dispose() {},
      },
      new Range(1, 1, 1, 2),
    );
    assert.deepEqual(calls, mode ? ['open', 'iterate'] : ['peek']);
  }
}
for (const name of ['editor.gotoNextSymbolFromResult', 'editor.gotoNextSymbolFromResult.cancel'])
  assert(rows.some(([id, , , when]) => id === name && when === 'hasSymbols'));

// Let Monaco decide which verbosity controls the real SQL function hover
// offers, then verify the participant can expose provider-backed controls.
const sqlHover = hover(metadata, { Range });
const model = { getWordAtPosition: () => ({ word: 'substr', startColumn: 8, endColumn: 14 }) };
const anchor = { range: new Range(1, 8, 1, 14) };
for (const supported of [false, true]) {
  const current = supported
    ? {
        async provideHover(...args) {
          return {
            ...(await sqlHover.provideHover(...args)),
            canIncreaseVerbosity: true,
            canDecreaseVerbosity: true,
          };
        },
      }
    : sqlHover;
  const parts = await MarkdownHoverParticipant.prototype
    ._getMarkdownHovers({ ordered: () => [current] }, model, anchor, {
      isCancellationRequested: false,
    })
    .toPromise();
  assert.equal(parts.length, 1);
  assert(parts[0].contents.some((item) => item.value.includes('substr(')));
  for (const direction of ['Increase', 'Decrease']) {
    assert.equal(
      parts[0].source.supportsVerbosityAction(HoverVerbosityAction[direction]),
      supported,
    );
    assert(
      rows.some(
        ([id, , , when]) =>
          id === 'editor.action.' + direction.toLowerCase() + 'HoverVerbosityLevel' &&
          when === 'editorHoverVisible',
      ),
    );
  }
}
// Run the registered suggestion listener with real SQL options. The model
// and list stand in for the async provider and browser rendering only.
const focusBindings = bindings.filter((b) => b.command === 'focusSuggestion');
assert.equal(focusBindings.length, 2);
for (const motion of [false, true]) {
  assert.equal(EditorOptions.suggest.validate(sqlOptions(motion).suggest).selectionMode, 'always');
}
const disposable = { dispose() {} };
for (const auto of [true, false]) {
  for (const options of [sqlOptions(false).suggest, { selectionMode: 'never' }]) {
    const settings = EditorOptions.suggest.validate(options);
    let notify;
    const model = {
      state: auto ? 2 : 1,
      onDidSuggest(listener) {
        notify = listener;
        return disposable;
      },
      onDidTrigger: () => disposable,
      onDidCancel: () => disposable,
      ...disposable,
    };
    const controller = new SuggestController(
      {
        getDomNode: () => window.document.body,
        getOption: (id) => (id === EditorOptions.suggest.id ? settings : 'on'),
        getModel: () => ({}),
        getPosition: () => ({ lineNumber: 1, column: 10 }),
        onDidBlurEditorWidget: () => disposable,
        onDidChangeConfiguration: () => disposable,
      },
      { select: () => -1 },
      undefined,
      { createKey: () => ({ set() {} }) },
      { createInstance: () => model },
    );
    const calls = [];
    controller.widget.dispose();
    controller.widget = {
      value: { showSuggestions: (...args) => calls.push(args) },
      ...disposable,
    };
    const completionModel = { items: [{ label: 'COALESCE' }, { label: 'COLLATE' }] };
    notify({ completionModel, triggerOptions: { auto }, isFrozen: false });
    const unfocused = auto && options?.selectionMode === 'never';
    assert.deepEqual(calls, [[completionModel, 0, false, auto, unfocused]]);
    for (const { when } of focusBindings) {
      const context = {
        suggestWidgetVisible: true,
        textInputFocus: true,
        suggestWidgetHasFocusedSuggestion: !unfocused,
      };
      assert.equal(when.evaluate({ getValue: (name) => context[name] }), unfocused);
    }
    controller.dispose();
  }
}
// SQL registers no semantic highlight provider. Exercise Monaco's default
// textual provider on a real SQL model, including its navigation commands.
// Only the editor view, focus events and decoration sink are substituted.
{
  assert.doesNotMatch(source, /register(?:Multi)?DocumentHighlightProvider\s*\(/);
  const fixture = [
    'WITH   item AS (SELECT 1 AS n)',
    'SELECT item.n',
    'FROM   item',
    "WHERE 'item' <> '';",
    '--     item_count',
    '--     ITEM',
  ].join('\n');
  const model = monaco.editor.createModel(fixture, 'sql');
  const empty = () => ({ dispose() {} });
  let provider;
  const services = {
    documentHighlightProvider: {
      register(selector, value) {
        assert.equal(selector, '*');
        provider = value;
        return empty();
      },
      ordered: () => [provider],
    },
    multiDocumentHighlightProvider: { register: empty },
  };
  const feature = new TextualMultiDocumentHighlightFeature(services);
  const start = new monaco.Position(2, 9);
  let position = start,
    ranges = [],
    focused = true;
  const rendered = Promise.withResolvers();
  const decorations = {
    get length() {
      return ranges.length;
    },
    getRanges: () => ranges.slice(),
    clear() {
      ranges = [];
    },
    set(items) {
      ranges = Array.from(items, (item) => item.range);
    },
  };
  const editor = {
    hasModel: () => true,
    hasTextFocus: () => focused,
    getModel: () => model,
    getContribution: () => contribution,
    getOption: (id) =>
      id === EditorOptions.occurrencesHighlight.id
        ? sqlOptions(false).occurrencesHighlight
        : EditorOptions.wordSeparators.defaultValue,
    getSelection: () => monaco.Selection.fromPositions(position),
    getPosition: () => position,
    setPosition(p) {
      position = p;
    },
    onDidChangeCursorPosition: empty,
    onDidFocusEditorText: empty,
    onDidChangeModelContent: empty,
    onDidChangeModel: empty,
    onDidChangeConfiguration: empty,
    createDecorationsCollection: () => decorations,
    removeDecorations() {},
    changeDecorations(fn) {
      fn({ deltaDecorations: (_, items) => items.map((_, i) => String(i)) });
    },
    revealRangeInCenterIfOutsideViewport(range) {
      assert(range.containsPosition(position));
    },
  };
  const contribution = new WordHighlighterContribution(
    editor,
    {
      createKey: (name) => ({
        set(v) {
          if (name === 'hasWordHighlights' && v) rendered.resolve();
        },
      }),
    },
    services,
    { listCodeEditors: () => [editor] },
  );
  const run = (name) =>
    actions.find((a) => a.id === 'editor.action.wordHighlight.' + name).run({}, editor);
  const timeout = setTimeout(
    () => rendered.reject(new Error('Monaco did not activate word highlights')),
    5000,
  );
  try {
    await run('trigger');
    await rendered.promise;
    assert.equal(position, start);
    assert.deepEqual(
      ranges.map((r) => [r.startLineNumber, r.startColumn, r.endColumn]),
      [
        [1, 8, 12],
        [2, 8, 12],
        [3, 8, 12],
        [4, 8, 12],
      ],
    );
    for (const [name, line] of [
      ['next', 3],
      ['next', 4],
      ['next', 1],
      ['prev', 4],
      ['prev', 3],
      ['prev', 2],
    ]) {
      await run(name);
      assert.deepEqual([position.lineNumber, position.column], [line, 8]);
    }
  } finally {
    clearTimeout(timeout);
    focused = false;
    contribution.dispose();
    feature.dispose();
    model.dispose();
  }
}
console.log(
  'Verified SQL whole-word highlight ranges, preserved trigger position and collapsed F7 navigation',
);

// Exercise the pinned Find and multiple-cursor controllers with the same SQL
// as the desktop driver. Monaco owns the model, cursor ordering, search
// ranges, wraparound and primary cursor. Only the UI and storage are absent.
{
  const {
    CommonFindController,
    MultiCursorSelectionController,
    CoreNavigationCommands,
    CodeEditorWidget,
    CursorCollection,
    CursorConfiguration,
    ViewModelLinesFromModelAsIs,
    ViewLayout,
  } = window.selectionRuntime;
  const search = 'sales, SALES, Sales, sales_total.\nsales, region, month.\nsales.';
  const repeated =
    'SELECT sales FROM a;\nSELECT sales, tax FROM b;\nSELECT 4 FROM c;\nSELECT sales FROM incoming;';
  async function exercise(sql, start, end, verify) {
    const model = monaco.editor.createModel(sql, 'sql');
    const view = new ViewModelLinesFromModelAsIs(model);
    const options = new Map(Object.values(EditorOptions).map((o) => [o.id, o.defaultValue]));
    const settings = sqlOptions(true);
    for (const name of [
      'padding',
      'scrollBeyondLastLine',
      'smoothScrolling',
      'find',
      'wordSeparators',
    ]) {
      const option = EditorOptions[name];
      options.set(option.id, option.validate(settings[name]));
    }
    // Use the captured native geometry, including eight 22px rows. Let
    // Monaco compute the navigation distance and scroll limits itself.
    options.set(EditorOptions.layoutInfo.id, { height: 176, contentWidth: 960 });
    options.set(EditorOptions.lineHeight.id, 22);
    options.set(EditorOptions.fontInfo.id, { lineHeight: 22, typicalHalfwidthCharacterWidth: 8 });
    const cursorConfig = new CursorConfiguration(
      'sql',
      model.getOptions(),
      { options },
      {
        getLanguageConfiguration: () => ({
          getAutoClosingPairs: () => [],
          getSurroundingPairs: () => [],
          getAutoCloseBeforeSet: () => '',
        }),
      },
    );
    const cursors = new CursorCollection({
      model,
      viewModel: view,
      cursorConfig,
      coordinatesConverter: view.createCoordinatesConverter(),
    });
    const setSelections = (selections) => {
      cursors.setSelections(selections);
      cursors.normalize();
    };
    setSelections([
      monaco.Selection.fromPositions(model.getPositionAt(start), model.getPositionAt(end)),
    ]);
    for (const name of ['getLineCount', 'getLineMinColumn', 'getLineMaxColumn', 'getLineContent'])
      view[name] = model[name].bind(model);
    Object.assign(view, {
      viewLayout: new ViewLayout({ options }, model.getLineCount()),
      cursorConfig,
      getCursorStates: () => cursors.getAll(),
      getPrimaryCursorState: () => cursors.getPrimaryCursor(),
      setSelections: (_, selections) => setSelections(selections),
      setCursorStates(_, __, states) {
        cursors.setStates(states);
        cursors.normalize();
      },
      revealAllCursors() {},
      revealPrimaryCursor() {},
      revealTopMostCursor() {},
      revealBottomMostCursor() {},
    });
    const empty = () => disposable;
    const getSelection = () => cursors.getPrimaryCursor().modelState.selection;
    const editor = Object.assign(Object.create(CodeEditorWidget.prototype), {
      _modelData: { viewModel: view, model },
      hasModel: () => true,
      hasTextFocus: () => true,
      getModel: () => model,
      _getViewModel: () => view,
      getSelection,
      getSelections: () => cursors.getSelections(),
      getPosition: () => getSelection().getPosition(),
      getConfiguredWordAtPosition: (p) => model.getWordAtPosition(p),
      getContribution: (id) =>
        id === CommonFindController.ID
          ? find
          : id === MultiCursorSelectionController.ID
            ? multi
            : null,
      onDidChangeModel: empty,
      onDidChangeCursorPosition: empty,
      onDidChangeModelContent: empty,
      onDidChangeCursorSelection: empty,
      onDidBlurEditorText: empty,
      getLayoutInfo: () => options.get(EditorOptions.layoutInfo.id),
      focus() {},
      getOption: (id) => options.get(id),
      changeDecorations: (fn) => model.changeDecorations(fn),
      removeDecorations: (ids) => model.deltaDecorations(ids, []),
      revealRangeInCenterIfOutsideViewport() {},
    });
    let visible = false;
    const find = new CommonFindController(
      editor,
      {
        createKey: () => ({
          set: (v) => (visible = v),
          get: () => visible,
          reset: () => (visible = false),
        }),
      },
      { getBoolean: (_, __, fallback) => fallback, store() {} },
    );
    const multi = new MultiCursorSelectionController(editor);
    const ranges = () =>
      Array.from(cursors.getSelections(), (s) => [
        model.getOffsetAt(s.getSelectionStart()),
        model.getOffsetAt(s.getPosition()),
      ]);
    const action = (name) =>
      actions.find((a) => a.id === 'editor.action.' + name).run({}, editor, {});
    try {
      await verify({ action, find, view, ranges, model });
      assert.equal(visible, find.getState().isRevealed);
      assert.equal(model.getValue(), sql);
    } finally {
      multi.dispose();
      find.dispose();
      cursors.dispose();
      view.viewLayout.dispose();
      view.dispose();
      model.dispose();
    }
  }
  for (const [direction, exact, start, hit, index, count] of [
    ['next', false, 0, 7, 2, 6],
    ['previous', false, 0, 56, 6, 6],
    ['next', true, 0, 21, 2, 4],
    ['previous', true, 21, 0, 1, 4],
  ]) {
    await exercise(search, start, start + 5, async ({ action, find, ranges }) => {
      if (exact) find.toggleCaseSensitive();
      const startFind = find.start.bind(find);
      find.start = (options, state) => {
        assert.equal(options.shouldFocus, 0); // FindStartFocusAction.NoFocusChange
        return startFind(options, state);
      };
      await action(direction + 'SelectionMatchFindAction');
      const state = find.getState();
      assert.deepEqual(
        [state.isRevealed, state.searchString, state.matchesPosition, state.matchesCount],
        [true, 'sales', index, count],
      );
      assert.deepEqual(ranges(), [[hit, hit + 5]]);
    });
  }
  await exercise(search, 7, 12, async ({ find, model, ranges }) => {
    await find.start(
      { loop: true },
      { searchString: 'sales', searchScope: [new Range(1, 1, 2, model.getLineMaxColumn(2))] },
    );
    assert(find.selectAllMatches());
    assert.equal(find.getState().isRevealed, true);
    assert.deepEqual(ranges(), [
      [7, 12],
      [0, 5],
      [14, 19],
      [21, 26],
      [34, 39],
    ]);
    find.closeFindWidget();
    assert.equal(ranges().length, 5);
  });
  const first = [7, 12],
    middle = [28, 33],
    last = [71, 76];
  for (const direction of ['Next', 'Previous']) {
    await exercise(repeated, ...middle, async ({ action, ranges }) => {
      const next = direction === 'Next';
      await action('addSelectionTo' + direction + 'FindMatch');
      assert.deepEqual(ranges(), [middle, next ? last : first]);
      await action('moveSelectionTo' + direction + 'FindMatch');
      assert.deepEqual(ranges(), [middle, next ? first : last]);
    });
    await exercise(repeated, ...middle, async ({ action, ranges, view }) => {
      await action('addSelectionToNextFindMatch');
      await action('addSelectionToNextFindMatch');
      assert.deepEqual(ranges(), [middle, last, first]);
      await action('focus' + direction + 'Cursor');
      assert.deepEqual(
        ranges(),
        direction === 'Next' ? [last, first, middle] : [first, middle, last],
      );
      CoreNavigationCommands.RemoveSecondaryCursors.runCoreEditorCommand(view, {});
      assert.deepEqual(ranges(), [direction === 'Next' ? last : first]);
    });
  }
  for (const name of ['selectHighlights', 'changeAll']) {
    await exercise(repeated, ...middle, async ({ action, ranges, view }) => {
      await action(name);
      assert.deepEqual(ranges(), [middle, first, last]);
      CoreNavigationCommands.RemoveSecondaryCursors.runCoreEditorCommand(view, {});
      assert.deepEqual(ranges(), [middle]);
    });
  }
  for (const [name, positions] of [
    ['insertCursorAbove', [28, 7]],
    ['insertCursorBelow', [28, 54]],
    ['addCursorsToTop', [28, 7]],
    ['addCursorsToBottom', [28, 54, 71]],
    ['insertCursorAtEndOfEachLineSelected', [20, 46, 63, repeated.length]],
  ]) {
    const all = name === 'insertCursorAtEndOfEachLineSelected';
    await exercise(
      repeated,
      all ? 0 : 28,
      all ? repeated.length : 28,
      async ({ action, ranges }) => {
        await action(name);
        assert.deepEqual(
          ranges(),
          positions.map((p) => [p, p]),
          name,
        );
      },
    );
  }
  const lines = Array.from({ length: 200 }, (_, i) => '    SELECT ' + (i + 1) + ' AS n;');
  const document = lines.join('\n'),
    origin = lines.slice(0, 100).join('\n').length + 9;
  for (const [direction, sign] of [
    ['Down', 1],
    ['Up', -1],
  ]) {
    for (const extend of [false, true]) {
      await exercise(document, origin, origin, ({ view, model, ranges }) => {
        const name = 'CursorPage' + direction + (extend ? 'Select' : '');
        CoreNavigationCommands[name].runCoreEditorCommand(view, {});
        const target = model.getOffsetAt(new monaco.Position(101 + 6 * sign, 9));
        assert.deepEqual(ranges(), [[extend ? origin : target, target]], name);
      });
    }
    for (const paged of [false, true]) {
      await exercise(document, origin, origin, ({ view, model, ranges }) => {
        const name = 'CursorColumnSelect' + (paged ? 'Page' : '') + direction;
        let column = {
          fromViewLineNumber: 101,
          toViewLineNumber: 101,
          fromViewVisualColumn: 8,
          toViewVisualColumn: 8,
        };
        view.getCursorColumnSelectData = () => column;
        view.setCursorColumnSelectData = (value) => {
          column = value;
        };
        CoreNavigationCommands[name].runCoreEditorCommand(view, {});
        const starts = Array.from({ length: paged ? 7 : 2 }, (_, i) =>
          model.getOffsetAt(new monaco.Position(101 + i * sign, 9)),
        );
        assert.deepEqual(
          ranges(),
          starts.map((at) => [at, at]),
          name,
        );
        for (const [motion, width] of [
          ['Right', 1],
          ['Left', 0],
          ['Left', -1],
        ]) {
          CoreNavigationCommands['CursorColumnSelect' + motion].runCoreEditorCommand(view, {});
          assert.deepEqual(
            ranges(),
            starts.map((at) => [at, at + width]),
            name + ' ' + motion,
          );
        }
      });
    }
    await exercise(document, origin, origin, ({ view, ranges }) => {
      const layout = view.viewLayout;
      const scroll = () =>
        CoreNavigationCommands['ScrollPage' + direction].runCoreEditorCommand(view, {});
      layout.setScrollPosition({ scrollTop: 220 }, 1);
      scroll();
      assert.equal(layout.getCurrentScrollTop(), 220 + 6 * 22 * sign);
      layout.setScrollPosition({ scrollTop: sign > 0 ? layout.getScrollHeight() : 0 }, 1);
      scroll();
      const { startLineNumber, endLineNumber } = layout.getLinesViewportData();
      assert.deepEqual([startLineNumber, endLineNumber], sign > 0 ? [193, 200] : [1, 8]);
      assert.deepEqual(ranges(), [[origin, origin]]);
    });
  }
}
console.log(
  'Verified SQL selection search, Match Case, scoped matches, primary cursor order, column gestures and paging',
);
window.close();
console.log(
  'Verified version diff moves, reference navigation, suggestion focus and SQL hover verbosity guards',
);

const overrides = new Map([
  ['Tab', 'acceptSuggestionOrIndent'],
  ['Ctrl+Space', 'complete'],
  ['Ctrl+Enter', 'runAll'],
  ['Ctrl+Shift+Enter', 'runCurrent'],
  ['Ctrl+=', 'zoomIn'],
  ['Ctrl+-', 'zoomOut'],
  ['Ctrl+Shift+F', 'format'],
]);
const webKeys = [...source.matchAll(/editor\.addCommand\(\s*([^,]+),/g)].map((match) =>
  match[1]
    .split('|')
    .map((token) => token.trim().split('.').at(-1))
    .map(
      (name) => ({ CtrlCmd: 'Ctrl', Equal: '=', Minus: '-', KeyF: 'F', KeyI: 'I' })[name] ?? name,
    )
    .join('+'),
);
assert.equal(webKeys.filter((key) => key === 'Ctrl+I').length, 1);
assert.deepEqual(
  webKeys.filter((k) => k !== 'Ctrl+I'),
  [...overrides.keys()],
);
for (const [key, action] of overrides)
  rows.push(['pondpilot.' + action, '', key, 'sqlEditorFocus']);
const output = [
  'command\tlabel\tshortcut\twhen',
  ...rows.map((row) => row.join('\t')).sort(),
  '',
].join('\n');
const file = new URL('./editor-commands.tsv', import.meta.url);
if (process.argv.includes('--write')) writeFileSync(file, output);
else assert.equal(readFileSync(file, 'utf8'), output, 'Monaco command inventory changed');
console.log(
  'Inventoried ' + actions.length + ' Monaco actions and ' + bindings.length + ' default bindings',
);
