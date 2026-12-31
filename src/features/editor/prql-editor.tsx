import { formatPrqlInEditor } from '@controllers/prql-formatter';
import { useEditorPreferences } from '@hooks/use-editor-preferences';
import { useDidUpdate } from '@mantine/hooks';
import type { TabId } from '@models/tab';
import MonacoEditor from '@monaco-editor/react';
import type { SchemaMetadata } from '@pondpilot/flowscope-core';
import {
  expectsPrqlValue,
  getPrqlCompletionContext,
  getPrqlCompletions,
  getRelationColumns,
  PrqlColumn,
  PrqlCompletionKind,
} from '@utils/prql/completion';
import { getPrqlDefinitions } from '@utils/prql/pipeline';
import { toPrqlLiteral } from '@utils/prql/steps';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

import { addEditorCommand } from './editor-commands';
import {
  createSqlEditorOptions,
  FontWeight,
  getFontWeightValue,
  getPrefersReducedMotion,
  updateQuickOpenPositionVars,
} from './editor-options';
import { useEditorTheme } from './hooks';
import { monaco } from './monaco-setup';
import { registerPrqlExplanations } from './prql-explanations';
import { PRQL_LANGUAGE_ID } from './prql-language';
import { PrqlLive, PrqlLiveStatus, PrqlLiveStep } from './prql-live';
import { PrqlStart } from './prql-start';
import { useDuckDBConnectionPool } from '../duckdb-context/duckdb-context';
import './prql-editor.css';

export interface PrqlEditorHandle {
  editor: monaco.editor.IStandaloneCodeEditor | null;
  live: PrqlLive | null;
}

interface PrqlEditorProps {
  tabId: TabId;
  colorSchemeDark: boolean;
  value: string;
  schema?: SchemaMetadata;
  path?: string;
  active: boolean;
  /** Changes when the query may find other data than before. */
  dataVersion: unknown;
  isLive: boolean;
  /** Whether the query may do something before the user runs it. */
  isTrusted: boolean;
  remoteCatalogs: Set<string>;
  onChange: (value: string) => void;
  onBlur: () => void;
  onRun: () => void;
  onRunToCursor: () => void;
  /** The SQL of the result in the table. */
  getShownSql: () => string | null;
  onLiveStep: (step: PrqlLiveStep) => void;
  onLiveStatus: (status: PrqlLiveStatus) => void;
  onLiveProblem: (problem: string | null) => void;
  onKeyDown: (event: monaco.IKeyboardEvent) => void;
}

const COMPLETION_KINDS: Record<PrqlCompletionKind, monaco.languages.CompletionItemKind> = {
  transform: monaco.languages.CompletionItemKind.Keyword,
  function: monaco.languages.CompletionItemKind.Function,
  table: monaco.languages.CompletionItemKind.Struct,
  column: monaco.languages.CompletionItemKind.Field,
};

export const PrqlEditor = forwardRef<PrqlEditorHandle, PrqlEditorProps>((props, ref) => {
  const { colorSchemeDark, value, path, schema, onChange } = props;
  const { themeName, themeData } = useEditorTheme(colorSchemeDark);
  const { preferences, updatePreference } = useEditorPreferences();
  const pool = useDuckDBConnectionPool();

  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const disposablesRef = useRef<monaco.IDisposable[]>([]);
  // Monaco keeps the callbacks from the first render.
  const latestRef = useRef({ ...props, pool, preferences, updatePreference });
  latestRef.current = { ...props, pool, preferences, updatePreference };

  const liveRef = useRef<PrqlLive | null>(null);
  const [isEmpty, setIsEmpty] = useState(!value.trim());

  useImperativeHandle(ref, () => ({
    get editor() {
      return editorRef.current;
    },
    get live() {
      return liveRef.current;
    },
  }));

  useEffect(
    () => () => {
      disposablesRef.current.forEach((disposable) => disposable.dispose());
      disposablesRef.current = [];
    },
    [],
  );

  const { active, isLive, isTrusted, dataVersion } = props;
  useEffect(() => {
    liveRef.current?.setPool(pool);
  }, [pool]);
  const knownVersionRef = useRef(dataVersion);
  useDidUpdate(() => {
    // Hidden editors stay mounted. They catch up when somebody looks at them.
    if (!active || knownVersionRef.current === dataVersion) return;
    knownVersionRef.current = dataVersion;
    liveRef.current?.refresh();
  }, [dataVersion, active]);
  useDidUpdate(() => {
    liveRef.current?.toggle();
  }, [isLive]);
  useDidUpdate(() => {
    liveRef.current?.trust();
  }, [isTrusted]);

  const getColumns = async (source: string): Promise<PrqlColumn[]> => {
    const { signal } = new AbortController();
    const description = await liveRef.current?.getDatabase()?.describe(source, signal, true);
    return description && 'columns' in description ? description.columns : [];
  };

  const handleMount = (editor: monaco.editor.IStandaloneCodeEditor) => {
    editorRef.current = editor;
    const model = editor.getModel();
    if (!model) return;

    monaco.editor.defineTheme(themeName, themeData as monaco.editor.IStandaloneThemeData);
    monaco.editor.setTheme(themeName);

    const live = new PrqlLive(editor, latestRef.current.tabId, () => {
      const { onLiveStep, onLiveStatus, onLiveProblem, schema: currentSchema } = latestRef.current;
      return {
        isEnabled: latestRef.current.isLive,
        isTrusted: latestRef.current.isTrusted,
        remoteCatalogs: latestRef.current.remoteCatalogs,
        currentCatalog: currentSchema?.defaultCatalog,
        getShownSql: latestRef.current.getShownSql,
        onStep: onLiveStep,
        onStatus: onLiveStatus,
        onProblem: onLiveProblem,
      };
    });
    liveRef.current = live;
    live.setPool(latestRef.current.pool);

    const updateQuickOpen = () => updateQuickOpenPositionVars(editor);
    updateQuickOpen();
    window.addEventListener('resize', updateQuickOpen);

    const changeFontSize = (change: number) => {
      const { preferences: current, updatePreference: update } = latestRef.current;
      update('fontSize', Math.min(2, Math.max(0.4, current.fontSize + change)));
    };

    const { KeyCode, KeyMod } = monaco;
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyCode.Space, () =>
      editor.trigger('keyboard', 'editor.action.triggerSuggest', {}),
    );
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyCode.Enter, () => latestRef.current.onRun());
    // The list of columns opens right behind `select {`. There, Enter starts a new line, unless
    // somebody has chosen a column with the arrow keys.
    const opensLine = editor.createContextKey<boolean>('prqlEnterOpensLine', false);
    addEditorCommand(
      editor,
      KeyCode.Enter,
      () => {
        editor.trigger('keyboard', 'hideSuggestWidget', {});
        editor.trigger('keyboard', 'type', { text: '\n' });
      },
      'suggestWidgetVisible && prqlEnterOpensLine',
    );
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyCode.Equal, () => changeFontSize(0.1));
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyCode.Minus, () => changeFontSize(-0.1));
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyF, () =>
      formatPrqlInEditor(editor),
    );

    disposablesRef.current.push(
      {
        dispose: () => {
          live.dispose();
          liveRef.current = null;
          window.removeEventListener('resize', updateQuickOpen);
        },
      },
      editor.onDidLayoutChange(updateQuickOpen),
      editor.onDidBlurEditorText(() => latestRef.current.onBlur()),
      editor.onKeyDown((event) => {
        const { UpArrow, DownArrow, PageUp, PageDown } = KeyCode;
        if ([UpArrow, DownArrow, PageUp, PageDown].includes(event.keyCode)) opensLine.set(false);
        latestRef.current.onKeyDown(event);
      }),
      editor.onDidChangeCursorPosition(({ position }) => {
        const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
        opensLine.set(/[{[(,]\s*$/.test(before));
      }),
      editor.addAction({
        id: 'pondpilot.prql.runToCursor',
        label: 'Run up to Cursor',
        keybindings: [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Enter],
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 0,
        run: () => latestRef.current.onRunToCursor(),
      }),
      monaco.languages.registerCodeActionProvider(PRQL_LANGUAGE_ID, {
        provideCodeActions: (target, range) => {
          const actions = target === model ? live.getProblems() : [];
          return {
            dispose: () => undefined,
            actions: actions.flatMap(({ message, span, fixes }) => {
              const from = model.getPositionAt(span?.start ?? 0);
              const to = model.getPositionAt(span?.end ?? model.getValueLength());
              const isHere =
                range.startLineNumber <= to.lineNumber && range.endLineNumber >= from.lineNumber;
              return isHere
                ? fixes.map((fix, index) => ({
                    title: fix.title,
                    kind: 'quickfix',
                    isPreferred: index === 0 && fixes.length === 1,
                    diagnostics: monaco.editor
                      .getModelMarkers({ resource: model.uri })
                      .filter((marker) => marker.message === message),
                    edit: {
                      edits: fix.edits.map(({ start, end, text }) => {
                        const first = model.getPositionAt(start);
                        const last = model.getPositionAt(end);
                        return {
                          resource: model.uri,
                          versionId: model.getVersionId(),
                          textEdit: {
                            text,
                            range: new monaco.Range(
                              first.lineNumber,
                              first.column,
                              last.lineNumber,
                              last.column,
                            ),
                          },
                        };
                      }),
                    },
                  }))
                : [];
            }),
          };
        },
      }),
      ...registerPrqlExplanations(model, live),
      monaco.languages.registerCompletionItemProvider(PRQL_LANGUAGE_ID, {
        triggerCharacters: ['.', ' ', '{', '(', '`', '"', '='],
        provideCompletionItems: async (target, position, { triggerKind }) => {
          // Providers are global, and every open script has an editor.
          if (target !== model) return { suggestions: [] };

          const context = getPrqlCompletionContext(target.getValue(), target.getOffsetAt(position));
          const isTyped = triggerKind === monaco.languages.CompletionTriggerKind.TriggerCharacter;
          if (
            isTyped &&
            !context.value &&
            !expectsPrqlValue(target.getValue(), target.getOffsetAt(position))
          ) {
            return { suggestions: [] };
          }
          if (context.value) {
            const { column, start } = context.value;
            const values = context.previousSteps
              ? await live.findValues(context.previousSteps, column)
              : [];
            if (target.isDisposed()) return { suggestions: [] };
            const from = target.getPositionAt(start);
            // Replace the rest of the text as well, up to the closing quote.
            const behind = target.getLineContent(position.lineNumber).slice(position.column - 1);
            const rest = /^(?:\\.|[^"\\])*"/.exec(behind)?.[0].length ?? 0;
            return {
              suggestions: values.flatMap(({ value: text, count }, index) => {
                const literal = toPrqlLiteral('string', text);
                if (literal === null) return [];
                return {
                  label: text,
                  insertText: literal.slice(1),
                  filterText: text,
                  detail: `${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}`,
                  kind: monaco.languages.CompletionItemKind.Value,
                  sortText: String(index).padStart(6, '0'),
                  range: new monaco.Range(
                    from.lineNumber,
                    from.column,
                    position.lineNumber,
                    position.column + rest,
                  ),
                };
              }),
            };
          }

          const needsColumns =
            context.isJoin || (!context.wantsTable && !context.atStepStart && !context.qualifier);
          const columns =
            needsColumns && context.previousSteps ? await getColumns(context.previousSteps) : [];
          if (target.isDisposed()) return { suggestions: [] };

          const word = target.getWordUntilPosition(position);
          const range = new monaco.Range(
            position.lineNumber,
            word.startColumn,
            position.lineNumber,
            word.endColumn,
          );
          // The schema has no files and no names from `let`.
          const relationColumns = new Map<string, PrqlColumn[]>();
          const tables = [
            ...(context.relations.length > 1 || context.qualifier
              ? context.relations.map((relation) => relation.source)
              : []),
            ...(context.joinSource ? [context.joinSource] : []),
          ];
          if (tables.length > 0) {
            const definitions = getPrqlDefinitions(target.getValue(), target.getOffsetAt(position));
            for (const table of tables) {
              if (!getRelationColumns(table, latestRef.current.schema).length) {
                relationColumns.set(table, await live.describeTable(definitions, table));
              }
            }
          }
          if (target.isDisposed()) return { suggestions: [] };

          const completions = getPrqlCompletions(
            context,
            columns,
            latestRef.current.schema,
            relationColumns,
          );
          return {
            suggestions: completions.map((item, index) => ({
              label: item.label,
              insertText: item.snippet ?? item.insertText,
              insertTextRules: item.snippet
                ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet
                : undefined,
              // Goes on with the tables or the columns, unless Tab first goes to a placeholder.
              command: /^\w+ \{?\$0\}?$/.test(item.snippet ?? '')
                ? { id: 'editor.action.triggerSuggest', title: '' }
                : undefined,
              detail: item.detail,
              documentation: item.documentation && { value: item.documentation },
              kind: COMPLETION_KINDS[item.kind],
              sortText: String(index).padStart(6, '0'),
              range,
            })),
          };
        },
      }),
    );
  };

  useEffect(() => {
    monaco.editor.defineTheme(themeName, themeData as monaco.editor.IStandaloneThemeData);
    monaco.editor.setTheme(themeName);
  }, [themeName, themeData]);

  const startWith = (table: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    const text = `from ${table}\n`;
    editor.executeEdits('prql-start', [{ range: new monaco.Range(1, 1, 1, 1), text }]);
    editor.setPosition({ lineNumber: 2, column: 1 });
    editor.focus();
    liveRef.current?.start();
  };

  return (
    <div className="relative w-full h-full">
      {isEmpty && <PrqlStart schema={schema} onPick={startWith} />}
      <MonacoEditor
        value={value}
        defaultLanguage={PRQL_LANGUAGE_ID}
        theme={themeName}
        path={path}
        onMount={handleMount}
        onChange={(newValue) => {
          setIsEmpty(!newValue?.trim());
          if (typeof newValue === 'string') onChange(newValue);
        }}
        options={{
          ...createSqlEditorOptions(getPrefersReducedMotion()),
          fontSize: preferences.fontSize * 16,
          fontFamily: "'IBM Plex Mono', monospace",
          fontWeight: getFontWeightValue(preferences.fontWeight as FontWeight),
          minimap: { enabled: preferences.minimap, scale: 1, showSlider: 'mouseover' },
          automaticLayout: true,
          linkedEditing: false,
          codeLens: false,
          // Behind a word that is complete, Enter starts the next step.
          acceptSuggestionOnEnter: 'smart',
        }}
      />
    </div>
  );
});
