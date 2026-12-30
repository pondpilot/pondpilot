// Synthetic records for host validator unit tests only. Never used by the
// installed drivers or the record/replay paths.
import { read, sha256 } from './source.mjs';

export function provenanceFixture(library, binary, launchPids = [[101], [102]]) {
  const docs = 'share/doc/pondpilot/',
    licenses = 'share/licenses/pondpilot/';
  const release = JSON.parse(read('package.json')).version;
  const source = sha256('unit test source');
  const version = release + '-native.' + source.slice(0, 12) + '\n';
  const mapped = {
    'bin/pondpilot': binary,
    'lib/libduckdb.so': 'a32e4b51fec66a8ffbd4279287af3179aeb7aeb1378af8490f0888f9bff6d138',
    'lib/libwgpu_native.so': '1a6dfef9984fc6b7ddc871bfbf659cdcf9b7d79bc5870cea3b4615181b767575',
  };
  const pins = Object.fromEntries(
    read('native/duck-extensions.sha256')
      .trim()
      .split('\n')
      .map((row) => row.split(/\s+/).reverse()),
  );
  let dependency = 'lib/libduckdb.so';
  let components = read('native/packaging/COMPONENTS.tsv').replace('@VERSION@', release);
  for (const line of read('native/packaging/extensions.lock').trim().split('\n')) {
    const [name, revision] = line.split(/\s+/);
    const path = 'linux_amd64/' + name + '.duckdb_extension';
    const file = 'bin/extensions/v2.0.1/' + path;
    mapped[file] = pins[path];
    if (name === library) dependency = file;
    components += 'DuckDB ' + name + '\t' + revision + '\tMIT, bundled notices\t' + file + '\n';
  }
  const connector = ['iceberg', 'ducklake', 'quack'].includes(library);
  if (connector) dependency = 'downloads/v2.0.1/linux_amd64/' + library + '.duckdb_extension';
  const abi =
    'File\tELF dependencies\tRequired symbol versions\n' +
    Object.keys(mapped)
      .map(
        (name, i) =>
          name + '\t' + (i ? 'libc.so.6' : 'libduckdb.so,libwgpu_native.so') + '\tGLIBC_2.28\n',
      )
      .join('');
  const notices = read('native/packaging/notices.sources');
  const files = {
    ...mapped,
    VERSION: sha256(version),
    'README.md': sha256(read('native/packaging/README.md')),
    'install.sh': sha256(
      read('native/packaging/install.sh')
        .replace('@PLUGIN_VERSION@', /^MotherDuck\t([^\t]+)\t/m.exec(components)[1])
        .replace('@PLUGIN_SHA256@', pins['linux_amd64/motherduck.duckdb_extension'])
        .replace('@PLUGIN_GZ_SHA256@', pins['linux_amd64/motherduck.duckdb_extension.gz']),
    ),
    [docs + 'native-source.tar.gz']: source,
    [docs + 'COMPONENTS.tsv']: sha256(components),
    [docs + 'LINUX-ABI.tsv']: sha256(abi),
    [licenses + 'notices.sources']: sha256(notices),
  };
  for (const row of notices.trim().split('\n')) {
    const [digest, name] = row.split(/\s+/);
    files[licenses + name] = digest;
  }
  for (const name of ['ReadStat-LICENSE', 'Excel-LICENSE', 'minizip-ng-LICENSE'])
    files[licenses + name] = sha256(name);
  const sums = Object.keys(files)
    .sort()
    .map((file) => files[file] + '  ./' + file + '\n')
    .join('');
  return launchPids.map((pids, i) => ({
    library,
    number: i + 1,
    instance: sha256('test prefix ' + i),
    manifest: sha256(sums),
    sums,
    version,
    components,
    abi,
    dependency,
    method: 'archive/install.sh --install',
    install: 0,
    uninstall: 0,
    removed: true,
    launches: pids.map((pid) => ({
      pid,
      mapped: connector
        ? { ...mapped, [dependency]: pins['linux_amd64/' + library + '.duckdb_extension'] }
        : { ...mapped },
      missing: false,
    })),
    missing:
      i === 0
        ? null
        : {
            code: 1,
            diagnostic: connector
              ? 'Extension not installed.'
              : 'Package contents changed. Extract a fresh copy.',
            file: dependency,
            restored: connector
              ? pins['linux_amd64/' + library + '.duckdb_extension']
              : files[dependency],
            check: 0,
          },
  }));
}
