import type { monaco } from './monaco-setup';

/**
 * A keyboard shortcut of this editor. `editor.addCommand` alone adds it to every editor on the
 * page, and the one that was opened last wins: Ctrl+Enter would run the query of another tab.
 */
export function addEditorCommand(
  editor: monaco.editor.IStandaloneCodeEditor,
  keybinding: number,
  handler: () => void,
  when?: string,
): void {
  const isHere = `editorId == '${editor.getId()}'`;
  editor.addCommand(keybinding, handler, when ? `${isHere} && ${when}` : isHere);
}
