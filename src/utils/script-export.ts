import { SQLScript } from '@models/sql-script';
import { sanitizeFileName } from '@utils/export-data';
import { getScriptFileName } from '@utils/script-language';

/**
 * Exports a single script as a file
 * @param script - The script to export
 */
export const exportSingleScript = (script: SQLScript): void => {
  const fileName = getScriptFileName({ ...script, name: sanitizeFileName(script.name) });
  const { content } = script;

  // Create download link
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
};
