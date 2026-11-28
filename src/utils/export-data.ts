import { DataAdapterApi, SourceSessionRunner } from '@models/data-adapter';
import { DataTable, DBTableOrViewSchema } from '@models/db';
import { getFormatDefinition, getFormatExtension } from '@models/export-format-registry';
import {
  BaseExportOptions,
  DelimitedTextExportOptions,
  ExportFormat,
  JsonExportOptions,
  MarkdownExportOptions,
  PARQUET_COMPRESSIONS,
  ParquetExportOptions,
  SqlExportOptions,
  XlsxExportOptions,
  XmlExportOptions,
  sqlTypeMap,
} from '@models/export-options';
import { parseDuckDBType, DuckDBTypeNode } from '@utils/duckdb/type-parser';
import { quote } from '@utils/helpers';
import { formatTableData, getStringifyTypedRows } from '@utils/table';
import type * as arrow from 'apache-arrow';

/**
 * Sanitizes a string to be safe for use in a filename
 * Removes illegal characters and replaces some characters with safer alternatives
 */
export function sanitizeFileName(fileName: string): string {
  return fileName
    .replace(/[<>:"\\|?*]/g, '_')
    .replace(/\//g, '_')
    .replace(/^\.+/, '_')
    .replace(/\.+$/, '_')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Sanitizes a cell value to prevent formula injection in spreadsheet applications
 */
export function sanitizeForExcel(value: string): string {
  // If value starts with =, +, -, @, it could be a formula injection attempt
  if (value && typeof value === 'string' && /^[=+\-@]/.test(value)) {
    // Prepend a single quote to neutralize the formula
    return `'${value}`;
  }
  return value;
}

/**
 * Creates file name for export based on tab name and format
 */
export function createExportFileName(tabName: string, format: ExportFormat): string {
  const sanitizedName = sanitizeFileName(tabName);
  const extension = getFormatExtension(format);
  return `${sanitizedName}.${extension}`;
}

/**
 * Converts columns and data to CSV string
 */
export function toCsvString(
  columns: DBTableOrViewSchema,
  data: DataTable,
  options: DelimitedTextExportOptions,
): string {
  return toDelimitedString(columns, data, { ...options, delimiter: ',' });
}

/**
 * Converts columns and data to TSV string
 */
export function toTsvString(
  columns: DBTableOrViewSchema,
  data: DataTable,
  options: DelimitedTextExportOptions,
): string {
  return toDelimitedString(columns, data, { ...options, delimiter: '\t' });
}

/**
 * General function for delimited text (CSV/TSV)
 */
function toDelimitedString(
  columns: DBTableOrViewSchema,
  data: DataTable,
  options: DelimitedTextExportOptions,
): string {
  const quoteChar = '"';
  const escapeChar = '"';
  const formattedRows = getStringifyTypedRows(data, columns, '');
  const sanitizedRows = formattedRows.map((row) => row.map((value) => sanitizeForExcel(value)));
  const dataContent = formatTableData(sanitizedRows, options.delimiter);
  let content = '';
  if (options.includeHeader) {
    const headerRow = columns
      .map((col) => {
        const headerText = col.name;
        if (
          headerText.includes(options.delimiter) ||
          headerText.includes(quoteChar) ||
          headerText.includes('\n')
        ) {
          const escaped = headerText.replace(new RegExp(quoteChar, 'g'), escapeChar + quoteChar);
          return quoteChar + escaped + quoteChar;
        }
        return headerText;
      })
      .join(options.delimiter);
    content = `${headerRow}\n${dataContent}`;
  } else {
    content = dataContent;
  }
  return content;
}

/**
 * Exports data as CSV or TSV
 */
export async function exportAsDelimitedText(
  dataAdapter: DataAdapterApi,
  options: DelimitedTextExportOptions,
  fileName: string,
): Promise<void> {
  const data = await dataAdapter.getAllTableData(null);
  const columns = dataAdapter.currentSchema;
  let content = '';
  if (options.delimiter === ',') {
    content = toCsvString(columns, data, options);
  } else if (options.delimiter === '\t') {
    content = toTsvString(columns, data, options);
  } else {
    content = toDelimitedString(columns, data, options);
  }
  downloadFile(content, fileName, 'text/plain;charset=utf-8');
}

/**
 * Exports data as Excel/XLSX
 */
export async function exportAsXlsx(
  dataAdapter: DataAdapterApi,
  options: XlsxExportOptions,
  fileName: string,
): Promise<void> {
  const data = await dataAdapter.getAllTableData(null);
  const columns = dataAdapter.currentSchema;

  const wsData = options.includeHeader ? [columns.map((col) => col.name)] : [];

  data.forEach((row) => {
    const rowData = columns.map((col) => {
      const value = row[col.id]; // Use col.id instead of col.name
      if (value === null || value === undefined) {
        return '';
      }

      // If it's a string, sanitize it to prevent formula injection
      return typeof value === 'string' ? sanitizeForExcel(value) : value;
    });
    wsData.push(rowData);
  });

  try {
    const XLSX = await import('xlsx');

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, options.sheetName);

    const xlsxData = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    downloadFile(
      new Blob([xlsxData], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      fileName,
    );
  } catch (error) {
    console.error('Failed to load Excel export library:', error);
    throw new Error(
      'Could not load Excel export functionality. Please try again or use another format.',
    );
  }
}

/**
 * Quotes a SQL identifier (table or column name) using ANSI standard double quotes
 * Escapes any double quotes within the identifier
 */
function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * Converts columns and data to SQL string (CREATE TABLE + INSERTs)
 */
export function toSqlString(
  columns: DBTableOrViewSchema,
  data: DataTable,
  options: SqlExportOptions,
): string {
  let sqlContent = '';

  if (options.includeCreateTable) {
    sqlContent += `DROP TABLE IF EXISTS ${quoteIdentifier(options.tableName)};\n`;
    sqlContent += `CREATE TABLE ${quoteIdentifier(options.tableName)} (\n`;
    const columnDefinitions = columns.map((col) => {
      if (options.includeDataTypes) {
        const sqlType = sqlTypeMap[col.sqlType];
        return `  ${quoteIdentifier(col.name)} ${sqlType}${col.nullable ? '' : ' NOT NULL'}`;
      }
      return `  ${quoteIdentifier(col.name)}`;
    });

    sqlContent += columnDefinitions.join(',\n');
    sqlContent += '\n);\n\n';
  }

  // Generate INSERT statements
  const quotedColumnNames = columns.map((col) => quoteIdentifier(col.name)).join(', ');
  const unquotedColumnNames = columns.map((col) => col.name).join(', ');

  if (options.includeHeader) {
    sqlContent += `-- Inserting data into ${options.tableName}\n`;
    sqlContent += `-- Columns: ${unquotedColumnNames}\n\n`;
  }

  const BATCH_SIZE = 100;
  for (let i = 0; i < data.length; i += BATCH_SIZE) {
    const batch = data.slice(i, i + BATCH_SIZE);

    sqlContent += `INSERT INTO ${quoteIdentifier(options.tableName)} (${quotedColumnNames}) VALUES\n`;

    const valueRows = batch.map((row) => {
      const values = columns.map((col) => {
        const value = row[col.id];

        if (value === null || value === undefined) {
          return 'NULL';
        }

        switch (col.sqlType) {
          case 'string':
          case 'date':
          case 'timestamp':
          case 'time':
            return quote(String(value), { single: true });
          case 'boolean':
            return value ? 'TRUE' : 'FALSE';
          default:
            return String(value);
        }
      });

      return `(${values.join(', ')})`;
    });

    sqlContent += valueRows.join(',\n');
    sqlContent += ';\n\n';
  }

  return sqlContent;
}

/**
 * Exports data as SQL INSERT statements with optional CREATE TABLE
 */
export async function exportAsSql(
  dataAdapter: DataAdapterApi,
  options: SqlExportOptions,
  fileName: string,
): Promise<void> {
  const data = await dataAdapter.getAllTableData(null);
  const columns = dataAdapter.currentSchema;

  const sqlContent = toSqlString(columns, data, options);

  downloadFile(sqlContent, fileName, 'text/plain;charset=utf-8');
}

/**
 * Validates if a string is a valid XML element name
 * XML element names must:
 * - Start with a letter or underscore
 * - Contain only letters, digits, hyphens, underscores, and periods
 * - Not start with "xml" (case-insensitive)
 */
export function isValidXmlElementName(name: string): boolean {
  if (!name || name.length === 0) return false;

  // Check if starts with "xml" (case-insensitive) - reserved
  if (name.toLowerCase().startsWith('xml')) return false;

  // Must start with letter or underscore
  if (!/^[a-zA-Z_]/.test(name)) return false;

  // Can only contain letters, digits, hyphens, underscores, and periods
  if (!/^[a-zA-Z_][a-zA-Z0-9_\-.]*$/.test(name)) return false;

  return true;
}

/**
 * Sanitizes a string to be a valid XML element name
 * - Replaces invalid characters with underscores
 * - Ensures it starts with a valid character
 * - Handles reserved names
 */
function sanitizeXmlElementName(name: string): string {
  if (!name || name.length === 0) return 'element';

  // If starts with "xml" (case-insensitive), prepend underscore
  if (name.toLowerCase().startsWith('xml')) {
    name = `_${name}`;
  }

  // Replace invalid characters with underscores
  let sanitized = name.replace(/[^a-zA-Z0-9_\-.]/g, '_');

  // If doesn't start with letter or underscore, prepend underscore
  if (!/^[a-zA-Z_]/.test(sanitized)) {
    sanitized = `_${sanitized}`;
  }

  return sanitized;
}

/**
 * Converts columns and data to XML string
 */
export function toXmlString(
  columns: DBTableOrViewSchema,
  data: DataTable,
  options: XmlExportOptions,
): string {
  let xmlContent = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xmlContent += `<${options.rootElement}>\n`;

  data.forEach((row) => {
    xmlContent += `  <${options.rowElement}>\n`;

    columns.forEach((col) => {
      const value = row[col.id];
      const columnName = sanitizeXmlElementName(col.name);

      if (value !== null && value !== undefined) {
        const escapedValue = String(value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&apos;');

        xmlContent += `    <${columnName}>${escapedValue}</${columnName}>\n`;
      } else if (options.includeHeader) {
        xmlContent += `    <${columnName}/>\n`;
      }
    });

    xmlContent += `  </${options.rowElement}>\n`;
  });

  xmlContent += `</${options.rootElement}>`;
  return xmlContent;
}

/**
 * Exports data as XML
 */
export async function exportAsXml(
  dataAdapter: DataAdapterApi,
  options: XmlExportOptions,
  fileName: string,
): Promise<void> {
  const data = await dataAdapter.getAllTableData(null);
  const columns = dataAdapter.currentSchema;

  const xmlContent = toXmlString(columns, data, options);
  downloadFile(xmlContent, fileName, 'application/xml;charset=utf-8');
}

/**
 * Converts columns and data to Markdown table string
 */
export function toMarkdownString(
  columns: DBTableOrViewSchema,
  data: DataTable,
  options: MarkdownExportOptions,
): string {
  // Format data rows using the utility from table.ts
  // Using empty string as nullRepr to convert NULL values to empty strings
  const formattedRows = getStringifyTypedRows(data, columns, '');

  let mdContent = '';
  const colWidths: number[] = [];

  if (options.alignColumns) {
    // Calculate column widths
    columns.forEach((col, colIndex) => {
      let maxWidth = col.name.length;
      formattedRows.forEach((row) => {
        maxWidth = Math.max(maxWidth, row[colIndex].length);
      });
      colWidths[colIndex] = maxWidth;
    });
  }

  // Add header row if needed
  if (options.includeHeader) {
    if (options.alignColumns) {
      mdContent += `| ${columns
        .map((col, i) => col.name.padEnd(colWidths[i], ' '))
        .join(' | ')} |\n`;
      // Add separator row
      mdContent += `| ${columns.map((_, i) => '-'.repeat(colWidths[i])).join(' | ')} |\n`;
    } else {
      mdContent += `| ${columns.map((col) => col.name).join(' | ')} |\n`;
      mdContent += `| ${columns.map(() => '---').join(' | ')} |\n`;
    }
  }

  // Add data rows
  formattedRows.forEach((row) => {
    if (options.alignColumns) {
      mdContent += `| ${row.map((value, i) => value.padEnd(colWidths[i], ' ')).join(' | ')} |\n`;
    } else {
      mdContent += `| ${row.join(' | ')} |\n`;
    }
  });

  return mdContent;
}

/**
 * Exports data as Markdown table
 */
export async function exportAsMarkdown(
  dataAdapter: DataAdapterApi,
  options: MarkdownExportOptions,
  fileName: string,
): Promise<void> {
  const data = await dataAdapter.getAllTableData(null);
  const columns = dataAdapter.currentSchema;

  const mdContent = toMarkdownString(columns, data, options);
  downloadFile(mdContent, fileName, 'text/markdown;charset=utf-8');
}

/**
 * Exports data as Parquet using DuckDB's native COPY TO.
 * Requires the data adapter to provide a source query and a DuckDB connection pool.
 */
export async function exportAsParquet(
  dataAdapter: DataAdapterApi,
  options: ParquetExportOptions,
  fileName: string,
): Promise<void> {
  const { sourceQuery, pool } = dataAdapter;
  if (!sourceQuery) {
    throw new Error(
      'Parquet export requires a source query. This data source does not support it.',
    );
  }
  if (!pool) {
    throw new Error('DuckDB connection pool is not available for Parquet export.');
  }

  const tempFileName = `__parquet_export_${Date.now()}_${Math.random().toString(36).slice(2)}.parquet`;
  const compression = options.compression || 'snappy';

  if (!(PARQUET_COMPRESSIONS as readonly string[]).includes(compression)) {
    throw new Error(
      `Invalid Parquet compression codec: "${compression}". Supported: ${PARQUET_COMPRESSIONS.join(', ')}`,
    );
  }

  try {
    // Safety: sourceQuery is safe to embed in a subquery context because:
    // - For flat files / DB objects it is built from identifiers via toDuckDBIdentifier.
    // - For user SQL it is only set when classifiedStmt.isAllowedInSubquery is true.
    if (dataAdapter.copyToParquet) {
      await dataAdapter.copyToParquet(tempFileName, compression);
    } else {
      await pool.query(
        `COPY (${sourceQuery}) TO '${tempFileName}' (FORMAT PARQUET, COMPRESSION '${compression}')`,
      );
    }

    // Read the file from DuckDB's virtual file system
    const buffer = await pool.copyFileToBuffer(tempFileName);

    // Trigger browser download
    downloadFile(
      new Blob([Uint8Array.from(buffer)], { type: 'application/vnd.apache.parquet' }),
      fileName,
    );
  } finally {
    // Clean up the temp file
    try {
      await pool.dropFile(tempFileName);
    } catch (cleanupError) {
      console.warn(`Failed to clean up temporary Parquet file: ${tempFileName}`, cleanupError);
    }
  }
}

/**
 * JSON export layouts: one array of row objects, or one object per line (NDJSON).
 */
export type JsonExportLayout = 'array' | 'ndjson';

/**
 * A result column as reported by DuckDB's DESCRIBE.
 */
export interface DescribedColumn {
  name: string;
  type: string;
}

const JSON_EXPORT_SOURCE_ALIAS = '__pondpilot_json_source';

// DuckDB writes BLOBs as escaped text (e.g. "\\x00\\xFF"); Base64 is the standard
// lossless way to carry binary data in JSON.
const BLOB_TYPE_NAMES = new Set(['BLOB', 'BYTEA', 'BINARY', 'VARBINARY']);

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Builds an expression that returns `expr` (of DuckDB type `type`) with every
 * BLOB inside it, at any depth, replaced by its Base64 string. Returns null when
 * the type holds no BLOB, so the value can be exported as-is.
 *
 * NULL containers stay NULL, list/array element order and STRUCT field names
 * (case included) are kept. UNION members are left untouched.
 */
function buildBlobSafeExpression(expr: string, type: DuckDBTypeNode, depth: number): string | null {
  switch (type.kind) {
    case 'scalar':
      return BLOB_TYPE_NAMES.has(type.name.toUpperCase()) ? `to_base64(${expr})` : null;

    case 'list':
    case 'array': {
      const element = `__v${depth}`;
      const inner = buildBlobSafeExpression(element, type.child, depth + 1);
      return inner ? `list_transform(${expr}, lambda ${element}: ${inner})` : null;
    }

    case 'struct': {
      const isUnnamed = type.fields.every((field) => field.name === null);
      const fields = type.fields.map((field, index) => {
        const access = isUnnamed
          ? `struct_extract(${expr}, ${index + 1})`
          : `struct_extract(${expr}, ${quoteSqlString(field.name ?? '')})`;
        const safe = buildBlobSafeExpression(access, field.type, depth);
        return { name: field.name, value: safe ?? access, changed: safe !== null };
      });
      if (!fields.some((field) => field.changed)) {
        return null;
      }
      const rebuilt = isUnnamed
        ? `row(${fields.map((field) => field.value).join(', ')})`
        : `struct_pack(${fields
            .map((field) => `${quoteIdentifier(field.name ?? '')} := ${field.value}`)
            .join(', ')})`;
      // struct_pack/row over a NULL struct would build a struct of NULLs.
      return `CASE WHEN ${expr} IS NULL THEN NULL ELSE ${rebuilt} END`;
    }

    case 'map': {
      const entry = `__e${depth}`;
      const keyAccess = `struct_extract(${entry}, 'key')`;
      const valueAccess = `struct_extract(${entry}, 'value')`;
      const key = buildBlobSafeExpression(keyAccess, type.key, depth + 1);
      const value = buildBlobSafeExpression(valueAccess, type.value, depth + 1);
      if (!key && !value) {
        return null;
      }
      // map_entries(NULL) is NULL, so NULL maps stay NULL.
      return (
        `map_from_entries(list_transform(map_entries(${expr}), lambda ${entry}: ` +
        `struct_pack(key := ${key ?? keyAccess}, value := ${value ?? valueAccess})))`
      );
    }

    case 'union':
      return null;
  }
}

/**
 * Returns the projection expression that makes a column JSON-safe, or null when
 * DuckDB's native JSON output for the type is already lossless.
 *
 * BLOBs become Base64 strings, at the top level and nested at any depth in
 * STRUCT, LIST, fixed-size ARRAY and MAP values. NaN and ±Infinity are not
 * handled here: {@link replaceNonFiniteJsonTokens} rewrites them in the
 * exported bytes, which also covers JSON-typed columns.
 */
export function getJsonSafeColumnExpression(column: DescribedColumn): string | null {
  let type: DuckDBTypeNode;
  try {
    type = parseDuckDBType(column.type);
  } catch (error) {
    // An unreadable type string only loses Base64 for nested BLOBs; DuckDB still
    // writes valid JSON for it, so export the column as-is.
    console.warn(`Cannot parse DuckDB type for JSON export: ${column.type}`, error);
    return null;
  }
  return buildBlobSafeExpression(quoteIdentifier(column.name), type, 1);
}

// The closing parenthesis of every subquery wrapper goes on its own line, so a
// trailing `-- comment` in the user's query cannot swallow it.

/**
 * Wraps the source query so DuckDB de-duplicates repeated column names
 * (`a`, `a` becomes `a`, `a_1`) instead of failing the COPY.
 */
export function wrapJsonExportSource(sourceQuery: string): string {
  return `SELECT * FROM (${sourceQuery}\n) AS ${JSON_EXPORT_SOURCE_ALIAS}`;
}

/**
 * Builds the SELECT that feeds the JSON COPY: the wrapped source query with
 * Base64 replacements for columns that hold BLOBs.
 */
export function buildJsonExportSelect(sourceQuery: string, columns: DescribedColumn[]): string {
  const replacements = columns.flatMap((column) => {
    const expr = getJsonSafeColumnExpression(column);
    return expr ? [`${expr} AS ${quoteIdentifier(column.name)}`] : [];
  });

  if (replacements.length === 0) {
    return wrapJsonExportSource(sourceQuery);
  }
  return `SELECT * REPLACE (${replacements.join(', ')}) FROM (${sourceQuery}\n) AS ${JSON_EXPORT_SOURCE_ALIAS}`;
}

/**
 * Builds the DuckDB COPY statement for a JSON export.
 */
export function buildJsonCopyStatement(
  selectQuery: string,
  tempFileName: string,
  layout: JsonExportLayout,
): string {
  const formatOptions = layout === 'array' ? 'FORMAT JSON, ARRAY true' : 'FORMAT JSON';
  return `COPY (${selectQuery}\n) TO '${tempFileName}' (${formatOptions})`;
}

const BYTE_QUOTE = 0x22; // "
const BYTE_BACKSLASH = 0x5c; // \
const BYTE_MINUS = 0x2d; // -
const BYTE_PLUS = 0x2b; // +
const NULL_TOKEN_BYTES = new Uint8Array([0x6e, 0x75, 0x6c, 0x6c]); // null

const isDigitByte = (b: number) => b >= 0x30 && b <= 0x39;
const isLetterByte = (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isWordByte = (b: number) => isLetterByte(b) || isDigitByte(b) || b === 0x5f;
// Digits, '.', 'e', 'E', '+', '-': everything a JSON number lexeme can contain.
const isNumberByte = (b: number) =>
  isDigitByte(b) || b === 0x2e || b === 0x65 || b === 0x45 || b === BYTE_PLUS || b === BYTE_MINUS;

/**
 * True when bytes[start, end) spell nan, inf or infinity, ignoring case.
 */
function isNonFiniteWord(bytes: Uint8Array, start: number, end: number): boolean {
  const length = end - start;
  if (length !== 3 && length !== 8) {
    return false;
  }
  let word = '';
  for (let i = start; i < end; i += 1) {
    word += String.fromCharCode(bytes[i] | 0x20);
  }
  return word === 'nan' || word === 'inf' || word === 'infinity';
}

/**
 * Calls `onToken(start, end)` for every bare non-finite number token outside
 * JSON strings: `NaN`, `Infinity`, `inf` in any letter case, with an optional
 * sign. String contents (with `\"` escapes) and number lexemes are skipped.
 */
function forEachNonFiniteToken(
  bytes: Uint8Array,
  onToken: (start: number, end: number) => void,
): void {
  const n = bytes.length;
  let i = 0;
  while (i < n) {
    const b = bytes[i];
    if (b === BYTE_QUOTE) {
      i += 1;
      while (i < n) {
        const c = bytes[i];
        if (c === BYTE_BACKSLASH) {
          i += 2;
        } else {
          i += 1;
          if (c === BYTE_QUOTE) break;
        }
      }
      continue;
    }
    if (isDigitByte(b) || (b === BYTE_MINUS && i + 1 < n && isDigitByte(bytes[i + 1]))) {
      // A finite number, e.g. -1.5e308: skip it whole so its 'e' is never read
      // as the start of a word.
      i += 1;
      while (i < n && isNumberByte(bytes[i])) i += 1;
      continue;
    }
    const signed = (b === BYTE_MINUS || b === BYTE_PLUS) && i + 1 < n && isLetterByte(bytes[i + 1]);
    if (signed || isLetterByte(b)) {
      const wordStart = signed ? i + 1 : i;
      let end = wordStart;
      while (end < n && isWordByte(bytes[end])) end += 1;
      if (isNonFiniteWord(bytes, wordStart, end)) {
        onToken(i, end);
      }
      i = end;
      continue;
    }
    i += 1;
  }
}

/**
 * Makes DuckDB's JSON output valid JSON by replacing bare NaN / ±Infinity
 * tokens (which JSON has no literal for) with `null`.
 *
 * DuckDB writes non-finite DOUBLE/FLOAT values at any nesting depth, and
 * non-finite numbers inside JSON-typed values, as bare tokens. This pass runs
 * over the UTF-8 bytes of the whole file (array or NDJSON), tracks string state
 * so strings such as "NaN" stay untouched, and leaves every finite number
 * lexeme as written. Returns the input itself when nothing needs replacing.
 */
export function replaceNonFiniteJsonTokens(bytes: Uint8Array): Uint8Array {
  let tokenCount = 0;
  let outputLength = bytes.length;
  forEachNonFiniteToken(bytes, (start, end) => {
    tokenCount += 1;
    outputLength += NULL_TOKEN_BYTES.length - (end - start);
  });
  if (tokenCount === 0) {
    return bytes;
  }

  const output = new Uint8Array(outputLength);
  let read = 0;
  let write = 0;
  forEachNonFiniteToken(bytes, (start, end) => {
    output.set(bytes.subarray(read, start), write);
    write += start - read;
    output.set(NULL_TOKEN_BYTES, write);
    write += NULL_TOKEN_BYTES.length;
    read = end;
  });
  output.set(bytes.subarray(read), write);
  return output;
}

function readDescribedColumns(table: arrow.Table): DescribedColumn[] {
  const names = table.getChild('column_name')?.toArray() ?? [];
  const types = table.getChild('column_type')?.toArray() ?? [];
  return Array.from(names, (name, index) => ({
    name: String(name),
    type: String(types[index] ?? ''),
  }));
}

async function exportAsJsonLayout(
  dataAdapter: DataAdapterApi,
  fileName: string,
  layout: JsonExportLayout,
): Promise<void> {
  const formatName = layout === 'array' ? 'JSON' : 'NDJSON';
  const { sourceQuery, pool } = dataAdapter;
  if (!sourceQuery) {
    throw new Error(
      `${formatName} export requires a source query. This data source does not support it.`,
    );
  }
  if (!pool) {
    throw new Error(`DuckDB connection pool is not available for ${formatName} export.`);
  }

  const extension = layout === 'array' ? 'json' : 'ndjson';
  const tempFileName = `__json_export_${Date.now()}_${Math.random().toString(36).slice(2)}.${extension}`;

  // Script tabs run in pinned sessions (temp tables, USE, ...), so DESCRIBE and
  // COPY must run there; other sources can use any pooled connection.
  const runInSession: SourceSessionRunner =
    dataAdapter.runInSourceSession ?? ((operation) => operation((sql) => pool.query(sql)));

  try {
    // Safety: sourceQuery is safe to embed in a subquery context, see exportAsParquet.
    await runInSession(async (query) => {
      const described = await query(`DESCRIBE ${wrapJsonExportSource(sourceQuery)}`);
      const selectQuery = buildJsonExportSelect(sourceQuery, readDescribedColumns(described));
      await query(buildJsonCopyStatement(selectQuery, tempFileName, layout));
    });

    const bytes = replaceNonFiniteJsonTokens(await pool.copyFileToBuffer(tempFileName));

    // No defensive copy: the buffer comes from the DuckDB worker as a plain
    // (non-shared) ArrayBuffer, and Blob copies it anyway.
    downloadFile(
      new Blob([bytes as Uint8Array<ArrayBuffer>], {
        type: layout === 'array' ? 'application/json' : 'application/x-ndjson',
      }),
      fileName,
    );
  } finally {
    try {
      await pool.dropFile(tempFileName);
    } catch (cleanupError) {
      console.warn(
        `Failed to clean up temporary ${formatName} file: ${tempFileName}`,
        cleanupError,
      );
    }
  }
}

/**
 * Exports data as a JSON array of row objects using DuckDB's native COPY TO.
 */
export async function exportAsJson(
  dataAdapter: DataAdapterApi,
  _options: JsonExportOptions,
  fileName: string,
): Promise<void> {
  await exportAsJsonLayout(dataAdapter, fileName, 'array');
}

/**
 * Exports data as newline-delimited JSON (one row object per line) using
 * DuckDB's native COPY TO.
 */
export async function exportAsNdjson(
  dataAdapter: DataAdapterApi,
  _options: JsonExportOptions,
  fileName: string,
): Promise<void> {
  await exportAsJsonLayout(dataAdapter, fileName, 'ndjson');
}

/**
 * Helper function to download a file
 */
function downloadFile(content: string | Blob, fileName: string, mimeType?: string): void {
  const blob =
    typeof content === 'string'
      ? new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' })
      : content;

  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
}

/**
 * Main function to export data in the specified format
 *
 * NOTE: This currently loads all data at once which could be memory-intensive
 * for large datasets. A future enhancement should implement streaming export
 * for larger datasets to prevent browser crashes.
 */
export async function exportData(
  dataAdapter: DataAdapterApi,
  format: ExportFormat,
  options: BaseExportOptions,
  fileName: string,
): Promise<void> {
  const definition = getFormatDefinition(format);
  if (!definition) {
    throw new Error(`Unsupported export format: ${format}`);
  }
  await definition.exportFn(dataAdapter, options, fileName);
}
