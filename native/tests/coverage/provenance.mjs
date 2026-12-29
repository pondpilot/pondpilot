// Replay the installed files against the outer archive, the package lock and
// the actual ELF objects resident in the application, never a CLI's mappings.
import { isDeepStrictEqual as equal } from 'node:util';
import { check, read, sha256 } from './source.mjs';

const exe = 'bin/pondpilot';
const engine = 'lib/libduckdb.so';
const renderer = 'lib/libwgpu_native.so';
const docs = 'share/doc/pondpilot/';
const licenses = 'share/licenses/pondpilot/';
const extensionPins = () =>
  new Map(
    read('native/duck-extensions.sha256')
      .trim()
      .split('\n')
      .map((row) => row.split(/\s+/).reverse()),
  );
const pin = (name) => extensionPins().get(name);
const moduleName = (name) => 'bin/extensions/v2.0.1/linux_amd64/' + name + '.duckdb_extension';
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const names = (object) => Object.keys(object).sort();
const exact = (object, keys) => object && equal(names(object), keys.split(' ').sort());
const diagnostic = 'Package contents changed. Extract a fresh copy.';

// Members of the two upstream Linux archives pinned in packaging/build.sh, after
// GNU Binutils 2.47 stripped them there.
const bundled = {
  [engine]: 'a32e4b51fec66a8ffbd4279287af3179aeb7aeb1378af8490f0888f9bff6d138',
  [renderer]: '1a6dfef9984fc6b7ddc871bfbf659cdcf9b7d79bc5870cea3b4615181b767575',
};

function contents(record, binary) {
  const { sums, version, manifest, components, abi } = record;
  check(sha256(sums) === manifest && sums.endsWith('\n'), 'Damaged outer package manifest');
  const files = new Map();
  for (const line of sums.trimEnd().split('\n')) {
    const row = /^([a-f0-9]{64}) {2}\.\/([^/].+)$/.exec(line);
    check(
      row &&
        !row[2].split('/').some((part) => !part || part === '..' || part === '.') &&
        !files.has(row[2]),
      'Malformed package entry',
    );
    files.set(row[2], row[1]);
  }
  const expected = (name, digest) =>
    check(hash(digest) && files.get(name) === digest, 'Unverified package member ' + name);
  expected(exe, binary);
  for (const [file, digest] of Object.entries(bundled)) expected(file, digest);
  expected('VERSION', sha256(version));
  const readme = read('native/packaging/README.md');
  expected('README.md', sha256(readme));
  check(
    readme.includes('This is a local, unsigned build.'),
    'Package signing status is undeclared',
  );
  expected(docs + 'COMPONENTS.tsv', sha256(components));
  expected(docs + 'LINUX-ABI.tsv', sha256(abi));
  const source = files.get(docs + 'native-source.tar.gz');
  const release = JSON.parse(read('package.json')).version;
  check(
    hash(source) && version === release + '-native.' + source.slice(0, 12) + '\n',
    'Unverified source snapshot',
  );
  const modules = read('native/packaging/extensions.lock')
    .trim()
    .split('\n')
    .map((row) => row.split(/\s+/));
  const pins = extensionPins();
  let table = read('native/packaging/COMPONENTS.tsv').replace('@VERSION@', release);
  const plugin = /^MotherDuck\t(2\.0\.1(?:-[a-zA-Z0-9]+)+)\t/m.exec(table);
  check(plugin, 'Missing MotherDuck release pin');
  expected(
    'install.sh',
    sha256(
      read('native/packaging/install.sh')
        .replace('@PLUGIN_VERSION@', plugin[1])
        .replace('@PLUGIN_SHA256@', pins.get('linux_amd64/motherduck.duckdb_extension'))
        .replace('@PLUGIN_GZ_SHA256@', pins.get('linux_amd64/motherduck.duckdb_extension.gz')),
    ),
  );
  const objects = [exe, engine, renderer];
  for (const [name, revision] of modules) {
    const path = moduleName(name);
    table += ['DuckDB ' + name, revision, 'MIT, bundled notices', path].join('\t') + '\n';
    expected(path, pins.get('linux_amd64/' + name + '.duckdb_extension'));
    objects.push(path);
  }
  check(table === components, 'Different installed library versions, licenses or deployment');
  check(
    equal(
      [...files.keys()].filter((name) => name.endsWith('.duckdb_extension')).sort(),
      objects.slice(3).sort(),
    ),
    'Unexpected bundled DuckDB extension',
  );
  const notices = read('native/packaging/notices.sources');
  expected(licenses + 'notices.sources', sha256(notices));
  for (const row of notices.trim().split('\n')) {
    const [digest, path] = row.split(/\s+/);
    expected(licenses + path, digest);
  }
  for (const name of ['ReadStat-LICENSE', 'Excel-LICENSE', 'minizip-ng-LICENSE'])
    check(hash(files.get(licenses + name)), 'Missing linked library notice ' + name);
  const [header, ...lines] = abi.trimEnd().split('\n');
  check(
    header === 'File\tELF dependencies\tRequired symbol versions' &&
      lines.length === objects.length,
    'Missing ABI table',
  );
  for (const [i, row] of lines.entries()) {
    const [path, deps, symbols, ...extra] = row.split('\t');
    check(
      !extra.length &&
        path === objects[i] &&
        deps?.split(',').every((name) => /^[a-zA-Z0-9_+.-]+\.so(?:\.[0-9]+)*$/.test(name)) &&
        symbols
          ?.split(',')
          .every((symbol) => /^(?:GLIBC|GLIBCXX|CXXABI)_\d+(?:\.\d+)+$/.test(symbol)),
      'Invalid ELF dependency or symbol version',
    );
    if (i === 0)
      check(
        ['libduckdb.so', 'libwgpu_native.so'].every((file) => deps.split(',').includes(file)),
        'Missing required shared library',
      );
  }
  return { files, objects, modules: new Map(modules) };
}

export function verifyProvenance(library, binary, records) {
  check(
    hash(binary) && Array.isArray(records) && records.length === 2,
    'Expected two clean package installations',
  );
  const { files, objects, modules } = contents(records[0], binary);
  const connector = ['iceberg', 'ducklake', 'quack'].includes(library);
  const component =
    modules.has(library) || connector
      ? 'DuckDB ' + library
      : { json: 'DuckDB', parquet: 'DuckDB', excel: 'DuckDB Excel', readstat: 'ReadStat' }[library];
  check(component, 'Unknown native reader or extension');
  const dependency = connector
    ? 'downloads/v2.0.1/linux_amd64/' + library + '.duckdb_extension'
    : modules.has(library)
      ? moduleName(library)
      : engine;
  if (connector) {
    files.set(dependency, pin('linux_amd64/' + library + '.duckdb_extension'));
    objects.push(dependency);
  }
  const instances = new Set(),
    pids = new Set();
  let failures = 0;
  for (const [index, record] of records.entries()) {
    check(
      exact(
        record,
        'library number launches missing instance method install manifest sums version components abi dependency uninstall removed',
      ) &&
        record.number === index + 1 &&
        record.library === library &&
        record.dependency === dependency &&
        record.method === 'archive/install.sh --install' &&
        record.install === 0 &&
        record.uninstall === 0 &&
        record.removed === true &&
        hash(record.instance) &&
        !instances.has(record.instance),
      'Expected two distinct clean installs and removals',
    );
    instances.add(record.instance);
    for (const key of ['manifest', 'sums', 'version', 'components', 'abi'])
      check(
        record[key] === records[0][key],
        'Different archive identity or dependency table on reinstall',
      );
    if (record.missing !== null) {
      const m = record.missing;
      check(
        exact(m, 'code diagnostic file restored check') &&
          m.file === dependency &&
          m.code === 1 &&
          m.diagnostic === (connector ? 'Extension not installed.' : diagnostic) &&
          m.restored === files.get(dependency) &&
          m.check === 0,
        'Missing dependency did not fail and recover',
      );
      failures++;
    }
    check(
      Array.isArray(record.launches) &&
        record.launches.some(
          (launch) => launch.missing === false && Object.hasOwn(launch.mapped ?? {}, dependency),
        ),
      'Missing successful installed launch',
    );
    for (const launch of record.launches) {
      const { pid, mapped, missing } = launch;
      check(
        exact(launch, 'pid mapped missing') &&
          Number.isSafeInteger(pid) &&
          pid > 0 &&
          !pids.has(pid) &&
          typeof missing === 'boolean' &&
          (!missing || !!record.missing),
        'Reused process or unobserved dependency change',
      );
      pids.add(pid);
      check(
        mapped &&
          Object.entries(mapped).every(
            ([file, digest]) => objects.includes(file) && files.get(file) === digest,
          ) &&
          [exe, engine, renderer].every((file) => mapped[file] === files.get(file)) &&
          (missing
            ? !Object.hasOwn(mapped, dependency)
            : connector || mapped[dependency] === files.get(dependency)),
        'Installed application mapped a missing or unapproved library',
      );
    }
  }
  check(failures > 0, 'Missing dependency path not exercised');
  const [, version, license] = connector
    ? ['', 'sha256 ' + files.get(dependency).slice(0, 12), 'MIT']
    : records[0].components
        .split('\n')
        .find((row) => row.startsWith(component + '\t'))
        .split('\t');
  const method = connector
    ? 'DuckDB signed extension, downloaded on first use'
    : modules.has(library)
      ? 'DuckDB signed extension'
      : component === 'DuckDB'
        ? 'built into libduckdb.so'
        : 'compiled into PondPilot';
  return (
    library +
    ' ' +
    version +
    ' (' +
    license +
    '), DuckDB 2.0.1 linux_amd64, ' +
    method +
    '. Unsigned local build. Two clean offline installs verified from manifest ' +
    records[0].manifest +
    '. Missing ' +
    dependency +
    (connector ? ' reported by the app and restored.' : ' rejected by the installer and restored.')
  );
}
