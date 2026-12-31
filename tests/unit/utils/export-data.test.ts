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
let replaceNonFiniteJsonTokens: typeof import('@utils/export-data').replaceNonFiniteJsonTokens;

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
  replaceNonFiniteJsonTokens = mod.replaceNonFiniteJsonTokens;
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
    it('should Base64-encode top-level BLOB columns', () => {
      expect(getJsonSafeColumnExpression({ name: 'b', type: 'BLOB' })).toBe('to_base64("b")');
    });

    it('should leave columns without BLOBs to DuckDB, floating point included', () => {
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
        'DOUBLE',
        'FLOAT',
        'INTEGER[]',
        'DOUBLE[][]',
        'FLOAT[3]',
        'STRUCT(k VARCHAR, f DOUBLE)',
        'MAP(VARCHAR, INTEGER)',
        'JSON',
        "ENUM('BLOB', 'b')",
      ]) {
        expect(getJsonSafeColumnExpression({ name: 'c', type })).toBeNull();
      }
    });

    it('should transform lists, nested lists and fixed-size arrays of BLOBs element-wise', () => {
      expect(getJsonSafeColumnExpression({ name: 'lb', type: 'BLOB[]' })).toBe(
        'list_transform("lb", lambda __v1: to_base64(__v1))',
      );
      expect(getJsonSafeColumnExpression({ name: 'ab', type: 'BLOB[2]' })).toBe(
        'list_transform("ab", lambda __v1: to_base64(__v1))',
      );
      expect(getJsonSafeColumnExpression({ name: 'll', type: 'BLOB[][3]' })).toBe(
        'list_transform("ll", lambda __v1: list_transform(__v1, lambda __v2: to_base64(__v2)))',
      );
    });

    it('should rebuild structs with BLOB fields, keeping NULL structs and exact field names', () => {
      expect(
        getJsonSafeColumnExpression({
          name: 's',
          type: 'STRUCT("a b" STRUCT("Inner""Q" BLOB, f DOUBLE), x INTEGER)',
        }),
      ).toBe(
        'CASE WHEN "s" IS NULL THEN NULL ELSE struct_pack(' +
          '"a b" := CASE WHEN struct_extract("s", \'a b\') IS NULL THEN NULL ELSE struct_pack(' +
          '"Inner""Q" := to_base64(struct_extract(struct_extract("s", \'a b\'), \'Inner"Q\')), ' +
          '"f" := struct_extract(struct_extract("s", \'a b\'), \'f\')) END, ' +
          '"x" := struct_extract("s", \'x\')) END',
      );
    });

    it('should escape single quotes in struct field names', () => {
      expect(getJsonSafeColumnExpression({ name: 's', type: 'STRUCT("it\'s" BLOB)' })).toBe(
        'CASE WHEN "s" IS NULL THEN NULL ELSE struct_pack("it\'s" := to_base64(struct_extract("s", \'it\'\'s\'))) END',
      );
    });

    it('should rebuild unnamed structs positionally with row()', () => {
      expect(getJsonSafeColumnExpression({ name: 'r', type: 'STRUCT(INTEGER, BLOB)' })).toBe(
        'CASE WHEN "r" IS NULL THEN NULL ELSE row(struct_extract("r", 1), to_base64(struct_extract("r", 2))) END',
      );
    });

    it('should transform lists of structs with BLOB fields', () => {
      expect(getJsonSafeColumnExpression({ name: 'ls', type: 'STRUCT(b BLOB)[]' })).toBe(
        'list_transform("ls", lambda __v1: CASE WHEN __v1 IS NULL THEN NULL ELSE ' +
          'struct_pack("b" := to_base64(struct_extract(__v1, \'b\'))) END)',
      );
    });

    it('should rebuild maps with BLOB keys or values', () => {
      expect(getJsonSafeColumnExpression({ name: 'm', type: 'MAP(VARCHAR, BLOB)' })).toBe(
        "map_from_entries(list_transform(map_entries(\"m\"), lambda __e1: struct_pack(key := struct_extract(__e1, 'key'), value := to_base64(struct_extract(__e1, 'value')))))",
      );
      expect(getJsonSafeColumnExpression({ name: 'mk', type: 'MAP(BLOB, INTEGER)' })).toBe(
        "map_from_entries(list_transform(map_entries(\"mk\"), lambda __e1: struct_pack(key := to_base64(struct_extract(__e1, 'key')), value := struct_extract(__e1, 'value'))))",
      );
    });

    it('should leave UNION columns and unparseable types as they are', () => {
      expect(
        getJsonSafeColumnExpression({ name: 'u', type: 'UNION(b BLOB, i INTEGER)' }),
      ).toBeNull();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      expect(getJsonSafeColumnExpression({ name: 'x', type: 'STRUCT(b BLOB' })).toBeNull();
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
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
          { name: 'd', type: 'DOUBLE' },
        ]),
      ).toBe('SELECT * FROM (SELECT 1 AS a\n) AS __pondpilot_json_source');
    });

    it('should replace BLOB columns in place', () => {
      expect(
        buildJsonExportSelect('SELECT * FROM t', [
          { name: 'id', type: 'INTEGER' },
          { name: 'b', type: 'BLOB' },
          { name: 'lb', type: 'BLOB[]' },
        ]),
      ).toBe(
        'SELECT * REPLACE (to_base64("b") AS "b", ' +
          'list_transform("lb", lambda __v1: to_base64(__v1)) AS "lb") ' +
          'FROM (SELECT * FROM t\n) AS __pondpilot_json_source',
      );
    });

    it('should close every wrapper on a new line so a trailing line comment stays harmless', () => {
      const source = 'SELECT 1 AS n -- note';
      const plain = buildJsonExportSelect(source, [{ name: 'n', type: 'INTEGER' }]);
      const replaced = buildJsonExportSelect(source, [{ name: 'n', type: 'BLOB' }]);
      const copy = buildJsonCopyStatement(plain, 'tmp.json', 'array');
      for (const sql of [plain, replaced, copy]) {
        // Whatever follows the comment on its line is ignored by SQL, so nothing may.
        expect(sql).toContain('-- note\n)');
      }
    });
  });

  describe('buildJsonCopyStatement', () => {
    it('should write a JSON array for the json layout', () => {
      expect(buildJsonCopyStatement('SELECT 1', 'tmp.json', 'array')).toBe(
        "COPY (SELECT 1\n) TO 'tmp.json' (FORMAT JSON, ARRAY true)",
      );
    });

    it('should write newline-delimited JSON for the ndjson layout', () => {
      expect(buildJsonCopyStatement('SELECT 1', 'tmp.ndjson', 'ndjson')).toBe(
        "COPY (SELECT 1\n) TO 'tmp.ndjson' (FORMAT JSON)",
      );
    });
  });

  describe('replaceNonFiniteJsonTokens', () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const run = (text: string) => decoder.decode(replaceNonFiniteJsonTokens(encoder.encode(text)));

    it('should return the same buffer, uncopied, when there is nothing to replace', () => {
      const bytes = encoder.encode('[{"a":1,"s":"NaN","n":null,"t":true,"f":false}]');
      expect(replaceNonFiniteJsonTokens(bytes)).toBe(bytes);
      const empty = new Uint8Array(0);
      expect(replaceNonFiniteJsonTokens(empty)).toBe(empty);
    });

    it('should replace NaN, Infinity and -Infinity values with null', () => {
      expect(run('{"a":NaN,"b":Infinity,"c":-Infinity,"d":1}')).toBe(
        '{"a":null,"b":null,"c":null,"d":1}',
      );
    });

    it('should replace the spellings DuckDB keeps for JSON-typed values, in any case', () => {
      // DuckDB 1.5.2 writes a JSON column's non-finite numbers with their source spelling.
      expect(run('{"j":{"a":inf,"b":-nan,"c":infinity,"d":-INF,"e":NAN,"f":+Inf}}')).toBe(
        '{"j":{"a":null,"b":null,"c":null,"d":null,"e":null,"f":null}}',
      );
      expect(run('NaN')).toBe('null');
      expect(run('[-Infinity]')).toBe('[null]');
    });

    it('should replace tokens nested in arrays and objects at any depth', () => {
      expect(run('{"s":{"a b":{"f":NaN,"l":[[Infinity,1.5],[-Infinity]]}},"m":{"nan":NaN}}')).toBe(
        '{"s":{"a b":{"f":null,"l":[[null,1.5],[null]]}},"m":{"nan":null}}',
      );
    });

    it('should never touch strings that spell NaN or Infinity', () => {
      const text =
        '{"NaN":"NaN","Infinity":"-Infinity","x":"a NaN b","inf":"inf","k":"Infinity\\"NaN"}';
      expect(run(text)).toBe(text);
    });

    it('should track escaped quotes and backslashes inside strings', () => {
      // "a\"NaN" is one string; "b\\" ends after the escaped backslash.
      expect(run('["a\\"NaN",NaN,"b\\\\",NaN,"\\\\\\"Infinity"]')).toBe(
        '["a\\"NaN",null,"b\\\\",null,"\\\\\\"Infinity"]',
      );
    });

    it('should keep finite number lexemes exactly as written', () => {
      const text =
        '[1e308,-1E+308,1.7976931348623157e308,-0.0,0.00001,12345678901234.56,' +
        '170141183460469231731687303715884105727,2.5e-10,-5]';
      expect(run(text)).toBe(text);
      expect(run('[1e308,NaN,-1e-5,-Infinity]')).toBe('[1e308,null,-1e-5,null]');
    });

    it('should handle NDJSON lines and the DuckDB array layout', () => {
      expect(run('{"f":NaN}\n{"f":1}\n{"f":-Infinity}\n')).toBe(
        '{"f":null}\n{"f":1}\n{"f":null}\n',
      );
      expect(run('[\n\t{"x":NaN},\n\t{"x":1.0}\n]\n')).toBe('[\n\t{"x":null},\n\t{"x":1.0}\n]\n');
    });

    it('should leave multi-byte UTF-8 text intact around replacements', () => {
      expect(run('{"t":"Cé 🦆 NaN","f":NaN,"u":"日本"}')).toBe(
        '{"t":"Cé 🦆 NaN","f":null,"u":"日本"}',
      );
    });

    it('should leave other bare words alone', () => {
      expect(run('[true,false,null,nano,Infinite,NaNa]')).toBe(
        '[true,false,null,nano,Infinite,NaNa]',
      );
    });

    it('should produce output that JSON.parse accepts', () => {
      const parsed = JSON.parse(run('[{"a":NaN,"b":[Infinity,{"c":-Infinity}],"d":"NaN"}]'));
      expect(parsed).toEqual([{ a: null, b: [null, { c: null }], d: 'NaN' }]);
    });
  });

  describe('exportAsJson / exportAsNdjson', () => {
    const makeAdapter = (
      overrides: Record<string, unknown> = {},
      fileBytes: Uint8Array = new Uint8Array([91, 93]),
    ) => {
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
        .mockResolvedValue(fileBytes);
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

    const lastDownloadedBlob = () => {
      const { calls } = (URL.createObjectURL as unknown as jest.Mock).mock;
      return calls[calls.length - 1][0] as { parts: unknown[]; options: { type: string } };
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
      const fileBytes = new Uint8Array([91, 93]);
      const { adapter, mockQuery, mockCopyFileToBuffer, mockDropFile } = makeAdapter({}, fileBytes);
      mockLink.download = '';
      mockLink.click.mockClear();

      await exportAsJson(adapter, { includeHeader: true }, 'output.json');

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery.mock.calls[0][0]).toBe(
        'DESCRIBE SELECT * FROM (SELECT * FROM main."my_table"\n) AS __pondpilot_json_source',
      );
      const copySql = mockQuery.mock.calls[1][0];
      expect(copySql).toMatch(
        /^COPY \(SELECT \* REPLACE \(to_base64\("payload"\) AS "payload"\) FROM \(SELECT \* FROM main."my_table"\n\) AS __pondpilot_json_source\n\) TO '__json_export_[^']+\.json' \(FORMAT JSON, ARRAY true\)$/,
      );
      expect(mockCopyFileToBuffer).toHaveBeenCalledTimes(1);
      expect(mockDropFile).toHaveBeenCalledTimes(1);
      expect(mockLink.click).toHaveBeenCalled();
      expect(mockLink.download).toBe('output.json');
      // A clean file goes to the download as-is, without a whole-file copy.
      const blob = lastDownloadedBlob();
      expect(blob.parts).toEqual([fileBytes]);
      expect(blob.parts[0]).toBe(fileBytes);
      expect(blob.options.type).toBe('application/json');
    });

    it('should COPY newline-delimited JSON for NDJSON and null out non-finite numbers', async () => {
      const fileBytes = new TextEncoder().encode('{"f":NaN,"s":"NaN"}\n{"f":-Infinity,"s":"x"}\n');
      const { adapter, mockQuery } = makeAdapter({}, fileBytes);

      await exportAsNdjson(adapter, { includeHeader: true }, 'output.ndjson');

      const copySql = mockQuery.mock.calls[1][0];
      expect(copySql).toMatch(/TO '__json_export_[^']+\.ndjson' \(FORMAT JSON\)$/);
      expect(copySql).not.toContain('ARRAY');

      const blob = lastDownloadedBlob();
      expect(blob.options.type).toBe('application/x-ndjson');
      expect(new TextDecoder().decode(blob.parts[0] as Uint8Array)).toBe(
        '{"f":null,"s":"NaN"}\n{"f":null,"s":"x"}\n',
      );
    });

    it('should run DESCRIBE and COPY in the adapter session when provided', async () => {
      const sessionQuery = jest
        .fn<(sql: string) => Promise<any>>()
        .mockImplementation(async (sql) =>
          sql.startsWith('DESCRIBE') ? describeResult([['b', 'STRUCT(x BLOB)']]) : {},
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
        'REPLACE (CASE WHEN "b" IS NULL THEN NULL ELSE struct_pack("x" := to_base64(struct_extract("b", \'x\'))) END AS "b")',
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
