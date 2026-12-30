// Installed checks for development. Reruns only cases whose inputs changed and
// spreads the batches over one queue. The results are not release evidence.
// See "Development runs" in coverage/README.md.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { setPriority } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { traceHeader } from './coverage/evidence.mjs';
import { inventory } from './coverage/inventory.mjs';
import { installedSuites, sqlPlans } from './coverage/procedures.mjs';
import { check, digest, root, sha256 } from './coverage/source.mjs';

const native = join(root, 'native');
const displays = ['x11', 'wayland'];
// These cases judge data, requests and errors. A release still runs both displays.
const singleDisplay = new Set(['remote', 'sql', 'readers']);
// These verifiers only accept their complete set of cases.
const complete = new Set(['installed', 'editor', 'formats', 'sources']);
// Rough minutes, longest first, so that no worker ends up alone with a long suite.
const minutes = {
  remote: 70,
  bindings: 43,
  chart: 18,
  editor: 16,
  navigation: 16,
  sources: 15,
  sql: 14,
};
export const suites = Object.values(installedSuites).sort(
  (a, b) => (minutes[b.key] ?? 8) - (minutes[a.key] ?? 8),
);

const shared = [
  'installed-dev.mjs',
  'package.sh',
  'installed.sh',
  'package-wayland.sh',
  'installed.py',
  'workspace.py',
  'remote.py',
  ...[
    'installed_overwrite.py',
    'installed_evidence.py',
    'installed_grid.py',
    'installed_sql.py',
  ].map((name) => 'coverage/' + name),
];
// package.sh copies or compiles these for particular suites.
const extra = {
  access: ['coverage/installed_sources.py'],
  editor: ['coverage/installed_clipboard.py'],
  formats: ['installed_format_evidence.py'],
  installed: ['coverage/installed.mjs'],
  library: ['coverage/installed_sources.py'],
  navigation: ['coverage/installed_sources.py'],
  readers: ['coverage/installed_provenance.py'],
  remote: ['coverage/installed_provenance.py'],
  session: ['session-failure.c'],
  sources: ['coverage/installed_source_web.py'],
  sql: ['coverage/statements.tsv'],
  workspace: ['workspace-crash.c'],
};
const verifiers = {
  formats: 'formats.mjs',
  grid: 'grid.mjs',
  installed: 'installed.mjs',
  sources: 'sources.mjs',
  sql: 'sql.mjs',
};

// Every test file a suite can reach through imports or quoted file names.
export function inputs(config) {
  const tests = join(native, 'tests');
  const pending = [
    ...shared,
    ...(extra[config.key] ?? []),
    config.source.replace('native/tests/', ''),
    'coverage/' + (verifiers[config.key] ?? config.key + '-installed.mjs'),
    ...(config.key === 'sql' ? ['coverage/sql-plan.mjs'] : []),
  ];
  const found = new Set();
  while (pending.length) {
    const path = pending.pop();
    if (found.has(path)) continue;
    const text = readFileSync(join(tests, path), 'utf8');
    found.add(path);
    // These two mention the files of every suite. The dev runner loads all verifiers.
    if (['package.sh', 'installed.sh', 'installed-dev.mjs'].includes(path)) continue;
    const names = [...text.matchAll(/['"`]([^'"`\n]*\.(?:mjs|py|tsv|json))['"`]/g)].map((m) =>
      basename(m[1]),
    );
    for (const [, name] of text.matchAll(/^\s*(?:from|import) (\w+)/gm)) names.push(name + '.py');
    for (const name of names)
      for (const candidate of [name, 'coverage/' + name])
        if (existsSync(join(tests, candidate))) pending.push(candidate);
  }
  return [...found].sort();
}

export function procedureDigest(
  config,
  read = (path) => readFileSync(join(native, 'tests', path)),
) {
  return digest(inputs(config).map((path) => [path, sha256(read(path))]));
}

function tar(archive, name) {
  return execFileSync('tar', ['-xOzf', archive, '--wildcards', '*/' + name], {
    maxBuffer: 256 << 20,
  });
}

// The version and bundled source change with every edit, including test edits.
export function payloadDigest(sums) {
  const rows = sums.trimEnd().split('\n');
  const kept = rows.filter(
    (row) => !/ \.\/(?:VERSION|share\/doc\/pondpilot\/native-source\.tar\.gz)$/.test(row),
  );
  check(kept.length === rows.length - 2, 'Unexpected package manifest');
  return digest(kept.sort());
}

// Tests may be newer than the package. The application may not.
function checkSources(archive, work) {
  const packaged = join(work, 'packaged');
  mkdirSync(packaged);
  const source = join(work, 'native-source.tar.gz');
  writeFileSync(source, tar(archive, 'share/doc/pondpilot/native-source.tar.gz'));
  execFileSync('tar', ['-xzf', source, '-C', packaged]);
  const list = (dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(
        (item) => item.isFile() && !/__pycache__|\.pyc$/.test(join(item.parentPath, item.name)),
      )
      .map((item) => relative(dir, join(item.parentPath, item.name)));
  const changed = list(packaged).filter(
    (path) =>
      !path.startsWith('native/tests/') &&
      !(
        existsSync(join(root, path)) &&
        readFileSync(join(root, path)).equals(readFileSync(join(packaged, path)))
      ),
  );
  for (const dir of ['native/app', 'native/desktop', 'native/packaging', 'native/patches'])
    for (const path of list(join(root, dir)))
      if (!existsSync(join(packaged, dir, path)) && !basename(path).startsWith('.'))
        changed.push(join(dir, path));
  check(!changed.length, 'Rebuild the package. Changed application sources: ' + changed.join(', '));
  rmSync(packaged, { recursive: true });
  rmSync(source);
}

// Later edits in the checkout must not reach a run that is already in progress.
function freeze(work) {
  const copy = join(work, 'source');
  const skipped = new Set([
    'node_modules',
    'dist',
    '.module-cache',
    'playwright-report',
    'native/.blood',
  ]);
  mkdirSync(join(copy, 'native'), { recursive: true });
  const names = [
    ...readdirSync(root).filter((name) => name !== 'native'),
    ...readdirSync(native).map((name) => 'native/' + name),
  ].filter((name) => !skipped.has(name));
  for (const name of names)
    execFileSync('cp', ['-a', '--reflink=auto', join(root, name), join(copy, name)]);
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  return copy;
}

function launch(command, args, log, env = {}) {
  const fd = openSync(log, 'a');
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd: native,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, ...env },
    });
    child.on('error', (error) => done(error.message));
    child.on('close', (code, signal) => done(code === 0 ? null : 'exit ' + (signal ?? code)));
  });
}

async function drain(jobs, workers) {
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (jobs.length) await jobs.shift()();
    }),
  );
}

const log = (text) => console.log(new Date().toISOString().slice(11, 19) + ' ' + text);
const elapsed = (since) => Math.round((Date.now() - since) / 1000) + 's';

function plan({ manifest, payload, receipts, names, display, again }) {
  const revisions = new Map(manifest.cases.map((row) => [row.id, row.revision]));
  const known = new Set(suites.flatMap(({ key, ids }) => [key, ...ids]));
  for (const name of names) check(known.has(name), 'Unknown suite or case ' + name);
  const work = [];
  let reused = 0;
  for (const config of suites) {
    const all = !names.length || names.includes(config.key);
    const wanted = config.ids.filter((id) => all || names.includes(id));
    if (!wanted.length) continue;
    const procedure = procedureDigest(config);
    // The format verifier compares the files written on both displays.
    const modes =
      config.key === 'formats'
        ? displays
        : display === 'auto'
          ? singleDisplay.has(config.key)
            ? ['x11']
            : displays
          : display === 'both'
            ? displays
            : [display];
    const key = (id, mode) => digest([payload, procedure, id, revisions.get(id), mode]);
    const current = (id) =>
      !again &&
      modes.every((mode) => {
        const row = receipts[id + '@' + mode];
        return row?.status === 'passed' && row.key === key(id, mode);
      });
    const stale = wanted.filter((id) => !current(id));
    const ids = complete.has(config.key) && stale.length ? config.ids : stale;
    reused += wanted.filter((id) => !ids.includes(id)).length;
    if (ids.length) work.push({ config, modes, ids, key, revisions });
  }
  return { work, reused };
}

function verify(config, dir, platform, binary, ids) {
  if (config.key === 'sql')
    return config.results(
      dir,
      platform,
      binary,
      Object.fromEntries(ids.map((id) => [id, sqlPlans[id]])),
    );
  return complete.has(config.key)
    ? config.results(dir, platform, binary)
    : config.results(dir, platform, binary, ids);
}

// One independent sandbox per batch, exactly as in the recorded release runs.
function batches(item, { archive, out, pack, save }) {
  const { config, modes, ids } = item;
  const dir = join(out, config.key);
  const reports = displays.map((mode) => [
    mode,
    { platform: 'linux-' + mode, run: randomUUID(), installedSha256: pack.binary, package: pack },
  ]);
  for (const mode of modes) mkdirSync(join(dir, 'artifacts', 'linux-' + mode), { recursive: true });
  const size = config.batch ?? ids.length;
  const parts = [];
  for (let from = 0; from < ids.length; from += size) parts.push(ids.slice(from, from + size));
  const broken = new Map();
  let open = parts.length;
  const started = Date.now();
  return parts.map((part, index) => async () => {
    const work = join(dir, 'batch-' + index);
    mkdirSync(work);
    const keys = config.traceKeys ?? part;
    const request = Object.fromEntries(
      reports.map(([mode, report]) => [
        mode,
        Object.fromEntries(
          part.map((id, i) => [
            keys[i],
            traceHeader(report, { id, revision: item.revisions.get(id) }),
          ]),
        ),
      ]),
    );
    writeFileSync(join(work, 'request.json'), JSON.stringify(request));
    if (config.inputs)
      writeFileSync(join(work, config.key + '.json'), JSON.stringify(config.inputs(part)));
    const problem = await launch(
      'just',
      ['--tempdir', process.env.TMPDIR, config.recipe, archive],
      join(dir, 'batch-' + index + '.log'),
      {
        POND_INSTALLED_EVIDENCE: work,
        POND_INSTALLED_SCENARIO: config.key,
        POND_INSTALLED_MODES: modes.join(' '),
      },
    );
    for (const mode of modes) {
      const platform = 'linux-' + mode;
      for (const id of part) {
        const from = join(work, mode, id);
        if (!problem && existsSync(from)) renameSync(from, join(dir, 'artifacts', platform, id));
        else
          broken.set(id, 'Batch ' + index + ' ' + (problem ?? 'wrote no evidence for ' + platform));
      }
      if (!problem) config.references?.(dir, platform, part);
    }
    rmSync(work, { recursive: true });
    if (--open) return;
    const counts = { passed: 0, failed: 0 };
    for (const mode of modes) {
      const platform = 'linux-' + mode;
      const ran = ids.filter((id) => !broken.has(id));
      let results = [];
      let error;
      try {
        if (ran.length === ids.length || !complete.has(config.key))
          results = ran.length ? verify(config, dir, platform, pack.binary, ran).cases : [];
        else error = 'Suite is incomplete';
      } catch (caught) {
        error = caught.message;
      }
      for (const id of ids) {
        const row = results[ran.indexOf(id)];
        const reason = broken.get(id) ?? error ?? (row ? row.reason : 'No result');
        const status =
          row && (row.status ?? 'passed') === 'passed' && !broken.has(id) ? 'passed' : 'failed';
        counts[status]++;
        save(id + '@' + mode, {
          key: item.key(id, mode),
          status,
          ...(status === 'failed' ? { reason } : {}),
          evidence: join(dir, 'artifacts', platform, id),
        });
        if (status === 'failed')
          log('  FAILED ' + config.key + ' ' + id + ' on ' + mode + '. ' + reason);
      }
    }
    log(
      `${config.key} on ${modes.join(' and ')}. ${counts.passed} passed, ${counts.failed} failed, ${elapsed(started)}`,
    );
  });
}

async function development(archive, out, options, names, pack) {
  const store = join(out, 'receipts.json');
  const receipts = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {};
  const run = new Map();
  const save = (name, row) => {
    run.set(name, row);
    receipts[name] = { ...row, at: new Date().toISOString() };
    writeFileSync(store + '.next', JSON.stringify(receipts, null, 1));
    renameSync(store + '.next', store);
  };
  const { work, reused } = plan({
    manifest: inventory({ release: false }),
    payload: payloadDigest(tar(archive, 'SHA256SUMS').toString('utf8')),
    receipts,
    names,
    display: options.display,
    again: options.again,
  });
  const count = work.reduce((sum, item) => sum + item.ids.length, 0);
  log(`${count} cases to run, ${reused} unchanged`);
  for (const item of work)
    log(`  ${item.config.key} ${item.ids.length} on ${item.modes.join(' and ')}`);
  if (options.plan) return 0;
  await drain(
    work.flatMap((item) => batches(item, { archive, out: options.work, pack, save })),
    options.workers,
  );
  const failed = [...run.values()].filter((row) => row.status === 'failed').length;
  log(
    `${run.size - failed} results passed and ${failed} failed. Development results, not release evidence.`,
  );
  return failed ? 1 : 0;
}

// The strict recorder for every suite on both displays, sharing one queue.
async function release(evidence, options, operator) {
  // Playwright's discovery cache is not safe to fill from two processes.
  inventory({ release: true });
  let failed = 0;
  const jobs = suites.map(({ key }) => async () => {
    const started = Date.now();
    const dir = join(options.work, key);
    mkdirSync(dir);
    cpSync(join(evidence, 'candidate.json'), join(dir, 'candidate.json'));
    execFileSync('cp', ['-a', '--reflink=auto', join(evidence, 'packages'), dir]);
    const problem = await launch(
      process.execPath,
      ['tests/parity.mjs', '--installed-' + (key === 'installed' ? 'linux' : key), dir, operator],
      join(options.work, key + '.log'),
    );
    if (problem) failed++;
    log(key + ' ' + (problem ?? 'passed') + ', ' + elapsed(started));
  });
  await drain(jobs, options.workers);
  return failed ? 1 : 0;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      workers: { type: 'string', default: '2' },
      display: { type: 'string', default: 'auto' },
      again: { type: 'boolean', default: false },
      plan: { type: 'boolean', default: false },
      release: { type: 'string' },
    },
  });
  const [input, output, ...names] = positionals;
  const workers = Number(values.workers);
  check(
    input &&
      output &&
      process.env.TMPDIR &&
      Number.isInteger(workers) &&
      workers > 0 &&
      workers < 9 &&
      ['auto', 'both', ...displays].includes(values.display) &&
      !(values.release && names.length),
    'Usage: node tests/installed-dev.mjs [--workers N] [--display auto|both|x11|wayland] [--again] [--plan] ARCHIVE OUT [SUITE | CASE]...\n' +
      '       node tests/installed-dev.mjs [--workers N] --release OPERATOR EVIDENCE OUT',
  );
  const out = resolve(output);
  if (!process.env.POND_FROZEN_RUN) {
    const work = join(out, new Date().toISOString().replace(/[-:]|\..*/g, ''));
    mkdirSync(work, { recursive: true });
    const copy = freeze(work);
    setPriority(12);
    const args = process.argv
      .slice(2)
      .map((arg) => (arg === input || arg === output ? resolve(arg) : arg));
    const child = spawn(process.execPath, [join(copy, 'native/tests/installed-dev.mjs'), ...args], {
      stdio: 'inherit',
      env: { ...process.env, POND_FROZEN_RUN: work, GIT_OPTIONAL_LOCKS: '0' },
    });
    const code = await new Promise((done) => child.on('close', (status) => done(status ?? 1)));
    rmSync(copy, { recursive: true, force: true });
    if (values.plan) rmSync(work, { recursive: true, force: true });
    return code;
  }
  const options = { ...values, workers, work: process.env.POND_FROZEN_RUN };
  if (values.release) return release(input, options, values.release);
  checkSources(input, options.work);
  const pack = {
    sha256: sha256(readFileSync(input)),
    binary: sha256(tar(input, 'bin/pondpilot')),
  };
  return development(input, out, options, names, pack);
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error('Installed run failed. ' + error.message);
    process.exitCode = 1;
  }
}
