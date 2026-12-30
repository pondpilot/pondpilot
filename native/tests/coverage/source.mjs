import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '../../..');
export const coverage = 'native/tests/coverage/';
export const plan = 'docs/plans/2026-12-26-native-pondpilot.md';
export const platforms = ['linux-wayland', 'linux-x11', 'macos-arm64', 'windows-x64'];
export const base = 'b493fea3a73866c8f1cf9c5137ddaf0dea15ad21';
export const duckdb = '13fe37d5f7e6f03d357f97d2e3982d836adff879';
export const read = (file) => readFileSync(resolve(root, file), 'utf8');
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const digest = (value) => sha256(JSON.stringify(value));
export const short = (text) => sha256(text).slice(0, 16);

export function check(condition, problem) {
  if (!condition) throw new Error(problem);
}

export function tsv(path, fields, allowEmpty = false) {
  const [header, ...lines] = read(path).replace(/\n$/, '').split('\n');
  const names = fields.split(' ');
  check(header === names.join('\t') && lines.length, path + ' missing rows or unexpected header');
  return lines.map((line, i) => {
    const values = line.split('\t');
    check(
      values.length === names.length && (allowEmpty || values.every((v) => v && v === v.trim())),
      path + ' malformed or incomplete row ' + (i + 2),
    );
    return Object.fromEntries(names.map((name, n) => [name, values[n]]));
  });
}

export function unique(rows, property, label) {
  const result = new Map();
  for (const row of rows) {
    const id = row[property];
    check(id && !result.has(id), 'Missing or duplicate ' + label + ' ' + id);
    result.set(id, row);
  }
  return result;
}

export function sameSet(actual, expected, label) {
  const extra = [...actual].filter((key) => !expected.has(key));
  const missing = [...expected].filter((key) => !actual.has(key));
  check(
    !extra.length && !missing.length,
    label +
      ' drift' +
      (extra.length ? '. Unmapped ' + extra.join(', ') : '') +
      (missing.length ? '. Missing ' + missing.join(', ') : ''),
  );
}

export function files(path) {
  const stat = lstatSync(resolve(root, path));
  if (stat.isFile()) return [path];
  check(stat.isDirectory(), 'Unexpected non-regular source ' + path);
  return readdirSync(resolve(root, path))
    .sort()
    .filter((name) => name !== '__pycache__' && name !== '.DS_Store')
    .filter(
      (name) => !path.startsWith('native/') || (!name.startsWith('.') && !name.endsWith('.pyc')),
    )
    .flatMap((name) => files(path + '/' + name));
}

export function snapshot(paths) {
  const result = new Map();
  for (const name of paths.flatMap(files).sort()) {
    result.set(name, sha256(readFileSync(resolve(root, name))));
  }
  return result;
}

// Include support code, fixtures, styles and registrations even if no test title changes.
// A new file under a source root participates before it has been added to Git.
export const webPaths = [
  'src',
  'tests',
  'public',
  'scripts',
  'docs/sample-data',
  'docs/comparison_design.md',
  'docs/testing',
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'index.html',
  'package.json',
  'yarn.lock',
  'playwright.config.ts',
  'playwright.compatibility.config.ts',
  'playwright.merge.config.ts',
  'vite.config.mjs',
  'tsconfig.json',
  'postcss.config.cjs',
  'jest.config.js',
  'jest.component.config.js',
  'eslint.config.mjs',
  'docker-playwright.sh',
];

export function sourceGroups(tree) {
  const groups = new Map();
  for (const [file, hash] of tree) {
    const parts = file.split('/');
    const group = parts.slice(0, Math.min(2, parts.length - 1)).join('/') || 'root';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push([file, hash]);
  }
  return Object.fromEntries([...groups].map(([group, items]) => [group, digest(items)]));
}

export function checkGroups(current, reviewed, label) {
  sameSet(new Set(Object.keys(current)), new Set(Object.keys(reviewed)), label);
  const changed = Object.keys(current).filter((name) => current[name] !== reviewed[name]);
  check(
    !changed.length,
    label +
      ' changed. Review ' +
      changed.join(', ') +
      ' against procedures and evidence before updating references.json',
  );
}

export function nativeBuild() {
  const paths = readdirSync(resolve(root, 'native'))
    .sort()
    .filter(
      (name) =>
        !name.startsWith('.') &&
        !['pkg', 'pondpilot', 'pondpilot.exe', 'README.md', 'gallery'].includes(name),
    )
    .map((name) => 'native/' + name);
  return digest([
    ...snapshot([
      ...paths,
      'package.json',
      'LICENSE',
      'docs/sample-data',
      'tests/fixtures/readstat',
      'public/favicon.svg',
      'public/assets/pwa-icons',
    ]),
  ]);
}

function git(...args) {
  return execFileSync('git', ['--no-lazy-fetch', ...args], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 16 << 20,
  }).trimEnd();
}

function exists(rev) {
  try {
    git('cat-file', '-e', rev + '^{commit}');
    return true;
  } catch {
    return false;
  }
}

// Use object identities for changed configuration and binary assets too. Never
// open a local environment file to inspect its contents.
export function duckChanges() {
  const changed = git('diff', '--no-renames', '--name-only', '-z', base, duckdb)
    .split('\0')
    .filter(Boolean);
  const objects = git('ls-tree', '-rz', duckdb, '--', ...changed)
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [record, path] = line.split('\t');
      return [path, record.split(' ')[2]];
    });
  const lookup = new Map(objects);
  return Object.fromEntries(changed.map((file) => [file, lookup.get(file) ?? 'deleted']));
}

export function checkReferences(lock, tree, release) {
  check(
    lock.schema === 1 &&
      lock.base === base &&
      lock.duckdb === duckdb &&
      typeof lock.reviewedWeb === 'string' &&
      /^[a-f0-9]{40}$/.test(lock.reviewedWeb),
    'Wrong reference pins',
  );
  checkGroups(sourceGroups(tree), lock.web, 'Web source');
  const branch = 'refs/heads/chore/duckdb-2.0';
  if (exists(branch))
    check(
      git('rev-parse', branch) === duckdb,
      'chore/duckdb-2.0 moved. Review the new behavior against the pinned branch',
    );
  const both = exists(base) && exists(duckdb);
  if (both) checkGroups(duckChanges(), lock.duckChanges, 'DuckDB branch');
  check(!release || both, 'Qualification requires both reviewed Git commits locally');
  if (release) checkShipping(lock.reviewedWeb);
  return both;
}

// Use an explicit shipping commit. The worktree's HEAD can instead be a native
// development commit or a merge commit on the port branch.
export function checkShipping(web) {
  check(
    typeof web === 'string' && /^[a-f0-9]{40}$/.test(web) && exists(web),
    'Specify the full shipping web commit available in this checkout',
  );
  const changed = git('diff', '--name-only', web, '--', ...webPaths, '.env', '.env.int-test-build');
  const extra = git('ls-files', '--others', '--exclude-standard', '--', ...webPaths);
  check(
    !changed && !extra,
    'Shipping web does not match reviewed sources. Reconcile ' +
      [changed, extra].filter(Boolean).join('\n'),
  );
}
