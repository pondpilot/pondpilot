import { showError, showSuccess, showWarning } from '@components/app-notifications';
import type { monaco } from '@features/editor/monaco-setup';
import type { SQLScript } from '@models/sql-script';
import { describeCompilerError } from '@utils/prql/fixes';
import { hasPrqlComments } from '@utils/prql/pipeline';

import { updateSQLScriptContent } from './sql-script';
import { formatPrql } from '../workers/prql-client';

/** Returns the formatted query, or null after telling the user why there is none. */
async function formatOrExplain(source: string): Promise<string | null> {
  if (!source.trim()) return null;

  if (hasPrqlComments(source)) {
    showWarning({
      title: 'Query not formatted',
      message: 'The PRQL formatter would remove your comments.',
      autoClose: 4000,
      id: 'prql-format-comments',
    });
    return null;
  }

  try {
    const result = await formatPrql(source);
    if (result.ok) return result.output;
    showError({
      title: 'PRQL formatting failed',
      message: describeCompilerError(source, result.errors[0]),
      autoClose: 3000,
      id: 'prql-format-error',
    });
  } catch (error) {
    showError({
      title: 'PRQL formatting failed',
      message: (error as Error).message,
      autoClose: 3000,
      id: 'prql-format-error',
    });
  }
  return null;
}

const showFormatted = () =>
  showSuccess({
    title: 'PRQL formatted successfully',
    message: '',
    autoClose: 2000,
    id: 'prql-format',
  });

export async function formatAndApplyPrqlScript(script: SQLScript): Promise<void> {
  const formatted = await formatOrExplain(script.content);
  if (formatted === null) return;
  if (formatted !== script.content) updateSQLScriptContent(script.id, formatted);
  showFormatted();
}

export async function formatPrqlInEditor(
  editor: monaco.editor.IStandaloneCodeEditor,
): Promise<void> {
  const model = editor.getModel();
  if (!model) return;

  const version = model.getVersionId();
  const formatted = await formatOrExplain(model.getValue());
  // Do not overwrite what was typed in the meantime.
  if (formatted === null || model.isDisposed() || model.getVersionId() !== version) return;

  editor.executeEdits('prql-format', [
    { range: model.getFullModelRange(), text: formatted, forceMoveMarkers: true },
  ]);
  showFormatted();
}
