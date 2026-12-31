import { NewId } from './new-id';

export type SQLScriptId = NewId<'SQLScriptId'>;

export type ScriptLanguage = 'sql' | 'prql';

export type SQLScript = {
  id: SQLScriptId;
  /**
   * The name of the script without extension.
   *
   * The extension follows from the language, see `getScriptFileName`.
   */
  name: string;
  content: string;
  /**
   * Absent for SQL, which every script was before PRQL support. PRQL is
   * compiled to SQL first and then runs like any other script.
   */
  language?: ScriptLanguage;
  /**
   * Set while the script is as it came from a link or a file. Nothing of it may
   * run by itself until the user has run it once, as anybody can have written it.
   */
  isForeign?: boolean;
};

export type SQLScriptSession = {
  scriptId: SQLScriptId;
  currentCatalog: string | null;
  currentSchema: string | null;
  /**
   * The full `search_path` captured after a run (raw value from
   * `current_setting('search_path')`). Restored on replay so a multi-entry
   * path survives connection eviction and reload; `null`/absent means the
   * default path for `currentSchema` is used. Optional for backward
   * compatibility with sessions persisted before this field existed.
   */
  searchPath?: string | null;
  isTransient: boolean;
};

export type ScriptExecutionState = 'idle' | 'running' | 'error' | 'success';

/** For PRQL, `selection` runs the steps up to the cursor. */
export type RunScriptMode = 'all' | 'selection';
