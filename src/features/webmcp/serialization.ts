import type { DBColumn, DBTableOrViewSchema, DataTable } from '@models/db';

export const MAX_RESULT_BYTES = 16_384;
export const MAX_PAGE_ROWS = 100;

export function jsonValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[nested value]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'string') return value.length > 2048 ? `${value.slice(0, 2048)}…` : value;
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return { type: 'binary', bytes: value.byteLength };
  if (ArrayBuffer.isView(value))
    return Array.from((value as unknown as number[]).slice(0, 100)).map((v) =>
      jsonValue(v, depth + 1),
    );
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => jsonValue(v, depth + 1));
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([key, v]) => [key, jsonValue(v, depth + 1)]),
    );
  return String(value);
}

function cellValue(value: unknown, column: DBColumn): unknown {
  if (value === null || value === undefined) return null;
  if (column.sqlType === 'decimal') {
    if (typeof value === 'number' || typeof value === 'string') return String(value);
    // Arrow represents decimals as signed, unscaled multiword integers.
    const scale = /Decimal\[\d+e\+(-?\d+)\]/i.exec(column.databaseType)?.[1];
    if (ArrayBuffer.isView(value) && scale !== undefined) {
      const raw = String(value);
      if (/^-?\d+$/.test(raw)) {
        const negative = raw.startsWith('-');
        const digits = raw.replace(/^-/, '').padStart(Number(scale) + 1, '0');
        const places = Number(scale);
        return (
          (negative ? '-' : '') +
          (places > 0 ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits)
        );
      }
    }
    throw new Error('Unsupported decimal representation. Cast the column to VARCHAR in SQL.');
  }
  if (['date', 'timestamp', 'timestamptz'].includes(column.sqlType) && typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }
  return jsonValue(value);
}

export function serializePage(data: DataTable, schema: DBTableOrViewSchema) {
  const rows: unknown[][] = [];
  const columns = schema.map((column) => ({
    name: column.name,
    type: column.databaseType,
    nullable: column.nullable,
  }));
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (size({ columns, rows }) > MAX_RESULT_BYTES - 1024)
    throw new Error('Result schema is too large. Select fewer columns.');
  let bytes = size({ columns, rows });
  for (const row of data.slice(0, MAX_PAGE_ROWS)) {
    const values = schema.map((column) => cellValue(row[column.id], column));
    const rowBytes = size(values) + 1;
    if (bytes + rowBytes > MAX_RESULT_BYTES - 1024) break;
    rows.push(values);
    bytes += rowBytes;
  }
  if (data.length > 0 && rows.length === 0)
    throw new Error('Result row is too large. Select fewer columns.');
  return { columns, rows, truncated: rows.length < data.length };
}
