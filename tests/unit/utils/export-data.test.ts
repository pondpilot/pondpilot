import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { DataAdapterApi } from '@models/data-adapter';

// Set up minimal DOM globals needed by downloadFile()
const mockLink = {
  href: '',
  download: '',
  style: { visibility: '' },
  click: jest.fn(),
};

beforeAll(() => {
  (global as any).document = {
    createElement: jest.fn((tag: string) => {
      if (tag === 'a') return mockLink;
      return {};
    }),
    body: {
      appendChild: jest.fn(),
      removeChild: jest.fn(),
    },
  };
  (global as any).URL = {
    createObjectURL: jest.fn(() => 'blob:test'),
    revokeObjectURL: jest.fn(),
  };
  (global as any).Blob = class MockBlob {
    parts: any[];
    options: any;
    constructor(parts: any[], options?: any) {
      this.parts = parts;
      this.options = options;
    }
  };
});

afterAll(() => {
  delete (global as any).document;
  delete (global as any).URL;
  delete (global as any).Blob;
});

// Dynamic import after globals are set up
let isValidXmlElementName: typeof import('@utils/export-data').isValidXmlElementName;
let createExportFileName: typeof import('@utils/export-data').createExportFileName;
let exportAsParquet: typeof import('@utils/export-data').exportAsParquet;
let sanitizeFileName: typeof import('@utils/export-data').sanitizeFileName;
let exportAsJson: typeof import('@utils/export-data').exportAsJson;
let exportAsNdjson: typeof import('@utils/export-data').exportAsNdjson;
let buildJsonExportSelect: typeof import('@utils/export-data').buildJsonExportSelect;
let buildJsonCopyStatement: typeof import('@utils/export-data').buildJsonCopyStatement;
let getJsonSafeColumnExpression: typeof import('@utils/export-data').getJsonSafeColumnExpression;

beforeAll(async () => {
  const mod = await import('@utils/export-data');
  isValidXmlElementName = mod.isValidXmlElementName;
  createExportFileName = mod.createExportFileName;
  exportAsParquet = mod.exportAsParquet;
  sanitizeFileName = mod.sanitizeFileName;
  exportAsJson = mod.exportAsJson;
  exportAsNdjson = mod.exportAsNdjson;
  buildJsonExportSelect = mod.buildJsonExportSelect;
  buildJsonCopyStatement = mod.buildJsonCopyStatement;
  getJsonSafeColumnExpression = mod.getJsonSafeColumnExpression;
});

/**
 * Minimal stand-in for the Arrow table DuckDB returns for DESCRIBE.
 */
function describeResult(columns: Array<[name: string, type: string]>) {
  const byName: Record<string, string[]> = {
    column_name: columns.map(([name]) => name),
    column_type: columns.map(([, type]) => type),
  };
  return {
    getChild: (name: string) => (byName[name] ? { toArray: () => byName[name] } : null),
  };
}

describe('export-data utils', () => {
  describe('createExportFileName', () => {
    it('should use format extension from registry', () => {
      expect(createExportFileName('myfile', 'csv')).toBe('myfile.csv');
      expect(createExportFileName('myfile', 'parquet')).toBe('myfile.parquet');
      expect(createExportFileName('myfile', 'xlsx')).toBe('myfile.xlsx');
      expect(createExportFileName('myfile', 'md')).toBe('myfile.md');
      expect(createExportFileName('myfile', 'json')).toBe('myfile.json');
      expect(createExportFileName('myfile', 'ndjson')).toBe('myfile.ndjson');
    });

    it('should sanitize filename', () => {
      expect(createExportFileName('my<file>', 'csv')).toBe('my_file_.csv');
    });
  });

  describe('sanitizeFileName', () => {
    it('should remove illegal characters', () => {
      expect(sanitizeFileName('file<>:"|?*name')).toBe('file_______name');
    });

    it('should replace forward slash with underscore', () => {
      expect(sanitizeFileName('path/file')).toBe('path_file');
    });
  });

  describe('exportAsParquet', () => {
    it('should throw if sourceQuery is null', async () => {
      const adapter = {
        sourceQuery: null,
        pool: {},
      } as unknown as DataAdapterApi;

      await expect(
        exportAsParquet(adapter, { includeHeader: true, compression: 'snappy' }, 'test.parquet'),
      ).rejects.toThrow('source query');
    });

    it('should throw if pool is null', async () => {
      const adapter = {
        sourceQuery: 'SELECT * FROM test',
        pool: null,
      } as unknown as DataAdapterApi;

      await expect(
        exportAsParquet(adapter, { includeHeader: true, compression: 'snappy' }, 'test.parquet'),
      ).rejects.toThrow('connection pool');
    });

    it('should call pool.query with correct COPY TO statement', async () => {
      const mockQuery = jest.fn<(sql: string) => Promise<any>>().mockResolvedValue({});
      const mockCopyFileToBuffer = jest
        .fn<() => Promise<Uint8Array>>()
        .mockResolvedValue(new Uint8Array([1, 2, 3]));
      const mockDropFile = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

      const adapter = {
        sourceQuery: 'SELECT * FROM main."my_table"',
        pool: {
          query: mockQuery,
          copyFileToBuffer: mockCopyFileToBuffer,
          dropFile: mockDropFile,
        },
      } as unknown as DataAdapterApi;

      // Reset mock link state
      mockLink.href = '';
      mockLink.download = '';
      mockLink.click.mockClear();

      await exportAsParquet(
        adapter,
        { includeHeader: true, compression: 'gzip' },
        'output.parquet',
      );

      // Verify COPY TO query was called with correct compression
      expect(mockQuery).toHaveBeenCalledTimes(1);
      const queryArg = mockQuery.mock.calls[0][0];
      expect(queryArg).toContain('COPY');
      expect(queryArg).toContain('SELECT * FROM main."my_table"');
      expect(queryArg).toContain('FORMAT PARQUET');
      expect(queryArg).toContain("COMPRESSION 'gzip'");

      // Verify file was read and cleaned up
      expect(mockCopyFileToBuffer).toHaveBeenCalledTimes(1);
      expect(mockDropFile).toHaveBeenCalledTimes(1);

      // Verify download was triggered
      expect(mockLink.click).toHaveBeenCalled();
      expect(mockLink.download).toBe('output.parquet');
    });

    it('should use adapter-provided Parquet COPY when available', async () => {
      const mockQuery = jest.fn<(sql: string) => Promise<any>>().mockResolvedValue({});
      const mockCopyToParquet = jest
        .fn<(tempFileName: string, compression: string) => Promise<void>>()
        .mockResolvedValue(undefined);
      const mockCopyFileToBuffer = jest
        .fn<() => Promise<Uint8Array>>()
        .mockResolvedValue(new Uint8Array([1, 2, 3]));
      const mockDropFile = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

      const adapter = {
        sourceQuery: 'SELECT * FROM session_temp_table',
        copyToParquet: mockCopyToParquet,
        pool: {
          query: mockQuery,
          copyFileToBuffer: mockCopyFileToBuffer,
          dropFile: mockDropFile,
        },
      } as unknown as DataAdapterApi;

      await exportAsParquet(
        adapter,
        { includeHeader: true, compression: 'zstd' },
        'session.parquet',
      );

      expect(mockCopyToParquet).toHaveBeenCalledTimes(1);
      expect(mockCopyToParquet.mock.calls[0][0]).toMatch(/^__parquet_export_.*\.parquet$/);
      expect(mockCopyToParquet.mock.calls[0][1]).toBe('zstd');
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockCopyFileToBuffer).toHaveBeenCalledTimes(1);
      expect(mockDropFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('getJsonSafeColumnExpression', () => {
    it('should Base64-encode BLOB columns', () => {
      expect(getJsonSafeColumnExpression({ name: 'b', type: 'BLOB' })).toBe('to_base64("b")');
    });

    it('should map NaN and Infinity to null for DOUBLE and FLOAT columns', () => {
      expect(getJsonSafeColumnExpression({ name: 'f', type: 'DOUBLE' })).toBe(
        'CASE WHEN isfinite("f") THEN "f" END',
      );
      expect(getJsonSafeColumnExpression({ name: 'r', type: 'float' })).toBe(
        'CASE WHEN isfinite("r") THEN "r" END',
      );
    });

    it('should handle one-level lists and arrays of BLOB and floating point values', () => {
      expect(getJsonSafeColumnExpression({ name: 'lb', type: 'BLOB[]' })).toBe(
        'list_transform("lb", lambda __v: to_base64(__v))',
      );
      expect(getJsonSafeColumnExpression({ name: 'emb', type: 'FLOAT[3]' })).toBe(
        'list_transform("emb", lambda __v: CASE WHEN isfinite(__v) THEN __v END)',
      );
    });

    it('should leave types that DuckDB already writes as valid JSON untouched', () => {
      for (const type of [
        'INTEGER',
        'BIGINT',
        'HUGEINT',
        'UBIGINT',
        'DECIMAL(18,2)',
        'VARCHAR',
        'DATE',
        'TIMESTAMP',
        'TIMESTAMP WITH TIME ZONE',
        'TIME',
        'INTERVAL',
        'BOOLEAN',
        'INTEGER[]',
        'STRUCT(k VARCHAR)',
        'MAP(VARCHAR, INTEGER)',
        'JSON',
        'DOUBLE[][]',
      ]) {
        expect(getJsonSafeColumnExpression({ name: 'c', type })).toBeNull();
      }
    });

    it('should quote column names with special characters', () => {
      expect(getJsonSafeColumnExpression({ name: 'my "blob" col', type: 'BLOB' })).toBe(
        'to_base64("my ""blob"" col")',
      );
    });
  });

  describe('buildJsonExportSelect', () => {
    it('should wrap the source query without replacements when no column needs one', () => {
      expect(
        buildJsonExportSelect('SELECT 1 AS a', [
          { name: 'a', type: 'INTEGER' },
          { name: 'd', type: 'DATE' },
        ]),
      ).toBe('SELECT * FROM (SELECT 1 AS a) AS __pondpilot_json_source');
    });

    it('should replace BLOB and DOUBLE columns in place', () => {
      expect(
        buildJsonExportSelect('SELECT * FROM t', [
          { name: 'id', type: 'INTEGER' },
          { name: 'b', type: 'BLOB' },
          { name: 'f', type: 'DOUBLE' },
        ]),
      ).toBe(
        'SELECT * REPLACE (to_base64("b") AS "b", CASE WHEN isfinite("f") THEN "f" END AS "f") ' +
          'FROM (SELECT * FROM t) AS __pondpilot_json_source',
      );
    });
  });

  describe('buildJsonCopyStatement', () => {
    it('should write a JSON array for the json layout', () => {
      expect(buildJsonCopyStatement('SELECT 1', 'tmp.json', 'array')).toBe(
        "COPY (SELECT 1) TO 'tmp.json' (FORMAT JSON, ARRAY true)",
      );
    });

    it('should write newline-delimited JSON for the ndjson layout', () => {
      expect(buildJsonCopyStatement('SELECT 1', 'tmp.ndjson', 'ndjson')).toBe(
        "COPY (SELECT 1) TO 'tmp.ndjson' (FORMAT JSON)",
      );
    });
  });

  describe('exportAsJson / exportAsNdjson', () => {
    const makeAdapter = (overrides: Record<string, unknown> = {}) => {
      const mockQuery = jest.fn<(sql: string) => Promise<any>>().mockImplementation(async (sql) =>
        sql.startsWith('DESCRIBE')
          ? describeResult([
              ['id', 'INTEGER'],
              ['payload', 'BLOB'],
            ])
          : {},
      );
      const mockCopyFileToBuffer = jest
        .fn<() => Promise<Uint8Array>>()
        .mockResolvedValue(new Uint8Array([91, 93]));
      const mockDropFile = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const adapter = {
        sourceQuery: 'SELECT * FROM main."my_table"',
        runInSourceSession: null,
        pool: {
          query: mockQuery,
          copyFileToBuffer: mockCopyFileToBuffer,
          dropFile: mockDropFile,
        },
        ...overrides,
      } as unknown as DataAdapterApi;
      return { adapter, mockQuery, mockCopyFileToBuffer, mockDropFile };
    };

    it('should throw if sourceQuery is null', async () => {
      const { adapter } = makeAdapter({ sourceQuery: null });
      await expect(exportAsJson(adapter, { includeHeader: true }, 'out.json')).rejects.toThrow(
        'JSON export requires a source query',
      );
    });

    it('should throw if pool is null', async () => {
      const { adapter } = makeAdapter({ pool: null });
      await expect(exportAsNdjson(adapter, { includeHeader: true }, 'out.ndjson')).rejects.toThrow(
        'connection pool',
      );
    });

    it('should DESCRIBE the source, then COPY a JSON array with Base64 BLOBs', async () => {
      const { adapter, mockQuery, mockCopyFileToBuffer, mockDropFile } = makeAdapter();
      mockLink.download = '';
      mockLink.click.mockClear();

      await exportAsJson(adapter, { includeHeader: true }, 'output.json');

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery.mock.calls[0][0]).toBe(
        'DESCRIBE SELECT * FROM (SELECT * FROM main."my_table") AS __pondpilot_json_source',
      );
      const copySql = mockQuery.mock.calls[1][0];
      expect(copySql).toMatch(
        /^COPY \(SELECT \* REPLACE \(to_base64\("payload"\) AS "payload"\) FROM \(SELECT \* FROM main."my_table"\) AS __pondpilot_json_source\) TO '__json_export_[^']+\.json' \(FORMAT JSON, ARRAY true\)$/,
      );
      expect(mockCopyFileToBuffer).toHaveBeenCalledTimes(1);
      expect(mockDropFile).toHaveBeenCalledTimes(1);
      expect(mockLink.click).toHaveBeenCalled();
      expect(mockLink.download).toBe('output.json');
    });

    it('should COPY newline-delimited JSON for NDJSON', async () => {
      const { adapter, mockQuery } = makeAdapter();

      await exportAsNdjson(adapter, { includeHeader: true }, 'output.ndjson');

      const copySql = mockQuery.mock.calls[1][0];
      expect(copySql).toMatch(/TO '__json_export_[^']+\.ndjson' \(FORMAT JSON\)$/);
      expect(copySql).not.toContain('ARRAY');
    });

    it('should run DESCRIBE and COPY in the adapter session when provided', async () => {
      const sessionQuery = jest
        .fn<(sql: string) => Promise<any>>()
        .mockImplementation(async (sql) =>
          sql.startsWith('DESCRIBE') ? describeResult([['n', 'DOUBLE']]) : {},
        );
      const runInSourceSession = jest.fn(
        async (operation: (query: (sql: string) => Promise<any>) => Promise<unknown>) =>
          operation(sessionQuery),
      );
      const { adapter, mockQuery, mockDropFile } = makeAdapter({
        sourceQuery: 'SELECT * FROM session_temp_table',
        runInSourceSession,
      });

      await exportAsNdjson(adapter, { includeHeader: true }, 'session.ndjson');

      expect(runInSourceSession).toHaveBeenCalledTimes(1);
      expect(sessionQuery).toHaveBeenCalledTimes(2);
      expect(sessionQuery.mock.calls[1][0]).toContain(
        'REPLACE (CASE WHEN isfinite("n") THEN "n" END AS "n")',
      );
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockDropFile).toHaveBeenCalledTimes(1);
    });

    it('should clean up the temp file when COPY fails', async () => {
      const { adapter, mockQuery, mockCopyFileToBuffer, mockDropFile } = makeAdapter();
      mockQuery.mockImplementation(async (sql) => {
        if (sql.startsWith('DESCRIBE')) return describeResult([['id', 'INTEGER']]);
        throw new Error('copy failed');
      });

      await expect(exportAsJson(adapter, { includeHeader: true }, 'x.json')).rejects.toThrow(
        'copy failed',
      );
      expect(mockCopyFileToBuffer).not.toHaveBeenCalled();
      expect(mockDropFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('isValidXmlElementName', () => {
    it('should validate correct XML element names', () => {
      expect(isValidXmlElementName('validName')).toBe(true);
      expect(isValidXmlElementName('_validName')).toBe(true);
      expect(isValidXmlElementName('valid-name')).toBe(true);
      expect(isValidXmlElementName('valid.name')).toBe(true);
      expect(isValidXmlElementName('valid_name123')).toBe(true);
    });

    it('should reject invalid XML element names', () => {
      expect(isValidXmlElementName('')).toBe(false);
      expect(isValidXmlElementName('123invalid')).toBe(false);
      expect(isValidXmlElementName('-invalid')).toBe(false);
      expect(isValidXmlElementName('invalid name')).toBe(false);
      expect(isValidXmlElementName('invalid@name')).toBe(false);
    });

    it('should reject names starting with xml', () => {
      expect(isValidXmlElementName('xml')).toBe(false);
      expect(isValidXmlElementName('XML')).toBe(false);
      expect(isValidXmlElementName('xmlElement')).toBe(false);
      expect(isValidXmlElementName('XMLElement')).toBe(false);
      expect(isValidXmlElementName('XmL_name')).toBe(false);
    });
  });
});
