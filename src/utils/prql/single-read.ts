import { classifySQLStatement, SQLStatement } from '@utils/editor/sql';

/**
 * Whether generated SQL is one statement that reads. PRQL can contain raw SQL,
 * and this decides what may run without anybody pressing Run. It says no
 * whenever a semicolon might separate statements.
 */
export function isSingleRead(sql: string): boolean {
  const { type } = classifySQLStatement(sql);
  if (type !== SQLStatement.SELECT && type !== SQLStatement.WITH) return false;
  // Writes inside of a CTE, such as `WITH x AS (DELETE ... RETURNING *)`.
  if (
    /\b(?:insert\s+into|delete\s+from|update\s+\S+\s+set|copy|attach|install|load)\b/i.test(sql)
  ) {
    return !/\(\s*(?:insert\s+into|delete\s+from|update\s+\S+\s+set|copy|attach|install|load)\b/i.test(
      sql,
    );
  }
  if (!sql.includes(';')) return true;
  // Comments, dollar quotes and escapes could hide where a string ends.
  if (/--|\/\*|\$|\\/.test(sql)) return false;
  return !sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, '').includes(';');
}
