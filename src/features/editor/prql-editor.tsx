import { formatPrqlInEditor } from '@controllers/prql-formatter';
import { useEditorPreferences } from '@hooks/use-editor-preferences';
import type { TabId } from '@models/tab';
import MonacoEditor from '@monaco-editor/react';
import type { SchemaMetadata } from '@pondpilot/flowscope-core';
import {
  getPrqlCompletionContext,
  getPrqlCompletions,
  PrqlColumn,
  PrqlCompletionKind,
} from '@utils/prql/completion';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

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
import { describePrqlColumns } from './prql-columns';
import { PRQL_LANGUAGE_ID } from './prql-language';
import { compilePrql } from '../../workers/prql-client';
import { useDuckDBConnectionPool } from '../duckdb-context/duckdb-context';

const DIAGNOSTICS_DELAY_MS = 300;
const MARKER_OWNER = 'prql';

export interface PrqlEditorHandle {
  editor: monaco.editor.IStandaloneCodeEditor | null;
}

interface PrqlEditorProps {
  tabId: TabId;
  colorSchemeDark: boolean;
  value: string;
  schema?: SchemaMetadata;
  path?: string;
  onChange: (value: string) => void;
  onBlur: () => void;
  onRun: () => void;
  onRunToCursor: () => void;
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

  const columnsRef = useRef<{ source: string; columns: Promise<PrqlColumn[]> } | null>(null);
  useEffect(() => {
    columnsRef.current = null;
  }, [schema]);

  useImperativeHandle(ref, () => ({
    get editor() {
      return editorRef.current;
    },
  }));

  useEffect(
    () => () => {
      disposablesRef.current.forEach((disposable) => disposable.dispose());
      disposablesRef.current = [];
    },
    [],
  );

  const getColumns = (source: string): Promise<PrqlColumn[]> => {
    const { pool: currentPool, tabId } = latestRef.current;
    if (!currentPool) return Promise.resolve([]);
    if (columnsRef.current?.source !== source) {
      const columns = describePrqlColumns(currentPool, tabId, source).catch(() => []);
      columnsRef.current = { source, columns };
    }
    return columnsRef.current.columns;
  };

  const handleMount = (editor: monaco.editor.IStandaloneCodeEditor) => {
    editorRef.current = editor;
    const model = editor.getModel();
    if (!model) return;

    monaco.editor.defineTheme(themeName, themeData as monaco.editor.IStandaloneThemeData);
    monaco.editor.setTheme(themeName);

    let diagnosticsTimer: number | undefined;
    const showDiagnostics = async () => {
      const version = model.getVersionId();
      const source = model.getValue();
      const result = source.trim() ? await compilePrql(source).catch(() => null) : null;
      if (model.isDisposed() || model.getVersionId() !== version) return;

      const markers = result && !result.ok ? result.errors : [];
      monaco.editor.setModelMarkers(
        model,
        MARKER_OWNER,
        markers.map(({ message, hints, span }) => {
          const start = model.getPositionAt(span?.start ?? 0);
          const end = model.getPositionAt(span?.end ?? source.length);
          return {
            severity: monaco.MarkerSeverity.Error,
            message: [message, ...hints].join('\n'),
            startLineNumber: start.lineNumber,
            startColumn: start.column,
            endLineNumber: end.lineNumber,
            endColumn: end.column,
          };
        }),
      );
    };
    const scheduleDiagnostics = () => {
      window.clearTimeout(diagnosticsTimer);
      diagnosticsTimer = window.setTimeout(showDiagnostics, DIAGNOSTICS_DELAY_MS);
    };
    showDiagnostics();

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
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyCode.Equal, () => changeFontSize(0.1));
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyCode.Minus, () => changeFontSize(-0.1));
    addEditorCommand(editor, KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyF, () =>
      formatPrqlInEditor(editor),
    );

    disposablesRef.current.push(
      {
        dispose: () => {
          window.clearTimeout(diagnosticsTimer);
          window.removeEventListener('resize', updateQuickOpen);
        },
      },
      editor.onDidLayoutChange(updateQuickOpen),
      editor.onDidChangeModelContent(scheduleDiagnostics),
      editor.onDidBlurEditorText(() => latestRef.current.onBlur()),
      editor.onKeyDown((event) => latestRef.current.onKeyDown(event)),
      editor.addAction({
        id: 'pondpilot.prql.runToCursor',
        label: 'Run up to Cursor',
        keybindings: [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Enter],
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 0,
        run: () => latestRef.current.onRunToCursor(),
      }),
      monaco.languages.registerCompletionItemProvider(PRQL_LANGUAGE_ID, {
        triggerCharacters: ['.', ' ', '{', '(', '`'],
        provideCompletionItems: async (target, position) => {
          // Providers are global, and every open script has an editor.
          if (target !== model) return { suggestions: [] };

          const context = getPrqlCompletionContext(target.getValue(), target.getOffsetAt(position));
          const needsColumns = !context.wantsTable && !context.atStepStart && !context.qualifier;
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
          const completions = getPrqlCompletions(context, columns, latestRef.current.schema);
          return {
            suggestions: completions.map((item, index) => ({
              label: item.label,
              insertText: item.insertText,
              detail: item.detail,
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

  return (
    <div className="relative w-full h-full">
      <MonacoEditor
        value={value}
        defaultLanguage={PRQL_LANGUAGE_ID}
        theme={themeName}
        path={path}
        onMount={handleMount}
        onChange={(newValue) => {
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
        }}
      />
    </div>
  );
});
