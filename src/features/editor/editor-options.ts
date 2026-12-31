import type { monaco } from './monaco-setup';

export type FontWeight = 'light' | 'regular' | 'semibold' | 'bold';

export function getFontWeightValue(weight: FontWeight): string {
  switch (weight) {
    case 'light':
      return '300';
    case 'regular':
      return '400';
    case 'semibold':
      return '600';
    case 'bold':
      return '700';
  }
}

/**
 * Detects user's preference for reduced motion (accessibility setting).
 * Used to disable animations for users who prefer reduced motion.
 */
export const getPrefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export const updateQuickOpenPositionVars = (editor: monaco.editor.IStandaloneCodeEditor) => {
  // Monaco quick input uses viewport coordinates when overflow widgets are fixed.
  if (typeof document === 'undefined') return;
  const editorDomNode = editor.getDomNode();
  if (!editorDomNode) return;

  const rect = editorDomNode.getBoundingClientRect();
  const root = document.documentElement;
  root.style.setProperty('--monaco-editor-left', `${rect.left}px`);
  root.style.setProperty('--monaco-editor-width', `${rect.width}px`);
};

/**
 * Shared Monaco editor options for SQL editing.
 * These provide enhanced UX features like bracket colorization and guides.
 *
 * @param prefersReducedMotion - Whether to disable animations for accessibility
 */
export const createSqlEditorOptions = (
  prefersReducedMotion: boolean,
): monaco.editor.IStandaloneEditorConstructionOptions => ({
  scrollBeyondLastLine: false,
  wordWrap: 'on',

  // Bracket pair colorization: color-coded parentheses help visualize nested subqueries
  bracketPairColorization: {
    enabled: true,
    independentColorPoolPerBracketType: true,
  },

  // Bracket guides: visual lines connecting matching brackets for complex SQL
  guides: {
    bracketPairs: true,
    bracketPairsHorizontal: 'active',
    highlightActiveBracketPair: true,
    indentation: true,
    highlightActiveIndentation: true,
  },

  // Selection highlighting: select text to see all occurrences in the document
  occurrencesHighlight: 'singleFile',
  selectionHighlight: true,

  // Quick suggestions: auto-trigger completions while typing (disabled in comments to reduce noise)
  quickSuggestions: {
    other: true,
    comments: false,
    strings: true,
  },
  // 100ms delay balances responsiveness with performance
  quickSuggestionsDelay: 100,

  // Smooth animations (disabled when user prefers reduced motion)
  smoothScrolling: !prefersReducedMotion,
  cursorBlinking: prefersReducedMotion ? 'blink' : 'smooth',
  cursorSmoothCaretAnimation: prefersReducedMotion ? 'off' : 'on',

  // Cursor width of 2px provides good visibility without being intrusive
  cursorWidth: 2,

  // Vertical padding provides breathing room at document edges
  padding: {
    top: 8,
    bottom: 8,
  },

  // Code folding: collapse multi-line statements for better navigation
  folding: true,
  foldingStrategy: 'auto',

  // Render widgets (signature help, hover) in fixed position to escape container overflow
  fixedOverflowWidgets: true,

  // Enable linked editing for simultaneous renaming of CTE/table references
  linkedEditing: true,

  // Show code lens (reference counts) above definitions
  codeLens: true,
});
