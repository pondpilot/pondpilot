import { showError } from '@components/app-notifications';
import type { SQLScriptId } from '@models/sql-script';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { getErrorMessage } from '@utils/error-classification';

/** Loads the converter only when somebody needs it. `text` can be a part of the script. */
export async function convertToPrql(
  pool: AsyncDuckDBConnectionPool,
  scriptId: SQLScriptId,
  text?: string,
): Promise<void> {
  try {
    const { convertScriptToPrql } = await import('./prql-converter');
    await convertScriptToPrql(pool, scriptId, text);
  } catch (error) {
    showError({ title: 'Could not convert to PRQL', message: getErrorMessage(error) });
  }
}
