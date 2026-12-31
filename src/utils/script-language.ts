import { ScriptLanguage, SQLScript } from '@models/sql-script';

export const getScriptLanguage = (script: Pick<SQLScript, 'language'>): ScriptLanguage =>
  script.language ?? 'sql';

/** The languages have the same names as their file extensions. */
export const getScriptFileName = (script: Pick<SQLScript, 'name' | 'language'>): string =>
  `${script.name}.${getScriptLanguage(script)}`;

export const getLanguageFromFileName = (fileName: string): ScriptLanguage =>
  fileName.toLowerCase().endsWith('.prql') ? 'prql' : 'sql';
