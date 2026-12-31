import ts from 'typescript';
import { check, coverage, read, sameSet, tsv, unique } from './source.mjs';

// Load only the pure, checked-in registries. Never initialize the browser,
// the FlowScope worker, storage, or any export transport here.
function load(path, dependencies = {}) {
  const { outputText } = ts.transpileModule(read(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exported = {};
  const resolve = (name) => {
    check(
      Object.hasOwn(dependencies, name),
      'Review new registry dependency ' + name + ' in ' + path,
    );
    return dependencies[name];
  };
  new Function('exports', 'require', outputText)(exported, resolve);
  return exported;
}

function syntax(path) {
  return ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
}

function literals(path, name) {
  const declaration = syntax(path).statements.find(
    (node) => ts.isTypeAliasDeclaration(node) && node.name.text === name,
  );
  check(declaration && ts.isUnionTypeNode(declaration.type), 'Review type ' + name);
  return declaration.type.types.map((node) => {
    check(
      ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal),
      'Review member of ' + name,
    );
    return node.literal.text;
  });
}

export function registrations(path, property) {
  const values = [];
  const file = syntax(path);
  // A registration can also use the name of a constant at the top of its file.
  const constants = new Map();
  for (const statement of file.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (initializer && ts.isStringLiteralLike(initializer))
        constants.set(name.getText(), initializer.text);
    }
  }
  function visit(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText() === property) {
      const { initializer } = node;
      if (ts.isStringLiteralLike(initializer)) values.push(initializer.text);
      else if (ts.isIdentifier(initializer) && constants.has(initializer.text))
        values.push(constants.get(initializer.text));
    }
    if (
      property === 'flag' &&
      ts.isPropertyAccessExpression(node) &&
      node.expression.getText() === 'import.meta.env' &&
      node.name.text !== 'VITE_POLLY_PROXY_URL'
    )
      values.push(node.name.text);
    if (property === 'flag' && ts.isIdentifier(node) && node.text === '__INTEGRATION_TEST__')
      values.push(node.text);
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText();
      const first = node.arguments[0];
      if (property === 'hotkey' && call === 'useHotkeys') {
        check(ts.isArrayLiteralExpression(first), 'Review hotkey construction in ' + path);
        for (const binding of first.elements) {
          check(
            ts.isArrayLiteralExpression(binding) && ts.isStringLiteral(binding.elements[0]),
            'Review computed hotkey in ' + path,
          );
          values.push(binding.elements[0].text);
        }
      }
      if (property === 'submenu' && call === 'buildSubmenuItem') values.push(first.text);
      if (property === 'algorithm' && call === 'this.register' && ts.isNewExpression(first)) {
        values.push(first.expression.getText());
      }
      if (property === 'provider') {
        const match = call.match(/\.languages\.register(\w+)Provider$/);
        if (match) values.push(match[1]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return values;
}

// Discover the files as well as the keys. A new module with its own command
// registrations must still have a route when proposing a new source lock.
export function checkSurfaceGroups(routes, tree) {
  const groups = new Set(routes.map((row) => row.source + '#' + row.kind));
  const markers = {
    hotkey: /\buseHotkeys\s*\(/,
    provider: /\.languages\.register\w+Provider\s*\(/,
    flag: /import\.meta\.env\.|__INTEGRATION_TEST__/,
    algorithm: /\bthis\.register\s*\(\s*new\s+/,
  };
  for (const path of tree.keys()) {
    if (!/^src\/.*\.tsx?$/.test(path) || path.endsWith('.d.ts')) continue;
    const text = read(path);
    for (const [kind, marker] of Object.entries(markers)) {
      if (!marker.test(text) || groups.has(path + '#' + kind)) continue;
      check(!registrations(path, kind).length, 'Unmapped ' + kind + ' registration file ' + path);
    }
  }
}

export function surfaceLinks(routes, tree, cases) {
  checkSurfaceGroups(routes, tree);
  const links = new Map();
  for (const group of Map.groupBy(routes, (row) => row.source + '#' + row.kind).values()) {
    const { source, kind } = group[0];
    check(tree.has(source), 'Missing control surface ' + source);
    const index = unique(group, 'control', 'registered ' + kind);
    sameSet(new Set(registrations(source, kind)), new Set(index.keys()), source + ' ' + kind);
    for (const row of group) {
      for (const id of row.cases.split(' ')) {
        check(cases.has(id), 'Unknown case ' + id + ' for ' + row.control);
        if (!links.has(id)) links.set(id, []);
        links.get(id).push({ source, kind, control: row.control, sha256: tree.get(source) });
      }
    }
  }
  return links;
}

export const sources = {
  sql: 'src/utils/editor/sql.ts',
  identifiers: 'src/utils/duckdb/identifier.ts',
  files: 'src/models/file-system.ts',
  formats: 'src/models/export-format-registry.ts',
  options: 'src/models/export-options.ts',
  charts: 'src/models/chart.ts',
  colors: 'src/features/chart-view/utils/chart-colors.ts',
  remote: 'src/models/data-source.ts',
  protocols: 'src/utils/remote-database-validation.ts',
  spotlight: 'src/components/spotlight/spotlight.tsx',
  settings: 'src/pages/settings-page/settings.config.ts',
};

export function statementCases(
  probes = tsv(coverage + 'statements.tsv', 'type group policy sql expected'),
) {
  const web = load(sources.sql, {
    '@utils/duckdb/identifier': load(sources.identifiers),
    './spans': {},
    '../../workers/flowscope-client': {},
  });
  const byType = unique(probes, 'type', 'SQL classification');
  sameSet(new Set(Object.values(web.SQLStatement)), new Set(byType.keys()), 'SQL statements');
  return probes.map(({ type, group, policy, sql, expected }) => {
    const allowed = policy !== 'deny';
    const transactional = policy === 'transaction';
    const result = policy === 'result';
    const code = '-- probe\n/* scope */ ' + sql;
    const single = web.classifySQLStatement(code);
    const [batch] = web.classifySQLStatements([
      { code, start: 0, end: code.length, lineNumber: 1 },
    ]);
    const validation = web.validateStatements([batch], new Set());
    check(
      ['transaction', 'allow', 'result', 'deny'].includes(policy) &&
        [single, batch].every(
          (actual) =>
            actual.type === type &&
            actual.sqlType === group &&
            actual.needsTransaction === transactional &&
            actual.isAllowedInScript === allowed &&
            actual.isAllowedInSubquery === (type === 'SELECT'),
        ) &&
        web.SelectableStatements.includes(type) === result &&
        (validation.length === 0) === allowed,
      'Web SQL classification or policy changed for ' + type + ' (' + sql + ')',
    );
    return {
      id: 'statement.' + type.toLowerCase().replaceAll('_', '-'),
      task: '7',
      source: sources.sql,
      behavior: type + ' (' + group + ')',
      state: allowed ? 'main' : 'denied',
      fixture:
        'Fresh managed q(id INTEGER, amount INTEGER) with (1,10),(2,20), ' +
        'disposable approved.duckdb with main.probe(answer=42), ext attached only for DETACH, test_n=7 only for RESET',
      steps:
        'Run with leading comments and again as a selection in separate fresh fixtures. SQL = ' +
        sql,
      expected:
        expected +
        '. ' +
        (allowed
          ? result
            ? 'Show the final result grid.'
            : 'Show non-result completion.'
          : 'Report rejection before executing the batch.'),
      effects: !allowed
        ? 'Prepend a managed INSERT to the denied batch and verify neither action took effect.'
        : transactional
          ? 'Repeat with a failing mutation before commit. Verify the original rows and catalog are restored.'
          : 'Check session and catalog changes against the statement and confirm no unrelated state changed.',
      policy: { allowed, transactional, result, subquery: type === 'SELECT' },
      regression: 'manual',
    };
  });
}

export function registries() {
  const files = load(sources.files, { '@utils/typing': load('src/utils/typing.ts') });
  const { exportFormatRegistry } = load(sources.formats);
  const { PARQUET_COMPRESSIONS } = load(sources.options);
  const charts = load(sources.charts);
  const { DUCKDB_FORBIDDEN_ATTACHED_DB_NAMES } = load(sources.identifiers);
  const { ALLOWED_REMOTE_PROTOCOLS } = load(sources.protocols);
  const formats = exportFormatRegistry.map((entry) => ({
    key: entry.key,
    extension: entry.extension,
    label: entry.label,
    defaults: entry.buildDefaultOptions(),
  }));
  sameSet(
    new Set(literals(sources.options, 'ExportFormat')),
    new Set(unique(formats, 'key', 'export format').keys()),
    'Export registrations',
  );
  return {
    files: files.SUPPORTED_DATA_SOURCE_FILE_EXTS,
    readstat: files.READSTAT_VIEW_TYPES,
    ignored: [...files.ignoredFolders],
    reserved: DUCKDB_FORBIDDEN_ATTACHED_DB_NAMES,
    formats,
    compression: PARQUET_COMPRESSIONS,
    charts: literals(sources.charts, 'ChartType'),
    palettes: charts.COLOR_SCHEME_LABELS,
    colors: load(sources.colors).COLOR_PALETTES,
    aggregates: charts.AGGREGATION_LABELS,
    auth: literals(sources.remote, 'IcebergAuthType'),
    protocols: ALLOWED_REMOTE_PROTOCOLS,
    settings: registrations(sources.settings, 'id').filter(
      (id) => !['ai-assistant', 'ai-config'].includes(id),
    ),
    spotlight: registrations(sources.spotlight, 'id'),
  };
}
